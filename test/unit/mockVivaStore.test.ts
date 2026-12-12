/**
 * Mock Viva persistence tests (P5.1 Step 2).
 *
 * The store is deliberately thin: it owns file placement, read/write failure
 * behavior, history ordering and the 20-record cap. Every record still passes
 * through the domain validator in `mockViva.ts`, so these tests also prove
 * corrupt/legacy data is never trusted.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  MOCK_VIVA_SESSIONS_FILE,
  clearMockVivaSessions,
  loadMockVivaSessions,
  saveMockVivaSession,
  type MockVivaStoreFs,
} from '../../src/ai/mockVivaStore';
import {
  summarizeMockViva,
  type MockVivaAnswerRecord,
  type MockVivaSessionRecord,
} from '../../src/ai/mockViva';

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

type StoreContext = Parameters<typeof saveMockVivaSession>[0];

function contextFor(dir: string | undefined): StoreContext {
  return {
    storageUri: dir === undefined ? undefined : { fsPath: dir },
  } as unknown as StoreContext;
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vivamate-mock-viva-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isoAt(seconds: number): string {
  return new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
}

function makeAnswer(
  overrides: Partial<MockVivaAnswerRecord> = {}
): MockVivaAnswerRecord {
  return {
    questionId: 'c1.q1',
    categoryTitle: 'Architecture',
    question: 'Explain the architecture.',
    difficulty: 'beginner',
    answer: 'Three layers: UI, services, storage.',
    score: 8,
    maxScore: 10,
    feedback: 'Clear answer.',
    strengths: ['Clear structure'],
    improvements: ['Add more detail'],
    answeredAt: '2026-01-01T00:05:00.000Z',
    ...overrides,
  };
}

function makeRecord(
  finishedAt: string,
  overrides: Partial<MockVivaSessionRecord> = {}
): MockVivaSessionRecord {
  const answers = overrides.answers ?? [makeAnswer()];
  return {
    schemaVersion: 1,
    sessionId: `session-${finishedAt}`,
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt,
    questionSource: 'all',
    provider: 'ollama',
    modelLabel: 'llama3:8b',
    sharing: 'structure-only',
    aiAllowRemote: true,
    answers,
    summary: summarizeMockViva(answers),
    ...overrides,
  };
}

function historyPath(dir: string): string {
  return path.join(dir, MOCK_VIVA_SESSIONS_FILE);
}

async function writeRawHistory(dir: string, content: string): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(historyPath(dir), content, 'utf8');
}

async function readRawHistory(dir: string): Promise<string> {
  return fs.promises.readFile(historyPath(dir), 'utf8');
}

function stubFs(overrides: Partial<MockVivaStoreFs> = {}): MockVivaStoreFs {
  return {
    async readFile(): Promise<string> {
      const error = new Error('missing');
      Object.assign(error, { code: 'ENOENT' });
      throw error;
    },
    async writeFile(): Promise<void> {
      // no-op by default
    },
    async mkdir(): Promise<void> {
      // no-op by default
    },
    async remove(): Promise<void> {
      // no-op by default
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Save and load
// ---------------------------------------------------------------------------

describe('mockVivaStore — save and load', () => {
  it('round-trips a completed session in schema-versioned JSON', async () => {
    const dir = makeTempDir();
    const context = contextFor(dir);
    const record = makeRecord(isoAt(10), { sessionId: 'session-1' });

    assert.deepStrictEqual(await saveMockVivaSession(context, record), {
      ok: true,
    });

    const stored = JSON.parse(await readRawHistory(dir)) as {
      schemaVersion: unknown;
      sessions: unknown[];
    };
    assert.strictEqual(stored.schemaVersion, 1);
    assert.strictEqual(stored.sessions.length, 1);

    const loaded = await loadMockVivaSessions(context);
    assert.deepStrictEqual(loaded, [record]);
  });

  it('returns an empty history when the file does not exist', async () => {
    const dir = makeTempDir();
    assert.deepStrictEqual(await loadMockVivaSessions(contextFor(dir)), []);
  });

  it('reports no-storage without throwing when storageUri is unavailable', async () => {
    for (const dir of [undefined, '']) {
      const context = contextFor(dir);
      assert.deepStrictEqual(await loadMockVivaSessions(context), []);

      const result = await saveMockVivaSession(
        context,
        makeRecord(isoAt(1))
      );
      assert.strictEqual(result.ok, false);
      if (result.ok) continue;
      assert.strictEqual(result.code, 'noStorage');
      assert.ok(result.message.length > 0);
    }
  });

  it('recomputes the summary instead of trusting the supplied record', async () => {
    const dir = makeTempDir();
    const context = contextFor(dir);
    const valid = makeRecord(isoAt(1));
    const bogusSummary = {
      ...valid,
      summary: { answered: 99, averageScore: 99 },
    } as unknown as MockVivaSessionRecord;

    assert.deepStrictEqual(
      await saveMockVivaSession(context, bogusSummary),
      { ok: true }
    );

    const stored = JSON.parse(await readRawHistory(dir)) as {
      sessions: MockVivaSessionRecord[];
    };
    assert.strictEqual(stored.sessions[0]?.summary.answered, 1);
    assert.strictEqual(stored.sessions[0]?.summary.averageScore, 8);

    const loaded = await loadMockVivaSessions(context);
    assert.strictEqual(loaded[0]?.summary.answered, 1);
  });

  it('clears the stored history without throwing', async () => {
    const dir = makeTempDir();
    const context = contextFor(dir);
    await saveMockVivaSession(context, makeRecord(isoAt(1)));
    assert.strictEqual(fs.existsSync(historyPath(dir)), true);

    await clearMockVivaSessions(context);
    assert.strictEqual(fs.existsSync(historyPath(dir)), false);
    assert.deepStrictEqual(await loadMockVivaSessions(context), []);

    await assert.doesNotReject(clearMockVivaSessions(context));
  });
});

// ---------------------------------------------------------------------------
// Corrupt history
// ---------------------------------------------------------------------------

describe('mockVivaStore — corrupt and legacy history', () => {
  it('treats invalid JSON as empty history and can recover on the next save', async () => {
    const dir = makeTempDir();
    const context = contextFor(dir);
    await writeRawHistory(dir, 'this is not json');

    assert.deepStrictEqual(await loadMockVivaSessions(context), []);

    const record = makeRecord(isoAt(2), { sessionId: 'recovered' });
    assert.deepStrictEqual(await saveMockVivaSession(context, record), {
      ok: true,
    });
    assert.deepStrictEqual(
      (await loadMockVivaSessions(context)).map((item) => item.sessionId),
      ['recovered']
    );
  });

  it('drops corrupt records but keeps valid ones', async () => {
    const dir = makeTempDir();
    const valid = makeRecord(isoAt(1), { sessionId: 'valid' });
    const corrupt = {
      schemaVersion: 1,
      sessionId: 'corrupt',
      // missing every required field
    };
    const future = { ...valid, schemaVersion: 2, sessionId: 'future' };
    await writeRawHistory(
      dir,
      JSON.stringify({
        schemaVersion: 1,
        sessions: [valid, null, corrupt, 7, future],
      })
    );

    const loaded = await loadMockVivaSessions(contextFor(dir));
    assert.deepStrictEqual(
      loaded.map((record) => record.sessionId),
      ['valid']
    );
  });

  it('treats an unknown wrapper schema as empty history', async () => {
    const dir = makeTempDir();
    await writeRawHistory(
      dir,
      JSON.stringify({
        schemaVersion: 2,
        sessions: [makeRecord(isoAt(1))],
      })
    );
    assert.deepStrictEqual(await loadMockVivaSessions(contextFor(dir)), []);
  });

  it('replaces corrupt records when a new session is saved', async () => {
    const dir = makeTempDir();
    const context = contextFor(dir);
    const valid = makeRecord(isoAt(1), { sessionId: 'old' });
    await writeRawHistory(
      dir,
      JSON.stringify({
        schemaVersion: 1,
        sessions: [valid, null, { nope: true }],
      })
    );

    const fresh = makeRecord(isoAt(5), { sessionId: 'fresh' });
    assert.deepStrictEqual(await saveMockVivaSession(context, fresh), {
      ok: true,
    });

    const loaded = await loadMockVivaSessions(context);
    assert.deepStrictEqual(
      loaded.map((record) => record.sessionId),
      ['fresh', 'old']
    );
    const stored = JSON.parse(await readRawHistory(dir)) as {
      sessions: MockVivaSessionRecord[];
    };
    assert.strictEqual(stored.sessions.length, 2);
  });
});

// ---------------------------------------------------------------------------
// Ordering, deduplication and the 20-session cap
// ---------------------------------------------------------------------------

describe('mockVivaStore — newest-first history', () => {
  it('stores sessions newest first regardless of save order', async () => {
    const dir = makeTempDir();
    const context = contextFor(dir);
    const old = makeRecord(isoAt(1), { sessionId: 'old' });
    const newest = makeRecord(isoAt(3), { sessionId: 'newest' });
    const middle = makeRecord(isoAt(2), { sessionId: 'middle' });

    for (const record of [old, newest, middle]) {
      assert.deepStrictEqual(await saveMockVivaSession(context, record), {
        ok: true,
      });
    }

    const loaded = await loadMockVivaSessions(context);
    assert.deepStrictEqual(
      loaded.map((record) => record.sessionId),
      ['newest', 'middle', 'old']
    );

    const stored = JSON.parse(await readRawHistory(dir)) as {
      sessions: MockVivaSessionRecord[];
    };
    assert.deepStrictEqual(
      stored.sessions.map((record) => record.sessionId),
      ['newest', 'middle', 'old']
    );
  });

  it('sorts an unsorted stored file newest first', async () => {
    const dir = makeTempDir();
    await writeRawHistory(
      dir,
      JSON.stringify({
        schemaVersion: 1,
        sessions: [
          makeRecord(isoAt(1), { sessionId: 'old' }),
          makeRecord(isoAt(3), { sessionId: 'newest' }),
          makeRecord(isoAt(2), { sessionId: 'middle' }),
        ],
      })
    );

    const loaded = await loadMockVivaSessions(contextFor(dir));
    assert.deepStrictEqual(
      loaded.map((record) => record.sessionId),
      ['newest', 'middle', 'old']
    );
  });

  it('replaces an existing session id instead of duplicating it', async () => {
    const dir = makeTempDir();
    const context = contextFor(dir);
    await saveMockVivaSession(
      context,
      makeRecord(isoAt(1), {
        sessionId: 'same',
        answers: [makeAnswer({ score: 6 })],
      })
    );
    await saveMockVivaSession(
      context,
      makeRecord(isoAt(2), {
        sessionId: 'same',
        answers: [makeAnswer({ score: 9 })],
      })
    );

    const loaded = await loadMockVivaSessions(context);
    assert.strictEqual(loaded.length, 1);
    assert.strictEqual(loaded[0]?.sessionId, 'same');
    assert.strictEqual(loaded[0]?.answers[0]?.score, 9);
    assert.strictEqual(loaded[0]?.finishedAt, isoAt(2));
  });

  it('keeps only the newest 20 sessions across repeated saves', async () => {
    const dir = makeTempDir();
    const context = contextFor(dir);

    for (let index = 0; index < 25; index += 1) {
      const result = await saveMockVivaSession(
        context,
        makeRecord(isoAt(index), { sessionId: `s${index}` })
      );
      assert.deepStrictEqual(result, { ok: true });
    }

    const loaded = await loadMockVivaSessions(context);
    assert.strictEqual(loaded.length, 20);
    assert.deepStrictEqual(
      loaded.map((record) => record.sessionId),
      Array.from({ length: 20 }, (_, index) => `s${24 - index}`)
    );

    const stored = JSON.parse(await readRawHistory(dir)) as {
      sessions: MockVivaSessionRecord[];
    };
    assert.strictEqual(stored.sessions.length, 20);
  });

  it('applies the cap to the NEWEST records even when the file is oldest-first', async () => {
    const dir = makeTempDir();
    const sessions = Array.from({ length: 25 }, (_, index) =>
      makeRecord(isoAt(index), { sessionId: `s${index}` })
    );
    await writeRawHistory(
      dir,
      JSON.stringify({ schemaVersion: 1, sessions })
    );

    const loaded = await loadMockVivaSessions(contextFor(dir));
    assert.strictEqual(loaded.length, 20);
    assert.deepStrictEqual(
      loaded.map((record) => record.sessionId),
      Array.from({ length: 20 }, (_, index) => `s${24 - index}`)
    );
  });
});

// ---------------------------------------------------------------------------
// Validation and failure safety
// ---------------------------------------------------------------------------

describe('mockVivaStore — invalid records', () => {
  it('refuses to persist an invalid record and writes nothing', async () => {
    const dir = makeTempDir();
    const context = contextFor(dir);
    const invalid = makeRecord(isoAt(1), { answers: [] });

    const result = await saveMockVivaSession(context, invalid);
    assert.strictEqual(result.ok, false);
    if (result.ok) return;
    assert.strictEqual(result.code, 'invalidRecord');
    assert.strictEqual(fs.existsSync(historyPath(dir)), false);
  });

  it('refuses a record with an unsupported schema version', async () => {
    const dir = makeTempDir();
    const record = {
      ...makeRecord(isoAt(1)),
      schemaVersion: 2,
    } as unknown as MockVivaSessionRecord;

    const result = await saveMockVivaSession(contextFor(dir), record);
    assert.strictEqual(result.ok, false);
    if (result.ok) return;
    assert.strictEqual(result.code, 'invalidRecord');
  });
});

describe('mockVivaStore — filesystem failures', () => {
  it('returns readFailed instead of overwriting history it cannot read', async () => {
    const dir = makeTempDir();
    let wrote = false;
    const deps = stubFs({
      async readFile(): Promise<string> {
        const error = new Error(`EACCES: ${dir}`);
        Object.assign(error, { code: 'EACCES' });
        throw error;
      },
      async writeFile(): Promise<void> {
        wrote = true;
      },
    });

    const result = await saveMockVivaSession(
      contextFor(dir),
      makeRecord(isoAt(1)),
      deps
    );
    assert.strictEqual(result.ok, false);
    if (result.ok) return;
    assert.strictEqual(result.code, 'readFailed');
    assert.strictEqual(wrote, false);
    assert.ok(!result.message.includes(dir));
    assert.ok(!result.message.includes('EACCES'));
  });

  it('loads an empty history when reading fails', async () => {
    const dir = makeTempDir();
    const deps = stubFs({
      async readFile(): Promise<string> {
        throw new Error('unreadable');
      },
    });
    assert.deepStrictEqual(
      await loadMockVivaSessions(contextFor(dir), deps),
      []
    );
  });

  it('returns writeFailed when the history file cannot be written', async () => {
    const dir = makeTempDir();
    const deps = stubFs({
      async writeFile(): Promise<void> {
        throw new Error(`EACCES: ${dir}`);
      },
    });

    const result = await saveMockVivaSession(
      contextFor(dir),
      makeRecord(isoAt(1)),
      deps
    );
    assert.strictEqual(result.ok, false);
    if (result.ok) return;
    assert.strictEqual(result.code, 'writeFailed');
    assert.ok(!result.message.includes(dir));
    assert.ok(!result.message.includes('EACCES'));
  });

  it('returns writeFailed when the storage directory cannot be created', async () => {
    const dir = makeTempDir();
    let wrote = false;
    const deps = stubFs({
      async mkdir(): Promise<void> {
        throw new Error('cannot create directory');
      },
      async writeFile(): Promise<void> {
        wrote = true;
      },
    });

    const result = await saveMockVivaSession(
      contextFor(dir),
      makeRecord(isoAt(1)),
      deps
    );
    assert.strictEqual(result.ok, false);
    if (result.ok) return;
    assert.strictEqual(result.code, 'writeFailed');
    assert.strictEqual(wrote, false);
  });

  it('saves normally when the missing-file error is ENOENT', async () => {
    const dir = makeTempDir();
    const context = contextFor(dir);
    const record = makeRecord(isoAt(1), { sessionId: 'fresh' });
    let writtenData: string | undefined;
    const deps = stubFs({
      async writeFile(_filePath: string, data: string): Promise<void> {
        writtenData = data;
      },
    });

    assert.deepStrictEqual(
      await saveMockVivaSession(context, record, deps),
      { ok: true }
    );
    assert.ok(writtenData);
    if (writtenData === undefined) return;
    const payload = JSON.parse(writtenData) as {
      schemaVersion: number;
      sessions: MockVivaSessionRecord[];
    };
    assert.strictEqual(payload.schemaVersion, 1);
    assert.deepStrictEqual(
      payload.sessions.map((item) => item.sessionId),
      ['fresh']
    );
  });
});
