/**
 * System-prompt composition and model resolution (P4.2).
 *
 * Pure and context-driven: the ONLY project content that enters a prompt is
 * the approved P4.1b context package handed in by the caller. Nothing here
 * reads files, fetches settings, or talks to providers.
 *
 * Honesty rule: the context package's own `sharingStatement` is included
 * verbatim, and its `notices` (e.g. "no analysis profile yet") are passed to
 * the model so answers about missing information stay honest instead of
 * hallucinated.
 */
import type { AIErrorCode, AIProvider, ProcessingLocation, ProviderKind } from './types';
import type { ResolvedAiSettings } from './settings';
import type { AiContextPackage } from './contextBuilder';

/**
 * Processing location by provider KIND — used only when no specific model
 * info is available (no model selected). Mirrors each provider's own
 * labeling invariant, which is fixed by contract:
 * - Ollama  → everything runs on the student's loopback → 'local';
 * - VS Code LM → hosted models may process off-machine and the API exposes
 *   no verifiable local marker → 'remote' (never claim local).
 */
export const KIND_PROCESSING: Record<ProviderKind, ProcessingLocation> = {
  ollama: 'local',
  'vscode-lm': 'remote',
  gemini: 'remote',
};

/** The base instruction. Fixed text — no project content, no settings leak. */
const BASE_INSTRUCTION =
  'You are VivaMate AI, a study assistant inside the student\'s VS Code. ' +
  'Answer questions about THEIR OWN project clearly, simply and concretely. ' +
  'When the shared context below contains the answer, ground your answer in it. ' +
  'When it does not, say so honestly and answer from general knowledge — never invent files, symbols or details for this project.';

/** One resolved model, or an honest refusal to stream at all. */
export type EffectiveModel =
  | { ok: true; id: string; label: string; processing?: ProcessingLocation }
  | { ok: false; code: AIErrorCode; message: string };

/**
 * Resolves the model that will answer, from REAL discovery.
 * - Model configured: it must exist among the DISCOVERED models — an
 *   unfindable model is reported as `noModel` BEFORE anything is sent.
 * - No model configured: `id` stays '' (no invented default); the provider
 *   itself reports the honest `noModel` failure if it cannot proceed.
 * `provider.listModels()` always resolves, so this never throws.
 */
export async function resolveEffectiveModel(
  settings: ResolvedAiSettings,
  provider: AIProvider
): Promise<EffectiveModel> {
  const models = await provider.listModels();
  const configured = settings.model;
  if (configured === '') {
    return { ok: true, id: '', label: 'provider default' };
  }
  const match = models.find((m) => m.id === configured);
  if (match) {
    return { ok: true, id: match.id, label: match.label, processing: match.processing };
  }
  return {
    ok: false,
    code: 'noModel',
    message:
      `The configured model "${configured}" is not currently available for the ` +
      `${settings.provider} provider. Check vivaMate.model or pick one of the available models.`,
  };
}

/** Formats one excerpt as a clearly-attributed block. */
function excerptBlock(excerpt: { relativePath: string; content: string; truncated: boolean }): string {
  const cut = excerpt.truncated ? ' (truncated)' : '';
  return `--- ${excerpt.relativePath}${cut} ---\n${excerpt.content}`;
}

/**
 * Composes the system prompt: fixed instruction + the approved context.
 * The question is NEVER included (it flows as the last `ChatTurn`).
 */
export function buildSystemPrompt(context: AiContextPackage): string {
  const parts: string[] = [BASE_INSTRUCTION, '', '=== SHARED PROJECT CONTEXT ===', context.sharingStatement + '.'];
  if (context.structure && context.structure.trim() !== '') {
    parts.push('', context.structure);
  }
  if (context.excerpts.length > 0) {
    parts.push('', 'Relevant source excerpts (sharing mode: relevant-files):');
    for (const excerpt of context.excerpts) parts.push('', excerptBlock(excerpt));
  }
  if (context.notices.length > 0) {
    parts.push('', 'Important notes:', ...context.notices.map((n) => `- ${n}`));
  }
  return parts.join('\n');
}
