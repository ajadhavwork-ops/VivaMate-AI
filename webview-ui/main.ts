/**
 * Webview client for the VivaMate panel — Phase 2 bootstrap.
 * Pure UI: sends JSON messages to the host and renders messages from it.
 * No file access, no network — sandboxed by the CSP in index.html.
 *
 * Security rule: ALL dynamic/user-derived text is rendered via textContent
 * (see dom.ts). Static icon SVG markup is the only templated content.
 */
import type { HostToWebviewMessage } from '../src/ui/messages';
import { loadInitialView, saveView, vscodeApi, type ViewId } from './state';
import { iconElement } from './icons';
import { initNav, showView } from './components/navRail';
import {
  initOverview,
  logEntry,
  renderAnalysis,
  renderOverviewEmpty,
  renderOverviewError,
  setBusy,
  showOverviewLoading,
} from './views/overview';
import { initExplorer, renderExplorerError, setExplorerData, setExplorerDetail, showExplorerLoading } from './views/explorerView';
import { initAssistant, type AssistantView } from './views/assistantView';
import { initPrep, type PrepView } from './views/prepView';
import { initMockViva, type MockVivaView } from './views/mockVivaView';

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

const navRoot = document.getElementById('nav') as HTMLElement | null;
const statusEl = document.getElementById('status') as HTMLSpanElement | null;

// Brand mark in the header (static SVG, theme-colored via CSS).
document.getElementById('logo')?.appendChild(iconElement('spark'));

function setStatus(text: string): void {
  if (statusEl) statusEl.textContent = text;
}

function analyzeRequested(): void {
  setBusy(true);
  logEntry('Analyzing workspace…');
  void vscodeApi.postMessage({ type: 'analyzeRequested' });
}

let activeView: ViewId = loadInitialView();

// Assistant (P4.2) — callback + state adapters keep the view free of direct
// vscode-API references, matching how the overview receives actions.
let assistant: AssistantView | undefined;
// Viva Preparation (P4.3) — same pattern; persistence lives in the HOST store.
let prep: PrepView | undefined;
// Mock Viva (P5.1) — the host owns the session; this view renders snapshots.
let mockViva: MockVivaView | undefined;
function askAssistant(question: string, history: ReadonlyArray<{ role: 'user' | 'assistant'; text: string }>): void {
  // history travels as plain turns — JSON-only across the webview boundary.
  void vscodeApi.postMessage({ type: 'aiAskRequested', payload: { question, history: [...history] } });
}
initOverview(analyzeRequested);
if (navRoot) {
  const viewsReady = document.getElementById('view-explorer');
  if (viewsReady) initExplorer(viewsReady);
  const assistantReady = document.getElementById('view-assistant');
  if (assistantReady) {
    assistant = initAssistant(assistantReady, {
      ask: askAssistant,
      cancel: () => void vscodeApi.postMessage({ type: 'aiCancelRequested' }),
      refreshProviders: () => void vscodeApi.postMessage({ type: 'aiProvidersRequested' }),
      selectModel: (provider, modelId) =>
        void vscodeApi.postMessage({ type: 'aiSelectModel', payload: { provider, modelId } }),
    }, {
      get: () => vscodeApi.getState(),
      set: (state) => vscodeApi.setState(state),
    });
  }
  const prepReady = document.getElementById('view-prep');
  if (prepReady) {
    prep = initPrep(prepReady, {
      generate: () => void vscodeApi.postMessage({ type: 'vivaGenerateRequested' }),
      cancel: () => void vscodeApi.postMessage({ type: 'aiCancelRequested' }),
      setPrepared: (questionId, prepared) =>
        void vscodeApi.postMessage({ type: 'vivaSetPrepared', payload: { questionId, prepared } }),
    });
  }
  const mockReady = document.getElementById('view-mock');
  if (mockReady) {
    // Mock Viva messages are strictly typed in src/ui/messages.ts — the host
    // owns the session, ordering and scoring; this view only renders.
    mockViva = initMockViva(mockReady, {
      start: () => void vscodeApi.postMessage({ type: 'mockVivaStartRequested' }),
      requestSnapshot: () => void vscodeApi.postMessage({ type: 'mockVivaSnapshotRequested' }),
      submitAnswer: (questionId, answer) =>
        void vscodeApi.postMessage({
          type: 'mockVivaAnswerSubmitted',
          payload: { questionId, answer },
        }),
      retryEvaluation: (questionId) =>
        void vscodeApi.postMessage({
          type: 'mockVivaRetryEvaluation',
          payload: { questionId },
        }),
      cancelEvaluation: () => void vscodeApi.postMessage({ type: 'mockVivaCancelEvaluation' }),
      advance: () => void vscodeApi.postMessage({ type: 'mockVivaAdvanceRequested' }),
      end: () => void vscodeApi.postMessage({ type: 'mockVivaEndRequested' }),
      requestHistory: () => void vscodeApi.postMessage({ type: 'mockVivaHistoryRequested' }),
      clearHistory: () => void vscodeApi.postMessage({ type: 'mockVivaClearHistoryRequested' }),
    });
  }

  initNav(
    navRoot,
    () => activeView,
    (view) => {
      activeView = view;
      showView(view);
      // Re-sync on every return to Mock Viva: the host kept the session while
      // this webview was showing another tab (or was hidden entirely).
      if (view === 'mock') mockViva?.onShown();
    }
  );
}
showView(activeView);
// Restored tab: ask the host for the live snapshot + persisted history.
if (activeView === 'mock') mockViva?.onShown();

// First paint without cached data — show an honest empty state until the
// host replies (hello + optional cached analysis).
renderOverviewEmpty();
setBusy(false);

// ---------------------------------------------------------------------------
// Host → webview messages
// ---------------------------------------------------------------------------

window.addEventListener('message', (event: MessageEvent) => {
  const message = event.data as HostToWebviewMessage;
  if (!message || typeof message.type !== 'string') return;

  switch (message.type) {
    case 'hello': {
      logEntry(`Connected — VivaMate v${message.payload?.version ?? '0.0.1'}`);
      setStatus('ready');
      setBusy(false);
      return;
    }
    case 'analysisStarted': {
      showOverviewLoading();
      showExplorerLoading();
      setStatus('analyzing…');
      // Jump to Overview so the user sees progress.
      activeView = 'overview';
      showView('overview');
      saveView('overview');
      return;
    }
    case 'analysis': {
      renderAnalysis(message.payload);
      setExplorerData(message.payload);
      setStatus('ready');
      setBusy(false);
      return;
    }
    case 'fileInsights': {
      setExplorerDetail(message.payload);
      return;
    }
    // --- AI Project Assistant (P4.2) --------------------------------------
    case 'aiProviders': {
      assistant?.onAiProviders(message.payload);
      prep?.onAiProviders(message.payload);
      return;
    }
    case 'aiStarted': {
      assistant?.onAiStarted(message.payload);
      return;
    }
    case 'aiChunk': {
      assistant?.onAiChunk(message.payload);
      return;
    }
    case 'aiDone': {
      assistant?.onAiDone(message.payload);
      return;
    }
    case 'aiError': {
      assistant?.onAiError(message.payload);
      return;
    }
    // --- Intelligent Viva Preparation (P4.3) -------------------------------
    case 'vivaPreparation': {
      prep?.onPreparation(message.payload);
      return;
    }
    case 'vivaPreparationError': {
      prep?.onPreparationError(message.payload);
      return;
    }
    // --- Mock Viva (P5.1) --------------------------------------------------
    case 'mockVivaSnapshot': {
      mockViva?.onSnapshot(message.payload);
      return;
    }
    case 'mockVivaEvaluationStarted': {
      mockViva?.onEvaluationStarted(message.payload);
      return;
    }
    case 'mockVivaEvaluationError': {
      mockViva?.onEvaluationError(message.payload);
      return;
    }
    case 'mockVivaCompleted': {
      mockViva?.onCompleted(message.payload);
      return;
    }
    case 'mockVivaHistory': {
      mockViva?.onHistory(message.payload);
      return;
    }
    case 'mockVivaCleared': {
      mockViva?.onCleared();
      return;
    }
    case 'mockVivaError': {
      mockViva?.onError(message.payload);
      return;
    }
    case 'error': {
      logEntry(`Analysis failed: ${message.payload.message}`, 'error');
      renderOverviewError(message.payload.message);
      renderExplorerError(message.payload.message);
      setStatus('error');
      setBusy(false);
      return;
    }
  }
});

// ---------------------------------------------------------------------------
// Webview → host
// ---------------------------------------------------------------------------

// Signal that the UI is up; the host replies with "hello" (and any cached analysis).
void vscodeApi.postMessage({ type: 'webviewLoaded' });
