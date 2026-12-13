/**
 * Question-based relevance scoring (P4.1b) — pure, deterministic.
 *
 * Conservative by construction:
 * - only tokens from the student's QUESTION are matched against data that
 *   already exists in the profile (file paths, symbol names, import specs) —
 *   nothing is invented and no files are read here;
 * - matches are STRONG (exact / prefix both ways) or WEAK (substring); a
 *   lone WEAK match can never reach the selection threshold, so unrelated
 *   files that merely contain a substring cannot sneak in by themselves;
 * - a capped one-hop propagation along PROVEN local import edges ranks
 *   tight import neighbors of directly relevant files (evidence from the
 *   P3.2 scanner — import chains are facts, not guesses);
 * - files below `SELECTION_THRESHOLD` are dropped entirely.
 *
 * A score never claims a feature EXISTS — it means "a path/symbol name in
 * the profile matches a word the student used".
 */
import type { ProjectProfile } from '../analysis/profile';
import type { SymbolInfo } from '../analysis/symbols';

export const MIN_TOKEN_LENGTH = 3;

/** Selected files per ask — deliberately small; breadth loses to a budget. */
export const MAX_RELEVANT_FILES = 8;

/** A file must reach this score to be selected (strong ≈ 3, weak = 1). */
export const SELECTION_THRESHOLD = 1.5;

/** How much a score propagates along one local import edge (one hop only). */
const NEIGHBOR_PROPAGATION = 0.5;

/** Weights — a symbol-name match beats the same match in a path. */
const STRONG_PATH = 3;
const WEAK_PATH = 1;
const STRONG_SYMBOL = 4;
const WEAK_SYMBOL = 1.5;
const IMPORT_SPEC_HINT = 0.5;

/**
 * English question words and generic nouns that appear in nearly every ask.
 * Missing a stopword here costs precision, so this set is broad by design.
 */
const STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'how',
  'was', 'one', 'our', 'out', 'get', 'has', 'him', 'his', 'had', 'did', 'its',
  'this', 'that', 'what', 'when', 'where', 'which', 'who', 'why', 'does',
  'have', 'from', 'they', 'them', 'their', 'there', 'here', 'would', 'into',
  'could', 'should', 'will', 'with', 'about', 'onto', 'over', 'under', 'just',
  'like', 'more', 'most', 'some', 'very', 'much', 'many', 'need', 'want',
  'tell', 'show', 'give', 'look', 'take', 'used', 'uses', 'using', 'made',
  'make', 'explain', 'describe', 'please', 'thanks', 'hello', 'project',
  'app', 'application', 'code', 'base', 'file', 'files', 'repo', 'repository',
  'thing', 'things', 'stuff', 'work', 'works', 'part', 'parts', 'detail',
  'details', 'steps', 'overview', 'idea', 'well', 'also', 'only', 'each',
  'between', 'after', 'before', 'because', 'being', 'done', 'same', 'even',
  'your', 'mine', 'them.', 'everything', 'something', 'anything', 'whole',
  'long', 'good', 'best', 'nice', 'real', 'true', 'false', 'possible',
]);

export interface FileScore {
  relativePath: string;
  /** Selected candidates have `score >= SELECTION_THRESHOLD`. */
  score: number;
}

const TOKEN_SPLIT = /[^a-z0-9_]+/;

/** Splits a question into lowercase search tokens (stopwords + junk out). */
export function extractQuestionTokens(question: string): string[] {
  const tokens: string[] = [];
  for (const raw of question.toLowerCase().split(TOKEN_SPLIT)) {
    const token = raw.replace(/_+$/, '');
    if (token.length < MIN_TOKEN_LENGTH || STOPWORDS.has(token)) continue;
    if (!tokens.includes(token)) tokens.push(token);
  }
  return tokens;
}

/** Splits symbol names into lowercase atoms plus the full lowercase form. */
export function nameAtoms(name: string): string[] {
  const full = name.toLowerCase();
  const atoms = name.split(/(?<=[a-z0-9])(?=[A-Z])|[^A-Za-z0-9$_]+/);
  const out: string[] = [full];
  for (const atom of atoms) {
    if (atom && atom.length >= MIN_TOKEN_LENGTH) out.push(atom.toLowerCase());
  }
  return out;
}

/**
 * STRONG match between a token and a path segment (basename or directory):
 * exact equality or a prefix match at EITHER end (`auth` ↔ `authentication`,
 * `authService.ts` ↔ `auth`). `MIN_HEAD_LENGTH` prevents short segments from
 * acting as unbounded prefixes ("for" ↔ "fork").
 */
const MIN_HEAD_LENGTH = 4;

function strongSegmentMatch(token: string, segmentLower: string): boolean {
  if (token === segmentLower) return true;
  if (segmentLower.startsWith(token)) return true;
  return segmentLower.length >= MIN_HEAD_LENGTH && token.startsWith(segmentLower);
}

function weakSegmentMatch(token: string, segmentLower: string): boolean {
  return segmentLower.includes(token) && !strongSegmentMatch(token, segmentLower);
}

interface ScoredSymbolFile {
  relativePath: string;
  symbols: SymbolInfo[];
}

/** Deep-first walk collects the strongest match over ALL nested symbols. */
function scoreSymbolsAgainstToken(
  symbols: readonly SymbolInfo[],
  token: string
): { strong: boolean; weak: boolean } {
  let result: { strong: boolean; weak: boolean } | undefined;
  const walk = (list: readonly SymbolInfo[]): void => {
    if (result?.strong) return;
    for (const sym of list) {
      for (const atom of nameAtoms(sym.name)) {
        if (atom === token || strongSegmentMatch(token, atom)) {
          result = { strong: true, weak: true };
          return;
        }
        if (atom.includes(token) || (atom.length >= MIN_HEAD_LENGTH && token.startsWith(atom))) {
          result ??= { strong: false, weak: true };
        }
      }
      if (sym.children) walk(sym.children);
      if (result?.strong) return;
    }
  };
  walk(symbols);
  return result ?? { strong: false, weak: false };
}

/**
 * Scores profile files against the question tokens.
 * Input is a plain structural slice of the profile — no fs, no vscode.
 */
export function scoreProfileFiles(
  profile: {
    allFiles?: ReadonlyArray<{ relativePath: string; sizeBytes: number }>;
    symbols?: readonly ScoredSymbolFile[];
    imports?: ReadonlyArray<{ from: string; to?: string; spec: string; kind: string }>;
  },
  tokens: readonly string[]
): FileScore[] {
  if (tokens.length === 0) return [];
  const scores = new Map<string, number>();
  const bump = (relativePath: string, amount: number): void => {
    scores.set(relativePath, (scores.get(relativePath) ?? 0) + amount);
  };

  // --- 1. direct path evidence --------------------------------------------
  for (const file of profile.allFiles ?? []) {
    for (const token of tokens) {
      for (const segment of file.relativePath.split('/')) {
        const segLower = segment.toLowerCase();
        if (strongSegmentMatch(token, segLower)) {
          bump(file.relativePath, STRONG_PATH / tokens.length);
          break; // strongest match for this token counts once
        }
        if (weakSegmentMatch(token, segLower)) {
          bump(file.relativePath, WEAK_PATH / tokens.length);
          break;
        }
      }
    }
    // --- symbol-name evidence (files in the P3.2 content layer only) -------
    const fileSymbols = profile.symbols?.find((s) => s.relativePath === file.relativePath);
    if (fileSymbols?.symbols?.length) {
      for (const token of tokens) {
        const hit = scoreSymbolsAgainstToken(fileSymbols.symbols, token);
        if (hit.strong) bump(file.relativePath, STRONG_SYMBOL / tokens.length);
        else if (hit.weak) bump(file.relativePath, WEAK_SYMBOL / tokens.length);
      }
    }
  }

  // --- 2. import-spec hints (names the project itself uses in code) --------
  for (const edge of profile.imports ?? []) {
    if (typeof edge.from !== 'string') continue;
    const specLower = (edge.spec ?? '').toLowerCase();
    for (const token of tokens) {
      if (specLower.includes(token)) {
        bump(edge.from, IMPORT_SPEC_HINT / tokens.length);
        break;
      }
    }
  }

  // --- 3. one-hop propagation along PROVEN local import edges -------------
  const propagation = new Map<string, number>();
  for (const edge of profile.imports ?? []) {
    if (edge.kind !== 'local' || typeof edge.to !== 'string') continue;
    for (const [evidenceSource, neighbor] of [
      [edge.to, edge.from] as const,
      [edge.from, edge.to] as const,
    ]) {
      const direct = scores.get(evidenceSource) ?? 0;
      if (direct > 0) {
        propagation.set(
          neighbor,
          Math.max(propagation.get(neighbor) ?? 0, direct * NEIGHBOR_PROPAGATION)
        );
      }
    }
  }
  for (const [relativePath, amount] of propagation) {
    bump(relativePath, amount);
  }

  return [...scores.entries()]
    .map(([relativePath, score]) => ({ relativePath, score }))
    .filter((entry) => entry.score >= SELECTION_THRESHOLD);
}

/**
 * Deterministic ranking: score ↓, depth ↓ (shallow first), byte size ↑,
 * lexicographic path ↑. Same input always produces the same order.
 */
export function rankFileScores(
  entries: readonly FileScore[],
  profile: { allFiles?: ReadonlyArray<{ relativePath: string; sizeBytes: number }> }
): FileScore[] {
  const sizeOf = new Map(
    (profile.allFiles ?? []).map((f) => [f.relativePath, f.sizeBytes] as const)
  );
  return [...entries].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const depth = a.relativePath.split('/').length - b.relativePath.split('/').length;
    if (depth !== 0) return depth;
    const size = (sizeOf.get(a.relativePath) ?? Number.MAX_SAFE_INTEGER) -
      (sizeOf.get(b.relativePath) ?? Number.MAX_SAFE_INTEGER);
    if (size !== 0) return size;
    return a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0;
  });
}
