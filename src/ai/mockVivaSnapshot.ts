/**
 * Mock Viva snapshot projection (P5.1 Step 3).
 *
 * Pure and `vscode`-free. Turns the host-owned `MockVivaSessionState` into the
 * ONLY structure the webview ever sees. Privacy is structural, not a filter
 * applied afterwards:
 *
 * - `current` is built from `MockVivaQuestionView`, a type that has no
 *   reference-answer field at all, so an unanswered question cannot leak one;
 * - reference answers are attached only while iterating the ANSWERED records,
 *   looked up from the session's own questions (follow-ups inherit their
 *   source question's answer);
 * - `referenceVerified` carries `needsVerification` through to the UI, which
 *   must never present an unverified reference as ground truth;
 * - history is summary-only: no answer text, no reference answers.
 */
import {
  mockVivaCanContinue,
  mockVivaRemainingCount,
  type MockVivaQuestion,
  type MockVivaSessionRecord,
  type MockVivaSessionState,
} from './mockViva';
import type {
  MockVivaAnswerView,
  MockVivaEvaluationContext,
  MockVivaHistorySummary,
  MockVivaQuestionView,
  MockVivaSnapshot,
} from '../ui/messages';
import type { VivaAnswer } from './vivaPreparation';

/** Projects one question into the wire shape (no reference answer exists here). */
export function toMockVivaQuestionView(
  question: MockVivaQuestion
): MockVivaQuestionView {
  return {
    id: question.id,
    categoryTitle: question.categoryTitle,
    question: question.question,
    difficulty: question.difficulty,
    kind: question.kind,
    ...(question.sourceQuestionId !== undefined
      ? { sourceQuestionId: question.sourceQuestionId }
      : {}),
    needsVerification: question.needsVerification,
  };
}

function copyReference(reference: VivaAnswer): VivaAnswer {
  return {
    summary: reference.summary,
    ...(reference.technical !== undefined ? { technical: reference.technical } : {}),
    ...(reference.projectConnection !== undefined
      ? { projectConnection: reference.projectConnection }
      : {}),
    ...(reference.example !== undefined ? { example: reference.example } : {}),
    ...(reference.followUp !== undefined ? { followUp: reference.followUp } : {}),
  };
}

/**
 * Finds the question a recorded answer belongs to.
 *
 * Prepared questions live in the pool forever; a follow-up only lives in
 * `current`/`pendingFollowUp` while it is being asked, so an already-advanced
 * follow-up is resolved through its `sourceQuestionId`.
 */
function findAnsweredQuestion(
  state: MockVivaSessionState,
  questionId: string,
  sourceQuestionId: string | undefined
): MockVivaQuestion | undefined {
  const pooled = state.pool.find((question) => question.id === questionId);
  if (pooled !== undefined) return pooled;
  if (state.current.id === questionId) return state.current;
  if (state.pendingFollowUp?.id === questionId) return state.pendingFollowUp;
  if (sourceQuestionId !== undefined) {
    return state.pool.find((question) => question.id === sourceQuestionId);
  }
  return undefined;
}

/**
 * Builds the answered-question views. Reference answers are revealed ONLY here,
 * i.e. only for questions the student has already answered.
 */
export function toMockVivaAnswerViews(
  state: MockVivaSessionState,
  contexts: ReadonlyMap<string, MockVivaEvaluationContext> = new Map()
): MockVivaAnswerView[] {
  return state.answers.map((record): MockVivaAnswerView => {
    const question = findAnsweredQuestion(
      state,
      record.questionId,
      record.sourceQuestionId
    );
    const context = contexts.get(record.questionId);
    const reference =
      question?.referenceAnswer !== undefined
        ? {
            referenceAnswer: copyReference(question.referenceAnswer),
            referenceVerified: !question.needsVerification,
          }
        : {};
    return {
      record: {
        ...record,
        strengths: [...record.strengths],
        improvements: [...record.improvements],
      },
      ...reference,
      ...(context !== undefined ? { evaluationContext: context } : {}),
    };
  });
}

export interface ToMockVivaSnapshotOptions {
  /** TRUE while an evaluation for the current question is in flight. */
  evaluating: boolean;
  /** Correlates the started/error messages for the in-flight attempt. */
  attemptId?: string;
  /** Per-question disclosure records held by the coordinator. */
  contexts?: ReadonlyMap<string, MockVivaEvaluationContext>;
}

/** Builds the complete, JSON-safe snapshot for the webview. */
export function toMockVivaSnapshot(
  state: MockVivaSessionState,
  options: ToMockVivaSnapshotOptions
): MockVivaSnapshot {
  return {
    schemaVersion: 1,
    sessionId: state.sessionId,
    startedAt: state.startedAt,
    preparationGeneratedAt: state.preparationGeneratedAt,
    questionSource: state.questionSource,
    provider: state.provider,
    modelLabel: state.modelLabel,
    sharing: state.sharing,
    aiAllowRemote: state.aiAllowRemote,
    current: toMockVivaQuestionView(state.current),
    answered: toMockVivaAnswerViews(state, options.contexts),
    remaining: mockVivaRemainingCount(state),
    canContinue: mockVivaCanContinue(state),
    evaluating: options.evaluating,
    ...(options.attemptId !== undefined ? { attemptId: options.attemptId } : {}),
  };
}

/**
 * Maps validated records to summary-only history rows. Deliberately drops
 * answers, feedback and reference answers: the history list needs numbers.
 */
export function toMockVivaHistorySummaries(
  records: readonly MockVivaSessionRecord[]
): MockVivaHistorySummary[] {
  return records.map((record) => ({
    sessionId: record.sessionId,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    answered: record.summary.answered,
    averageScore: record.summary.averageScore,
    percent: record.summary.percent,
    provider: record.provider,
    questionSource: record.questionSource,
  }));
}
