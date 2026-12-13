/**
 * Mock Viva coordinator tests (P5.1 Step 3).
 *
 * Everything is faked: `collect` never reaches a provider, storage is an
 * in-memory array, and emit collects messages for assertion. This is where the
 * retry/cancellation/supersession rules are proven, because they are the part
 * of Mock Viva that can silently corrupt a session.
 */
import * as assert from 'assert';
import {
  applyMockVivaEvaluation,
  createMockVivaSession,
  toMockVivaRecord,
  type MockVivaRuntimeMeta,
  type MockVivaSessionRecord,
} from '../../src/ai/mockViva';
import {
  MockVivaCoordinator,
  type MockVivaCoordinatorDeps,
  type MockVivaSaveOutcome,
} from '../../src/ai/mockVivaCoordinator';
import type { AiCollectOutcome } from '../../src/ai/aiService';
import type { AiSharingKind } from '../../src/ai/settings';
import type {
  HostToWebviewMessage,
  VivaPreparationSnapshot,
} from '../../src/ui/messages';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface CollectCall {
  question: string;
  options: { systemSuffix?: string; userTurn?: string };
}

type MessageOf<T extends HostToWebviewMessage['type']> = Extract<
  HostToWebviewMessage,
  { type: T }
>;

function messagesOf<T extends HostToWebviewMessage['type']>(
  messages: readonly HostToWebviewMessage[],
  type: T
): MessageOf<T>[] {
  return messages.filter((message): message is MessageOf<T> => message.type === type);
}

function lastOf<T extends HostToWebviewMessage['type']>(
  messages: readonly HostToWebviewMessage[],
  type: T
): MessageOf<T> {
  const all = messagesOf(messages, type);
  assert.ok(all.length > 0, `expected at least one "${type}" message`);
  return all[all.length - 1] as MessageOf<T>;
}

function makePreparation(): VivaPreparationSnapshot {
  return {
    schemaVersion: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
    provider: 'ollama',
    modelLabel: 'Llama 3 (8B)',
    sharing: 'relevant-files',
    aiAllowRemote: false,
    categories: [
      {
        id: 'c1',
        title: 'Backend',
        questions: [
          {
            id: 'c1.q1',
            question: 'How is a receipt validated?',
            difficulty: 'beginner',
            answer: { summary: 'REF_Q1_TOKEN the signature is verified.' },
            needsVerification: false,
          },
          {
            id: 'c1.q2',
            question: 'Where is the receipt stored?',
            difficulty: 'advanced',
            answer: { summary: 'REF_Q2_TOKEN in SQLite.' },
            needsVerification: true,
          },
        ],
      },
      {
        id: 'c2',
        title: 'Data',
        questions: [
          {
            id: 'c2.q1',
            question: 'Why normalize the schema?',
            difficulty: 'intermediate',
            answer: { summary: 'REF_Q3_TOKEN to avoid duplication.' },
            needsVerification: false,
          },
        ],
      },
    ],
    preparedIds: [],
  };
}

const DEFAULT_RUNTIME: MockVivaRuntimeMeta = {
  provider: 'ollama',
  modelLabel: 'Llama 3 (8B)',
  sharing: 'relevant-files',
  aiAllowRemote: false,
};

function okText(score = 8): string {
  return JSON.stringify({
    score,
    feedback: 'Good answer.',
    strengths: ['Clear'],
    improvements: ['Add an example'],
    followUp: '',
  });
}

function okOutcome(options: {
  sharing?: AiSharingKind;
  filesIncluded?: number;
  charsIncluded?: number;
  text?: string;
} = {}): AiCollectOutcome {
  const sharing = options.sharing ?? 'relevant-files';
  return {
    status: 'collected',
    text: options.text ?? okText(),
    info: {
      session: 'ai-session',
      provider: 'ollama',
      modelLabel: 'Llama 3 (8B)',
      modelId: 'llama3:8b',
      processing: 'local',
      sharing,
      aiAllowRemote: false,
      contextShared: {
        mode: sharing,
        filesIncluded: options.filesIncluded ?? 2,
        charsIncluded: options.charsIncluded ?? 1200,
      },
    },
  };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeRecord(finishedAt: string): MockVivaSessionRecord {
  const created = createMockVivaSession({
    sessionId: 'history-1',
    startedAt: '2026-01-01T00:00:00.000Z',
    preparation: {
      schemaVersion: 1,
      generatedAt: makePreparation().generatedAt,
      categories: makePreparation().categories,
    },
    runtime: DEFAULT_RUNTIME,
    preparedIds: [],
  });
  assert.ok(created.ok);
  const answered = applyMockVivaEvaluation({
    state: created.state,
    answer: 'An answer',
    evaluation: {
      score: 7,
      maxScore: 10,
      feedback: 'HISTORY_FEEDBACK_TOKEN',
      strengths: [],
      improvements: [],
    },
    answeredAt: '2026-01-01T00:01:00.000Z',
  });
  return toMockVivaRecord(answered, finishedAt);
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  coordinator: MockVivaCoordinator;
  messages: HostToWebviewMessage[];
  collectCalls: CollectCall[];
  saveCalls: MockVivaSessionRecord[];
  saveResult: { value: MockVivaSaveOutcome };
  history: MockVivaSessionRecord[];
  clearCalls: { value: number };
  cancelCalls: { value: number };
  runtime: { value: MockVivaRuntimeMeta };
  setPreparation(value: VivaPreparationSnapshot | undefined): void;
  failPreparationLoad(): void;
  failHistoryLoad(): void;
  failHistoryClear(): void;
  queueOutcome(outcome: AiCollectOutcome): void;
  deferNextOutcome(): { resolve(outcome: AiCollectOutcome): void };
  failNextCollect(): void;
}

function makeHarness(): Harness {
  const messages: HostToWebviewMessage[] = [];
  const collectCalls: CollectCall[] = [];
  const saveCalls: MockVivaSessionRecord[] = [];
  const queue: Array<AiCollectOutcome | (() => Promise<AiCollectOutcome>)> = [];
  let preparation: VivaPreparationSnapshot | undefined = makePreparation();
  let preparationError = false;
  let historyError = false;
  let clearError = false;
  let collectError = false;
  let counter = 0;

  const harness: Harness = {
    coordinator: undefined as unknown as MockVivaCoordinator,
    messages,
    collectCalls,
    saveCalls,
    saveResult: { value: { ok: true } },
    history: [],
    clearCalls: { value: 0 },
    cancelCalls: { value: 0 },
    runtime: { value: DEFAULT_RUNTIME },
    setPreparation(value) {
      preparation = value;
    },
    failPreparationLoad() {
      preparationError = true;
    },
    failHistoryLoad() {
      historyError = true;
    },
    failHistoryClear() {
      clearError = true;
    },
    queueOutcome(outcome) {
      queue.push(outcome);
    },
    deferNextOutcome() {
      let resolve: (outcome: AiCollectOutcome) => void = () => undefined;
      queue.push(
        () =>
          new Promise<AiCollectOutcome>((done) => {
            resolve = done;
          })
      );
      return { resolve: (outcome) => resolve(outcome) };
    },
    failNextCollect() {
      collectError = true;
    },
  };

  const deps: MockVivaCoordinatorDeps = {
    async collect(question, options) {
      collectCalls.push({ question, options });
      if (collectError) {
        collectError = false;
        throw new Error('transport exploded');
      }
      const next = queue.shift();
      if (next === undefined) return okOutcome();
      return typeof next === 'function' ? next() : next;
    },
    cancelActiveCollection() {
      harness.cancelCalls.value++;
    },
    emit(message) {
      messages.push(message);
    },
    nextAttemptId: () => `attempt-${++counter}`,
    nextSessionId: () => `session-${++counter}`,
    now: () => '2026-01-01T00:00:00.000Z',
    async loadPreparation() {
      if (preparationError) throw new Error('disk on fire');
      return preparation;
    },
    async saveSession(record) {
      saveCalls.push(record);
      return harness.saveResult.value;
    },
    async loadHistory() {
      if (historyError) throw new Error('history unreadable');
      return harness.history;
    },
    async clearHistory() {
      if (clearError) throw new Error('history readonly');
      harness.clearCalls.value++;
      harness.history = [];
    },
    resolveRuntimeMeta: () => harness.runtime.value,
  };

  harness.coordinator = new MockVivaCoordinator(deps);
  return harness;
}

/** Answers the current question and advances, until the session completes. */
async function runToCompletion(harness: Harness): Promise<void> {
  const coordinator = harness.coordinator;
  for (let step = 0; step < 10 && coordinator.hasActiveSession; step++) {
    const snapshot = lastOf(harness.messages, 'mockVivaSnapshot').payload;
    await coordinator.submitAnswer(snapshot.current.id, `answer ${step}`);
    await coordinator.advance();
  }
  assert.equal(coordinator.hasActiveSession, false, 'session did not complete');
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

describe('mock viva coordinator — start', () => {
  it('refuses to start without a saved preparation and never calls the AI', async () => {
    const h = makeHarness();
    h.setPreparation(undefined);

    await h.coordinator.start();

    const error = lastOf(h.messages, 'mockVivaError');
    assert.equal(error.payload.scope, 'start');
    assert.equal(error.payload.code, 'noPreparation');
    assert.equal(h.collectCalls.length, 0);
    assert.equal(h.coordinator.hasActiveSession, false);
  });

  it('reports an unreadable preparation honestly', async () => {
    const h = makeHarness();
    h.failPreparationLoad();

    await h.coordinator.start();

    assert.equal(lastOf(h.messages, 'mockVivaError').payload.code, 'noPreparation');
  });

  it('starts from every question when nothing was marked prepared', async () => {
    const h = makeHarness();

    await h.coordinator.start();

    const snapshot = lastOf(h.messages, 'mockVivaSnapshot').payload;
    assert.equal(snapshot.current.id, 'c1.q1');
    assert.equal(snapshot.questionSource, 'all');
    assert.equal(snapshot.answered.length, 0);
    assert.equal(snapshot.evaluating, false);
    // No reference answer can be read from an unanswered question.
    assert.ok(!JSON.stringify(snapshot.current).includes('REF_Q1_TOKEN'));
    assert.equal(snapshot.provider, DEFAULT_RUNTIME.provider);
    assert.equal(snapshot.modelLabel, DEFAULT_RUNTIME.modelLabel);
  });

  it('prefers the student\'s prepared questions when available', async () => {
    const h = makeHarness();
    h.setPreparation({ ...makePreparation(), preparedIds: ['c2.q1'] });

    await h.coordinator.start();

    const snapshot = lastOf(h.messages, 'mockVivaSnapshot').payload;
    assert.equal(snapshot.current.id, 'c2.q1');
    assert.equal(snapshot.questionSource, 'prepared');
  });

  it('preparedOnly:false deliberately uses all questions', async () => {
    const h = makeHarness();
    h.setPreparation({ ...makePreparation(), preparedIds: ['c2.q1'] });

    await h.coordinator.start({ preparedOnly: false });

    const snapshot = lastOf(h.messages, 'mockVivaSnapshot').payload;
    assert.equal(snapshot.current.id, 'c1.q1');
    assert.equal(snapshot.questionSource, 'all');
  });

  it('refuses a second session while one is active', async () => {
    const h = makeHarness();
    await h.coordinator.start();

    await h.coordinator.start();

    assert.equal(lastOf(h.messages, 'mockVivaError').payload.code, 'busy');
    assert.equal(h.coordinator.hasActiveSession, true);
  });

  it('reports unreadable AI settings instead of starting', async () => {
    const messages: HostToWebviewMessage[] = [];
    const coordinator = new MockVivaCoordinator({
      collect: async () => okOutcome(),
      emit: (message) => {
        messages.push(message);
      },
      nextAttemptId: () => 'attempt',
      nextSessionId: () => 'session',
      now: () => '2026-01-01T00:00:00.000Z',
      loadPreparation: async () => makePreparation(),
      saveSession: async () => ({ ok: true }),
      loadHistory: async () => [],
      clearHistory: async () => undefined,
      resolveRuntimeMeta: () => {
        throw new Error('settings unreadable');
      },
    });

    await coordinator.start();

    assert.equal(lastOf(messages, 'mockVivaError').payload.code, 'unknown');
    assert.equal(coordinator.hasActiveSession, false);
  });
});

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

describe('mock viva coordinator — evaluation', () => {
  it('evaluates through the injected collect and records the answer', async () => {
    const h = makeHarness();
    await h.coordinator.start();

    await h.coordinator.submitAnswer('c1.q1', 'It verifies the signature.');

    assert.equal(h.collectCalls.length, 1);
    assert.equal(h.collectCalls[0]?.question, 'How is a receipt validated?');
    assert.ok(h.collectCalls[0]?.options.userTurn?.includes('It verifies the signature.'));
    const snapshot = lastOf(h.messages, 'mockVivaSnapshot').payload;
    assert.equal(snapshot.answered.length, 1);
    assert.equal(snapshot.answered[0]?.record.score, 8);
    assert.equal(snapshot.current.id, 'c1.q1');
  });

  it('announces the evaluation before the resulting snapshot', async () => {
    const h = makeHarness();
    await h.coordinator.start();
    h.messages.length = 0;

    await h.coordinator.submitAnswer('c1.q1', 'answer');

    assert.deepEqual(
      h.messages.map((message) => message.type),
      ['mockVivaEvaluationStarted', 'mockVivaSnapshot']
    );
  });

  it('includes the reference answer only for relevant-files', async () => {
    const h = makeHarness();
    await h.coordinator.start();

    await h.coordinator.submitAnswer('c1.q1', 'answer');

    assert.ok(h.collectCalls[0]?.options.userTurn?.includes('REF_Q1_TOKEN'));
    assert.ok(h.collectCalls[0]?.options.userTurn?.includes('REFERENCE ANSWER (verified'));
  });

  it('excludes the reference answer for none', async () => {
    const h = makeHarness();
    h.runtime.value = { ...DEFAULT_RUNTIME, sharing: 'none' };
    await h.coordinator.start();

    await h.coordinator.submitAnswer('c1.q1', 'answer');

    const prompt = h.collectCalls[0]?.options;
    assert.ok(!prompt?.userTurn?.includes('REF_Q1_TOKEN'));
    assert.ok(!prompt?.systemSuffix?.includes('REF_Q1_TOKEN'));
    assert.ok(prompt?.systemSuffix?.includes('No reference answer is available'));
  });

  it('excludes the reference answer for structure-only', async () => {
    const h = makeHarness();
    h.runtime.value = { ...DEFAULT_RUNTIME, sharing: 'structure-only' };
    await h.coordinator.start();

    await h.coordinator.submitAnswer('c1.q1', 'answer');

    assert.ok(!h.collectCalls[0]?.options.userTurn?.includes('REF_Q1_TOKEN'));
  });

  it('labels an unverified reference answer as a hypothesis', async () => {
    const h = makeHarness();
    h.setPreparation({ ...makePreparation(), preparedIds: ['c1.q2'] });
    await h.coordinator.start();

    await h.coordinator.submitAnswer('c1.q2', 'answer');

    assert.ok(h.collectCalls[0]?.options.userTurn?.includes('UNVERIFIED'));
    const snapshot = lastOf(h.messages, 'mockVivaSnapshot').payload;
    assert.equal(snapshot.answered[0]?.referenceVerified, false);
  });

  it('records what the evaluation actually shared', async () => {
    const h = makeHarness();
    h.runtime.value = { ...DEFAULT_RUNTIME, sharing: 'none' };
    await h.coordinator.start();
    h.queueOutcome(okOutcome({ sharing: 'none', filesIncluded: 0, charsIncluded: 0 }));

    await h.coordinator.submitAnswer('c1.q1', 'answer');

    const snapshot = lastOf(h.messages, 'mockVivaSnapshot').payload;
    assert.deepEqual(snapshot.answered[0]?.evaluationContext, {
      mode: 'none',
      filesIncluded: 0,
      charsIncluded: 0,
      ungrounded: true,
    });
  });

  it('updates the session posture from the real outcome', async () => {
    const h = makeHarness();
    await h.coordinator.start();
    h.queueOutcome({
      status: 'collected',
      text: okText(),
      info: {
        session: 'ai-2',
        provider: 'gemini',
        modelLabel: 'Gemini 2.0 Flash',
        modelId: 'gemini-2.0-flash',
        processing: 'remote',
        sharing: 'structure-only',
        aiAllowRemote: true,
        contextShared: {
          mode: 'structure-only',
          filesIncluded: 0,
          charsIncluded: 400,
        },
      },
    });

    await h.coordinator.submitAnswer('c1.q1', 'answer');

    const snapshot = lastOf(h.messages, 'mockVivaSnapshot').payload;
    assert.equal(snapshot.provider, 'gemini');
    assert.equal(snapshot.modelLabel, 'Gemini 2.0 Flash');
    assert.equal(snapshot.sharing, 'structure-only');
    assert.equal(snapshot.aiAllowRemote, true);
  });

  it('treats a blank answer as legitimate and marks it explicitly', async () => {
    const h = makeHarness();
    await h.coordinator.start();

    await h.coordinator.submitAnswer('c1.q1', '   ');

    assert.ok(h.collectCalls[0]?.options.userTurn?.includes('(no answer was given)'));
    const snapshot = lastOf(h.messages, 'mockVivaSnapshot').payload;
    assert.equal(snapshot.answered[0]?.record.answer, '');
  });

  it('bounds a runaway answer before it reaches the provider', async () => {
    const h = makeHarness();
    await h.coordinator.start();

    await h.coordinator.submitAnswer('c1.q1', 'x'.repeat(5000));

    const userTurn = h.collectCalls[0]?.options.userTurn ?? '';
    assert.ok(userTurn.includes('x'.repeat(4000)));
    assert.ok(!userTurn.includes('x'.repeat(4001)));
  });

  it('never records an answer when the model output is malformed', async () => {
    const h = makeHarness();
    await h.coordinator.start();
    h.queueOutcome(okOutcome({ text: 'definitely not json' }));

    await h.coordinator.submitAnswer('c1.q1', 'answer');

    const error = lastOf(h.messages, 'mockVivaEvaluationError');
    assert.equal(error.payload.code, 'badResponse');
    const snapshot = lastOf(h.messages, 'mockVivaSnapshot').payload;
    assert.equal(snapshot.answered.length, 0);
    // Retry is possible with the preserved answer.
    h.queueOutcome(okOutcome());
    await h.coordinator.retryEvaluation('c1.q1');
    assert.equal(h.collectCalls.length, 2);
    assert.equal(
      lastOf(h.messages, 'mockVivaSnapshot').payload.answered.length,
      1
    );
  });

  it('preserves the failure code and the answer when the provider fails', async () => {
    const h = makeHarness();
    await h.coordinator.start();
    h.queueOutcome({
      status: 'failed',
      code: 'unreachable',
      message: 'Ollama is not reachable.',
    });

    await h.coordinator.submitAnswer('c1.q1', 'my precious answer');

    const error = lastOf(h.messages, 'mockVivaEvaluationError');
    assert.equal(error.payload.code, 'unreachable');
    assert.equal(h.coordinator.hasActiveSession, true);

    h.queueOutcome(okOutcome());
    await h.coordinator.retryEvaluation('c1.q1');
    assert.equal(h.collectCalls.length, 2);
    assert.ok(h.collectCalls[1]?.options.userTurn?.includes('my precious answer'));
  });

  it('reports an abandoned collection as a retryable cancellation', async () => {
    const h = makeHarness();
    await h.coordinator.start();
    h.queueOutcome({ status: 'abandoned' });

    await h.coordinator.submitAnswer('c1.q1', 'answer');

    const error = lastOf(h.messages, 'mockVivaEvaluationError');
    assert.equal(error.payload.code, 'cancelled');
    assert.ok(error.payload.message.includes('retry'));

    h.queueOutcome(okOutcome());
    await h.coordinator.retryEvaluation('c1.q1');
    assert.equal(lastOf(h.messages, 'mockVivaSnapshot').payload.answered.length, 1);
  });

  it('turns a thrown transport error into an honest failure', async () => {
    const h = makeHarness();
    await h.coordinator.start();
    h.failNextCollect();

    await h.coordinator.submitAnswer('c1.q1', 'answer');

    const error = lastOf(h.messages, 'mockVivaEvaluationError');
    assert.equal(error.payload.code, 'unknown');
    assert.ok(!error.payload.message.includes('transport exploded'));
  });
});

// ---------------------------------------------------------------------------
// Cancellation, retry, duplicates, stale attempts
// ---------------------------------------------------------------------------

describe('mock viva coordinator — cancellation and retry', () => {
  it('cancels the active collection and keeps the answer for retry', async () => {
    const h = makeHarness();
    await h.coordinator.start();
    const deferred = h.deferNextOutcome();

    const pending = h.coordinator.submitAnswer('c1.q1', 'preserved answer');
    await flush();
    assert.equal(h.coordinator.isEvaluating, true);

    h.coordinator.cancelEvaluation();
    assert.equal(h.cancelCalls.value, 1);

    deferred.resolve({ status: 'failed', code: 'cancelled', message: 'cancelled' });
    await pending;

    assert.equal(lastOf(h.messages, 'mockVivaEvaluationError').payload.code, 'cancelled');
    assert.equal(h.coordinator.isEvaluating, false);

    h.queueOutcome(okOutcome());
    await h.coordinator.retryEvaluation('c1.q1');
    assert.ok(h.collectCalls[1]?.options.userTurn?.includes('preserved answer'));
  });

  it('does not touch the AI service when nothing is evaluating', () => {
    const h = makeHarness();
    h.coordinator.cancelEvaluation();
    assert.equal(h.cancelCalls.value, 0);
  });

  it('refuses a second submission while one is in flight', async () => {
    const h = makeHarness();
    await h.coordinator.start();
    const deferred = h.deferNextOutcome();

    const pending = h.coordinator.submitAnswer('c1.q1', 'first');
    await flush();
    await h.coordinator.submitAnswer('c1.q1', 'second');

    assert.equal(lastOf(h.messages, 'mockVivaError').payload.code, 'busy');
    assert.equal(h.collectCalls.length, 1);

    deferred.resolve(okOutcome());
    await pending;
    assert.equal(lastOf(h.messages, 'mockVivaSnapshot').payload.answered.length, 1);
  });

  it('never records a duplicate answer for an already-evaluated question', async () => {
    const h = makeHarness();
    await h.coordinator.start();
    await h.coordinator.submitAnswer('c1.q1', 'answer');
    assert.equal(h.collectCalls.length, 1);

    await h.coordinator.submitAnswer('c1.q1', 'answer again');

    assert.equal(h.collectCalls.length, 1);
    assert.equal(lastOf(h.messages, 'mockVivaSnapshot').payload.answered.length, 1);
  });

  it('rejects a submission for a question that is not current', async () => {
    const h = makeHarness();
    await h.coordinator.start();

    await h.coordinator.submitAnswer('c1.q2', 'answer');

    assert.equal(lastOf(h.messages, 'mockVivaError').payload.code, 'notActive');
    assert.equal(h.collectCalls.length, 0);
  });

  it('refuses to retry when there is no preserved answer', async () => {
    const h = makeHarness();
    await h.coordinator.start();

    await h.coordinator.retryEvaluation('c1.q1');

    assert.equal(lastOf(h.messages, 'mockVivaError').payload.code, 'notActive');
    assert.equal(h.collectCalls.length, 0);
  });

  it('drops a result that resolves after disposal', async () => {
    const h = makeHarness();
    await h.coordinator.start();
    const deferred = h.deferNextOutcome();

    const pending = h.coordinator.submitAnswer('c1.q1', 'answer');
    await flush();
    const beforeDispose = h.messages.length;

    h.coordinator.dispose();
    deferred.resolve(okOutcome());
    await pending;

    assert.equal(h.messages.length, beforeDispose);
    assert.equal(h.coordinator.hasActiveSession, false);
  });

  it('ignores work attempted after disposal', async () => {
    const h = makeHarness();
    await h.coordinator.start();
    h.coordinator.dispose();
    const before = h.messages.length;

    await h.coordinator.submitAnswer('c1.q1', 'answer');
    await h.coordinator.advance();
    await h.coordinator.start();

    assert.equal(h.messages.length, before);
  });
});

// ---------------------------------------------------------------------------
// Advancement, completion, persistence
// ---------------------------------------------------------------------------

describe('mock viva coordinator — advancement and completion', () => {
  it('refuses to advance before the current question is answered', async () => {
    const h = makeHarness();
    await h.coordinator.start();

    await h.coordinator.advance();

    const error = lastOf(h.messages, 'mockVivaError');
    assert.equal(error.payload.scope, 'advance');
    assert.equal(error.payload.code, 'unanswered');
  });

  it('moves to the next question after an evaluation', async () => {
    const h = makeHarness();
    await h.coordinator.start();
    await h.coordinator.submitAnswer('c1.q1', 'answer');

    await h.coordinator.advance();

    const snapshot = lastOf(h.messages, 'mockVivaSnapshot').payload;
    assert.notEqual(snapshot.current.id, 'c1.q1');
    assert.equal(snapshot.answered.length, 1);
    assert.equal(snapshot.evaluating, false);
  });

  it('completes, saves and clears the session after the last question', async () => {
    const h = makeHarness();
    await h.coordinator.start();

    await runToCompletion(h);

    const completed = lastOf(h.messages, 'mockVivaCompleted');
    assert.equal(completed.payload.saved, true);
    assert.equal(h.saveCalls.length, 1);
    assert.equal(completed.payload.record.answers.length, 3);
    assert.ok(completed.payload.record.summary.answered === 3);
    assert.equal(h.coordinator.hasActiveSession, false);
  });

  it('reports a completed-but-unsaved session honestly', async () => {
    const h = makeHarness();
    h.saveResult.value = {
      ok: false,
      code: 'writeFailed',
      message: 'The completed mock viva was not saved.',
    };
    await h.coordinator.start();

    await runToCompletion(h);

    const completed = lastOf(h.messages, 'mockVivaCompleted');
    assert.equal(completed.payload.saved, false);
    assert.equal(
      completed.payload.saveWarning,
      'The completed mock viva was not saved.'
    );
  });

  it('treats a thrown storage error as an unsaved completion', async () => {
    const h = makeHarness();
    h.coordinator = new MockVivaCoordinator({
      collect: async () => okOutcome(),
      emit: (message) => {
        h.messages.push(message);
      },
      nextAttemptId: () => 'attempt-x',
      nextSessionId: () => 'session-x',
      now: () => '2026-01-01T00:00:00.000Z',
      loadPreparation: async () => makePreparation(),
      saveSession: async () => {
        throw new Error('disk');
      },
      loadHistory: async () => [],
      clearHistory: async () => undefined,
      resolveRuntimeMeta: () => DEFAULT_RUNTIME,
    });
    await h.coordinator.start();

    await runToCompletion(h);

    const completed = lastOf(h.messages, 'mockVivaCompleted');
    assert.equal(completed.payload.saved, false);
    assert.ok(completed.payload.saveWarning?.includes('not saved'));
  });

  it('discards an untouched session instead of saving an empty record', async () => {
    const h = makeHarness();
    await h.coordinator.start();

    await h.coordinator.end();

    assert.equal(lastOf(h.messages, 'mockVivaCleared').type, 'mockVivaCleared');
    assert.equal(h.saveCalls.length, 0);
    assert.equal(h.coordinator.hasActiveSession, false);
  });

  it('saves an early-ended session that has answers', async () => {
    const h = makeHarness();
    await h.coordinator.start();
    await h.coordinator.submitAnswer('c1.q1', 'answer');

    await h.coordinator.end();

    assert.equal(h.saveCalls.length, 1);
    assert.equal(lastOf(h.messages, 'mockVivaCompleted').payload.saved, true);
  });

  it('refuses to end or advance while an evaluation is in flight', async () => {
    const h = makeHarness();
    await h.coordinator.start();
    const deferred = h.deferNextOutcome();
    const pending = h.coordinator.submitAnswer('c1.q1', 'answer');
    await flush();

    await h.coordinator.end();
    await h.coordinator.advance();

    const errors = messagesOf(h.messages, 'mockVivaError');
    assert.deepEqual(
      errors.map((message) => message.payload.code),
      ['busy', 'busy']
    );

    deferred.resolve(okOutcome());
    await pending;
  });
});

// ---------------------------------------------------------------------------
// History and snapshots
// ---------------------------------------------------------------------------

describe('mock viva coordinator — history and snapshots', () => {
  it('pushes summary-only history', async () => {
    const h = makeHarness();
    h.history = [makeRecord('2026-01-02T00:00:00.000Z')];

    await h.coordinator.pushHistory();

    const history = lastOf(h.messages, 'mockVivaHistory').payload;
    assert.equal(history.sessions.length, 1);
    assert.equal(history.sessions[0]?.sessionId, 'history-1');
    assert.ok(!JSON.stringify(history).includes('HISTORY_FEEDBACK_TOKEN'));
  });

  it('clears history and re-pushes the empty list', async () => {
    const h = makeHarness();
    h.history = [makeRecord('2026-01-02T00:00:00.000Z')];

    await h.coordinator.clearHistory();

    assert.equal(h.clearCalls.value, 1);
    assert.equal(lastOf(h.messages, 'mockVivaHistory').payload.sessions.length, 0);
  });

  it('reports unreadable history instead of throwing', async () => {
    const h = makeHarness();
    h.failHistoryLoad();

    await h.coordinator.pushHistory();

    assert.equal(lastOf(h.messages, 'mockVivaError').payload.scope, 'history');
  });

  it('reports a failed history clear', async () => {
    const h = makeHarness();
    h.failHistoryClear();

    await h.coordinator.clearHistory();

    assert.equal(lastOf(h.messages, 'mockVivaError').payload.scope, 'history');
  });

  it('sends nothing on a quiet snapshot push without a session', async () => {
    const h = makeHarness();

    await h.coordinator.pushSnapshot();

    assert.equal(h.messages.length, 0);
  });

  it('resets a stale webview with mockVivaCleared on explicit request', async () => {
    const h = makeHarness();

    await h.coordinator.requestSnapshot();

    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0]?.type, 'mockVivaCleared');
  });

  it('re-pushes the active session snapshot on request (panel reload)', async () => {
    const h = makeHarness();
    await h.coordinator.start();
    h.messages.length = 0;

    await h.coordinator.requestSnapshot();

    const snapshot = lastOf(h.messages, 'mockVivaSnapshot').payload;
    assert.equal(snapshot.current.id, 'c1.q1');
  });
});
