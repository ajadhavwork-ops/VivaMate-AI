/**
 * Context Builder tests (P4.1b) — sharing-mode semantics, file safety,
 * relevance conservatism, budgets and cancellation.
 *
 * Conventions mirror test/unit/contentReader.test.ts: real temp
 * directories for reading fixtures, plain profile fixtures for scoring.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createIgnoreRules } from '../../src/analysis/ignoreRules';
import type { SignalLike } from '../../src/analysis/contentReader';
import type { ProjectProfile } from '../../src/analysis/profile';
import type { FileSymbols, SymbolInfo, SymbolSource } from '../../src/analysis/symbols';
import type { ImportEdge } from '../../src/analysis/importsScanner';
import type { ConfigInsight } from '../../src/analysis/configInsights';
import type { WalkedFile } from '../../src/analysis/fileWalker';
import { buildAiContext, type BuildAiContextArgs } from '../../src/ai/contextBuilder';
import { extractQuestionTokens, scoreProfileFiles } from '../../src/ai/relevance';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let root: string;
const rules = createIgnoreRules();

interface ProfileSpec {
  files?: Array<{ path: string; sizeBytes: number }>;
  symbols?: Array<{ path: string; symbols: SymbolInfo[]; source?: SymbolSource }>;
  imports?: ImportEdge[];
  configs?: ConfigInsight[];
  technologies?: string[];
  entryPoints?: string[];
  keyFiles?: string[];
  manifests?: Array<{ ecosystem: string; relativePath: string }>;
}

const NO_LISTED_FILES: Pick<ProfileSpec, 'entryPoints' | 'keyFiles' | 'manifests'> = {
  entryPoints: [],
  keyFiles: [],
  manifests: [],
};

function contentLayer(spec: ProfileSpec): ProjectProfile['content'] {
  const hasAny =
    (spec.symbols?.length ?? 0) > 0 ||
    (spec.imports?.length ?? 0) > 0 ||
    (spec.configs?.length ?? 0) > 0;
  if (!hasAny) return undefined;
  const emptyCounts = {
    local: 0, package: 0, builtin: 0, alias: 0, dynamic: 0, namespace: 0, unresolved: 0,
  } as const;
  return {
    meta: {
      files: [], filesRead: 0, filesUnreadable: 0, filesExcluded: 0,
      filesSkippedBudget: 0, filesSkippedCancellation: 0, truncatedFiles: 0,
      totalCharsRead: 0, budgetChars: 0, cancelled: false,
    },
    symbols: (spec.symbols ?? []).map(
      (s): FileSymbols => ({
        relativePath: s.path,
        source: s.source ?? 'fallback',
        symbols: s.symbols,
      })
    ),
    imports: {
      edges: spec.imports ?? [],
      filesScanned: spec.imports?.length ?? 0,
      filesSkipped: 0,
      truncated: false,
      counts: {
        ...emptyCounts,
        local: (spec.imports ?? []).filter((e) => e.kind === 'local').length,
      },
    },
    configs: spec.configs ?? [],
  };
}

function makeProfile(spec: ProfileSpec & { workspaceName?: string }): ProjectProfile {
  const allFiles: WalkedFile[] = (spec.files ?? []).map((f) => ({
    relativePath: f.path,
    sizeBytes: f.sizeBytes,
  }));
  return {
    schemaVersion: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
    fingerprint: 'test-fingerprint',
    workspaceName: spec.workspaceName ?? 'test-project',
    totalFiles: allFiles.length,
    totalSizeBytes: allFiles.reduce((sum, f) => sum + f.sizeBytes, 0),
    limitReached: false,
    languages: [{ name: 'ts', files: allFiles.length, totalBytes: 1000 }],
    manifests: spec.manifests ?? [{ ecosystem: 'node', relativePath: 'package.json' }],
    entryPoints: spec.entryPoints ?? ['src/main.ts'],
    keyFiles: spec.keyFiles ?? [],
    allFiles: allFiles.length > 0 ? allFiles : undefined,
    content: contentLayer(spec),
    technologies: spec.technologies ?? ['typescript', 'express'],
  };
}

function write(rel: string, content: string): void {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function baseArgs(overrides: Partial<BuildAiContextArgs>): BuildAiContextArgs {
  return {
    question: '',
    sharing: 'structure-only',
    profile: undefined,
    root,
    rules,
    maxFileLines: 150,
    budgetChars: 8192,
    ...overrides,
  };
}

beforeEach(function setup(this: Mocha.Context) {
  this.timeout(10_000);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vivamate-context-'));
});

afterEach(function teardown() {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Sharing modes
// ---------------------------------------------------------------------------

describe('contextBuilder — sharing mode none', () => {
  it('shares ONLY the question — no structure, excerpts, or project counts', () => {
    const profile = makeProfile({
      files: [{ path: 'src/main.ts', sizeBytes: 10 }],
      keyFiles: ['src/main.ts'],
    });
    const result = buildAiContext(
      baseArgs({
        question: 'Explain the authentication flow',
        sharing: 'none',
        profile,
        budgetChars: 12_000,
      })
    );
    assert.strictEqual(result.sharing, 'none');
    assert.strictEqual(result.sharingInvalid, undefined);
    assert.strictEqual(result.structure, undefined);
    assert.deepStrictEqual(result.excerpts, []);
    assert.strictEqual(result.counts.filesShared, 0);
    assert.strictEqual(result.counts.filesSelected, 0);
    assert.strictEqual(result.counts.filesConsidered, 0);
    assert.strictEqual(result.budget.usedChars, 0);
    assert.ok(result.sharingStatement.includes('Only your question'));
  });

  it('never touches the filesystem in none mode even with real files around', () => {
    write('src/auth/loginService.ts', 'const noneMarker = 1;');
    const result = buildAiContext(
      baseArgs({
        question: 'auth?',
        sharing: 'none',
        profile: makeProfile({
          files: [{ path: 'src/auth/loginService.ts', sizeBytes: 21 }],
          ...NO_LISTED_FILES,
        }),
      })
    );
    // A missing root would break any reading attempt; none mode never reads.
    assert.strictEqual(result.excerpts.length, 0);
    assert.strictEqual(JSON.stringify(result).includes('noneMarker'), false);
  });

  it('fail-closes an invalid sharing value to none and records it honestly', () => {
    const result = buildAiContext(
      baseArgs({
        question: 'What is this?',
        sharing: 'everything-please', // corrupted adapter value
        profile: makeProfile({ files: [{ path: 'src/main.ts', sizeBytes: 5 }] }),
      })
    );
    assert.strictEqual(result.sharing, 'none');
    assert.strictEqual(result.sharingInvalid, true);
    assert.strictEqual(result.counts.filesShared, 0);
    assert.strictEqual(result.budget.usedChars, 0);
    assert.ok(result.notices.some((n) => n.includes('not recognized')));
  });
});

describe('contextBuilder — sharing mode structure-only', () => {
  it('includes sanitized structure but NEVER raw source content', () => {
    const profile = makeProfile({
      files: [
        { path: 'src/main.ts', sizeBytes: 500 },
        { path: 'src/auth/authService.ts', sizeBytes: 600 },
      ],
      keyFiles: ['src/main.ts'],
      symbols: [
        {
          path: 'src/auth/authService.ts',
          symbols: [{ name: 'AuthService', kind: 'class', line: 1 }],
        },
      ],
    });
    // Secret-looking SOURCE on disk — structure mode must not read anything.
    write(
      'src/auth/authService.ts',
      'const SECRET_MARKER = "plain-token-value";\nexport class AuthService {}'
    );
    const result = buildAiContext(
      baseArgs({
        question: 'Explain the authentication flow',
        sharing: 'structure-only',
        profile,
      })
    );
    assert.strictEqual(result.sharing, 'structure-only');
    assert.ok(result.structure!.includes('AuthService')); // symbol NAME is fine
    assert.ok(result.structure!.includes('typescript')); // technology names
    assert.ok(result.structure!.includes('src/main.ts')); // relative paths only
    assert.strictEqual(result.structure!.includes('SECRET_MARKER'), false); // NO source
    assert.strictEqual(result.structure!.includes('plain-token-value'), false);
    assert.deepStrictEqual(result.excerpts, []); // no reading, ever
    assert.strictEqual(result.counts.filesRead, 0);
    assert.ok(result.sharingStatement.includes('No source code was read'));
  });

  it('handles a missing profile with empty structure, no fabricated facts', () => {
    write('anything.ts', 'const x = 1;');
    const result = buildAiContext(
      baseArgs({ question: 'auth?', sharing: 'structure-only', profile: undefined })
    );
    assert.ok(result.notices.some((n) => n.includes('No project analysis')));
    assert.strictEqual(result.structure, '');
    assert.strictEqual(result.counts.filesShared, 0);
  });

  it('question tokens filter symbol names; irrelevant symbols stay out', () => {
    const profile = makeProfile({
      ...NO_LISTED_FILES,
      symbols: [
        {
          path: 'src/payments/charger.ts',
          symbols: [
            { name: 'PaymentCharger', kind: 'class', line: 1 },
            { name: 'RefundQueue', kind: 'class', line: 5 },
          ],
        },
      ],
    });
    const result = buildAiContext(
      baseArgs({
        question: 'Explain payment handling',
        sharing: 'structure-only',
        profile,
      })
    );
    assert.ok(result.structure!.includes('PaymentCharger'));
    assert.strictEqual(result.structure!.includes('RefundQueue'), false);
  });

  it('never leaks absolute or machine-specific paths', () => {
    write('src/auth/authService.ts', 'export const ok = 1;');
    const result = buildAiContext(
      baseArgs({
        question: 'Explain the authentication flow',
        sharing: 'structure-only',
        profile: makeProfile({
          files: [{ path: 'src/auth/authService.ts', sizeBytes: 21 }],
        }),
      })
    );
    const text = JSON.stringify(result);
    assert.strictEqual(text.includes(root), false); // absolute temp root
    assert.strictEqual(text.includes(os.tmpdir()), false);
  });
});

describe('contextBuilder — sharing mode relevant-files', () => {
  it('privacy-re-checks and includes ONLY approved excerpts of scored files', () => {
    const body = 'export class LoginService {\n  validate() { return true; }\n}';
    write('src/auth/loginService.ts', body);
    const dbBody = 'export const dbUnused = 1;';
    write('src/database/dbConfig.ts', dbBody);
    const profile = makeProfile({
      ...NO_LISTED_FILES,
      files: [
        { path: 'src/main.ts', sizeBytes: 4 },
        { path: 'src/auth/loginService.ts', sizeBytes: body.length },
        { path: 'src/database/dbConfig.ts', sizeBytes: dbBody.length },
      ],
    });
    const result = buildAiContext(
      baseArgs({
        question: 'Explain the authentication flow',
        sharing: 'relevant-files',
        profile,
      })
    );
    assert.deepStrictEqual(
      result.excerpts.map((e) => e.relativePath),
      ['src/auth/loginService.ts']
    );
    const excerpt = result.excerpts[0];
    assert.ok(excerpt);
    assert.strictEqual(excerpt.content.includes('LoginService'), true);
    assert.strictEqual(excerpt.truncated, false);
    assert.strictEqual(result.counts.filesConsidered, 3);
    assert.strictEqual(result.counts.filesRead, 1);
    assert.strictEqual(result.counts.filesShared, 1);
    assert.strictEqual(
      result.budget.usedChars,
      result.structure!.length + excerpt.content.length
    );
  });

  it('excerpt content is the EXACT retained file content', () => {
    const body = 'line one\nline two\nline three';
    write('src/auth/sessionStore.ts', body);
    const result = buildAiContext(
      baseArgs({
        question: 'Explain the session validation',
        sharing: 'relevant-files',
        profile: makeProfile({
          ...NO_LISTED_FILES,
          files: [{ path: 'src/auth/sessionStore.ts', sizeBytes: body.length }],
        }),
      })
    );
    assert.deepStrictEqual(result.excerpts.map((e) => e.content), [body]);
  });
});

// ---------------------------------------------------------------------------
// File safety
// ---------------------------------------------------------------------------

describe('contextBuilder — file safety', () => {
  it('never includes .env even when a corrupted profile lists it', () => {
    write('.env', 'DB_PASSWORD=hunter2\nSECRET_MARKER=yes');
    const result = buildAiContext(
      baseArgs({
        question: 'Explain the authentication flow',
        sharing: 'relevant-files',
        profile: makeProfile({
          ...NO_LISTED_FILES,
          files: [{ path: '.env', sizeBytes: 32 }, { path: 'src/main.ts', sizeBytes: 3 }],
        }),
      })
    );
    assert.strictEqual(result.excerpts.some((e) => e.relativePath === '.env'), false);
    assert.strictEqual(JSON.stringify(result).includes('hunter2'), false);
    assert.strictEqual(JSON.stringify(result).includes('.env'), false);
  });

  it('rejects a secret-glob file that WOULD otherwise match the question', () => {
    // 'auth.env' hits the *.env secret glob AND scores on 'auth' — proving
    // the READER's privacy re-check, not just weak scoring, protects it.
    write('auth.env', 'AUTH_SECRET_MARKER=top-secret-token');
    write('src/auth/authService.ts', 'export const authOk = 1;');
    const result = buildAiContext(
      baseArgs({
        question: 'Explain the auth env',
        sharing: 'relevant-files',
        profile: makeProfile({
          ...NO_LISTED_FILES,
          files: [
            { path: 'auth.env', sizeBytes: 35 },
            { path: 'src/auth/authService.ts', sizeBytes: 24 },
          ],
        }),
      })
    );
    const paths = result.excerpts.map((e) => e.relativePath);
    assert.strictEqual(paths.includes('auth.env'), false);
    assert.deepStrictEqual(paths, ['src/auth/authService.ts']);
    assert.ok(result.counts.filesExcludedByPrivacy >= 1);
    assert.strictEqual(JSON.stringify(result).includes('top-secret-token'), false);
  });

  it('excludes dependency/build directories at any depth', () => {
    write('node_modules/pkg/authHelper.js', 'const nodeModsMarker = 1;');
    const result = buildAiContext(
      baseArgs({
        question: 'Explain the auth helper',
        sharing: 'relevant-files',
        profile: makeProfile({
          ...NO_LISTED_FILES,
          files: [{ path: 'node_modules/pkg/authHelper.js', sizeBytes: 25 }],
        }),
      })
    );
    assert.deepStrictEqual(result.excerpts, []);
    assert.ok(result.counts.filesExcludedByPrivacy >= 1);
    assert.strictEqual(JSON.stringify(result).includes('nodeModsMarker'), false);
  });

  it('excludes oversized files even when directly named by the question', () => {
    write('src/auth/authService.ts', 'export const auth = true;'); // REAL file is small
    const OVERSIZE = 256 * 1024 + 5;
    const result = buildAiContext(
      baseArgs({
        question: 'Explain the auth service',
        sharing: 'relevant-files',
        profile: makeProfile({
          ...NO_LISTED_FILES,
          files: [{ path: 'src/auth/authService.ts', sizeBytes: OVERSIZE }],
        }),
      })
    );
    assert.deepStrictEqual(result.excerpts, []);
    assert.ok(result.counts.filesExcludedByPrivacy >= 1);
  });

  it('cannot select a file that is not in profile.allFiles (even if it exists)', () => {
    write('src/ghost/secretAuth.ts', 'const ghostMarker = 42;');
    const result = buildAiContext(
      baseArgs({
        question: 'Explain the ghost auth module',
        sharing: 'relevant-files',
        profile: makeProfile({
          ...NO_LISTED_FILES,
          files: [{ path: 'src/main.ts', sizeBytes: 4 }],
        }),
      })
    );
    assert.strictEqual(
      result.excerpts.some((e) => e.relativePath.includes('ghost')),
      false
    );
    assert.strictEqual(JSON.stringify(result).includes('ghostMarker'), false);
  });
});

// ---------------------------------------------------------------------------
// Relevance
// ---------------------------------------------------------------------------

describe('contextBuilder — relevance selection', () => {
  it('authentication questions select auth files first and only those', () => {
    write('src/auth/loginService.ts', 'export const authExcerpt = 1;');
    write('src/database/dbConfig.ts', 'export const dbExcerpt = 1;');
    write('src/payments/invoice.ts', 'export const invoiceExcerpt = 1;');
    const result = buildAiContext(
      baseArgs({
        question: 'How does the authentication flow work?',
        sharing: 'relevant-files',
        profile: makeProfile({
          ...NO_LISTED_FILES,
          files: [
            { path: 'src/auth/loginService.ts', sizeBytes: 29 },
            { path: 'src/database/dbConfig.ts', sizeBytes: 26 },
            { path: 'src/payments/invoice.ts', sizeBytes: 30 },
          ],
        }),
      })
    );
    assert.deepStrictEqual(
      result.excerpts.map((e) => e.relativePath),
      ['src/auth/loginService.ts']
    );
  });

  it('database questions select database configuration/models files', () => {
    write('src/database/dbConfig.ts', 'export const dbConfigExcerpt = 1;');
    write('src/auth/loginService.ts', 'export const authUnrelated = 1;');
    const result = buildAiContext(
      baseArgs({
        question: 'Explain database connectivity',
        sharing: 'relevant-files',
        profile: makeProfile({
          ...NO_LISTED_FILES,
          files: [
            { path: 'src/auth/loginService.ts', sizeBytes: 31 },
            { path: 'src/database/dbConfig.ts', sizeBytes: 33 },
          ],
        }),
      })
    );
    assert.deepStrictEqual(
      result.excerpts.map((e) => e.relativePath),
      ['src/database/dbConfig.ts']
    );
  });

  it('frontend questions select frontend files, not server files', () => {
    write('src/frontend/appEntry.tsx', 'export const view = "frontend-marker";');
    write('server/backend.ts', 'export const backend = 1;');
    const result = buildAiContext(
      baseArgs({
        question: 'Explain the frontend architecture',
        sharing: 'relevant-files',
        profile: makeProfile({
          ...NO_LISTED_FILES,
          files: [
            { path: 'src/frontend/appEntry.tsx', sizeBytes: 38 },
            { path: 'server/backend.ts', sizeBytes: 25 },
          ],
        }),
      })
    );
    assert.deepStrictEqual(
      result.excerpts.map((e) => e.relativePath),
      ['src/frontend/appEntry.tsx']
    );
  });

  it('an uncertain/broad question downgrades to structure-only context', () => {
    write('src/auth/loginService.ts', 'const broadMarker = 1;');
    const result = buildAiContext(
      baseArgs({
        question: 'Explain everything about this codebase',
        sharing: 'relevant-files',
        profile: makeProfile({
          ...NO_LISTED_FILES,
          files: [{ path: 'src/auth/loginService.ts', sizeBytes: 22 }],
        }),
      })
    );
    // No defensible match → NOTHING is excerpted, honestly explained.
    assert.deepStrictEqual(result.excerpts, []);
    assert.ok(result.notices.some((n) => n.includes('No files matched')));
  });

  it('identical inputs produce identical context packages', () => {
    write('src/auth/loginService.ts', 'export const deterministic = 1;');
    write('src/database/queries.ts', 'export const queries = 2;');
    const profile = makeProfile({
      ...NO_LISTED_FILES,
      files: [
        { path: 'src/auth/loginService.ts', sizeBytes: 31 },
        { path: 'src/database/queries.ts', sizeBytes: 31 },
      ],
    });
    const mk = () =>
      buildAiContext(
        baseArgs({
          question: 'Explain the authentication query flow',
          sharing: 'relevant-files',
          profile,
        })
      );
    const a = mk();
    const b = mk();
    assert.deepStrictEqual(a.excerpts, b.excerpts);
    assert.deepStrictEqual(a.notices, b.notices);
  });

  it('a lone weak substring match stays below the selection threshold', () => {
    // 'flow' is a substring of 'workflow' but nothing matches it strongly.
    const tokens = extractQuestionTokens('Explain the flow');
    const scored = scoreProfileFiles(
      {
        allFiles: [
          { relativePath: 'src/util/workflow.ts', sizeBytes: 10 },
          { relativePath: 'src/other/portal.ts', sizeBytes: 10 },
        ],
      },
      tokens
    );
    assert.deepStrictEqual(scored, []);
  });

  it('strong path matches cross the threshold; unrelated files score zero', () => {
    const tokens = extractQuestionTokens('Explain the authentication flow');
    const scored = scoreProfileFiles(
      {
        allFiles: [
          { relativePath: 'src/auth/loginService.ts', sizeBytes: 10 },
          { relativePath: 'src/payments/invoice.ts', sizeBytes: 10 },
        ],
      },
      tokens
    );
    const auth = scored.find((s) => s.relativePath === 'src/auth/loginService.ts');
    assert.ok(auth);
    assert.strictEqual(auth.score >= 1.5, true);
    assert.strictEqual(
      scored.some((s) => s.relativePath === 'src/payments/invoice.ts'),
      false
    );
  });

  it('local import edges propagate relevance ONE hop to connected files', () => {
    write('src/auth/loginService.ts', 'export const a = 1;');
    write('src/auth/sessionStore.ts', 'export const b = 2;');
    write('src/payments/invoice.ts', 'export const c = 3;');
    const result = buildAiContext(
      baseArgs({
        question: 'Explain authentication', // ONE token → strong score 3
        sharing: 'relevant-files',
        profile: makeProfile({
          ...NO_LISTED_FILES,
          files: [
            { path: 'src/auth/loginService.ts', sizeBytes: 19 },
            { path: 'src/auth/sessionStore.ts', sizeBytes: 19 },
            { path: 'src/payments/invoice.ts', sizeBytes: 19 },
          ],
          imports: [
            {
              from: 'src/auth/sessionStore.ts',
              to: 'src/auth/loginService.ts',
              kind: 'local',
              spec: './loginService',
            },
          ],
        }),
      })
    );
    const paths = result.excerpts.map((e) => e.relativePath).sort();
    assert.deepStrictEqual(paths, ['src/auth/loginService.ts', 'src/auth/sessionStore.ts']);
  });
});

// ---------------------------------------------------------------------------
// Budgets and cancellation
// ---------------------------------------------------------------------------

describe('contextBuilder — budgets and cancellation', () => {
  it('truncates structure context at a line boundary and reports it', () => {
    const profile = makeProfile({
      entryPoints: ['src/main.ts'],
      keyFiles: [
        'src/main.ts',
        'src/auth/loginService.ts',
        'src/database/dbConfig.ts',
        'src/payments/invoice.ts',
      ],
      files: [
        { path: 'src/main.ts', sizeBytes: 4 },
        { path: 'src/auth/loginService.ts', sizeBytes: 4 },
        { path: 'src/database/dbConfig.ts', sizeBytes: 4 },
        { path: 'src/payments/invoice.ts', sizeBytes: 4 },
      ],
      manifests: [{ ecosystem: 'node', relativePath: 'package.json' }],
    });
    const result = buildAiContext(
      baseArgs({ question: 'auth?', sharing: 'structure-only', profile, budgetChars: 120 })
    );
    assert.strictEqual(result.budget.exhausted, true);
    assert.ok(result.notices.some((n) => n.includes('truncated')));
    assert.ok(result.structure!.length <= 120);
    assert.ok(result.structure!.startsWith('Project:')); // first line intact
  });

  it('counts skipped-budget files honestly when the budget runs out', () => {
    write('src/auth/first.ts', 'a'.repeat(200));
    write('src/auth/second.ts', 'b'.repeat(200));
    const baseProfile = makeProfile({
      ...NO_LISTED_FILES,
      files: [
        { path: 'src/auth/first.ts', sizeBytes: 200 },
        { path: 'src/auth/second.ts', sizeBytes: 200 },
      ],
    });
    const structureProbe = buildAiContext(
      baseArgs({ question: 'auth', sharing: 'structure-only', profile: baseProfile, budgetChars: 4000 })
    );
    const structureLen = structureProbe.structure!.length;
    assert.ok(structureLen > 0);
    const result = buildAiContext(
      baseArgs({
        question: 'auth',
        sharing: 'relevant-files',
        profile: baseProfile,
        budgetChars: structureLen + 260, // ~260 chars left for excerpts
        maxFileLines: 2, // per-file cap = 2 × 100 = 200 chars
      })
    );
    assert.strictEqual(result.counts.filesRead, 1); // first file fits
    assert.ok(result.counts.filesSkippedBudget >= 1); // second cannot
    assert.strictEqual(result.budget.usedChars <= structureLen + 260, true);
    assert.strictEqual(result.budget.exhausted, true);
  });

  it('reports per-file truncation deterministically', () => {
    const body = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    write('src/auth/truncated.ts', body);
    const result = buildAiContext(
      baseArgs({
        question: 'Explain the auth handling',
        sharing: 'relevant-files',
        profile: makeProfile({
          ...NO_LISTED_FILES,
          files: [{ path: 'src/auth/truncated.ts', sizeBytes: body.length }],
        }),
        maxFileLines: 10,
      })
    );
    assert.strictEqual(result.excerpts.length, 1);
    const excerpt = result.excerpts[0];
    assert.ok(excerpt);
    assert.strictEqual(excerpt.truncated, true);
    assert.strictEqual(excerpt.content.split('\n').length, 10);
    assert.strictEqual(
      result.budget.usedChars,
      result.structure!.length + excerpt.content.length
    );
  });

  it('cancellation before reading reports NOTHING as shared', () => {
    write('src/auth/loginService.ts', 'const cancelMarker = 1;');
    write('src/auth/secondAuth.ts', 'const cancelMarker2 = 1;');
    const signal: SignalLike = { isCancellationRequested: true };
    const result = buildAiContext(
      baseArgs({
        question: 'Explain auth',
        sharing: 'relevant-files',
        profile: makeProfile({
          ...NO_LISTED_FILES,
          files: [
            { path: 'src/auth/loginService.ts', sizeBytes: 23 },
            { path: 'src/auth/secondAuth.ts', sizeBytes: 24 },
          ],
        }),
        signal,
      })
    );
    assert.strictEqual(result.cancelled, true);
    assert.deepStrictEqual(result.excerpts, []);
    assert.strictEqual(result.counts.filesRead, 0);
    assert.strictEqual(result.counts.filesShared, 0);
    assert.ok(result.notices.some((n) => n.toLowerCase().includes('cancelled')));
  });

  it('partial cancellation includes only ACTUALLY read files', () => {
    write('src/auth/loginService.ts', 'const firstFileContent = 1;');
    write('src/auth/secondAuth.ts', 'const secondFileContent = 1;');
    write('src/auth/thirdAuth.ts', 'const thirdFileContent = 1;');
    let checks = 0;
    const signal: SignalLike = {
      get isCancellationRequested(): boolean {
        checks += 1;
        return checks > 1; // allow the FIRST file read, then cancel
      },
    };
    const result = buildAiContext(
      baseArgs({
        question: 'Explain auth',
        sharing: 'relevant-files',
        profile: makeProfile({
          ...NO_LISTED_FILES,
          files: [
            { path: 'src/auth/loginService.ts', sizeBytes: 26 }, // smallest → read first
            { path: 'src/auth/secondAuth.ts', sizeBytes: 27 },
            { path: 'src/auth/thirdAuth.ts', sizeBytes: 28 },
          ],
        }),
        signal,
      })
    );
    assert.strictEqual(result.cancelled, true);
    assert.strictEqual(result.counts.filesRead, 1);
    assert.deepStrictEqual(
      result.excerpts.map((e) => e.relativePath),
      ['src/auth/loginService.ts']
    );
    // Unread files are never reported as shared; their content is absent.
    const text = JSON.stringify(result);
    assert.strictEqual(text.includes('secondFileContent'), false);
    assert.strictEqual(text.includes('thirdFileContent'), false);
  });
});
