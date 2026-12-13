/**
 * Ollama provider (P4.1c) — the ONLY module in P4.1 that speaks HTTP to a
 * local Ollama server.
 *
 * Contract fidelity (src/ai/types.ts, implemented verbatim):
 * - `listModels()` ALWAYS resolves — `[]` means "none available now";
 *   failures become an honest `statusNote()`, never an exception;
 * - `stream()` never throws across its boundary — every failure is exactly
 *   ONE terminal `error` event, success is exactly ONE terminal `done`
 *   event, and no stream ever emits both;
 * - text deltas incrementally, chars as counted, `elapsedMs` measured.
 *
 * Security posture:
 * - the URL is revalidated with the P4.1a `validateOllamaUrl` immediately
 *   before EVERY request — a value that was fine a moment ago is never
 *   trusted across calls;
 * - requests use `redirect: 'error'` (3xx = refusal), and a response whose
 *   final URL left the configured loopback origin is refused outright;
 * - ONLY `origin + /api/tags` and `origin + /api/chat` are contacted —
 *   credentials, arbitrary paths, query strings and fragments can never
 *   reach the wire because the configured origin cannot contain them
 *   (P4.1a validation rejects all of those);
 * - error messages carry bounded, sanitized text — never raw URLs and
 *   never response bodies (`raw` only on `unknown`, ≤ 200 chars).
 *
 * Honest limit (restated from P4.1a): the hostname `localhost` is resolved
 * by the OPERATING SYSTEM's resolver. Validation rejects public
 * hostnames, non-loopback IP literals and IP-encoding tricks; it does NOT
 * claim DNS-level protection. This is documented, not hidden.
 *
 * No remote fallback exists: there is no code path that escalates to any
 * remote service, and no network dependency beyond the loopback fetch.
 *
 * Testability: `fetch` and the timer are injectable; defaults are
 * `globalThis.fetch` and `setTimeout`. No Ollama install is needed for
 * the unit tests (test/unit/ollamaProvider.test.ts uses mock bodies).
 *
 * Pure `vscode`-free module.
 */
import type {
  AIErrorCode,
  AIModelInfo,
  AIProvider,
  AIRequest,
  AIStreamEvent,
  ChatTurn,
} from '../types';
import { AI_TIMEOUT_BOUNDS, validateOllamaUrl } from '../settings';

// ---------------------------------------------------------------------------
// Injectables — narrow structural types (no undici/DOM type dependencies)
// ---------------------------------------------------------------------------

/** A response body chunk: real fetch yields Uint8Array; test stubs may send strings. */
export type BodyChunk = Uint8Array | string;

/**
 * The minimal HTTP response surface the provider needs. Real `Response`
 * values satisfy this; tests use plain objects with async-iterable bodies.
 */
export interface HttpResponseLike {
  status: number;
  /** Header lookup (real `Headers` satisfies this). */
  headers: { get(name: string): string | null };
  /** Final URL after any redirects, when the runtime exposes one (optional). */
  finalUrl?: string;
  /** Standard `Response.json()` when present (optional — stubs may omit). */
  json?: () => Promise<unknown>;
  /** Streamed body; `null` means an empty body. Never throwing across `stream()`. */
  body: AsyncIterable<BodyChunk> | null;
}

export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    redirect?: 'error';
  }
) => Promise<HttpResponseLike>;

/** Injectable timer — every schedule returns its own cancel function. */
export interface TimerDeps {
  schedule(handler: () => void, ms: number): () => void;
}

export interface OllamaProviderDeps {
  fetch?: FetchLike;
  timer?: TimerDeps;
  /** Max chars of ONE NDJSON line before `badResponse` (default 1 MiB). */
  ndjsonLineLimitChars?: number;
  /** Cancellation-poll cadence in ms (default 50). */
  pollIntervalMs?: number;
}

export interface OllamaProviderOptions {
  /** Raw `vivaMate.ollamaUrl` from the resolved settings — revalidated per call. */
  ollamaUrl: unknown;
  /** First-token timeout in ms (P4.1a bounds 5–600 s; default 60 s here). */
  firstTokenTimeoutMs?: number;
  deps?: OllamaProviderDeps;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TAGS_PATH = '/api/tags';
const CHAT_PATH = '/api/chat';
const DISCOVERY_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_MS = 50;
const DEFAULT_LINE_LIMIT_CHARS = 1_000_000;
const ERROR_EXCERPT_CHARS = 200;

const defaultTimer: TimerDeps = {
  schedule(handler: () => void, ms: number): () => void {
    const handle = setTimeout(handler, ms);
    return () => clearTimeout(handle);
  },
};

const isAbortLike = (error: unknown): boolean => {
  const name = (error as { name?: string } | null)?.name;
  const code = (error as { code?: string } | null)?.code;
  return name === 'AbortError' || code === 'ABORT_ERR' || code === 'ABORT';
};

/** Network-level unreachable signals (undici wraps these under a TypeError cause). */
const isUnreachableError = (error: unknown): boolean => {
  const candidates: unknown[] = [error, (error as { cause?: unknown } | null)?.cause];
  for (const candidate of candidates) {
    const code = (candidate as { code?: string } | null)?.code;
    if (
      code === 'ECONNREFUSED' ||
      code === 'ECONNRESET' ||
      code === 'ENOTFOUND' ||
      code === 'EAI_AGAIN' ||
      code === 'EHOSTUNREACH' ||
      code === 'ENETUNREACH'
    ) {
      return true;
    }
  }
  return false;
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

/** Minimal decoder surface (avoids depending on DOM lib types). */
interface DecoderLike {
  decode(input?: Uint8Array, options?: { stream?: boolean }): string;
}

/** Decodes one body chunk; string chunks pass through unchanged. */
const decodeChunk = (decoder: DecoderLike, chunk: BodyChunk): string =>
  typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });

/** Reads the whole body as text (discovery; body stubs included). */
const readAllText = async (body: AsyncIterable<BodyChunk>): Promise<string> => {
  const decoder: DecoderLike = new TextDecoder('utf-8');
  let text = '';
  for await (const chunk of body) text += decodeChunk(decoder, chunk);
  text += decoder.decode(); // flush any retained multi-byte sequence
  return text;
};

// ---------------------------------------------------------------------------
// NDJSON line classification
// ---------------------------------------------------------------------------

type LineOutcome =
  | { kind: 'ok'; events: AIStreamEvent[]; sawDone: boolean }
  | { kind: 'fail'; code: AIErrorCode; message: string };

const okLine = (events: AIStreamEvent[], sawDone: boolean): LineOutcome =>
  ({ kind: 'ok', events, sawDone });
const failLine = (code: AIErrorCode, message: string): LineOutcome =>
  ({ kind: 'fail', code, message });

/**
 * Classifies ONE parsed NDJSON object per the documented Ollama shape:
 * - `{message:{content}, done:false}` → text delta;
 * - `{message:{content}, done:true}`  (final line, content usually '') → done;
 * - `{error: ...}`                     → Ollama-side failure → `rejected`;
 * - anything else                      → `badResponse` (no silent skipping).
 *
 * Leniency: a `done:true` line may omit `message` entirely (proxy drift) —
 * Ollama's own contract is `done:true` ends the stream.
 */
function classifyNdjsonLine(
  parsedLine: unknown,
  emit: (text: string) => AIStreamEvent[]
): LineOutcome {
  if (!isRecord(parsedLine)) {
    return failLine('badResponse', 'Ollama stream contained a non-object line.');
  }
  if (parsedLine.error !== undefined) {
    return failLine(
      'rejected',
      `Ollama reported an error: ${boundedMessage(parsedLine.error)}`
    );
  }
  const rawDone = parsedLine.done;
  if (rawDone !== undefined && typeof rawDone !== 'boolean') {
    return failLine('badResponse', 'Ollama stream had a non-boolean done field.');
  }
  const message = parsedLine.message;
  if (!isRecord(message) || typeof message.content !== 'string') {
    if (rawDone === true) return okLine([], true); // lenient terminal line
    return failLine('badResponse', 'Ollama stream line was missing message.content.');
  }
  const content = message.content;
  if (rawDone === true) return okLine(emit(content), true);
  return okLine(emit(content), false);
}

/** Builds the `/api/chat` request body — model, messages, streaming. */
export function chatRequestBody(req: AIRequest, modelId: string): {
  model: string;
  messages: Array<{ role: string; content: string }>;
  stream: boolean;
  num_predict?: number;
} {
  const messages: Array<{ role: string; content: string }> = [];
  if (typeof req.systemPrompt === 'string' && req.systemPrompt.length > 0) {
    messages.push({ role: 'system', content: req.systemPrompt });
  }
  for (const turn of (req.turns ?? []) as readonly ChatTurn[]) {
    messages.push({ role: turn.role, content: turn.text });
  }
  const body: {
    model: string;
    messages: Array<{ role: string; content: string }>;
    stream: boolean;
    num_predict?: number;
  } = { model: modelId, messages, stream: true };
  if (typeof req.maxOutputTokens === 'number' && Number.isFinite(req.maxOutputTokens)) {
    body.num_predict = Math.round(req.maxOutputTokens);
  }
  return body;
}

/** TRUE when the response must be refused: any 3xx, or a final URL that left home. */
export function isRedirectRefusal(
  response: HttpResponseLike,
  requestedOrigin: string
): boolean {
  if (response.status >= 300 && response.status < 400) return true;
  const finalUrl = response.finalUrl;
  if (typeof finalUrl === 'string' && finalUrl !== '') {
    try {
      return new URL(finalUrl).origin !== requestedOrigin;
    } catch {
      return true; // unparseable final URL — refuse rather than trust
    }
  }
  return false;
}

/** Discovery result extraction: undefined = structure invalid (never fabricated). */
function extractModelNames(
  parsed: unknown
): { names: string[]; invalidEntries: number } | undefined {
  if (!isRecord(parsed) || !Array.isArray(parsed.models)) return undefined;
  const names: string[] = [];
  let invalidEntries = 0;
  for (const entry of parsed.models as unknown[]) {
    if (
      isRecord(entry) &&
      typeof entry.name === 'string' &&
      entry.name.trim() !== ''
    ) {
      names.push(entry.name);
    } else {
      invalidEntries += 1;
    }
  }
  return { names, invalidEntries };
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export class OllamaProvider implements AIProvider {
  readonly kind = 'ollama' as const;

  private readonly rawOllamaUrl: string;
  private readonly firstTokenTimeoutMs: number;
  private readonly lineLimitChars: number;
  private readonly pollMs: number;
  private readonly deps: OllamaProviderDeps;
  /** Honest unavailability note from the LAST discovery attempt. */
  private lastNote: string | undefined;

  constructor(options: OllamaProviderOptions) {
    this.rawOllamaUrl = typeof options.ollamaUrl === 'string' ? options.ollamaUrl : '';
    this.firstTokenTimeoutMs =
      typeof options.firstTokenTimeoutMs === 'number' &&
      Number.isFinite(options.firstTokenTimeoutMs) &&
      options.firstTokenTimeoutMs > 0
        ? options.firstTokenTimeoutMs
        : AI_TIMEOUT_BOUNDS.default * 1000;
    this.deps = options.deps ?? {};
    this.lineLimitChars =
      typeof this.deps.ndjsonLineLimitChars === 'number' &&
      Number.isFinite(this.deps.ndjsonLineLimitChars) &&
      this.deps.ndjsonLineLimitChars > 0
        ? this.deps.ndjsonLineLimitChars
        : DEFAULT_LINE_LIMIT_CHARS;
    this.pollMs =
      typeof this.deps.pollIntervalMs === 'number' &&
      Number.isFinite(this.deps.pollIntervalMs) &&
      this.deps.pollIntervalMs > 0
        ? this.deps.pollIntervalMs
        : DEFAULT_POLL_MS;
  }

  // --- AIProvider: identity & availability ---------------------------------

  isConfigured(): boolean {
    return this.resolveOrigin().ok;
  }

  statusNote(): string | undefined {
    if (!this.resolveOrigin().ok) {
      return 'The Ollama URL setting is invalid — set vivaMate.ollamaUrl to an allowed local address.';
    }
    return this.lastNote;
  }

  /** Revalidates the raw URL — called before EVERY network request. */
  private resolveOrigin(): { ok: true; origin: string } | { ok: false; reason: string } {
    const check = validateOllamaUrl(this.rawOllamaUrl);
    return check.ok ? { ok: true, origin: check.url } : { ok: false, reason: check.reason };
  }

  private fetchFn(): FetchLike | undefined {
    return this.deps.fetch ?? (globalThis.fetch as FetchLike | undefined);
  }

  // --- Model discovery ------------------------------------------------------

  async listModels(): Promise<AIModelInfo[]> {
    const origin = this.resolveOrigin();
    if (!origin.ok) {
      // The URL-level reason lives in statusNote(); nothing extra to record.
      return [];
    }
    const fetchFn = this.fetchFn();
    if (!fetchFn) {
      this.lastNote = 'No HTTP runtime is available in this environment.';
      return [];
    }
    const controller = new AbortController();
    const cancelTimer = this.deps.timer?.schedule(() => controller.abort(), DISCOVERY_TIMEOUT_MS) ??
      defaultTimer.schedule(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
    try {
      const response = await fetchFn(origin.origin + TAGS_PATH, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: controller.signal,
      });
      if (isRedirectRefusal(response, origin.origin)) {
        this.lastNote = 'Ollama discovery was refused: redirects are not allowed.';
        return [];
      }
      if (response.status < 200 || response.status > 299) {
        this.lastNote = `Ollama discovery returned HTTP ${response.status}.`;
        return [];
      }
      let parsed: unknown;
      try {
        if (typeof response.json === 'function') {
          parsed = await response.json();
        } else if (response.body) {
          parsed = JSON.parse(await readAllText(response.body));
        } else {
          this.lastNote = 'Ollama discovery returned an empty body.';
          return [];
        }
      } catch {
        this.lastNote = 'Ollama /api/tags response could not be parsed as JSON.';
        return [];
      }
      const extracted = extractModelNames(parsed);
      if (!extracted) {
        this.lastNote = 'Ollama /api/tags returned an unexpected response structure.';
        return [];
      }
      if (extracted.names.length === 0) {
        this.lastNote =
          extracted.invalidEntries > 0
            ? 'Ollama /api/tags listed entries but none had a usable model name.'
            : 'Ollama is reachable but reports no installed models.';
        return [];
      }
      this.lastNote = undefined;
      return extracted.names.map(
        (name): AIModelInfo => ({
          id: name,
          label: name,
          provider: 'ollama',
          processing: 'local', // loopback Ollama — content stays on this machine
        })
      );
    } catch (error) {
      this.lastNote = isAbortLike(error)
        ? 'Ollama discovery did not finish in time.'
        : 'Ollama is not reachable — is the local Ollama server running?';
      return [];
    } finally {
      cancelTimer();
      controller.abort();
    }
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
    const origin = this.resolveOrigin();
    if (!origin.ok) {
      yield {
        type: 'error',
        code: 'unreachable',
        message: 'Ollama is not usable: the URL setting is invalid — set vivaMate.ollamaUrl to an allowed local address.',
      };
      return; // no remote fallback, ever
    }
    const modelId = typeof req.model === 'string' ? req.model.trim() : '';
    if (modelId === '') {
      yield { type: 'error', code: 'noModel', message: 'No Ollama model was selected — discover models first.' };
      return;
    }
    const fetchFn = this.fetchFn();
    if (!fetchFn) {
      yield { type: 'error', code: 'unknown', message: 'No HTTP runtime is available in this environment.' };
      return;
    }

    // --- streaming state -----------------------------------------------------
    const timer = this.deps.timer ?? defaultTimer;
    const controller = new AbortController();
    const startMs = Date.now();
    let bodyIterator: AsyncIterator<BodyChunk> | undefined; // released in finally
    const state = {
      sawDone: false,
      hadFirstToken: false,
      charsOut: 0,
      cancelled: false,
      timedOut: false,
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

    // First-token timeout — armed now, cleared on first emitted text.
    const cancelFirstTimer = timer.schedule(() => {
      if (state.hadFirstToken || state.finished) return;
      state.timedOut = true;
      controller.abort();
      wake();
    }, this.firstTokenTimeoutMs);

    // Cancellation poll — keeps running for the whole stream (mid-stream
    // cancel) so a stalled body read still ends within one poll tick.
    let cancelPoll: () => void = () => {};
    const pollTick = (): void => {
      if (state.finished) return;
      if (signalRequested()) {
        state.cancelled = true;
        controller.abort();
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

    const consumeLine = (raw: string): LineOutcome => {
      let parsedLine: unknown;
      try {
        parsedLine = JSON.parse(raw);
      } catch {
        return failLine('badResponse', 'Ollama stream contained a malformed JSON line.');
      }
      return classifyNdjsonLine(parsedLine, emitText);
    };

    try {
      const response = await fetchFn(origin.origin + CHAT_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify(chatRequestBody(req, modelId)),
        redirect: 'error',
        signal: controller.signal,
      });

      if (isRedirectRefusal(response, origin.origin)) {
        state.failure = { code: 'rejected', message: 'Ollama request was refused: redirects are not allowed.' };
      } else if (response.status < 200 || response.status > 299) {
        state.failure = { code: 'rejected', message: `Ollama returned HTTP ${response.status}.` };
      } else if (!response.body) {
        state.failure = { code: 'badResponse', message: 'Ollama returned an empty response body.' };
      }

      if (!state.failure) {
        const decoder = new TextDecoder('utf-8');
        const iterator = response.body![Symbol.asyncIterator]();
        bodyIterator = iterator;
        let buffer = '';
        let pendingNext: Promise<IteratorResult<BodyChunk>> | undefined;

        streaming: while (true) {
          if (signalRequested()) {
            state.cancelled = true;
            break;
          }
          if (!pendingNext) pendingNext = iterator.next() as Promise<IteratorResult<BodyChunk>>;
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
          const read = (winner as { r: IteratorResult<BodyChunk> }).r;
          if (read.done) break;
          buffer += decodeChunk(decoder, read.value);

          // Drain every complete line currently buffered.
          let newlineAt = buffer.indexOf('\n');
          while (newlineAt >= 0) {
            const line = buffer.slice(0, newlineAt).trim();
            buffer = buffer.slice(newlineAt + 1);
            newlineAt = buffer.indexOf('\n');
            if (line === '') continue; // empty lines are legal framing noise
            if (line.length > this.lineLimitChars) {
              state.failure = {
                code: 'badResponse',
                message: 'Ollama stream contained a line over the size safety limit.',
              };
              break streaming;
            }
            const outcome = consumeLine(line);
            if (outcome.kind === 'fail') {
              if (!state.failure) state.failure = { code: outcome.code, message: outcome.message };
              break streaming;
            }
            for (const event of outcome.events) yield event;
            if (outcome.sawDone) {
              state.sawDone = true;
              break streaming;
            }
          }
          // Unbounded-buffer guard: a line with no newline yet still bounded.
          if (buffer.length > this.lineLimitChars) {
            state.failure = {
              code: 'badResponse',
              message: 'Ollama stream contained a line over the size safety limit.',
            };
            break streaming;
          }
          if (signalRequested()) {
            state.cancelled = true;
            break;
          }
        }

        // Flush the decoder's retained bytes into any final partial line.
        buffer += decoder.decode();

        // Partial final line (no trailing '\n'): consume it when the stream
        // ended cleanly — never after a failure, cancellation or done.
        if (!state.failure && !state.cancelled && !state.sawDone && buffer.trim() !== '') {
          const leftover = buffer.trim();
          if (leftover.length > this.lineLimitChars) {
            state.failure = {
              code: 'badResponse',
              message: 'Ollama stream contained a line over the size safety limit.',
            };
          } else {
            const outcome = consumeLine(leftover);
            if (outcome.kind === 'fail') {
              state.failure = { code: outcome.code, message: outcome.message };
            } else {
              for (const event of outcome.events) yield event;
              if (outcome.sawDone) state.sawDone = true;
            }
          }
          buffer = '';
        }
      }

      // --- single terminal classification point -------------------------------
      // Precedence: user cancellation, then genuine completion, then the
      // first recorded failure, then an expired first-token timer, then the
      // honest "ended without a done line" fallback.
      if (state.cancelled) {
        yield cancelledEvent();
      } else if (state.sawDone) {
        yield { type: 'done', charsOut: state.charsOut, elapsedMs: Date.now() - startMs, modelUsed: modelId };
      } else if (state.failure) {
        yield errorEvent(state.failure.code, state.failure.message);
      } else if (state.timedOut) {
        yield timeoutEvent();
      } else {
        yield errorEvent('badResponse', 'Ollama stream ended without a valid final done response.');
      }
    } catch (error) {
      // Transport-level throws only (fetch body/read races). Classify —
      // cancellation → timeout → unreachable → unknown, honestly.
      if (state.cancelled || signalRequested()) {
        yield cancelledEvent();
      } else if (state.timedOut) {
        yield timeoutEvent();
      } else if (isUnreachableError(error)) {
        yield errorEvent('unreachable', 'Ollama is not reachable — is the local Ollama server running?');
      } else {
        yield errorEvent(
          'unknown',
          'The Ollama stream failed unexpectedly.',
          boundedMessage(error instanceof Error ? error.message : error)
        );
      }
    } finally {
      state.finished = true;
      cancelPoll();
      cancelFirstTimer();
      controller.abort(); // release any pending transport I/O (real fetch bodies)
      // Explicitly release the reader for custom body stubs as well.
      const released = bodyIterator;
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
