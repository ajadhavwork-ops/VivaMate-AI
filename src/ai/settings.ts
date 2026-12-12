/**
 * AI settings resolution (P4.1a) — pure, unit-testable, no `vscode` import.
 *
 * Follows the exact conventions of `src/analysis/scanSettings.ts`:
 * - every setting is validated defensively; invalid values fall back to the
 *   documented default instead of surfacing raw user input;
 * - bounds mirror the values declared in package.json so a hand-edited
 *   settings file can never push behavior outside documented ranges;
 * - nothing unlimited, nothing silent: fallbacks that the UI may need to
 *   explain are recorded on the resolved object, not hidden.
 *
 * Privacy semantics of the sharing modes (contract for P4.1b+):
 * - `none`:            NO project information is included in any prompt —
 *                      only the user's question (plus a zero-project system
 *                      instruction) reaches the provider;
 * - `structure-only`:  sanitized project structure and technology summaries
 *                      (names, counts, languages, dependency NAMES — the
 *                      exact data `AnalysisSummary` already publicizes);
 *                      never file content;
 * - `relevant-files`:  structure summaries PLUS excerpts of a small set of
 *                      relevant, consented, privacy-re-checked source files
 *                      (P4.1b contextBuilder responsibility).
 * Remote providers additionally require `aiAllowRemote: true` before any
 * prompt is sent — disabled by default, per the confirmed architecture.
 */
import type { ProviderKind } from './types';

// ---------------------------------------------------------------------------
// Sharing modes
// ---------------------------------------------------------------------------

export type AiSharingKind = 'none' | 'structure-only' | 'relevant-files';

export const AI_SHARING_MODES: readonly AiSharingKind[] = [
  'none',
  'structure-only',
  'relevant-files',
];

export const DEFAULT_AI_SHARING: AiSharingKind = 'structure-only';

/** Narrowing guard used by both the resolver and the UI layer. */
export function isAiSharingKind(value: unknown): value is AiSharingKind {
  return (
    typeof value === 'string' &&
    (AI_SHARING_MODES as readonly string[]).includes(value)
  );
}

/** Narrowing guard for the implemented provider kinds. */
export function isProviderKind(value: unknown): value is ProviderKind {
  return value === 'vscode-lm' || value === 'ollama' || value === 'gemini';
}

/**
 * Declared in settings but DEFERRED (not implemented in P4.1a).
 * The resolver must never silently pretend this is usable: it falls back
 * to the default provider and carries a marker so the UI can say
 * "configured but not implemented".
 */
export const DEFERRED_PROVIDER = 'openai-compatible' as const;

// ---------------------------------------------------------------------------
// First-token timeout
// ---------------------------------------------------------------------------

export const AI_TIMEOUT_BOUNDS = { min: 5, max: 600, default: 60 } as const; // seconds

/** Clamps the seconds value like `clampLimit` — non-numeric falls back. */
export function clampTimeoutSeconds(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.min(
      AI_TIMEOUT_BOUNDS.max,
      Math.max(AI_TIMEOUT_BOUNDS.min, Math.round(value))
    );
  }
  return AI_TIMEOUT_BOUNDS.default;
}

// ---------------------------------------------------------------------------
// Ollama URL — loopback-only validation
// ---------------------------------------------------------------------------

export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';

export type OllamaUrlCheck =
  | { ok: true; /** Normalized origin, safe to hand to the HTTP adapter. */ url: string }
  | { ok: false; /** One honest reason, surfaced in status notes. */ reason: string };

const REASONS = {
  notString: 'not a string (fell back to default)',
  parse: 'not a valid URL (fell back to default)',
  scheme: 'protocol must be http or https (fell back to default)',
  credentials: 'URL must not embed credentials (fell back to default)',
  path: 'URL must have no path, query or fragment (fell back to default)',
  host: 'host must be localhost or a loopback IP address (fell back to default)',
} as const;

/**
 * Loopback-only validators. The URL parser's own canonicalization is the
 * SINGLE authority for hostname shape, so alias forms (decimal IP literals
 * like `2130706433`, octal like `0177.0.0.1`, trailing dots, upper case)
 * are normalized BEFORE the loopback check and cannot bypass it:
 * they either canonicalize to a loopback (accepted, correctly) or to a
 * public IP / non-IP hostname (rejected).
 */
function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();

  // Bare "localhost" exactly — never "localhost.evil.com" style suffixes.
  if (host === 'localhost') return true;

  // Bracketed IPv6 (URL keeps the brackets in .hostname).
  if (host.startsWith('[') && host.endsWith(']')) {
    return isLoopbackIpv6(host.slice(1, -1));
  }

  // IPv4 literal — whatwg canonicalization yields plain dotted quads for
  // valid IP literals and keeps everything else as a (rejectable) name.
  const parts = host.split('.');
  if (parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p))) {
    const octets = parts.map((p) => Number(p));
    return octets.every((n) => n <= 255) && octets[0] === 127; // 127.0.0.0/8
  }
  return false;
}

/** Accepts ::1 and IPv4-mapped loopback (::ffff:127.x.x.x) in any textual form. */
function isLoopbackIpv6(address: string): boolean {
  const bytes = parseIPv6ToBytes(address);
  if (!bytes) return false;

  // ::1 — every byte zero except the last.
  const isLoopbackV6 = bytes.every((b, i) => (i === 15 ? b === 1 : b === 0));
  // ::ffff:a.b.c.d — IPv4-mapped; loopback iff first v4 octet is 127.
  const isMappedLoopback =
    bytes.slice(0, 10).every((b) => b === 0) &&
    bytes[10] === 0xff && bytes[11] === 0xff &&
    bytes[12] === 127;

  return isLoopbackV6 || isMappedLoopback;
}

/**
 * Textual IPv6 → 16 bytes, supporting simple and '::'-compressing forms and
 * optional embedded IPv4 tails (`::ffff:127.0.0.1` or `::ffff:7f00:1`).
 * Returns undefined for anything unparseable (never guesses).
 */
function parseIPv6ToBytes(text: string): Uint8Array | undefined {
  const double = text.indexOf('::');
  const groups: number[] = [];
  const readGroup = (token: string): number | undefined => {
    if (/^[0-9a-fA-F]{1,4}$/.test(token)) return parseInt(token, 16);
    return undefined;
  };

  const partsSide = (side: string): number[] | undefined => {
    if (side === '') return [];
    const out: number[] = [];
    for (const token of side.split(':')) {
      const hex = readGroup(token);
      if (hex !== undefined) {
        out.push(hex);
        continue;
      }
      // Embedded IPv4 tail (dotted quad) as the LAST group or two.
      const v4 = token.split('.');
      if (v4.length === 4 && v4.every((p) => /^\d{1,3}$/.test(p))) {
        const octets = v4.map((p) => Number(p));
        if (octets.some((n) => n > 255)) return undefined;
        const [o0, o1, o2, o3] = octets;
        if (o0 === undefined || o1 === undefined || o2 === undefined || o3 === undefined) {
          return undefined;
        }
        out.push((o0 << 8) | o1);
        out.push((o2 << 8) | o3);
        continue;
      }
      // `7f00:1` style AFTER an earlier group is not how compression works —
      // hex tokens are only single groups; any multi-part hex here is invalid.
      return undefined;
    }
    return out;
  };

  if (double === -1) {
    const head = partsSide(text);
    if (!head || head.length !== 8) return undefined;
    groups.push(...head);
  } else {
    const head = partsSide(text.slice(0, double));
    const tail = partsSide(text.slice(double + 2));
    if (!head || !tail) return undefined;
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return undefined; // '::' must stand for at least one group
    groups.push(...head, ...new Array<number>(fill).fill(0), ...tail);
  }

  const bytes = new Uint8Array(16);
  groups.forEach((g, i) => {
    bytes[i * 2] = g >> 8;
    bytes[i * 2 + 1] = g & 0xff;
  });
  return bytes;
}

/**
 * Validates a raw `vivaMate.ollamaUrl` value.
 *
 * Rules:
 * - must parse as a URL (Node rejects nonsensical hosts outright);
 * - protocol must be http/https;
 * - no embedded credentials (username/password);
 * - no path, query or fragment — the origin is the whole point of contact;
 * - hostname must be exact `localhost` or a loopback IP literal after
 *   canonicalization (IPv4 127.0.0.0/8, IPv6 ::1, IPv4-mapped ::ffff:127/104).
 */
export function validateOllamaUrl(raw: unknown): OllamaUrlCheck {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, reason: REASONS.notString };
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, reason: REASONS.parse };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: REASONS.scheme };
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, reason: REASONS.credentials };
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    return { ok: false, reason: REASONS.path };
  }
  if (url.search !== '' || url.hash !== '') {
    return { ok: false, reason: REASONS.path };
  }
  if (!isLoopbackHostname(url.hostname)) {
    return { ok: false, reason: REASONS.host };
  }
  // Origin drops any incidental normalization noise; always ends without '/'.
  return { ok: true, url: url.origin };
}

// ---------------------------------------------------------------------------
// Resolver
// ---------------------------------------------------------------------------

export interface RawAiSettings {
  provider?: unknown;
  model?: unknown;
  aiSharing?: unknown;
  aiAllowRemote?: unknown;
  ollamaUrl?: unknown;
  aiFirstTokenTimeoutSeconds?: unknown;
}

export interface ResolvedAiSettings {
  /** Always an IMPLEMENTED provider — never `openai-compatible`. */
  provider: ProviderKind;
  /** The raw configured value (kept for honest diagnostics). */
  providerRaw: string;
  /**
   * Present when the configured provider is declared-in-settings but
   * deferred — the resolver falls back to the default rather than
   * pretending the deferred provider works.
   */
  deferredProvider?: typeof DEFERRED_PROVIDER;
  /** Free-form model id ('' = provider default). Length-capped defensively. */
  model: string;
  aiSharing: AiSharingKind;
  aiAllowRemote: boolean;
  /** Normalized ORIGIN of the Ollama base URL (loopback-only). */
  ollamaUrl: string;
  /** True when a raw Ollama URL was configured but REJECTED — default used. */
  ollamaUrlInvalid?: boolean;
  /** Why the URL was rejected (ready for a status note). */
  ollamaUrlRejectionReason?: string;
  /** Resolved from seconds (bounds-clamped). */
  firstTokenTimeoutMs: number;
}

const MAX_MODEL_LENGTH = 200;

function asModelId(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  // Cheap guard against accidentally pasted multi-line junk; ids are short.
  return text.length > MAX_MODEL_LENGTH ? text.slice(0, MAX_MODEL_LENGTH) : text;
}

/** Resolves all AI settings with defaults + bounds + fallback markers. */
export function resolveAiSettings(raw: RawAiSettings = {}): ResolvedAiSettings {
  const providerRaw = typeof raw.provider === 'string' ? raw.provider : '';

  let provider: ProviderKind = 'vscode-lm'; // documented default
  let deferredProvider: ResolvedAiSettings['deferredProvider'];
  if (isProviderKind(raw.provider)) {
    provider = raw.provider;
  } else if (providerRaw === DEFERRED_PROVIDER) {
    // Declared-but-deferred: keep the honest marker, use the default provider.
    deferredProvider = 'openai-compatible';
  }
  // anything else → default, no marker (unknown values are simply invalid)

  // Unset vs invalid are different states: an unset setting silently uses
  // the documented default; a CONFIGURED-but-rejected value also falls back
  // but carries the honest marker so the UI can explain why.
  const base: Omit<
    ResolvedAiSettings,
    'ollamaUrl' | 'ollamaUrlInvalid' | 'ollamaUrlRejectionReason'
  > = {
    provider,
    providerRaw,
    ...(deferredProvider ? { deferredProvider } : {}),
    model: asModelId(raw.model),
    aiSharing: isAiSharingKind(raw.aiSharing) ? raw.aiSharing : DEFAULT_AI_SHARING,
    aiAllowRemote: typeof raw.aiAllowRemote === 'boolean' ? raw.aiAllowRemote : false,
    firstTokenTimeoutMs: clampTimeoutSeconds(raw.aiFirstTokenTimeoutSeconds) * 1000,
  };

  if (raw.ollamaUrl === undefined || raw.ollamaUrl === null) {
    return { ...base, ollamaUrl: DEFAULT_OLLAMA_URL };
  }
  const urlCheck = validateOllamaUrl(raw.ollamaUrl);
  if (urlCheck.ok) {
    return { ...base, ollamaUrl: urlCheck.url };
  }
  return {
    ...base,
    ollamaUrl: DEFAULT_OLLAMA_URL,
    ollamaUrlInvalid: true,
    ollamaUrlRejectionReason: urlCheck.reason,
  };
}
