/**
 * Persists completed Mock Viva sessions in VS Code's per-workspace storage
 * (`context.storageUri`), the same private store pattern used by
 * `vivaPreparationStore` and `profileStore`.
 *
 * This module is persistence ONLY:
 * - completed records are validated through `parseMockVivaHistory` (the domain
 *   trust boundary) before they are written;
 * - at most 20 sessions are retained, newest first;
 * - missing/corrupt history is treated as empty rather than fatal;
 * - filesystem failures never throw to the caller. `saveMockVivaSession`
 *   reports an honest, path-free failure so the session flow can say the viva
 *   was completed but not saved.
 *
 * Nothing here leaves the machine. Raw filesystem errors are deliberately
 * never logged or surfaced: they can contain absolute paths.
 */
import * as fs from 'fs';
import * as path from 'path';
import type * as vscode from 'vscode';
import {
  MOCK_VIVA_LIMITS,
  parseMockVivaHistory,
  type MockVivaSessionRecord,
} from './mockViva';

export const MOCK_VIVA_SESSIONS_FILE = 'mockVivaSessions.json';

/** Narrow filesystem seam so failure behavior is unit-testable. */
export interface MockVivaStoreFs {
  readFile(filePath: string): Promise<string>;
  writeFile(filePath: string, data: string): Promise<void>;
  mkdir(dirPath: string): Promise<void>;
  remove(filePath: string): Promise<void>;
}

const defaultFs: MockVivaStoreFs = {
  async readFile(filePath: string): Promise<string> {
    return fs.promises.readFile(filePath, 'utf8');
  },
  async writeFile(filePath: string, data: string): Promise<void> {
    await fs.promises.writeFile(filePath, data, 'utf8');
  },
  async mkdir(dirPath: string): Promise<void> {
    await fs.promises.mkdir(dirPath, { recursive: true });
  },
  async remove(filePath: string): Promise<void> {
    await fs.promises.rm(filePath, { force: true });
  },
};

export type MockVivaSaveFailureCode =
  | 'noStorage'
  | 'invalidRecord'
  | 'readFailed'
  | 'writeFailed';

export type MockVivaSaveResult =
  | { ok: true }
  | {
      ok: false;
      code: MockVivaSaveFailureCode;
      /** Safe to show: never contains a path or raw filesystem error. */
      message: string;
    };

const FAILURE_MESSAGES: Readonly<Record<MockVivaSaveFailureCode, string>> = {
  noStorage:
    'The completed mock viva was not saved because workspace storage is unavailable.',
  invalidRecord:
    'The completed mock viva was not saved because its record was invalid.',
  readFailed:
    'The completed mock viva was not saved because existing history could not be read.',
  writeFailed:
    'The completed mock viva was not saved because workspace storage could not be written.',
};

function failure(code: MockVivaSaveFailureCode): MockVivaSaveResult {
  return { ok: false, code, message: FAILURE_MESSAGES[code] };
}

function storageDir(context: vscode.ExtensionContext): string | undefined {
  const dir = context.storageUri?.fsPath;
  return dir ? dir : undefined; // no workspace storage (no folder open)
}

function sessionsPath(context: vscode.ExtensionContext): string | undefined {
  const dir = storageDir(context);
  return dir === undefined ? undefined : path.join(dir, MOCK_VIVA_SESSIONS_FILE);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function isMissingFile(error: unknown): boolean {
  return asRecord(error)?.['code'] === 'ENOENT';
}

function timestampOf(value: unknown): number {
  const record = asRecord(value);
  if (record === undefined) return Number.NEGATIVE_INFINITY;
  const finishedAt = record['finishedAt'];
  if (typeof finishedAt !== 'string') return Number.NEGATIVE_INFINITY;
  const time = Date.parse(finishedAt);
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

/**
 * Orders the RAW session array newest-first BEFORE domain validation. This
 * matters because `parseMockVivaHistory` caps at 20 records: validating an
 * older-but-first list would otherwise discard the newest sessions.
 * All actual field validation still happens in `parseMockVivaHistory`.
 */
function orderRawHistoryNewestFirst(raw: unknown): unknown {
  const file = asRecord(raw);
  if (file === undefined) return raw;
  const sessions = file['sessions'];
  if (!Array.isArray(sessions)) return raw;

  const ordered = sessions
    .map((session, index) => ({
      session,
      index,
      time: timestampOf(session),
    }))
    .sort((left, right) =>
      left.time === right.time
        ? left.index - right.index
        : right.time - left.time
    )
    .map((entry) => entry.session);

  return { ...file, sessions: ordered };
}

function compareNewestFirst(
  left: MockVivaSessionRecord,
  right: MockVivaSessionRecord
): number {
  const leftTime = timestampOf(left);
  const rightTime = timestampOf(right);
  if (leftTime === rightTime) return 0;
  return leftTime > rightTime ? -1 : 1;
}

/** Validates stored history and returns it newest-first (max 20). */
function normalizeHistory(raw: unknown): MockVivaSessionRecord[] {
  const validated = parseMockVivaHistory(orderRawHistoryNewestFirst(raw));
  return validated.sort(compareNewestFirst);
}

function mergeNewestFirst(
  incoming: MockVivaSessionRecord,
  existing: readonly MockVivaSessionRecord[]
): MockVivaSessionRecord[] {
  const byId = new Map<string, MockVivaSessionRecord>();
  byId.set(incoming.sessionId, incoming);
  for (const record of existing) {
    if (!byId.has(record.sessionId)) byId.set(record.sessionId, record);
  }
  return [...byId.values()]
    .sort(compareNewestFirst)
    .slice(0, MOCK_VIVA_LIMITS.historySessions);
}

/**
 * Reads and validates the stored history.
 * Returns `undefined` only for a real read failure (so a later save does not
 * silently overwrite history it could not inspect).
 */
async function readHistory(
  filePath: string,
  deps: MockVivaStoreFs
): Promise<MockVivaSessionRecord[] | undefined> {
  let raw: string;
  try {
    raw = await deps.readFile(filePath);
  } catch (error) {
    return isMissingFile(error) ? [] : undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return []; // invalid JSON is corrupt history, not an I/O failure
  }
  return normalizeHistory(parsed);
}

/** Loads validated completed sessions, newest first (max 20). Never throws. */
export async function loadMockVivaSessions(
  context: vscode.ExtensionContext,
  deps: MockVivaStoreFs = defaultFs
): Promise<MockVivaSessionRecord[]> {
  const filePath = sessionsPath(context);
  if (filePath === undefined) return [];
  return (await readHistory(filePath, deps)) ?? [];
}

/**
 * Validates and persists one completed session, newest first, capped at 20.
 * Existing corrupt history is replaced by the valid records plus this session.
 * Never throws; on failure the caller can report "completed but not saved".
 */
export async function saveMockVivaSession(
  context: vscode.ExtensionContext,
  record: MockVivaSessionRecord,
  deps: MockVivaStoreFs = defaultFs
): Promise<MockVivaSaveResult> {
  const filePath = sessionsPath(context);
  if (filePath === undefined) return failure('noStorage');

  // Reuse the domain validator: never persist an unchecked/partly trusted
  // record, and never trust a summary supplied by outside code.
  const incoming = parseMockVivaHistory({
    schemaVersion: 1,
    sessions: [record],
  })[0];
  if (incoming === undefined) return failure('invalidRecord');

  const existing = await readHistory(filePath, deps);
  if (existing === undefined) return failure('readFailed');

  const sessions = mergeNewestFirst(incoming, existing);
  try {
    await deps.mkdir(path.dirname(filePath));
    await deps.writeFile(
      filePath,
      JSON.stringify({ schemaVersion: 1, sessions }, null, 2)
    );
  } catch {
    return failure('writeFailed');
  }
  return { ok: true };
}

/** Removes the stored history. Missing files and cleanup failures are safe. */
export async function clearMockVivaSessions(
  context: vscode.ExtensionContext,
  deps: MockVivaStoreFs = defaultFs
): Promise<void> {
  const filePath = sessionsPath(context);
  if (filePath === undefined) return;
  try {
    await deps.remove(filePath);
  } catch {
    // Non-fatal: there is nothing useful to report or retry here.
  }
}
