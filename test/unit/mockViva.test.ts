/**
 * Mock Viva domain tests (P5.1 Step 1).
 *
 * These tests exercise the pure host-side trust boundary:
 * - the model's evaluation output is parsed, clamped and bounded;
 * - questions are selected from the prepared viva without duplicates;
 * - difficulty adapts deterministically from measured scores;
 * - the session state machine, follow-up rules and summaries are pure and
 *   independently testable;
 * - persisted history is re-validated and its summary recomputed.
 *
 * No vscode import, no provider, no webview, no network.
 */
import * as assert from 'assert';
import {
  MOCK_VIVA_LIMITS,
  MOCK_VIVA_MAX_SCORE,
  advanceMockViva,
  applyMockVivaEvaluation,
  chooseNextMockVivaQuestion,
  collectMockVivaQuestions,
  createMockVivaSession,
  mockVivaCanContinue,
  mockVivaRemainingCount,
  nextDifficulty,
  parseMockVivaEvaluation,
  parseMockVivaHistory,
  summarizeMockViva,
  toMockVivaRecord,
  type MockVivaAnswerRecord,
  type MockVivaEvaluation,
  type MockVivaQuestion,
  type MockVivaRuntimeMeta,
  type MockVivaSessionState,
} from '../../src/ai/mockViva';
import {
  type VivaDifficulty,
  type VivaPreparation,
  type VivaQuestion,
} from '../../src/ai/vivaPreparation';

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

const START = '2026-01-01T00:00:00.000Z';
const ANSWERED_AT = '2026-01-01T00:05:00.000Z';
const FINISHED = '2026-01-01T00:10:00.000Z';

const RUNTIME: MockVivaRuntimeMeta = {
  provider: 'ollama',
  modelLabel: 'llama3:8b',
  sharing: 'structure-only',
  aiAllowRemote: true,
};

function makeQuestion(
  id: string,
  question: string,
  difficulty: VivaDifficulty,
  overrides: Partial<VivaQuestion> = {}
): VivaQuestion {
  return {
    id,
    question,
    difficulty,
    answer: { summary: `Reference answer for ${id}.` },
    needsVerification: false,
    ...overrides,
  };
}

function makePreparation(
  categories: Array<{ title: string; questions: VivaQuestion[] }>
): VivaPreparation {
  return {
    schemaVersion: 1,
    generatedAt: START,
    categories: categories.map((category, index) => ({
      id: `c${index + 1}`,
      title: category.title,
      questions: category.questions,
    })),
  };
}

const PREPARATION = makePreparation([
  {
    title: 'Architecture',
    questions: [
      makeQuestion('c1.q1', 'Explain the project architecture.', 'beginner', {
        answer: {
          summary: 'The UI talks to services, services talk to storage.',
          technical: 'A service layer isolates persistence.',
          projectConnection: 'src/ui and src/services.',
          example: 'A click triggers a service call.',
          followUp: 'Why not call storage directly?',
        },
      }),
      makeQuestion(
        'c1.q2',
        'How does dependency injection work here?',
        'intermediate'
      ),
    ],
  },
  {
    title: 'Testing',
    questions: [
      makeQuestion('c2.q1', 'How do you test the parser?', 'advanced'),
    ],
  },
]);

function makeEvaluation(
  overrides: Partial<MockVivaEvaluation> = {}
): MockVivaEvaluation {
  return {
    score: 6,
    maxScore: MOCK_VIVA_MAX_SCORE,
    feedback: 'Solid answer.',
    strengths: [],
    improvements: [],
    ...overrides,
  };
}

function startSession(
  preparation: VivaPreparation = PREPARATION,
  preparedIds: readonly string[] = []
): MockVivaSessionState {
  const result = createMockVivaSession({
    sessionId: 'session-1',
    startedAt: START,
    preparation,
    preparedIds,
    runtime: RUNTIME,
  });
  if (!result.ok) throw new Error(result.message);
  return result.state;
}

function evaluate(
  state: MockVivaSessionState,
  evaluation: MockVivaEvaluation = makeEvaluation(),
  answer = 'A reasonable answer.',
  answeredAt = ANSWERED_AT
): MockVivaSessionState {
  return applyMockVivaEvaluation({ state, answer, evaluation, answeredAt });
}

function makeMockQuestion(
  id: string,
  question: string,
  difficulty: VivaDifficulty
): MockVivaQuestion {
  return {
    id,
    categoryTitle: 'Architecture',
    question,
    difficulty,
    needsVerification: false,
    kind: 'preparation',
  };
}

function makeFollowUp(
  id: string,
  question: string,
  difficulty: VivaDifficulty
): MockVivaQuestion {
  return {
    id,
    sourceQuestionId: 'c1.q1',
    categoryTitle: 'Architecture',
    question,
    difficulty,
    needsVerification: false,
    kind: 'follow-up',
  };
}

function answerRecord(input: {
  questionId?: string;
  score?: number;
  difficulty?: VivaDifficulty;
  categoryTitle?: string;
  strengths?: string[];
  improvements?: string[];
} = {}): MockVivaAnswerRecord {
  return {
    questionId: input.questionId ?? 'q1',
    categoryTitle: input.categoryTitle ?? 'Architecture',
    question: 'Question text?',
    difficulty: input.difficulty ?? 'intermediate',
    answer: 'Answer text.',
    score: input.score ?? 6,
    maxScore: MOCK_VIVA_MAX_SCORE,
    feedback: 'Feedback.',
    strengths: input.strengths ?? [],
    improvements: input.improvements ?? [],
    answeredAt: ANSWERED_AT,
  };
}

function historyAnswer(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    questionId: 'c1.q1',
    categoryTitle: 'Architecture',
    question: 'Explain the architecture.',
    difficulty: 'intermediate',
    answer: 'Three layers: UI, services, storage.',
    score: 8,
    maxScore: MOCK_VIVA_MAX_SCORE,
    feedback: 'Clear answer.',
    strengths: ['Clear structure'],
    improvements: ['Add more detail'],
    answeredAt: ANSWERED_AT,
    ...overrides,
  };
}

function historySession(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    sessionId: 'session-1',
    startedAt: START,
    finishedAt: FINISHED,
    questionSource: 'all',
    provider: 'ollama',
    modelLabel: 'llama3:8b',
    sharing: 'structure-only',
    aiAllowRemote: true,
    answers: [historyAnswer()],
    // Deliberately bogus: persisted summaries must never be trusted.
    summary: {
      answered: 99,
      averageScore: 99,
      maxScore: 99,
      percent: 99,
      byDifficulty: [],
      byCategory: [],
      strengths: [],
      improvements: [],
    },
    ...overrides,
  };
}

function historyFile(sessions: unknown[]): Record<string, unknown> {
  return { schemaVersion: 1, sessions };
}

function parseSingleSession(raw: unknown) {
  const records = parseMockVivaHistory(raw);
  assert.strictEqual(records.length, 1);
  const record = records[0];
  assert.ok(record);
  if (record === undefined) throw new Error('expected one parsed session');
  return record;
}

// ---------------------------------------------------------------------------
// parseMockVivaEvaluation — strict model-output validation
// ---------------------------------------------------------------------------

describe('parseMockVivaEvaluation — happy path', () => {
  it('parses a bare JSON evaluation and fixes maxScore', () => {
    const result = parseMockVivaEvaluation(
      JSON.stringify({
        score: 7,
        feedback: 'Good answer.',
        strengths: ['Clear'],
        improvements: ['Add detail'],
      })
    );
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.deepStrictEqual(result.evaluation, {
      score: 7,
      maxScore: MOCK_VIVA_MAX_SCORE,
      feedback: 'Good answer.',
      strengths: ['Clear'],
      improvements: ['Add detail'],
    });
  });

  it('extracts JSON from fenced and prose-wrapped model output', () => {
    const fenced = parseMockVivaEvaluation(
      'Here is the evaluation:\n```json\n{"score": 8, "feedback": "Strong."}\n```\nThanks.'
    );
    assert.ok(fenced.ok);
    if (!fenced.ok) return;
    assert.strictEqual(fenced.evaluation.score, 8);
    assert.strictEqual(fenced.evaluation.feedback, 'Strong.');
  });

  it('keeps an optional follow-up when it is usable', () => {
    const result = parseMockVivaEvaluation(
      JSON.stringify({
        score: 9,
        feedback: 'Excellent.',
        followUp: '  Why that boundary?  ',
      })
    );
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.strictEqual(result.evaluation.followUp, 'Why that boundary?');
  });

  it('omits the follow-up when it is blank or the wrong type', () => {
    for (const followUp of ['   ', 42, null, []]) {
      const result = parseMockVivaEvaluation(
        JSON.stringify({ score: 5, feedback: 'Fine.', followUp })
      );
      assert.ok(result.ok);
      if (!result.ok) return;
      assert.ok(!('followUp' in result.evaluation));
    }
  });
});

describe('parseMockVivaEvaluation — scores', () => {
  it('clamps scores to 0..10', () => {
    assert.strictEqual(
      parseMockVivaEvaluation(
        JSON.stringify({ score: 14, feedback: 'ok' })
      ).ok,
      true
    );
    const high = parseMockVivaEvaluation(
      JSON.stringify({ score: 14, feedback: 'ok' })
    );
    assert.ok(high.ok);
    if (high.ok) assert.strictEqual(high.evaluation.score, 10);

    const low = parseMockVivaEvaluation(
      JSON.stringify({ score: -3, feedback: 'ok' })
    );
    assert.ok(low.ok);
    if (low.ok) assert.strictEqual(low.evaluation.score, 0);
  });

  it('rounds numeric and numeric-string scores before clamping', () => {
    const cases: Array<[unknown, number]> = [
      [7.4, 7],
      [7.6, 8],
      ['8', 8],
      [' 8.6 ', 9],
      [10.4, 10],
      [-0.4, 0],
    ];
    for (const [score, expected] of cases) {
      const result = parseMockVivaEvaluation(
        JSON.stringify({ score, feedback: 'ok' })
      );
      assert.ok(result.ok, `expected score ${String(score)} to parse`);
      if (!result.ok) continue;
      assert.strictEqual(result.evaluation.score, expected);
    }
  });

  it('rejects missing, non-numeric, null and boolean scores', () => {
    for (const payload of [
      { feedback: 'ok' },
      { score: 'abc', feedback: 'ok' },
      { score: null, feedback: 'ok' },
      { score: true, feedback: 'ok' },
      { score: {}, feedback: 'ok' },
      { score: '   ', feedback: 'ok' },
    ]) {
      const result = parseMockVivaEvaluation(JSON.stringify(payload));
      assert.strictEqual(result.ok, false);
    }
  });
});

describe('parseMockVivaEvaluation — feedback and lists', () => {
  it('rejects missing, blank or non-string feedback', () => {
    for (const payload of [
      { score: 5 },
      { score: 5, feedback: '   ' },
      { score: 5, feedback: 42 },
      { score: 5, feedback: null },
      { score: 5, feedback: [] },
    ]) {
      const result = parseMockVivaEvaluation(JSON.stringify(payload));
      assert.strictEqual(result.ok, false);
    }
  });

  it('truncates feedback to the limit', () => {
    const result = parseMockVivaEvaluation(
      JSON.stringify({ score: 5, feedback: 'f'.repeat(1200) })
    );
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.strictEqual(result.evaluation.feedback.length, 1000);
  });

  it('turns non-array strengths/improvements into empty lists', () => {
    const result = parseMockVivaEvaluation(
      JSON.stringify({
        score: 5,
        feedback: 'ok',
        strengths: 'not-an-array',
        improvements: { nope: true },
      })
    );
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.deepStrictEqual(result.evaluation.strengths, []);
    assert.deepStrictEqual(result.evaluation.improvements, []);
  });

  it('drops blank/non-string items and deduplicates case-insensitively', () => {
    const result = parseMockVivaEvaluation(
      JSON.stringify({
        score: 5,
        feedback: 'ok',
        strengths: ['First', 'first', '  ', 42, 'Second', 'FIRST', 'Third'],
        improvements: ['One', 'two', 'TWO'],
      })
    );
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.deepStrictEqual(result.evaluation.strengths, [
      'First',
      'Second',
      'Third',
    ]);
    assert.deepStrictEqual(result.evaluation.improvements, ['One', 'two']);
  });

  it('caps lists at five items and truncates each item', () => {
    const long = 's'.repeat(300);
    const items = Array.from({ length: 8 }, (_, index) =>
      index === 0 ? long : `item-${index}`
    );
    const result = parseMockVivaEvaluation(
      JSON.stringify({
        score: 5,
        feedback: 'ok',
        strengths: items,
        improvements: items,
      })
    );
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.strictEqual(result.evaluation.strengths.length, 5);
    assert.strictEqual(
      result.evaluation.strengths[0]?.length,
      MOCK_VIVA_LIMITS.listItemChars
    );
    assert.strictEqual(result.evaluation.improvements.length, 5);
  });

  it('truncates the follow-up to its limit', () => {
    const result = parseMockVivaEvaluation(
      JSON.stringify({
        score: 5,
        feedback: 'ok',
        followUp: 'q'.repeat(600),
      })
    );
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.strictEqual(
      result.evaluation.followUp?.length,
      MOCK_VIVA_LIMITS.followUpChars
    );
  });
});

describe('parseMockVivaEvaluation — malformed output', () => {
  it('rejects empty and whitespace-only replies', () => {
    for (const raw of ['', '   ', '\n\t']) {
      const result = parseMockVivaEvaluation(raw);
      assert.strictEqual(result.ok, false);
    }
  });

  it('rejects replies without a JSON object', () => {
    for (const raw of ['no json here', '42', '[]', '"score"', 'null']) {
      const result = parseMockVivaEvaluation(raw);
      assert.strictEqual(result.ok, false);
    }
  });

  it('rejects invalid JSON and non-object JSON', () => {
    for (const raw of ['{"score": 5,', '{"score": }', 'true', '{"a":1} }']) {
      const result = parseMockVivaEvaluation(raw);
      assert.strictEqual(result.ok, false);
    }
  });

  it('never throws on hostile strings', () => {
    const hostile = [
      '{'.repeat(1000),
      '}'.repeat(1000),
      '{"score":5,"feedback":"ok"',
      '\u0000{"score":5,"feedback":"ok"}',
    ];
    for (const raw of hostile) {
      assert.doesNotThrow(() => parseMockVivaEvaluation(raw));
    }
  });
});

// ---------------------------------------------------------------------------
// collectMockVivaQuestions — selection
// ---------------------------------------------------------------------------

describe('collectMockVivaQuestions — question source', () => {
  it('uses every question in preparation order when nothing is prepared', () => {
    const selection = collectMockVivaQuestions(PREPARATION);
    assert.strictEqual(selection.source, 'all');
    assert.deepStrictEqual(
      selection.questions.map((question) => question.id),
      ['c1.q1', 'c1.q2', 'c2.q1']
    );
    assert.deepStrictEqual(
      selection.questions.map((question) => question.categoryTitle),
      ['Architecture', 'Architecture', 'Testing']
    );
  });

  it('prefers valid prepared ids and preserves preparation order', () => {
    const selection = collectMockVivaQuestions(PREPARATION, [
      'c2.q1',
      'c1.q1',
    ]);
    assert.strictEqual(selection.source, 'prepared');
    assert.deepStrictEqual(
      selection.questions.map((question) => question.id),
      ['c1.q1', 'c2.q1']
    );
  });

  it('ignores unknown prepared ids and keeps the valid ones', () => {
    const selection = collectMockVivaQuestions(PREPARATION, [
      'missing',
      'c1.q2',
    ]);
    assert.strictEqual(selection.source, 'prepared');
    assert.deepStrictEqual(
      selection.questions.map((question) => question.id),
      ['c1.q2']
    );
  });

  it('falls back to all questions when every prepared id is unknown', () => {
    const selection = collectMockVivaQuestions(PREPARATION, [
      'missing',
      'also-missing',
    ]);
    assert.strictEqual(selection.source, 'all');
    assert.strictEqual(selection.questions.length, 3);
  });

  it('falls back to all questions when a prepared question is unusable', () => {
    const preparation = makePreparation([
      {
        title: 'Architecture',
        questions: [
          makeQuestion('empty', '   ', 'beginner'),
          makeQuestion('usable', 'Is this usable?', 'intermediate'),
        ],
      },
    ]);
    const selection = collectMockVivaQuestions(preparation, ['empty']);
    assert.strictEqual(selection.source, 'all');
    assert.deepStrictEqual(
      selection.questions.map((question) => question.id),
      ['usable']
    );
  });

  it('deduplicates prepared ids', () => {
    const selection = collectMockVivaQuestions(PREPARATION, [
      'c1.q1',
      'c1.q1',
    ]);
    assert.strictEqual(selection.questions.length, 1);
  });
});

describe('collectMockVivaQuestions — deduplication and caps', () => {
  it('drops duplicate ids, keeping the first occurrence', () => {
    const preparation = makePreparation([
      {
        title: 'Architecture',
        questions: [
          makeQuestion('dup', 'First wording?', 'beginner'),
          makeQuestion('dup', 'Second wording?', 'advanced'),
        ],
      },
    ]);
    const selection = collectMockVivaQuestions(preparation);
    assert.strictEqual(selection.questions.length, 1);
    assert.strictEqual(selection.questions[0]?.question, 'First wording?');
  });

  it('drops duplicate question text case-insensitively', () => {
    const preparation = makePreparation([
      {
        title: 'Architecture',
        questions: [
          makeQuestion('q1', 'Same question?', 'beginner'),
          makeQuestion('q2', '  same QUESTION?  ', 'intermediate'),
        ],
      },
    ]);
    const selection = collectMockVivaQuestions(preparation);
    assert.deepStrictEqual(
      selection.questions.map((question) => question.id),
      ['q1']
    );
  });

  it('skips blank question text', () => {
    const preparation = makePreparation([
      {
        title: 'Architecture',
        questions: [
          makeQuestion('blank', '   ', 'beginner'),
          makeQuestion('good', 'A real question?', 'beginner'),
        ],
      },
    ]);
    const selection = collectMockVivaQuestions(preparation);
    assert.deepStrictEqual(
      selection.questions.map((question) => question.id),
      ['good']
    );
  });

  it('caps the session at the preparation question limit', () => {
    const questions = Array.from({ length: 10 }, (_, index) =>
      makeQuestion(`q${index}`, `Question ${index}?`, 'beginner')
    );
    const preparation = makePreparation([
      { title: 'Architecture', questions },
    ]);
    const selection = collectMockVivaQuestions(preparation);
    assert.strictEqual(
      selection.questions.length,
      MOCK_VIVA_LIMITS.questions
    );
    assert.deepStrictEqual(
      selection.questions.map((question) => question.id),
      ['q0', 'q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7']
    );
  });

  it('truncates very long question text', () => {
    const preparation = makePreparation([
      {
        title: 'Architecture',
        questions: [
          makeQuestion('long', 'x'.repeat(1200), 'beginner'),
        ],
      },
    ]);
    const selection = collectMockVivaQuestions(preparation);
    assert.strictEqual(
      selection.questions[0]?.question.length,
      MOCK_VIVA_LIMITS.questionChars
    );
  });

  it('builds host-owned preparation questions with copied reference answers', () => {
    const selection = collectMockVivaQuestions(PREPARATION, ['c1.q1']);
    const selected = selection.questions[0];
    assert.ok(selected);
    if (!selected) return;
    assert.strictEqual(selected.kind, 'preparation');
    assert.strictEqual(selected.needsVerification, false);
    assert.strictEqual(selected.difficulty, 'beginner');
    assert.deepStrictEqual(selected.referenceAnswer, {
      summary: 'The UI talks to services, services talk to storage.',
      technical: 'A service layer isolates persistence.',
      projectConnection: 'src/ui and src/services.',
      example: 'A click triggers a service call.',
      followUp: 'Why not call storage directly?',
    });

    const source =
      PREPARATION.categories[0]?.questions[0];
    assert.ok(source);
    if (!source) return;
    source.answer.summary = 'Mutated after selection.';
    assert.strictEqual(
      selected.referenceAnswer?.summary,
      'The UI talks to services, services talk to storage.'
    );
  });

  it('preserves needsVerification on selected questions', () => {
    const preparation = makePreparation([
      {
        title: 'Architecture',
        questions: [
          makeQuestion('verify', 'Verify this?', 'beginner', {
            needsVerification: true,
          }),
        ],
      },
    ]);
    const selection = collectMockVivaQuestions(preparation);
    assert.strictEqual(selection.questions[0]?.needsVerification, true);
  });
});

// ---------------------------------------------------------------------------
// nextDifficulty — deterministic adaptation
// ---------------------------------------------------------------------------

describe('nextDifficulty — score boundaries', () => {
  it('steps up at 8 or above', () => {
    assert.strictEqual(nextDifficulty('beginner', 8), 'intermediate');
    assert.strictEqual(nextDifficulty('beginner', 10), 'intermediate');
    assert.strictEqual(nextDifficulty('intermediate', 8), 'advanced');
    assert.strictEqual(nextDifficulty('intermediate', 9.5), 'advanced');
  });

  it('steps down at 4 or below', () => {
    assert.strictEqual(nextDifficulty('advanced', 4), 'intermediate');
    assert.strictEqual(nextDifficulty('advanced', 0), 'intermediate');
    assert.strictEqual(nextDifficulty('intermediate', 4), 'beginner');
    assert.strictEqual(nextDifficulty('intermediate', -2), 'beginner');
  });

  it('maintains difficulty between 4 and 8', () => {
    for (const difficulty of [
      'beginner',
      'intermediate',
      'advanced',
    ] as const) {
      for (const score of [4.1, 5, 6, 7, 7.9]) {
        assert.strictEqual(nextDifficulty(difficulty, score), difficulty);
      }
    }
  });

  it('never steps outside beginner/advanced', () => {
    assert.strictEqual(nextDifficulty('advanced', 10), 'advanced');
    assert.strictEqual(nextDifficulty('beginner', 0), 'beginner');
  });
});

// ---------------------------------------------------------------------------
// chooseNextMockVivaQuestion — deterministic next question
// ---------------------------------------------------------------------------

describe('chooseNextMockVivaQuestion', () => {
  it('always asks a pending follow-up first', () => {
    const pool = [
      makeMockQuestion('q1', 'First?', 'beginner'),
      makeMockQuestion('q2', 'Second?', 'intermediate'),
    ];
    const pending = makeFollowUp('f1', 'Follow up?', 'advanced');
    const next = chooseNextMockVivaQuestion({
      pool,
      answeredIds: new Set(['q1']),
      target: 'beginner',
      pendingFollowUp: pending,
    });
    assert.strictEqual(next, pending);
  });

  it('ignores a pending follow-up that was already answered', () => {
    const pool = [
      makeMockQuestion('q1', 'First?', 'beginner'),
      makeMockQuestion('q2', 'Second?', 'intermediate'),
    ];
    const next = chooseNextMockVivaQuestion({
      pool,
      answeredIds: new Set(['f1']),
      target: 'beginner',
      pendingFollowUp: makeFollowUp('f1', 'Follow up?', 'advanced'),
    });
    assert.strictEqual(next?.id, 'q1');
  });

  it('picks the first unanswered question at the target difficulty', () => {
    const pool = [
      makeMockQuestion('q1', 'First?', 'beginner'),
      makeMockQuestion('q2', 'Second?', 'intermediate'),
      makeMockQuestion('q3', 'Third?', 'intermediate'),
    ];
    const next = chooseNextMockVivaQuestion({
      pool,
      answeredIds: new Set(),
      target: 'intermediate',
    });
    assert.strictEqual(next?.id, 'q2');
  });

  it('falls back to the nearest difficulty in pool order', () => {
    const pool = [
      makeMockQuestion('q1', 'First?', 'beginner'),
      makeMockQuestion('q2', 'Second?', 'intermediate'),
    ];
    const next = chooseNextMockVivaQuestion({
      pool,
      answeredIds: new Set(),
      target: 'advanced',
    });
    assert.strictEqual(next?.id, 'q2');
  });

  it('preserves pool order on distance ties', () => {
    const pool = [
      makeMockQuestion('q1', 'First?', 'beginner'),
      makeMockQuestion('q2', 'Second?', 'advanced'),
    ];
    const next = chooseNextMockVivaQuestion({
      pool,
      answeredIds: new Set(),
      target: 'intermediate',
    });
    assert.strictEqual(next?.id, 'q1');
  });

  it('skips answered questions', () => {
    const pool = [
      makeMockQuestion('q1', 'First?', 'beginner'),
      makeMockQuestion('q2', 'Second?', 'intermediate'),
      makeMockQuestion('q3', 'Third?', 'advanced'),
    ];
    const next = chooseNextMockVivaQuestion({
      pool,
      answeredIds: new Set(['q1']),
      target: 'beginner',
    });
    assert.strictEqual(next?.id, 'q2');
  });

  it('returns undefined when nothing is left', () => {
    const pool = [makeMockQuestion('q1', 'First?', 'beginner')];
    assert.strictEqual(
      chooseNextMockVivaQuestion({
        pool,
        answeredIds: new Set(['q1']),
        target: 'beginner',
      }),
      undefined
    );
    assert.strictEqual(
      chooseNextMockVivaQuestion({
        pool: [],
        answeredIds: new Set(),
        target: 'beginner',
      }),
      undefined
    );
  });
});

// ---------------------------------------------------------------------------
// createMockVivaSession
// ---------------------------------------------------------------------------

describe('createMockVivaSession', () => {
  it('refuses to start without a preparation', () => {
    const result = createMockVivaSession({
      sessionId: 'session-1',
      startedAt: START,
      preparation: undefined,
      runtime: RUNTIME,
    });
    assert.strictEqual(result.ok, false);
    if (result.ok) return;
    assert.strictEqual(result.code, 'noPreparation');
    assert.ok(result.message.length > 0);
  });

  it('refuses to start when the preparation has no usable questions', () => {
    const empty = makePreparation([]);
    const blank = makePreparation([
      {
        title: 'Empty',
        questions: [makeQuestion('blank', '   ', 'beginner')],
      },
    ]);
    for (const preparation of [empty, blank]) {
      const result = createMockVivaSession({
        sessionId: 'session-1',
        startedAt: START,
        preparation,
        runtime: RUNTIME,
      });
      assert.strictEqual(result.ok, false);
      if (result.ok) continue;
      assert.strictEqual(result.code, 'noQuestions');
    }
  });

  it('starts with the first selected question and captures runtime metadata', () => {
    const state = startSession();
    assert.strictEqual(state.sessionId, 'session-1');
    assert.strictEqual(state.startedAt, START);
    assert.strictEqual(state.preparationGeneratedAt, START);
    assert.strictEqual(state.questionSource, 'all');
    assert.strictEqual(state.pool.length, 3);
    assert.strictEqual(state.current.id, 'c1.q1');
    assert.strictEqual(state.targetDifficulty, 'beginner');
    assert.deepStrictEqual(state.answers, []);
    assert.strictEqual(state.followUpCount, 0);
    assert.strictEqual(state.pendingFollowUp, undefined);
    assert.strictEqual(state.lastEvaluation, undefined);
    assert.strictEqual(state.provider, 'ollama');
    assert.strictEqual(state.modelLabel, 'llama3:8b');
    assert.strictEqual(state.sharing, 'structure-only');
    assert.strictEqual(state.aiAllowRemote, true);
  });

  it('honours prepared ids for the opening question', () => {
    const state = startSession(PREPARATION, ['c2.q1', 'c1.q2']);
    assert.strictEqual(state.questionSource, 'prepared');
    assert.deepStrictEqual(
      state.pool.map((question) => question.id),
      ['c1.q2', 'c2.q1']
    );
    assert.strictEqual(state.current.id, 'c1.q2');
    assert.strictEqual(state.targetDifficulty, 'intermediate');
  });
});

// ---------------------------------------------------------------------------
// applyMockVivaEvaluation
// ---------------------------------------------------------------------------

describe('applyMockVivaEvaluation — recording an answer', () => {
  it('records a bounded answer and keeps the input state immutable', () => {
    const state = startSession();
    const next = evaluate(
      state,
      makeEvaluation({
        score: 9,
        feedback: 'Great answer.',
        strengths: ['Clear'],
        improvements: ['Add depth'],
      }),
      'My answer.',
      ANSWERED_AT
    );

    assert.strictEqual(next.answers.length, 1);
    const record = next.answers[0];
    assert.ok(record);
    if (!record) return;
    assert.strictEqual(record.questionId, 'c1.q1');
    assert.strictEqual(record.categoryTitle, 'Architecture');
    assert.strictEqual(record.question, 'Explain the project architecture.');
    assert.strictEqual(record.difficulty, 'beginner');
    assert.strictEqual(record.answer, 'My answer.');
    assert.strictEqual(record.score, 9);
    assert.strictEqual(record.maxScore, MOCK_VIVA_MAX_SCORE);
    assert.strictEqual(record.feedback, 'Great answer.');
    assert.deepStrictEqual(record.strengths, ['Clear']);
    assert.deepStrictEqual(record.improvements, ['Add depth']);
    assert.strictEqual(record.answeredAt, ANSWERED_AT);
    assert.ok(!('sourceQuestionId' in record));

    assert.strictEqual(state.answers.length, 0);
    assert.strictEqual(state.pendingFollowUp, undefined);
    assert.strictEqual(state.lastEvaluation, undefined);
  });

  it('truncates long answers and keeps blank answers empty', () => {
    const state = startSession();
    const long = evaluate(
      state,
      makeEvaluation(),
      'a'.repeat(MOCK_VIVA_LIMITS.answerChars + 250)
    );
    assert.strictEqual(
      long.answers[0]?.answer.length,
      MOCK_VIVA_LIMITS.answerChars
    );

    const blank = evaluate(state, makeEvaluation(), '   ');
    assert.strictEqual(blank.answers[0]?.answer, '');
  });

  it('clamps and rounds the recorded score', () => {
    const state = startSession();
    const high = evaluate(state, makeEvaluation({ score: 14 }));
    assert.strictEqual(high.answers[0]?.score, 10);
    assert.strictEqual(high.targetDifficulty, 'intermediate');

    const low = evaluate(state, makeEvaluation({ score: -3 }));
    assert.strictEqual(low.answers[0]?.score, 0);
    assert.strictEqual(low.targetDifficulty, 'beginner');

    const rounded = evaluate(state, makeEvaluation({ score: 7.6 }));
    assert.strictEqual(rounded.answers[0]?.score, 8);
    assert.strictEqual(rounded.targetDifficulty, 'intermediate');

    const notANumber = evaluate(state, makeEvaluation({ score: Number.NaN }));
    assert.strictEqual(notANumber.answers[0]?.score, 0);
  });

  it('bounds feedback and strengths/improvements from the host side too', () => {
    const state = startSession();
    const next = evaluate(
      state,
      makeEvaluation({
        feedback: 'f'.repeat(1200),
        strengths: Array.from({ length: 8 }, (_, index) => `S${index}`),
        improvements: ['i'.repeat(300)],
      })
    );
    const record = next.answers[0];
    assert.ok(record);
    if (!record) return;
    assert.strictEqual(record.feedback.length, 1000);
    assert.strictEqual(record.strengths.length, 5);
    assert.strictEqual(
      record.improvements[0]?.length,
      MOCK_VIVA_LIMITS.listItemChars
    );
  });

  it('falls back to honest feedback when the evaluation feedback is blank', () => {
    const state = startSession();
    const next = evaluate(state, makeEvaluation({ feedback: '   ' }));
    assert.strictEqual(next.answers[0]?.feedback, 'No feedback provided.');
  });

  it('applies a runtime override without losing the other metadata', () => {
    const state = startSession();
    const next = applyMockVivaEvaluation({
      state,
      answer: 'Answer.',
      evaluation: makeEvaluation({ score: 8 }),
      answeredAt: ANSWERED_AT,
      runtime: { provider: 'gemini', modelLabel: 'Gemini 2.5 Pro' },
    });
    assert.strictEqual(next.provider, 'gemini');
    assert.strictEqual(next.modelLabel, 'Gemini 2.5 Pro');
    assert.strictEqual(next.sharing, 'structure-only');
    assert.strictEqual(next.aiAllowRemote, true);
  });

  it('is a no-op when the current question was already answered', () => {
    const once = evaluate(startSession());
    const twice = evaluate(once, makeEvaluation({ score: 10 }));
    assert.strictEqual(twice, once);
    assert.strictEqual(twice.answers.length, 1);
  });
});

describe('applyMockVivaEvaluation — follow-ups', () => {
  it('queues one follow-up from a preparation question', () => {
    const state = startSession();
    const next = evaluate(
      state,
      makeEvaluation({ score: 9, followUp: '  Why that boundary?  ' }),
      'Answer.',
      ANSWERED_AT
    );

    const pending = next.pendingFollowUp;
    assert.ok(pending);
    if (!pending) return;
    assert.strictEqual(pending.id, 'c1.q1.f1');
    assert.strictEqual(pending.sourceQuestionId, 'c1.q1');
    assert.strictEqual(pending.categoryTitle, 'Architecture');
    assert.strictEqual(pending.question, 'Why that boundary?');
    assert.strictEqual(pending.difficulty, 'intermediate');
    assert.strictEqual(pending.kind, 'follow-up');
    assert.strictEqual(pending.needsVerification, false);
    assert.deepStrictEqual(
      pending.referenceAnswer,
      state.current.referenceAnswer
    );

    assert.strictEqual(next.followUpCount, 1);
    assert.strictEqual(next.lastEvaluation?.followUp, 'Why that boundary?');
    assert.strictEqual(next.lastEvaluation?.score, 9);
  });

  it('does not queue a follow-up when none was supplied', () => {
    const next = evaluate(startSession());
    assert.strictEqual(next.pendingFollowUp, undefined);
    assert.strictEqual(next.followUpCount, 0);
    assert.ok(next.lastEvaluation);
    if (!next.lastEvaluation) return;
    assert.ok(!('followUp' in next.lastEvaluation));
  });

  it('does not queue a blank follow-up', () => {
    const next = evaluate(startSession(), makeEvaluation({ followUp: '   ' }));
    assert.strictEqual(next.pendingFollowUp, undefined);
    assert.strictEqual(next.followUpCount, 0);
  });

  it('truncates an oversized follow-up', () => {
    const next = evaluate(
      startSession(),
      makeEvaluation({ followUp: 'q'.repeat(600) })
    );
    assert.strictEqual(
      next.pendingFollowUp?.question.length,
      MOCK_VIVA_LIMITS.followUpChars
    );
    assert.strictEqual(
      next.lastEvaluation?.followUp?.length,
      MOCK_VIVA_LIMITS.followUpChars
    );
  });

  it('never queues a follow-up from a follow-up question', () => {
    const afterPrep = evaluate(
      startSession(),
      makeEvaluation({ score: 9, followUp: 'Why?' })
    );
    const followState = advanceMockViva(afterPrep);
    assert.ok(followState);
    if (!followState) return;
    assert.strictEqual(followState.current.kind, 'follow-up');

    const afterFollowUp = evaluate(
      followState,
      makeEvaluation({ score: 9, followUp: 'Another follow-up?' })
    );
    assert.strictEqual(afterFollowUp.pendingFollowUp, undefined);
    assert.strictEqual(afterFollowUp.followUpCount, 1);
    assert.strictEqual(afterFollowUp.answers.length, 2);
    assert.strictEqual(afterFollowUp.answers[1]?.questionId, 'c1.q1.f1');
    assert.strictEqual(afterFollowUp.answers[1]?.sourceQuestionId, 'c1.q1');
    assert.ok(afterFollowUp.lastEvaluation);
    if (!afterFollowUp.lastEvaluation) return;
    assert.ok(!('followUp' in afterFollowUp.lastEvaluation));
  });

  it('respects the session follow-up cap', () => {
    const state: MockVivaSessionState = {
      ...startSession(),
      followUpCount: MOCK_VIVA_LIMITS.followUps,
    };
    const next = evaluate(
      state,
      makeEvaluation({ score: 9, followUp: 'One more?' })
    );
    assert.strictEqual(next.pendingFollowUp, undefined);
    assert.strictEqual(next.followUpCount, MOCK_VIVA_LIMITS.followUps);
    assert.ok(next.lastEvaluation);
    if (!next.lastEvaluation) return;
    assert.ok(!('followUp' in next.lastEvaluation));
  });

  it('does not replace an already pending follow-up', () => {
    const base = startSession();
    const secondQuestion = base.pool[1];
    assert.ok(secondQuestion);
    if (!secondQuestion) return;

    const existing = makeFollowUp(
      'c1.q1.f1',
      'Earlier follow-up?',
      'intermediate'
    );
    const state: MockVivaSessionState = {
      ...base,
      current: secondQuestion,
      pendingFollowUp: existing,
      followUpCount: 1,
    };

    const next = evaluate(
      state,
      makeEvaluation({ score: 9, followUp: 'Should not be queued?' })
    );
    assert.strictEqual(next.pendingFollowUp, existing);
    assert.strictEqual(next.followUpCount, 1);
    assert.ok(next.lastEvaluation);
    if (!next.lastEvaluation) return;
    assert.ok(!('followUp' in next.lastEvaluation));
  });
});

// ---------------------------------------------------------------------------
// Remaining count, continuation and advanceMockViva
// ---------------------------------------------------------------------------

describe('mockVivaRemainingCount and mockVivaCanContinue', () => {
  it('counts unanswered pool questions after the current one', () => {
    const state = startSession();
    assert.strictEqual(mockVivaRemainingCount(state), 2);
    assert.strictEqual(mockVivaCanContinue(state), true);
  });

  it('adds a pending follow-up to the remaining count', () => {
    const next = evaluate(
      startSession(),
      makeEvaluation({ score: 9, followUp: 'Why?' })
    );
    assert.strictEqual(mockVivaRemainingCount(next), 3);
    assert.strictEqual(mockVivaCanContinue(next), true);
  });

  it('stops after a single-question session', () => {
    const state = startSession(
      makePreparation([
        {
          title: 'Only',
          questions: [
            makeQuestion('only', 'Only question?', 'intermediate'),
          ],
        },
      ])
    );
    assert.strictEqual(mockVivaRemainingCount(state), 0);
    assert.strictEqual(mockVivaCanContinue(state), false);
    assert.strictEqual(advanceMockViva(state), undefined);

    const answered = evaluate(state);
    assert.strictEqual(mockVivaRemainingCount(answered), 0);
    assert.strictEqual(mockVivaCanContinue(answered), false);
    assert.strictEqual(advanceMockViva(answered), undefined);
  });
});

describe('advanceMockViva', () => {
  it('refuses to advance before the current question is answered', () => {
    assert.strictEqual(advanceMockViva(startSession()), undefined);
  });

  it('moves through the pool by adaptive difficulty', () => {
    const state = startSession();
    const afterFirst = evaluate(state, makeEvaluation({ score: 6 }));
    assert.strictEqual(afterFirst.targetDifficulty, 'beginner');
    assert.strictEqual(mockVivaRemainingCount(afterFirst), 2);

    const second = advanceMockViva(afterFirst);
    assert.ok(second);
    if (!second) return;
    assert.strictEqual(second.current.id, 'c1.q2');
    assert.strictEqual(second.lastEvaluation, undefined);
    assert.strictEqual(second.pendingFollowUp, undefined);
    assert.strictEqual(mockVivaRemainingCount(second), 1);
    assert.strictEqual(mockVivaCanContinue(second), true);

    const afterSecond = evaluate(second, makeEvaluation({ score: 6 }));
    const third = advanceMockViva(afterSecond);
    assert.ok(third);
    if (!third) return;
    assert.strictEqual(third.current.id, 'c2.q1');
    assert.strictEqual(mockVivaRemainingCount(third), 0);
    assert.strictEqual(mockVivaCanContinue(third), false);

    const afterThird = evaluate(third, makeEvaluation({ score: 6 }));
    assert.strictEqual(advanceMockViva(afterThird), undefined);
  });

  it('asks a pending follow-up before the next pool question', () => {
    const afterFirst = evaluate(
      startSession(),
      makeEvaluation({ score: 9, followUp: 'Why?' })
    );
    assert.strictEqual(mockVivaRemainingCount(afterFirst), 3);

    const followState = advanceMockViva(afterFirst);
    assert.ok(followState);
    if (!followState) return;
    assert.strictEqual(followState.current.id, 'c1.q1.f1');
    assert.strictEqual(followState.current.kind, 'follow-up');
    assert.strictEqual(followState.pendingFollowUp, undefined);
    assert.strictEqual(mockVivaRemainingCount(followState), 2);

    const afterFollowUp = evaluate(followState, makeEvaluation({ score: 6 }));
    const next = advanceMockViva(afterFollowUp);
    assert.ok(next);
    if (!next) return;
    assert.strictEqual(next.current.kind, 'preparation');
    assert.strictEqual(next.current.id, 'c1.q2');
  });

  it('runs a full session with three follow-ups and then stops', () => {
    let state = startSession();
    const followUpIds: string[] = [];

    for (let index = 0; index < 3; index += 1) {
      state = evaluate(
        state,
        makeEvaluation({ score: 9, followUp: `Follow-up ${index + 1}?` }),
        `Answer ${index + 1}`
      );
      const pending = state.pendingFollowUp;
      assert.ok(pending);
      if (!pending) return;
      followUpIds.push(pending.id);

      const followState = advanceMockViva(state);
      assert.ok(followState);
      if (!followState) return;
      assert.strictEqual(followState.current.id, pending.id);

      state = evaluate(
        followState,
        makeEvaluation({ score: 6 }),
        `Follow-up answer ${index + 1}`
      );

      const advanced = advanceMockViva(state);
      if (index < 2) {
        assert.ok(advanced);
        if (!advanced) return;
        state = advanced;
      } else {
        assert.strictEqual(advanced, undefined);
      }
    }

    assert.deepStrictEqual(followUpIds, [
      'c1.q1.f1',
      'c1.q2.f2',
      'c2.q1.f3',
    ]);
    assert.strictEqual(state.answers.length, 6);
    assert.strictEqual(mockVivaRemainingCount(state), 0);
    assert.strictEqual(mockVivaCanContinue(state), false);
    assert.strictEqual(advanceMockViva(state), undefined);
  });
});

// ---------------------------------------------------------------------------
// summarizeMockViva
// ---------------------------------------------------------------------------

describe('summarizeMockViva', () => {
  it('returns an honest zero summary for no answers', () => {
    assert.deepStrictEqual(summarizeMockViva([]), {
      answered: 0,
      averageScore: 0,
      maxScore: MOCK_VIVA_MAX_SCORE,
      percent: 0,
      byDifficulty: [
        { difficulty: 'beginner', answered: 0, averageScore: 0 },
        { difficulty: 'intermediate', answered: 0, averageScore: 0 },
        { difficulty: 'advanced', answered: 0, averageScore: 0 },
      ],
      byCategory: [],
      strengths: [],
      improvements: [],
    });
  });

  it('computes average, percent, difficulty and category rows', () => {
    const summary = summarizeMockViva([
      answerRecord({
        questionId: 'q1',
        score: 8,
        difficulty: 'beginner',
        categoryTitle: 'Architecture',
      }),
      answerRecord({
        questionId: 'q2',
        score: 7,
        difficulty: 'intermediate',
        categoryTitle: 'Testing',
      }),
      answerRecord({
        questionId: 'q3',
        score: 5,
        difficulty: 'beginner',
        categoryTitle: 'Architecture',
      }),
    ]);

    assert.strictEqual(summary.answered, 3);
    assert.strictEqual(summary.averageScore, 6.7);
    assert.strictEqual(summary.maxScore, MOCK_VIVA_MAX_SCORE);
    assert.strictEqual(summary.percent, 67);
    assert.deepStrictEqual(summary.byDifficulty, [
      { difficulty: 'beginner', answered: 2, averageScore: 6.5 },
      { difficulty: 'intermediate', answered: 1, averageScore: 7 },
      { difficulty: 'advanced', answered: 0, averageScore: 0 },
    ]);
    assert.deepStrictEqual(summary.byCategory, [
      { categoryTitle: 'Architecture', answered: 2, averageScore: 6.5 },
      { categoryTitle: 'Testing', answered: 1, averageScore: 7 },
    ]);
  });

  it('rounds the average to one decimal and percent from the raw average', () => {
    const summary = summarizeMockViva([
      answerRecord({ questionId: 'q1', score: 8 }),
      answerRecord({ questionId: 'q2', score: 7 }),
      answerRecord({ questionId: 'q3', score: 7 }),
    ]);
    assert.strictEqual(summary.averageScore, 7.3);
    assert.strictEqual(summary.percent, 73);
  });

  it('aggregates strengths and improvements without duplicates', () => {
    const summary = summarizeMockViva([
      answerRecord({
        questionId: 'q1',
        score: 8,
        strengths: ['Clear', 'clear', '  ', 'Good'],
        improvements: ['Add tests'],
      }),
      answerRecord({
        questionId: 'q2',
        score: 7,
        categoryTitle: 'Testing',
        strengths: ['Good', 'Detailed'],
        improvements: ['Add tests', 'Depth'],
      }),
    ]);
    assert.deepStrictEqual(summary.strengths, ['Clear', 'Good', 'Detailed']);
    assert.deepStrictEqual(summary.improvements, ['Add tests', 'Depth']);
  });

  it('caps aggregated lists and truncates each item', () => {
    const summary = summarizeMockViva([
      answerRecord({
        questionId: 'q1',
        score: 8,
        strengths: [
          'a'.repeat(300),
          'S2',
          'S3',
          'S4',
          'S5',
          'S6',
          'S7',
        ],
        improvements: ['I1'],
      }),
    ]);
    assert.strictEqual(summary.strengths.length, MOCK_VIVA_LIMITS.listItems);
    assert.strictEqual(
      summary.strengths[0]?.length,
      MOCK_VIVA_LIMITS.listItemChars
    );
  });

  it('does not mutate the answer records', () => {
    const answers = [
      answerRecord({
        questionId: 'q1',
        score: 8,
        strengths: ['Clear'],
        improvements: ['Depth'],
      }),
    ];
    const snapshot = JSON.parse(JSON.stringify(answers));
    summarizeMockViva(answers);
    assert.deepStrictEqual(answers, snapshot);
  });
});

// ---------------------------------------------------------------------------
// toMockVivaRecord
// ---------------------------------------------------------------------------

describe('toMockVivaRecord', () => {
  it('builds a schema-versioned record with a freshly computed summary', () => {
    const state = evaluate(
      startSession(),
      makeEvaluation({
        score: 8,
        strengths: ['Clear'],
        improvements: ['Depth'],
      })
    );
    const record = toMockVivaRecord(state, FINISHED);

    assert.strictEqual(record.schemaVersion, 1);
    assert.strictEqual(record.sessionId, 'session-1');
    assert.strictEqual(record.startedAt, START);
    assert.strictEqual(record.finishedAt, FINISHED);
    assert.strictEqual(record.questionSource, 'all');
    assert.strictEqual(record.provider, 'ollama');
    assert.strictEqual(record.modelLabel, 'llama3:8b');
    assert.strictEqual(record.sharing, 'structure-only');
    assert.strictEqual(record.aiAllowRemote, true);
    assert.strictEqual(record.answers.length, 1);
    assert.deepStrictEqual(record.summary, summarizeMockViva(state.answers));
    assert.strictEqual(record.summary.answered, 1);
    assert.strictEqual(record.summary.averageScore, 8);
    assert.strictEqual(record.summary.percent, 80);
  });

  it('copies answer arrays so later state changes cannot alter the record', () => {
    const state = evaluate(
      startSession(),
      makeEvaluation({ score: 8, strengths: ['Clear'], improvements: ['Depth'] })
    );
    const record = toMockVivaRecord(state, FINISHED);

    assert.notStrictEqual(record.answers, state.answers);
    const recordAnswer = record.answers[0];
    const stateAnswer = state.answers[0];
    assert.ok(recordAnswer);
    assert.ok(stateAnswer);
    if (!recordAnswer || !stateAnswer) return;
    assert.notStrictEqual(recordAnswer, stateAnswer);
    assert.notStrictEqual(recordAnswer.strengths, stateAnswer.strengths);
    assert.notStrictEqual(
      recordAnswer.improvements,
      stateAnswer.improvements
    );
    assert.deepStrictEqual(recordAnswer, stateAnswer);
  });
});

// ---------------------------------------------------------------------------
// parseMockVivaHistory — schema-versioned history validation
// ---------------------------------------------------------------------------

describe('parseMockVivaHistory — wrapper validation', () => {
  it('rejects missing, wrong-version or malformed wrappers', () => {
    const invalid: unknown[] = [
      null,
      undefined,
      'x',
      42,
      [],
      {},
      { schemaVersion: 2, sessions: [] },
      { schemaVersion: 1 },
      { schemaVersion: 1, sessions: 'nope' },
      { schemaVersion: 1, sessions: {} },
      { sessions: [] },
    ];
    for (const raw of invalid) {
      assert.deepStrictEqual(parseMockVivaHistory(raw), []);
    }
  });

  it('rejects a JSON string instead of a parsed object', () => {
    assert.deepStrictEqual(
      parseMockVivaHistory(
        JSON.stringify({ schemaVersion: 1, sessions: [] })
      ),
      []
    );
  });
});

describe('parseMockVivaHistory — valid sessions', () => {
  it('keeps a valid session and recomputes its summary', () => {
    const record = parseSingleSession(historyFile([historySession()]));

    assert.strictEqual(record.schemaVersion, 1);
    assert.strictEqual(record.sessionId, 'session-1');
    assert.strictEqual(record.startedAt, START);
    assert.strictEqual(record.finishedAt, FINISHED);
    assert.strictEqual(record.questionSource, 'all');
    assert.strictEqual(record.provider, 'ollama');
    assert.strictEqual(record.modelLabel, 'llama3:8b');
    assert.strictEqual(record.sharing, 'structure-only');
    assert.strictEqual(record.aiAllowRemote, true);
    assert.strictEqual(record.answers.length, 1);
    assert.deepStrictEqual(record.summary, summarizeMockViva(record.answers));
    assert.strictEqual(record.summary.answered, 1);
    assert.strictEqual(record.summary.averageScore, 8);
    assert.strictEqual(record.summary.percent, 80);
    assert.deepStrictEqual(record.summary.byDifficulty, [
      { difficulty: 'beginner', answered: 0, averageScore: 0 },
      { difficulty: 'intermediate', answered: 1, averageScore: 8 },
      { difficulty: 'advanced', answered: 0, averageScore: 0 },
    ]);
  });

  it('never trusts the stored summary', () => {
    const record = parseSingleSession(historyFile([historySession()]));
    assert.notStrictEqual(record.summary.answered, 99);
    assert.notStrictEqual(record.summary.percent, 99);
    assert.strictEqual(record.summary.percent, 80);
  });

  it('forces maxScore to the domain maximum', () => {
    const record = parseSingleSession(
      historyFile([
        historySession({
          answers: [historyAnswer({ maxScore: 99 })],
        }),
      ])
    );
    assert.strictEqual(record.answers[0]?.maxScore, MOCK_VIVA_MAX_SCORE);
  });

  it('accepts every implemented provider and sharing mode', () => {
    const records = parseMockVivaHistory(
      historyFile([
        historySession({
          sessionId: 'gemini',
          provider: 'gemini',
          sharing: 'none',
          aiAllowRemote: false,
        }),
        historySession({
          sessionId: 'vscode',
          provider: 'vscode-lm',
          sharing: 'relevant-files',
          aiAllowRemote: true,
        }),
      ])
    );
    assert.deepStrictEqual(
      records.map((record) => record.sessionId),
      ['gemini', 'vscode']
    );
  });

  it('preserves an optional sourceQuestionId', () => {
    const record = parseSingleSession(
      historyFile([
        historySession({
          answers: [
            historyAnswer({
              questionId: 'c1.q1.f1',
              sourceQuestionId: 'c1.q1',
            }),
          ],
        }),
      ])
    );
    assert.strictEqual(record.answers[0]?.sourceQuestionId, 'c1.q1');
  });

  it('does not invent a sourceQuestionId when absent', () => {
    const record = parseSingleSession(historyFile([historySession()]));
    const answer = record.answers[0];
    assert.ok(answer);
    if (!answer) return;
    assert.ok(!('sourceQuestionId' in answer));
  });

  it('drops invalid answers but keeps the valid ones', () => {
    const record = parseSingleSession(
      historyFile([
        historySession({
          answers: [
            historyAnswer({ score: 'not-a-number' }),
            historyAnswer({
              questionId: 'c1.q2',
              categoryTitle: 'Testing',
              difficulty: 'advanced',
              score: 6,
            }),
          ],
        }),
      ])
    );
    assert.strictEqual(record.answers.length, 1);
    assert.strictEqual(record.answers[0]?.questionId, 'c1.q2');
    assert.strictEqual(record.summary.answered, 1);
    assert.strictEqual(record.summary.averageScore, 6);
  });

  it('clamps stored scores to 0..10', () => {
    const record = parseSingleSession(
      historyFile([
        historySession({
          answers: [
            historyAnswer({ questionId: 'high', score: 15 }),
            historyAnswer({ questionId: 'low', score: '-3' }),
          ],
        }),
      ])
    );
    assert.deepStrictEqual(
      record.answers.map((answer) => answer.score),
      [10, 0]
    );
  });

  it('trims and truncates stored text to the same limits', () => {
    const record = parseSingleSession(
      historyFile([
        historySession({
          answers: [
            historyAnswer({
              answer: 'a'.repeat(5000),
              feedback: 'f'.repeat(2000),
              question: 'q'.repeat(1200),
              strengths: Array.from(
                { length: 8 },
                (_, index) => `S${index}`
              ),
              improvements: ['i'.repeat(300)],
            }),
          ],
        }),
      ])
    );
    const answer = record.answers[0];
    assert.ok(answer);
    if (!answer) return;
    assert.strictEqual(answer.answer.length, MOCK_VIVA_LIMITS.answerChars);
    assert.strictEqual(
      answer.feedback.length,
      MOCK_VIVA_LIMITS.feedbackChars
    );
    assert.strictEqual(
      answer.question.length,
      MOCK_VIVA_LIMITS.questionChars
    );
    assert.strictEqual(answer.strengths.length, MOCK_VIVA_LIMITS.listItems);
    assert.strictEqual(
      answer.improvements[0]?.length,
      MOCK_VIVA_LIMITS.listItemChars
    );
  });

  it('trims surrounding whitespace in stored fields', () => {
    const record = parseSingleSession(
      historyFile([
        historySession({
          sessionId: '  session-1  ',
          answers: [
            historyAnswer({
              questionId: '  c1.q1  ',
              answer: '  Three layers.  ',
            }),
          ],
        }),
      ])
    );
    assert.strictEqual(record.sessionId, 'session-1');
    assert.strictEqual(record.answers[0]?.questionId, 'c1.q1');
    assert.strictEqual(record.answers[0]?.answer, 'Three layers.');
  });

  it('round-trips a deliberately blank submitted answer', () => {
    const record = parseSingleSession(
      historyFile([
        historySession({
          answers: [historyAnswer({ answer: '   ', score: 0 })],
        }),
      ])
    );
    assert.strictEqual(record.answers.length, 1);
    assert.strictEqual(record.answers[0]?.answer, '');
    assert.strictEqual(record.summary.answered, 1);
  });
});

describe('parseMockVivaHistory — corrupt records', () => {
  it('drops each corrupt record without failing the whole file', () => {
    const corrupt: unknown[] = [
      null,
      7,
      'session',
      [],
      {},
      historySession({ schemaVersion: 2 }),
      historySession({ sessionId: '   ' }),
      historySession({ startedAt: 42 }),
      historySession({ finishedAt: undefined }),
      historySession({ questionSource: 'some' }),
      historySession({ provider: 'openai-compatible' }),
      historySession({ modelLabel: '   ' }),
      historySession({ sharing: 'everything' }),
      historySession({ aiAllowRemote: 'yes' }),
      historySession({ answers: 'nope' }),
      historySession({ answers: [] }),
      historySession({ answers: [null, 7, 'x', {}, []] }),
      historySession({ answers: [historyAnswer({ difficulty: 'expert' })] }),
      historySession({ answers: [historyAnswer({ answeredAt: '   ' })] }),
      historySession({ answers: [historyAnswer({ feedback: '' })] }),
      historySession({ answers: [historyAnswer({ answer: 42 })] }),
      historySession({ answers: [historyAnswer({ categoryTitle: '' })] }),
      historySession({ answers: [historyAnswer({ question: '' })] }),
    ];
    for (const session of corrupt) {
      assert.deepStrictEqual(parseMockVivaHistory(historyFile([session])), []);
    }
  });

  it('keeps valid records in a file that also contains corrupt ones', () => {
    const records = parseMockVivaHistory(
      historyFile([
        null,
        historySession({ sessionId: 'bad', provider: 'nope' }),
        historySession({ sessionId: 'good' }),
        7,
      ])
    );
    assert.deepStrictEqual(
      records.map((record) => record.sessionId),
      ['good']
    );
  });

  it('removes duplicate session ids, keeping the first record', () => {
    const records = parseMockVivaHistory(
      historyFile([
        historySession({
          sessionId: 'duplicate',
          answers: [historyAnswer({ score: 8 })],
        }),
        historySession({
          sessionId: 'duplicate',
          answers: [historyAnswer({ score: 10 })],
        }),
      ])
    );
    assert.strictEqual(records.length, 1);
    assert.strictEqual(records[0]?.summary.averageScore, 8);
  });

  it('caps the history at the retained-session limit', () => {
    const sessions = Array.from({ length: 25 }, (_, index) =>
      historySession({ sessionId: `session-${index}` })
    );
    const records = parseMockVivaHistory(historyFile(sessions));
    assert.strictEqual(records.length, MOCK_VIVA_LIMITS.historySessions);
    assert.deepStrictEqual(
      records.map((record) => record.sessionId),
      Array.from(
        { length: MOCK_VIVA_LIMITS.historySessions },
        (_, index) => `session-${index}`
      )
    );
  });
});
