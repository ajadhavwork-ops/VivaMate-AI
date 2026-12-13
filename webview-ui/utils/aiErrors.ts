/**
 * Honest AI error-copy mapping (P4.2/P4.3) — PURE, like the rest of
 * `webview-ui/utils/`, so unit tests can pin the contract without a DOM.
 *
 * The bug this fixes: an 'unknown' AI error was ALWAYS rendered as a
 * generic "Something went wrong" line while the host's honest
 * `payload.message` — why the ask really failed (a consent note, a provider
 * gap, a bounded raw failure) — was discarded. Contract:
 * - a KNOWN code keeps the view's fixed, actionable copy (deliberate:
 *   those lines were written to be honest AND actionable);
 * - for an UNKNOWN/unmapped code the host detail WINS when present;
 * - only a reason-less error keeps the generic fallback (never blank).
 */

/** Fixed copy per known code for the AI Project Assistant chat. */
export const ASSISTANT_ERROR_COPY: Readonly<Record<string, string>> = {
  noModel:
    'No usable model is available. Pick a discovered model above (Ollama or Gemini) or check that VS Code language models are signed in.',
  consentDenied:
    'Model access is not granted, or remote processing is disabled. Hosted models (Gemini, VS Code LM) need vivaMate.aiAllowRemote — local models via Ollama always stay on your machine.',
  rejected:
    'The model request was rejected (auth, policy or rate limit). Check your provider settings.',
  timeout:
    'The model took too long to respond — no first token in time. Try again, or raise vivaMate.aiFirstTokenTimeoutSeconds.',
  unreachable:
    'The AI provider is unreachable. For Ollama, check that it is running at the configured address; for Gemini, check your network connection.',
  cancelled: 'Request cancelled.',
  budgetExceeded:
    'The prompt exceeded what the model accepts. Try a more specific question or lower the sharing amount.',
  badResponse: 'The model returned an unusable response. Try again.',
};

export const ASSISTANT_GENERIC_COPY = 'Something went wrong — try again.';

/** Fixed copy per known code for the Intelligent Viva Preparation flow. */
export const PREP_ERROR_COPY: Readonly<Record<string, string>> = {
  noModel:
    'No usable model is available. Pick a discovered model in the AI Assistant tab (Ollama or Gemini) or check that VS Code language models are signed in.',
  consentDenied:
    'Model access is not granted, or remote processing is disabled. Hosted models (Gemini, VS Code LM) need vivaMate.aiAllowRemote — local models via Ollama always stay on your machine.',
  rejected:
    'The model request was rejected (auth, policy or rate limit). Check your provider settings and try again.',
  timeout:
    'The model took too long to respond. Try again, or raise vivaMate.aiFirstTokenTimeoutSeconds.',
  unreachable:
    'The AI provider is unreachable. For Ollama, check that it is running at the configured address; for Gemini, check your network connection.',
  cancelled: 'Generation cancelled — your current preparation is untouched.',
  badResponse:
    'The model response could not be used as a preparation. Try generating again.',
};

export const PREP_GENERIC_COPY = 'Something went wrong — try generating again.';

/**
 * The honest fallback rule: fixed copy for a known code, the host's own
 * detail for an unknown one, the generic line only when there is no
 * detail to show.
 */
export function aiErrorCopy(
  fixed: Readonly<Record<string, string>>,
  generic: string,
  code: string,
  message?: string
): string {
  const known = fixed[code];
  if (known !== undefined) return known;
  const detail = message?.trim();
  if (detail !== undefined && detail !== '') return detail;
  return generic;
}
