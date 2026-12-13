/**
 * Gemini provider — the ONLY module in the AI provider layer that speaks
 * HTTP to Google's Gemini API (Generative Language API, `v1beta`).
 *
 * Contract fidelity (src/ai/types.ts, implemented verbatim):
 * - `listModels()` ALWAYS resolves — `[]` means "none available now";
 *   failures become an honest `statusNote()`, never an exception;
 * - `stream()` never throws across its boundary — every failure is exactly
 *   ONE terminal `error` event, success is exactly ONE terminal `done`
 *   event, and no stream ever emits both;
 * - text deltas incrementally, chars as counted, `elapsedMs` measured.
 *
 * Security posture:
 * - the API key travels ONLY in the `x-goog-api-key` request header — it is
 *   never placed in a URL, never returned by `statusNote()`, never logged,
 *   and every diagnostic passage is redacted BEFORE truncation;
 * - requests use `redirect: 'error'`, and a response whose final URL left
 *   the Gemini API origin is refused outright;
 * - only `https://generativelanguage.googleapis.com/v1beta/models` (list)
 *   and `.../models/{id}:streamGenerateContent?alt=sse` (stream) are
 *   contacted; model ids are validated against a conservative charset so a
 *   hostile setting value cannot inject path segments or query strings;
 * - error excerpts are bounded to 200 characters (redacted first).
 *
 * Privacy posture (fail closed):
 * - Gemini models process content off-machine, so every discovered model is
 *   labelled `processing: 'remote'`;
 * - `allowRemote` comes from the resolved `vivaMate.aiAllowRemote` setting
 *   (default OFF). When it is off, discovery yields `[]` and `stream()`
 *   fails with ONE `consentDenied` error BEFORE any network contact.
 *
 * Honest API mapping (documented, not hidden):
 * - `systemPrompt` → `systemInstruction.parts[].text` (omitted when empty);
 * - assistant turns → Gemini role `model`, user turns → role `user`;
 * - `maxOutputTokens` → `generationConfig.maxOutputTokens`;
 * - no implicit default model is invented: an empty/unknown model fails
 *   with `noModel` (mirrors Ollama and VS Code Language Model).
 *
 * Testability: `fetch` and the timer are injectable; defaults are
 * `globalThis.fetch` and `setTimeout`. No network or API key is needed for
 * unit tests (injected fetch spies provide scripted SSE bodies).
 *
 * Pure `vscode`-free module.
 */
import { createHash } from 'crypto';
import type {
  AIErrorCode,
  AIModelInfo,
  AIProvider,
  AIRequest,
  AIStreamEvent,
  ChatTurn,
} from '../types';
import { AI_TIMEOUT_BOUNDS } from '../settings';

// ---------------------------------------------------------------------------
// Injectables — narrow structural types (no undici/DOM type dependencies)
// ---------------------------------------------------------------------------

/** A response body chunk: real fetch yields Uint8Array; test stubs may send strings. */
export type BodyChunk = Uint8Array | string;

/**
 * The minimal HTTP response surface the provider needs. Real `Response`
 * values satisfy this; tests use plain objects with async-iterable bodies.
 */
export interface HttpResponseLike {
  status: number;
  /** Header lookup (real `Headers` satisfies this). */
  headers: { get(name: string): string | null };
  /** Final URL after redirects (real `Response.url` is also accepted). */
  finalUrl?: string;
  url?: string;
  /** Standard `Response.json()` when present (optional — stubs may omit). */
  json?: () => Promise<unknown>;
  /** Streamed body; `null` means an empty body. Never throws across `stream()`. */
  body: AsyncIterable<BodyChunk> | null;
}

export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    redirect?: 'error';
  }
) => Promise<HttpResponseLike>;

/** Injectable timer — every schedule returns its own cancel function. */
export interface TimerDeps {
  schedule(handler: () => void, ms: number): () => void;
}

export interface GeminiProviderDeps {
  fetch?: FetchLike;
  timer?: TimerDeps;
  /** Max chars of ONE SSE frame before `badResponse` (default 1 MiB). */
  sseFrameLimitChars?: number;
  /** Cancellation-poll cadence in ms (default 50). */
  pollIntervalMs?: number;
  /** Discovery pagination cap (default 20 pages). */
  maxDiscoveryPages?: number;
  /**
   * Shared short-lived discovery cache. PanelHost passes ONE instance to the
   * fresh provider built for every action so cached models survive between
   * actions; tests may omit it (each provider then owns a private cache).
   */
  discoveryCache?: GeminiDiscoveryCache;
}

export interface GeminiProviderOptions {
  /** Injected Gemini API key (the host reads it from VS Code SecretStorage). */
  apiKey: unknown;
  /** Resolved `vivaMate.aiAllowRemote` — anything but strict `true` is OFF. */
  allowRemote: unknown;
  /** First-token timeout in ms (bounds 5–600 s; default 60 s here). */
  firstTokenTimeoutMs?: number;
  deps?: GeminiProviderDeps;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const API_ORIGIN = 'https://generativelanguage.googleapis.com';
const MODELS_PATH = '/v1beta/models';
const DISCOVERY_TIMEOUT_MS = 10_000;
const DISCOVERY_BODY_LIMIT_CHARS = 4_000_000;
const DEFAULT_MAX_DISCOVERY_PAGES = 20;
const DEFAULT_POLL_MS = 50;
const DEFAULT_FRAME_LIMIT_CHARS = 1_000_000;
const ERROR_EXCERPT_CHARS = 200;
const ERROR_BODY_READ_CHARS = 4_000;
const MAX_API_KEY_LENGTH = 512;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const NO_KEY_NOTE = 'No Gemini API key is configured.';
const REMOTE_DISABLED_NOTE =
  'Remote AI processing is disabled — enable vivaMate.aiAllowRemote to use Gemini.';

const defaultTimer: TimerDeps = {
  schedule(handler: () => void, ms: number): () => void {
    const handle = setTimeout(handler, ms);
    return () => clearTimeout(handle);
  },
};

const isAbortLike = (error: unknown): boolean => {
  const name = (error as { name?: string } | null)?.name;
  const code = (error as { code?: string } | null)?.code;
  return name === 'AbortError' || code === 'ABORT_ERR' || code === 'ABORT';
};

/** Network-level unreachable signals (undici wraps these under a TypeError cause). */
const isUnreachableError = (error: unknown): boolean => {
  const candidates: unknown[] = [error, (error as { cause?: unknown } | null)?.cause];
  for (const candidate of candidates) {
    const code = (candidate as { code?: string } | null)?.code;
    if (
      code === 'ECONNREFUSED' ||
      code === 'ECONNRESET' ||
      code === 'ENOTFOUND' ||
      code === 'EAI_AGAIN' ||
      code === 'EHOSTUNREACH' ||
      code === 'ENETUNREACH'
    ) {
      return true;
    }
  }
  return false;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Bounded, whitespace-collapsed, newline-free diagnostic text (≤ 200 chars). */
const boundedMessage = (value: unknown): string => {
  let text: string;
  if (typeof value === 'string') text = value;
  else {
    try {
      text = String(value);
    } catch {
      text = 'unprintable error';
    }
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, ERROR_EXCERPT_CHARS);
};

/** Minimal decoder surface (avoids depending on DOM lib types). */
interface DecoderLike {
  decode(input?: Uint8Array, options?: { stream?: boolean }): string;
}

/** Decodes one body chunk; string chunks pass through unchanged. */
const decodeChunk = (decoder: DecoderLike, chunk: BodyChunk): string =>
  typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });

/** Reads a body with a hard character cap (returns `truncated` instead of growing). */
const readCappedText = async (
  body: AsyncIterable<BodyChunk>,
  maxChars: number
): Promise<{ text: string; truncated: boolean }> => {
  const decoder: DecoderLike = new TextDecoder('utf-8');
  let text = '';
  for await (const chunk of body) {
    text += decodeChunk(decoder, chunk);
    if (text.length > maxChars) {
      return { text: text.slice(0, maxChars), truncated: true };
    }
  }
  text += decoder.decode(); // flush any retained multi-byte sequence
  return { text, truncated: false };
};

// ---------------------------------------------------------------------------
// Model discovery helpers
// ---------------------------------------------------------------------------

/** Strips an optional `models/` prefix and validates the conservative charset. */
function normalizeModelId(raw: unknown): string | undefined {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '') return undefined;
  const withoutPrefix = text.startsWith('models/') ? text.slice('models/'.length) : text;
  return MODEL_ID_PATTERN.test(withoutPrefix) ? withoutPrefix : undefined;
}

/** One discovered model; `undefined` means "not a generateContent model". */
function toGeminiModelInfo(entry: unknown): AIModelInfo | undefined {
  if (!isRecord(entry)) return undefined;
  const id = normalizeModelId(entry.name);
  if (id === undefined) return undefined;
  const methods = entry.supportedGenerationMethods;
  if (!Array.isArray(methods) || !methods.some((method) => method === 'generateContent')) {
    return undefined;
  }
  const displayName = entry.displayName;
  const info: AIModelInfo = {
    id,
    label:
      typeof displayName === 'string' && displayName.trim() !== '' ? displayName : id,
    provider: 'gemini',
    processing: 'remote', // Gemini models run off-machine — never claimed local
  };
  const inputLimit = entry.inputTokenLimit;
  if (typeof inputLimit === 'number' && Number.isFinite(inputLimit) && inputLimit >= 0) {
    info.maxInputTokens = inputLimit;
  }
  return info;
}

/** Extracts one models-list page without fabricating structure. */
function extractPage(
  parsed: unknown
): { entries: unknown[]; nextPageToken?: string } | undefined {
  if (!isRecord(parsed)) return undefined;
  const rawModels = parsed.models;
  if (rawModels !== undefined && !Array.isArray(rawModels)) return undefined;
  const entries: unknown[] = Array.isArray(rawModels) ? rawModels : [];
  const next = parsed.nextPageToken;
  return typeof next === 'string' && next !== ''
    ? { entries, nextPageToken: next }
    : { entries };
}

// ---------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------

export interface GeminiRequestBody {
  contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>;
  systemInstruction?: { parts: Array<{ text: string }> };
  generationConfig?: { maxOutputTokens: number };
}

/**
 * Builds the `streamGenerateContent` body. Empty turns are skipped so Gemini
 * never receives an empty `parts` entry; when no turn survives, the caller
 * refuses the request with `badResponse` before any network contact.
 */
export function geminiRequestBody(req: AIRequest): GeminiRequestBody {
  const contents: GeminiRequestBody['contents'] = [];
  for (const turn of (req.turns ?? []) as readonly ChatTurn[]) {
    const text = typeof turn?.text === 'string' ? turn.text : '';
    if (text === '') continue;
    contents.push({
      role: turn?.role === 'assistant' ? 'model' : 'user',
      parts: [{ text }],
    });
  }
  const body: GeminiRequestBody = { contents };
  const systemPrompt = typeof req.systemPrompt === 'string' ? req.systemPrompt : '';
  if (systemPrompt.trim() !== '') {
    body.systemInstruction = { parts: [{ text: systemPrompt }] };
  }
  if (
    typeof req.maxOutputTokens === 'number' &&
    Number.isFinite(req.maxOutputTokens) &&
    req.maxOutputTokens > 0
  ) {
    body.generationConfig = { maxOutputTokens: Math.round(req.maxOutputTokens) };
  }
  return body;
}

// ---------------------------------------------------------------------------
// SSE frame parsing and chunk classification
// ---------------------------------------------------------------------------

interface SseFrame {
  frame: string;
  rest: string;
}

/** Splits the next complete SSE frame (blank-line terminated) off the buffer. */
function takeSseFrame(buffer: string): SseFrame | undefined {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');
  if (crlf >= 0 && (lf < 0 || crlf < lf)) {
    return { frame: buffer.slice(0, crlf), rest: buffer.slice(crlf + 4) };
  }
  if (lf >= 0) {
    return { frame: buffer.slice(0, lf), rest: buffer.slice(lf + 2) };
  }
  return undefined;
}

/** Joins every `data:` line of one frame (all other fields are ignored). */
function sseData(frame: string): string {
  let data = '';
  for (const line of frame.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const value = line.slice(5).replace(/^ /, '');
    data = data === '' ? value : `${data}\n${value}`;
  }
  return data;
}

type FrameOutcome =
  | {
      kind: 'ok';
      events: AIStreamEvent[];
      terminal: boolean;
      failure?: { code: AIErrorCode; message: string };
    }
  | { kind: 'fail'; code: AIErrorCode; message: string };

const okFrame = (events: AIStreamEvent[], terminal = false): FrameOutcome => ({
  kind: 'ok',
  events,
  terminal,
});
const failFrame = (code: AIErrorCode, message: string): FrameOutcome => ({
  kind: 'fail',
  code,
  message,
});

/** Concatenates visible text parts; thinking parts are never surfaced. */
function extractCandidateText(candidate: Record<string, unknown>): string {
  const content = candidate.content;
  if (!isRecord(content)) return '';
  const parts = content.parts;
  if (!Array.isArray(parts)) return '';
  let text = '';
  for (const part of parts as unknown[]) {
    if (!isRecord(part)) continue;
    if (part.thought === true) continue;
    if (typeof part.text === 'string') text += part.text;
  }
  return text;
}

/**
 * Classifies ONE parsed SSE object per the documented Gemini shape:
 * - `promptFeedback.blockReason`        → terminal `rejected`;
 * - `candidates[0].content.parts[].text`→ text deltas;
 * - `finishReason` STOP / MAX_TOKENS    → terminal done;
 * - other concrete finish reasons        → text + terminal `rejected`;
 * - malformed shapes                    → `badResponse` (never skipped).
 */
function classifyChunk(
  parsed: unknown,
  emit: (text: string) => AIStreamEvent[]
): FrameOutcome {
  if (!isRecord(parsed)) {
    return failFrame('badResponse', 'Gemini stream contained a non-object SSE payload.');
  }
  const feedback = parsed.promptFeedback;
  if (isRecord(feedback)) {
    const blockReason = feedback.blockReason;
    if (
      typeof blockReason === 'string' &&
      blockReason !== '' &&
      blockReason !== 'BLOCK_REASON_UNSPECIFIED'
    ) {
      return failFrame(
        'rejected',
        `Gemini blocked the request (${boundedMessage(blockReason)}).`
      );
    }
  }
  const rawCandidates = parsed.candidates;
  if (rawCandidates === undefined || rawCandidates === null) return okFrame([]);
  if (!Array.isArray(rawCandidates)) {
    return failFrame('badResponse', 'Gemini stream had a non-array candidates field.');
  }
  if (rawCandidates.length === 0) return okFrame([]);
  const candidate: unknown = rawCandidates[0];
  if (!isRecord(candidate)) {
    return failFrame('badResponse', 'Gemini stream contained an invalid candidate.');
  }
  const events = emit(extractCandidateText(candidate));
  const finishReason = candidate.finishReason;
  if (finishReason === undefined || finishReason === null) return okFrame(events);
  if (typeof finishReason !== 'string') {
    return failFrame('badResponse', 'Gemini stream had a non-string finishReason.');
  }
  if (finishReason === '' || finishReason === 'FINISH_REASON_UNSPECIFIED') {
    return okFrame(events);
  }
  if (finishReason === 'STOP' || finishReason === 'MAX_TOKENS') {
    return okFrame(events, true);
  }
  return {
    kind: 'ok',
    events,
    terminal: true,
    failure: {
      code: 'rejected',
      message: `Gemini stopped generating (${boundedMessage(finishReason)}).`,
    },
  };
}

// ---------------------------------------------------------------------------
// Short-lived model-discovery cache
// ---------------------------------------------------------------------------

/** Cache lifetime — long enough to reuse across actions, short enough to self-heal. */
const DISCOVERY_CACHE_TTL_MS = 60_000;

interface DiscoveryOutcome {
  models: AIModelInfo[];
  note?: string;
  /** TRUE only when EVERY page was read successfully. */
  cacheable: boolean;
}

interface DiscoveryCacheEntry {
  models: AIModelInfo[];
  note?: string;
  expiresAt: number;
}

/**
 * Process-local discovery cache with in-flight coalescing. PanelHost keeps
 * ONE instance and passes it to the fresh GeminiProvider built for every
 * action, so results survive provider re-creation. Only completed discoveries
 * are stored; failures and partial page reads are retried on the next call.
 *
 * Cache keys are built from a SHA-256 fingerprint of the API key plus the
 * discovery configuration — the raw key is NEVER stored here.
 */
export class GeminiDiscoveryCache {
  private readonly entries = new Map<string, DiscoveryCacheEntry>();
  private readonly inFlight = new Map<string, Promise<DiscoveryOutcome>>();

  async getOrLoad(
    key: string,
    load: () => Promise<DiscoveryOutcome>
  ): Promise<DiscoveryOutcome> {
    const now = Date.now();
    this.pruneExpired(now);

    const cached = this.entries.get(key);
    if (cached !== undefined) {
      if (cached.expiresAt > now) {
        return { models: cached.models, note: cached.note, cacheable: true };
      }
      this.entries.delete(key);
    }

    // Coalesce concurrent callers (status refresh + an ask, for example)
    // onto ONE discovery request per configuration identity.
    const pending = this.inFlight.get(key);
    if (pending !== undefined) return pending;

    const request = load()
      .catch(
        (): DiscoveryOutcome => ({
          models: [],
          note: 'Gemini model discovery failed.',
          cacheable: false,
        })
      )
      .then((outcome) => {
        // Failed/partial outcomes are returned to this caller but never
        // cached, so the next call retries instead of reusing a bad result.
        if (outcome.cacheable) {
          this.entries.set(key, {
            models: outcome.models,
            note: outcome.note,
            expiresAt: Date.now() + DISCOVERY_CACHE_TTL_MS,
          });
        }
        return outcome;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, request);
    return request;
  }

  /** Drops entries past their TTL (they are never returned even unpruned). */
  private pruneExpired(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
  }
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export class GeminiProvider implements AIProvider {
  readonly kind = 'gemini' as const;
  /** Provider-wide invariant: Gemini models are always remote. */
  readonly processing = 'remote' as const;

  private readonly rawApiKey: string;
  /** SHA-256 fingerprint used only as a cache key — never the raw key. */
  private readonly keyFingerprint: string;
  private readonly discoveryCache: GeminiDiscoveryCache;
  private readonly allowRemote: boolean;
  private readonly firstTokenTimeoutMs: number;
  private readonly frameLimitChars: number;
  private readonly pollMs: number;
  private readonly maxDiscoveryPages: number;
  private readonly deps: GeminiProviderDeps;
  /** Honest unavailability note from the LAST discovery attempt. */
  private lastNote: string | undefined;

  constructor(options: GeminiProviderOptions) {
    const rawKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : '';
    this.rawApiKey =
      rawKey.length > MAX_API_KEY_LENGTH ? rawKey.slice(0, MAX_API_KEY_LENGTH) : rawKey;
    this.keyFingerprint =
      this.rawApiKey === ''
        ? ''
        : createHash('sha256').update(this.rawApiKey).digest('hex');
    this.allowRemote = options.allowRemote === true;
    this.firstTokenTimeoutMs =
      typeof options.firstTokenTimeoutMs === 'number' &&
      Number.isFinite(options.firstTokenTimeoutMs) &&
      options.firstTokenTimeoutMs > 0
        ? options.firstTokenTimeoutMs
        : AI_TIMEOUT_BOUNDS.default * 1000;
    this.deps = options.deps ?? {};
    this.discoveryCache = this.deps.discoveryCache ?? new GeminiDiscoveryCache();
    this.frameLimitChars =
      typeof this.deps.sseFrameLimitChars === 'number' &&
      Number.isFinite(this.deps.sseFrameLimitChars) &&
      this.deps.sseFrameLimitChars > 0
        ? this.deps.sseFrameLimitChars
        : DEFAULT_FRAME_LIMIT_CHARS;
    this.pollMs =
      typeof this.deps.pollIntervalMs === 'number' &&
      Number.isFinite(this.deps.pollIntervalMs) &&
      this.deps.pollIntervalMs > 0
        ? this.deps.pollIntervalMs
        : DEFAULT_POLL_MS;
    this.maxDiscoveryPages =
      typeof this.deps.maxDiscoveryPages === 'number' &&
      Number.isFinite(this.deps.maxDiscoveryPages) &&
      this.deps.maxDiscoveryPages >= 1
        ? Math.floor(this.deps.maxDiscoveryPages)
        : DEFAULT_MAX_DISCOVERY_PAGES;
  }

  // --- AIProvider: identity & availability ---------------------------------

  isConfigured(): boolean {
    return this.hasKey() && this.allowRemote;
  }

  statusNote(): string | undefined {
    if (!this.hasKey()) return NO_KEY_NOTE;
    if (!this.allowRemote) return REMOTE_DISABLED_NOTE;
    return this.lastNote;
  }

  /** Honest classification of WHY nothing may be sent (mirrors VS Code LM). */
  unavailabilityCode(): AIErrorCode | undefined {
    if (!this.hasKey()) return undefined; // missing key — no better taxonomy bucket
    if (!this.allowRemote) return 'consentDenied'; // privacy posture
    return undefined;
  }

  private hasKey(): boolean {
    return this.rawApiKey !== '';
  }

  private fetchFn(): FetchLike | undefined {
    return this.deps.fetch ?? (globalThis.fetch as FetchLike | undefined);
  }

  private authHeaders(extra: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.rawApiKey !== '') headers['x-goog-api-key'] = this.rawApiKey;
    return headers;
  }

  /** Redacts the key (raw and URL-encoded forms), then bounds the text. */
  private safeText(value: unknown): string {
    let text: string;
    if (typeof value === 'string') text = value;
    else {
      try {
        text = String(value);
      } catch {
        text = 'unprintable error';
      }
    }
    if (this.rawApiKey !== '') {
      text = text.split(this.rawApiKey).join('[redacted]');
      let encoded = this.rawApiKey;
      try {
        encoded = encodeURIComponent(this.rawApiKey);
      } catch {
        encoded = this.rawApiKey;
      }
      if (encoded !== this.rawApiKey) text = text.split(encoded).join('[redacted]');
    }
    return text.replace(/\s+/g, ' ').trim().slice(0, ERROR_EXCERPT_CHARS);
  }

  /** TRUE when the response left the Gemini origin (or attempted a redirect). */
  private isForeignResponse(response: HttpResponseLike): boolean {
    if (response.status >= 300 && response.status < 400) return true;
    const finalUrl = response.finalUrl ?? response.url;
    if (typeof finalUrl === 'string' && finalUrl !== '') {
      try {
        return new URL(finalUrl).origin !== API_ORIGIN;
      } catch {
        return true; // unparseable final URL — refuse rather than trust
      }
    }
    return false;
  }

  // --- Model discovery ------------------------------------------------------

  async listModels(): Promise<AIModelInfo[]> {
    if (!this.hasKey()) {
      this.lastNote = NO_KEY_NOTE;
      return [];
    }
    if (!this.allowRemote) {
      this.lastNote = REMOTE_DISABLED_NOTE;
      return [];
    }
    const fetchFn = this.fetchFn();
    if (!fetchFn) {
      this.lastNote = 'No HTTP runtime is available in this environment.';
      return [];
    }

    const outcome = await this.discoveryCache.getOrLoad(
      this.discoveryCacheKey(),
      () => this.discoverModels(fetchFn)
    );
    this.lastNote = outcome.note;
    return outcome.models;
  }

  /** Cache identity from non-secret configuration — never the raw key. */
  private discoveryCacheKey(): string {
    return [
      this.keyFingerprint,
      this.allowRemote ? 'remote' : 'local',
      String(this.maxDiscoveryPages),
    ].join('|');
  }

  /**
   * The real paginated discovery. An outcome is marked `cacheable` only when
   * EVERY page was read successfully; failures and partial reads keep their
   * existing notes and are retried by the next call.
   */
  private async discoverModels(fetchFn: FetchLike): Promise<DiscoveryOutcome> {
    const collected = new Map<string, AIModelInfo>();
    let totalEntries = 0;
    let pageToken: string | undefined;
    const seenTokens = new Set<string>();
    const controller = new AbortController();
    const timer = this.deps.timer ?? defaultTimer;
    const cancelTimer = timer.schedule(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
    let complete = false;

    try {
      for (let page = 0; page < this.maxDiscoveryPages; page += 1) {
        const query = pageToken === undefined
          ? '?pageSize=1000'
          : `?pageSize=1000&pageToken=${encodeURIComponent(pageToken)}`;
        const response = await fetchFn(`${API_ORIGIN}${MODELS_PATH}${query}`, {
          method: 'GET',
          headers: this.authHeaders({ Accept: 'application/json' }),
          redirect: 'error',
          signal: controller.signal,
        });

        if (this.isForeignResponse(response)) {
          return {
            models: [...collected.values()],
            note: 'Gemini model discovery was refused: the response left the Gemini API origin.',
            cacheable: false,
          };
        }
        if (response.status < 200 || response.status > 299) {
          if (collected.size > 0) {
            return { models: [...collected.values()], cacheable: false };
          }
          return {
            models: [],
            note: `Gemini model discovery returned HTTP ${response.status}.`,
            cacheable: false,
          };
        }

        let parsed: unknown;
        try {
          if (typeof response.json === 'function') {
            parsed = await response.json();
          } else if (response.body) {
            const read = await readCappedText(response.body, DISCOVERY_BODY_LIMIT_CHARS);
            if (read.truncated) {
              return {
                models: [...collected.values()],
                note: 'Gemini model discovery returned a response over the size safety limit.',
                cacheable: false,
              };
            }
            parsed = JSON.parse(read.text);
          } else {
            return {
              models: [...collected.values()],
              note: 'Gemini model discovery returned an empty body.',
              cacheable: false,
            };
          }
        } catch {
          return {
            models: [...collected.values()],
            note: 'Gemini model discovery response could not be parsed as JSON.',
            cacheable: false,
          };
        }

        const pageData = extractPage(parsed);
        if (pageData === undefined) {
          return {
            models: [...collected.values()],
            note: 'Gemini model discovery returned an unexpected response structure.',
            cacheable: false,
          };
        }
        totalEntries += pageData.entries.length;
        for (const entry of pageData.entries) {
          const info = toGeminiModelInfo(entry);
          if (info !== undefined && !collected.has(info.id)) collected.set(info.id, info);
        }

        const next = pageData.nextPageToken;
        if (next === undefined) {
          complete = true;
          break;
        }
        if (seenTokens.has(next)) break; // repeated token: stop, do not cache
        seenTokens.add(next);
        pageToken = next;
      }

      if (collected.size === 0) {
        return {
          models: [],
          note:
            totalEntries === 0
              ? 'Gemini is reachable but reports no models.'
              : 'Gemini listed models but none support generateContent.',
          cacheable: complete,
        };
      }
      // A page-capped/repeated-token exit is partial: return it to this
      // caller but never cache it as a complete discovery.
      return { models: [...collected.values()], cacheable: complete };
    } catch (error) {
      if (collected.size > 0) {
        return { models: [...collected.values()], cacheable: false };
      }
      return {
        models: [],
        note: isAbortLike(error)
          ? 'Gemini model discovery did not finish in time.'
          : isUnreachableError(error)
            ? 'Gemini is not reachable — check your network connection.'
            : `Gemini model discovery failed: ${this.safeText(
                error instanceof Error ? error.message : error
              )}`,
        cacheable: false,
      };
    } finally {
      cancelTimer();
      controller.abort();
    }
  }

  /** Reads a bounded error body (the caller redacts and bounds again). */
  private async readErrorExcerpt(body: AsyncIterable<BodyChunk> | null): Promise<string> {
    if (!body) return '';
    try {
      const read = await readCappedText(body, ERROR_BODY_READ_CHARS);
      return read.text;
    } catch {
      return '';
    }
  }

  /** Maps an HTTP failure to an honest code; diagnostics are redacted first. */
  private classifyHttpFailure(
    status: number,
    excerpt: string
  ): { code: AIErrorCode; message: string; raw?: string } {
    const raw = this.safeText(excerpt);
    const detail = raw !== '' ? raw : undefined;
    if (status === 400) {
      if (/token|too long|exceed|maximum|context/i.test(raw)) {
        return {
          code: 'budgetExceeded',
          message: 'Gemini rejected the request: the prompt or output token limit was exceeded.',
          ...(detail ? { raw: detail } : {}),
        };
      }
      return {
        code: 'rejected',
        message: 'Gemini rejected the request (HTTP 400).',
        ...(detail ? { raw: detail } : {}),
      };
    }
    if (status === 401 || status === 403) {
      return {
        code: 'rejected',
        message: 'Gemini rejected the request: authentication or permission failed.',
      };
    }
    if (status === 404) {
      return { code: 'noModel', message: 'The selected Gemini model was not found.' };
    }
    if (status === 429) {
      return { code: 'rejected', message: 'Gemini rate limit or quota was reached.' };
    }
    if (status >= 500) {
      return {
        code: 'unknown',
        message: `Gemini returned HTTP ${status}.`,
        ...(detail ? { raw: detail } : {}),
      };
    }
    return {
      code: 'rejected',
      message: `Gemini returned HTTP ${status}.`,
      ...(detail ? { raw: detail } : {}),
    };
  }

  async *stream(req: AIRequest): AsyncGenerator<AIStreamEvent, void, undefined> {
    const signalRequested = (): boolean =>
      req.signal?.isCancellationRequested === true;

    // --- pre-flight: exactly one terminal event per early exit ---------------
    if (signalRequested()) {
      yield { type: 'error', code: 'cancelled', message: 'Request cancelled before it started.' };
      return;
    }
    if (!this.hasKey()) {
      yield { type: 'error', code: 'rejected', message: NO_KEY_NOTE };
      return;
    }
    if (!this.allowRemote) {
      // Privacy fail-closed: refuse BEFORE any network contact.
      yield { type: 'error', code: 'consentDenied', message: REMOTE_DISABLED_NOTE };
      return;
    }
    const rawModel = typeof req.model === 'string' ? req.model.trim() : '';
    if (rawModel === '') {
      yield {
        type: 'error',
        code: 'noModel',
        message: 'No Gemini model was selected — discover models first.',
      };
      return;
    }
    const modelId = normalizeModelId(rawModel);
    if (modelId === undefined) {
      yield {
        type: 'error',
        code: 'noModel',
        message: 'The configured Gemini model id is not valid.',
      };
      return;
    }
    const fetchFn = this.fetchFn();
    if (!fetchFn) {
      yield {
        type: 'error',
        code: 'unknown',
        message: 'No HTTP runtime is available in this environment.',
      };
      return;
    }
    const requestBody = geminiRequestBody(req);
    if (requestBody.contents.length === 0) {
      yield {
        type: 'error',
        code: 'badResponse',
        message: 'Nothing to send — the request contained no messages.',
      };
      return;
    }

    // --- streaming state -----------------------------------------------------
    const timer = this.deps.timer ?? defaultTimer;
    const controller = new AbortController();
    const startMs = Date.now();
    let bodyIterator: AsyncIterator<BodyChunk> | undefined; // released in finally
    const state = {
      sawDone: false,
      hadFirstToken: false,
      charsOut: 0,
      cancelled: false,
      timedOut: false,
      failure: undefined as { code: AIErrorCode; message: string } | undefined,
      finished: false,
    };

    // Wake machinery: lets the poll / timeout handlers end a stalled race
    // deterministically. Reset after every caught wake.
    let wakeResolve: (value: 'wake' | PromiseLike<'wake'>) => void = () => {};
    let wakePromise = new Promise<'wake'>((resolve) => { wakeResolve = resolve; });
    const wake = (): void => { wakeResolve('wake'); };
    const freshWake = (): Promise<'wake'> => {
      wakePromise = new Promise<'wake'>((resolve) => { wakeResolve = resolve; });
      return wakePromise;
    };

    /** Emits text once, remembering the first token (clears the timeout). */
    const emitText = (text: string): AIStreamEvent[] => {
      if (text.length === 0) return [];
      if (!state.hadFirstToken) {
        state.hadFirstToken = true;
        cancelFirstTimer();
      }
      state.charsOut += text.length;
      return [{ type: 'text', text }];
    };

    // First-token timeout — armed now, cleared on first emitted text.
    const cancelFirstTimer = timer.schedule(() => {
      if (state.hadFirstToken || state.finished) return;
      state.timedOut = true;
      controller.abort();
      wake();
    }, this.firstTokenTimeoutMs);

    // Cancellation poll — keeps running for the whole stream (mid-stream
    // cancel) so a stalled body read still ends within one poll tick.
    let cancelPoll: () => void = () => {};
    const pollTick = (): void => {
      if (state.finished) return;
      if (signalRequested()) {
        state.cancelled = true;
        controller.abort();
        wake();
        return; // the wake breaks the loop; re-arming is unnecessary
      }
      cancelPoll = timer.schedule(pollTick, this.pollMs);
    };
    cancelPoll = timer.schedule(pollTick, this.pollMs);

    const errorEvent = (code: AIErrorCode, message: string, raw?: string): AIStreamEvent =>
      raw === undefined ? { type: 'error', code, message } : { type: 'error', code, message, raw };
    const timeoutEvent = (): AIStreamEvent =>
      errorEvent('timeout', `No first token arrived within ${this.firstTokenTimeoutMs} ms.`);
    const cancelledEvent = (): AIStreamEvent =>
      errorEvent('cancelled', 'Request cancelled.');

    /** Consumes ONE SSE frame; empty frames and `[DONE]` are handled here. */
    const consumeFrame = (frame: string): FrameOutcome => {
      const data = sseData(frame);
      if (data.trim() === '') return okFrame([]);
      if (data.trim() === '[DONE]') return okFrame([], true);
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return failFrame('badResponse', 'Gemini stream contained a malformed SSE data frame.');
      }
      return classifyChunk(parsed, emitText);
    };

    try {
      const url = `${API_ORIGIN}${MODELS_PATH}/${encodeURIComponent(
        modelId
      )}:streamGenerateContent?alt=sse`;
      const response = await fetchFn(url, {
        method: 'POST',
        headers: this.authHeaders({
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        }),
        body: JSON.stringify(requestBody),
        redirect: 'error',
        signal: controller.signal,
      });

      if (this.isForeignResponse(response)) {
        state.failure = {
          code: 'rejected',
          message: 'Gemini request was refused: the response left the Gemini API origin.',
        };
      } else if (response.status < 200 || response.status > 299) {
        const excerpt = await this.readErrorExcerpt(response.body);
        state.failure = this.classifyHttpFailure(response.status, excerpt);
      } else if (!response.body) {
        state.failure = {
          code: 'badResponse',
          message: 'Gemini returned an empty response body.',
        };
      }

      if (!state.failure) {
        const decoder: DecoderLike = new TextDecoder('utf-8');
        const iterator = response.body![Symbol.asyncIterator]();
        bodyIterator = iterator;
        let buffer = '';
        let pendingNext: Promise<IteratorResult<BodyChunk>> | undefined;

        streaming: while (true) {
          if (signalRequested()) {
            state.cancelled = true;
            break;
          }
          if (!pendingNext) pendingNext = iterator.next() as Promise<IteratorResult<BodyChunk>>;
          const winner = await Promise.race([
            pendingNext.then((result) => ({ result })),
            wakePromise,
          ]);
          if (winner === 'wake') {
            freshWake(); // next pass re-arms the race against a NEW wake gate
            if (state.cancelled) break;
            if (state.timedOut && !state.hadFirstToken) {
              state.failure = {
                code: 'timeout',
                message: `No first token arrived within ${this.firstTokenTimeoutMs} ms.`,
              };
              break;
            }
            continue;
          }
          pendingNext = undefined;
          const read = (winner as { result: IteratorResult<BodyChunk> }).result;
          if (read.done) break;
          buffer += decodeChunk(decoder, read.value);

          // Drain every complete SSE frame currently buffered.
          let frame: SseFrame | undefined;
          while ((frame = takeSseFrame(buffer)) !== undefined) {
            buffer = frame.rest;
            const outcome = consumeFrame(frame.frame);
            if (outcome.kind === 'fail') {
              if (!state.failure) state.failure = { code: outcome.code, message: outcome.message };
              break streaming;
            }
            for (const event of outcome.events) yield event;
            if (outcome.failure !== undefined) {
              state.failure = outcome.failure;
              break streaming;
            }
            if (outcome.terminal) {
              state.sawDone = true;
              break streaming;
            }
          }
          // Unbounded-buffer guard: a frame with no terminator yet still bounded.
          if (buffer.length > this.frameLimitChars) {
            state.failure = {
              code: 'badResponse',
              message: 'Gemini stream contained a frame over the size safety limit.',
            };
            break;
          }
          if (signalRequested()) {
            state.cancelled = true;
            break;
          }
        }

        // Flush the decoder's retained bytes into any final partial frame.
        buffer += decoder.decode();

        // Partial final frame (no trailing blank line): consume it when the
        // stream ended cleanly — never after a failure, cancellation or done.
        if (!state.failure && !state.cancelled && !state.sawDone && buffer.trim() !== '') {
          if (buffer.length > this.frameLimitChars) {
            state.failure = {
              code: 'badResponse',
              message: 'Gemini stream contained a frame over the size safety limit.',
            };
          } else {
            const outcome = consumeFrame(buffer);
            if (outcome.kind === 'fail') {
              state.failure = { code: outcome.code, message: outcome.message };
            } else {
              for (const event of outcome.events) yield event;
              if (outcome.failure !== undefined) state.failure = outcome.failure;
              else if (outcome.terminal) state.sawDone = true;
            }
          }
          buffer = '';
        }
      }

      // --- single terminal classification point -------------------------------
      // Precedence: user cancellation, then a recorded failure, then a genuine
      // finish, then the expired first-token timer, then a truncated stream
      // that still produced text, then the honest "no usable response" fallback.
      if (state.cancelled) {
        yield cancelledEvent();
      } else if (state.failure) {
        yield errorEvent(state.failure.code, state.failure.message);
      } else if (state.sawDone) {
        yield {
          type: 'done',
          charsOut: state.charsOut,
          elapsedMs: Date.now() - startMs,
          modelUsed: modelId,
        };
      } else if (state.timedOut) {
        yield timeoutEvent();
      } else if (state.charsOut > 0) {
        // Visible text was emitted but the stream closed before Gemini sent a
        // finish reason — report the truncation instead of pretending success.
        yield errorEvent(
          'badResponse',
          'Gemini stream ended before a finish reason was received.'
        );
      } else {
        yield errorEvent('badResponse', 'Gemini stream ended without a usable response.');
      }
    } catch (error) {
      // Transport-level throws only (fetch/body/read races). Classify —
      // cancellation → timeout → unreachable → unknown, honestly.
      if (state.cancelled || signalRequested()) {
        yield cancelledEvent();
      } else if (state.timedOut) {
        yield timeoutEvent();
      } else if (isUnreachableError(error)) {
        yield errorEvent(
          'unreachable',
          'Gemini is not reachable — check your network connection.'
        );
      } else {
        yield errorEvent(
          'unknown',
          'The Gemini stream failed unexpectedly.',
          this.safeText(error instanceof Error ? error.message : error)
        );
      }
    } finally {
      state.finished = true;
      cancelPoll();
      cancelFirstTimer();
      controller.abort(); // release any pending transport I/O
      // Explicitly release the reader for custom body stubs as well.
      const released = bodyIterator;
      if (released && typeof released.return === 'function') {
        try {
          await released.return(undefined); // best-effort release
        } catch {
          /* reader already closed */
        }
      }
    }
  }
}
