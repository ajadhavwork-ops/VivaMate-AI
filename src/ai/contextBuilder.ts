/**
 * Context Builder (P4.1b) — assembles the MINIMUM relevant project context
 * for one AI request under the student's sharing mode.
 *
 * Provider-independent and `vscode`-free: the caller injects the workspace
 * root, the P3.2 privacy rules (createIgnoreRules) and the validated
 * content limits (resolveContentLimits) — the SAME budget definition the
 * normal analysis pass uses, so no second budget exists.
 *
 * Guarantees (tested in test/unit/contextBuilder.test.ts):
 * - `none`            → ONLY the question; zero project counts; fs is NEVER
 *                       touched (the function returns before any reading);
 * - `structure-only`  → sanitized facts from the profile only; NO file
 *                       content is read — never, not even for matches;
 * - `relevant-files`  → structure context PLUS excerpts of a few files,
 *                       selected from `profile.allFiles` and read through
 *                       the EXISTING `readPlannedContent`, which re-checks
 *                       the privacy rules, enforces line/char caps and
 *                       honors cancellation. Excluded/oversized/deleted
 *                       files can never be included regardless of the plan.
 * - an INVALID sharing value fails CLOSED to `none` (an unrecognized
 *   instruction must never widen sharing) and is recorded honestly.
 *
 * Raw content exists ONLY inside the returned excerpt objects.
 */
import type { ProjectProfile } from '../analysis/profile';
import type { SignalLike } from '../analysis/contentReader';
import type { IgnoreRuleSet } from '../analysis/ignoreRules';
import { readPlannedContent } from '../analysis/contentReader';
import { isAiSharingKind, type AiSharingKind } from './settings';
import {
  extractQuestionTokens,
  rankFileScores,
  scoreProfileFiles,
  MAX_RELEVANT_FILES,
} from './relevance';
import { buildStructureContext } from './structureContext';

export interface AiContextExcerpt {
  relativePath: string;
  /** Retained, capped content from the P3.2 reader (chars/lines limited). */
  content: string;
  /** TRUE when the reader's caps cut this excerpt's file. */
  truncated: boolean;
}

export interface AiContextCounts {
  /** Files evaluated as selection candidates (relevant-files mode). */
  filesConsidered: number;
  /** Distinct paths that entered the read plan or the structure text.
   *  Superset of what made it in — the honest "attempted" number. */
  filesSelected: number;
  /** Files the reader actually READ (ok + truncated). */
  filesRead: number;
  /** Distinct project files actually present in the FINAL package. */
  filesShared: number;
  filesExcludedByPrivacy: number;
  filesUnreadable: number;
  filesSkippedBudget: number;
}

export interface AiContextBudget {
  /** Total chars this builder was allowed to place into the package. */
  configuredChars: number;
  /** Chars of project-derived content ACTUALLY present (structure text +
   *  excerpt content). The question itself is never counted anywhere. */
  usedChars: number;
  /** TRUE when anything was cut or dropped to stay inside the budget. */
  exhausted: boolean;
}

export interface AiContextPackage {
  /** The student's question verbatim — never project content, never counted. */
  question: string;
  /** Effective sharing mode (validated; unknown values fail closed). */
  sharing: AiSharingKind;
  /** Present when the requested sharing value was invalid (→ none). */
  sharingInvalid?: true;
  /** Sanitized structure facts (structure-only / relevant-files; '' when
   *  no profile exists — matched by an explicit notice). */
  structure?: string;
  /** Source excerpts (relevant-files only; empty in all other modes). */
  excerpts: readonly AiContextExcerpt[];
  counts: AiContextCounts;
  budget: AiContextBudget;
  /** TRUE when the signal stopped reading before the plan finished. */
  cancelled: boolean;
  /** Honest, display-safe explanation lines (no secret VALUES ever). */
  notices: string[];
  /** One human sentence describing exactly what will be shared. */
  sharingStatement: string;
}

export interface BuildAiContextArgs {
  question: string;
  /** Sharing mode from resolved P4.1a settings (validated defensively). */
  sharing: unknown;
  /** Persisted project profile (analysis.json — contains no raw source). */
  profile?: ProjectProfile;
  /** Absolute workspace root — the SAME root the walker/reader use. */
  root: string;
  /** Privacy rule set (P3.2 engine; re-checked inside the reader). */
  rules: IgnoreRuleSet;
  /** P3.2 per-file line limit (resolveContentLimits().maxFileLines). */
  maxFileLines: number;
  /** Total char budget for this package (resolveContentLimits budget). */
  budgetChars: number;
  /** Cancellation signal (SignalLike; vscode.CancellationToken-compatible). */
  signal?: SignalLike;
}

export function buildAiContext(args: BuildAiContextArgs): AiContextPackage {
  // 0. Validate the sharing mode — fail CLOSED on unknown values: an
  //    unrecognized instruction must never WIDEN sharing.
  const sharing: AiSharingKind = isAiSharingKind(args.sharing) ? args.sharing : 'none';
  const question = typeof args.question === 'string' ? args.question : '';

  const result: AiContextPackage = {
    question,
    sharing,
    excerpts: [],
    counts: {
      filesConsidered: 0,
      filesSelected: 0,
      filesRead: 0,
      filesShared: 0,
      filesExcludedByPrivacy: 0,
      filesUnreadable: 0,
      filesSkippedBudget: 0,
    },
    budget: {
      configuredChars: args.budgetChars,
      usedChars: 0,
      exhausted: false,
    },
    cancelled: false,
    notices: [],
    sharingStatement: '',
  };

  if (!isAiSharingKind(args.sharing)) {
    result.sharingInvalid = true;
    result.notices.push(
      'The requested sharing mode was not recognized — safely sharing nothing.'
    );
  }

  // 1. Mode A — none: return the question ONLY. No profile access, no fs.
  if (sharing === 'none') {
    result.notices.push('Sharing mode "none" — no project information is included.');
    result.sharingStatement =
      'Only your question is shared. No project details, no file paths, no code.';
    return result;
  }

  // 2. Structure modes — sanitized facts from the profile first. Reading is
  //    impossible here: structure context is built from profile data alone.
  if (!args.profile) {
    result.notices.push(
      'No project analysis is available yet — run Analyze Workspace first.'
    );
  }
  const tokens = extractQuestionTokens(question);
  if (tokens.length === 0) {
    result.notices.push(
      'The question has no distinct search terms — generic project structure only.'
    );
  }
  if (args.profile?.allFiles?.length) {
    result.counts.filesConsidered = args.profile.allFiles.length;
  }
  const structure = buildStructureContext(args.profile, tokens, args.budgetChars);
  result.budget.usedChars = structure.text.length;
  if (structure.truncated) {
    result.budget.exhausted = true;
    result.notices.push('Project structure context was truncated to fit the budget.');
  }
  result.counts.filesSelected = structure.filesListed;
  result.counts.filesShared = structure.filesListed;

  if (sharing === 'structure-only') {
    result.structure = structure.text;
    result.sharingStatement =
      'Sharing sanitized project structure only — names, counts and question-related symbol names. No source code was read.';
    return result;
  }

  // 3. Mode C — relevant-files: a few scored excerpts under the remaining
  //    budget. `structure.text.length <= budgetChars` is a guarantee of the
  //    structure builder, so the excerpt budget is never negative.
  result.structure = structure.text;
  const excerptBudget = Math.max(0, args.budgetChars - structure.text.length);

  if (!args.profile?.allFiles?.length) {
    result.notices.push(
      'No files are recorded in the analysis — no excerpts can be selected.'
    );
    result.sharingStatement =
      'Sharing the sanitized structure only — no files were available for excerpts.';
    return result;
  }

  const ranked = rankFileScores(
    scoreProfileFiles(
      {
        allFiles: args.profile.allFiles,
        symbols: args.profile.content?.symbols,
        imports: args.profile.content?.imports.edges,
      },
      tokens
    ),
    args.profile
  ).slice(0, MAX_RELEVANT_FILES);

  if (ranked.length === 0) {
    result.notices.push(
      'No files matched the question closely — sharing the structure summary only.'
    );
    result.sharingStatement =
      'Sharing sanitized project structure only — nothing matched the question well enough to excerpt.';
    return result;
  }

  const sizeByPath = new Map(
    args.profile.allFiles.map((f) => [f.relativePath, f.sizeBytes] as const)
  );
  const plan = ranked.map((entry) => ({
    relativePath: entry.relativePath,
    reason: 'source' as const,
    // Same cap math as buildContentPlan: bytes or maxFileLines×100, capped.
    maxChars: Math.max(
      1,
      Math.min(sizeByPath.get(entry.relativePath) ?? 1, args.maxFileLines * 100)
    ),
  }));

  const contents = new Map<string, string>();
  const meta = readPlannedContent(
    {
      root: args.root,
      plan,
      // The reader re-VERIFIES every plan item against this list AND the
      // rules — an excluded or never-kept file can never be read.
      files: args.profile.allFiles,
      rules: args.rules,
      maxFileLines: args.maxFileLines,
      totalMaxChars: excerptBudget,
      signal: args.signal,
    },
    (relativePath, content) => {
      contents.set(relativePath, content); // in-memory only, never persisted
    }
  );

  result.counts.filesRead = meta.filesRead;
  result.counts.filesExcludedByPrivacy = meta.filesExcluded;
  result.counts.filesUnreadable = meta.filesUnreadable;
  result.counts.filesSkippedBudget = meta.filesSkippedBudget;
  result.cancelled = meta.cancelled;

  const excerpts: AiContextExcerpt[] = [];
  for (const item of plan) {
    const content = contents.get(item.relativePath);
    if (content === undefined) continue; // unreadable/excluded/no budget/can.
    const fileMeta = meta.files.find((m) => m.relativePath === item.relativePath);
    excerpts.push({
      relativePath: item.relativePath,
      content,
      truncated: fileMeta?.status === 'truncated',
    });
  }
  result.excerpts = excerpts;

  const excerptChars = excerpts.reduce((sum, e) => sum + e.content.length, 0);
  result.budget.usedChars = structure.text.length + excerptChars;
  result.budget.exhausted =
    structure.truncated ||
    meta.cancelled ||
    meta.filesSkippedBudget > 0 ||
    excerpts.some((e) => e.truncated) ||
    result.budget.usedChars >= args.budgetChars;
  if (meta.cancelled) {
    result.notices.push('Reading was cancelled — unread files are NOT counted as shared.');
  }
  if (meta.filesUnreadable > 0) {
    result.notices.push(
      `${meta.filesUnreadable} selected file(s) could not be read.`
    );
  }

  const excerptPaths = excerpts.map((e) => e.relativePath);
  result.counts.filesShared = new Set([...structure.listedPaths, ...excerptPaths]).size;
  result.counts.filesSelected = new Set([
    ...structure.listedPaths,
    ...plan.map((p) => p.relativePath),
  ]).size;

  result.sharingStatement =
    `Sharing project structure + ${excerpts.length} source excerpt(s)` +
    (excerptPaths.length > 0 ? ` (${excerptPaths.slice(0, 5).join(', ')})` : '') +
    '. Every excerpt was privacy-re-checked before reading.';
  return result;
}