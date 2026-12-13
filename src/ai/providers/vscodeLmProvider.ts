/**
 * VS Code Language Model provider (P4.1d) — the ONLY module in P4.1 that
 * speaks to `vscode.lm` / `vscode.LanguageModelChat`.
 *
 * Contract fidelity (src/ai/types.ts, implemented verbatim):
 * - `listModels()` ALWAYS resolves — `[]` means "none available now";
 *   failures become an honest `statusNote()`, never an exception;
 * - `stream()` never throws across its boundary — every failure is exactly
 *   ONE terminal `error` event, success is exactly ONE terminal `done`
 *   event, and no stream ever emits both;
 * - text deltas incrementally, chars as counted, `elapsedMs` measured.
 *
 * Privacy posture (fail closed):
 * - EVERY VS Code Language Model is conservatively labeled
 *   `processing: 'remote'` (P4.1a contract comment fixed this): hosted
 *   models may process content off-machine and the API exposes no
 *   verifiable marker that a given model runs locally, so local claims
 *   are never made;
 * - `allowRemote` comes from the resolved P4.1a settings
 *   (`vivaMate.aiAllowRemote`, default OFF). When it is off:
 *   discovery yields `[]`, and `stream()` fails closed with a single
 *   `consentDenied` error BEFORE any model selection or send — no
 *   consent dialog may be triggered by hidden work;
 * - the provider NEVER reads workspace files itself. The only content it
 *   sends is what the caller assembled via the P4.1b context builder
 *   (`AIRequest.systemPrompt` + `AIRequest.turns`). There is no code path
 *   that widens that scope, and no invented consent bypass.
 *
 * Honest API limits (documented, not hidden):
 * - the 1.95 Language Model API has NO system role
 *   (`LanguageModelChatMessageRole` is User|Assistant only), so the
 *   system prompt is folded into the FIRST user message — it is still
 *   transmitted, just not as a separate system turn;
 * - `AIRequest.maxOutputTokens` has no portable request-level mapping in
 *   1.95 (`modelOptions` is vendor-specific) — it is NOT sent;
 * - a model can only be used when discovery returned its exact `id`; an
 *   empty or unknown selection fails with `noModel` (mirrors the Ollama
 *   provider — no implicit fallback model is invented);
 * - `justification` explains language-model access to the user; it
 *   contains no workspace or project content (a fixed phrase).
 *
 * Runtime note: the real `vscode` module is acquired LAZILY inside calls
 * (never at module load), so plain-Node unit tests can import this file
 * without `vscode`. Tests inject the narrow shim instead. A
 * compile-time-only check pins the shim to the installed
 * `@types/vscode` surface so drift fails typecheck, not runtime.
 *
 * Pure `vscode`-free module at runtime.
 */
import type {
  AIErrorCode,
  AIModelInfo,
  AIProvider,
  AIRequest,
  AIStreamEvent,
  ChatTurn,
} from '../types';
import { AI_TIMEOUT_BOUNDS } from '../settings';

// ---------------------------------------------------------------------------
// Narrow shim — exactly the 1.95 API surface this provider needs
// ---------------------------------------------------------------------------

/** Minimal thenable (the real `vscode.Thenable` satisfies this). */
export interface ThenableLike<T> extends PromiseLike<T> {}

/** A message as the Language Model API sees it (role 1 = user, 2 = assistant). */
export interface VsLmMessage {
  readonly role: number;
  readonly content: string | readonly unknown[];
}

/** The `LanguageModelChatMessage` statics the provider calls. */
export interface VsLmMessageStatics {
  User(content: string | readonly unknown[], name?: string): VsLmMessage;
  Assistant(content: string | readonly unknown[], name?: string): VsLmMessage;
}

/** Parts arrive heterogeneous; text parts are recognized by `{ value: string }`. */
export type VsLmStreamPart = unknown;

/** The subset of `LanguageModelChatResponse` the provider consumes. */
export interface VsLmResponseLike {
  readonly stream: AsyncIterable<VsLmStreamPart>;
}

/** Only request option the provider passes (vendor-specific ones are never sent). */
export interface VsLmRequestOptions {
  justification?: string;
}

/** Narrow cancellation-token surface (real `vscode.CancellationToken` satisfies). */
export interface VsCancellationTokenLike {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): { dispose(): void };
}

/** Narrow `vscode.CancellationTokenSource` surface (used to bridge cancellation). */
export interface VsCtsLike {
  readonly token: VsCancellationTokenLike;
  cancel(): void;
  dispose(): void;
}

/** Constructor surface so the provider can create its own source. */
export type VsCtsFactory = new () => VsCtsLike;

/** One discovered chat model (real `vscode.LanguageModelChat` satisfies). */
export interface VsLmChat {
  readonly name: string;
  readonly id: string;
  readonly vendor: string;
  readonly family: string;
  readonly version: string;
  readonly maxInputTokens: number;
  sendRequest(
    messages: VsLmMessage[],
    options?: VsLmRequestOptions,
    token?: VsCancellationTokenLike
  ): ThenableLike<VsLmResponseLike>;
}

/** The exact slice of the `vscode` module this provider touches. */
export interface VsLmApi {
  readonly lm: {
    selectChatModels(selector?: {
      vendor?: string;
      family?: string;
      version?: string;
      id?: string;
    }): ThenableLike<VsLmChat[]>;
  };
  LanguageModelChatMessage: VsLmMessageStatics;
  /** Optional: without it cancellation degrades to poll-only (documented). */
  CancellationTokenSource?: VsCtsFactory;
}

// ---------------------------------------------------------------------------
// Compile-time-only drift protection (type-level; erased at runtime)
// ---------------------------------------------------------------------------

import type * as vscodeTypes from 'vscode';

/** TRUE only when `Real` is assignable to the shim member `Shim`. */
type AssertShimSatisfied<Real, Shim> = Real extends Shim ? true : never;

export type VsCodeLmDriftCheck = [
  AssertShimSatisfied<
    typeof vscodeTypes.lm.selectChatModels,
    VsLmApi['lm']['selectChatModels']
  >,
  AssertShimSatisfied<
    typeof vscodeTypes.LanguageModelChatMessage.User,
    VsLmMessageStatics['User']
  >,
  AssertShimSatisfied<
    typeof vscodeTypes.LanguageModelChatMessage.Assistant,
    VsLmMessageStatics['Assistant']
  >,
  AssertShimSatisfied<vscodeTypes.CancellationTokenSource, Exclude<VsCtsFactory, undefined>>,
];

// ---------------------------------------------------------------------------
// Injectables
// ---------------------------------------------------------------------------

/** Injectable timer — every schedule returns its own cancel function. */
export interface TimerDeps {
  schedule(handler: () => void, ms: number): () => void;
}

export interface VsCodeLmProviderDeps {
  timer?: TimerDeps;
  /** Cancellation-poll cadence in ms (default 50). */
  pollIntervalMs?: number;
}

export interface VsCodeLmProviderOptions {
  /** Injected vscode shim (tests). Default = lazy `require('vscode')`. */
  vscode?: VsLmApi;
  /** Resolved `vivaMate.aiAllowRemote` — anything but strict `true` is OFF. */
  allowRemote: unknown;
  /** First-token timeout in ms (P4.1a bounds 5–600 s; default 60 s here). */
  firstTokenTimeoutMs?: number;
  deps?: VsCodeLmProviderDeps;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_POLL_MS = 50;
const ERROR_EXCERPT_CHARS = 200;
/** Fixed justification — human-readable, carries NO workspace content. */
const ACCESS_JUSTIFICATION =
  'VivaMate AI uses the selected language model to explain the student\'s project and answer study questions.';

const defaultTimer: TimerDeps = {
  schedule(handler: () => void, ms: number): () => void {
    const handle = setTimeout(handler, ms);
    return () => clearTimeout(handle);
  },
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Bounded, whitespace-collapsed, newline-free diagnostic text (≤ 200 chars). */
const boundedMessage = (value: unknown): string => {
  let text: string;
  if (typeof value === 'string') text = value;
  else {
    try {
      text = String(value);
    } catch {
      text = 'unprintable error';
    }
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, ERROR_EXCERPT_CHARS);
};

/** Text-part recognition is duck-typed (`LanguageModelTextPart` = `{value}`),
 *  so tool-call / data / unknown parts are skippable without `instanceof`. */
const extractText = (part: unknown): string | undefined => {
  if (!isRecord(part)) return undefined;
  const value = part.value;
  return typeof value === 'string' ? value : undefined;
};

// ---------------------------------------------------------------------------
// Message conversion
// ---------------------------------------------------------------------------

/**
 * Converts a P4.1a request into VS Code Language Model messages.
 *
 * Honest fold (1.95 has no system role): when a system prompt is present
 * it is prepended to the FIRST user turn (or, with no user turn at all,
 * sent as its own user message). Assistant turns use `Assistant`,
 * everything else `User`. Order and text content are never altered.
 */
export function buildLmMessages(
  statics: VsLmMessageStatics,
  systemPrompt: string,
  turns: readonly ChatTurn[]
): VsLmMessage[] {
  const messages: VsLmMessage[] = [];
  let pendingSystem: string | undefined;
  if (typeof systemPrompt === 'string' && systemPrompt.trim() !== '') {
    pendingSystem = systemPrompt;
  }
  for (const turn of (turns ?? []) as readonly ChatTurn[]) {
    const text = typeof turn?.text === 'string' ? turn.text : '';
    if (turn?.role === 'assistant') {
      messages.push(statics.Assistant(text));
      continue;
    }
    const content =
      pendingSystem === undefined ? text : `${pendingSystem}\n\n${text}`;
    pendingSystem = undefined;
    messages.push(statics.User(content));
  }
  if (pendingSystem !== undefined) {
    // No user turn existed — the instructions still must reach the model.
    messages.push(statics.User(pendingSystem));
  }
  return messages;
}

/** Maps a Language Model API rejection to an honest `AIErrorCode` (never throws).
 *  Hostile error values are welcome here — a throwing `code` getter or an
 *  unprintable value still lands on `unknown`, not on the caller. */
export function classifyLmError(error: unknown): AIErrorCode {
  let code: unknown;
  try {
    code = (error as { code?: unknown } | null)?.code;
  } catch {
    code = undefined; // hostile getter — treat like an unspecified error
  }
  if (code === 'NoPermissions') return 'consentDenied';
  if (code === 'NotFound') return 'noModel';
  if (code === 'Blocked') return 'rejected';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export class VsCodeLmProvider implements AIProvider {
  readonly kind = 'vscode-lm' as const;

  private readonly injectedVscode: VsLmApi | undefined;
  private readonly allowRemote: boolean;
  private readonly firstTokenTimeoutMs: number;
  private readonly pollMs: number;
  private readonly deps: VsCodeLmProviderDeps;
  private vscodeApi: VsLmApi | undefined; // lazily acquired + cached
  /** Honest unavailability note from the LAST discovery attempt. */
  private lastNote: string | undefined;

  constructor(options: VsCodeLmProviderOptions) {
    this.injectedVscode = options.vscode;
    this.allowRemote = options.allowRemote === true;
    this.firstTokenTimeoutMs =
      typeof options.firstTokenTimeoutMs === 'number' &&
      Number.isFinite(options.firstTokenTimeoutMs) &&
      options.firstTokenTimeoutMs > 0
        ? options.firstTokenTimeoutMs
        : AI_TIMEOUT_BOUNDS.default * 1000;
    this.deps = options.deps ?? {};
    this.pollMs =
      typeof this.deps.pollIntervalMs === 'number' &&
      Number.isFinite(this.deps.pollIntervalMs) &&
      this.deps.pollIntervalMs > 0
        ? this.deps.pollIntervalMs
        : DEFAULT_POLL_MS;
  }

  // --- AIProvider: identity & availability ---------------------------------

  isConfigured(): boolean {
    return this.resolveVscode() !== undefined && this.allowRemote;
  }

  statusNote(): string | undefined {
    if (this.resolveVscode() === undefined) {
      return 'VS Code Language Model API is not available in this environment.';
    }
    if (!this.allowRemote) {
      return 'Remote AI processing is disabled — enable vivaMate.aiAllowRemote to use VS Code language models.';
    }
    return this.lastNote;
  }

  /**
   * Honest classification of WHY nothing may be sent. The remote-consent
   * posture maps to 'consentDenied' — the failure used to surface as
   * 'unknown' and render as a generic "Something went wrong", hiding the
   * exact reason from the student. Everything else stays classified by
   * the service ('unknown' + statusNote()).
   */
  unavailabilityCode(): AIErrorCode | undefined {
    if (this.resolveVscode() === undefined) return undefined; // env gap — no better bucket
    if (!this.allowRemote) return 'consentDenied'; // privacy posture — honestly labeled
    return undefined;
  }

  /** Injected shim wins; otherwise `require('vscode')` once and cache it. */
  private resolveVscode(): VsLmApi | undefined {
    if (this.injectedVscode) return this.injectedVscode;
    if (this.vscodeApi !== undefined) return this.vscodeApi;
    try {
      // Lazy on purpose: plain-Node unit tests never hit this path, and the
      // extension bundle keeps `vscode` external (esbuild leaves require as-is).
      const api = require('vscode') as unknown;
      if (
        isRecord(api) &&
        isRecord((api as { lm?: unknown }).lm) &&
        typeof ((api as { lm: { selectChatModels?: unknown } }).lm).selectChatModels ===
          'function' &&
        isRecord((api as { LanguageModelChatMessage?: unknown }).LanguageModelChatMessage) &&
        typeof ((api as { LanguageModelChatMessage: VsLmMessageStatics })
          .LanguageModelChatMessage.User) === 'function' &&
        typeof ((api as { LanguageModelChatMessage: VsLmMessageStatics })
          .LanguageModelChatMessage.Assistant) === 'function'
      ) {
        this.vscodeApi = api as unknown as VsLmApi;
      }
    } catch {
      /* no vscode host here — stay honestly unavailable */
    }
    return this.vscodeApi;
  }

  /** Non-fabricating entry extraction: unusable entries are DROPPED, never badges. */
  private static toModelInfo(
    entry: unknown
  ): AIModelInfo | undefined {
    if (!isRecord(entry)) return undefined;
    const id = (entry as { id?: unknown }).id;
    const sendRequest = (entry as { sendRequest?: unknown }).sendRequest;
    if (typeof id !== 'string' || id.trim() === '') return undefined;
    if (typeof sendRequest !== 'function') return undefined;
    const rawName = (entry as { name?: unknown }).name;
    const rawMax = (entry as { maxInputTokens?: unknown }).maxInputTokens;
    const info: AIModelInfo = {
      id,
      label:
        typeof rawName === 'string' && rawName.trim() !== ''
          ? rawName
          : id, // real identifier as the honest fallback label
      provider: 'vscode-lm',
      // Conservative: VS Code LM models may be remote-hosted and the API
      // exposes no verifiable `local` marker, so 'remote' is ALWAYS honest.
      processing: 'remote',
    };
    if (typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 0) {
      info.maxInputTokens = rawMax;
    }
    return info;
  }

  // --- Model discovery ------------------------------------------------------

  async listModels(): Promise<AIModelInfo[]> {
    const api = this.resolveVscode();
    if (api === undefined) {
      this.lastNote = 'VS Code Language Model API is not available in this environment.';
      return [];
    }
    if (!this.allowRemote) {
      // Privacy gate comes FIRST: with remote processing off, every VS Code
      // model is unusable, so nothing is listed — nothing is also sent.
      this.lastNote =
        'Remote AI processing is disabled — enable vivaMate.aiAllowRemote to use VS Code language models.';
      return [];
    }
    let models: unknown;
    try {
      models = await api.lm.selectChatModels();
    } catch (error) {
      this.lastNote = `VS Code model discovery failed: ${boundedMessage(
        error instanceof Error ? error.message : error
      )}`;
      return [];
    }
    if (!Array.isArray(models)) {
      this.lastNote = 'VS Code model discovery returned an unexpected result structure.';
      return [];
    }
    if (models.length === 0) {
      this.lastNote = 'No VS Code language models are available (nothing is signed in or none are installed).';
      return [];
    }
    const infos: AIModelInfo[] = [];
    for (const entry of models as unknown[]) {
      const info = VsCodeLmProvider.toModelInfo(entry);
      if (info !== undefined) infos.push(info);
    }
    if (infos.length === 0) {
      this.lastNote = 'VS Code listed language models but none were usable.';
      return [];
    }
    this.lastNote = undefined;
    return infos;
  }

  // --- Streaming chat -------------------------------------------------------

  async *stream(req: AIRequest): AsyncGenerator<AIStreamEvent, void, undefined> {
    const signalRequested = (): boolean =>
      req.signal?.isCancellationRequested === true;

    // --- pre-flight: exactly one terminal event per early exit ---------------
    if (signalRequested()) {
      yield { type: 'error', code: 'cancelled', message: 'Request cancelled before it started.' };
      return;
    }

    const api = this.resolveVscode();
    if (api === undefined) {
      yield {
        type: 'error',
        code: 'unknown',
        message: 'VS Code Language Model API is not available in this environment.',
      };
      return;
    }

    if (!this.allowRemote) {
      // Privacy fail-closed: VS Code models are conservatively remote, and
      // remote processing is off. Refuse BEFORE selecting or sending so no
      // request (and no consent dialog) is ever triggered by hidden work.
      yield {
        type: 'error',
        code: 'consentDenied',
        message:
          'Remote AI processing is disabled — enable vivaMate.aiAllowRemote to use VS Code language models.',
      };
      return;
    }

    const modelId = typeof req.model === 'string' ? req.model.trim() : '';
    if (modelId === '') {
      yield { type: 'error', code: 'noModel', message: 'No VS Code language model was selected — discover models first.' };
      return;
    }

    // Selection = real discovery by id, never a fabricated handle.
    let selectorMatch: VsLmChat | undefined;
    try {
      const found = await api.lm.selectChatModels({ id: modelId });
      if (Array.isArray(found)) {
        for (const entry of found as unknown[]) {
          const info = VsCodeLmProvider.toModelInfo(entry);
          if (info !== undefined && info.id === modelId) {
            selectorMatch = entry as VsLmChat;
            break;
          }
        }
      }
    } catch (error) {
      yield {
        type: 'error',
        code: 'unknown',
        message: 'VS Code model discovery failed before the request could be sent.',
        raw: boundedMessage(error instanceof Error ? error.message : error),
      };
      return;
    }
    if (selectorMatch === undefined) {
      yield {
        type: 'error',
        code: 'noModel',
        message: 'The selected VS Code language model is not available.',
      };
      return;
    }
    const model = selectorMatch;

    const messages = buildLmMessages(
      api.LanguageModelChatMessage,
      typeof req.systemPrompt === 'string' ? req.systemPrompt : '',
      req.turns ?? []
    );
    if (messages.length === 0) {
      yield { type: 'error', code: 'badResponse', message: 'Nothing to send — the request contained no messages.' };
      return;
    }

    // --- streaming state -----------------------------------------------------
    const timer = this.deps.timer ?? defaultTimer;
    const startMs = Date.now();
    let streamIterator: AsyncIterator<VsLmStreamPart> | undefined; // released in finally

    // Cancellation bridge: the cooperative signal drives a real
    // CancellationTokenSource when the host provides one; without the
    // factory the stream degrades to poll-only cancellation (documented).
    let cts: VsCtsLike | undefined;
    if (typeof api.CancellationTokenSource === 'function') {
      try {
        cts = new api.CancellationTokenSource();
      } catch {
        cts = undefined;
      }
    }
    const token = cts?.token;

    const state = {
      hadFirstToken: false,
      charsOut: 0,
      cancelled: false,
      timedOut: false,
      completed: false,
      failure: undefined as { code: AIErrorCode; message: string } | undefined,
      finished: false,
    };

    // Wake machinery: lets the poll / timeout handlers end a stalled race
    // deterministically. Reset after every caught wake.
    let wakeResolve: (value: 'wake' | PromiseLike<'wake'>) => void = () => {};
    let wakePromise = new Promise<'wake'>((resolve) => { wakeResolve = resolve; });
    const wake = (): void => { wakeResolve('wake'); };
    const freshWake = (): Promise<'wake'> => {
      wakePromise = new Promise<'wake'>((resolve) => { wakeResolve = resolve; });
      return wakePromise;
    };

    /** Emits text once, remembering the first token (clears the timeout). */
    const emitText = (text: string): AIStreamEvent[] => {
      if (text.length === 0) return [];
      if (!state.hadFirstToken) {
        state.hadFirstToken = true;
        cancelFirstTimer();
      }
      state.charsOut += text.length;
      return [{ type: 'text', text }];
    };

    // First-token timeout — armed now, cleared on first emitted text.
    const cancelFirstTimer = timer.schedule(() => {
      if (state.hadFirstToken || state.finished) return;
      state.timedOut = true;
      cts?.cancel();
      wake();
    }, this.firstTokenTimeoutMs);

    // Cancellation poll — keeps running for the whole stream (mid-stream
    // cancel) so a stalled stream read still ends within one poll tick.
    let cancelPoll: () => void = () => {};
    const pollTick = (): void => {
      if (state.finished) return;
      if (signalRequested()) {
        state.cancelled = true;
        cts?.cancel(); // propagate into the Language Model request
        wake();
        return; // the wake breaks the loop; re-arming is unnecessary
      }
      cancelPoll = timer.schedule(pollTick, this.pollMs);
    };
    cancelPoll = timer.schedule(pollTick, this.pollMs);

    const errorEvent = (code: AIErrorCode, message: string, raw?: string): AIStreamEvent =>
      raw === undefined ? { type: 'error', code, message } : { type: 'error', code, message, raw };
    const timeoutEvent = (): AIStreamEvent =>
      errorEvent('timeout', `No first token arrived within ${this.firstTokenTimeoutMs} ms.`);
    const cancelledEvent = (): AIStreamEvent =>
      errorEvent('cancelled', 'Request cancelled.');

    const describeRejection = (error: unknown): { code: AIErrorCode; message: string; raw?: string } => {
      const code = classifyLmError(error);
      switch (code) {
        case 'consentDenied':
          return { code, message: 'Model access was not granted — VS Code language model permissions are missing or consent was dismissed.' };
        case 'noModel':
          return { code, message: 'The selected VS Code language model is no longer available.' };
        case 'rejected':
          return { code, message: 'The language model request was blocked.' };
        default:
          return {
            code: 'unknown',
            message: 'The VS Code language model request failed unexpectedly.',
            raw: boundedMessage(error instanceof Error ? error.message : error),
          };
      }
    };

    try {
      const response = await model.sendRequest(
        messages,
        { justification: ACCESS_JUSTIFICATION },
        token
      );

      const stream = (response as Partial<VsLmResponseLike> | undefined)?.stream;
      if (
        stream === null ||
        stream === undefined ||
        typeof (stream as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] !==
          'function'
      ) {
        state.failure = {
          code: 'badResponse',
          message: 'The VS Code language model returned an unusable response stream.',
        };
      } else {
        const iterator = (stream as AsyncIterable<VsLmStreamPart>)[Symbol.asyncIterator]();
        streamIterator = iterator;
        let pendingNext: Promise<IteratorResult<VsLmStreamPart>> | undefined;

        streaming: while (true) {
          if (signalRequested()) {
            state.cancelled = true;
            break;
          }
          if (!pendingNext) {
            pendingNext = iterator.next() as Promise<IteratorResult<VsLmStreamPart>>;
          }
          const winner = await Promise.race([pendingNext.then((r) => ({ r })), wakePromise]);
          if (winner === 'wake') {
            freshWake(); // next pass re-arms the race against a NEW wake gate
            if (state.cancelled) break;
            if (state.timedOut && !state.hadFirstToken) {
              state.failure = { code: 'timeout', message: `No first token arrived within ${this.firstTokenTimeoutMs} ms.` };
              break;
            }
            continue;
          }
          pendingNext = undefined;
          const read = (winner as { r: IteratorResult<VsLmStreamPart> }).r;
          if (read.done) {
            state.completed = true;
            break;
          }
          // Heterogeneous parts are NORMAL (tool calls, data, vendor parts);
          // only text parts are surfaced — skipping is not an error here.
          const text = extractText(read.value);
          if (text !== undefined) {
            for (const event of emitText(text)) yield event;
          }
          if (signalRequested()) {
            state.cancelled = true;
            break;
          }
        }
      }

      // --- single terminal classification point -------------------------------
      // Precedence: user cancellation, then genuine completion, then the
      // first recorded failure, then an expired first-token timer, then a
      // defensive fallback that is unreachable in practice.
      if (state.cancelled) {
        yield cancelledEvent();
      } else if (state.completed) {
        yield { type: 'done', charsOut: state.charsOut, elapsedMs: Date.now() - startMs, modelUsed: modelId };
      } else if (state.failure) {
        yield errorEvent(state.failure.code, state.failure.message);
      } else if (state.timedOut) {
        yield timeoutEvent();
      } else {
        yield errorEvent('badResponse', 'The VS Code language model stream ended unexpectedly.');
      }
    } catch (error) {
      // Transport-level throws (sendRequest rejection, stream data errors).
      // Classify — cancellation → timeout → LanguageModelError → unknown, honestly.
      if (state.cancelled || signalRequested()) {
        yield cancelledEvent();
      } else if (state.timedOut) {
        yield timeoutEvent();
      } else {
        const described = describeRejection(error);
        yield errorEvent(described.code, described.message, described.raw);
      }
    } finally {
      state.finished = true;
      cancelPoll();
      cancelFirstTimer();
      cts?.cancel(); // release any pending Language Model request I/O
      cts?.dispose();
      // Explicitly release the stream reader for custom iterable stubs as well.
      const released = streamIterator;
      if (released && typeof released.return === 'function') {
        try {
          await released.return(undefined); // best-effort release
        } catch {
          /* reader already closed */
        }
      }
    }
  }
}
