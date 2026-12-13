/**
 * Pure Mock Viva UI state (P5.1 Step 4).
 *
 * DOM-free on purpose: the reducer, the selectors and the honest copy helpers
 * are unit-tested in Node (see `test/unit/mockVivaView.test.ts`), exactly like
 * `utils/aiErrors.ts` and `utils/fileInsightsView.ts`. The view in
 * `views/mockVivaView.ts` only renders this state and translates clicks into
 * messages — it never scores, never decides session order and never opens a
 * reference answer the host did not send.
 *
 * The host owns the session. This state is therefore a *projection*:
 * - `snapshot` is the host's authoritative view and arrives on every change;
 * - `draft` is the only thing the webview owns, and it is deliberately NEVER
 *   cleared by an evaluation failure, a cancellation or a retry;
 * - `attemptId` makes late host events harmless: an error for an older attempt
 *   can never overwrite the state of a newer one.
 */
import type {
  MockVivaCompletedPayload,
  MockVivaErrorCode,
  MockVivaErrorPayload,
  MockVivaEvaluationContext,
  MockVivaEvaluationErrorPayload,
  MockVivaEvaluationStartedPayload,
  MockVivaHistorySummary,
  MockVivaSnapshot,
} from '../../src/ui/messages';
import type { AiSharingKind } from '../../src/ai/settings';
// Single source for the score scale — the webview must not invent a new one.
import { MOCK_VIVA_MAX_SCORE } from '../../src/ai/mockViva';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export type MockVivaPhase = 'welcome' | 'question' | 'completed';

export type MockVivaErrorScope =
  | 'evaluation'
  | 'start'
  | 'session'
  | 'advance'
  | 'complete';

export interface MockVivaUiError {
  /** Already-friendly host copy — never a raw provider error. */
  message: string;
  scope: MockVivaErrorScope;
  /** Host machine code, used only to offer the right recovery action. */
  code?: MockVivaErrorCode;
  /** TRUE only for evaluation errors: the submitted answer is preserved. */
  retryable: boolean;
  /** Correlates the error with the attempt it belongs to. */
  attemptId?: string;
}

export interface MockVivaUiState {
  phase: MockVivaPhase;
  /** Host-authoritative session snapshot (absent on Welcome/Completed). */
  snapshot?: MockVivaSnapshot;
  /** Answer box contents. Never cleared by an evaluation outcome. */
  draft: string;
  /** Question the draft belongs to; the draft resets when this changes. */
  draftQuestionId?: string;
  /** TRUE from the submit click until the host answers with started/error. */
  submitting: boolean;
  /** TRUE while the host reports an evaluation in flight. */
  evaluating: boolean;
  /** TRUE after Cancel was clicked, until the host confirms. */
  cancelling: boolean;
  /** Attempt the UI currently tracks; older attempt events are ignored. */
  attemptId?: string;
  error?: MockVivaUiError;
  /** Completed-session payload, kept until the student goes home. */
  completion?: MockVivaCompletedPayload;
  history: readonly MockVivaHistorySummary[];
  historyLoaded: boolean;
  historyError?: string;
  /** TRUE while a history-clear request is outstanding. */
  clearingHistory: boolean;
  /** Start/advance/end/retry round-trip in progress (disables controls). */
  pendingAction?: 'start' | 'advance' | 'end' | 'retry';
}

export function createMockVivaState(): MockVivaUiState {
  return {
    phase: 'welcome',
    draft: '',
    submitting: false,
    evaluating: false,
    cancelling: false,
    history: [],
    historyLoaded: false,
    clearingHistory: false,
  };
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export type MockVivaUiAction =
  | { type: 'snapshot'; snapshot: MockVivaSnapshot }
  | { type: 'evaluationStarted'; payload: MockVivaEvaluationStartedPayload }
  | { type: 'evaluationError'; payload: MockVivaEvaluationErrorPayload }
  | { type: 'completed'; payload: MockVivaCompletedPayload }
  | { type: 'history'; sessions: readonly MockVivaHistorySummary[] }
  | { type: 'historyError'; message: string }
  | { type: 'cleared' }
  | { type: 'error'; payload: MockVivaErrorPayload }
  | { type: 'draftChanged'; text: string }
  | { type: 'startRequested' }
  | { type: 'submitRequested'; questionId: string; answer: string }
  | { type: 'retryRequested' }
  | { type: 'advanceRequested' }
  | { type: 'endRequested' }
  | { type: 'cancelRequested' }
  | { type: 'clearHistoryRequested' }
  | { type: 'dismissError' }
  | { type: 'homeRequested' };

function isCurrentAnswered(state: MockVivaUiState): boolean {
  const snapshot = state.snapshot;
  if (snapshot === undefined) return false;
  return snapshot.answered.some(
    (answer) => answer.record.questionId === snapshot.current.id
  );
}

function hasPreservedAttempt(state: MockVivaUiState): boolean {
  const snapshot = state.snapshot;
  if (snapshot === undefined || isCurrentAnswered(state)) return false;
  return snapshot.attemptId !== undefined;
}

/**
 * Applies one action. Every transition is intentionally total: unknown or
 * duplicated host messages leave the state untouched instead of guessing.
 */
export function reduceMockVivaState(
  state: MockVivaUiState,
  action: MockVivaUiAction
): MockVivaUiState {
  switch (action.type) {
    case 'snapshot': {
      const snapshot = action.snapshot;
      const sameSession = state.snapshot?.sessionId === snapshot.sessionId;
      const sameQuestion =
        sameSession && state.snapshot?.current.id === snapshot.current.id;
      const answeredNow = snapshot.answered.some(
        (answer) => answer.record.questionId === snapshot.current.id
      );
      // A newer snapshot is authoritative for everything the host owns. The
      // draft only survives for the very same question in the same session.
      const keepDraft = sameQuestion;
      const pendingOwnAttempt =
        state.submitting && sameQuestion && !answeredNow && !snapshot.evaluating;
      return {
        ...state,
        phase: 'question',
        snapshot,
        draft: keepDraft ? state.draft : '',
        draftQuestionId: keepDraft
          ? (state.draftQuestionId ?? snapshot.current.id)
          : undefined,
        submitting: pendingOwnAttempt,
        evaluating: snapshot.evaluating,
        cancelling: snapshot.evaluating ? state.cancelling : false,
        attemptId:
          snapshot.attemptId ??
          (sameQuestion ? state.attemptId : undefined),
        // A live snapshot means a session is running again: an old summary is
        // no longer the current screen.
        completion: undefined,
        error: undefined,
        pendingAction: undefined,
      };
    }

    case 'evaluationStarted': {
      const snapshot = state.snapshot;
      // A start for a question that is no longer current can only be stale.
      if (snapshot === undefined) return state;
      if (snapshot.current.id !== action.payload.questionId) return state;
      return {
        ...state,
        evaluating: true,
        submitting: false,
        cancelling: false,
        attemptId: action.payload.attemptId,
        error: undefined,
        pendingAction: undefined,
      };
    }

    case 'evaluationError': {
      const payload = action.payload;
      const snapshot = state.snapshot;
      // The session moved on: this is an outcome for an old question.
      if (snapshot === undefined) return state;
      if (snapshot.current.id !== payload.questionId) return state;
      // The host serializes attempts; a mismatched id is a late duplicate.
      if (state.attemptId !== undefined && state.attemptId !== payload.attemptId) {
        return state;
      }
      return {
        ...state,
        evaluating: false,
        submitting: false,
        cancelling: false,
        attemptId: payload.attemptId,
        pendingAction: undefined,
        // The answer stays in `draft` and, more importantly, in the HOST.
        error: {
          message: payload.message,
          scope: 'evaluation',
          code: payload.code,
          retryable: true,
          attemptId: payload.attemptId,
        },
      };
    }

    case 'completed':
      return {
        ...state,
        phase: 'completed',
        snapshot: undefined,
        completion: action.payload,
        draft: '',
        draftQuestionId: undefined,
        submitting: false,
        evaluating: false,
        cancelling: false,
        attemptId: undefined,
        error: undefined,
        pendingAction: undefined,
      };

    case 'history':
      return {
        ...state,
        history: [...action.sessions],
        historyLoaded: true,
        historyError: undefined,
        clearingHistory: false,
      };

    case 'historyError':
      return {
        ...state,
        historyError: action.message,
        historyLoaded: true,
        clearingHistory: false,
      };

    case 'cleared':
      // After a completed session the host has no active session, so a
      // snapshot request legitimately answers `cleared`. The completion summary
      // is NOT session state owned by the host — keep it visible until the
      // student goes home, otherwise a tab switch would destroy it.
      if (state.phase === 'completed' && state.completion !== undefined) {
        return {
          ...state,
          snapshot: undefined,
          submitting: false,
          evaluating: false,
          cancelling: false,
          pendingAction: undefined,
        };
      }
      return {
        ...createMockVivaState(),
        // History is independent of the session and must not blink out.
        history: state.history,
        historyLoaded: state.historyLoaded,
      };

    case 'error': {
      const payload = action.payload;
      if (payload.scope === 'history') {
        return {
          ...state,
          historyError: payload.message,
          historyLoaded: true,
          clearingHistory: false,
        };
      }
      return {
        ...state,
        submitting: false,
        pendingAction: undefined,
        error: {
          message: payload.message,
          scope: payload.scope,
          code: payload.code,
          retryable: false,
        },
      };
    }

    case 'draftChanged':
      return { ...state, draft: action.text };

    case 'startRequested':
      return {
        ...state,
        pendingAction: 'start',
        error: undefined,
      };

    case 'submitRequested': {
      const snapshot = state.snapshot;
      // Duplicate submission guard: one attempt at a time, one answer each.
      if (snapshot === undefined) return state;
      if (snapshot.current.id !== action.questionId) return state;
      if (isCurrentAnswered(state)) return state;
      if (state.evaluating || state.submitting || state.pendingAction !== undefined) {
        return state;
      }
      return {
        ...state,
        draft: action.answer,
        draftQuestionId: action.questionId,
        submitting: true,
        error: undefined,
      };
    }

    case 'retryRequested': {
      if (!canRetry(state)) return state;
      return {
        ...state,
        submitting: true,
        pendingAction: 'retry',
        error: undefined,
      };
    }

    case 'advanceRequested': {
      if (!canAdvance(state)) return state;
      return { ...state, pendingAction: 'advance', error: undefined };
    }

    case 'endRequested': {
      if (!canEnd(state)) return state;
      return { ...state, pendingAction: 'end', error: undefined };
    }

    case 'cancelRequested': {
      if (!state.evaluating || state.cancelling) return state;
      return { ...state, cancelling: true };
    }

    case 'clearHistoryRequested':
      return { ...state, clearingHistory: true, historyError: undefined };

    case 'dismissError':
      return { ...state, error: undefined };

    case 'homeRequested':
      return {
        ...createMockVivaState(),
        history: state.history,
        historyLoaded: state.historyLoaded,
      };
  }
}

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

export function currentAnswerView(
  snapshot: MockVivaSnapshot
): MockVivaSnapshot['answered'][number] | undefined {
  return snapshot.answered.find(
    (answer) => answer.record.questionId === snapshot.current.id
  );
}

export function canSubmitAnswer(state: MockVivaUiState): boolean {
  const snapshot = state.snapshot;
  if (snapshot === undefined) return false;
  if (state.phase !== 'question') return false;
  if (state.evaluating || state.submitting) return false;
  if (state.pendingAction !== undefined) return false;
  if (isCurrentAnswered(state)) return false;
  // Never let an empty draft overwrite a preserved answer by accident.
  return state.draft.trim() !== '';
}

/** TRUE when the HOST holds an unevaluated answer for the current question. */
export function hasPreservedAnswer(state: MockVivaUiState): boolean {
  return hasPreservedAttempt(state);
}

export function canRetry(state: MockVivaUiState): boolean {
  const snapshot = state.snapshot;
  if (snapshot === undefined) return false;
  if (state.evaluating || state.submitting) return false;
  if (isCurrentAnswered(state)) return false;
  if (state.pendingAction !== undefined) return false;
  if (state.error?.retryable === true) return true;
  // A snapshot can outlive the error message (panel hidden then restored);
  // the host keeps `attemptId` exactly while an answer is preserved.
  return hasPreservedAttempt(state);
}

export function canAdvance(state: MockVivaUiState): boolean {
  if (state.snapshot === undefined) return false;
  if (state.evaluating || state.submitting) return false;
  if (state.pendingAction !== undefined) return false;
  return isCurrentAnswered(state);
}

export function canEnd(state: MockVivaUiState): boolean {
  if (state.snapshot === undefined) return false;
  if (state.phase !== 'question') return false;
  if (state.evaluating || state.submitting) return false;
  return state.pendingAction === undefined;
}

export function canCancel(state: MockVivaUiState): boolean {
  return state.evaluating && !state.cancelling && !state.submitting;
}

export interface MockVivaProgress {
  /** 1-based position of the CURRENT question. */
  position: number;
  /** Total questions known for this session (follow-ups grow it). */
  total: number;
  /** Questions already evaluated. */
  answered: number;
}

/**
 * Derives "question N of M" from the host's counts. `remaining` excludes the
 * current question, so the current one is added once.
 */
export function questionProgress(snapshot: MockVivaSnapshot): MockVivaProgress {
  const answered = snapshot.answered.length;
  const currentAnswered = snapshot.answered.some(
    (answer) => answer.record.questionId === snapshot.current.id
  );
  const total = currentAnswered ? answered + snapshot.remaining : answered + snapshot.remaining + 1;
  const position = currentAnswered ? Math.max(1, answered) : answered + 1;
  return { position, total: Math.max(position, total), answered };
}

// ---------------------------------------------------------------------------
// Honest copy
// ---------------------------------------------------------------------------

const SHARING_TEXT: Record<AiSharingKind, string> = {
  none: 'no workspace context',
  'structure-only': 'project structure only',
  'relevant-files': 'project structure + relevant file excerpts',
};

export function sharingText(sharing: AiSharingKind): string {
  return SHARING_TEXT[sharing];
}

/**
 * Copy for ONE evaluated answer, built from what the host actually recorded.
 * It never claims files were shared when `filesIncluded` is 0.
 */
export function evaluationContextText(context: MockVivaEvaluationContext): string {
  if (context.mode === 'none' || context.ungrounded) {
    return 'Evaluated without workspace context — only your question and answer were sent.';
  }
  if (context.mode === 'structure-only') {
    return 'Evaluated with approved project structure — no file contents were shared.';
  }
  if (context.filesIncluded > 0) {
    const files = context.filesIncluded;
    return `Evaluated with approved project context — ${files} file excerpt${files === 1 ? '' : 's'} shared.`;
  }
  return 'Evaluated with approved project context — no file excerpts were included.';
}

/** Short badge for the same context (for compact rows). */
export function evaluationContextBadge(context: MockVivaEvaluationContext): string {
  if (context.mode === 'none' || context.ungrounded) return 'No workspace context';
  if (context.mode === 'structure-only' || context.filesIncluded === 0) {
    return 'Project structure only';
  }
  return 'Project + file excerpts';
}

/** Copy shown BEFORE answering, describing the sharing mode in force. */
export function pendingContextText(sharing: AiSharingKind): string {
  if (sharing === 'none') {
    return 'This answer will be evaluated without workspace context.';
  }
  if (sharing === 'structure-only') {
    return 'This answer will be evaluated with approved project structure — no file contents.';
  }
  return 'This answer will be evaluated with approved project context; relevant file excerpts may be included.';
}

export function privacyText(sharing: AiSharingKind, aiAllowRemote: boolean): string {
  return `${sharingText(sharing)} · ${aiAllowRemote ? 'remote allowed' : 'local only'}`;
}

export const DIFFICULTY_LABELS = {
  beginner: 'BEGINNER',
  intermediate: 'INTERMEDIATE',
  advanced: 'ADVANCED',
} as const;

export const QUESTION_SOURCE_LABELS = {
  prepared: 'Your prepared questions',
  all: 'All preparation questions',
} as const;

export function scoreText(score: number, maxScore: number): string {
  return `${score} / ${maxScore}`;
}

export function percentText(percent: number): string {
  return `${Math.round(percent)}%`;
}

// ---------------------------------------------------------------------------
// Dates & history
// ---------------------------------------------------------------------------

function parseDate(iso: string): Date | undefined {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Locale-aware but total: invalid host timestamps become an honest label. */
export function formatSessionDate(iso: string): string {
  const date = parseDate(iso);
  if (date === undefined) return 'Unknown date';
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Human session length; `undefined` when the host timestamps are unusable. */
export function formatDuration(
  startedAt: string,
  finishedAt: string
): string | undefined {
  const start = parseDate(startedAt);
  const finish = parseDate(finishedAt);
  if (start === undefined || finish === undefined) return undefined;
  const ms = finish.getTime() - start.getTime();
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds === 0 ? `${minutes} min` : `${minutes} min ${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes === 0 ? `${hours} h` : `${hours} h ${restMinutes} min`;
}

export interface MockVivaHistoryRowModel {
  sessionId: string;
  dateLabel: string;
  answeredLabel: string;
  scoreLabel: string;
  percentLabel: string;
  sourceLabel: string;
  providerLabel: string;
}

/**
 * Turns one summary-only history row into display strings. No answer text and
 * no reference answers exist in this payload, and none are invented here.
 */
export function historyRowModel(
  session: MockVivaHistorySummary,
  providerLabel: (kind: MockVivaHistorySummary['provider']) => string
): MockVivaHistoryRowModel {
  return {
    sessionId: session.sessionId,
    dateLabel: formatSessionDate(session.startedAt),
    answeredLabel: `${session.answered} question${session.answered === 1 ? '' : 's'} answered`,
    scoreLabel: `Average ${session.averageScore.toFixed(1)} / ${MOCK_VIVA_MAX_SCORE}`,
    percentLabel: percentText(session.percent),
    sourceLabel: QUESTION_SOURCE_LABELS[session.questionSource],
    providerLabel: providerLabel(session.provider),
  };
}
