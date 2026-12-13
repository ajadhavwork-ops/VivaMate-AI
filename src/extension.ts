import * as vscode from 'vscode';
import { PanelHost } from './ui/panelHost';
import { analyzeWorkspace } from './commands/analyzeWorkspace';
import { GEMINI_API_KEY_SECRET } from './ai/geminiSecret';

export function activate(context: vscode.ExtensionContext): void {
  const host = new PanelHost(context);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      PanelHost.viewId,
      host,
      { webviewOptions: { retainContextWhenHidden: false } }
    ),
    vscode.commands.registerCommand('vivaMate.focusPanel', async () => {
      await vscode.commands.executeCommand('vivaMate.panel.focus');
    }),
    vscode.commands.registerCommand('vivaMate.analyze', async () => {
      await analyzeWorkspace(context, host);
    }),
    // Gemini API key: SecretStorage only — the value never enters settings,
    // source, logs or any webview message.
    vscode.commands.registerCommand('vivaMate.setGeminiApiKey', async () => {
      const entered = await vscode.window.showInputBox({
        title: 'VivaMate: Set Gemini API Key',
        prompt:
          'Paste your Gemini API key. It is stored in VS Code SecretStorage and never shown to the webview.',
        password: true,
        ignoreFocusOut: true,
        placeHolder: 'Gemini API key',
      });
      if (entered === undefined) return; // dismissed — nothing saved
      const key = entered.trim();
      if (key === '') {
        await vscode.window.showWarningMessage(
          'Gemini API key was not saved: the value was empty.'
        );
        return;
      }
      await context.secrets.store(GEMINI_API_KEY_SECRET, key);
      // Show the confirmation immediately; discovery can take seconds and
      // must never delay (or fail) the saved-key notice. The refresh runs
      // best-effort: its rejection is swallowed so the command cannot reject
      // and no secret material is ever surfaced.
      const confirmation = vscode.window.showInformationMessage('Gemini API key saved.');
      void host.refreshAiProviders().catch(() => undefined);
      await confirmation;
    }),
    vscode.commands.registerCommand('vivaMate.clearGeminiApiKey', async () => {
      await context.secrets.delete(GEMINI_API_KEY_SECRET);
      await host.refreshAiProviders();
      await vscode.window.showInformationMessage('Gemini API key removed.');
    })
  );
}

export function deactivate(): void {
  // Nothing to clean up yet.
}
