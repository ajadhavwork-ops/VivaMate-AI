/**
 * Mock Viva webview tests (P5.1 Step 4).
 *
 * The view's DOM itself is not unit-tested (the project has no DOM harness);
 * everything that can go wrong silently lives in the pure reducer/selectors
 * below, so those are covered exhaustively with fake host messages:
 * draft preservation, retry, cancellation, stale attempts, duplicate submits,
 * snapshots after webview recreation, completion, history and privacy copy.
 */
import * as assert from 'assert';
import {
  canAdvance,
  canCancel,
  canEnd,
  canRetry,
  canSubmitAnswer,
  createMockVivaState,
  currentAnswerView,
  evaluationContextBadge,
  evaluationContextText,
  formatDuration,
  formatSessionDate,
  hasPreservedAnswer,
  historyRowModel,
  pendingContextText,
  percentText,
  privacyText,
  questionProgress,
  reduceMockVivaState,
  scoreText,
  type MockVivaUiAction,
  type MockVivaUiState,
} from '../../webview-ui/utils/mockVivaState';
import type {
  MockVivaAnswerView,
  MockVivaHistorySummary,
  MockVivaQuestionView,
  MockVivaSnapshot,
} from '../../src/ui/messages';
import type { MockVivaAnswerRecord } from '../../src/ai/mockViva';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function question(
  partial: Partial<MockVivaQuestionView> = {}
): MockVivaQuestionView {
  return {
    id: 'c1.q1',
    categoryTitle: 'Backend',
    question: 'How is a receipt validated?',
    difficulty: 'beginner',
    kind: 'preparation',
    needsVerification: false,
    ...partial,
  };
}

function answerView(
  partial: {
    record?: Partial<MockVivaAnswerRecord>;
    referenceVerified?: boolean;
    withReference?: boolean;
    withContext?: boolean;
  } = {}
): MockVivaAnswerView {
  const record: MockVivaAnswerRecord = {
    questionId: 'c1.q1',
    categoryTitle: 'Backend',
    question: 'How is a receipt validated?',
    difficulty: 'beginner',
    answer: 'It checks the signature.',
    score: 8,
    maxScore: 10,
    feedback: 'Solid answer.',
    strengths: ['Clear'],
    improvements: ['Mention the tests'],
    answeredAt: '2026-01-01T00:01:00.000Z',
    ...partial.record,
  };
  return {
    record,
    ...(partial.withReference === false
      ? {}
      : { referenceAnswer: { summary: 'REF_SUMMARY the signature is verified.' } }),
    ...(partial.referenceVerified !== undefined
      ? { referenceVerified: partial.referenceVerified }
      : { referenceVerified: true }),
    ...(partial.withContext === false
      ? {}
      : {
          evaluationContext: {
            mode: 'relevant-files' as const,
            filesIncluded: 2,
            charsIncluded: 1200,
            ungrounded: false,
          },
        }),
  };
}

function snapshot(partial: Partial<MockVivaSnapshot> = {}): MockVivaSnapshot {
  return {
    schemaVersion: 1,
    sessionId: 's1',
    startedAt: '2026-01-01T00:00:00.000Z',
    preparationGeneratedAt: '2025-12-31T00:00:00.000Z',
    questionSource: 'prepared',
    provider: 'ollama',
    modelLabel: 'Llama 3 (8B)',
    sharing: 'relevant-files',
    aiAllowRemote: false,
    current: question(),
    answered: [],
    remaining: 3,
    canContinue: true,
    evaluating: false,
    ...partial,
  };
}

function apply(
  state: MockVivaUiState,
  ...actions: MockVivaUiAction[]
): MockVivaUiState {
  return actions.reduce(reduceMockVivaState, state);
}

/** Snapshots through the normal start → snapshot → submit → started sequence. */
function evaluating(attemptId = 'a1'): MockVivaUiState {
  return apply(
    createMockVivaState(),
    { type: 'startRequested' },
    { type: 'snapshot', snapshot: snapshot() },
    { type: 'submitRequested', questionId: 'c1.q1', answer: 'My answer' },
    { type: 'evaluationStarted', payload: { attemptId, questionId: 'c1.q1' } }
  );
}

function historyRow(partial: Partial<MockVivaHistorySummary> = {}): MockVivaHistorySummary {
  return {
    sessionId: 'h1',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:06:00.000Z',
    answered: 4,
    averageScore: 7.25,
    percent: 72.5,
    provider: 'ollama',
    questionSource: 'prepared',
    ...partial,
  };
}

// ---------------------------------------------------------------------------
// Welcome & setup
// ---------------------------------------------------------------------------

describe('mock viva view state — welcome', () => {
  it('starts on the welcome screen with no session and no history yet', () => {
    const state = createMockVivaState();
    assert.equal(state.phase, 'welcome');
    assert.equal(state.snapshot, undefined);
    assert.equal(state.historyLoaded, false);
    assert.deepEqual([...state.history], []);
    assert.equal(canSubmitAnswer(state), false);
  });

  it('disables Start while the request is pending', () => {
    const state = apply(createMockVivaState(), { type: 'startRequested' });
    assert.equal(state.pendingAction, 'start');
  });

  it('reports a missing preparation without leaving the welcome screen', () => {
    const state = apply(createMockVivaState(), {
      type: 'error',
      payload: {
        scope: 'start',
        code: 'noPreparation',
        message: 'Generate a viva preparation before starting a mock viva.',
      },
    });
    assert.equal(state.phase, 'welcome');
    assert.equal(state.error?.scope, 'start');
    assert.equal(state.error?.retryable, false);
    assert.equal(state.pendingAction, undefined);
  });

  it('ignores a second Start click while one is pending', () => {
    const first = apply(createMockVivaState(), { type: 'startRequested' });
    const second = apply(first, { type: 'startRequested' });
    assert.deepEqual(second, first);
  });
});

// ---------------------------------------------------------------------------
// Active question
// ---------------------------------------------------------------------------

describe('mock viva view state — active question', () => {
  it('enters the question screen from a host snapshot', () => {
    const state = apply(createMockVivaState(), {
      type: 'snapshot',
      snapshot: snapshot(),
    });
    assert.equal(state.phase, 'question');
    assert.equal(state.snapshot?.current.id, 'c1.q1');
    assert.equal(state.evaluating, false);
    assert.equal(canSubmitAnswer(state), false); // empty draft
  });

  it('enables Submit as soon as the student types, without a host round-trip', () => {
    const state = apply(
      createMockVivaState(),
      { type: 'snapshot', snapshot: snapshot() },
      { type: 'draftChanged', text: 'An answer' }
    );
    assert.equal(state.draft, 'An answer');
    assert.equal(canSubmitAnswer(state), true);
  });

  it('does not let a blank draft overwrite a saved answer', () => {
    const failed = apply(evaluating(), {
      type: 'evaluationError',
      payload: { attemptId: 'a1', questionId: 'c1.q1', code: 'unreachable', message: 'Ollama is offline.' },
    });
    const cleared = apply(failed, { type: 'draftChanged', text: '   ' });
    assert.equal(canSubmitAnswer(cleared), false);
    assert.equal(canRetry(cleared), true);
  });

  it('computes "question N of M" from the host counts', () => {
    const progress = questionProgress(snapshot({ remaining: 3 }));
    assert.equal(progress.position, 1);
    assert.equal(progress.total, 4);
    assert.equal(progress.answered, 0);
  });

  it('does not double-count an answered current question', () => {
    const state = apply(
      createMockVivaState(),
      { type: 'snapshot', snapshot: snapshot({ answered: [answerView()], remaining: 3 }) }
    );
    const progress = questionProgress(state.snapshot as MockVivaSnapshot);
    assert.equal(progress.answered, 1);
    assert.equal(progress.position, 1);
    assert.equal(progress.total, 4);
  });

  it('refuses to advance before the current question is answered', () => {
    const state = apply(createMockVivaState(), {
      type: 'snapshot',
      snapshot: snapshot(),
    });
    assert.equal(canAdvance(state), false);
    const after = apply(state, { type: 'advanceRequested' });
    assert.deepEqual(after, state);
  });
});

// ---------------------------------------------------------------------------
// Submission and evaluation progress
// ---------------------------------------------------------------------------

describe('mock viva view state — submission & progress', () => {
  it('keeps the submitted answer and blocks duplicate submissions', () => {
    const submitted = apply(
      createMockVivaState(),
      { type: 'snapshot', snapshot: snapshot() },
      { type: 'submitRequested', questionId: 'c1.q1', answer: 'My answer' }
    );
    assert.equal(submitted.draft, 'My answer');
    assert.equal(submitted.submitting, true);
    assert.equal(canSubmitAnswer(submitted), false);

    const duplicate = apply(submitted, {
      type: 'submitRequested',
      questionId: 'c1.q1',
      answer: 'My answer again',
    });
    assert.deepEqual(duplicate, submitted);
  });

  it('ignores a submission for a question that is not current', () => {
    const state = apply(
      createMockVivaState(),
      { type: 'snapshot', snapshot: snapshot() },
      { type: 'submitRequested', questionId: 'c1.q2', answer: 'Nope' }
    );
    assert.equal(state.submitting, false);
    assert.equal(state.draft, '');
  });

  it('shows evaluation progress and preserves the answer', () => {
    const state = evaluating();
    assert.equal(state.evaluating, true);
    assert.equal(state.attemptId, 'a1');
    assert.equal(state.submitting, false);
    assert.equal(state.draft, 'My answer');
    assert.equal(canCancel(state), true);
    assert.equal(canSubmitAnswer(state), false);
    assert.equal(canEnd(state), false);
  });

  it('marks Cancelling after the cancel action and stops allowing repeat cancels', () => {
    const state = apply(evaluating(), { type: 'cancelRequested' });
    assert.equal(state.cancelling, true);
    assert.equal(canCancel(state), false);
    const again = apply(state, { type: 'cancelRequested' });
    assert.deepEqual(again, state);
  });

  it('does nothing when Cancel is clicked with no evaluation running', () => {
    const state = apply(createMockVivaState(), {
      type: 'snapshot',
      snapshot: snapshot(),
    });
    const after = apply(state, { type: 'cancelRequested' });
    assert.deepEqual(after, state);
    assert.equal(canCancel(state), false);
  });
});

// ---------------------------------------------------------------------------
// Feedback, failures, retry
// ---------------------------------------------------------------------------

describe('mock viva view state — feedback & retry', () => {
  it('renders the evaluated answer for the current question', () => {
    const state = apply(
      createMockVivaState(),
      { type: 'snapshot', snapshot: snapshot({ answered: [answerView()] }) }
    );
    const view = currentAnswerView(state.snapshot as MockVivaSnapshot);
    assert.ok(view !== undefined);
    assert.equal(view.record.score, 8);
    assert.equal(view.record.maxScore, 10);
    assert.equal(state.draft, '');
    assert.equal(canAdvance(state), true);
  });

  it('keeps the draft and offers retry after a failed evaluation', () => {
    const state = apply(evaluating(), {
      type: 'evaluationError',
      payload: {
        attemptId: 'a1',
        questionId: 'c1.q1',
        code: 'unreachable',
        message: 'The AI provider could not be reached.',
      },
    });
    assert.equal(state.evaluating, false);
    assert.equal(state.draft, 'My answer');
    assert.equal(state.error?.retryable, true);
    assert.equal(state.error?.scope, 'evaluation');
    assert.equal(canRetry(state), true);
    assert.equal(canSubmitAnswer(state), true);
  });

  it('treats cancellation like a retryable failure', () => {
    const state = apply(
      evaluating(),
      { type: 'cancelRequested' },
      {
        type: 'evaluationError',
        payload: { attemptId: 'a1', questionId: 'c1.q1', code: 'cancelled', message: 'Evaluation cancelled.' },
      }
    );
    assert.equal(state.evaluating, false);
    assert.equal(state.cancelling, false);
    assert.equal(state.draft, 'My answer');
    assert.equal(state.error?.retryable, true);
    assert.equal(canRetry(state), true);
  });

  it('ignores a late error from a superseded attempt', () => {
    const state = evaluating('a2');
    const after = apply(state, {
      type: 'evaluationError',
      payload: { attemptId: 'a1', questionId: 'c1.q1', code: 'unknown', message: 'Old attempt.' },
    });
    assert.deepEqual(after, state);
    assert.equal(after.evaluating, true);
  });

  it('ignores an evaluation error for a question that is no longer current', () => {
    const state = apply(
      createMockVivaState(),
      { type: 'snapshot', snapshot: snapshot({ current: question({ id: 'c2.q1' }) }) }
    );
    const after = apply(state, {
      type: 'evaluationError',
      payload: { attemptId: 'a1', questionId: 'c1.q1', code: 'unknown', message: 'Old question.' },
    });
    assert.deepEqual(after, state);
  });

  it('retries with the preserved answer without touching the draft', () => {
    const failed = apply(evaluating(), {
      type: 'evaluationError',
      payload: { attemptId: 'a1', questionId: 'c1.q1', code: 'unreachable', message: 'Offline.' },
    });
    const retrying = apply(failed, { type: 'retryRequested' });
    assert.equal(retrying.submitting, true);
    assert.equal(retrying.pendingAction, 'retry');
    assert.equal(retrying.error, undefined);
    assert.equal(retrying.draft, 'My answer');

    const succeeded = apply(
      retrying,
      { type: 'evaluationStarted', payload: { attemptId: 'a2', questionId: 'c1.q1' } },
      { type: 'snapshot', snapshot: snapshot({ answered: [answerView()] }) }
    );
    assert.equal(succeeded.evaluating, false);
    assert.equal(succeeded.submitting, false);
    assert.equal(succeeded.error, undefined);
    assert.equal(succeeded.phase, 'question');
  });

  it('offers retry after a webview reload when the host kept the attempt', () => {
    const restored = apply(createMockVivaState(), {
      type: 'snapshot',
      snapshot: snapshot({ attemptId: 'a7', evaluating: false }),
    });
    assert.equal(hasPreservedAnswer(restored), true);
    assert.equal(canRetry(restored), true);
  });

  it('never offers retry once the current question is answered', () => {
    const state = apply(createMockVivaState(), {
      type: 'snapshot',
      snapshot: snapshot({ attemptId: 'a7', answered: [answerView()] }),
    });
    assert.equal(hasPreservedAnswer(state), false);
    assert.equal(canRetry(state), false);
  });

  it('clears the error on a new host snapshot', () => {
    const failed = apply(evaluating(), {
      type: 'evaluationError',
      payload: { attemptId: 'a1', questionId: 'c1.q1', code: 'badResponse', message: 'Bad output.' },
    });
    const resynced = apply(failed, { type: 'snapshot', snapshot: snapshot() });
    assert.equal(resynced.error, undefined);
  });

  it('stores the host error code so the view can offer the right recovery', () => {
    const state = apply(evaluating(), {
      type: 'evaluationError',
      payload: { attemptId: 'a1', questionId: 'c1.q1', code: 'cancelled', message: 'Evaluation cancelled.' },
    });
    assert.equal(state.error?.code, 'cancelled');
    assert.equal(state.error?.scope, 'evaluation');
  });

  it('keeps a session-scoped error non-retryable and dismissable', () => {
    const failed = apply(
      createMockVivaState(),
      { type: 'snapshot', snapshot: snapshot() },
      {
        type: 'error',
        payload: {
          scope: 'session',
          code: 'notActive',
          message: 'There is no active mock viva session.',
        },
      }
    );
    assert.equal(failed.error?.scope, 'session');
    assert.equal(failed.error?.code, 'notActive');
    assert.equal(failed.error?.retryable, false);
    assert.equal(failed.snapshot !== undefined, true);
    const dismissed = apply(failed, { type: 'dismissError' });
    assert.equal(dismissed.error, undefined);
  });
});

// ---------------------------------------------------------------------------
// Follow-ups and advancement
// ---------------------------------------------------------------------------

describe('mock viva view state — follow-ups', () => {
  it('renders a follow-up as the current question without any reference answer', () => {
    const state = apply(createMockVivaState(), {
      type: 'snapshot',
      snapshot: snapshot({
        current: question({
          id: 'c1.q1.f1',
          kind: 'follow-up',
          sourceQuestionId: 'c1.q1',
          question: 'Which tests cover that refusal?',
        }),
        answered: [answerView()],
        remaining: 2,
      }),
    });
    const snapshotView = state.snapshot as MockVivaSnapshot;
    assert.equal(snapshotView.current.kind, 'follow-up');
    assert.equal(
      Object.prototype.hasOwnProperty.call(snapshotView.current, 'referenceAnswer'),
      false
    );
    // Feedback for the follow-up is absent until it is answered.
    assert.equal(currentAnswerView(snapshotView), undefined);
  });

  it('reveals a follow-up reference only after the follow-up is answered', () => {
    const followUp = question({
      id: 'c1.q1.f1',
      kind: 'follow-up',
      sourceQuestionId: 'c1.q1',
    });
    const state = apply(createMockVivaState(), {
      type: 'snapshot',
      snapshot: snapshot({
        current: followUp,
        answered: [
          answerView(),
          answerView({
            record: { questionId: 'c1.q1.f1', sourceQuestionId: 'c1.q1', question: 'Which tests?' },
          }),
        ],
        remaining: 1,
      }),
    });
    const view = currentAnswerView(state.snapshot as MockVivaSnapshot);
    assert.ok(view?.referenceAnswer !== undefined);
    assert.equal(view.referenceVerified, true);
  });
});

describe('mock viva view state — advancement', () => {
  it('allows advancing once the current question is answered', () => {
    const state = apply(
      createMockVivaState(),
      { type: 'snapshot', snapshot: snapshot({ answered: [answerView()] }) }
    );
    const advancing = apply(state, { type: 'advanceRequested' });
    assert.equal(advancing.pendingAction, 'advance');
  });

  it('treats a new question as a fresh draft', () => {
    const state = evaluating();
    const next = apply(state, {
      type: 'snapshot',
      snapshot: snapshot({
        current: question({ id: 'c2.q1', question: 'Why normalise?' }),
      }),
    });
    assert.equal(next.draft, '');
    assert.equal(next.attemptId, undefined);
    assert.equal(next.evaluating, false);
  });

  it('keeps the draft when the same question is re-pushed', () => {
    const typed = apply(
      createMockVivaState(),
      { type: 'snapshot', snapshot: snapshot() },
      { type: 'draftChanged', text: 'Half-finished thought' }
    );
    const resynced = apply(typed, { type: 'snapshot', snapshot: snapshot() });
    assert.equal(resynced.draft, 'Half-finished thought');
  });

  it('drops the draft for a different session', () => {
    const typed = apply(
      createMockVivaState(),
      { type: 'snapshot', snapshot: snapshot() },
      { type: 'draftChanged', text: 'Old session draft' }
    );
    const replaced = apply(typed, {
      type: 'snapshot',
      snapshot: snapshot({ sessionId: 's2' }),
    });
    assert.equal(replaced.draft, '');
    assert.equal(replaced.snapshot?.sessionId, 's2');
  });

  it('resets to welcome when the host clears the session', () => {
    const state = apply(
      createMockVivaState(),
      { type: 'snapshot', snapshot: snapshot() },
      { type: 'cleared' }
    );
    assert.equal(state.phase, 'welcome');
    assert.equal(state.snapshot, undefined);
  });
});

// ---------------------------------------------------------------------------
// Completion
// ---------------------------------------------------------------------------

describe('mock viva view state — completion', () => {
  const record = {
    schemaVersion: 1 as const,
    sessionId: 's1',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:06:00.000Z',
    questionSource: 'prepared' as const,
    provider: 'ollama' as const,
    modelLabel: 'Llama 3 (8B)',
    sharing: 'relevant-files' as const,
    aiAllowRemote: false,
    answers: [
      {
        questionId: 'c1.q1',
        categoryTitle: 'Backend',
        question: 'How is a receipt validated?',
        difficulty: 'beginner' as const,
        answer: 'It checks the signature.',
        score: 8,
        maxScore: 10,
        feedback: 'Solid.',
        strengths: [],
        improvements: [],
        answeredAt: '2026-01-01T00:01:00.000Z',
      },
    ],
    summary: {
      answered: 1,
      averageScore: 8,
      maxScore: 10,
      percent: 80,
      byDifficulty: [{ difficulty: 'beginner' as const, answered: 1, averageScore: 8 }],
      byCategory: [{ categoryTitle: 'Backend', answered: 1, averageScore: 8 }],
      strengths: ['Clear'],
      improvements: ['Mention tests'],
    },
  };

  it('shows the completed summary and forgets the live snapshot', () => {
    const state = apply(evaluating(), {
      type: 'completed',
      payload: { record, saved: true },
    });
    assert.equal(state.phase, 'completed');
    assert.equal(state.snapshot, undefined);
    assert.equal(state.completion?.saved, true);
    assert.equal(state.completion?.record.summary.percent, 80);
    assert.equal(state.draft, '');
    assert.equal(canAdvance(state), false);
  });

  it('keeps an unsaved completion visible with the host warning', () => {
    const state = apply(createMockVivaState(), {
      type: 'completed',
      payload: {
        record,
        saved: false,
        saveWarning: 'The completed mock viva was not saved to local history.',
      },
    });
    assert.equal(state.completion?.saved, false);
    assert.ok(state.completion?.saveWarning?.includes('not saved'));
  });

  it('returns home from completion while keeping the history list', () => {
    const completed = apply(
      createMockVivaState(),
      { type: 'history', sessions: [historyRow()] },
      { type: 'completed', payload: { record, saved: true } },
      { type: 'homeRequested' }
    );
    assert.equal(completed.phase, 'welcome');
    assert.equal(completed.completion, undefined);
    assert.equal(completed.history.length, 1);
    assert.equal(completed.historyLoaded, true);
  });

  it('keeps the summary when the host reports a cleared session after completion', () => {
    const completed = apply(
      createMockVivaState(),
      { type: 'completed', payload: { record, saved: true } },
      { type: 'cleared' }
    );
    assert.equal(completed.phase, 'completed');
    assert.equal(completed.completion?.record.sessionId, 's1');
  });

  it('forgets the old summary when a new session snapshot arrives', () => {
    const restarted = apply(
      createMockVivaState(),
      { type: 'completed', payload: { record, saved: true } },
      { type: 'snapshot', snapshot: snapshot({ sessionId: 's2' }) }
    );
    assert.equal(restarted.phase, 'question');
    assert.equal(restarted.completion, undefined);
    assert.equal(restarted.snapshot?.sessionId, 's2');
  });
});

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

describe('mock viva view state — history', () => {
  it('stores the summary-only history from the host', () => {
    const state = apply(createMockVivaState(), {
      type: 'history',
      sessions: [historyRow(), historyRow({ sessionId: 'h2', answered: 2 })],
    });
    assert.equal(state.historyLoaded, true);
    assert.equal(state.history.length, 2);
    assert.equal(state.historyError, undefined);
  });

  it('marks the list empty after a successful clear', () => {
    const state = apply(
      createMockVivaState(),
      { type: 'history', sessions: [historyRow()] },
      { type: 'clearHistoryRequested' },
      { type: 'history', sessions: [] }
    );
    assert.equal(state.clearingHistory, false);
    assert.deepEqual([...state.history], []);
  });

  it('reports a failed clear without dropping the existing rows', () => {
    const state = apply(
      createMockVivaState(),
      { type: 'history', sessions: [historyRow()] },
      { type: 'clearHistoryRequested' },
      { type: 'error', payload: { scope: 'history', code: 'unknown', message: 'History could not be cleared.' } }
    );
    assert.equal(state.history.length, 1);
    assert.equal(state.clearingHistory, false);
    assert.ok(state.historyError?.includes('could not be cleared'));
  });

  it('formats summary rows without answer text or reference answers', () => {
    const row = historyRowModel(historyRow(), (kind) => `provider:${kind}`);
    assert.equal(row.answeredLabel, '4 questions answered');
    assert.equal(row.scoreLabel, 'Average 7.3 / 10');
    assert.equal(row.percentLabel, '73%');
    assert.equal(row.sourceLabel, 'Your prepared questions');
    assert.equal(row.providerLabel, 'provider:ollama');
    assert.notEqual(row.dateLabel, 'Unknown date');
    const serialized = JSON.stringify(row);
    assert.ok(!serialized.includes('Solid answer.'));
    assert.ok(!serialized.includes('REF_SUMMARY'));
    assert.ok(!('answers' in row));
  });
});

// ---------------------------------------------------------------------------
// Copy, privacy and formatting
// ---------------------------------------------------------------------------

describe('mock viva view — privacy copy', () => {
  it('says no workspace context was shared for `none`', () => {
    const text = evaluationContextText({
      mode: 'none',
      filesIncluded: 0,
      charsIncluded: 0,
      ungrounded: true,
    });
    assert.ok(text.includes('without workspace context'));
    assert.equal(
      evaluationContextBadge({ mode: 'none', filesIncluded: 0, charsIncluded: 0, ungrounded: true }),
      'No workspace context'
    );
    assert.equal(pendingContextText('none'), 'This answer will be evaluated without workspace context.');
  });

  it('never claims files were shared for structure-only', () => {
    const text = evaluationContextText({
      mode: 'structure-only',
      filesIncluded: 0,
      charsIncluded: 900,
      ungrounded: false,
    });
    assert.ok(text.includes('no file contents'));
    assert.ok(!text.includes('excerpt'));
    assert.equal(
      evaluationContextBadge({ mode: 'structure-only', filesIncluded: 0, charsIncluded: 900, ungrounded: false }),
      'Project structure only'
    );
  });

  it('reports file excerpts only when they were actually included', () => {
    const withFiles = evaluationContextText({
      mode: 'relevant-files',
      filesIncluded: 3,
      charsIncluded: 2400,
      ungrounded: false,
    });
    assert.ok(withFiles.includes('3 file excerpts'));

    const withoutFiles = evaluationContextText({
      mode: 'relevant-files',
      filesIncluded: 0,
      charsIncluded: 900,
      ungrounded: false,
    });
    assert.ok(withoutFiles.includes('no file excerpts'));
    assert.ok(!withoutFiles.includes('excerpts shared'));
    assert.equal(
      evaluationContextBadge({ mode: 'relevant-files', filesIncluded: 0, charsIncluded: 900, ungrounded: false }),
      'Project structure only'
    );
  });

  it('describes local-only and remote-allowed sharing honestly', () => {
    assert.ok(privacyText('structure-only', false).includes('local only'));
    assert.ok(privacyText('relevant-files', true).includes('remote allowed'));
    assert.ok(privacyText('none', false).startsWith('no workspace context'));
  });

  it('formats scores and percentages without recalculating them', () => {
    assert.equal(scoreText(8, 10), '8 / 10');
    assert.equal(percentText(72.5), '73%');
  });
});

describe('mock viva view — formatting', () => {
  it('formats durations from host timestamps', () => {
    assert.equal(
      formatDuration('2026-01-01T00:00:00.000Z', '2026-01-01T00:00:42.000Z'),
      '42s'
    );
    assert.equal(
      formatDuration('2026-01-01T00:00:00.000Z', '2026-01-01T00:04:30.000Z'),
      '4 min 30s'
    );
    assert.equal(
      formatDuration('2026-01-01T00:00:00.000Z', '2026-01-01T02:00:00.000Z'),
      '2 h'
    );
  });

  it('returns undefined for unusable timestamps instead of guessing', () => {
    assert.equal(formatDuration('not-a-date', '2026-01-01T00:00:00.000Z'), undefined);
    assert.equal(
      formatDuration('2026-01-01T01:00:00.000Z', '2026-01-01T00:00:00.000Z'),
      undefined
    );
  });

  it('falls back honestly for an invalid history date', () => {
    assert.equal(formatSessionDate('nope'), 'Unknown date');
  });
});
