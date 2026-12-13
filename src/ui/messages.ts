/**
 * Message contract between the extension host and the webview panel.
 * Single source of truth: both sides import from here (`webview-ui/main.ts`
 * uses a type-only import, which is erased at bundle time).
 *
 * The webview never touches files or the network — every interaction goes
 * through these JSON messages.
 */

import type { ImportKind } from '../analysis/importsScanner';
import type { SymbolInfo, SymbolSource } from '../analysis/symbols';
import type { ConfigInsight } from '../analysis/configInsights';
import type { FileContentMeta } from '../analysis/contentReader';
// AI contracts (P4.1a) — type-only: nothing here routes messages or touches
// the ui yet; this file remains the single message-contract source of truth.
import type { AIErrorCode, AIModelInfo, ChatTurn, ProcessingLocation, ProviderKind } from '../ai/types';
import type { AiSharingKind } from '../ai/settings';
import type { VivaAnswer, VivaCategory, VivaDifficulty } from '../ai/vivaPreparation';
// Mock Viva contracts (P5.1) — type-only. The host owns every session; the
// webview renders snapshots and never receives a reference answer for a
// question the student has not answered yet.
import type {
  MockVivaAnswerRecord,
  MockVivaQuestionKind,
  MockVivaQuestionSource,
  MockVivaSessionRecord,
} from '../ai/mockViva';

export interface AnalysisSummary {
  generatedAt: string;
  workspaceName: string;
  totalFiles: number;
  totalSizeBytes?: number;
  limitReached: boolean;
  /** Stable, cheap fingerprint that changes when the project tree changes. */
  fingerprint?: string;
  /**
   * Actual dependency names from the project's package.json (top N).
   * Optional — only present when a package.json was analyzable.
   */
  technologies?: string[];
  languages: Array<{ name: string; files: number; totalBytes: number }>;
  manifests: Array<{ ecosystem: string; relativePath: string }>;
  entryPoints: string[];
  keyFiles: string[];
  /**
   * Explorer data — the complete privacy-filtered file list. Optional so
   * summaries produced before P2.3 (and older cached profiles) stay valid.
   */
  allFiles?: Array<{ relativePath: string; sizeBytes: number }>;
  /** Measured scan counters. Optional — absent in older cached profiles. */
  scan?: ScanStats;
  /** Measured P3.2 content-layer aggregate. Optional — absent before P3.2. */
  content?: ContentSummary;
}

/** Measurable scan counters — every number is actually observed by the walker. */
export interface ScanStats {
  /** Files kept after privacy filtering (equals totalFiles). */
  keptFiles: number;
  /** Directory entries pruned because their name matched ignore rules. */
  ignoredDirs: number;
  /** Discovered files excluded by ignore rules (names, secrets, binaries). */
  ignoredFiles: number;
  /** Discovered files excluded because they exceed the size cap. */
  skippedBySize: number;
  /** Directories NOT explored because they are deeper than the depth cap. Their contents were never discovered, so no file count can exist for them. */
  skippedByDepthDirs: number;
  /** Directories that could not be read (permissions/IO errors). */
  unreadableDirs: number;
  /** Files which vanished or could not be stat'ed between listing and measuring. */
  unreadableFiles: number;
  /** Traversal stopped because the kept-file cap was reached. */
  fileCapReached: boolean;
  /** The walk refused to enter at least one directory due to depth. */
  depthLimitReached: boolean;
}

export interface AnalysisError {
  message: string;
}

/**
 * Measured aggregate of the P3.2 content-layer pass. Counts only — no file
 * content, no symbol lists (they live in the persisted profile only).
 * Optional so summaries produced before P3.2 stay valid.
 */
export interface ContentSummary {
  /** Selection plan size actually passed to the reader. */
  filesPlanned: number;
  filesRead: number;
  filesUnreadable: number;
  filesExcluded: number;
  filesSkippedBudget: number;
  filesSkippedCancellation: number;
  truncatedFiles: number;
  budgetChars: number;
  totalCharsRead: number;
  /** Symbol extraction outcome per source kind. */
  symbolFilesProvider: number;
  symbolFilesFallback: number;
  symbolFilesUnsupported: number;
  totalSymbols: number;
  /** Import scan outcome. */
  importFilesScanned: number;
  importEdgesLocal: number;
  importEdgesPackage: number;
  importEdgesUnresolved: number;
  importsTruncated: boolean;
  /** Config insight outcome. */
  configFiles: number;
}

export type HostToWebviewMessage =
  | { type: 'hello'; payload?: { version: string } }
  | { type: 'analysisStarted' }
  | { type: 'analysis'; payload: AnalysisSummary }
  | { type: 'fileInsights'; payload: FileInsightsPayload }
  | { type: 'aiProviders'; payload: AiProvidersPayload }
  | { type: 'aiStarted'; payload: AiStartedPayload }
  | { type: 'aiChunk'; payload: AiChunkPayload }
  | { type: 'aiDone'; payload: AiDonePayload }
  | { type: 'aiError'; payload: AiErrorPayload }
  | { type: 'vivaPreparation'; payload: VivaPreparationSnapshot }
  | { type: 'vivaPreparationError'; payload: VivaPreparationErrorPayload }
  // Mock Viva (P5.1): snapshot-driven, reference answers gated host-side.
  | { type: 'mockVivaSnapshot'; payload: MockVivaSnapshot }
  | { type: 'mockVivaEvaluationStarted'; payload: MockVivaEvaluationStartedPayload }
  | { type: 'mockVivaEvaluationError'; payload: MockVivaEvaluationErrorPayload }
  | { type: 'mockVivaCompleted'; payload: MockVivaCompletedPayload }
  | { type: 'mockVivaHistory'; payload: MockVivaHistoryPayload }
  | { type: 'mockVivaCleared' }
  | { type: 'mockVivaError'; payload: MockVivaErrorPayload }
  | { type: 'error'; payload: AnalysisError };

// ---------------------------------------------------------------------------
// AI message contracts (P4.1a) — ROUTED LIVE since P4.2.
//
// Every AI exchange is keyed by a host-generated `session` id so the webview
// can render concurrent attempts safely and cancellation stays unambiguous.
// These payloads mirror the AIStreamEvent/AIProvider contracts but carry
// only JSON-serializable data across the webview boundary.
//
// P4.2 additions are strictly ADDITIVE (existing shapes untouched):
// - `aiAskRequested` gained the optional `history` field (webview-side
//   conversation, sent as raw turns so the host converts nothing twice);
// - `aiSelectModel` lets the student pick a DISCOVERED model — the host
//   writes the existing `vivaMate.model` setting (no parallel state).
// ---------------------------------------------------------------------------

/** One provider row for the Assistant's availability list. */
export interface AiProviderStatus {
  kind: ProviderKind;
  /** True when discovery/calls may be attempted with current settings. */
  configured: boolean;
  /** One honest unavailability line, absent when the provider looks usable. */
  note?: string;
  models: AiModelSummary[];
}

/** JSON-serializable slice of `AIModelInfo` (no machinery crosses the wire). */
export interface AiModelSummary {
  id: string;
  label: string;
  provider: ProviderKind;
  /** Drives the LOCAL/REMOTE badge — never guessed on the webview side. */
  processing: ProcessingLocation;
  maxInputTokens?: number;
  isDefault?: boolean;
}

export interface AiProvidersPayload {
  providers: AiProviderStatus[];
  /**
   * The provider the NEXT ask will actually use — the resolved
   * `vivaMate.provider` setting. The UI must render THIS, never "the first
   * configured provider": with the default `vscode-lm` + remote off, Ollama
   * is configured (valid URL) but NOT selected, and showing it as active was
   * exactly how the Assistant appeared to use Ollama while every ask failed
   * against the VS Code Language Model provider.
   */
  selectedProvider: ProviderKind;
  /** Configured model id for the selected provider ('' = provider default). */
  selectedModel: string;
  /**
   * Set when the configured provider is declared-but-deferred
   * (`openai-compatible`) — the UI must say so, not pretend it works.
   */
  deferredProvider?: string;
  /** Sharing mode that WILL be applied to the next ask (validated value). */
  sharing: AiSharingKind;
  /** May the next ask reach a provider that processes data remotely? */
  aiAllowRemote: boolean;
}

export interface AiStartedPayload {
  session: string;
  /** Which provider/model actually answered the request. */
  provider: ProviderKind;
  modelLabel: string;
  modelId: string;
  processing: ProcessingLocation;
  /**
   * Measured "what was shared with the model" — rendered to the student.
   * `mode` is the sharing kind actually applied for this session.
   */
  contextShared: {
    mode: AiSharingKind;
    /** Number of source-file excerpts included (0 in all but `relevant-files`). */
    filesIncluded: number;
    /** Total characters of shared context (structure + excerpts). */
    charsIncluded: number;
  };
}

/** Streaming delta — chunk cadence is decided by the host (batched). */
export interface AiChunkPayload {
  session: string;
  text: string;
}

export interface AiDonePayload {
  session: string;
  charsOut: number;
  elapsedMs: number;
  /** Model id actually used (may differ from the configured one on fallback). */
  model: string;
}

export interface AiErrorPayload {
  session: string;
  /** Machine code — the webview maps it to honest copy, never guesses. */
  code: AIErrorCode;
  message: string;
}

// ---------------------------------------------------------------------------
// Viva preparation contracts (P4.3)
//
// The snapshot is a HOST-VALIDATED structure: ids are assigned by the host
// (`src/ai/vivaPreparation.ts` trust boundary), the model's raw output never
// crosses the wire. Progress marks (`preparedIds`) persist in the host store;
// regeneration replaces the snapshot and resets them (UI confirms first).
// ---------------------------------------------------------------------------

export interface VivaPreparationSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  /** Which provider/model produced this set — displayed, never hidden. */
  provider: ProviderKind;
  modelLabel: string;
  /** Privacy posture at generation time, for the honest status line. */
  sharing: AiSharingKind;
  aiAllowRemote: boolean;
  categories: VivaCategory[];
  /** Question ids the student marked prepared (subset of the question ids). */
  preparedIds: string[];
}

export interface VivaPreparationErrorPayload {
  /** Machine code — including `cancelled` from a stopped generation. */
  code: AIErrorCode;
  message: string;
}

// ---------------------------------------------------------------------------
// Mock Viva contracts (P5.1)
//
// The host owns the ONE active session. Snapshots are the only state the UI
// renders, and they are privacy-shaped:
// - the current (unanswered) question NEVER carries its reference answer;
// - reference answers appear only on ANSWERED questions, flagged verified or
//   unverified (a `needsVerification` reference is a hypothesis, not a key);
// - history is summary-only (no answer text, no reference answers);
// - `evaluationContext` states exactly what was shared with the provider, so
//   the UI can distinguish "evaluated without workspace context" (`none`)
//   from "evaluated with approved project context".
// ---------------------------------------------------------------------------

/** One question as the UI may see it — no reference answer. */
export interface MockVivaQuestionView {
  id: string;
  categoryTitle: string;
  question: string;
  difficulty: VivaDifficulty;
  kind: MockVivaQuestionKind;
  sourceQuestionId?: string;
  /** TRUE when the preparation could not ground the reference answer. */
  needsVerification: boolean;
}

/** What was actually shared with the provider for one evaluation. */
export interface MockVivaEvaluationContext {
  /** Sharing mode applied to this evaluation. */
  mode: AiSharingKind;
  /** Source-file excerpts included (0 outside `relevant-files`). */
  filesIncluded: number;
  /** Characters of approved context included. */
  charsIncluded: number;
  /** TRUE when NO project content was shared (`none` mode). */
  ungrounded: boolean;
}

/** One ANSWERED question, with its revealed reference answer. */
export interface MockVivaAnswerView {
  record: MockVivaAnswerRecord;
  /** Present only because the student already answered this question. */
  referenceAnswer?: VivaAnswer;
  /** FALSE when the source question was `needsVerification`. */
  referenceVerified?: boolean;
  /** What this specific evaluation shared (absent after a host restart). */
  evaluationContext?: MockVivaEvaluationContext;
}

export interface MockVivaSnapshot {
  schemaVersion: 1;
  sessionId: string;
  startedAt: string;
  preparationGeneratedAt: string;
  questionSource: MockVivaQuestionSource;
  provider: ProviderKind;
  modelLabel: string;
  sharing: AiSharingKind;
  aiAllowRemote: boolean;
  current: MockVivaQuestionView;
  answered: MockVivaAnswerView[];
  remaining: number;
  canContinue: boolean;
  /** TRUE while an evaluation for the current question is in flight. */
  evaluating: boolean;
  /** Correlates `mockVivaEvaluationStarted` / `mockVivaEvaluationError`. */
  attemptId?: string;
}

export interface MockVivaEvaluationStartedPayload {
  attemptId: string;
  questionId: string;
}

export interface MockVivaEvaluationErrorPayload {
  attemptId: string;
  questionId: string;
  /** `cancelled` covers explicit cancel and superseded collections. */
  code: AIErrorCode;
  message: string;
}

export interface MockVivaCompletedPayload {
  record: MockVivaSessionRecord;
  /** FALSE → completed and shown, but not written (honest warning). */
  saved: boolean;
  saveWarning?: string;
}

/** Summary-only history row — no answer text, no reference answers. */
export interface MockVivaHistorySummary {
  sessionId: string;
  startedAt: string;
  finishedAt: string;
  answered: number;
  averageScore: number;
  percent: number;
  provider: ProviderKind;
  questionSource: MockVivaQuestionSource;
}

export interface MockVivaHistoryPayload {
  sessions: MockVivaHistorySummary[];
}

export type MockVivaErrorScope =
  | 'start'
  | 'evaluation'
  | 'advance'
  | 'complete'
  | 'history'
  | 'session';

/** Domain codes beyond the AI taxonomy (e.g. no preparation to start from). */
export type MockVivaErrorCode =
  | AIErrorCode
  | 'noPreparation'
  | 'noQuestions'
  | 'busy'
  | 'notActive'
  | 'unanswered';

export interface MockVivaErrorPayload {
  scope: MockVivaErrorScope;
  code: MockVivaErrorCode;
  message: string;
}

/**
 * Per-file insight slice, built by the host from the persisted profile when
 * the user selects a file in the Explorer. Every questionable case is an
 * explicit flag — the UI never has to guess.
 */
export interface FileInsightsPayload {
  relativePath: string;
  /** False for profiles produced before P3.2 — UI shows "re-run analysis". */
  hasContentLayer: boolean;
  /** False when the path is not in the profile's kept-file list at all. */
  onRecord: boolean;
  /** True when the content pass actually planned/read this file. */
  selectedForAnalysis: boolean;
  /** Measured read metadata (present when the file went through the reader). */
  readMeta?: FileContentMeta;
  /** Symbol extraction result — absent when the file was never analyzed. */
  symbols?: {
    source: SymbolSource;
    truncated?: boolean;
    entries: SymbolInfo[];
  };
  /** Outgoing import edges for this file — absent without a content layer. */
  imports?: {
    entries: Array<{ kind: ImportKind; spec: string; to?: string }>;
    /** Files whose resolved imports point AT this file. */
    incoming: string[];
  };
  /** True when the ORIGINAL import scan hit its caps (edges may be missing). */
  importsTruncated?: boolean;
  /** Structural configuration insights — absent when not a config file. */
  config?: ConfigInsight;
}

export type WebviewToHostMessage =
  | { type: 'ready' }
  | { type: 'analyzeRequested' }
  | { type: 'webviewLoaded' }
  | { type: 'openFile'; payload: { path: string } }
  | { type: 'fileInsightsRequested'; payload: { path: string } }
  // AI flows (routing arrived with P4.2):
  /** Refresh the provider/model availability panel. */
  | { type: 'aiProvidersRequested' }
  /** `history` = the conversation so far (session memory lives in the
   *  webview; the host never persists it). The host builds ONE request. */
  | { type: 'aiAskRequested'; payload: { question: string; history?: readonly ChatTurn[] } }
  | { type: 'aiCancelRequested'; payload?: { session?: string } }
  /** Student picked a DISCOVERED model → the host writes `vivaMate.model`
   *  (empty id resets the setting to its default). */
  | { type: 'aiSelectModel'; payload: { provider: ProviderKind; modelId: string } }
  // Viva preparation (P4.3):
  /** Generate/regenerate — the webview confirms destructive regeneration. */
  | { type: 'vivaGenerateRequested' }
  /** Progress marks persist via the host store; the UI updates optimistically. */
  | { type: 'vivaSetPrepared'; payload: { questionId: string; prepared: boolean } }
  // Mock Viva (P5.1):
  /** Start a session from the persisted preparation (prepared questions first). */
  | { type: 'mockVivaStartRequested'; payload?: { preparedOnly?: boolean } }
  /** Re-sync the active snapshot (webview reload / tab return). */
  | { type: 'mockVivaSnapshotRequested' }
  /** Submit an answer for the CURRENT question; the host keeps it for retry. */
  | { type: 'mockVivaAnswerSubmitted'; payload: { questionId: string; answer: string } }
  /** Retry the last failed/cancelled evaluation without re-typing the answer. */
  | { type: 'mockVivaRetryEvaluation'; payload: { questionId: string } }
  /** Cancel the in-flight evaluation; the submitted answer is preserved. */
  | { type: 'mockVivaCancelEvaluation' }
  | { type: 'mockVivaAdvanceRequested' }
  /** End early: answered sessions are saved, an unanswered one is discarded. */
  | { type: 'mockVivaEndRequested' }
  | { type: 'mockVivaHistoryRequested' }
  /** Delete the persisted completed-session history. */
  | { type: 'mockVivaClearHistoryRequested' };
