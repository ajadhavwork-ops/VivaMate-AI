/**
 * Mock Viva domain logic (P5.1 Step 1) — pure, deterministic and
 * `vscode`-free.
 *
 * This module is the host-side TRUST BOUNDARY between the AI model and the
 * Mock Viva session:
 * - model evaluations are parsed, clamped and bounded before anything is
 *   recorded;
 * - prepared viva questions are selected without duplicates, preferring the
 *   student's explicitly prepared set;
 * - difficulty adapts deterministically from measured scores;
 * - the session state machine can be exercised without VS Code, providers,
 *   the webview or the network.
 *
 * No project content is created here. Reference answers are copied from the
 * already-validated `VivaPreparation` snapshot.
 */
import {
  isAiSharingKind,
  isProviderKind,
  type AiSharingKind,
} from './settings';
import type { ProviderKind } from './types';
import {
  VIVA_DIFFICULTIES,
  type VivaAnswer,
  type VivaDifficulty,
  type VivaPreparation,
  type VivaQuestion,
} from './vivaPreparation';

// ---------------------------------------------------------------------------
// Limits and constants
// ---------------------------------------------------------------------------

export const MOCK_VIVA_MAX_SCORE = 10;

export const MOCK_VIVA_LIMITS = {
  /** Maximum preparation questions in one session. */
  questions: 8,
  /** Maximum AI-generated follow-up questions in one session. */
  followUps: 3,
  /** Maximum characters stored for a student answer. */
  answerChars: 4000,
  /** Maximum characters kept for one question. */
  questionChars: 1000,
  /** Maximum characters kept for evaluation feedback. */
  feedbackChars: 1000,
  /** Maximum number of strengths/improvements kept per evaluation. */
  listItems: 5,
  /** Maximum characters kept for one strength/improvement. */
  listItemChars: 240,
  /** Maximum characters kept for a follow-up question. */
  followUpChars: 400,
  /** Maximum completed sessions retained in local history. */
  historySessions: 20,
} as const;

// ---------------------------------------------------------------------------
// Data contracts
// ---------------------------------------------------------------------------

export type MockVivaQuestionKind = 'preparation' | 'follow-up';
export type MockVivaQuestionSource = 'prepared' | 'all';

/** One host-owned question in a mock session. */
export interface MockVivaQuestion {
  /** Unique within the session. */
  id: string;
  /** The preparation question this follow-up came from, when applicable. */
  sourceQuestionId?: string;
  categoryTitle: string;
  question: string;
  difficulty: VivaDifficulty;
  /** Host-validated reference answer from the preparation snapshot. */
  referenceAnswer?: VivaAnswer;
  needsVerification: boolean;
  kind: MockVivaQuestionKind;
}

/** Strictly validated model evaluation for one answer. */
export interface MockVivaEvaluation {
  /** Integer 0..10. */
  score: number;
  maxScore: number;
  feedback: string;
  strengths: string[];
  improvements: string[];
  /** Present only when the follow-up will actually be asked. */
  followUp?: string;
}

/** One answered question, as persisted and summarized. */
export interface MockVivaAnswerRecord {
  questionId: string;
  sourceQuestionId?: string;
  categoryTitle: string;
  question: string;
  difficulty: VivaDifficulty;
  answer: string;
  score: number;
  maxScore: number;
  feedback: string;
  strengths: string[];
  improvements: string[];
  answeredAt: string;
}

export interface MockVivaDifficultySummary {
  difficulty: VivaDifficulty;
  answered: number;
  averageScore: number;
}

export interface MockVivaCategorySummary {
  categoryTitle: string;
  answered: number;
  averageScore: number;
}

/** Measured summary derived ONLY from recorded answers. */
export interface MockVivaSessionSummary {
  answered: number;
  averageScore: number;
  maxScore: number;
  percent: number;
  byDifficulty: MockVivaDifficultySummary[];
  byCategory: MockVivaCategorySummary[];
  strengths: string[];
  improvements: string[];
}

/** Schema-versioned, locally persisted session record. */
export interface MockVivaSessionRecord {
  schemaVersion: 1;
  sessionId: string;
  startedAt: string;
  finishedAt: string;
  questionSource: MockVivaQuestionSource;
  provider: ProviderKind;
  modelLabel: string;
  sharing: AiSharingKind;
  aiAllowRemote: boolean;
  answers: MockVivaAnswerRecord[];
  summary: MockVivaSessionSummary;
}

/** Runtime metadata captured per action (never contains secrets). */
export interface MockVivaRuntimeMeta {
  provider: ProviderKind;
  modelLabel: string;
  sharing: AiSharingKind;
  aiAllowRemote: boolean;
}

/** Pure in-memory session state; the host owns the only live instance. */
export interface MockVivaSessionState {
  sessionId: string;
  startedAt: string;
  preparationGeneratedAt: string;
  questionSource: MockVivaQuestionSource;
  pool: readonly MockVivaQuestion[];
  current: MockVivaQuestion;
  answers: readonly MockVivaAnswerRecord[];
  targetDifficulty: VivaDifficulty;
  pendingFollowUp?: MockVivaQuestion;
  lastEvaluation?: MockVivaEvaluation;
  followUpCount: number;
  provider: ProviderKind;
  modelLabel: string;
  sharing: AiSharingKind;
  aiAllowRemote: boolean;
}

export type MockVivaCreateResult =
  | { ok: true; state: MockVivaSessionState }
  | {
      ok: false;
      code: 'noPreparation' | 'noQuestions';
      message: string;
    };

export type MockVivaParseResult =
  | { ok: true; evaluation: MockVivaEvaluation }
  | { ok: false; reason: string };

export interface MockVivaQuestionSelection {
  questions: MockVivaQuestion[];
  source: MockVivaQuestionSource;
}

// ---------------------------------------------------------------------------
// Small validation helpers
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function boundedText(value: unknown, maxChars: number): string | undefined {
  const text = asString(value);
  if (text === undefined) return undefined;
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

/** Like boundedText, but an empty string is a legitimate stored value. */
function boundedAllowEmptyText(
  value: unknown,
  maxChars: number
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
}

function boundedList(
  value: unknown,
  maxItems: number,
  maxChars: number
): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const text = boundedText(entry, maxChars);
    if (text === undefined) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(text);
    if (result.length >= maxItems) break;
  }
  return result;
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(MOCK_VIVA_MAX_SCORE, Math.max(0, Math.round(value)));
}

function parseScore(value: unknown): number | undefined {
  let numeric: number;
  if (typeof value === 'number') {
    numeric = value;
  } else if (typeof value === 'string' && value.trim() !== '') {
    numeric = Number(value);
  } else {
    return undefined;
  }
  if (!Number.isFinite(numeric)) return undefined;
  return clampScore(numeric);
}

function isDifficulty(value: unknown): value is VivaDifficulty {
  return (
    typeof value === 'string' &&
    (VIVA_DIFFICULTIES as readonly string[]).includes(value)
  );
}

function difficultyIndex(value: VivaDifficulty): number {
  const index = VIVA_DIFFICULTIES.indexOf(value);
  return index === -1 ? 0 : index;
}

function difficultyAt(index: number): VivaDifficulty {
  const clamped = Math.min(
    VIVA_DIFFICULTIES.length - 1,
    Math.max(0, index)
  );
  return VIVA_DIFFICULTIES[clamped] ?? 'beginner';
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Pulls the outermost JSON object out of a possibly fenced/prose response. */
function extractJsonObject(raw: string): string | undefined {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return undefined;
  return raw.slice(start, end + 1);
}

// ---------------------------------------------------------------------------
// Strict model-output validation
// ---------------------------------------------------------------------------

/**
 * Validates one model evaluation. The raw output is NEVER trusted:
 * - JSON must contain an object with a valid numeric score;
 * - the score is rounded and clamped to 0..10;
 * - feedback is required and bounded;
 * - strengths/improvements are bounded lists (wrong types become empty);
 * - follow-up is optional and bounded.
 */
export function parseMockVivaEvaluation(raw: string): MockVivaParseResult {
  const text = raw.trim();
  if (text === '') {
    return { ok: false, reason: 'The model returned no content.' };
  }

  const jsonSlice = extractJsonObject(text);
  if (jsonSlice === undefined) {
    return {
      ok: false,
      reason: 'No JSON object was found in the model response.',
    };
  }

  let data: unknown;
  try {
    data = JSON.parse(jsonSlice);
  } catch {
    return { ok: false, reason: 'The model response was not valid JSON.' };
  }

  const record = asRecord(data);
  if (record === undefined) {
    return {
      ok: false,
      reason: 'The model response is not an evaluation object.',
    };
  }

  const score = parseScore(record['score']);
  if (score === undefined) {
    return { ok: false, reason: 'The evaluation has no valid score.' };
  }

  const feedback = boundedText(
    record['feedback'],
    MOCK_VIVA_LIMITS.feedbackChars
  );
  if (feedback === undefined) {
    return { ok: false, reason: 'The evaluation has no usable feedback.' };
  }

  const followUp = boundedText(
    record['followUp'],
    MOCK_VIVA_LIMITS.followUpChars
  );

  const evaluation: MockVivaEvaluation = {
    score,
    maxScore: MOCK_VIVA_MAX_SCORE,
    feedback,
    strengths: boundedList(
      record['strengths'],
      MOCK_VIVA_LIMITS.listItems,
      MOCK_VIVA_LIMITS.listItemChars
    ),
    improvements: boundedList(
      record['improvements'],
      MOCK_VIVA_LIMITS.listItems,
      MOCK_VIVA_LIMITS.listItemChars
    ),
    ...(followUp !== undefined ? { followUp } : {}),
  };
  return { ok: true, evaluation };
}

// ---------------------------------------------------------------------------
// Question selection
// ---------------------------------------------------------------------------

function selectQuestions(
  entries: ReadonlyArray<{ question: VivaQuestion; categoryTitle: string }>
): MockVivaQuestion[] {
  const result: MockVivaQuestion[] = [];
  const seenIds = new Set<string>();
  const seenText = new Set<string>();

  for (const { question, categoryTitle } of entries) {
    if (seenIds.has(question.id)) continue;

    const text = boundedText(question.question, MOCK_VIVA_LIMITS.questionChars);
    if (text === undefined) continue;

    const textKey = text.toLowerCase();
    if (seenText.has(textKey)) continue;

    seenIds.add(question.id);
    seenText.add(textKey);
    result.push({
      id: question.id,
      categoryTitle,
      question: text,
      difficulty: question.difficulty,
      ...(question.answer !== undefined
        ? { referenceAnswer: { ...question.answer } }
        : {}),
      needsVerification: question.needsVerification,
      kind: 'preparation',
    });

    if (result.length >= MOCK_VIVA_LIMITS.questions) break;
  }

  return result;
}

/**
 * Selects the questions for one session:
 * - valid prepared ids win (in preparation order);
 * - otherwise every available question is used;
 * - duplicate ids and duplicate question text are removed;
 * - the session cap is applied.
 */
export function collectMockVivaQuestions(
  preparation: VivaPreparation,
  preparedIds: readonly string[] = []
): MockVivaQuestionSelection {
  const flattened: Array<{ question: VivaQuestion; categoryTitle: string }> =
    [];
  for (const category of preparation.categories) {
    for (const question of category.questions) {
      flattened.push({ question, categoryTitle: category.title });
    }
  }

  const prepared = new Set(preparedIds);
  const validPrepared = flattened.filter(({ question }) =>
    prepared.has(question.id)
  );

  let source: MockVivaQuestionSource =
    validPrepared.length > 0 ? 'prepared' : 'all';
  let questions = selectQuestions(
    source === 'prepared' ? validPrepared : flattened
  );

  // A prepared id can point at a malformed/empty question. In that case fall
  // back to every usable question rather than starting an empty session.
  if (source === 'prepared' && questions.length === 0) {
    source = 'all';
    questions = selectQuestions(flattened);
  }

  return { questions, source };
}

// ---------------------------------------------------------------------------
// Difficulty adaptation and deterministic next-question selection
// ---------------------------------------------------------------------------

/** Score >= 8 steps up, score <= 4 steps down, otherwise stay. */
export function nextDifficulty(
  current: VivaDifficulty,
  score: number
): VivaDifficulty {
  const index = difficultyIndex(current);
  if (score >= 8) return difficultyAt(index + 1);
  if (score <= 4) return difficultyAt(index - 1);
  return current;
}

export interface ChooseNextQuestionArgs {
  pool: readonly MockVivaQuestion[];
  answeredIds: ReadonlySet<string>;
  target: VivaDifficulty;
  pendingFollowUp?: MockVivaQuestion;
}

/**
 * Picks the next question deterministically:
 * - a pending follow-up always goes first;
 * - otherwise the first unanswered question at the target difficulty;
 * - otherwise the nearest difficulty, preserving preparation order.
 */
export function chooseNextMockVivaQuestion(
  args: ChooseNextQuestionArgs
): MockVivaQuestion | undefined {
  const pending = args.pendingFollowUp;
  if (pending !== undefined && !args.answeredIds.has(pending.id)) {
    return pending;
  }

  const available = args.pool.filter(
    (question) => !args.answeredIds.has(question.id)
  );
  if (available.length === 0) return undefined;

  const targetIndex = difficultyIndex(args.target);
  let best: MockVivaQuestion | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const question of available) {
    const distance = Math.abs(difficultyIndex(question.difficulty) - targetIndex);
    if (distance < bestDistance) {
      best = question;
      bestDistance = distance;
    }
    if (distance === 0) break; // first exact target wins
  }

  return best;
}

// ---------------------------------------------------------------------------
// Session state machine
// ---------------------------------------------------------------------------

export interface CreateMockVivaSessionArgs {
  sessionId: string;
  startedAt: string;
  preparation: VivaPreparation | undefined;
  preparedIds?: readonly string[];
  runtime: MockVivaRuntimeMeta;
}

/**
 * Starts a session from the persisted preparation. The first question is the
 * first selected preparation question (order is preserved); later questions
 * adapt by difficulty.
 */
export function createMockVivaSession(
  args: CreateMockVivaSessionArgs
): MockVivaCreateResult {
  if (args.preparation === undefined) {
    return {
      ok: false,
      code: 'noPreparation',
      message: 'Generate a viva preparation before starting a mock viva.',
    };
  }

  const selection = collectMockVivaQuestions(
    args.preparation,
    args.preparedIds ?? []
  );
  const first = selection.questions[0];
  if (first === undefined) {
    return {
      ok: false,
      code: 'noQuestions',
      message: 'The viva preparation has no usable questions.',
    };
  }

  return {
    ok: true,
    state: {
      sessionId: args.sessionId,
      startedAt: args.startedAt,
      preparationGeneratedAt: args.preparation.generatedAt,
      questionSource: selection.source,
      pool: selection.questions,
      current: first,
      answers: [],
      targetDifficulty: first.difficulty,
      followUpCount: 0,
      provider: args.runtime.provider,
      modelLabel: args.runtime.modelLabel,
      sharing: args.runtime.sharing,
      aiAllowRemote: args.runtime.aiAllowRemote,
    },
  };
}

export interface ApplyMockVivaEvaluationArgs {
  state: MockVivaSessionState;
  answer: string;
  evaluation: MockVivaEvaluation;
  answeredAt: string;
  runtime?: Partial<MockVivaRuntimeMeta>;
}

/**
 * Records one evaluated answer, adapts the target difficulty and optionally
 * queues exactly one follow-up for a preparation question.
 *
 * Calling this twice for the same current question is a no-op: the state is
 * returned unchanged so a stale/double submit can never duplicate an answer.
 */
export function applyMockVivaEvaluation(
  args: ApplyMockVivaEvaluationArgs
): MockVivaSessionState {
  const { state } = args;
  if (state.answers.some((a) => a.questionId === state.current.id)) {
    return state;
  }

  const score = clampScore(args.evaluation.score);
  const feedback =
    boundedText(args.evaluation.feedback, MOCK_VIVA_LIMITS.feedbackChars) ??
    'No feedback provided.';
  const strengths = boundedList(
    args.evaluation.strengths,
    MOCK_VIVA_LIMITS.listItems,
    MOCK_VIVA_LIMITS.listItemChars
  );
  const improvements = boundedList(
    args.evaluation.improvements,
    MOCK_VIVA_LIMITS.listItems,
    MOCK_VIVA_LIMITS.listItemChars
  );
  const answerText =
    boundedText(args.answer, MOCK_VIVA_LIMITS.answerChars) ?? '';

  const record: MockVivaAnswerRecord = {
    questionId: state.current.id,
    ...(state.current.sourceQuestionId !== undefined
      ? { sourceQuestionId: state.current.sourceQuestionId }
      : {}),
    categoryTitle: state.current.categoryTitle,
    question: state.current.question,
    difficulty: state.current.difficulty,
    answer: answerText,
    score,
    maxScore: MOCK_VIVA_MAX_SCORE,
    feedback,
    strengths,
    improvements,
    answeredAt: args.answeredAt,
  };

  const target = nextDifficulty(state.current.difficulty, score);
  const followUpText =
    args.evaluation.followUp !== undefined
      ? boundedText(
          args.evaluation.followUp,
          MOCK_VIVA_LIMITS.followUpChars
        )
      : undefined;

  let pending = state.pendingFollowUp;
  let followUpCount = state.followUpCount;
  let queuedFollowUp: string | undefined;

  if (
    pending === undefined &&
    state.current.kind === 'preparation' &&
    followUpText !== undefined &&
    followUpCount < MOCK_VIVA_LIMITS.followUps
  ) {
    const nextCount = followUpCount + 1;
    const followUp: MockVivaQuestion = {
      id: `${state.current.id}.f${nextCount}`,
      sourceQuestionId: state.current.id,
      categoryTitle: state.current.categoryTitle,
      question: followUpText,
      difficulty: target,
      ...(state.current.referenceAnswer !== undefined
        ? { referenceAnswer: state.current.referenceAnswer }
        : {}),
      needsVerification: state.current.needsVerification,
      kind: 'follow-up',
    };
    pending = followUp;
    followUpCount = nextCount;
    queuedFollowUp = followUpText;
  }

  const lastEvaluation: MockVivaEvaluation = {
    score,
    maxScore: MOCK_VIVA_MAX_SCORE,
    feedback,
    strengths,
    improvements,
    ...(queuedFollowUp !== undefined ? { followUp: queuedFollowUp } : {}),
  };

  return {
    ...state,
    ...(args.runtime ?? {}),
    answers: [...state.answers, record],
    targetDifficulty: target,
    followUpCount,
    ...(pending !== undefined ? { pendingFollowUp: pending } : {}),
    lastEvaluation,
  };
}

/** Number of questions still AFTER the current one (plus a pending follow-up). */
export function mockVivaRemainingCount(state: MockVivaSessionState): number {
  const answered = new Set(state.answers.map((a) => a.questionId));
  const poolRemaining = state.pool.filter(
    (question) =>
      question.id !== state.current.id && !answered.has(question.id)
  ).length;
  const pendingRemaining =
    state.pendingFollowUp !== undefined &&
    !answered.has(state.pendingFollowUp.id)
      ? 1
      : 0;
  return poolRemaining + pendingRemaining;
}

/** TRUE when advancing is allowed by count AND there is a next question. */
export function mockVivaCanContinue(state: MockVivaSessionState): boolean {
  const maxAnswers =
    Math.min(state.pool.length, MOCK_VIVA_LIMITS.questions) +
    MOCK_VIVA_LIMITS.followUps;
  return (
    state.answers.length < maxAnswers && mockVivaRemainingCount(state) > 0
  );
}

/**
 * Advances to the next question. Requires the current question to have been
 * answered; a pending follow-up takes priority. Returns undefined when the
 * session has no further question.
 */
export function advanceMockViva(
  state: MockVivaSessionState
): MockVivaSessionState | undefined {
  const currentAnswered = state.answers.some(
    (answer) => answer.questionId === state.current.id
  );
  if (!currentAnswered || !mockVivaCanContinue(state)) return undefined;

  const answeredIds = new Set(state.answers.map((a) => a.questionId));
  const next = chooseNextMockVivaQuestion({
    pool: state.pool,
    answeredIds,
    target: state.targetDifficulty,
    ...(state.pendingFollowUp !== undefined
      ? { pendingFollowUp: state.pendingFollowUp }
      : {}),
  });
  if (next === undefined) return undefined;

  return {
    ...state,
    current: next,
    pendingFollowUp: undefined,
    lastEvaluation: undefined,
  };
}

// ---------------------------------------------------------------------------
// Summary and persistence conversion
// ---------------------------------------------------------------------------

function aggregateList(
  answers: readonly MockVivaAnswerRecord[],
  pick: (answer: MockVivaAnswerRecord) => readonly string[]
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const answer of answers) {
    for (const value of pick(answer)) {
      const text = boundedText(value, MOCK_VIVA_LIMITS.listItemChars);
      if (text === undefined) continue;
      const key = text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(text);
      if (result.length >= MOCK_VIVA_LIMITS.listItems) return result;
    }
  }
  return result;
}

/** Computes every session number from actual answer records only. */
export function summarizeMockViva(
  answers: readonly MockVivaAnswerRecord[]
): MockVivaSessionSummary {
  const answered = answers.length;
  const total = answers.reduce((sum, answer) => sum + answer.score, 0);
  const rawAverage = answered === 0 ? 0 : total / answered;

  const byDifficulty: MockVivaDifficultySummary[] = VIVA_DIFFICULTIES.map(
    (difficulty) => {
      const rows = answers.filter(
        (answer) => answer.difficulty === difficulty
      );
      const rowTotal = rows.reduce((sum, answer) => sum + answer.score, 0);
      return {
        difficulty,
        answered: rows.length,
        averageScore:
          rows.length === 0 ? 0 : round1(rowTotal / rows.length),
      };
    }
  );

  const categoryOrder: string[] = [];
  const categoryStats = new Map<
    string,
    { total: number; answered: number }
  >();
  for (const answer of answers) {
    const existing = categoryStats.get(answer.categoryTitle);
    if (existing === undefined) {
      categoryOrder.push(answer.categoryTitle);
      categoryStats.set(answer.categoryTitle, {
        total: answer.score,
        answered: 1,
      });
    } else {
      existing.total += answer.score;
      existing.answered += 1;
    }
  }
  const byCategory: MockVivaCategorySummary[] = [];
  for (const categoryTitle of categoryOrder) {
    const stat = categoryStats.get(categoryTitle);
    if (stat === undefined) continue;
    byCategory.push({
      categoryTitle,
      answered: stat.answered,
      averageScore: round1(stat.total / stat.answered),
    });
  }

  return {
    answered,
    averageScore: round1(rawAverage),
    maxScore: MOCK_VIVA_MAX_SCORE,
    percent:
      answered === 0
        ? 0
        : Math.round((rawAverage / MOCK_VIVA_MAX_SCORE) * 100),
    byDifficulty,
    byCategory,
    strengths: aggregateList(answers, (answer) => answer.strengths),
    improvements: aggregateList(answers, (answer) => answer.improvements),
  };
}

/** Converts one completed session into a schema-versioned local record. */
export function toMockVivaRecord(
  state: MockVivaSessionState,
  finishedAt: string
): MockVivaSessionRecord {
  return {
    schemaVersion: 1,
    sessionId: state.sessionId,
    startedAt: state.startedAt,
    finishedAt,
    questionSource: state.questionSource,
    provider: state.provider,
    modelLabel: state.modelLabel,
    sharing: state.sharing,
    aiAllowRemote: state.aiAllowRemote,
    answers: state.answers.map((answer) => ({
      ...answer,
      strengths: [...answer.strengths],
      improvements: [...answer.improvements],
    })),
    summary: summarizeMockViva(state.answers),
  };
}

// ---------------------------------------------------------------------------
// Schema-versioned history validation
// ---------------------------------------------------------------------------

function parseHistoryAnswer(
  raw: unknown
): MockVivaAnswerRecord | undefined {
  const answer = asRecord(raw);
  if (answer === undefined) return undefined;

  const questionId = asString(answer['questionId']);
  const sourceQuestionId = asString(answer['sourceQuestionId']);
  const categoryTitle = boundedText(
    answer['categoryTitle'],
    MOCK_VIVA_LIMITS.questionChars
  );
  const question = boundedText(
    answer['question'],
    MOCK_VIVA_LIMITS.questionChars
  );
  const difficulty = answer['difficulty'];
  const answerText = boundedAllowEmptyText(
    answer['answer'],
    MOCK_VIVA_LIMITS.answerChars
  );
  const score = parseScore(answer['score']);
  const feedback = boundedText(
    answer['feedback'],
    MOCK_VIVA_LIMITS.feedbackChars
  );
  const answeredAt = asString(answer['answeredAt']);

  if (
    questionId === undefined ||
    categoryTitle === undefined ||
    question === undefined ||
    !isDifficulty(difficulty) ||
    answerText === undefined ||
    score === undefined ||
    feedback === undefined ||
    answeredAt === undefined
  ) {
    return undefined;
  }

  return {
    questionId,
    ...(sourceQuestionId !== undefined ? { sourceQuestionId } : {}),
    categoryTitle,
    question,
    difficulty,
    answer: answerText,
    score,
    maxScore: MOCK_VIVA_MAX_SCORE,
    feedback,
    strengths: boundedList(
      answer['strengths'],
      MOCK_VIVA_LIMITS.listItems,
      MOCK_VIVA_LIMITS.listItemChars
    ),
    improvements: boundedList(
      answer['improvements'],
      MOCK_VIVA_LIMITS.listItems,
      MOCK_VIVA_LIMITS.listItemChars
    ),
    answeredAt,
  };
}

function parseHistoryRecord(
  raw: unknown
): MockVivaSessionRecord | undefined {
  const session = asRecord(raw);
  if (session === undefined || session['schemaVersion'] !== 1) {
    return undefined;
  }

  const sessionId = asString(session['sessionId']);
  const startedAt = asString(session['startedAt']);
  const finishedAt = asString(session['finishedAt']);
  const questionSource = session['questionSource'];
  const provider = session['provider'];
  const modelLabel = asString(session['modelLabel']);
  const sharing = session['sharing'];
  const aiAllowRemote = session['aiAllowRemote'];
  const answersRaw = session['answers'];

  if (
    sessionId === undefined ||
    startedAt === undefined ||
    finishedAt === undefined ||
    (questionSource !== 'prepared' && questionSource !== 'all') ||
    !isProviderKind(provider) ||
    modelLabel === undefined ||
    !isAiSharingKind(sharing) ||
    typeof aiAllowRemote !== 'boolean' ||
    !Array.isArray(answersRaw)
  ) {
    return undefined;
  }

  const answers: MockVivaAnswerRecord[] = [];
  for (const rawAnswer of answersRaw) {
    const answer = parseHistoryAnswer(rawAnswer);
    if (answer !== undefined) answers.push(answer);
  }
  if (answers.length === 0) return undefined;

  return {
    schemaVersion: 1,
    sessionId,
    startedAt,
    finishedAt,
    questionSource,
    provider,
    modelLabel,
    sharing,
    aiAllowRemote,
    answers,
    // Stored summaries are never trusted: recompute from the answers.
    summary: summarizeMockViva(answers),
  };
}

/**
 * Validates the persisted history file
 * `{ schemaVersion: 1, sessions: MockVivaSessionRecord[] }`.
 * Corrupt records are dropped, summaries are recomputed, duplicate session
 * ids are removed, and the returned list is capped.
 */
export function parseMockVivaHistory(raw: unknown): MockVivaSessionRecord[] {
  const file = asRecord(raw);
  if (file === undefined || file['schemaVersion'] !== 1) return [];

  const sessionsRaw = file['sessions'];
  if (!Array.isArray(sessionsRaw)) return [];

  const records: MockVivaSessionRecord[] = [];
  const seenIds = new Set<string>();
  for (const rawSession of sessionsRaw) {
    const record = parseHistoryRecord(rawSession);
    if (record === undefined || seenIds.has(record.sessionId)) continue;
    seenIds.add(record.sessionId);
    records.push(record);
    if (records.length >= MOCK_VIVA_LIMITS.historySessions) break;
  }
  return records;
}
