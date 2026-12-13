/**
 * Persists the AI-generated Viva Preparation and the student's progress
 * marks in VS Code's per-workspace storage (context.storageUri) — the same
 * private store `analysis.json` uses (profileStore pattern). Nothing here
 * ever leaves the machine; the webview holds NO viva state of its own, it
 * renders whatever snapshot the host pushes.
 *
 * Regeneration REPLACES the snapshot and resets progress (confirmed in the
 * UI first — student work is never silently overwritten). The stored
 * content is AI-generated text ABOUT the project, not project source.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { VivaPreparationSnapshot } from '../ui/messages';

const PREPARATION_FILE = 'vivaPreparation.json';

function storageDir(context: vscode.ExtensionContext): string | undefined {
  if (!context.storageUri) return undefined; // no workspace storage (no folder open)
  return context.storageUri.fsPath;
}

export async function savePreparation(
  context: vscode.ExtensionContext,
  snapshot: VivaPreparationSnapshot
): Promise<void> {
  const dir = storageDir(context);
  if (!dir) return; // nothing usable to persist against — session-only
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(
    path.join(dir, PREPARATION_FILE),
    JSON.stringify(snapshot, null, 2),
    'utf8'
  );
}

export async function loadPreparation(
  context: vscode.ExtensionContext
): Promise<VivaPreparationSnapshot | undefined> {
  const dir = storageDir(context);
  if (!dir) return undefined;
  try {
    const raw = await fs.promises.readFile(path.join(dir, PREPARATION_FILE), 'utf8');
    const blob = JSON.parse(raw) as { schemaVersion?: unknown; categories?: unknown } | null;
    // Structural gate: an unknown future schema is treated as absent, not trusted.
    if (
      blob === null ||
      blob.schemaVersion !== 1 ||
      !Array.isArray(blob.categories) ||
      blob.categories.length === 0
    ) {
      return undefined;
    }
    return blob as VivaPreparationSnapshot;
  } catch {
    return undefined; // missing/corrupt file — honest "no preparation yet"
  }
}

export async function clearPreparation(context: vscode.ExtensionContext): Promise<void> {
  const dir = storageDir(context);
  if (!dir) return;
  try {
    await fs.promises.rm(path.join(dir, PREPARATION_FILE), { force: true });
  } catch {
    // Absent file / cleanup failure is non-fatal.
  }
}
