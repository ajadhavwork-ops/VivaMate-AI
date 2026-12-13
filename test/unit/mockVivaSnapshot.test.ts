/**
 * Mock Viva snapshot projection tests (P5.1 Step 3).
 *
 * The snapshot is the ONLY state the webview sees, so these tests are the
 * anti-leak guarantee: an unanswered question must not carry a reference
 * answer, an answered one may, and `needsVerification` must survive as
 * `referenceVerified: false`.
 */
import * as assert from 'assert';
import {
  advanceMockViva,
  applyMockVivaEvaluation,
  createMockVivaSession,
  mockVivaCanContinue,
  mockVivaRemainingCount,
  toMockVivaRecord,
  type MockVivaEvaluation,
  type MockVivaRuntimeMeta,
  type MockVivaSessionState,
} from '../../src/ai/mockViva';
import {
  toMockVivaHistorySummaries,
  toMockVivaSnapshot,
} from '../../src/ai/mockVivaSnapshot';
import type { VivaPreparation } from '../../src/ai/vivaPreparation';

const RUNTIME: MockVivaRuntimeMeta = {
  provider: 'ollama',
  modelLabel: 'Llama 3 (8B)',
  sharing: 'relevant-files',
  aiAllowRemote: false,
};

const EVALUATION: MockVivaEvaluation = {
  score: 8,
  maxScore: 10,
  feedback: 'Solid answer.',
  strengths: ['Clear'],
  improvements: ['Mention the tests'],
};

function preparation(): VivaPreparation {
  return {
    schemaVersion: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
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
  };
}

function start(preparedIds: string[] = []): MockVivaSessionState {
  const created = createMockVivaSession({
    sessionId: 'session-1',
    startedAt: '2026-01-01T00:00:00.000Z',
    preparation: preparation(),
    preparedIds,
    runtime: RUNTIME,
  });
  assert.ok(created.ok);
  return created.state;
}

function must<T>(value: T | undefined): T {
  assert.ok(value !== undefined, 'expected a defined value');
  return value as T;
}

function answer(state: MockVivaSessionState, text = 'An answer'): MockVivaSessionState {
  return applyMockVivaEvaluation({
    state,
    answer: text,
    evaluation: EVALUATION,
    answeredAt: '2026-01-01T00:01:00.000Z',
  });
}

describe('mock viva snapshot — reference-answer protection', () => {
  it('never exposes a reference answer on the CURRENT question', () => {
    const snapshot = toMockVivaSnapshot(start(), { evaluating: false });
    assert.equal(Object.prototype.hasOwnProperty.call(snapshot.current, 'referenceAnswer'), false);
    assert.ok(!JSON.stringify(snapshot.current).includes('REF_Q1_TOKEN'));
    assert.deepEqual(snapshot.answered, []);
  });

  it('keeps every unanswered question free of reference answers in the whole payload', () => {
    const state = answer(start());
    // Adaptive difficulty: score 8 from "beginner" targets "intermediate",
    // so the next question is c2.q1 (intermediate), not the adjacent c1.q2.
    const advanced = must(advanceMockViva(state));
    const snapshot = toMockVivaSnapshot(advanced, { evaluating: false });
    assert.equal(snapshot.current.id, 'c2.q1');
    assert.ok(!JSON.stringify(snapshot.current).includes('REF_Q3_TOKEN'));
    assert.ok(!JSON.stringify(snapshot.answered).includes('REF_Q3_TOKEN'));
  });

  it('reveals the reference answer ONLY for answered questions', () => {
    const snapshot = toMockVivaSnapshot(answer(start()), { evaluating: false });
    assert.equal(snapshot.answered.length, 1);
    const answered = must(snapshot.answered[0]);
    assert.equal(answered.record.questionId, 'c1.q1');
    assert.ok(answered.referenceAnswer?.summary.includes('REF_Q1_TOKEN'));
    assert.equal(answered.referenceVerified, true);
  });

  it('marks a needsVerification reference as UNVERIFIED', () => {
    const state = answer(start(['c1.q2']));
    const snapshot = toMockVivaSnapshot(state, { evaluating: false });
    assert.equal(snapshot.current.id, 'c1.q2');
    assert.equal(snapshot.answered[0]?.referenceVerified, false);
  });

  it('gives a follow-up its source question reference answer', () => {
    const withFollowUp = applyMockVivaEvaluation({
      state: start(),
      answer: 'first',
      evaluation: { ...EVALUATION, followUp: 'What about the tests?' },
      answeredAt: '2026-01-01T00:01:00.000Z',
    });
    const onFollowUp = must(advanceMockViva(withFollowUp));
    assert.equal(onFollowUp.current.kind, 'follow-up');
    assert.equal(onFollowUp.current.id, 'c1.q1.f1');

    const afterFollowUp = answer(onFollowUp, 'the follow-up answer');
    const advanced = must(advanceMockViva(afterFollowUp));
    const snapshot = toMockVivaSnapshot(advanced, { evaluating: false });

    assert.equal(snapshot.answered.length, 2);
    const followUpView = must(snapshot.answered[1]);
    assert.equal(followUpView.record.questionId, 'c1.q1.f1');
    assert.ok(followUpView.referenceAnswer?.summary.includes('REF_Q1_TOKEN'));
    assert.equal(followUpView.referenceVerified, true);
  });
});

describe('mock viva snapshot — structure and numbers', () => {
  it('copies the session posture and counts from the domain helpers', () => {
    const state = start();
    const snapshot = toMockVivaSnapshot(state, { evaluating: true, attemptId: 'a1' });
    assert.equal(snapshot.schemaVersion, 1);
    assert.equal(snapshot.sessionId, 'session-1');
    assert.equal(snapshot.provider, 'ollama');
    assert.equal(snapshot.modelLabel, 'Llama 3 (8B)');
    assert.equal(snapshot.sharing, 'relevant-files');
    assert.equal(snapshot.aiAllowRemote, false);
    assert.equal(snapshot.evaluating, true);
    assert.equal(snapshot.attemptId, 'a1');
    assert.equal(snapshot.remaining, mockVivaRemainingCount(state));
    assert.equal(snapshot.canContinue, mockVivaCanContinue(state));
  });

  it('is JSON-safe (round-trips without loss)', () => {
    const snapshot = toMockVivaSnapshot(answer(start()), { evaluating: false });
    assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
  });

  it('carries per-answer evaluation context when provided', () => {
    const contexts = new Map([
      [
        'c1.q1',
        { mode: 'none' as const, filesIncluded: 0, charsIncluded: 0, ungrounded: true },
      ],
    ]);
    const snapshot = toMockVivaSnapshot(answer(start()), {
      evaluating: false,
      contexts,
    });
    assert.equal(snapshot.answered[0]?.evaluationContext?.ungrounded, true);
    assert.equal(snapshot.answered[0]?.evaluationContext?.mode, 'none');
  });
});

describe('mock viva history summaries', () => {
  it('maps records to summary-only rows, preserving order', () => {
    const first = toMockVivaRecord(answer(start()), '2026-01-01T00:05:00.000Z');
    const second = toMockVivaRecord(
      answer(start(['c2.q1'])),
      '2026-01-02T00:05:00.000Z'
    );

    const rows = toMockVivaHistorySummaries([second, first]);

    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.sessionId, second.sessionId);
    assert.equal(rows[0]?.answered, second.summary.answered);
    assert.equal(rows[0]?.averageScore, second.summary.averageScore);
    assert.equal(rows[0]?.percent, second.summary.percent);
    assert.equal(rows[0]?.provider, second.provider);
    assert.equal(rows[0]?.questionSource, second.questionSource);
    // No answer text, feedback or reference answers in history.
    assert.ok(!Object.prototype.hasOwnProperty.call(rows[0], 'answers'));
    assert.ok(!JSON.stringify(rows).includes('REF_Q1_TOKEN'));
    assert.ok(!JSON.stringify(rows).includes('Solid answer.'));
  });
});
