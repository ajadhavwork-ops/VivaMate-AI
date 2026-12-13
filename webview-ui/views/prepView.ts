/**
 * Viva Preparation tab (P4.3) — a structured, student-facing preparation
 * experience on the existing design system.
 *
 * Rules (matching the rest of the webview):
 * - NO file/network access from here: generate/cancel/progress go out as
 *   JSON messages; the host pushes ONE validated snapshot back.
 * - All dynamic text renders via `textContent` (dom.ts) — the model's output
 *   never enters this view as markup (strict CSP, no innerHTML).
 * - This view holds NO persistent state of its own: the host store
 *   (context.storageUri) is the source of truth and is re-pushed on every
 *   panel load. The visible "session-only" question does not arise —
 *   preparation AND progress both survive hide/show and reloads.
 * - Regeneration only replaces the preparation after an explicit in-page
 *   confirmation (progress marks are never silently discarded).
 */
import { el } from '../dom';
import { iconElement } from '../icons';
// Honest error mapping is pure + unit-tested in utils/aiErrors.ts.
import { aiErrorCopy, PREP_ERROR_COPY, PREP_GENERIC_COPY } from '../utils/aiErrors';
// Provider honesty rules (same as the Assistant): render the SELECTED
// provider and never call a model-less provider "available".
import {
  providerAvailabilityText,
  providerKindLabel,
  selectedProviderStatus,
} from '../utils/aiProvidersView';
import { computeProgress, VIVA_DIFFICULTIES, type VivaDifficulty } from '../../src/ai/vivaPreparation';
import type {
  AiProvidersPayload,
  VivaPreparationErrorPayload,
  VivaPreparationSnapshot,
} from '../../src/ui/messages';

export interface PrepCallbacks {
  generate(): void;
  cancel(): void;
  setPrepared(questionId: string, prepared: boolean): void;
}

/**
 * Honest, code-mapped error/stop copy — the pure mapper in
 * `utils/aiErrors.ts` decides WHAT (its table is unit-tested there).
 * Like the Assistant mapping, a host detail for an unknown code WINS
 * over the generic line.
 */
function prepErrorCopyFor(code: string, message?: string): string {
  return aiErrorCopy(PREP_ERROR_COPY, PREP_GENERIC_COPY, code, message);
}

const SHARING_LABELS: Record<string, string> = {
  none: 'no project context shared',
  'structure-only': 'project structure only',
  'relevant-files': 'structure + relevant file excerpts',
};

const DIFFICULTY_LABELS: Record<VivaDifficulty, string> = {
  beginner: 'BEGINNER',
  intermediate: 'INTERMEDIATE',
  advanced: 'ADVANCED',
};

type DifficultyFilter = 'all' | VivaDifficulty;

export class PrepView {
  private readonly callbacks: PrepCallbacks;
  private readonly root: HTMLElement;

  // slots
  private providerLine: HTMLDivElement;
  private generateBtn: HTMLButtonElement;
  private generatingRow: HTMLDivElement;
  private confirmRow: HTMLDivElement;
  private errorRow: HTMLDivElement;
  private errorText: HTMLParagraphElement;
  private summaryBox: HTMLDivElement;
  private difficultyChips: HTMLDivElement;
  private categoryChips: HTMLDivElement;
  private searchBox: HTMLInputElement;
  private listBox: HTMLDivElement;

  // state (view-local; persistence lives in the host store)
  private snapshot: VivaPreparationSnapshot | undefined;
  private generating = false;
  private error: VivaPreparationErrorPayload | undefined;
  private providersPayload: AiProvidersPayload | undefined;
  private difficulty: DifficultyFilter = 'all';
  private categoryId: string | 'all' = 'all';
  private search = '';
  private expanded = new Set<string>();

  constructor(root: HTMLElement, callbacks: PrepCallbacks) {
    this.root = root;
    this.callbacks = callbacks;

    // --- header strip -------------------------------------------------------
    const strip = el('div', { className: 'vm-prep-strip' });
    strip.appendChild(el('div', { className: 'vm-empty-icon', children: [iconElement('clipboard')] }));
    const headText = el('div', { className: 'vm-prep-strip-text' });
    headText.appendChild(el('h2', { className: 'vm-prep-title', text: 'Viva Preparation' }));
    headText.appendChild(
      el('p', {
        className: 'vm-prep-hint',
        text: 'Generate viva questions and model answers grounded in YOUR project. Verify anything marked "check it" against your own code before the exam.',
      })
    );
    this.providerLine = el('div', {
      className: 'vm-prep-provider-line',
      attrs: { 'aria-live': 'polite' },
      text: 'Provider status loading…',
    });
    headText.appendChild(this.providerLine);
    this.generateBtn = el('button', {
      className: 'vm-btn vm-btn--primary vm-prep-generate',
      text: 'Generate preparation',
      attrs: { type: 'button', title: 'Generate a viva preparation from your project' },
    });
    this.generateBtn.addEventListener('click', () => this.onGenerateClicked());
    strip.appendChild(headText);
    strip.appendChild(this.generateBtn);

    // --- generating row -----------------------------------------------------
    this.generatingRow = el('div', { className: 'vm-prep-generating' });
    this.generatingRow.appendChild(el('span', { className: 'vm-prep-waiting', text: '' }));
    this.generatingRow.appendChild(
      el('span', {
        className: 'vm-prep-generating-text',
        text: 'Generating from your project context — this can take a minute…',
      })
    );
    const stopBtn = el('button', {
      className: 'vm-btn',
      text: 'Stop',
      attrs: { type: 'button', title: 'Stop generating' },
    });
    stopBtn.addEventListener('click', () => this.callbacks.cancel());
    this.generatingRow.appendChild(stopBtn);

    // --- regenerate confirmation row -----------------------------------------
    this.confirmRow = el('div', { className: 'vm-prep-confirm' });
    this.confirmRow.appendChild(
      el('span', {
        className: 'vm-prep-confirm-text',
        text: 'Regenerate? This replaces the current preparation and resets your progress marks.',
      })
    );
    const replaceBtn = el('button', {
      className: 'vm-btn vm-btn--primary',
      text: 'Replace',
      attrs: { type: 'button' },
    });
    replaceBtn.addEventListener('click', () => {
      this.confirmRow.hidden = true;
      this.startGenerate();
    });
    const keepBtn = el('button', {
      className: 'vm-btn',
      text: 'Keep current',
      attrs: { type: 'button' },
    });
    keepBtn.addEventListener('click', () => {
      this.confirmRow.hidden = true;
    });
    this.confirmRow.append(replaceBtn, keepBtn);

    // --- error row ------------------------------------------------------------
    this.errorRow = el('div', { className: 'vm-prep-error' });
    const errorHead = el('div', { className: 'vm-prep-error-head' });
    errorHead.appendChild(iconElement('alert'));
    this.errorText = el('p', { className: 'vm-prep-error-text', text: '' });
    errorHead.appendChild(this.errorText);
    const dismissBtn = el('button', {
      className: 'vm-btn vm-btn--ghost vm-prep-error-dismiss',
      text: 'Dismiss',
      attrs: { type: 'button' },
    });
    dismissBtn.addEventListener('click', () => {
      this.error = undefined;
      this.errorRow.hidden = true;
    });
    this.errorRow.append(errorHead, dismissBtn);

    // --- summary / filters / list --------------------------------------------
    this.summaryBox = el('div', { className: 'vm-prep-summary' });
    this.searchBox = el('input', {
      className: 'vm-prep-search',
      attrs: {
        type: 'text',
        placeholder: 'Search questions…',
        'aria-label': 'Search questions',
      },
    });
    this.searchBox.addEventListener('input', () => {
      this.search = this.searchBox.value.trim().toLowerCase();
      this.renderList(); // list only — typing must not lose focus
    });
    this.difficultyChips = el('div', { className: 'vm-prep-chips' });
    this.categoryChips = el('div', { className: 'vm-prep-chips' });
    this.listBox = el('div', { className: 'vm-prep-list', attrs: { 'aria-live': 'polite' } });

    this.root.replaceChildren(strip, this.generatingRow, this.confirmRow, this.errorRow, this.summaryBox, this.listBox);
    this.renderAll();
    this.updateControls();
  }

  // --- host events (called from main.ts) ------------------------------------

  onAiProviders(payload: AiProvidersPayload): void {
    this.providersPayload = payload;
    this.renderProviderLine();
  }

  onPreparation(snapshot: VivaPreparationSnapshot): void {
    this.snapshot = snapshot;
    this.generating = false;
    this.error = undefined;
    this.difficulty = 'all';
    this.categoryId = 'all';
    this.expanded = new Set();
    this.renderAll();
    this.updateControls();
  }

  onPreparationError(payload: VivaPreparationErrorPayload): void {
    this.generating = false;
    this.error = payload;
    this.errorText.textContent = prepErrorCopyFor(payload.code, payload.message);
    this.errorRow.hidden = false;
    this.renderList();
    this.updateControls();
  }

  // --- internals ------------------------------------------------------------

  private onGenerateClicked(): void {
    if (this.generating) return;
    // Student work is never silently overwritten: confirm when progress exists.
    if (this.snapshot !== undefined && this.snapshot.preparedIds.length > 0) {
      this.confirmRow.hidden = false;
      return;
    }
    this.startGenerate();
  }

  private startGenerate(): void {
    this.generating = true;
    this.error = undefined;
    this.errorRow.hidden = true;
    this.updateControls();
    this.renderList();
    this.callbacks.generate();
  }

  private updateControls(): void {
    this.generateBtn.disabled = this.generating;
    this.generateBtn.textContent = this.generating
      ? 'Generating…'
      : this.snapshot === undefined
        ? 'Generate preparation'
        : 'Regenerate';
    this.generatingRow.hidden = !this.generating;
  }

  private isPrepared(questionId: string): boolean {
    return this.snapshot?.preparedIds.includes(questionId) === true;
  }

  /** True when a question survives the active search/difficulty/category filters. */
  private matchesFilters(
    question: { question: string; difficulty: VivaDifficulty; answer: { summary: string } },
    categoryTitle: string
  ): boolean {
    if (this.difficulty !== 'all' && question.difficulty !== this.difficulty) return false;
    if (this.search !== '') {
      const haystack = `${question.question} ${question.answer.summary} ${categoryTitle}`.toLowerCase();
      if (!haystack.includes(this.search)) return false;
    }
    return true;
  }

  // --- rendering (all text via textContent; no model output as markup) ------

  private renderAll(): void {
    this.renderProviderLine();
    this.errorRow.hidden = this.error === undefined;
    this.confirmRow.hidden = true;
    this.errorText.textContent =
      this.error !== undefined ? prepErrorCopyFor(this.error.code, this.error.message) : '';
    this.updateControls();
    this.renderList();
  }

  private renderProviderLine(): void {
    const payload = this.providersPayload;
    if (payload === undefined) {
      this.providerLine.textContent = 'Provider status loading…';
      return;
    }
    // The selected provider is what generation will actually use — showing
    // the first *configured* one misreported Ollama while asks used VS Code LM.
    const active = selectedProviderStatus(payload);
    const sharing = SHARING_LABELS[payload.sharing] ?? payload.sharing;
    const remote = payload.aiAllowRemote ? 'remote allowed' : 'local only';
    if (active === undefined) {
      this.providerLine.textContent =
        `Provider: ${providerKindLabel(payload.selectedProvider)} — unavailable · Sharing: ${sharing} · ${remote}`;
      return;
    }
    this.providerLine.textContent =
      `Provider: ${providerKindLabel(active.kind)} — ${providerAvailabilityText(active)} · Sharing: ${sharing} · ${remote}`;
  }

  /** Re-renders summary, filter chips and the question list from state. */
  private renderList(): void {
    const snapshot = this.snapshot;
    if (snapshot === undefined) {
      this.summaryBox.replaceChildren();
      this.difficultyChips.replaceChildren();
      this.categoryChips.replaceChildren();
      this.listBox.hidden = false; // the empty state LIVES in the list slot
      this.renderEmptyState();
      return;
    }
    this.listBox.hidden = false;
    this.renderSummary(snapshot);
    this.renderChips(snapshot);
    this.renderQuestions(snapshot);
  }

  private renderSummary(snapshot: VivaPreparationSnapshot): void {
    const progress = computeProgress(
      { schemaVersion: 1, generatedAt: snapshot.generatedAt, categories: snapshot.categories },
      snapshot.preparedIds
    );
    const wrap = el('div', { className: 'vm-prep-summary-inner' });
    const stat = el('div', { className: 'vm-prep-stat' });
    stat.appendChild(
      el('span', {
        className: 'vm-prep-percent',
        text: `${progress.percent}% prepared`,
      })
    );
    stat.appendChild(
      el('span', {
        className: 'vm-prep-counts',
        text: `${progress.prepared} of ${progress.total} questions · ${progress.remaining} to go`,
      })
    );
    const bar = el('div', {
      className: 'vm-prep-bar',
      attrs: { role: 'progressbar', 'aria-valuenow': String(progress.percent), 'aria-valuemin': '0', 'aria-valuemax': '100' },
    });
    bar.appendChild(el('span', { className: 'vm-prep-bar-fill', attrs: { style: `width: ${progress.percent}%` } }));
    stat.appendChild(bar);
    stat.appendChild(
      el('span', {
        className: 'vm-prep-meta',
        text: `Generated ${new Date(snapshot.generatedAt).toLocaleString()} · ${snapshot.modelLabel}`,
      })
    );
    wrap.appendChild(stat);
    this.summaryBox.replaceChildren(wrap);
  }

  private renderChips(snapshot: VivaPreparationSnapshot): void {
    // Difficulty filter chips.
    this.difficultyChips.replaceChildren();
    const difficulties: DifficultyFilter[] = ['all', ...VIVA_DIFFICULTIES];
    for (const difficulty of difficulties) {
      const chip = el('button', {
        className: `vm-chip vm-prep-chip${this.difficulty === difficulty ? ' vm-prep-chip--on' : ''}`,
        text: difficulty === 'all' ? 'All levels' : DIFFICULTY_LABELS[difficulty],
        attrs: { type: 'button' },
      });
      chip.addEventListener('click', () => {
        this.difficulty = difficulty;
        this.renderList();
      });
      this.difficultyChips.appendChild(chip);
    }

    // Category chips double as the category-wise progress tracker.
    this.categoryChips.replaceChildren();
    const progress = computeProgress(
      { schemaVersion: 1, generatedAt: snapshot.generatedAt, categories: snapshot.categories },
      snapshot.preparedIds
    );
    const allChip = el('button', {
      className: `vm-chip vm-prep-chip${this.categoryId === 'all' ? ' vm-prep-chip--on' : ''}`,
      text: `All categories (${progress.total})`,
      attrs: { type: 'button' },
    });
    allChip.addEventListener('click', () => {
      this.categoryId = 'all';
      this.renderList();
    });
    this.categoryChips.appendChild(allChip);
    for (const category of progress.categories) {
      const done = category.prepared === category.total;
      const chip = el('button', {
        className:
          `vm-chip vm-prep-chip${this.categoryId === category.id ? ' vm-prep-chip--on' : ''}` +
          `${done && category.total > 0 ? ' vm-prep-chip--done' : ''}`,
        text: `${category.title} ${category.prepared}/${category.total}`,
        attrs: { type: 'button', title: 'Show only this category' },
      });
      chip.addEventListener('click', () => {
        this.categoryId = this.categoryId === category.id ? 'all' : category.id;
        this.renderList();
      });
      this.categoryChips.appendChild(chip);
    }
  }

  private renderQuestions(snapshot: VivaPreparationSnapshot): void {
    this.listBox.replaceChildren();
    this.listBox.append(this.searchBox, this.difficultyChips, this.categoryChips);

    let shown = 0;
    for (const category of snapshot.categories) {
      if (this.categoryId !== 'all' && this.categoryId !== category.id) continue;
      const visible = category.questions.filter((q) => this.matchesFilters(q, category.title));
      if (visible.length === 0) continue;
      shown += visible.length;

      const section = el('div', { className: 'vm-prep-category' });
      section.appendChild(
        el('h3', { className: 'vm-prep-category-title', text: category.title })
      );
      for (const question of visible) {
        section.appendChild(this.renderQuestionCard(question, this.isPrepared(question.id)));
      }
      this.listBox.appendChild(section);
    }

    if (shown === 0) {
      this.listBox.appendChild(
        el('p', {
          className: 'vm-prep-no-match',
          text: 'No questions match the current filters — clear the search or pick another level.',
        })
      );
    }
  }

  private renderQuestionCard(
    question: VivaPreparationSnapshot['categories'][number]['questions'][number],
    prepared: boolean
  ): HTMLElement {
    const isOpen = this.expanded.has(question.id);
    const card = el('article', {
      className:
        `vm-prep-q${prepared ? ' vm-prep-q--done' : ''}` +
        `${question.needsVerification ? ' vm-prep-q--verify' : ''}`,
    });

    // Clickable header: difficulty badge + question text + chevron.
    const header = el('button', {
      className: 'vm-prep-q-head',
      attrs: {
        type: 'button',
        'aria-expanded': String(isOpen),
        title: isOpen ? 'Hide the answer' : 'Show the answer',
      },
    });
    header.appendChild(
      el('span', {
        className: `vm-prep-badge vm-prep-badge--${question.difficulty}`,
        text: DIFFICULTY_LABELS[question.difficulty],
      })
    );
    if (question.needsVerification) {
      header.appendChild(
        el('span', {
          className: 'vm-prep-badge vm-prep-badge--verify',
          text: 'CHECK IT',
          attrs: { title: question.verificationNote ?? 'Verify this in your own project' },
        })
      );
    }
    header.appendChild(el('span', { className: 'vm-prep-q-text', text: question.question }));
    header.appendChild(el('span', { className: `vm-prep-chevron${isOpen ? ' vm-prep-chevron--open' : ''}`, children: [iconElement('chevron')] }));
    header.addEventListener('click', () => {
      if (this.expanded.has(question.id)) this.expanded.delete(question.id);
      else this.expanded.add(question.id);
      this.renderList();
    });
    card.appendChild(header);

    // Prepared toggle — real student action, persisted host-side.
    const preparedLabel = el('label', { className: 'vm-prep-prepared' });
    const checkbox = el('input', {
      attrs: { type: 'checkbox', 'aria-label': `Mark "prepared": ${question.question}` },
    });
    (checkbox as HTMLInputElement).checked = prepared;
    checkbox.addEventListener('change', () => {
      const nowPrepared = (checkbox as HTMLInputElement).checked;
      if (this.snapshot === undefined) return;
      const without = this.snapshot.preparedIds.filter((id) => id !== question.id);
      this.snapshot = {
        ...this.snapshot,
        preparedIds: nowPrepared ? [...without, question.id] : without,
      };
      this.callbacks.setPrepared(question.id, nowPrepared);
      this.renderList();
    });
    preparedLabel.appendChild(checkbox);
    preparedLabel.appendChild(el('span', { text: 'I can answer this' }));
    card.appendChild(preparedLabel);

    if (question.needsVerification) {
      card.appendChild(
        el('p', {
          className: 'vm-prep-verify-note',
          text: `Check it: ${question.verificationNote ?? 'verify this in your own project.'}`,
        })
      );
    }

    if (isOpen) {
      const answer = question.answer;
      const body = el('div', { className: 'vm-prep-answer' });
      const parts = [
        this.answerPart('Answer', answer.summary),
        this.answerPart('Technical detail', answer.technical),
        this.answerPart('Where this lives in your project', answer.projectConnection),
        this.answerPart('Example', answer.example),
        this.answerPart('Possible follow-up', answer.followUp),
      ].filter((part): part is HTMLElement => part !== undefined);
      for (const part of parts) body.appendChild(part);
      card.appendChild(body);
    }
    return card;
  }

  /** One answer part — omitted when the host-validated value is absent. */
  private answerPart(title: string, text: string | undefined): HTMLElement | undefined {
    if (text === undefined) return undefined;
    return el('div', {
      className: 'vm-prep-answer-part',
      children: [
        el('h4', { className: 'vm-prep-answer-title', text: title }),
        el('p', { className: 'vm-prep-answer-text', text }),
      ],
    });
  }

  private renderEmptyState(): void {
    const wrap = el('div', { className: 'vm-prep-empty' });
    wrap.appendChild(
      el('p', { className: 'vm-empty-title', text: 'No preparation yet' })
    );
    wrap.appendChild(
      el('p', {
        className: 'vm-prep-hint',
        text: 'Generate a set of viva questions and answers from your own project, then work through them and mark what you can already answer. You can filter by category and difficulty, search, and track your progress as you revise.',
      })
    );
    if (this.generating) {
      wrap.appendChild(
        el('p', { className: 'vm-prep-hint', text: 'Generating… stop any time — the previous preparation stays untouched.' })
      );
    }
    this.listBox.replaceChildren(wrap);
  }
}

export function initPrep(
  root: HTMLElement,
  callbacks: PrepCallbacks
): PrepView {
  return new PrepView(root, callbacks);
}
