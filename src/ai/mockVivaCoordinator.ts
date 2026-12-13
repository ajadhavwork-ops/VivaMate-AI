/**
 * Mock Viva coordinator (P5.1 Step 3).
 *
 * Owns the ONE active Mock Viva session and every transition around it:
 * start → answer → evaluate → advance → complete, plus history. Pure and
 * `vscode`-free: AI collection, persistence, messaging, the clock and ids are
 * all injected, so the whole orchestration is unit-testable with fakes.
 *
 * The domain engine (`mockViva.ts`) stays the trust boundary: this module never
 * validates model output itself — `parseMockVivaEvaluation` does — and never
 * invents session numbers — `summarizeMockViva`/`toMockVivaRecord` do.
 *
 * Cancellation model (matches `AiService`, which is globally single-flight):
 * - an attempt is identified by an id; a result is applied only while it is
 *   still THE current attempt, for the same session AND the same question, and
 *   only when that question is still unanswered;
 * - `abandoned` means another AI action superseded the collection. The answer
 *   is preserved and reported as a retryable `cancelled`, never as success;
 * - `failed`/malformed output also preserve the answer for `retryEvaluation`;
 * - a duplicate/stale submission can never record a second answer.
 */
import {
  MOCK_VIVA_LIMITS,
  advanceMockViva,
  applyMockVivaEvaluation,
  createMockVivaSession,
  parseMockVivaEvaluation,
  toMockVivaRecord,
  type MockVivaRuntimeMeta,
  type MockVivaSessionRecord,
  type MockVivaSessionState,
} from './mockViva';
import { buildMockVivaEvaluationPrompt, referenceAnswerAllowed } from './mockVivaPrompt';
import {
  toMockVivaHistorySummaries,
  toMockVivaSnapshot,
} from './mockVivaSnapshot';
import type { AiCollectOutcome } from './aiService';
import type { AIErrorCode } from './types';
import type { AiSharingKind } from './settings';
import type { VivaPreparation } from './vivaPreparation';
import type {
  HostToWebviewMessage,
  MockVivaErrorCode,
  MockVivaErrorScope,
  MockVivaEvaluationContext,
  MockVivaSnapshot,
  VivaPreparationSnapshot,
} from '../ui/messages';

/** Mirrors `MockVivaStoreFs`'s failure shape without importing the store. */
export type MockVivaSaveOutcome =
  | { ok: true }
  | { ok: false; code: string; message: string };

/** Everything the coordinator needs from the extension host. */
export interface MockVivaCoordinatorDeps {
  /** `AiService.collect` — the ONLY AI path (approved context + single-flight). */
  collect(
    question: string,
    options: { systemSuffix?: string; userTurn?: string }
  ): Promise<AiCollectOutcome>;
  /** `AiService.cancel` — stops the in-flight collection, if any. */
  cancelActiveCollection?(): void;
  /** Forwards a typed message to the webview. */
  emit(message: HostToWebviewMessage): void | Promise<void>;
  nextAttemptId(): string;
  nextSessionId(): string;
  now(): string;
  loadPreparation(): Promise<VivaPreparationSnapshot | undefined>;
  saveSession(record: MockVivaSessionRecord): Promise<MockVivaSaveOutcome>;
  loadHistory(): Promise<readonly MockVivaSessionRecord[]>;
  clearHistory(): Promise<void>;
  /** Resolved runtime posture for THIS action (settings + provider). */
  resolveRuntimeMeta(): MockVivaRuntimeMeta;
}

interface ActiveAttempt {
  id: string;
  sessionId: string;
  questionId: string;
  /** The student's submitted answer, preserved across failures for retry. */
  answer: string;
  inFlight: boolean;
}

/** Bounds the submitted answer exactly as the domain will store it. */
function boundedAnswer(answer: unknown): string {
  if (typeof answer !== 'string') return '';
  const text = answer.trim();
  return text.length > MOCK_VIVA_LIMITS.answerChars
    ? text.slice(0, MOCK_VIVA_LIMITS.answerChars)
    : text;
}

function toEvaluationContext(
  shared: { mode: AiSharingKind; filesIncluded: number; charsIncluded: number }
): MockVivaEvaluationContext {
  return {
    mode: shared.mode,
    filesIncluded: shared.filesIncluded,
    charsIncluded: shared.charsIncluded,
    ungrounded: shared.mode === 'none',
  };
}

export class MockVivaCoordinator {
  private readonly deps: MockVivaCoordinatorDeps;
  private active?: MockVivaSessionState;
  private attempt?: ActiveAttempt;
  /** Per-question disclosure, kept for the lifetime of the active session. */
  private readonly contexts = new Map<string, MockVivaEvaluationContext>();
  private disposed = false;

  constructor(deps: MockVivaCoordinatorDeps) {
    this.deps = deps;
  }

  /** TRUE while one session exists (answered or not). */
  get hasActiveSession(): boolean {
    return this.active !== undefined;
  }

  /** TRUE while an evaluation is actually in flight. */
  get isEvaluating(): boolean {
    return this.attempt?.inFlight === true;
  }

  // -------------------------------------------------------------------------
  // Session lifecycle
  // -------------------------------------------------------------------------

  /**
   * Starts a session from the persisted preparation. `preparedOnly === false`
   * deliberately uses every prepared question instead of the marked set; the
   * domain still falls back to all questions when the marked set is unusable.
   */
  async start(options?: { preparedOnly?: boolean }): Promise<void> {
    if (this.disposed) return;
    if (this.active !== undefined) {
      await this.fail(
        'start',
        'busy',
        'A mock viva session is already active — end it before starting another.'
      );
      return;
    }

    let snapshot: VivaPreparationSnapshot | undefined;
    try {
      snapshot = await this.deps.loadPreparation();
    } catch {
      await this.fail(
        'start',
        'noPreparation',
        'The saved viva preparation could not be read.'
      );
      return;
    }
    if (snapshot === undefined) {
      await this.fail(
        'start',
        'noPreparation',
        'Generate a viva preparation before starting a mock viva.'
      );
      return;
    }

    // Only the validated fields are copied — nothing else from the store.
    const preparation: VivaPreparation = {
      schemaVersion: 1,
      generatedAt: snapshot.generatedAt,
      categories: snapshot.categories,
    };
    const preparedIds =
      options?.preparedOnly === false ? [] : (snapshot.preparedIds ?? []);

    let runtime: MockVivaRuntimeMeta;
    try {
      runtime = this.deps.resolveRuntimeMeta();
    } catch {
      await this.fail(
        'start',
        'unknown',
        'The AI settings could not be resolved — check the VivaMate AI settings.'
      );
      return;
    }

    let created: ReturnType<typeof createMockVivaSession>;
    try {
      created = createMockVivaSession({
        sessionId: this.deps.nextSessionId(),
        startedAt: this.deps.now(),
        preparation,
        preparedIds,
        runtime,
      });
    } catch {
      await this.fail(
        'start',
        'unknown',
        'The mock viva session could not be created from the saved preparation.'
      );
      return;
    }
    if (!created.ok) {
      await this.fail('start', created.code, created.message);
      return;
    }

    this.active = created.state;
    this.attempt = undefined;
    this.contexts.clear();
    await this.pushSnapshot();
  }

  /**
   * Accepts an answer for the CURRENT question and evaluates it. Duplicate
   * submissions are harmless: an in-flight evaluation reports `busy`, and an
   * already-answered question just re-pushes the snapshot.
   */
  async submitAnswer(questionId: string, answer: unknown): Promise<void> {
    if (this.disposed) return;
    const state = this.active;
    if (state === undefined) {
      await this.fail(
        'session',
        'notActive',
        'There is no active mock viva session.'
      );
      return;
    }
    if (state.current.id !== questionId) {
      await this.fail(
        'evaluation',
        'notActive',
        'That question is no longer the current one — reload the panel.'
      );
      return;
    }
    if (state.answers.some((record) => record.questionId === questionId)) {
      // Already evaluated: never record a second answer.
      await this.pushSnapshot();
      return;
    }
    if (this.attempt?.inFlight === true) {
      await this.fail(
        'evaluation',
        'busy',
        'An evaluation is already running for this answer.'
      );
      return;
    }

    const attempt: ActiveAttempt = {
      id: this.deps.nextAttemptId(),
      sessionId: state.sessionId,
      questionId,
      answer: boundedAnswer(answer),
      inFlight: false,
    };
    this.attempt = attempt;
    await this.runEvaluation(attempt);
  }

  /**
   * Retries the preserved answer after a failure/cancellation. The student
   * never has to re-type anything.
   */
  async retryEvaluation(questionId: string): Promise<void> {
    if (this.disposed) return;
    const state = this.active;
    const attempt = this.attempt;
    if (state === undefined) {
      await this.fail(
        'evaluation',
        'notActive',
        'There is no active mock viva session.'
      );
      return;
    }
    if (
      attempt === undefined ||
      attempt.questionId !== questionId ||
      attempt.sessionId !== state.sessionId
    ) {
      await this.fail(
        'evaluation',
        'notActive',
        'There is no saved answer to retry for this question.'
      );
      return;
    }
    if (attempt.inFlight) {
      await this.fail(
        'evaluation',
        'busy',
        'An evaluation is already running for this answer.'
      );
      return;
    }
    if (state.current.id !== questionId) {
      await this.fail(
        'evaluation',
        'notActive',
        'That question is no longer the current one.'
      );
      return;
    }
    if (state.answers.some((record) => record.questionId === questionId)) {
      this.attempt = undefined;
      await this.pushSnapshot();
      return;
    }
    await this.runEvaluation(attempt);
  }

  /** Stops the in-flight collection; the answer stays preserved for retry. */
  cancelEvaluation(): void {
    if (!this.isEvaluating) return;
    this.deps.cancelActiveCollection?.();
  }

  /** Moves to the next question, or completes the session. */
  async advance(): Promise<void> {
    if (this.disposed) return;
    const state = this.active;
    if (state === undefined) {
      await this.fail(
        'session',
        'notActive',
        'There is no active mock viva session.'
      );
      return;
    }
    if (this.attempt?.inFlight === true) {
      await this.fail(
        'advance',
        'busy',
        'Wait for the current evaluation to finish before continuing.'
      );
      return;
    }
    const answered = state.answers.some(
      (record) => record.questionId === state.current.id
    );
    if (!answered) {
      await this.fail(
        'advance',
        'unanswered',
        'Answer the current question before continuing.'
      );
      return;
    }

    const next = advanceMockViva(state);
    if (next === undefined) {
      await this.complete();
      return;
    }
    this.active = next;
    this.attempt = undefined;
    await this.pushSnapshot();
  }

  /**
   * Ends the session early. Answered sessions are completed (and saved); a
   * session with no answers is discarded so no empty record is persisted.
   */
  async end(): Promise<void> {
    if (this.disposed) return;
    const state = this.active;
    if (state === undefined) {
      await this.emit({ type: 'mockVivaCleared' });
      return;
    }
    if (this.attempt?.inFlight === true) {
      await this.fail(
        'session',
        'busy',
        'Wait for the current evaluation to finish, then end the session.'
      );
      return;
    }
    if (state.answers.length === 0) {
      this.reset();
      await this.emit({ type: 'mockVivaCleared' });
      return;
    }
    await this.complete();
  }

  // -------------------------------------------------------------------------
  // Snapshot / history
  // -------------------------------------------------------------------------

  /** Pushes the active snapshot when one exists; silent otherwise. */
  async pushSnapshot(): Promise<void> {
    const state = this.active;
    if (state === undefined) return;
    const snapshot: MockVivaSnapshot = toMockVivaSnapshot(state, {
      evaluating: this.isEvaluating,
      ...(this.attempt !== undefined ? { attemptId: this.attempt.id } : {}),
      contexts: this.contexts,
    });
    await this.emit({ type: 'mockVivaSnapshot', payload: snapshot });
  }

  /**
   * Explicit re-sync request: answers even when no session exists, so a stale
   * webview can reset to the idle state instead of showing a phantom session.
   */
  async requestSnapshot(): Promise<void> {
    if (this.active === undefined) {
      await this.emit({ type: 'mockVivaCleared' });
      return;
    }
    await this.pushSnapshot();
  }

  /** Loads and pushes the summary-only history (newest first). */
  async pushHistory(): Promise<void> {
    if (this.disposed) return;
    let records: readonly MockVivaSessionRecord[];
    try {
      records = await this.deps.loadHistory();
    } catch {
      await this.fail('history', 'unknown', 'Mock viva history could not be loaded.');
      return;
    }
    await this.emit({
      type: 'mockVivaHistory',
      payload: { sessions: toMockVivaHistorySummaries(records) },
    });
  }

  /** Clears the persisted history, then re-pushes the (now empty) list. */
  async clearHistory(): Promise<void> {
    if (this.disposed) return;
    try {
      await this.deps.clearHistory();
    } catch {
      await this.fail('history', 'unknown', 'Mock viva history could not be cleared.');
      return;
    }
    await this.pushHistory();
  }

  /** Extension-host teardown: stop accepting outcomes and drop live work. */
  dispose(): void {
    this.disposed = true;
    this.attempt = undefined;
    this.active = undefined;
    this.contexts.clear();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async runEvaluation(attempt: ActiveAttempt): Promise<void> {
    const state = this.active;
    if (
      state === undefined ||
      state.sessionId !== attempt.sessionId ||
      state.current.id !== attempt.questionId
    ) {
      if (this.attempt === attempt) this.attempt = undefined;
      return;
    }

    let runtime: MockVivaRuntimeMeta;
    try {
      runtime = this.deps.resolveRuntimeMeta();
    } catch {
      await this.fail(
        'evaluation',
        'unknown',
        'The AI settings could not be resolved — check the VivaMate AI settings.'
      );
      return;
    }

    const current = state.current;
    const prompt = buildMockVivaEvaluationPrompt({
      categoryTitle: current.categoryTitle,
      difficulty: current.difficulty,
      question: current.question,
      answer: attempt.answer,
      ...(current.referenceAnswer !== undefined
        ? { referenceAnswer: current.referenceAnswer }
        : {}),
      includeReference: referenceAnswerAllowed(runtime.sharing),
      referenceVerified: !current.needsVerification,
    });

    attempt.inFlight = true;
    await this.emit({
      type: 'mockVivaEvaluationStarted',
      payload: { attemptId: attempt.id, questionId: attempt.questionId },
    });

    let outcome: AiCollectOutcome;
    try {
      outcome = await this.deps.collect(current.question, {
        systemSuffix: prompt.systemSuffix,
        userTurn: prompt.userTurn,
      });
    } catch {
      outcome = {
        status: 'failed',
        code: 'unknown',
        message: 'The evaluation request failed unexpectedly.',
      };
    }

    attempt.inFlight = false;
    if (this.disposed) return;
    // A newer attempt/session replaced this one: never attach stale results.
    if (this.attempt !== attempt) return;

    if (outcome.status === 'abandoned') {
      // AiService is globally single-flight: another AI action superseded us.
      await this.failEvaluation(
        attempt,
        'cancelled',
        'The evaluation was superseded by another AI action. Your answer is saved — retry when ready.'
      );
      return;
    }
    if (outcome.status === 'failed') {
      await this.failEvaluation(
        attempt,
        outcome.code,
        outcome.code === 'cancelled'
          ? 'Evaluation cancelled. Your answer is saved — retry when ready.'
          : outcome.message
      );
      return;
    }

    const parsed = parseMockVivaEvaluation(outcome.text);
    if (!parsed.ok) {
      await this.failEvaluation(
        attempt,
        'badResponse',
        `The model response could not be used as an evaluation — ${parsed.reason}`
      );
      return;
    }

    // Re-check EVERYTHING after the await: the session may have moved on.
    const latest = this.active;
    if (
      latest === undefined ||
      latest.sessionId !== attempt.sessionId ||
      latest.current.id !== attempt.questionId ||
      latest.answers.some((record) => record.questionId === attempt.questionId)
    ) {
      this.attempt = undefined;
      await this.pushSnapshot();
      return;
    }

    const next = applyMockVivaEvaluation({
      state: latest,
      answer: attempt.answer,
      evaluation: parsed.evaluation,
      answeredAt: this.deps.now(),
      runtime: {
        provider: outcome.info.provider,
        modelLabel: outcome.info.modelLabel,
        sharing: outcome.info.sharing,
        aiAllowRemote: outcome.info.aiAllowRemote,
      },
    });

    this.attempt = undefined;
    if (next === latest) {
      // Domain refused the record (already answered) — never duplicate it.
      await this.pushSnapshot();
      return;
    }

    this.active = next;
    this.contexts.set(
      attempt.questionId,
      toEvaluationContext(outcome.info.contextShared)
    );
    await this.pushSnapshot();
  }

  /** Builds, persists and reports the completed record. */
  private async complete(): Promise<void> {
    const state = this.active;
    if (state === undefined) {
      await this.emit({ type: 'mockVivaCleared' });
      return;
    }
    const record = toMockVivaRecord(state, this.deps.now());
    this.reset();

    let result: MockVivaSaveOutcome;
    try {
      result = await this.deps.saveSession(record);
    } catch {
      result = {
        ok: false,
        code: 'writeFailed',
        message:
          'The completed mock viva was not saved because workspace storage could not be written.',
      };
    }

    await this.emit({
      type: 'mockVivaCompleted',
      payload: result.ok
        ? { record, saved: true }
        : { record, saved: false, saveWarning: result.message },
    });
  }

  private reset(): void {
    this.active = undefined;
    this.attempt = undefined;
    this.contexts.clear();
  }

  private async fail(
    scope: MockVivaErrorScope,
    code: MockVivaErrorCode,
    message: string
  ): Promise<void> {
    await this.emit({ type: 'mockVivaError', payload: { scope, code, message } });
  }

  /**
   * Evaluation failures carry the attempt id, so a late failure can never be
   * mistaken for the outcome of a newer attempt/question.
   */
  private async failEvaluation(
    attempt: ActiveAttempt,
    code: AIErrorCode,
    message: string
  ): Promise<void> {
    await this.emit({
      type: 'mockVivaEvaluationError',
      payload: {
        attemptId: attempt.id,
        questionId: attempt.questionId,
        code,
        message,
      },
    });
  }

  private async emit(message: HostToWebviewMessage): Promise<void> {
    if (this.disposed) return;
    try {
      await this.deps.emit(message);
    } catch {
      // The webview may be gone; in-memory session state still advances and
      // the next webviewLoaded snapshot re-syncs the UI.
    }
  }
}
