/**
 * Viva Preparation data contracts, validation and progress (P4.3).
 *
 * Pure and `vscode`-free. This module is the TRUST BOUNDARY between the AI
 * model and the UI: model output is NEVER rendered as received. Everything
 * that passes `parseVivaPreparation` is a fresh, host-built structure —
 * ids are assigned by the host, difficulty is clamped to known values,
 * malformed categories/questions are DROPPED, and an answer-less question
 * is kept but explicitly marked "must verify" rather than trusted.
 *
 * Question ids are positional (`c1.q2`): they are stable WITHIN one
 * generation and meaningless across generations, which is why progress
 * marks are reset when the preparation is regenerated.
 */

export type VivaDifficulty = 'beginner' | 'intermediate' | 'advanced';

export const VIVA_DIFFICULTIES: readonly VivaDifficulty[] = [
  'beginner',
  'intermediate',
  'advanced',
];

export interface VivaAnswer {
  /** The plain-English answer the student can say to an examiner. */
  summary: string;
  /** Deeper mechanism (optional). */
  technical?: string;
  /** Where this lives in THIS project (optional). */
  projectConnection?: string;
  /** Concrete walkthrough (optional). */
  example?: string;
  /** One likely examiner follow-up (optional). */
  followUp?: string;
}

export interface VivaQuestion {
  /** Host-assigned, positional (`c1.q2`) — NEVER model-supplied. */
  id: string;
  question: string;
  difficulty: VivaDifficulty;
  answer: VivaAnswer;
  /** TRUE when the model could not ground this in the shared context. */
  needsVerification: boolean;
  /** What the student must check in their own code (needsVerification). */
  verificationNote?: string;
}

export interface VivaCategory {
  /** Host-assigned, positional (`c1`). */
  id: string;
  title: string;
  questions: VivaQuestion[];
}

export interface VivaPreparation {
  schemaVersion: 1;
  generatedAt: string;
  categories: VivaCategory[];
}

// ---------------------------------------------------------------------------
// Caps — a friendly revision set, not a data dump
// ---------------------------------------------------------------------------

export const VIVA_CAPS: Readonly<{
  categories: number;
  questionsPerCategory: number;
  totalQuestions: number;
}> = {
  categories: 10,
  questionsPerCategory: 6,
  totalQuestions: 30,
};

// ---------------------------------------------------------------------------
// Parsing / validation
// ---------------------------------------------------------------------------

export type VivaParseResult =
  | { ok: true; preparation: VivaPreparation }
  | { ok: false; reason: string };

/** Non-empty trimmed string (missing / wrong type / all-whitespace → undefined). */
function asSentence(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Any string field, trimmed (empty collapses to undefined). */
function asText(value: unknown): string | undefined {
  return asSentence(value);
}

function asDifficulty(value: unknown): VivaDifficulty {
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase() as VivaDifficulty;
    if ((VIVA_DIFFICULTIES as readonly string[]).includes(lower)) return lower;
  }
  // Beginner-friendly fallback: an unknown level must never block a question.
  return 'beginner';
}

/** Pulls the outermost JSON object out of a possibly fenced/prose response. */
function extractJsonObject(raw: string): string | undefined {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return undefined;
  return raw.slice(start, end + 1);
}

/** Sanitizes one answer object. `false` → no usable answer at all. */
function sanitizeAnswer(
  raw: unknown
): { ok: true; answer: VivaAnswer } | { ok: false } {
  if (typeof raw !== 'object' || raw === null) return { ok: false };
  const record = raw as Record<string, unknown>;
  const summary = asSentence(record['summary']);
  if (summary === undefined) return { ok: false };
  const answer: VivaAnswer = { summary };
  const technical = asText(record['technical']);
  const projectConnection = asText(record['projectConnection']);
  const example = asText(record['example']);
  const followUp = asText(record['followUp']);
  if (technical !== undefined) answer.technical = technical;
  if (projectConnection !== undefined) answer.projectConnection = projectConnection;
  if (example !== undefined) answer.example = example;
  if (followUp !== undefined) answer.followUp = followUp;
  return { ok: true, answer };
}

const MISSING_ANSWER_NOTE =
  'The model did not provide a grounded answer for this question — prepare it yourself from your code.';

function sanitizeQuestion(raw: unknown, id: string): VivaQuestion | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const question = asSentence(record['question']);
  if (question === undefined) return undefined;

  const answered = sanitizeAnswer(record['answer']);
  const needsVerification =
    record['needsVerification'] === true || !answered.ok;
  const verificationNoteRaw = asText(record['verificationNote']);
  return {
    id,
    question,
    difficulty: asDifficulty(record['difficulty']),
    answer: answered.ok
      ? answered.answer
      : { summary: MISSING_ANSWER_NOTE },
    needsVerification,
    ...(needsVerification
      ? { verificationNote: verificationNoteRaw ?? 'No evidence in the shared context — check your project.' }
      : {}),
  };
}

/**
 * Validates and normalizes a model response into a host-owned
 * VivaPreparation. Malformed entries are dropped, not trusted; a result
 * with zero usable questions is an honest failure.
 */
export function parseVivaPreparation(raw: string): VivaParseResult {
  const text = raw.trim();
  if (text === '') {
    return { ok: false, reason: 'The model returned no content.' };
  }
  const jsonSlice = extractJsonObject(text);
  if (jsonSlice === undefined) {
    return { ok: false, reason: 'No JSON object was found in the model response.' };
  }
  let data: unknown;
  try {
    data = JSON.parse(jsonSlice);
  } catch {
    return { ok: false, reason: 'The model response was not valid JSON.' };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { ok: false, reason: 'The model response is not a preparation object.' };
  }
  const categoriesRaw = (data as { categories?: unknown })['categories'];
  if (!Array.isArray(categoriesRaw)) {
    return { ok: false, reason: 'The preparation has no categories list.' };
  }

  const categories: VivaCategory[] = [];
  let totalQuestions = 0;
  for (const categoryRaw of categoriesRaw) {
    if (categories.length >= VIVA_CAPS.categories) break;
    if (typeof categoryRaw !== 'object' || categoryRaw === null) continue;
    const category = categoryRaw as Record<string, unknown>;
    const title = asSentence(category['title']);
    if (title === undefined) continue;
    const questionsRaw = category['questions'];
    if (!Array.isArray(questionsRaw)) continue;

    const questions: VivaQuestion[] = [];
    for (const questionRaw of questionsRaw) {
      if (
        questions.length >= VIVA_CAPS.questionsPerCategory ||
        totalQuestions >= VIVA_CAPS.totalQuestions
      ) {
        break;
      }
      const id = `c${categories.length + 1}.q${questions.length + 1}`;
      const question = sanitizeQuestion(questionRaw, id);
      if (question === undefined) continue;
      questions.push(question);
      totalQuestions++;
    }
    if (questions.length === 0) continue; // drop empty categories
    categories.push({
      id: `c${categories.length + 1}`,
      title,
      questions,
    });
  }

  if (totalQuestions === 0) {
    return { ok: false, reason: 'The model returned no usable questions.' };
  }
  return {
    ok: true,
    preparation: {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      categories,
    },
  };
}

// ---------------------------------------------------------------------------
// Progress — computed from actual student actions only
// ---------------------------------------------------------------------------

export interface VivaProgressCategory {
  id: string;
  title: string;
  total: number;
  prepared: number;
}

export interface VivaProgress {
  total: number;
  prepared: number;
  remaining: number;
  percent: number;
  categories: VivaProgressCategory[];
}

/** Prepared/remain percentages derived ONLY from the student's own marks. */
export function computeProgress(
  preparation: VivaPreparation,
  preparedIds: readonly string[]
): VivaProgress {
  const marks = new Set(preparedIds);
  const categories: VivaProgressCategory[] = [];
  let total = 0;
  let prepared = 0;
  for (const category of preparation.categories) {
    let categoryPrepared = 0;
    for (const question of category.questions) {
      total++;
      if (marks.has(question.id)) categoryPrepared++;
    }
    prepared += categoryPrepared;
    categories.push({
      id: category.id,
      title: category.title,
      total: category.questions.length,
      prepared: categoryPrepared,
    });
  }
  return {
    total,
    prepared,
    remaining: total - prepared,
    percent: total === 0 ? 0 : Math.round((prepared / total) * 100),
    categories,
  };
}
