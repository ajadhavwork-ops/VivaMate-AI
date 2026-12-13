/**
 * Model selection (P4.2 fix) — PURE, so the invariant is unit-testable
 * without a VS Code host.
 *
 * A discovered model belongs to exactly ONE provider, so a model pick must
 * write BOTH `vivaMate.provider` and `vivaMate.model` together. Dropping the
 * provider here was the persistent Assistant failure: clicking an Ollama
 * model stored its id while `vivaMate.provider` stayed `vscode-lm`, so every
 * ask ran against the wrong provider (failing with a VS Code Language Model
 * consent/no-model error while the UI showed Ollama).
 */
import { IMPLEMENTED_PROVIDERS, type ProviderKind } from '../ai/types';

export interface ModelSelectionPatch {
  provider: ProviderKind;
  /** `undefined` clears `vivaMate.model` (provider default). */
  model: string | undefined;
}

/**
 * The exact two-setting patch for a model pick, or `undefined` when the
 * provider is not implemented (deferred/unknown values are never written —
 * that would make settings drift into the deferred-provider fallback).
 */
export function modelSelectionPatch(
  provider: ProviderKind,
  modelId: string
): ModelSelectionPatch | undefined {
  if (!IMPLEMENTED_PROVIDERS.includes(provider)) return undefined;
  const trimmed = typeof modelId === 'string' ? modelId.trim() : '';
  return { provider, model: trimmed === '' ? undefined : trimmed };
}
