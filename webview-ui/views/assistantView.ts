/**
 * AI Project Assistant tab (P4.2) — a real chat surface on the existing
 * design system.
 *
 * Rules (matching the rest of the webview):
 * - NO file/network access from here: every ask/cancel/refresh/model pick
 *   goes out as a JSON message; every provider event arrives as one.
 * - All dynamic text renders via `textContent` (dom.ts) — model output is
 *   NEVER injected as markup (strict CSP, no innerHTML).
 * - The conversation lives in this webview's session state only
 *   (setState — survives hide/show, never written to disk).
 * - Single-flight: the host serializes asks; this side still checks every
 *   session id, so a stale late event can never overwrite a newer answer.
 */
import { el } from '../dom';
import { iconElement } from '../icons';
// Honest error mapping is pure + unit-tested in utils/aiErrors.ts.
import {
  aiErrorCopy,
  ASSISTANT_ERROR_COPY,
  ASSISTANT_GENERIC_COPY,
} from '../utils/aiErrors';
// Provider honesty rules are pure + unit-tested in utils/aiProvidersView.ts:
// the UI renders the provider the host says is SELECTED (never "first
// configured"), and a configured provider with zero models is not "available".
import {
  isSelectedModel,
  providerAvailabilityText,
  providerKindLabel,
  providersWithModels,
  selectedProviderStatus,
} from '../utils/aiProvidersView';
import type {
  AiProvidersPayload,
  AiStartedPayload,
  AiChunkPayload,
  AiDonePayload,
  AiErrorPayload,
  AiModelSummary,
} from '../../src/ui/messages';
import type { ProviderKind } from '../../src/ai/types';

/** Session-scoped persistence adapter (webview setState — never disk). */
export interface AssistantStateAdapter {
  get(): unknown;
  set(state: PersistedState): void;
}

/** What the Assistant needs from the host message bus. */
export interface AssistantCallbacks {
  ask(question: string, history: ReadonlyArray<{ role: 'user' | 'assistant'; text: string }>): void;
  cancel(): void;
  refreshProviders(): void;
  selectModel(provider: ProviderKind, modelId: string): void;
}

interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  /** Streaming assistant messages are finished only by aiDone/aiError. */
  done: boolean;
  /** Small meta line: provider/model/privacy/cost summary. Built only from
   *  host-provided payloads — the webview never guesses. */
  meta?: string;
  /** Error pill text (assistant role only). */
  errorCopy?: string;
}

interface PersistedState {
  chat?: ChatMessage[];
}

/** Empty-state starters, mirrored from the product questions. */
const EXAMPLE_QUESTIONS: readonly string[] = [
  'Explain my project architecture',
  'What technologies are used in this project?',
  'Where is the API configuration defined?',
  'What happens when a user logs in?',
];

/**
 * Honest, code-mapped error copy — the pure mapper in `utils/aiErrors.ts`
 * decides WHAT: known codes keep their fixed actionable copy (table in the
 * util, unit-tested there); for an 'unknown'/unmapped code the host's
 * honest `payload.message` WINS — it is never hidden behind a generic
 * line again (P4.2 "Something went wrong" fix).
 */
function errorCopyFor(code: string, message?: string): string {
  return aiErrorCopy(ASSISTANT_ERROR_COPY, ASSISTANT_GENERIC_COPY, code, message);
}

/** Short privacy/state label for the sharing mode actually in force. */
const SHARING_LABELS: Record<string, string> = {
  none: 'no project context shared',
  'structure-only': 'project structure only',
  'relevant-files': 'structure + relevant file excerpts',
};

export class AssistantView {
  private readonly callbacks: AssistantCallbacks;
  private readonly state: AssistantStateAdapter;
  private readonly root: HTMLElement;

  private log: HTMLDivElement;
  private input: HTMLTextAreaElement;
  private sendBtn: HTMLButtonElement;
  private stopBtn: HTMLButtonElement;
  private clearBtn: HTMLButtonElement;
  private statusLine: HTMLDivElement;
  private modelRow: HTMLDivElement;

  private messages: ChatMessage[] = [];
  /** Session binding: only events for this session may update the view. */
  private activeSession: string | undefined;

  constructor(root: HTMLElement, callbacks: AssistantCallbacks, state: AssistantStateAdapter) {
    this.root = root;
    this.callbacks = callbacks;
    this.state = state;
    this.restoreState();

    // --- status strip: provider / model / privacy, host-provided only -------
    const strip = el('div', { className: 'vm-assist-strip' });
    this.statusLine = el('div', {
      className: 'vm-assist-status',
      attrs: { 'aria-live': 'polite' },
      text: 'Provider status loading…',
    });
    this.modelRow = el('div', { className: 'vm-assist-models' });
    const refreshBtn = el('button', {
      className: 'vm-btn vm-assist-refresh',
      text: 'Refresh',
      attrs: { type: 'button', title: 'Re-check provider and model availability' },
    });
    refreshBtn.appendChild(iconElement('refresh'));
    refreshBtn.addEventListener('click', () => this.callbacks.refreshProviders());
    const stripText = el('div', { className: 'vm-assist-strip-text' });
    stripText.append(this.statusLine, this.modelRow);
    strip.append(stripText, refreshBtn);

    // --- chat log -------------------------------------------------------------
    this.log = el('div', {
      className: 'vm-assist-log',
      attrs: { role: 'log', 'aria-live': 'polite', 'aria-label': 'Assistant conversation' },
    });

    // --- composer ----------------------------------------------------------
    const composer = el('div', { className: 'vm-assist-composer' });
    this.input = el('textarea', {
      className: 'vm-assist-input',
      attrs: {
        rows: '2',
        placeholder: 'Ask about your project…',
        'aria-label': 'Ask a question about your project',
      },
    });
    composer.appendChild(this.input);
    const actions = el('div', { className: 'vm-assist-actions' });
    this.clearBtn = el('button', {
      className: 'vm-btn vm-btn--ghost',
      text: 'Clear',
      attrs: { type: 'button', title: 'Clear the conversation' },
    });
    this.clearBtn.addEventListener('click', () => this.clearConversation());
    this.stopBtn = el('button', {
      className: 'vm-btn',
      text: 'Stop',
      attrs: { type: 'button', title: 'Stop generating' },
    });
    this.stopBtn.addEventListener('click', () => {
      this.callbacks.cancel();
    });
    this.sendBtn = el('button', {
      className: 'vm-btn vm-btn--primary',
      text: 'Ask',
      attrs: { type: 'button', title: 'Send the question' },
    });
    this.sendBtn.addEventListener('click', () => this.submit());
    actions.append(this.clearBtn, this.stopBtn, this.sendBtn);
    composer.appendChild(actions);

    this.root.replaceChildren(strip, this.log, composer);

    // Enter sends; Shift+Enter is a newline.
    this.input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        this.submit();
      }
    });

    this.renderAll();
    this.updateControls();
    this.callbacks.refreshProviders();
  }

  // --- host events (called from main.ts) ------------------------------------

  onAiProviders(payload: AiProvidersPayload): void {
    this.renderStatusLine(payload);
    this.renderModelChips(payload);
  }

  onAiStarted(payload: AiStartedPayload): void {
    this.activeSession = payload.session;
    const streaming = this.pendingAssistant();
    if (streaming) {
      const mode = SHARING_LABELS[payload.contextShared.mode] ?? payload.contextShared.mode;
      streaming.meta =
        `${payload.modelLabel} · ${payload.processing === 'local' ? 'local' : 'remote'} · ` +
        `${mode} (${payload.contextShared.filesIncluded} file${payload.contextShared.filesIncluded === 1 ? '' : 's'})`;
      this.messages = [...this.messages];
      this.persistState();
    }
    this.updateControls();
  }

  onAiChunk(payload: AiChunkPayload): void {
    if (payload.session !== this.activeSession) return; // stale stream guard
    this.appendToCurrent(payload.text);
  }

  onAiDone(payload: AiDonePayload): void {
    if (payload.session !== this.activeSession) return;
    this.activeSession = undefined;
    const streaming = this.pendingAssistant();
    if (streaming && streaming.done === false) {
      const seconds = (payload.elapsedMs / 1000).toFixed(1);
      streaming.done = true;
      streaming.meta = `${streaming.meta ?? payload.model} · ${payload.charsOut} chars · ${seconds}s`;
      if (streaming.text === '') streaming.text = '(empty response)';
      this.messages = [...this.messages];
      this.persistState();
      this.renderAll();
    }
    this.updateControls();
  }

  onAiError(payload: AiErrorPayload): void {
    // Early failures (provider/config/model) arrive BEFORE any aiStarted —
    // single-flight on the host makes "an error response while we are
    // waiting and nothing is bound yet" unambiguously ours.
    const ours = payload.session === this.activeSession || this.activeSession === undefined;
    if (!ours) return;
    this.activeSession = undefined;
    const streaming = this.pendingAssistant();
    if (streaming) {
      streaming.done = true;
      streaming.errorCopy = errorCopyFor(payload.code, payload.message);
      this.messages = [...this.messages];
      this.persistState();
      this.renderAll();
    }
    this.updateControls();
  }

  // --- internals -------------------------------------------------------------

  /** The latest assistant message still waiting/still streaming (if any). */
  private pendingAssistant(): ChatMessage | undefined {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m === undefined) continue;
      if (m.role === 'assistant' && m.done === false) return m;
      if (m.role === 'user') break; // only ONE pending in-flight message exists
    }
    return undefined;
  }

  private appendToCurrent(text: string): void {
    const streaming = this.pendingAssistant();
    if (!streaming) return;
    streaming.text += text;
    this.messages = [...this.messages];
    this.persistState();
    this.appendStreamingText(streaming.text);
  }

  private submit(): void {
    const question = this.input.value.trim();
    if (question === '') return;
    if (this.activeSession !== undefined) return; // duplicate submission guard
    const history = this.messages
      .filter((m) => m.role === 'user' || (m.role === 'assistant' && m.done && m.errorCopy === undefined))
      .map((m) => ({ role: m.role, text: m.text }));
    this.messages = [...this.messages, { role: 'user', text: question, done: true }, { role: 'assistant', text: '', done: false }];
    this.persistState();
    this.input.value = '';
    this.renderAll();
    this.updateControls();
    this.callbacks.ask(question, history);
  }

  private clearConversation(): void {
    if (this.activeSession !== undefined) this.callbacks.cancel();
    this.activeSession = undefined;
    this.messages = [];
    this.persistState();
    this.renderAll();
    this.updateControls();
  }

  private updateControls(): void {
    const busy = this.activeSession !== undefined;
    this.sendBtn.disabled = busy;
    this.sendBtn.textContent = busy ? 'Asking…' : 'Ask';
    this.input.disabled = busy;
    this.stopBtn.disabled = !busy;
    this.clearBtn.disabled = busy; // clearing mid-generation waits for Stop
  }

  // --- rendering (all user/model text goes through textContent) --------------

  private renderAll(): void {
    this.log.replaceChildren();
    if (this.messages.length === 0) {
      this.log.appendChild(this.renderEmptyState());
      return;
    }
    for (const message of this.messages) {
      this.log.appendChild(this.renderBubble(message));
    }
    const streaming = this.pendingAssistant();
    if (streaming) this.log.appendChild(this.renderSpinner());
    this.scrollDown(true);
  }

  private appendStreamingText(fullText: string): void {
    // Cheap live update: re-render only the LAST bubble's text node.
    const bubble = this.log.lastElementChild;
    if (!bubble) return;
    const textNode = bubble.querySelector('.vm-bubble-text');
    if (textNode instanceof HTMLElement) {
      textNode.textContent = fullText;
      if (this.nearBottom()) this.log.scrollTop = this.log.scrollHeight;
    }
  }

  private renderEmptyState(): HTMLElement {
    const wrap = el('div', { className: 'vm-assist-empty' });
    wrap.appendChild(el('div', { className: 'vm-empty-icon', children: [iconElement('chat')] }));
    wrap.appendChild(el('p', { className: 'vm-empty-title', text: 'Ask your own project anything' }));
    wrap.appendChild(
      el('p', {
        className: 'vm-empty-hint',
        text: 'Answers are grounded in the project context you allow. Nothing leaves your machine without your settings.',
      })
    );
    const chips = el('div', { className: 'vm-assist-examples' });
    for (const example of EXAMPLE_QUESTIONS) {
      const chip = el('button', {
        className: 'vm-chip',
        text: example,
        attrs: { type: 'button' },
      });
      chip.addEventListener('click', () => {
        this.input.value = example;
        this.input.focus();
      });
      chips.appendChild(chip);
    }
    wrap.appendChild(chips);
    return wrap;
  }

  private renderBubble(message: ChatMessage): HTMLElement {
    const wrap = el('div', {
      className: `vm-bubble vm-bubble--${message.role === 'user' ? 'user' : 'ai'}`,
    });
    const text = el('p', { className: 'vm-bubble-text', text: message.text === '' ? '…' : message.text });
    wrap.appendChild(text);
    if (message.errorCopy) {
      wrap.appendChild(el('p', { className: 'vm-bubble-error', text: message.errorCopy }));
    }
    if (message.meta && message.role === 'assistant') {
      wrap.appendChild(el('p', { className: 'vm-bubble-meta', text: message.meta }));
    }
    return wrap;
  }

  private renderSpinner(): HTMLElement {
    return el('div', { className: 'vm-assist-waiting' });
  }

  private renderStatusLine(payload: AiProvidersPayload): void {
    // The host echoes the provider the NEXT ask will use. Rendering "the
    // first configured provider" is exactly how the Assistant showed Ollama
    // while asks ran (and failed) against the VS Code Language Model API.
    const active = selectedProviderStatus(payload);
    const sharing = SHARING_LABELS[payload.sharing] ?? payload.sharing;
    const remote = payload.aiAllowRemote ? 'remote allowed' : 'local only';
    if (active === undefined) {
      this.statusLine.textContent =
        `Provider: ${providerKindLabel(payload.selectedProvider)} — unavailable · Sharing: ${sharing} · ${remote}`;
      return;
    }
    this.statusLine.textContent =
      `Provider: ${providerKindLabel(active.kind)} — ${providerAvailabilityText(active)} · Sharing: ${sharing} · ${remote}`;
  }

  private renderModelChips(payload: AiProvidersPayload): void {
    this.modelRow.replaceChildren();
    const deferred =
      payload.deferredProvider !== undefined
        ? el('p', {
            className: 'vm-assist-note',
            text: `"${payload.deferredProvider}" is not implemented yet — the default provider is used.`,
          })
        : undefined;
    if (deferred) this.modelRow.appendChild(deferred);

    // Every provider that discovered models is listed (selected provider
    // first) so one click can switch provider AND model together.
    const groups = providersWithModels(payload);
    if (groups.length === 0) {
      const selected = selectedProviderStatus(payload);
      this.modelRow.appendChild(
        el('p', {
          className: 'vm-assist-note',
          text:
            selected?.note ??
            'No models discovered — configure a provider (vivaMate.provider) or start Ollama.',
        })
      );
      return;
    }

    for (const group of groups) {
      const heading = el('span', {
        className: 'vm-assist-label',
        text: `${providerKindLabel(group.kind)} models (${group.models.length}):`,
      });
      this.modelRow.appendChild(heading);
      for (const model of group.models) {
        this.modelRow.appendChild(
          this.modelChip(group.kind, model, isSelectedModel(payload, group.kind, model.id))
        );
      }
    }
  }

  private modelChip(
    provider: ProviderKind,
    model: AiModelSummary,
    selected: boolean
  ): HTMLElement {
    const chip = el('button', {
      className: selected ? 'vm-chip vm-chip--clickable vm-chip--selected' : 'vm-chip vm-chip--clickable',
      text: model.label,
      attrs: {
        type: 'button',
        title: `Use ${model.label} from ${providerKindLabel(provider)} (${model.processing === 'local' ? 'local' : 'remote'})`,
        ...(selected ? { 'aria-pressed': 'true' } : {}),
      },
    });
    chip.prepend(
      el('span', {
        className: `vm-assist-badge vm-assist-badge--${model.processing}`,
        text: model.processing === 'local' ? 'LOCAL' : 'REMOTE',
      })
    );
    chip.addEventListener('click', () => this.callbacks.selectModel(provider, model.id));
    return chip;
  }

  private nearBottom(): boolean {
    return this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 40;
  }

  private scrollDown(force: boolean): void {
    if (force || this.nearBottom()) this.log.scrollTop = this.log.scrollHeight;
  }

  // --- persistence -----------------------------------------------------------

  private persistState(): void {
    try {
      // Session-scoped only (in-memory for this webview's lifetime) — never disk.
      this.state.set({ chat: this.messages });
    } catch {
      // Non-fatal: worst case the conversation resets when the panel reloads.
    }
  }

  private restoreState(): void {
    try {
      const stored = this.state.get() as PersistedState | undefined;
      const chat = stored?.chat;
      // Structural validation — a persisted blob is a hint, not a promise.
      if (Array.isArray(chat)) {
        this.messages = chat.map((m): ChatMessage => ({
          role: m.role,
          text: m.text,
          done: m.done,
          ...(m.meta !== undefined ? { meta: m.meta } : {}),
          ...(m.errorCopy !== undefined ? { errorCopy: m.errorCopy } : {}),
        }));
        // In-flight streaming never survives a restore: an unfinished
        // assistant message becomes an honest interrupted state.
        const pending = this.pendingAssistant();
        if (pending) {
          pending.done = true;
          pending.errorCopy = 'Generation was interrupted — ask again.';
        }
      }
    } catch {
      this.messages = [];
    }
  }
}

export function initAssistant(
  root: HTMLElement,
  callbacks: AssistantCallbacks,
  state: AssistantStateAdapter
): AssistantView {
  return new AssistantView(root, callbacks, state);
}
