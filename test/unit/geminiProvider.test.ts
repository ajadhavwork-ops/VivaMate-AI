/**
 * Gemini provider tests — discovery, SSE streaming, security, cancellation
 * and timeout — all through injected fetch + timer dependencies so no API key
 * and no live network are ever needed.
 *
 * Contract emphasis:
 * - the API key travels ONLY in `x-goog-api-key` (never the URL or diagnostics);
 * - `listModels()` filters to `generateContent` and always resolves;
 * - every stream run ends with EXACTLY ONE terminal event.
 */
import * as assert from 'assert';
import {
  GeminiProvider,
  geminiRequestBody,
  type BodyChunk,
  type FetchLike,
  type HttpResponseLike,
  type TimerDeps,
} from '../../src/ai/providers/geminiProvider';
import type { AIRequest, AIStreamEvent } from '../../src/ai/types';

const KEY = 'AIza-test-key-1234567890';
const MODEL = 'gemini-2.0-flash';
const TIMEOUT_MS = 12_345; // distinctive so fire() cannot accidentally hit polls
const POLL_MS = 5;
const DISCOVERY_URL = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000';
const STREAM_URL = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`;

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface TimerRecord {
  atMs: number;
  handler: () => void;
  cancelled: boolean;
}

class TimerDriver {
  private records: TimerRecord[] = [];

  readonly timer: TimerDeps = {
    schedule: (handler: () => void, ms: number): (() => void) => {
      const record: TimerRecord = { atMs: ms, handler, cancelled: false };
      this.records.push(record);
      return () => {
        record.cancelled = true;
      };
    },
  };

  fire(ms: number): void {
    const due = this.records.filter((r) => !r.cancelled && r.atMs <= ms);
    for (const record of due) {
      record.cancelled = true;
      record.handler();
    }
  }
}

interface BodyHooks {
  /** `next()` stalls forever AFTER this many chunks until `return()` runs. */
  stallAfter?: number;
  onReturn?: () => void;
}

function makeBody(chunks: readonly BodyChunk[], hooks: BodyHooks = {}): AsyncIterable<BodyChunk> {
  let index = 0;
  let stalledResolve: ((result: IteratorResult<BodyChunk>) => void) | undefined;
  const iterator: AsyncIterator<BodyChunk> = {
    next: (): Promise<IteratorResult<BodyChunk>> => {
      if (hooks.stallAfter !== undefined && index === hooks.stallAfter) {
        index += 1;
        return new Promise<IteratorResult<BodyChunk>>((resolve) => {
          stalledResolve = resolve;
        });
      }
      if (index < chunks.length) {
        const chunk = chunks[index];
        index += 1;
        if (chunk !== undefined) return Promise.resolve({ value: chunk, done: false });
      }
      return Promise.resolve({ value: undefined as unknown as BodyChunk, done: true });
    },
    return: async (): Promise<IteratorResult<BodyChunk>> => {
      hooks.onReturn?.();
      if (stalledResolve) {
        const resolve = stalledResolve;
        stalledResolve = undefined;
        resolve({ value: undefined as unknown as BodyChunk, done: true });
      }
      return { value: undefined as unknown as BodyChunk, done: true };
    },
  };
  return { [Symbol.asyncIterator]: () => iterator };
}

interface ResponseSpec {
  status?: number;
  finalUrl?: string;
  json?: unknown | (() => Promise<unknown>);
  body?: AsyncIterable<BodyChunk> | null;
}

function makeResponse(spec: ResponseSpec = {}): HttpResponseLike {
  const json = spec.json;
  return {
    status: spec.status ?? 200,
    headers: { get: (): string | null => null },
    finalUrl: spec.finalUrl,
    json:
      json === undefined
        ? undefined
        : async (): Promise<unknown> => (typeof json === 'function' ? json() : json),
    body: spec.body !== undefined ? spec.body : null,
  };
}

type Call = { url: string; init?: Parameters<FetchLike>[1] };

/** Strict scripted fetch: a call beyond the scripted responses fails the test. */
function makeFetch(calls: Call[], responses: Array<HttpResponseLike | Error>): FetchLike {
  let index = 0;
  return async (url, init) => {
    calls.push({ url, init });
    const item = responses[index];
    index += 1;
    if (item === undefined) throw new Error('unexpected extra fetch call');
    if (item instanceof Error) throw item;
    return item;
  };
}

interface Harness {
  provider: GeminiProvider;
  driver: TimerDriver;
  calls: Call[];
}

function harness(
  responses: Array<HttpResponseLike | Error>,
  options: { apiKey?: unknown; allowRemote?: unknown } = {}
): Harness {
  const driver = new TimerDriver();
  const calls: Call[] = [];
  return {
    provider: new GeminiProvider({
      apiKey: options.apiKey === undefined ? KEY : options.apiKey,
      allowRemote: options.allowRemote === undefined ? true : options.allowRemote,
      firstTokenTimeoutMs: TIMEOUT_MS,
      deps: {
        fetch: makeFetch(calls, responses),
        timer: driver.timer,
        pollIntervalMs: POLL_MS,
      },
    }),
    driver,
    calls,
  };
}

interface MutableSignal {
  isCancellationRequested: boolean;
}

function mutableSignal(): MutableSignal {
  const state = { requested: false };
  return {
    get isCancellationRequested(): boolean {
      return state.requested;
    },
    set isCancellationRequested(value: boolean) {
      state.requested = value;
    },
  };
}

function baseReq(signal: AIRequest['signal'], overrides: Partial<AIRequest> = {}): AIRequest {
  return {
    systemPrompt: 'be concise',
    turns: [{ role: 'user', text: 'hi' }],
    model: MODEL,
    signal,
    ...overrides,
  };
}

/** Lets microtasks (fetch resolution, race parking) settle. */
async function spin(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function collect(provider: GeminiProvider, req: AIRequest): Promise<AIStreamEvent[]> {
  const events: AIStreamEvent[] = [];
  for await (const event of provider.stream(req)) events.push(event);
  return events;
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  assert.ok(item !== undefined, `expected item ${index}, got ${items.length}`);
  return item;
}

const isTerminal = (event: AIStreamEvent): boolean =>
  event.type === 'done' || event.type === 'error';
const countTerminals = (events: readonly AIStreamEvent[]): number =>
  events.filter(isTerminal).length;
const textsOf = (events: readonly AIStreamEvent[]): string[] =>
  events
    .filter((e): e is Extract<AIStreamEvent, { type: 'text' }> => e.type === 'text')
    .map((e) => e.text);
const onlyText = (events: readonly AIStreamEvent[]): string => textsOf(events).join('');
/** Terminal error code, or undefined for text/done events. */
const errorCode = (event: AIStreamEvent | undefined): string | undefined =>
  event !== undefined && event.type === 'error' ? event.code : undefined;

/** One Gemini SSE frame. */
const sse = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

const textChunk = (text: string, finishReason?: string): string =>
  sse({
    candidates: [
      {
        content: { role: 'model', parts: [{ text }] },
        ...(finishReason === undefined ? {} : { finishReason }),
      },
    ],
  });

const modelsPage = (models: unknown[], nextPageToken?: string): unknown =>
  nextPageToken === undefined ? { models } : { models, nextPageToken };

const geminiModel = (id: string, methods: string[], displayName?: string): unknown => ({
  name: `models/${id}`,
  displayName,
  supportedGenerationMethods: methods,
  inputTokenLimit: 1_048_576,
});

// ---------------------------------------------------------------------------
// Availability
// ---------------------------------------------------------------------------

describe('geminiProvider — availability', () => {
  it('missing key: not configured, honest note, no better error bucket', () => {
    const { provider } = harness([], { apiKey: '' });
    assert.strictEqual(provider.isConfigured(), false);
    assert.match(provider.statusNote() ?? '', /No Gemini API key/);
    assert.strictEqual(provider.unavailabilityCode(), undefined);
  });

  it('remote consent off: not configured and consentDenied (fail closed)', () => {
    const { provider } = harness([], { allowRemote: false });
    assert.strictEqual(provider.isConfigured(), false);
    assert.match(provider.statusNote() ?? '', /aiAllowRemote/);
    assert.strictEqual(provider.unavailabilityCode(), 'consentDenied');
  });

  it('key + remote consent: configured', () => {
    const { provider } = harness([]);
    assert.strictEqual(provider.isConfigured(), true);
    assert.strictEqual(provider.statusNote(), undefined);
    assert.strictEqual(provider.unavailabilityCode(), undefined);
  });
});

// ---------------------------------------------------------------------------
// Model discovery
// ---------------------------------------------------------------------------

describe('geminiProvider — model discovery', () => {
  it('lists only generateContent models, strips models/, labels remote', async () => {
    const { provider, calls } = harness([
      makeResponse({
        json: modelsPage([
          geminiModel('gemini-2.0-flash', ['generateContent'], 'Gemini 2.0 Flash'),
          geminiModel('embedding-001', ['embedContent']),
          geminiModel('gemini-1.5-pro', ['generateContent', 'countTokens']),
          { name: 'tunedModels/my-tuned', supportedGenerationMethods: ['generateContent'] },
        ]),
      }),
    ]);

    const models = await provider.listModels();

    assert.deepStrictEqual(
      models.map((m) => m.id),
      ['gemini-2.0-flash', 'gemini-1.5-pro']
    );
    assert.deepStrictEqual(models[0], {
      id: 'gemini-2.0-flash',
      label: 'Gemini 2.0 Flash',
      provider: 'gemini',
      processing: 'remote',
      maxInputTokens: 1_048_576,
    });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(at(calls, 0).url, DISCOVERY_URL);
    assert.strictEqual(at(calls, 0).init?.headers?.['x-goog-api-key'], KEY);
    assert.ok(!at(calls, 0).url.includes(KEY));
  });

  it('follows nextPageToken pages', async () => {
    const { provider, calls } = harness([
      makeResponse({
        json: modelsPage([geminiModel('gemini-a', ['generateContent'])], 'page-2'),
      }),
      makeResponse({
        json: modelsPage([geminiModel('gemini-b', ['generateContent'])]),
      }),
    ]);

    const models = await provider.listModels();

    assert.deepStrictEqual(models.map((m) => m.id), ['gemini-a', 'gemini-b']);
    assert.strictEqual(calls.length, 2);
    assert.match(at(calls, 1).url, /pageToken=page-2/);
  });

  it('consent off: no network contact and an honest note', async () => {
    const { provider, calls } = harness([], { allowRemote: false });
    const models = await provider.listModels();
    assert.deepStrictEqual(models, []);
    assert.strictEqual(calls.length, 0);
    assert.match(provider.statusNote() ?? '', /aiAllowRemote/);
  });

  it('HTTP failure becomes a status note, never an exception', async () => {
    const { provider } = harness([makeResponse({ status: 500 })]);
    const models = await provider.listModels();
    assert.deepStrictEqual(models, []);
    assert.match(provider.statusNote() ?? '', /HTTP 500/);
  });
});

// ---------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------

describe('geminiRequestBody', () => {
  it('maps system prompt, roles, history and maxOutputTokens', () => {
    const body = geminiRequestBody({
      systemPrompt: 'You are a tutor.',
      turns: [
        { role: 'user', text: 'first' },
        { role: 'assistant', text: 'answer' },
        { role: 'user', text: 'second' },
      ],
      maxOutputTokens: 256.6,
      signal: mutableSignal(),
    });

    assert.deepStrictEqual(body, {
      contents: [
        { role: 'user', parts: [{ text: 'first' }] },
        { role: 'model', parts: [{ text: 'answer' }] },
        { role: 'user', parts: [{ text: 'second' }] },
      ],
      systemInstruction: { parts: [{ text: 'You are a tutor.' }] },
      generationConfig: { maxOutputTokens: 257 },
    });
  });

  it('omits empty system prompts and skips empty turns', () => {
    const body = geminiRequestBody({
      systemPrompt: '   ',
      turns: [{ role: 'user', text: '' }, { role: 'user', text: 'hi' }],
      signal: mutableSignal(),
    });
    assert.deepStrictEqual(body, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] });
  });
});

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

describe('geminiProvider — streaming', () => {
  it('streams deltas then ONE done, using the key header only', async () => {
    const { provider, calls } = harness([
      makeResponse({ body: makeBody([textChunk('Hel'), textChunk('lo', 'STOP')]) }),
    ]);

    const events = await collect(provider, baseReq(mutableSignal()));

    assert.deepStrictEqual(textsOf(events), ['Hel', 'lo']);
    assert.strictEqual(countTerminals(events), 1);
    const done = at(events, events.length - 1);
    assert.strictEqual(done.type, 'done');
    if (done.type === 'done') {
      assert.strictEqual(done.charsOut, 5);
      assert.strictEqual(done.modelUsed, MODEL);
    }
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(at(calls, 0).url, STREAM_URL);
    assert.strictEqual(at(calls, 0).init?.headers?.['x-goog-api-key'], KEY);
    assert.ok(!at(calls, 0).url.includes(KEY));
    assert.strictEqual(at(calls, 0).init?.method, 'POST');
  });

  it('normalizes a models/ prefix on the requested id', async () => {
    const { provider } = harness([makeResponse({ body: makeBody([textChunk('ok', 'STOP')]) })]);
    const events = await collect(
      provider,
      baseReq(mutableSignal(), { model: `models/${MODEL}` })
    );
    assert.strictEqual(onlyText(events), 'ok');
  });

  it('no key: rejected before any network contact', async () => {
    const { provider, calls } = harness([], { apiKey: '' });
    const events = await collect(provider, baseReq(mutableSignal()));
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(countTerminals(events), 1);
    assert.deepStrictEqual(at(events, 0), {
      type: 'error',
      code: 'rejected',
      message: 'No Gemini API key is configured.',
    });
  });

  it('remote consent off: consentDenied before any network contact', async () => {
    const { provider, calls } = harness([], { allowRemote: false });
    const events = await collect(provider, baseReq(mutableSignal()));
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(countTerminals(events), 1);
    assert.strictEqual(errorCode(at(events, 0)), 'consentDenied');
  });

  it('pre-cancelled: exactly one cancelled terminal', async () => {
    const { provider, calls } = harness([]);
    const signal = mutableSignal();
    signal.isCancellationRequested = true;
    const events = await collect(provider, baseReq(signal));
    assert.strictEqual(calls.length, 0);
    assert.deepStrictEqual(events, [
      { type: 'error', code: 'cancelled', message: 'Request cancelled before it started.' },
    ]);
  });

  it('no model / invalid model ids map to noModel', async () => {
    const { provider, calls } = harness([]);
    const missing = await collect(provider, baseReq(mutableSignal(), { model: '' }));
    const hostile = await collect(
      provider,
      baseReq(mutableSignal(), { model: '../secrets/evil?x=1' })
    );
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(errorCode(missing[0]), 'noModel');
    assert.strictEqual(errorCode(hostile[0]), 'noModel');
  });

  it('malformed SSE JSON is a badResponse terminal, never an exception', async () => {
    const { provider } = harness([
      makeResponse({ body: makeBody(['data: {not-json}\n\n']) }),
    ]);
    const events = await collect(provider, baseReq(mutableSignal()));
    assert.strictEqual(countTerminals(events), 1);
    assert.strictEqual(errorCode(at(events, 0)), 'badResponse');
  });

  it('promptFeedback.blockReason maps to rejected', async () => {
    const { provider } = harness([
      makeResponse({
        body: makeBody([sse({ promptFeedback: { blockReason: 'SAFETY' } })]),
      }),
    ]);
    const events = await collect(provider, baseReq(mutableSignal()));
    assert.strictEqual(countTerminals(events), 1);
    assert.strictEqual(errorCode(at(events, 0)), 'rejected');
  });

  it('a concrete non-STOP finish reason emits text then ONE rejected', async () => {
    const { provider } = harness([
      makeResponse({ body: makeBody([textChunk('partial', 'SAFETY')]) }),
    ]);
    const events = await collect(provider, baseReq(mutableSignal()));
    assert.deepStrictEqual(textsOf(events), ['partial']);
    assert.strictEqual(countTerminals(events), 1);
    assert.strictEqual(
      errorCode(at(events, events.length - 1)),
      'rejected'
    );
  });

  it('[DONE] ends the stream with ONE done', async () => {
    const { provider } = harness([
      makeResponse({ body: makeBody([textChunk('x'), 'data: [DONE]\n\n']) }),
    ]);
    const events = await collect(provider, baseReq(mutableSignal()));
    assert.strictEqual(countTerminals(events), 1);
    assert.strictEqual(at(events, events.length - 1).type, 'done');
  });

  it('clean close after text without a finish reason is reported as truncated', async () => {
    const { provider } = harness([makeResponse({ body: makeBody([textChunk('x')]) })]);
    const events = await collect(provider, baseReq(mutableSignal()));
    assert.deepStrictEqual(textsOf(events), ['x']);
    assert.strictEqual(countTerminals(events), 1);
    assert.strictEqual(
      errorCode(at(events, events.length - 1)),
      'badResponse'
    );
  });

  it('HTTP errors map honestly (429 rejected, 404 noModel, 400 tokens budgetExceeded)', async () => {
    const rejected = await collect(
      harness([makeResponse({ status: 429 })]).provider,
      baseReq(mutableSignal())
    );
    const noModel = await collect(
      harness([makeResponse({ status: 404 })]).provider,
      baseReq(mutableSignal())
    );
    const budget = await collect(
      harness([
        makeResponse({ status: 400, body: makeBody(['prompt exceeds the maximum token limit']) }),
      ]).provider,
      baseReq(mutableSignal())
    );
    assert.strictEqual(errorCode(rejected[0]), 'rejected');
    assert.strictEqual(errorCode(noModel[0]), 'noModel');
    assert.strictEqual(errorCode(budget[0]), 'budgetExceeded');
  });

  it('a cross-origin final URL is refused', async () => {
    const { provider } = harness([
      makeResponse({ finalUrl: 'https://evil.example/steal', body: makeBody([]) }),
    ]);
    const events = await collect(provider, baseReq(mutableSignal()));
    assert.strictEqual(countTerminals(events), 1);
    assert.strictEqual(errorCode(at(events, 0)), 'rejected');
  });

  it('an empty 200 body is a badResponse terminal', async () => {
    const { provider } = harness([makeResponse({ body: null })]);
    const events = await collect(provider, baseReq(mutableSignal()));
    assert.strictEqual(errorCode(at(events, 0)), 'badResponse');
  });

  it('mid-stream cancellation ends within a poll tick with ONE cancelled', async () => {
    let released = false;
    const { provider, driver } = harness([
      makeResponse({
        body: makeBody([textChunk('Hel'), textChunk('lo', 'STOP')], {
          stallAfter: 1,
          onReturn: () => {
            released = true;
          },
        }),
      }),
    ]);
    const signal = mutableSignal();
    const events: AIStreamEvent[] = [];
    for await (const event of provider.stream(baseReq(signal))) {
      events.push(event);
      if (event.type === 'text') {
        signal.isCancellationRequested = true;
        driver.fire(POLL_MS);
      }
    }
    assert.deepStrictEqual(textsOf(events), ['Hel']);
    assert.strictEqual(countTerminals(events), 1);
    assert.strictEqual(
      errorCode(at(events, events.length - 1)),
      'cancelled'
    );
    assert.strictEqual(released, true);
  });

  it('first-token timeout fires while the body stalls', async () => {
    let released = false;
    const { provider, driver } = harness([
      makeResponse({
        body: makeBody([], {
          stallAfter: 0,
          onReturn: () => {
            released = true;
          },
        }),
      }),
    ]);
    const run = collect(provider, baseReq(mutableSignal()));
    await spin();
    driver.fire(TIMEOUT_MS);
    const events = await run;
    assert.strictEqual(countTerminals(events), 1);
    assert.strictEqual(errorCode(at(events, 0)), 'timeout');
    assert.strictEqual(released, true);
  });

  it('a thrown transport error is classified and NEVER leaks the key', async () => {
    const { provider } = harness([new Error(`socket failed for ${KEY}`)]);
    const events = await collect(provider, baseReq(mutableSignal()));
    assert.strictEqual(countTerminals(events), 1);
    const terminal = at(events, events.length - 1);
    assert.strictEqual(terminal.type === 'error' && terminal.code, 'unknown');
    assert.ok(!JSON.stringify(terminal).includes(KEY));
  });

  it('unreachable network errors map to unreachable', async () => {
    const error = Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' });
    const { provider } = harness([error]);
    const events = await collect(provider, baseReq(mutableSignal()));
    assert.strictEqual(errorCode(at(events, 0)), 'unreachable');
  });
});
