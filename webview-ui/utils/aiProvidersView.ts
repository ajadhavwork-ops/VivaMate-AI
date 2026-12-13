/**
 * Provider/model view helpers (P4.2 fix) — PURE, so the honesty rules are
 * unit-testable without a DOM.
 *
 * The bug: the Assistant rendered the FIRST *configured* provider instead of
 * the one `vivaMate.provider` actually selected. With the default
 * `vscode-lm` + `aiAllowRemote: false`, Ollama is "configured" (its URL is
 * valid) but NOT selected — so the UI said "Provider: Ollama" while every
 * ask failed against the VS Code Language Model provider. The UI must render
 * the host-echoed `selectedProvider`, never a guess.
 */
import type { AiProviderStatus, AiProvidersPayload } from '../../src/ui/messages';
import type { ProviderKind } from '../../src/ai/types';

export function providerKindLabel(kind: ProviderKind): string {
  if (kind === 'vscode-lm') return 'VS Code Language Model';
  if (kind === 'gemini') return 'Gemini';
  return 'Ollama';
}

/** The provider the host says the next ask will use (never a guess). */
export function selectedProviderStatus(
  payload: AiProvidersPayload
): AiProviderStatus | undefined {
  return payload.providers.find((provider) => provider.kind === payload.selectedProvider);
}

/**
 * Providers that discovered models, with the SELECTED provider first.
 * Other providers stay listed so a model chip can switch provider+model in
 * one action (e.g. pick an Ollama model while VS Code LM is selected).
 */
export function providersWithModels(payload: AiProvidersPayload): AiProviderStatus[] {
  const withModels = payload.providers.filter((provider) => provider.models.length > 0);
  const selected = withModels.find((provider) => provider.kind === payload.selectedProvider);
  if (selected === undefined) return withModels;
  return [selected, ...withModels.filter((provider) => provider !== selected)];
}

/** True only for the exact provider+model pair the host will use. */
export function isSelectedModel(
  payload: AiProvidersPayload,
  kind: ProviderKind,
  modelId: string
): boolean {
  return payload.selectedProvider === kind && payload.selectedModel === modelId;
}

/**
 * Honest availability line: a configured provider with zero discovered
 * models is NOT "available" — discovery's own note explains why.
 */
export function providerAvailabilityText(status: AiProviderStatus): string {
  if (!status.configured) return status.note ?? 'unavailable';
  if (status.models.length > 0) return 'available';
  return status.note ?? 'available — no models discovered';
}
