/**
 * Structure context assembly (P4.1b) — sanitized project facts only.
 *
 * Everything here comes straight from the P3.x profile — the SAME data the
 * Overview panel already displays:
 * - workspace NAME (basename only — the profile never stores absolute paths),
 * - detected ecosystems (manifest basenames → ecosystem labels),
 * - dependency NAMES (profile.technologies — sanitized in P3.x already),
 * - language statistics (names + counts),
 * - entry points and kept top-level folders (relative POSIX paths only),
 * - question-relevant symbol NAMES (kind + name + file — never bodies),
 * - sanitized configuration insights (paths, formats, structural types;
 *   values are the whitelist `safeValue`s configInsights already vets).
 *
 * Fabrication rules:
 * - a missing profile yields no facts and an explicit notice — the caller
 *   never receives invented content;
 * - question tokens only FILTER which pre-existing symbol names are listed;
 *   tokens never cause facts to be invented or files to be read.
 *
 * Pure module — deterministic, no `vscode`, no fs.
 */
import type { ProjectProfile } from '../analysis/profile';
import type { ConfigEntry } from '../analysis/configInsights';
import { MIN_TOKEN_LENGTH, nameAtoms } from './relevance';

export interface StructureResult {
  /** Ready-to-embed sanitized text (possibly empty when nothing to share). */
  text: string;
  /** Number of DISTINCT project file paths appearing in `text`. */
  filesListed: number;
  /** True when `text` was cut by the character budget. */
  truncated: boolean;
  /** File paths embedded in `text` (for exact filesShared accounting). */
  listedPaths: readonly string[];
}

/** Caps that keep the structure text bounded and cheap. */
export const STRUCTURE_CAPS = {
  maxSymbols: 20,
  maxConfigs: 6,
  maxConfigEntries: 8,
  maxTopFolders: 12,
  maxPathCharsPerList: 400,
} as const;

/** TRUE when the symbol name mentions ANY token (exact atom or prefix). */
function symbolMatchesQuestion(name: string, tokens: readonly string[]): boolean {
  const atoms = nameAtoms(name);
  for (const token of tokens) {
    for (const atom of atoms) {
      if (
        atom === token ||
        atom.startsWith(token) ||
        (atom.length >= MIN_TOKEN_LENGTH && token.startsWith(atom))
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Joins list items safely within a char allowance (`,` separated). */
function joinCapped(items: readonly string[], maxChars: number): { text: string; items: string[]; cut: boolean } {
  let text = '';
  const kept: string[] = [];
  let cut = false;
  for (const item of items) {
    const next = text.length === 0 ? item : `${text}, ${item}`;
    if (next.length > maxChars) {
      cut = true;
      break;
    }
    text = next;
    kept.push(item);
  }
  return { text, items: kept, cut };
}

/** Formats ONE sanitized config entry (never a raw value). */
function formatConfigEntry(entry: ConfigEntry): string {
  const kind = entry.redacted ? 'REDACTED' : entry.type;
  const value = entry.redacted ? '' : entry.safeValue !== undefined ? ` = ${entry.safeValue}` : '';
  return `${entry.path}: ${kind}${value}`;
}

/**
 * Builds the structure-only context. `budgetChars` is the hard ceiling for
 * `text` — truncation happens at a LINE boundary (never mid-fact) and is
 * reported. Empty profile → empty text + no facts invented.
 */
export function buildStructureContext(
  profile: ProjectProfile | undefined,
  tokens: readonly string[],
  budgetChars: number
): StructureResult {
  const lines: string[] = [];
  const listedPaths = new Set<string>();
  let cut = false;
  const push = (line: string): void => {
    if (cutsBudget(line)) return;
    lines.push(line);
  };
  const fitsBudget = (line: string): number =>
    budgetChars - (lines.join('\n').length + (lines.length > 0 ? 1 : 0) + line.length);
  function cutsBudget(line: string): boolean {
    if (fitsBudget(line) < 0) {
      cut = true;
      return true;
    }
    return false;
  }

  if (!profile) {
    return { text: '', filesListed: 0, truncated: false, listedPaths: [] };
  }

  push(`Project: ${profile.workspaceName}`);

  const ecosystems = [...new Set(profile.manifests.map((m) => m.ecosystem))].sort();
  if (ecosystems.length > 0) {
    push(`Type: ${ecosystems.join(', ')}`);
    for (const manifest of profile.manifests) {
      push(`- manifest ${manifest.relativePath} (${manifest.ecosystem})`);
      listedPaths.add(manifest.relativePath);
    }
  }

  if (profile.technologies?.length) {
    const deps = joinCapped(profile.technologies, STRUCTURE_CAPS.maxPathCharsPerList);
    push(`Dependencies: ${deps.text}`);
  }

  const langs = profile.languages.slice(0, 8);
  if (langs.length > 0) {
    push(`Languages: ${langs.map((l) => `${l.name} (${l.files})`).join(', ')}`);
  }

  if (profile.entryPoints.length > 0) {
    for (const entry of profile.entryPoints) {
      push(`- entry point ${entry}`);
      listedPaths.add(entry);
    }
  }

  if (profile.allFiles?.length) {
    const topFolders = [
      ...new Set(
        profile.allFiles.map((f) => (f.relativePath.includes('/') ? f.relativePath.split('/')[0] : '.'))
      ),
    ]
      .sort()
      .slice(0, STRUCTURE_CAPS.maxTopFolders);
    push(`Top-level folders: ${topFolders.join(', ')}`);
  }

  const relevantFiles = profile.keyFiles.slice(0, 12);
  if (relevantFiles.length > 0) {
    push('Key files (analysis-selected):');
    for (const keyFile of relevantFiles) {
      push(`- ${keyFile}`);
      listedPaths.add(keyFile);
    }
  }

  // Question-relevant symbol NAMES from the profile's content layer.
  if (tokens.length > 0 && profile.content?.symbols?.length) {
    const matched: string[] = [];
    let scanned = 0;
    for (const fileSymbols of profile.content.symbols) {
      if (matched.length >= STRUCTURE_CAPS.maxSymbols || scanned >= 40) break;
      scanned += 1;
      if (fileSymbols.source === 'unsupported') continue;
      const collect = (list: typeof fileSymbols.symbols): void => {
        for (const symbol of list) {
          if (matched.length >= STRUCTURE_CAPS.maxSymbols) return;
          if (symbolMatchesQuestion(symbol.name, tokens)) {
            matched.push(`${symbol.kind} ${symbol.name} (${fileSymbols.relativePath})`);
            listedPaths.add(fileSymbols.relativePath);
          }
          if (symbol.children) collect(symbol.children);
          if (matched.length >= STRUCTURE_CAPS.maxSymbols) return;
        }
      };
      collect(fileSymbols.symbols);
    }
    if (matched.length > 0) {
      push('Question-related symbols (names only):');
      for (const line of matched) push(`- ${line}`);
    }
  }

  // Sanitized config insights (deny-by-default data from P3.2).
  if (profile.content?.configs?.length) {
    push('Configuration insights (structure only):');
    for (const config of profile.content.configs.slice(0, STRUCTURE_CAPS.maxConfigs)) {
      push(`- ${config.relativePath} [${config.format}]`);
      listedPaths.add(config.relativePath);
      for (const entry of config.entries.slice(0, STRUCTURE_CAPS.maxConfigEntries)) {
        push(`  * ${formatConfigEntry(entry)}`);
      }
    }
  }

  let text = lines.join('\n');
  let truncated = cut;
  if (text.length > budgetChars) {
    const slice = text.slice(0, Math.max(0, budgetChars));
    const lastLineEnd = slice.lastIndexOf('\n');
    text = lastLineEnd > 0 ? slice.slice(0, lastLineEnd) : '';
    truncated = true;
  }
  const keptPaths = new Set(
    [...listedPaths].filter((p) => text.includes(p))
  );
  return {
    text,
    filesListed: keptPaths.size,
    truncated,
    listedPaths: [...keptPaths],
  };
}
