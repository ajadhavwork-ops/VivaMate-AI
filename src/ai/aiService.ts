/**
 * AI service (P4.2) — the single orchestration point between the Assistant UI
 * and the P4.1 provider foundation.
 *
 * Responsibility boundaries (deliberate):
 * - This module is PURE `vscode`-free orchestration: it consumes resolved
 *   P4.1a settings (never re-reads configuration itself), a provider
 *   registry, an injected context builder (THE P4.1b `buildAiContext` flow)
 *   and an injected emit function that forwards the EXISTING P4.1a message
 *   contracts to the UI. It contains zero provider-specific code paths.
 * - Privacy: the ONLY project content that reaches a provider is produced
 *   by the injected context builder (the approved P4.1b package). This
 *   module never reads files, never widens the package, and never bypasses
 *   the sharing mode. The context's own `sharingStatement` is copied
 *   verbatim into the system prompt, so the model sees exactly what it
 *   was given.
 * - Single-flight: one AI session runs at a time. A new ask CANCELS the
 *   previous one; events of a superseded session are suppressed at the
 *   source, so the webview can never receive stale chunks that would
 *   overwrite a newer conversation.
 * - No silent fallback: ONLY the configured provider is used. If it is
 *   unavailable (`isConfigured() === false`), the honest `statusNote`
 *   becomes the error message. Providers never switch behind the user's back.
 *
 * Conversation: history arrives as existing `ChatTurn`s and is passed
 * through verbatim as request turns (current question last); the system
 * prompt (instructions + approved context) stays a separate field, exactly
 * as the AIProvider contract defines.
 */
import type {
  AIErrorCode,
  AICancellationSignal,
  AIProvider,
  AIRequest,
  ChatTurn,
  ProcessingLocation,
  ProviderKind,
} from './types';
import { IMPLEMENTED_PROVIDERS } from './types';
import type { ResolvedAiSettings, AiSharingKind } from './settings';
import type { AiContextPackage } from './contextBuilder';
import { buildSystemPrompt, KIND_PROCESSING, resolveEffectiveModel } from './aiPrompt';
import type {
  AiProvidersPayload,
  AiProviderStatus,
  AiModelSummary,
  HostToWebviewMessage,
} from '../ui/messages';

/** Narrow, honest runtime snapshot — resolved exactly ONCE per user action. */
export interface AiRuntime {
  settings: ResolvedAiSettings;
  /** Every implemented provider wired with the CURRENT settings. */
  providers: Partial<Record<ProviderKind, AIProvider>>;
}

export interface AiServiceDeps {
  /** Resolves the CURRENT runtime snapshot (settings + providers together).
   *  May be async (e.g. Gemini's key is read from SecretStorage). */
  resolveRuntime(): AiRuntime | Promise<AiRuntime>;
  /**
   * THE approved P4.1b context flow: builds the privacy-aware context
   * package for one question. No other content source may ever be used.
   */
  buildContext(
    question: string,
    signal: AICancellationSignal
  ): AiContextPackage | Promise<AiContextPackage>;
  /** Forwards a JSON message to the UI (host injects postMessage). */
  emit(message: HostToWebviewMessage): void | Promise<void>;
  /** Fresh unique session id per ask. */
  nextSessionId(): string;
}

interface MutableSignal extends AICancellationSignal {
  isCancellationRequested: boolean;
}

interface ActiveSession {
  session: string;
  signal: MutableSignal;
  /** TRUE once superseded — its events must never reach the UI again. */
  abandoned: boolean;
}

/**
 * Shared pre-stream pipeline result: context + provider + model resolved
 * once per action (P4.2 semantics, unchanged), or an honest failure, or a
 * silent supersession.
 */
interface ExchangeReady {
  kind: 'ready';
  providerKind: ProviderKind;
  provider: AIProvider;
  context: AiContextPackage;
  modelId: string;
  modelLabel: string;
  processing: ProcessingLocation;
  /** Sharing posture of the resolved settings (for UI display). */
  sharing: AiSharingKind;
  aiAllowRemote: boolean;
}

interface ExchangeFailed {
  kind: 'failed';
  code: AIErrorCode;
  message: string;
}

interface ExchangeAbandoned {
  kind: 'abandoned';
}

type ExchangeStart = ExchangeReady | ExchangeFailed | ExchangeAbandoned;

/** Everything the UI/host needs to TRUST and display an AI answer. */
export interface AiAnswerInfo {
  session: string;
  provider: ProviderKind;
  modelLabel: string;
  modelId: string;
  processing: ProcessingLocation;
  sharing: AiSharingKind;
  aiAllowRemote: boolean;
  contextShared: {
    mode: AiSharingKind;
    filesIncluded: number;
    charsIncluded: number;
  };
}

/**
 * Result of a collected (non-chat) completion — e.g. structured viva
 * preparation. Collects emit NOTHING to the UI; the caller pushes its own
 * typed message once the text is validated.
 */
export type AiCollectOutcome =
  | { status: 'collected'; text: string; info: AiAnswerInfo }
  | { status: 'failed'; code: AIErrorCode; message: string }
  | { status: 'abandoned' };


export class AiService {
  private readonly deps: AiServiceDeps;
  private active: ActiveSession | undefined;

  constructor(deps: AiServiceDeps) {
    this.deps = deps;
  }

  /** TRUE while one exchange is in flight. */
  get isBusy(): boolean {
    return this.active !== undefined;
  }

  /** The session id of the in-flight exchange, if any. */
  get activeSession(): string | undefined {
    return this.active?.session;
  }

  /**
   * Runs one full exchange: context → provider/model → stream → UI events.
   * Never throws — every failure becomes exactly one `aiError`.
   */
  async ask(question: string, history: readonly ChatTurn[] = []): Promise<void> {
    const session = this.deps.nextSessionId();
    const active = this.startSession(session);
    const signal = active.signal;
    /** Superseded sessions emit NOTHING — stale streams stay dead. */
    const emitForSession = (message: HostToWebviewMessage): void => {
      if (active.abandoned) return;
      void this.deps.emit(message);
    };
    const fail = (code: AIErrorCode, message: string): void => {
      emitForSession({ type: 'aiError', payload: { session, code, message } });
    };

    try {
      const start = await this.startExchange(question, active, signal);
      if (start.kind === 'abandoned') return; // superseded: stays silent
      if (start.kind === 'failed') {
        fail(start.code, start.message);
        return;
      }

      // Announce BEFORE the first token so the UI can bind the session.
      // NOTE: the emitted payload is the EXACT P4.2 AiStartedPayload — the
      // sharing posture fields exist only on the collect() info record.
      emitForSession({
        type: 'aiStarted',
        payload: {
          session,
          provider: start.providerKind,
          modelLabel: start.modelLabel,
          modelId: start.modelId,
          processing: start.processing,
          contextShared: {
            mode: start.context.sharing,
            filesIncluded: start.context.excerpts.length,
            charsIncluded: start.context.budget.usedChars,
          },
        },
      });

      if (signal.isCancellationRequested) {
        fail('cancelled', 'Request cancelled.');
        return;
      }

      // History keeps the conversation coherent: earlier turns first, the
      // current question LAST. The system prompt carries the instructions
      // and the approved context but NOT the question (never duplicated).
      const turns: ChatTurn[] = [...history, { role: 'user', text: question }];
      const request: AIRequest = {
        systemPrompt: buildSystemPrompt(start.context),
        turns,
        model: start.modelId,
        signal,
      };

      // Stream — provider events map 1:1 onto the message contracts.
      let terminalEmitted = false;
      for await (const event of start.provider.stream(request)) {
        if (active.abandoned) return; // superseded mid-stream: stop, emit nothing
        switch (event.type) {
          case 'text': {
            emitForSession({ type: 'aiChunk', payload: { session, text: event.text } });
            break;
          }
          case 'done': {
            terminalEmitted = true;
            emitForSession({
              type: 'aiDone',
              payload: {
                session,
                charsOut: event.charsOut,
                elapsedMs: event.elapsedMs,
                model: event.modelUsed || start.modelId,
              },
            });
            return;
          }
          case 'error': {
            terminalEmitted = true;
            fail(event.code, event.message);
            return;
          }
        }
      }

      // A generator that ends without a terminal event — honest failure.
      if (!terminalEmitted) {
        fail('badResponse', 'The AI stream ended without a completion or error.');
      }
    } catch (error) {
      // The whole ask is failure-proof: even internal mistakes reach the UI
      // as ONE error event instead of an thrown exception across the boundary.
      const raw = error instanceof Error ? error.message : String(error);
      fail('unknown', `The AI request failed unexpectedly: ${raw.slice(0, 160)}`);
    } finally {
      if (this.active?.session === session) this.active = undefined;
    }
  }

  /**
   * Collected completion for STRUCTURED workflows (P4.3 viva preparation).
   *
   * Same pipeline as `ask` — ONE runtime snapshot, THE approved context
   * flow, real model discovery, single-flight supersession and cancellation
   * — but it emits NOTHING to the UI: the host validates the collected text
   * first and pushes its own typed message. `options.systemSuffix` is
   * appended to the shared-context system prompt (the task instructions);
   * `options.userTurn` replaces the final user turn (default: the question).
   */
  async collect(
    question: string,
    options: { systemSuffix?: string; userTurn?: string } = {}
  ): Promise<AiCollectOutcome> {
    const session = this.deps.nextSessionId();
    const active = this.startSession(session);
    const signal = active.signal;
    try {
      const start = await this.startExchange(question, active, signal);
      if (start.kind === 'abandoned') return { status: 'abandoned' };
      if (start.kind === 'failed') {
        return { status: 'failed', code: start.code, message: start.message };
      }
      if (signal.isCancellationRequested) {
        return { status: 'failed', code: 'cancelled', message: 'Request cancelled.' };
      }

      let systemPrompt = buildSystemPrompt(start.context);
      const task = options.systemSuffix?.trim() ?? '';
      if (task !== '') systemPrompt += `\n\n=== TASK ===\n${task}`;
      const userTurnText = options.userTurn?.trim() ?? '';
      const userTurn = userTurnText !== '' ? userTurnText : question;

      const request: AIRequest = {
        systemPrompt,
        turns: [{ role: 'user', text: userTurn }],
        model: start.modelId,
        signal,
      };

      // Collect — text events accumulate; a terminal event decides.
      let text = '';
      for await (const event of start.provider.stream(request)) {
        if (active.abandoned) return { status: 'abandoned' };
        switch (event.type) {
          case 'text': {
            text += event.text;
            break;
          }
          case 'done': {
            return {
              status: 'collected',
              text,
              info: startExchangeInfo(session, start),
            };
          }
          case 'error': {
            return { status: 'failed', code: event.code, message: event.message };
          }
        }
      }
      // Dry stream — honest failure, same contract as ask().
      return {
        status: 'failed',
        code: 'badResponse',
        message: 'The AI stream ended without a completion or error.',
      };
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      return {
        status: 'failed',
        code: 'unknown',
        message: `The AI request failed unexpectedly: ${raw.slice(0, 160)}`,
      };
    } finally {
      if (this.active?.session === session) this.active = undefined;
    }
  }

  /**
   * Cancels the in-flight exchange (optionally only a specific one).
   * Cancelling a finished or unknown session is a no-op, never an error.
   */
  cancel(session?: string): void {
    if (!this.active) return;
    if (session !== undefined && session !== this.active.session) return;
    this.active.signal.isCancellationRequested = true;
  }

  /** Cancel on teardown (webview disposal) — no dangling provider work. */
  dispose(): void {
    this.cancel();
    this.active = undefined;
  }

  // -------------------------------------------------------------------------
  // Provider status (the Assistant availability panel)
  // -------------------------------------------------------------------------

  /**
   * Builds the honest provider overview: availability, discovered model
   * lists and the SHARING posture. Discovery runs only for CONFIGURED
   * providers; unconfigured ones just carry their status note. Always
   * resolves — discovery failures become `[]` + note (never throws).
   */
  async describeProviders(): Promise<AiProvidersPayload> {
    const runtime = await this.deps.resolveRuntime();
    const statuses: AiProviderStatus[] = [];
    for (const kind of IMPLEMENTED_PROVIDERS) {
      const provider = runtime.providers[kind];
      if (!provider) {
        statuses.push({ kind, configured: false, models: [] });
        continue;
      }
      const configured = provider.isConfigured();
      let models: AiModelSummary[] = [];
      if (configured) {
        // Provider contract: listModels ALWAYS resolves ([] = none now).
        const discovered = await provider.listModels();
        models = discovered.map((model): AiModelSummary => ({
          id: model.id,
          label: model.label,
          provider: model.provider,
          processing: model.processing,
          ...(model.maxInputTokens !== undefined
            ? { maxInputTokens: model.maxInputTokens }
            : {}),
          ...(model.isDefault !== undefined ? { isDefault: model.isDefault } : {}),
        }));
      }
      // Read the note AFTER discovery: providers record the honest reason a
      // discovery attempt failed in statusNote() (e.g. Ollama unreachable).
      // Reading it before made a failing provider look "available" with zero
      // models — another way the UI hid the real problem.
      const note = provider.statusNote();
      statuses.push({ kind, configured, ...(note ? { note } : {}), models });
    }
    return {
      providers: statuses,
      selectedProvider: runtime.settings.provider,
      selectedModel: runtime.settings.model,
      ...(runtime.settings.deferredProvider
        ? { deferredProvider: runtime.settings.deferredProvider }
        : {}),
      sharing: runtime.settings.aiSharing,
      aiAllowRemote: runtime.settings.aiAllowRemote,
    };
  }

  // --- internals -------------------------------------------------------------

  /**
   * The shared pre-stream pipeline for BOTH chat asks and collected runs:
   * ONE runtime snapshot, THE approved context, provider availability with
   * NO silent fallback, and real model discovery. Failures are honest
   * values the caller renders (or returns) — never exceptions.
   */
  private async startExchange(
    question: string,
    active: ActiveSession,
    signal: MutableSignal
  ): Promise<ExchangeStart> {
    if (signal.isCancellationRequested) {
      return { kind: 'failed', code: 'cancelled', message: 'Request cancelled before it started.' };
    }

    // 1. Resolve the runtime ONCE — settings and providers stay consistent.
    const runtime = await this.deps.resolveRuntime();
    const provider = runtime.providers[runtime.settings.provider];

    // 2. Approved context comes from the injected P4.1b flow — nothing else.
    const context = await this.deps.buildContext(question, signal);
    if (active.abandoned) return { kind: 'abandoned' };
    if (context.cancelled || signal.isCancellationRequested) {
      return { kind: 'failed', code: 'cancelled', message: 'Request cancelled.' };
    }
    if (context.question.trim() === '') {
      return { kind: 'failed', code: 'badResponse', message: 'The question is empty — nothing to ask.' };
    }

    if (!provider) {
      return {
        kind: 'failed',
        code: 'unknown',
        message: `The configured provider "${runtime.settings.provider}" is not available in this build.`,
      };
    }
    if (!provider.isConfigured()) {
      return {
        kind: 'failed',
        // The provider's OWN honest reason when it can classify it (e.g. the
        // vscode-lm remote-consent posture → 'consentDenied'); the caller's
        // statusNote stays authoritative in every case.
        code: provider.unavailabilityCode?.() ?? 'unknown',
        message: provider.statusNote() ?? 'The configured provider is not configured.',
      };
    }

    // 3. Model resolution — discovery is the honest source; a configured
    //    model must exist among the DISCOVERED models before anything is sent.
    const modelInfo = await resolveEffectiveModel(runtime.settings, provider);
    if (active.abandoned) return { kind: 'abandoned' };
    if (!modelInfo.ok) {
      return { kind: 'failed', code: modelInfo.code, message: modelInfo.message };
    }

    // Conservative processing label: provider-reported when it selected a
    // REAL model; otherwise the provider kind's documented invariant.
    return {
      kind: 'ready',
      providerKind: runtime.settings.provider,
      provider,
      context,
      modelId: modelInfo.id,
      modelLabel: modelInfo.label,
      processing: modelInfo.processing ?? KIND_PROCESSING[runtime.settings.provider],
      sharing: runtime.settings.aiSharing,
      aiAllowRemote: runtime.settings.aiAllowRemote,
    };
  }

  /** Marks any current active session as (silently) abandoned, then starts. */
  private startSession(session: string): ActiveSession {
    if (this.active) {
      this.active.signal.isCancellationRequested = true; // end the old stream
      this.active.abandoned = true; // and kill its UI events at the source
    }
    const signal: MutableSignal = { isCancellationRequested: false };
    const entry: ActiveSession = { session, signal, abandoned: false };
    this.active = entry;
    return entry;
  }
}

/** Builds the displayable "what was used / what was shared" info record. */
function startExchangeInfo(session: string, start: ExchangeReady): AiAnswerInfo {
  return {
    session,
    provider: start.providerKind,
    modelLabel: start.modelLabel,
    modelId: start.modelId,
    processing: start.processing,
    sharing: start.sharing,
    aiAllowRemote: start.aiAllowRemote,
    contextShared: {
      mode: start.context.sharing,
      filesIncluded: start.context.excerpts.length,
      charsIncluded: start.context.budget.usedChars,
    },
  };
}
