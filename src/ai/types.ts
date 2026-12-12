/**
 * AI provider contracts (P4.1a) — the provider-independent layer.
 *
 * Single source of truth for:
 * - which provider kinds are implemented (vscode-lm, ollama, gemini);
 * - the one streaming shape every adapter must emit (AIStreamEvent);
 * - the honest error codes the UI can present without guessing.
 *
 * Deliberately `vscode`-free: providers receive a structurally compatible
 * cancellation signal (the same shape `src/analysis/contentReader.ts`
 * exports as `SignalLike`, and `vscode.CancellationToken` satisfies),
 * and all adapter-specific machinery (language-model payload objects,
 * fetch call plumbing, request headers) stays private to each adapter.
 *
 * Privacy note (P4.1 architecture, fixed decisions):
 * - `processing` distinguishes what the STUDENT can honestly be told:
 *   'remote' = content leaves the machine (VS Code LM / Copilot-hosted),
 *   'local'  = content stays on the machine (Ollama on loopback).
 *   The consent UI must display this — it is a contract field, not a hint.
 */

/** Implemented providers; `openai-compatible` is deferred. */
export type ProviderKind = 'vscode-lm' | 'ollama' | 'gemini';

export const IMPLEMENTED_PROVIDERS: readonly ProviderKind[] = ['vscode-lm', 'ollama', 'gemini'];

/** Where the model physically runs — drives the LOCAL/REMOTE badge and consent. */
export type ProcessingLocation = 'local' | 'remote';

/** One discoverable model. `id` is provider-specific; `label` is for humans. */
export interface AIModelInfo {
  id: string;
  label: string;
  provider: ProviderKind;
  processing: ProcessingLocation;
  /** Upper bound of acceptable input when the provider reports one. */
  maxInputTokens?: number;
  /** True when the provider would use this model if none is chosen. */
  isDefault?: boolean;
}

/** One side of a chat exchange. Text only — adapters may hard-wrap formats. */
export interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
}

/**
 * Structurally compatible cancellation (satisfied by
 * `vscode.CancellationToken` and `AbortSignal`-derived adapters alike).
 * Checked between steps; providers must abort streaming promptly.
 */
export interface AICancellationSignal {
  readonly isCancellationRequested: boolean;
}

/** A ready-to-send request. The system prompt covers instructions + context. */
export interface AIRequest {
  /** Instructions AND any student-consented project context. */
  systemPrompt: string;
  turns: readonly ChatTurn[];
  /** Provider-specific model id; empty/undefined = provider default. */
  model?: string;
  /** Soft cap on generated text; providers may slightly overshoot. */
  maxOutputTokens?: number;
  /** Cooperative cancellation — honored between and during stream chunks. */
  signal: AICancellationSignal;
}

/** Machine-readable failure taxonomy — the UI maps these to honest copy. */
export type AIErrorCode =
  /** No model matched the discovery (nothing signed in / none installed). */
  | 'noModel'
  /** The user dismissed the model-access consent dialog (VS Code LM). */
  | 'consentDenied'
  /** Provider rejected the request (auth, policy, rate limit). */
  | 'rejected'
  /** The student cancelled (or the session was superseded). */
  | 'cancelled'
  /** No first (or subsequent) token within the configured timeout. */
  | 'timeout'
  /** Provider not reachable (Ollama missing/offline at its URL). */
  | 'unreachable'
  /** Response could not be parsed (bad NDJSON, protocol drift). */
  | 'badResponse'
  /** The assembled prompt exceeded what the provider/model accepts. */
  | 'budgetExceeded'
  /** Anything not covered above — raw details carried for diagnosis. */
  | 'unknown';

export type AIStreamEvent =
  /** Delta of generated text (adapters flush at their own cadence). */
  | { type: 'text'; text: string }
  /** Normal termination with measured outcome — carries no error. */
  | { type: 'done'; charsOut: number; elapsedMs: number; modelUsed: string }
  /** Terminal, non-throwing failure. Emitted at most once per request. */
  | { type: 'error'; code: AIErrorCode; message: string; raw?: string };

/**
 * The provider contract every P4.1 adapter implements.
 *
 * Honesty rules:
 * - `listModels()` ALWAYS resolves (even `[]`); it never throws — an
 *   unavailable provider is a STATE, not an exception;
 * - `statusNote()` returns ONE human line explaining unavailability, and
 *   `undefined` when the provider looks usable;
 * - `stream()` never throws across the boundary — failures arrive as a
 *   terminal `error` event so orchestrators stay uniform.
 */
export interface AIProvider {
  readonly kind: ProviderKind;
  /** True when discovery and calls may be attempted (configuration only). */
  isConfigured(): boolean;
  /** One-line honest unavailability explanation, or undefined when usable. */
  statusNote(): string | undefined;
  /**
   * WHY the provider is unavailable, as the honest error-code reason —
   * e.g. 'consentDenied' when a privacy posture blocks it. Undefined when
   * the provider is usable OR the reason has no better taxonomy bucket
   * than the service's 'unknown' fallback. Optional: adapters that cannot
   * classify may omit it, keeping the prior 'unknown' + statusNote() shape.
   */
  unavailabilityCode?(): AIErrorCode | undefined;
  /** Discover models. Always resolves; `[]` means "none available now". */
  listModels(): Promise<AIModelInfo[]>;
  /** Stream a completion. Terminal states are `done`/`error` events only. */
  stream(req: AIRequest): AsyncIterable<AIStreamEvent>;
}
