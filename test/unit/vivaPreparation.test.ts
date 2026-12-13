/**
 * Viva Preparation tests (P4.3) — the host-side TRUST BOUNDARY between the
 * model and the UI, plus prompt composition and progress math.
 *
 * The parser tests deliberately include hostile inputs (fences, prose
 * wrappers, wrong types, oversized lists): the model's raw output must
 * NEVER be trusted, and every sanitized result must be built fresh by the
 * host (positional ids, clamped difficulty, dropped junk, honest "verify
 * this" marking instead of fabricated answers).
 *
 * Pure module — no vscode import, no provider, no network.
 */
import * as assert from 'assert';
import {
  computeProgress,
  parseVivaPreparation,
  VIVA_CAPS,
  type VivaCategory,
  type VivaQuestion,
} from '../../src/ai/vivaPreparation';
import {
  VIVA_CONTEXT_QUESTION,
  VIVA_USER_TURN,
  buildVivaTaskInstructions,
} from '../../src/ai/vivaPreparationPrompt';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const GOOD_JUST_ONE = JSON.stringify({
  categories: [
    {
      title: 'Architecture and Design',
      questions: [
        {
          question: 'Explain your project architecture.',
          difficulty: 'beginner',
          answer: {
            summary: 'Three layers: UI, service, storage.',
            technical: 'The service layer mediates all storage access.',
            projectConnection: 'src/ contains the services.',
            example: 'A click goes UI → service → storage.',
            followUp: 'Why not direct storage access from the UI?',
          },
          needsVerification: false,
        },
      ],
    },
  ],
});

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

describe('parseVivaPreparation — valid output', () => {
  it('builds a fresh host-owned structure with positional host ids', () => {
    const result = parseVivaPreparation(GOOD_JUST_ONE);
    assert.ok(result.ok);
    if (!result.ok) return;
    const preparation = result.preparation;
    assert.strictEqual(preparation.schemaVersion, 1);
    assert.ok(/^\d{4}-/.test(preparation.generatedAt)); // ISO date
    const category = preparation.categories[0] as VivaCategory;
    assert.deepStrictEqual(category, {
      id: 'c1',
      title: 'Architecture and Design',
      questions: [
        {
          id: 'c1.q1',
          question: 'Explain your project architecture.',
          difficulty: 'beginner',
          answer: {
            summary: 'Three layers: UI, service, storage.',
            technical: 'The service layer mediates all storage access.',
            projectConnection: 'src/ contains the services.',
            example: 'A click goes UI → service → storage.',
            followUp: 'Why not direct storage access from the UI?',
          },
          needsVerification: false,
        },
      ],
    } satisfies VivaCategory);
  });

  it('assigns UNIQUE ids across categories and questions', () => {
    const raw = JSON.stringify({
      categories: [
        { title: 'A', questions: [{ question: 'q1', difficulty: 'beginner', answer: { summary: 'a' } }, { question: 'q2', answer: { summary: 'b' } }] },
        { title: 'B', questions: [{ question: 'q3', difficulty: 'advanced', answer: { summary: 'c' } }] },
      ],
    });
    const result = parseVivaPreparation(raw);
    assert.ok(result.ok);
    if (!result.ok) return;
    const ids = result.preparation.categories.flatMap((c) => c.questions.map((q) => q.id));
    assert.deepStrictEqual(ids, ['c1.q1', 'c1.q2', 'c2.q1']);
    assert.strictEqual(new Set(ids).size, ids.length);
  });

  it('recovers from markdown fences and surrounding prose (start { … last })', () => {
    const fenced = 'Here you go!\n```json\n' + GOOD_JUST_ONE + '\n```\nGood luck.';
    const result = parseVivaPreparation(fenced);
    assert.ok(result.ok);
    assert.strictEqual(result.ok && result.preparation.categories.length, 1);
  });

  it('unknown difficulty is clamped beginner-friendly; empty optionals are dropped', () => {
    const raw = JSON.stringify({
      categories: [
        {
          title: 'Project Overview',
          questions: [
            { question: 'What does the app do?', difficulty: 'EXPERT', answer: { summary: 'Manages tasks.', technical: '', followUp: '   ' } },
          ],
        },
      ],
    });
    const result = parseVivaPreparation(raw);
    assert.ok(result.ok);
    if (!result.ok) return;
    const question = result.preparation.categories[0]?.questions[0] as VivaQuestion;
    assert.strictEqual(question.difficulty, 'beginner');
    assert.strictEqual(question.answer.technical, undefined);
    assert.strictEqual(question.answer.followUp, undefined);
    assert.strictEqual(question.answer.summary, 'Manages tasks.');
  });

  it('an explicitly unverified model answer is kept with its own note', () => {
    const raw = JSON.stringify({
      categories: [
        {
          title: 'Security',
          questions: [
            {
              question: 'How are passwords stored?',
              difficulty: 'advanced',
              answer: { summary: 'Probably hashed somewhere in the backend.' },
              needsVerification: true,
              verificationNote: 'No auth code was visible in the shared context — check your hashing method.',
            },
          ],
        },
      ],
    });
    const result = parseVivaPreparation(raw);
    assert.ok(result.ok);
    if (!result.ok) return;
    const question = result.preparation.categories[0]?.questions[0] as VivaQuestion;
    assert.strictEqual(question.needsVerification, true);
    assert.match((question.verificationNote ?? ''), /check your hashing method/);
  });
});

// ---------------------------------------------------------------------------
// Missing evidence → verification marking
// ---------------------------------------------------------------------------

describe('parseVivaPreparation — missing answers become verify questions', () => {
  it('a question without an answer is KEPT but marked "must verify" — never trusted', () => {
    const raw = JSON.stringify({
      categories: [
        { title: 'Deployment', questions: [{ question: 'How is this deployed?' }] },
      ],
    });
    const result = parseVivaPreparation(raw);
    assert.ok(result.ok);
    if (!result.ok) return;
    const question = result.preparation.categories[0]?.questions[0] as VivaQuestion;
    assert.strictEqual(question.needsVerification, true);
    assert.match((question.verificationNote ?? ''), /No evidence in the shared context/);
    // The placeholder answer must NOT look like a real answer… but must pass validation.
    assert.match(question.answer.summary, /did not provide a grounded answer/);
  });

  it('a null/absent answer object behaves the same as a missing one', () => {
    const raw = JSON.stringify({
      categories: [
        { title: 'A', questions: [{ question: 'q', answer: null }, { question: 'q2', answer: {} }] },
      ],
    });
    const result = parseVivaPreparation(raw);
    assert.ok(result.ok);
    if (!result.ok) return;
    const questions = result.preparation.categories[0]?.questions as VivaQuestion[];
    assert.ok(questions.every((q) => q.needsVerification));
  });
});

// ---------------------------------------------------------------------------
// Hostile / malformed input
// ---------------------------------------------------------------------------

describe('parseVivaPreparation — malformed output fails honestly', () => {
  it('empty and brace-less inputs fail with a usable reason', () => {
    assert.deepStrictEqual(parseVivaPreparation('').ok, false);
    assert.match((parseVivaPreparation('   ') as { reason: string }).reason, /no content/);
    assert.match((parseVivaPreparation('no JSON here at all') as { reason: string }).reason, /No JSON object/);
  });

  it('invalid JSON inside braces fails with the reason', () => {
    const result = parseVivaPreparation('{"categories": [oops]}');
    assert.strictEqual(result.ok, false);
    assert.match((result as { reason: string }).reason, /not valid JSON/);
  });

  it('a bare array (not an object) fails; missing categories fails', () => {
    // A bare array has no object braces, so it fails at the outermost gate.
    assert.match((parseVivaPreparation('[]') as { reason: string }).reason, /No JSON object/);
    // An empty object parses but has no categories list.
    assert.match(
      (parseVivaPreparation('{}') as { reason: string }).reason,
      /no categories list/
    );
  });

  it('junk entries are dropped: bad categories, question-less categories, id-less questions', () => {
    const raw = JSON.stringify({
      categories: [
        42,
        { title: 'No questions here' },
        { title: 'A', questions: 'not-an-array' },
        { title: 'Real', questions: [null, { question: '' }, { answer: { summary: 'no question' } }, { question: 'kept question', answer: { summary: 'kept' } }] },
      ],
    });
    const result = parseVivaPreparation(raw);
    assert.ok(result.ok);
    if (!result.ok) return;
    assert.deepStrictEqual(
      result.preparation.categories.map((c) => c.title),
      ['Real']
    );
    assert.strictEqual(result.preparation.categories[0]?.questions.length, 1);
  });

  it('all-junk output (zero usable questions) fails with the reason', () => {
    const raw = JSON.stringify({ categories: [{ title: 'A', questions: [] }] });
    const result = parseVivaPreparation(raw);
    assert.match((result as { reason: string }).reason, /no usable questions/);
  });
});

// ---------------------------------------------------------------------------
// Caps — friendly revision set, never a data dump
// ---------------------------------------------------------------------------

describe('parseVivaPreparation — caps', () => {
  const bigCategories = Array.from({ length: 15 }, (_, c) => ({
    title: `Cat ${c}`,
    questions: Array.from({ length: 7 }, (_, q) => ({
      question: `q${c}-${q}`,
      difficulty: 'beginner',
      answer: { summary: 'a' },
    })),
  }));
  const oversized = JSON.stringify({ categories: bigCategories });

  it('caps interplay: the TOTAL cap binds when categories are full — 5 × 6 = 30', () => {
    const result = parseVivaPreparation(oversized);
    assert.ok(result.ok);
    if (!result.ok) return;
    const preparation = result.preparation;
    assert.ok(preparation.categories.length < VIVA_CAPS.categories); // totals bind first here
    for (const category of preparation.categories) {
      assert.strictEqual(category.questions.length, VIVA_CAPS.questionsPerCategory);
    }
    const total = preparation.categories.reduce((sum, c) => sum + c.questions.length, 0);
    assert.strictEqual(total, VIVA_CAPS.totalQuestions);
  });
});

// ---------------------------------------------------------------------------
// Progress — student actions only
// ---------------------------------------------------------------------------

describe('computeProgress', () => {
  const preparation = {
    schemaVersion: 1 as const,
    generatedAt: '2026-01-01T00:00:00.000Z',
    categories: [
      {
        id: 'c1',
        title: 'A',
        questions: [
          { id: 'c1.q1', question: 'q1', difficulty: 'beginner' as const, answer: { summary: 'a' }, needsVerification: false },
          { id: 'c1.q2', question: 'q2', difficulty: 'beginner' as const, answer: { summary: 'a' }, needsVerification: false },
        ],
      },
      {
        id: 'c2',
        title: 'B',
        questions: [
          { id: 'c2.q1', question: 'q3', difficulty: 'advanced' as const, answer: { summary: 'a' }, needsVerification: false },
        ],
      },
    ],
  };

  it('totals, prepared, remaining and percent follow ONLY the student marks', () => {
    const progress = computeProgress(preparation, ['c1.q1']);
    assert.deepStrictEqual(progress.total, 3);
    assert.deepStrictEqual(progress.prepared, 1);
    assert.deepStrictEqual(progress.remaining, 2);
    assert.deepStrictEqual(progress.percent, 33);
  });

  it('category-wise breakdown matches the prepared marks', () => {
    const progress = computeProgress(preparation, ['c1.q1', 'c1.q2', 'c2.q1']);
    assert.deepStrictEqual(progress.categories, [
      { id: 'c1', title: 'A', total: 2, prepared: 2 },
      { id: 'c2', title: 'B', total: 1, prepared: 1 },
    ]);
    assert.strictEqual(progress.percent, 100);
  });

  it('stale/unknown ids never count; an empty set is zero progress', () => {
    const progress = computeProgress(preparation, ['c9.q5', 'gone']);
    assert.strictEqual(progress.prepared, 0);
    assert.strictEqual(progress.percent, 0);
    assert.strictEqual(progress.remaining, 3);
  });
});

// ---------------------------------------------------------------------------
// Prompt composition
// ---------------------------------------------------------------------------

describe('viva preparation prompt', () => {
  it('the task carries the exam categories, the JSON contract and the honesty rule', () => {
    const task = buildVivaTaskInstructions();
    for (const category of [
      'Project Overview',
      'Architecture and Design',
      'Technology Stack',
      'Backend',
      'Testing and Debugging',
      'Future Scope',
    ]) {
      assert.ok(task.includes(category), `missing category: ${category}`);
    }
    assert.match(task, /"summary"/); // answer contract
    assert.match(task, /"needsVerification"/); // verify contract
    assert.match(task, /difficulty/);
    assert.match(task, /Never invent files/); // no fabrication rule
    assert.match(task, /ONLY the JSON object/); // structured-output rule
  });

  it('the question seed is broad and the user turn commands structured output', () => {
    assert.match(VIVA_CONTEXT_QUESTION, /architecture/);
    assert.match(VIVA_CONTEXT_QUESTION, /technology/);
    assert.match(VIVA_CONTEXT_QUESTION, /testing/);
    assert.match(VIVA_USER_TURN, /Generate the viva preparation JSON/);
  });
});
