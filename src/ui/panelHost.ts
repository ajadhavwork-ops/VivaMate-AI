import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type {
  AiProviderStatus,
  AiProvidersPayload,
  HostToWebviewMessage,
  WebviewToHostMessage,
} from './messages';
import { modelSelectionPatch } from './modelSelection';
import { renderWebviewHtml } from './webviewHtml';
import { loadProfile } from '../analysis/profileStore';
import { buildFileInsights } from '../analysis/fileInsightsQuery';
import { toSummary } from '../analysis/profile';
import { createIgnoreRules } from '../analysis/ignoreRules';
import { resolveContentLimits } from '../analysis/scanSettings';
// AI foundation (P4.1) + assistant service (P4.2) — the host wires the real
// vscode dependencies (configuration, profile, workspace root); the service
// itself stays pure and unit-testable without a VS Code host.
import { AiService, type AiRuntime } from '../ai/aiService';
import { IMPLEMENTED_PROVIDERS, type AICancellationSignal, type ProviderKind } from '../ai/types';
import { resolveAiSettings } from '../ai/settings';
import { buildAiContext, type AiContextPackage } from '../ai/contextBuilder';
import { OllamaProvider } from '../ai/providers/ollamaProvider';
import { VsCodeLmProvider } from '../ai/providers/vscodeLmProvider';
import { GeminiDiscoveryCache, GeminiProvider } from '../ai/providers/geminiProvider';
import { GEMINI_API_KEY_SECRET } from '../ai/geminiSecret';
// Viva preparation (P4.3) — the collected (non-chat) AI flow: the SAME
// service, context builder and privacy settings; structured output is
// validated by vivaPreparation.ts and persisted host-side.
import type { VivaPreparationSnapshot } from '../ui/messages';
import {
  VIVA_CONTEXT_QUESTION,
  VIVA_USER_TURN,
  buildVivaTaskInstructions,
} from '../ai/vivaPreparationPrompt';
import { parseVivaPreparation } from '../ai/vivaPreparation';
import {
  loadPreparation,
  savePreparation,
} from '../ai/vivaPreparationStore';
// Mock Viva (P5.1) — Session Engine + PanelHost orchestration. The coordinator
// is pure; the host supplies AI collection, storage, messaging, clock and ids.
import { MockVivaCoordinator } from '../ai/mockVivaCoordinator';
import {
  clearMockVivaSessions,
  loadMockVivaSessions,
  saveMockVivaSession,
} from '../ai/mockVivaStore';

/**
 * Hosts the single VivaMate sidebar panel (a WebviewView).
 *
 * Responsibilities:
 * - Build safe HTML (strict CSP, nonce, no inline scripts).
 * - Route messages between webview and extension host.
 * - Expose `postMessage` so commands/engines can push state into the UI.
 */
export class PanelHost implements vscode.WebviewViewProvider {
  static readonly viewId = 'vivaMate.panel';

  private view?: vscode.WebviewView;
  private html?: string;
  private readonly ai: AiService;
  /** One active Mock Viva session; pure and unit-tested separately. */
  private readonly mockViva: MockVivaCoordinator;
  /** One cache per host so fresh per-action providers reuse discovery. */
  private readonly geminiDiscoveryCache = new GeminiDiscoveryCache();

  constructor(private readonly context: vscode.ExtensionContext) {
    // The Assistant service is pure; the host supplies exactly one runtime
    // snapshot per action (settings + providers resolved TOGETHER) and THE
    // approved P4.1b context flow. All AI failures surface as `aiError`
    // messages — the service never throws across the UI boundary.
    this.ai = new AiService({
      resolveRuntime: () => this.resolveAiRuntime(),
      buildContext: (question, signal) => this.buildApprovedContext(question, signal),
      emit: (message) => void this.postMessage(message),
      nextSessionId: () => randomBytes(8).toString('hex'),
    });

    // Mock Viva reuses the SAME service (approved context, provider selection,
    // single-flight) and the SAME storage directory as the preparation.
    this.mockViva = new MockVivaCoordinator({
      collect: (question, options) => this.ai.collect(question, options),
      cancelActiveCollection: () => this.ai.cancel(),
      emit: (message) => void this.postMessage(message),
      nextAttemptId: () => randomBytes(8).toString('hex'),
      nextSessionId: () => randomBytes(8).toString('hex'),
      now: () => new Date().toISOString(),
      loadPreparation: () => loadPreparation(this.context),
      saveSession: (record) => saveMockVivaSession(this.context, record),
      loadHistory: () => loadMockVivaSessions(this.context),
      clearHistory: () => clearMockVivaSessions(this.context),
      resolveRuntimeMeta: () => {
        const settings = this.resolveAiSettings();
        return {
          provider: settings.provider,
          // The display label is unknown before the first evaluation; the
          // configured model id is honest, and the real label arrives with
          // the first successful evaluation's `info`.
          modelLabel: settings.model === '' ? 'provider default' : settings.model,
          sharing: settings.aiSharing,
          aiAllowRemote: settings.aiAllowRemote,
        };
      },
    });

    // Real teardown = extension deactivation, not a hidden panel.
    this.context.subscriptions.push({
      dispose: () => this.mockViva.dispose(),
    });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;

    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview')],
    };

    view.webview.html = this.getHtml(view.webview);

    view.webview.onDidReceiveMessage(
      (message: WebviewToHostMessage) => void this.handleMessage(message),
      undefined,
      this.context.subscriptions
    );

    view.onDidDispose(() => {
      // Hiding the panel destroys the webview DOM (`retainContextWhenHidden`
      // is false) but the PanelHost — and the active Mock Viva session — stay
      // alive. Aborting an evaluation merely because the panel went away would
      // throw away the student's submitted answer, so an in-flight evaluation
      // is left to finish; its snapshot is re-pushed on the next webviewLoaded.
      // Every other AI flow keeps the previous dispose-on-hide behavior.
      if (!this.mockViva.isEvaluating) {
        this.ai.dispose();
      }
      this.view = undefined;
    });
  }

  /** Push a message from the extension host into the webview (fire-and-forget). */
  async postMessage(message: HostToWebviewMessage): Promise<void> {
    await this.view?.webview.postMessage(message);
  }

  private async handleMessage(message: WebviewToHostMessage): Promise<void> {
    switch (message.type) {
      case 'webviewLoaded':
        await this.postMessage({ type: 'hello', payload: { version: '0.0.1' } });
        await this.sendCachedProfile();
        await this.pushAiProviders(); // availability state for the Assistant
        await this.pushVivaPreparation(); // persisted preparation (if any)
        // Restore the in-memory Mock Viva session and completed history.
        await this.mockViva.pushSnapshot();
        await this.mockViva.pushHistory();
        return;
      case 'analyzeRequested':
        // Reuse the same command so button and palette behave identically.
        await vscode.commands.executeCommand('vivaMate.analyze');
        return;
      case 'openFile':
        await this.openWorkspaceFile(message.payload.path);
        return;
      case 'fileInsightsRequested':
        await this.sendFileInsights(message.payload.path);
        return;
      case 'aiProvidersRequested':
        await this.pushAiProviders();
        return;
      case 'aiAskRequested':
        // Single-flight: a new ask cancels any previous one (service-side),
        // and the webview history is the ONLY session memory.
        await this.ai.ask(message.payload.question, message.payload.history ?? []);
        return;
      case 'aiCancelRequested':
        this.ai.cancel(message.payload?.session);
        return;
      case 'aiSelectModel':
        await this.selectAiModel(message.payload.provider, message.payload.modelId);
        return;
      case 'vivaGenerateRequested':
        // The webview confirms destructive regeneration; the host just runs
        // the single-flight collected flow (a newer generate/chat supersedes).
        await this.generateVivaPreparation();
        return;
      case 'vivaSetPrepared':
        await this.setVivaPrepared(message.payload.questionId, message.payload.prepared);
        return;
      // --- Mock Viva (P5.1) -------------------------------------------------
      case 'mockVivaStartRequested':
        await this.mockViva.start({ preparedOnly: message.payload?.preparedOnly });
        return;
      case 'mockVivaSnapshotRequested':
        await this.mockViva.requestSnapshot();
        return;
      case 'mockVivaAnswerSubmitted':
        await this.mockViva.submitAnswer(
          message.payload.questionId,
          message.payload.answer
        );
        return;
      case 'mockVivaRetryEvaluation':
        await this.mockViva.retryEvaluation(message.payload.questionId);
        return;
      case 'mockVivaCancelEvaluation':
        this.mockViva.cancelEvaluation();
        return;
      case 'mockVivaAdvanceRequested':
        await this.mockViva.advance();
        return;
      case 'mockVivaEndRequested':
        await this.mockViva.end();
        return;
      case 'mockVivaHistoryRequested':
        await this.mockViva.pushHistory();
        return;
      case 'mockVivaClearHistoryRequested':
        await this.mockViva.clearHistory();
        return;
      case 'ready':
        // Reserved for future use.
        return;
    }
  }

  /**
   * Builds the per-file insight slice from the persisted profile and pushes
   * it to the webview. ALWAYS answers — legacy/off-record/legal-absent cases
   * produce an honest empty payload (explicit flags) instead of silence, so
   * the UI never waits for a reply that never comes.
   */
  private async sendFileInsights(relativePath: string): Promise<void> {
    const profile = await loadProfile(this.context);
    if (profile !== undefined && profile.schemaVersion !== 1) {
      // Unknown future schema: answer with the same honest empty payload.
      await this.postMessage({
        type: 'fileInsights',
        payload: { relativePath, hasContentLayer: false, onRecord: false, selectedForAnalysis: false },
      });
      return;
    }
    await this.postMessage({
      type: 'fileInsights',
      payload: buildFileInsights(profile, relativePath),
    });
  }

  private async sendCachedProfile(): Promise<void> {
    const profile = await loadProfile(this.context);
    if (profile && profile.schemaVersion === 1) {
      await this.postMessage({ type: 'analysis', payload: toSummary(profile) });
    }
  }

  private async openWorkspaceFile(relativePath: string): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder || !relativePath) return;
    try {
      const uri = vscode.Uri.joinPath(folder.uri, relativePath);
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: true });
    } catch {
      // Binary or missing file — silently ignore; VS Code may not preview it.
    }
  }

  // -------------------------------------------------------------------------
  // AI Project Assistant (P4.2) — real vscode wiring for the pure AiService
  // -------------------------------------------------------------------------

  /**
   * ONE runtime snapshot per AI action: resolved settings + a provider
   * registry wired with those SAME settings. The Ollama URL stays
   * revalidated inside the provider per request (P4.1c), remote processing
   * is gated by the resolved `aiAllowRemote` (P4.1d), and the Gemini key is
   * read from SecretStorage on every action so it never enters settings or
   * any webview message.
   */
  private async resolveAiRuntime(): Promise<AiRuntime> {
    const settings = this.resolveAiSettings();
    const geminiApiKey = await this.context.secrets.get(GEMINI_API_KEY_SECRET);
    return {
      settings,
      providers: {
        ollama: new OllamaProvider({
          ollamaUrl: settings.ollamaUrl,
          firstTokenTimeoutMs: settings.firstTokenTimeoutMs,
        }),
        'vscode-lm': new VsCodeLmProvider({
          allowRemote: settings.aiAllowRemote,
          firstTokenTimeoutMs: settings.firstTokenTimeoutMs,
        }),
        gemini: new GeminiProvider({
          apiKey: geminiApiKey ?? '',
          allowRemote: settings.aiAllowRemote,
          firstTokenTimeoutMs: settings.firstTokenTimeoutMs,
          deps: { discoveryCache: this.geminiDiscoveryCache },
        }),
      },
    };
  }

  /** Reads the raw vivaMate.* AI settings ONCE and resolves them (P4.1a). */
  private resolveAiSettings() {
    const config = vscode.workspace.getConfiguration('vivaMate');
    return resolveAiSettings({
      provider: config.get<unknown>('provider'),
      model: config.get<unknown>('model'),
      aiSharing: config.get<unknown>('aiSharing'),
      aiAllowRemote: config.get<unknown>('aiAllowRemote'),
      ollamaUrl: config.get<unknown>('ollamaUrl'),
      aiFirstTokenTimeoutSeconds: config.get<unknown>('aiFirstTokenTimeoutSeconds'),
    });
  }

  /**
   * THE approved context flow: the P4.1b builder with the persisted profile,
   * the SAME privacy rules and the SAME content budget the analysis pass
   * uses. No workspace files are read anywhere else in the AI path. The
   * cooperative signal flows into the reader so long selections abort fast.
   */
  private async buildApprovedContext(
    question: string,
    signal: AICancellationSignal
  ): Promise<AiContextPackage> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    const config = vscode.workspace.getConfiguration('vivaMate');
    // ONE budget definition (P3.2 resolveContentLimits) — no second budget.
    const contentLimits = resolveContentLimits({
      analysisBudgetKb: config.get<unknown>('analysisBudgetKb'),
      maxFileLines: config.get<unknown>('maxFileLines'),
    });
    const rules = createIgnoreRules({
      extraIgnores: config.get<string[]>('extraIgnores', []),
    });
    const profile =
      folder !== undefined ? await loadProfile(this.context) : undefined;
    return buildAiContext({
      question,
      sharing: this.resolveAiSettings().aiSharing,
      profile: folder !== undefined && profile?.schemaVersion === 1 ? profile : undefined,
      root: folder?.uri.fsPath ?? '',
      rules,
      maxFileLines: contentLimits.maxFileLines,
      budgetChars: contentLimits.totalMaxChars,
      signal,
    });
  }

  /**
   * Forward the fresh availability state to the Assistant UI.
   *
   * Provider resolution can reject (e.g. SecretStorage fails while reading
   * the Gemini key). A failure becomes an honest unavailable payload so the
   * webview is never left waiting, and no rejection — or secret-bearing
   * diagnostic — escapes to the fire-and-forget callers.
   */
  private async pushAiProviders(): Promise<void> {
    let payload: AiProvidersPayload;
    try {
      payload = await this.ai.describeProviders();
    } catch {
      payload = this.unavailableProvidersPayload();
    }
    try {
      await this.postMessage({ type: 'aiProviders', payload });
    } catch {
      // The webview was probably disposed mid-refresh; nothing can be
      // delivered, and error details are never logged or forwarded.
    }
  }

  /**
   * Degraded but honest status when provider resolution fails. Built ONLY
   * from pure configuration (never SecretStorage) and a fixed note: no error
   * text, provider detail or secret-bearing diagnostic reaches the webview.
   */
  private unavailableProvidersPayload(): AiProvidersPayload {
    const note = 'Provider status is temporarily unavailable — reload the panel to retry.';
    const providers: AiProviderStatus[] = IMPLEMENTED_PROVIDERS.map((kind) => ({
      kind,
      configured: false,
      note,
      models: [],
    }));
    try {
      const settings = this.resolveAiSettings();
      return {
        providers,
        selectedProvider: settings.provider,
        selectedModel: settings.model,
        ...(settings.deferredProvider
          ? { deferredProvider: settings.deferredProvider }
          : {}),
        sharing: settings.aiSharing,
        aiAllowRemote: settings.aiAllowRemote,
      };
    } catch {
      // Configuration is unreadable too — stay conservative, never throw.
      return {
        providers,
        selectedProvider: 'vscode-lm',
        selectedModel: '',
        sharing: 'structure-only',
        aiAllowRemote: false,
      };
    }
  }

  /**
   * Re-push provider availability to the webview. Used after the Gemini key
   * is saved or cleared so the Assistant reflects the change immediately —
   * the key itself is NEVER sent, only the resulting availability state.
   */
  async refreshAiProviders(): Promise<void> {
    await this.pushAiProviders();
  }

  /**
   * Student picked a DISCOVERED model. The provider travels WITH the model:
   * writing only `vivaMate.model` left `vivaMate.provider` pointing at a
   * different provider, so asks ran against the wrong backend (the P4.2
   * "UI shows Ollama, error mentions VS Code LM" failure). Deferred/unknown
   * provider values are rejected rather than written.
   */
  private async selectAiModel(provider: ProviderKind, modelId: string): Promise<void> {
    const patch = modelSelectionPatch(provider, modelId);
    if (patch === undefined) return;
    const config = vscode.workspace.getConfiguration('vivaMate');
    await config.update('provider', patch.provider, vscode.ConfigurationTarget.Workspace);
    await config.update('model', patch.model, vscode.ConfigurationTarget.Workspace);
    await this.pushAiProviders();
  }

  // -------------------------------------------------------------------------
  // Intelligent Viva Preparation (P4.3) — collected, validated, persisted
  // -------------------------------------------------------------------------

  /**
   * ONE collected AI run through the EXISTING service: runtime snapshot +
   * approved P4.1b context + configured provider/model + single-flight
   * (a newer generation or chat ask supersedes this one silently). The raw
   * model text is NEVER trusted: `parseVivaPreparation` is the trust
   * boundary; only a host-built snapshot reaches the UI or the store.
   */
  private async generateVivaPreparation(): Promise<void> {
    const outcome = await this.ai.collect(VIVA_CONTEXT_QUESTION, {
      systemSuffix: buildVivaTaskInstructions(),
      userTurn: VIVA_USER_TURN,
    });
    if (outcome.status === 'abandoned') {
      // A newer generation (or chat ask) superseded this one; the newer flow
      // reports. Nothing here may overwrite a fresher result.
      return;
    }
    if (outcome.status === 'failed') {
      await this.postMessage({
        type: 'vivaPreparationError',
        payload: { code: outcome.code, message: outcome.message },
      });
      return;
    }

    const parsed = parseVivaPreparation(outcome.text);
    if (!parsed.ok) {
      await this.postMessage({
        type: 'vivaPreparationError',
        payload: {
          code: 'badResponse',
          message: `The model response could not be used as a preparation — ${parsed.reason}`,
        },
      });
      return;
    }

    // Fresh generation: progress marks start over (the UI confirms BEFORE
    // sending this request that existing progress will be replaced).
    const snapshot: VivaPreparationSnapshot = {
      schemaVersion: 1,
      generatedAt: parsed.preparation.generatedAt,
      provider: outcome.info.provider,
      modelLabel: outcome.info.modelLabel,
      sharing: outcome.info.sharing,
      aiAllowRemote: outcome.info.aiAllowRemote,
      categories: parsed.preparation.categories,
      preparedIds: [],
    };
    await savePreparation(this.context, snapshot);
    await this.postMessage({ type: 'vivaPreparation', payload: snapshot });
  }

  /** Pushes the persisted snapshot (no-op when none exists). */
  private async pushVivaPreparation(): Promise<void> {
    const snapshot = await loadPreparation(this.context);
    if (snapshot !== undefined) {
      await this.postMessage({ type: 'vivaPreparation', payload: snapshot });
    }
  }

  /**
   * Progress marks persist via the host store; the webview already applied
   * the change optimistically, so this is quiet persistence — no pushback
   * on each toggle.
   */
  private async setVivaPrepared(questionId: string, prepared: boolean): Promise<void> {
    const snapshot = await loadPreparation(this.context);
    if (snapshot === undefined) return;
    const without = snapshot.preparedIds.filter((id) => id !== questionId);
    snapshot.preparedIds = prepared ? [...without, questionId] : without;
    await savePreparation(this.context, snapshot);
  }

  private getHtml(webview: vscode.Webview): string {
    if (!this.html) {
      const file = path.join(this.context.extensionUri.fsPath, 'dist', 'webview', 'index.html');
      this.html = fs.readFileSync(file, 'utf8');
    }

    // Nonce (number-used-once) for the strict CSP.
    const nonce = randomBytes(16).toString('hex');
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview', 'main.js')
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview', 'styles.css')
    );

    // Fail-closed: throws if a placeholder is left over or the CSP meta is
    // missing/incomplete, instead of loading an unprotected webview.
    return renderWebviewHtml({
      template: this.html,
      nonce,
      scriptUri: scriptUri.toString(),
      styleUri: styleUri.toString(),
      cspSource: webview.cspSource,
    });
  }
}
