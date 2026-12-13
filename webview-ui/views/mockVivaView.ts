/**
 * Mock Viva tab (P5.1 Step 4) — the functional rehearsal interface.
 *
 * Rules (identical to the Assistant and Prep views):
 * - NO file/network access here: every action is a JSON message, every piece
 *   of session state arrives in a host snapshot.
 * - All dynamic text renders via `textContent` (`el`), never as markup.
 * - The host owns the session. This view owns exactly one thing: the answer
 *   draft, which is deliberately preserved across evaluation, failure, cancel
 *   and retry.
 * - Reference answers are rendered ONLY when the host put one on an ANSWERED
 *   question. The current question never carries one, and this view has no
 *   way to ask for it.
 * - Scores, summaries and history rows come from the host; nothing here
 *   recalculates domain results.
 */
import { el } from '../dom';
import { iconElement } from '../icons';
import { MOCK_VIVA_LIMITS } from '../../src/ai/mockViva';
import { providerKindLabel } from '../utils/aiProvidersView';
import {
  DIFFICULTY_LABELS,
  QUESTION_SOURCE_LABELS,
  canAdvance,
  canCancel,
  canEnd,
  canRetry,
  canSubmitAnswer,
  createMockVivaState,
  currentAnswerView,
  evaluationContextBadge,
  evaluationContextText,
  formatDuration,
  formatSessionDate,
  hasPreservedAnswer,
  historyRowModel,
  pendingContextText,
  percentText,
  privacyText,
  questionProgress,
  reduceMockVivaState,
  scoreText,
  type MockVivaUiState,
} from '../utils/mockVivaState';
import type {
  MockVivaAnswerView,
  MockVivaCompletedPayload,
  MockVivaErrorPayload,
  MockVivaEvaluationErrorPayload,
  MockVivaEvaluationStartedPayload,
  MockVivaHistoryPayload,
  MockVivaSnapshot,
} from '../../src/ui/messages';
import type { VivaAnswer } from '../../src/ai/vivaPreparation';

/** What the view needs from the host message bus. */
export interface MockVivaCallbacks {
  start(): void;
  requestSnapshot(): void;
  submitAnswer(questionId: string, answer: string): void;
  retryEvaluation(questionId: string): void;
  cancelEvaluation(): void;
  advance(): void;
  end(): void;
  requestHistory(): void;
  clearHistory(): void;
}

/** Reference-answer part, omitted when the host value is absent. */
function referencePart(title: string, text: string | undefined): HTMLElement | undefined {
  if (text === undefined || text.trim() === '') return undefined;
  return el('div', {
    className: 'vm-mock-ref-part',
    children: [
      el('h4', { className: 'vm-mock-ref-title', text: title }),
      el('p', { className: 'vm-mock-ref-text', text }),
    ],
  });
}

function bulletList(items: readonly string[]): HTMLElement | undefined {
  if (items.length === 0) return undefined;
  const list = el('ul', { className: 'vm-mock-list' });
  for (const item of items) list.appendChild(el('li', { text: item }));
  return list;
}

export class MockVivaView {
  private readonly callbacks: MockVivaCallbacks;
  private readonly root: HTMLElement;

  private state: MockVivaUiState = createMockVivaState();

  // --- shell ---------------------------------------------------------------
  private readonly welcomeSection: HTMLDivElement;
  private readonly questionSection: HTMLDivElement;
  private readonly completedSection: HTMLDivElement;

  // --- welcome -------------------------------------------------------------
  private readonly startBtn: HTMLButtonElement;
  private readonly welcomeError: HTMLDivElement;
  private readonly historySection: HTMLElement;

  // --- question ------------------------------------------------------------
  private readonly progressLine: HTMLDivElement;
  private readonly badgeRow: HTMLDivElement;
  private readonly questionText: HTMLParagraphElement;
  private readonly contextLine: HTMLParagraphElement;
  private readonly providerLine: HTMLParagraphElement;
  private readonly textarea: HTMLTextAreaElement;
  private readonly counter: HTMLSpanElement;
  private readonly submitBtn: HTMLButtonElement;
  private readonly advanceBtn: HTMLButtonElement;
  private readonly endBtn: HTMLButtonElement;
  private readonly endConfirm: HTMLDivElement;
  private readonly statusRegion: HTMLDivElement;
  private readonly cancelBtn: HTMLButtonElement;
  private readonly noticeRegion: HTMLDivElement;
  private readonly retryBtn: HTMLButtonElement;
  private readonly errorRegion: HTMLDivElement;
  private readonly dismissErrorBtn: HTMLButtonElement;
  private readonly feedbackRegion: HTMLDivElement;

  // --- completed -----------------------------------------------------------
  private readonly completedRegion: HTMLDivElement;

  // --- transient UI flags (never session data) -----------------------------
  private endArmed = false;
  private historyArmed = false;

  constructor(root: HTMLElement, callbacks: MockVivaCallbacks) {
    this.root = root;
    this.callbacks = callbacks;

    // --- header ------------------------------------------------------------
    const strip = el('div', { className: 'vm-mock-strip' });
    strip.appendChild(
      el('div', { className: 'vm-empty-icon', children: [iconElement('mic')] })
    );
    const stripText = el('div', { className: 'vm-mock-strip-text' });
    stripText.appendChild(el('h2', { className: 'vm-mock-title', text: 'Mock Viva' }));
    stripText.appendChild(
      el('p', {
        className: 'vm-mock-hint',
        text: 'A realistic question-by-question rehearsal. Answer in your own words, get examiner feedback, and work through follow-up questions. Questions come from your Viva Preparation when available.',
      })
    );
    strip.appendChild(stripText);

    // --- welcome -----------------------------------------------------------
    this.welcomeSection = el('div', { className: 'vm-mock-welcome' });
    this.startBtn = el('button', {
      className: 'vm-btn vm-btn--primary vm-mock-start',
      text: 'Start Mock Viva',
      attrs: {
        type: 'button',
        title: 'Start a session from your saved viva preparation',
      },
    });
    this.startBtn.addEventListener('click', () => this.onStart());
    this.welcomeError = el('div', {
      className: 'vm-mock-error',
      attrs: { role: 'alert' },
    });
    this.historySection = el('section', {
      className: 'vm-mock-history',
      attrs: { 'aria-label': 'Previous mock viva sessions' },
    });
    this.welcomeSection.append(this.startBtn, this.welcomeError, this.historySection);

    // --- active question ---------------------------------------------------
    this.questionSection = el('div', { className: 'vm-mock-question-panel' });
    this.progressLine = el('div', {
      className: 'vm-mock-progress',
      attrs: { 'aria-live': 'polite' },
    });
    this.badgeRow = el('div', { className: 'vm-mock-badges' });
    this.questionText = el('p', { className: 'vm-mock-question-text' });
    this.contextLine = el('p', { className: 'vm-mock-context' });
    this.providerLine = el('p', { className: 'vm-mock-context vm-mock-context--meta' });

    const answerBlock = el('div', { className: 'vm-mock-answer' });
    answerBlock.appendChild(
      el('label', {
        className: 'vm-mock-answer-label',
        text: 'Your answer',
        attrs: { for: 'vm-mock-answer' },
      })
    );
    this.textarea = el('textarea', {
      className: 'vm-mock-textarea',
      attrs: {
        id: 'vm-mock-answer',
        rows: '7',
        maxlength: String(MOCK_VIVA_LIMITS.answerChars),
        'aria-label': 'Your answer to the current question',
        placeholder: 'Explain it the way you would in a real viva…',
      },
    });
    this.textarea.addEventListener('input', () => this.onDraftChanged());
    this.counter = el('span', { className: 'vm-mock-counter' });
    answerBlock.append(this.textarea, this.counter);

    const actions = el('div', { className: 'vm-mock-actions' });
    this.submitBtn = el('button', {
      className: 'vm-btn vm-btn--primary',
      text: 'Submit answer',
      attrs: { type: 'button', title: 'Submit this answer for evaluation' },
    });
    this.submitBtn.addEventListener('click', () => this.onSubmit());
    this.advanceBtn = el('button', {
      className: 'vm-btn vm-btn--primary',
      text: 'Next question',
      attrs: { type: 'button' },
    });
    this.advanceBtn.addEventListener('click', () => this.onAdvance());
    this.endBtn = el('button', {
      className: 'vm-btn vm-btn--ghost',
      text: 'End session',
      attrs: { type: 'button', title: 'End this mock viva session' },
    });
    this.endBtn.addEventListener('click', () => this.onEnd());
    actions.append(this.submitBtn, this.advanceBtn, this.endBtn);

    this.endConfirm = el('div', { className: 'vm-mock-confirm' });

    this.statusRegion = el('div', {
      className: 'vm-mock-status',
      attrs: { role: 'status', 'aria-live': 'polite' },
    });
    this.cancelBtn = el('button', {
      className: 'vm-btn vm-btn--ghost',
      text: 'Cancel evaluation',
      attrs: { type: 'button', title: 'Stop evaluating; your answer is kept' },
    });
    this.cancelBtn.addEventListener('click', () => this.onCancel());

    this.noticeRegion = el('div', { className: 'vm-mock-notice' });
    this.retryBtn = el('button', {
      className: 'vm-btn vm-btn--primary',
      text: 'Retry evaluation',
      attrs: { type: 'button', title: 'Evaluate the saved answer again' },
    });
    this.retryBtn.addEventListener('click', () => this.onRetry());

    this.errorRegion = el('div', {
      className: 'vm-mock-error',
      attrs: { role: 'alert' },
    });
    this.dismissErrorBtn = el('button', {
      className: 'vm-btn vm-btn--ghost',
      text: 'Dismiss',
      attrs: { type: 'button' },
    });
    this.dismissErrorBtn.addEventListener('click', () => this.onDismissError());

    this.feedbackRegion = el('div', {
      className: 'vm-mock-feedback',
      attrs: { 'aria-live': 'polite' },
    });

    this.questionSection.append(
      this.progressLine,
      this.questionText,
      this.badgeRow,
      this.contextLine,
      this.providerLine,
      answerBlock,
      this.statusRegion,
      this.noticeRegion,
      this.errorRegion,
      actions,
      this.endConfirm,
      this.feedbackRegion
    );

    // --- completed ---------------------------------------------------------
    this.completedSection = el('div', { className: 'vm-mock-completed' });
    this.completedRegion = el('div', { className: 'vm-mock-completed-inner' });
    this.completedSection.appendChild(this.completedRegion);

    this.root.replaceChildren(
      strip,
      this.welcomeSection,
      this.questionSection,
      this.completedSection
    );

    this.render();
  }

  // -------------------------------------------------------------------------
  // Host events (called from main.ts)
  // -------------------------------------------------------------------------

  onSnapshot(payload: MockVivaSnapshot): void {
    this.endArmed = false;
    this.update({ type: 'snapshot', snapshot: payload });
  }

  onEvaluationStarted(payload: MockVivaEvaluationStartedPayload): void {
    this.update({ type: 'evaluationStarted', payload });
  }

  onEvaluationError(payload: MockVivaEvaluationErrorPayload): void {
    this.update({ type: 'evaluationError', payload });
  }

  onCompleted(payload: MockVivaCompletedPayload): void {
    this.endArmed = false;
    this.update({ type: 'completed', payload });
  }

  onHistory(payload: MockVivaHistoryPayload): void {
    this.update({ type: 'history', sessions: payload.sessions });
  }

  onCleared(): void {
    this.endArmed = false;
    this.update({ type: 'cleared' });
  }

  onError(payload: MockVivaErrorPayload): void {
    this.update({ type: 'error', payload });
  }

  /**
   * Re-sync request used when the tab is shown/restored. The host answers with
   * the active snapshot (or `mockVivaCleared`) plus the persisted history.
   */
  onShown(): void {
    this.callbacks.requestSnapshot();
    this.callbacks.requestHistory();
  }

  // -------------------------------------------------------------------------
  // Local intents
  // -------------------------------------------------------------------------

  private update(action: Parameters<typeof reduceMockVivaState>[1]): void {
    this.state = reduceMockVivaState(this.state, action);
    this.render();
  }

  private onDraftChanged(): void {
    // Deliberately NO re-render: typing must never lose the caret.
    this.state = reduceMockVivaState(this.state, {
      type: 'draftChanged',
      text: this.textarea.value,
    });
    this.renderCounter();
    // The draft is the only submit precondition the user can change without a
    // host round-trip, so update that button in place (no full re-render).
    this.submitBtn.disabled = !canSubmitAnswer(this.state);
  }

  private onStart(): void {
    if (this.state.pendingAction !== undefined) return;
    this.update({ type: 'startRequested' });
    this.callbacks.start();
  }

  private onSubmit(): void {
    const snapshot = this.state.snapshot;
    if (snapshot === undefined) return;
    if (!canSubmitAnswer(this.state)) return;
    const questionId = snapshot.current.id;
    this.update({ type: 'submitRequested', questionId, answer: this.state.draft });
    this.callbacks.submitAnswer(questionId, this.state.draft);
  }

  private onRetry(): void {
    const snapshot = this.state.snapshot;
    if (snapshot === undefined) return;
    if (!canRetry(this.state)) return;
    const questionId = snapshot.current.id;
    this.update({ type: 'retryRequested' });
    this.callbacks.retryEvaluation(questionId);
  }

  private onCancel(): void {
    if (!canCancel(this.state)) return;
    this.update({ type: 'cancelRequested' });
    this.callbacks.cancelEvaluation();
  }

  private onAdvance(): void {
    if (!canAdvance(this.state)) return;
    this.update({ type: 'advanceRequested' });
    this.callbacks.advance();
  }

  private onEnd(): void {
    if (!canEnd(this.state)) return;
    if (!this.endArmed) {
      this.endArmed = true;
      this.render();
      return;
    }
    this.update({ type: 'endRequested' });
    this.callbacks.end();
  }

  private onDismissError(): void {
    this.update({ type: 'dismissError' });
  }

  private onHome(): void {
    this.update({ type: 'homeRequested' });
    this.callbacks.requestHistory();
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  private render(): void {
    const phase = this.state.phase;
    this.welcomeSection.hidden = phase !== 'welcome';
    this.questionSection.hidden = phase !== 'question';
    this.completedSection.hidden = phase !== 'completed';

    if (phase === 'welcome') this.renderWelcome();
    else if (phase === 'question') this.renderQuestion();
    else this.renderCompleted();
  }

  // --- welcome -------------------------------------------------------------

  private renderWelcome(): void {
    const busy = this.state.pendingAction === 'start';
    this.startBtn.disabled = busy;
    this.startBtn.textContent = busy ? 'Starting…' : 'Start Mock Viva';

    const error = this.state.error;
    // Start failures (missing preparation, no questions) belong on the setup
    // screen. Everything else is surfaced next to the question that failed.
    const startError = error !== undefined && error.scope === 'start';
    this.welcomeError.hidden = !startError;
    if (error !== undefined && startError) {
      const hint = this.recoveryHint();
      this.welcomeError.replaceChildren(
        ...(hint !== undefined
          ? [this.errorHead(error.message), hint]
          : [this.errorHead(error.message)])
      );
    }

    this.renderHistory();
  }

  /** Friendly follow-up hint for the most common setup problem. */
  private recoveryHint(): HTMLElement | undefined {
    const error = this.state.error;
    if (error?.scope !== 'start') return undefined;
    return el('p', {
      className: 'vm-mock-error-hint',
      text: 'Open the Prep tab and generate a viva preparation first — Mock Viva builds its questions from that saved preparation.',
    });
  }

  private renderHistory(): void {
    const state = this.state;
    const parts: HTMLElement[] = [];

    const head = el('div', { className: 'vm-mock-history-head' });
    head.appendChild(
      el('h3', { className: 'vm-mock-history-title', text: 'Previous sessions' })
    );
    if (state.history.length > 0) {
      const clearBtn = el('button', {
        className: 'vm-btn vm-btn--ghost vm-mock-history-clear',
        text: state.clearingHistory ? 'Clearing…' : 'Clear history',
        attrs: { type: 'button', title: 'Delete saved session summaries' },
      });
      clearBtn.disabled = state.clearingHistory;
      clearBtn.addEventListener('click', () => {
        this.historyArmed = true;
        this.render();
      });
      head.appendChild(clearBtn);
    }
    parts.push(head);

    if (this.historyArmed && state.history.length > 0) {
      const confirm = el('div', { className: 'vm-mock-confirm' });
      confirm.appendChild(
        el('span', {
          className: 'vm-mock-confirm-text',
          text: 'Delete all saved session history? This cannot be undone.',
        })
      );
      const confirmBtn = el('button', {
        className: 'vm-btn vm-btn--primary',
        text: 'Delete history',
        attrs: { type: 'button' },
      });
      confirmBtn.addEventListener('click', () => {
        this.historyArmed = false;
        this.update({ type: 'clearHistoryRequested' });
        this.callbacks.clearHistory();
      });
      const keepBtn = el('button', {
        className: 'vm-btn vm-btn--ghost',
        text: 'Cancel',
        attrs: { type: 'button' },
      });
      keepBtn.addEventListener('click', () => {
        this.historyArmed = false;
        this.render();
      });
      confirm.append(confirmBtn, keepBtn);
      parts.push(confirm);
    }

    if (state.historyError !== undefined) {
      const error = el('div', { className: 'vm-mock-error', attrs: { role: 'alert' } });
      error.appendChild(this.errorHead(state.historyError));
      const retry = el('button', {
        className: 'vm-btn vm-btn--ghost',
        text: 'Try again',
        attrs: { type: 'button' },
      });
      retry.addEventListener('click', () => this.callbacks.requestHistory());
      error.appendChild(retry);
      parts.push(error);
    } else if (!state.historyLoaded) {
      parts.push(
        el('p', { className: 'vm-mock-note', text: 'Loading session history…' })
      );
    } else if (state.history.length === 0) {
      parts.push(
        el('p', {
          className: 'vm-mock-note',
          text: 'No completed sessions yet. Finish a mock viva and it will be saved here for you.',
        })
      );
    } else {
      const list = el('div', { className: 'vm-mock-history-list' });
      for (const session of state.history) {
        list.appendChild(this.renderHistoryRow(session));
      }
      parts.push(list);
    }

    this.historySection.replaceChildren(...parts);
  }

  private renderHistoryRow(session: MockVivaHistoryPayload['sessions'][number]): HTMLElement {
    const model = historyRowModel(session, providerKindLabel);
    const row = el('div', { className: 'vm-mock-history-row' });
    const top = el('div', { className: 'vm-mock-history-row-top' });
    top.append(
      el('span', { className: 'vm-mock-history-date', text: model.dateLabel }),
      el('span', {
        className: 'vm-pill vm-pill--ok',
        text: 'COMPLETED',
      }),
      el('span', { className: 'vm-pill vm-pill--warning', text: model.percentLabel })
    );
    const detail = el('p', { className: 'vm-mock-history-detail' });
    detail.textContent = [
      model.answeredLabel,
      model.scoreLabel,
      model.sourceLabel,
      model.providerLabel,
    ].join(' · ');
    row.append(top, detail);
    return row;
  }

  // --- active question -----------------------------------------------------

  private renderQuestion(): void {
    const snapshot = this.state.snapshot;
    if (snapshot === undefined) return;
    const state = this.state;
    const question = snapshot.current;
    const answer = currentAnswerView(snapshot);
    const answered = answer !== undefined;
    const progress = questionProgress(snapshot);

    this.progressLine.textContent =
      `Question ${progress.position} of ${progress.total}` +
      ` · ${progress.answered} answered · ${QUESTION_SOURCE_LABELS[snapshot.questionSource]}`;

    this.questionText.textContent = question.question;

    this.badgeRow.replaceChildren(
      el('span', {
        className: `vm-prep-badge vm-prep-badge--${question.difficulty}`,
        text: DIFFICULTY_LABELS[question.difficulty],
      })
    );
    if (question.categoryTitle.trim() !== '') {
      this.badgeRow.appendChild(
        el('span', { className: 'vm-chip', text: question.categoryTitle })
      );
    }
    if (question.kind === 'follow-up') {
      this.badgeRow.appendChild(
        el('span', {
          className: 'vm-mock-badge vm-mock-badge--followup',
          text: 'FOLLOW-UP',
          attrs: { title: 'Generated from your previous answer' },
        })
      );
    }

    // Context is stated BEFORE answering and replaced by the measured record
    // afterwards. It never claims project data was shared when it was not.
    if (answer !== undefined) {
      this.contextLine.textContent =
        answer.evaluationContext !== undefined
          ? evaluationContextText(answer.evaluationContext)
          : 'Evaluation context was not recorded for this session.';
    } else {
      this.contextLine.textContent = pendingContextText(snapshot.sharing);
    }
    this.providerLine.textContent =
      `Provider: ${providerKindLabel(snapshot.provider)} · ${snapshot.modelLabel} · ` +
      privacyText(snapshot.sharing, snapshot.aiAllowRemote);

    // The textarea is a persistent node: its value/selection survive renders.
    if (this.textarea.value !== state.draft) this.textarea.value = state.draft;
    this.textarea.disabled =
      answered ||
      state.evaluating ||
      state.submitting ||
      state.pendingAction !== undefined;
    this.renderCounter();
    this.counter.hidden = answered;

    this.renderControls(snapshot, answered);
    this.renderStatus();
    this.renderNotice();
    this.renderError(answered);
    this.renderFeedback(answer);
  }

  private renderCounter(): void {
    const max = MOCK_VIVA_LIMITS.answerChars;
    this.counter.textContent = `${this.state.draft.length} / ${max}`;
    this.counter.classList.toggle('is-near', this.state.draft.length > max * 0.9);
  }

  private renderControls(snapshot: MockVivaSnapshot, answered: boolean): void {
    const state = this.state;

    this.submitBtn.hidden = answered;
    this.submitBtn.disabled = !canSubmitAnswer(state);
    this.submitBtn.textContent = state.evaluating
      ? 'Evaluating…'
      : state.submitting
        ? 'Submitting…'
        : 'Submit answer';

    this.advanceBtn.hidden = !answered;
    this.advanceBtn.disabled = !canAdvance(state);
    this.advanceBtn.textContent =
      state.pendingAction === 'advance'
        ? 'Loading…'
        : snapshot.canContinue
          ? 'Next question'
          : 'Finish session';

    this.endBtn.disabled = !canEnd(state);
    this.endBtn.hidden = state.pendingAction === 'end';

    this.endConfirm.hidden = !this.endArmed;
    if (this.endArmed) {
      const nothingAnswered = snapshot.answered.length === 0;
      const text = el('span', {
        className: 'vm-mock-confirm-text',
        text: nothingAnswered
          ? 'End this session? Nothing has been answered yet, so nothing will be saved.'
          : 'End this session? Your answered questions will be saved to history.',
      });
      const confirmBtn = el('button', {
        className: 'vm-btn vm-btn--primary',
        text: 'End session',
        attrs: { type: 'button' },
      });
      confirmBtn.addEventListener('click', () => this.onEnd());
      const keepBtn = el('button', {
        className: 'vm-btn vm-btn--ghost',
        text: 'Keep practising',
        attrs: { type: 'button' },
      });
      keepBtn.addEventListener('click', () => {
        this.endArmed = false;
        this.render();
      });
      this.endConfirm.replaceChildren(text, confirmBtn, keepBtn);
    } else {
      this.endConfirm.replaceChildren();
    }
  }

  private renderStatus(): void {
    const state = this.state;
    this.statusRegion.hidden = !state.evaluating;
    if (!state.evaluating) {
      this.statusRegion.replaceChildren();
      return;
    }
    const spinner = el('span', { className: 'vm-mock-waiting', attrs: { 'aria-hidden': 'true' } });
    const text = el('span', {
      className: 'vm-mock-status-text',
      text: state.cancelling
        ? 'Cancelling the evaluation — your answer stays saved…'
        : 'Evaluating your answer…',
    });
    this.cancelBtn.disabled = !canCancel(state);
    this.cancelBtn.textContent = state.cancelling ? 'Cancelling…' : 'Cancel evaluation';
    this.statusRegion.replaceChildren(spinner, text, this.cancelBtn);
  }

  /**
   * Shown when the host kept a submitted answer without an in-flight attempt
   * (after a failure, a cancel, a supersession or a webview reload). Retry
   * uses the host copy — the student never re-types anything.
   */
  private renderNotice(): void {
    const state = this.state;
    const show =
      state.snapshot !== undefined &&
      !state.evaluating &&
      !state.submitting &&
      state.error === undefined &&
      hasPreservedAnswer(state);
    this.noticeRegion.hidden = !show;
    if (!show) {
      this.noticeRegion.replaceChildren();
      return;
    }
    this.retryBtn.disabled = !canRetry(state);
    this.retryBtn.textContent = state.submitting ? 'Retrying…' : 'Retry evaluation';
    this.noticeRegion.replaceChildren(
      el('p', {
        className: 'vm-mock-notice-text',
        text: 'Your last evaluation did not finish. Your answer is saved on your machine — retry it without typing again.',
      }),
      this.retryBtn
    );
  }

  private renderError(answered: boolean): void {
    const error = this.state.error;
    // `start` errors are rendered on the setup screen; every other scope is
    // shown inline here so a failed advance/end/session never goes unseen.
    const visible = error !== undefined && error.scope !== 'start';
    this.errorRegion.hidden = !visible;
    if (error === undefined || !visible) {
      this.errorRegion.replaceChildren();
      return;
    }

    const actions = el('div', { className: 'vm-mock-error-actions' });
    if (error.retryable && !answered && canRetry(this.state)) {
      this.retryBtn.disabled = false;
      this.retryBtn.textContent = 'Retry evaluation';
      actions.appendChild(this.retryBtn);
    }
    // The host forgot the session (or the panel was recreated): re-request the
    // authoritative snapshot instead of keeping a dead screen.
    if (error.scope === 'session' || error.code === 'notActive') {
      const reload = el('button', {
        className: 'vm-btn vm-btn--primary',
        text: 'Reload session',
        attrs: { type: 'button', title: 'Ask the host for the current session' },
      });
      reload.addEventListener('click', () => {
        this.update({ type: 'dismissError' });
        this.callbacks.requestSnapshot();
        this.callbacks.requestHistory();
      });
      actions.appendChild(reload);
    }
    actions.appendChild(this.dismissErrorBtn);
    this.errorRegion.replaceChildren(this.errorHead(error.message), actions);
  }

  private errorHead(message: string): HTMLElement {
    const head = el('div', { className: 'vm-mock-error-head' });
    head.appendChild(iconElement('alert'));
    head.appendChild(el('p', { className: 'vm-mock-error-text', text: message }));
    return head;
  }

  // --- evaluation feedback -------------------------------------------------

  private renderFeedback(answer: MockVivaAnswerView | undefined): void {
    if (answer === undefined) {
      this.feedbackRegion.hidden = true;
      this.feedbackRegion.replaceChildren();
      return;
    }
    this.feedbackRegion.hidden = false;

    const record = answer.record;
    const head = el('div', { className: 'vm-mock-feedback-head' });
    head.appendChild(
      el('span', {
        className: 'vm-mock-score',
        text: scoreText(record.score, record.maxScore),
      })
    );
    const titleBlock = el('div', { className: 'vm-mock-feedback-title' });
    titleBlock.append(
      el('span', { className: 'vm-mock-feedback-eyebrow', text: 'EXAMINER FEEDBACK' }),
      el('span', { className: 'vm-mock-feedback-question', text: record.question })
    );
    head.appendChild(titleBlock);

    const parts: HTMLElement[] = [head];

    if (answer.evaluationContext !== undefined) {
      head.appendChild(
        el('span', {
          className: 'vm-chip vm-mock-context-chip',
          text: evaluationContextBadge(answer.evaluationContext),
          attrs: { title: evaluationContextText(answer.evaluationContext) },
        })
      );
    }

    parts.push(el('p', { className: 'vm-mock-feedback-text', text: record.feedback }));

    const strengths = bulletList(record.strengths);
    if (strengths !== undefined) {
      parts.push(
        el('div', {
          className: 'vm-mock-feedback-block',
          children: [
            el('h4', { className: 'vm-mock-feedback-heading', text: 'Strengths' }),
            strengths,
          ],
        })
      );
    }
    const improvements = bulletList(record.improvements);
    if (improvements !== undefined) {
      parts.push(
        el('div', {
          className: 'vm-mock-feedback-block',
          children: [
            el('h4', { className: 'vm-mock-feedback-heading', text: 'Improvements' }),
            improvements,
          ],
        })
      );
    }

    if (answer.referenceAnswer !== undefined) {
      parts.push(this.renderReference(answer.referenceAnswer, answer.referenceVerified === true));
    }

    parts.push(
      el('p', {
        className: 'vm-mock-context-footer',
        text:
          answer.evaluationContext !== undefined
            ? evaluationContextText(answer.evaluationContext)
            : 'Evaluation context was not recorded for this session.',
      })
    );

    this.feedbackRegion.replaceChildren(...parts);
  }

  private renderReference(reference: VivaAnswer, verified: boolean): HTMLElement {
    const wrap = el('div', {
      className: `vm-mock-reference${verified ? '' : ' vm-mock-reference--unverified'}`,
    });
    const head = el('div', { className: 'vm-mock-ref-head' });
    head.appendChild(
      el('h4', { className: 'vm-mock-ref-heading', text: 'Reference answer' })
    );
    head.appendChild(
      el('span', {
        className: `vm-mock-badge${verified ? ' vm-mock-badge--verified' : ' vm-mock-badge--unverified'}`,
        text: verified ? 'VERIFIED' : 'CHECK IT',
        attrs: {
          title: verified
            ? 'This reference answer was grounded in your project context'
            : 'This reference answer could not be grounded — treat it as a hypothesis',
        },
      })
    );
    wrap.appendChild(head);

    if (!verified) {
      wrap.appendChild(
        el('p', {
          className: 'vm-mock-ref-note',
          text: 'Unverified: the preparation could not confirm this against your project. Treat it as a hypothesis and check it in your own code before relying on it.',
        })
      );
    }

    const parts = [
      referencePart('Summary', reference.summary),
      referencePart('Technical detail', reference.technical),
      referencePart('Where this lives in your project', reference.projectConnection),
      referencePart('Example', reference.example),
      referencePart('Likely follow-up', reference.followUp),
    ].filter((part): part is HTMLElement => part !== undefined);
    for (const part of parts) wrap.appendChild(part);
    return wrap;
  }

  // --- completion ----------------------------------------------------------

  private renderCompleted(): void {
    const payload = this.state.completion;
    if (payload === undefined) {
      this.completedRegion.replaceChildren(
        el('p', { className: 'vm-mock-note', text: 'This session has finished.' })
      );
      return;
    }
    const record = payload.record;
    const summary = record.summary;
    const parts: HTMLElement[] = [];

    parts.push(el('h3', { className: 'vm-mock-completed-title', text: 'Session complete' }));
    parts.push(
      el('p', {
        className: 'vm-mock-note',
        text:
          `${QUESTION_SOURCE_LABELS[record.questionSource]} · ` +
          `${providerKindLabel(record.provider)} · ${record.modelLabel}`,
      })
    );

    if (!payload.saved) {
      const warning = el('div', { className: 'vm-banner vm-banner--warning', attrs: { role: 'status' } });
      warning.appendChild(el('span', { className: 'vm-banner-icon', children: [iconElement('alert')] }));
      warning.appendChild(
        el('p', {
          className: 'vm-banner-text',
          text:
            payload.saveWarning ??
            'This session was completed but could not be saved to your local history.',
        })
      );
      parts.push(warning);
    }

    // Measured numbers only — the summary comes from the host.
    const tiles = el('div', { className: 'vm-tiles vm-mock-tiles' });
    const duration = formatDuration(record.startedAt, record.finishedAt);
    const tileData: Array<{ value: string; label: string }> = [
      { value: String(summary.answered), label: 'Answered' },
      {
        value: `${summary.averageScore.toFixed(1)} / ${summary.maxScore}`,
        label: 'Average',
      },
      { value: percentText(summary.percent), label: 'Score' },
      ...(duration !== undefined ? [{ value: duration, label: 'Duration' }] : []),
    ];
    for (const tile of tileData) {
      const node = el('div', { className: 'vm-tile' });
      node.append(
        el('span', { className: 'vm-tile-value', text: tile.value }),
        el('span', { className: 'vm-tile-label', text: tile.label })
      );
      tiles.appendChild(node);
    }
    parts.push(tiles);

    const startedLabel = formatSessionDate(record.startedAt);
    parts.push(
      el('p', {
        className: 'vm-mock-context vm-mock-context--meta',
        text:
          `Started ${startedLabel} · ` +
          privacyText(record.sharing, record.aiAllowRemote),
      })
    );

    if (summary.byDifficulty.length > 0) {
      parts.push(
        el('h4', { className: 'vm-mock-summary-heading', text: 'By difficulty' })
      );
      const rows = el('div', { className: 'vm-mock-summary-rows' });
      for (const row of summary.byDifficulty) {
        rows.appendChild(
          el('div', {
            className: 'vm-mock-summary-row',
            children: [
              el('span', { text: DIFFICULTY_LABELS[row.difficulty] }),
              el('span', {
                text: `${row.answered} answered · avg ${row.averageScore.toFixed(1)} / ${summary.maxScore}`,
              }),
            ],
          })
        );
      }
      parts.push(rows);
    }

    if (summary.byCategory.length > 0) {
      parts.push(
        el('h4', { className: 'vm-mock-summary-heading', text: 'By category' })
      );
      const rows = el('div', { className: 'vm-mock-summary-rows' });
      for (const row of summary.byCategory) {
        rows.appendChild(
          el('div', {
            className: 'vm-mock-summary-row',
            children: [
              el('span', { text: row.categoryTitle }),
              el('span', {
                text: `${row.answered} answered · avg ${row.averageScore.toFixed(1)} / ${summary.maxScore}`,
              }),
            ],
          })
        );
      }
      parts.push(rows);
    }

    const strengths = bulletList(summary.strengths);
    if (strengths !== undefined) {
      parts.push(
        el('div', {
          className: 'vm-mock-feedback-block',
          children: [
            el('h4', { className: 'vm-mock-feedback-heading', text: 'What went well' }),
            strengths,
          ],
        })
      );
    }
    const improvements = bulletList(summary.improvements);
    if (improvements !== undefined) {
      parts.push(
        el('div', {
          className: 'vm-mock-feedback-block',
          children: [
            el('h4', { className: 'vm-mock-feedback-heading', text: 'Keep improving' }),
            improvements,
          ],
        })
      );
    }

    if (record.answers.length > 0) {
      parts.push(
        el('h4', { className: 'vm-mock-summary-heading', text: 'Your answers' })
      );
      const list = el('div', { className: 'vm-mock-answer-list' });
      for (const item of record.answers) {
        const row = el('div', { className: 'vm-mock-answer-row' });
        row.appendChild(
          el('span', {
            className: `vm-prep-badge vm-prep-badge--${item.difficulty}`,
            text: DIFFICULTY_LABELS[item.difficulty],
          })
        );
        row.appendChild(el('span', { className: 'vm-mock-answer-question', text: item.question }));
        row.appendChild(
          el('span', {
            className: 'vm-mock-answer-score',
            text: scoreText(item.score, item.maxScore),
          })
        );
        list.appendChild(row);
      }
      parts.push(list);
    }

    const actions = el('div', { className: 'vm-mock-actions' });
    const homeBtn = el('button', {
      className: 'vm-btn vm-btn--primary',
      text: 'Back to Mock Viva',
      attrs: { type: 'button' },
    });
    homeBtn.addEventListener('click', () => this.onHome());
    const historyBtn = el('button', {
      className: 'vm-btn vm-btn--ghost',
      text: 'View session history',
      attrs: { type: 'button' },
    });
    historyBtn.addEventListener('click', () => this.onHome());
    actions.append(homeBtn, historyBtn);
    parts.push(actions);

    this.completedRegion.replaceChildren(...parts);
  }
}

export function initMockViva(
  root: HTMLElement,
  callbacks: MockVivaCallbacks
): MockVivaView {
  return new MockVivaView(root, callbacks);
}
