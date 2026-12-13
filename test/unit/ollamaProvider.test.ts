/**
 * Ollama provider tests (P4.1c) — discovery, NDJSON streaming, URL/redirect
 * security, cancellation and timeout — all through injected fetch + timer
 * dependencies so no Ollama install or live network is ever needed.
 *
 * Harness pieces:
 * - `TimerDriver`: every scheduled timer is recorded and fired MANUALLY via
 *   `fire(ms)` (fires everything scheduled at ≤ ms exactly once; timers
 *   re-scheduled by a fired handler fire only on a later `fire`).
 *   `wasCancelled(ms)` proves a timer's cancel function ran.
 * - `makeBody`: a controllable async-iterable response body whose reads can
 *   STALL (to prove the cancel-poll/timeout breaks a hung body read) and
 *   whose `return()` is hookable (to prove reader release).
 * - `makeFetch`: a strict fetch spy — a call beyond the scripted responses
 *   fails the test (proves "no extra network contact").
 */
import * as assert from 'assert';
import {
  OllamaProvider,
  type BodyChunk,
  type FetchLike,
  type HttpResponseLike,
  type TimerDeps,
} from '../../src/ai/providers/ollamaProvider';
import type { AIRequest, AIModelInfo, AIStreamEvent } from '../../src/ai/types';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TAGS_URL = 'http://127.0.0.1:11434/api/tags';
const CHAT_URL = 'http://127.0.0.1:11434/api/chat';
const TIMEOUT_MS = 12_345; // distinctive so fire() cannot accidentally hit polls
const POLL_MS = 5;

interface TimerRecord {
  atMs: number;
  handler: () => void;
  cancelled: boolean;
}

/** Manual timer harness — nothing fires unless the test fires it. */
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

  /** Fires every pending handler scheduled at ≤ ms, in scheduling order. */
  fire(ms: number): void {
    const due = this.records.filter((r) => !r.cancelled && r.atMs <= ms);
    for (const record of due) {
      record.cancelled = true;
      record.handler();
    }
  }

  /** TRUE when every timer scheduled at exactly ms had cancel() invoked. */
  wasCancelled(ms: number): boolean {
    const at = this.records.filter((r) => r.atMs === ms);
    return at.length > 0 && at.every((r) => r.cancelled);
  }

  get pendingCount(): number {
    return this.records.filter((r) => !r.cancelled).length;
  }
}

interface BodyHooks {
  /** next() stalls forever AFTER this many chunks until return() is called. */
  stallAfter?: number;
  onReturn?: () => void;
}

/** Controllable async-iterable body; `return()` is hookable for release checks. */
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

/** Strict scripted fetch: contacting more than scripted = test failure. */
function makeFetch(spy: { calls: Array<{ url: string; init?: Parameters<FetchLike>[1] }> },
  responses: Array<HttpResponseLike | Error>
): FetchLike {
  let index = 0;
  return async (url, init) => {
    spy.calls.push({ url, init });
    const item = responses[index];
    index += 1;
    if (item === undefined) throw new Error('unexpected extra fetch call');
    if (item instanceof Error) throw item;
    return item;
  };
}

interface Harness {
  provider: OllamaProvider;
  driver: TimerDriver;
  calls: Array<{ url: string; init?: Parameters<FetchLike>[1] }>;
}

/** Builds a provider wired to strict spies over the fixed loopback origin. */
function harness(
  responses: Array<HttpResponseLike | Error>,
  ollamaUrl?: unknown
): Harness {
  const driver = new TimerDriver();
  const calls: Harness['calls'] = [];
  // NOTE: no default parameter — an explicit `undefined` must reach the
  // provider (it models a missing setting value).
  const url = arguments.length >= 2 ? ollamaUrl : 'http://127.0.0.1:11434';
  return {
    provider: new OllamaProvider({
      ollamaUrl: url,
      firstTokenTimeoutMs: TIMEOUT_MS,
      deps: {
        fetch: makeFetch({ calls }, responses),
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

/** Read/write cancellation signal (satisfies the readonly contract shape). */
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
    model: 'llama3',
    signal,
    ...overrides,
  };
}

/** Lets microtasks (fetch resolution, race parking) settle. */
async function spin(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Collects a FULL run of stream() — the generator always terminates itself. */
async function collect(provider: OllamaProvider, req: AIRequest): Promise<AIStreamEvent[]> {
  const events: AIStreamEvent[] = [];
  for await (const event of provider.stream(req)) events.push(event);
  return events;
}

const isTerminal = (event: AIStreamEvent): boolean =>
  event.type === 'done' || event.type === 'error';
const countTerminals = (events: readonly AIStreamEvent[]): number =>
  events.filter(isTerminal).length;
const textsOf = (events: readonly AIStreamEvent[]): string[] =>
  events
    .filter((e): e is Extract<AIStreamEvent, { type: 'text' }> => e.type === 'text')
    .map((e) => e.text);

/** Ollama's chat NDJSON shape, one JSON object, newline-terminated. */
const chatLine = (content: string, done: boolean): string =>
  JSON.stringify({ message: { role: 'assistant', content }, done }) + '\n';

// ---------------------------------------------------------------------------
// Model discovery
// ---------------------------------------------------------------------------

describe('ollamaProvider — model discovery', () => {
  it('GET /api/tags maps discovered models with local-processing metadata', async () => {
    const h = harness([
      makeResponse({ json: { models: [{ name: 'llama3:latest', size: 1 }, { name: 'qwen2:7b' }] } }),
    ]);
    const models: AIModelInfo[] = await h.provider.listModels();
    assert.deepStrictEqual(
      models.map((m) => ({ id: m.id, label: m.label, provider: m.provider, processing: m.processing })),
      [
        { id: 'llama3:latest', label: 'llama3:latest', provider: 'ollama', processing: 'local' },
        { id: 'qwen2:7b', label: 'qwen2:7b', provider: 'ollama', processing: 'local' },
      ]
    );
    assert.strictEqual(h.calls.length, 1);
    assert.strictEqual(h.calls[0]?.url, TAGS_URL);
    assert.strictEqual(h.calls[0]?.init?.method, 'GET');
    assert.strictEqual(h.provider.statusNote(), undefined); // usable — no note
  });

  it('empty model list resolves [] with an honest status note', async () => {
    const h = harness([makeResponse({ json: { models: [] } })]);
    assert.deepStrictEqual(await h.provider.listModels(), []);
    assert.ok(h.provider.statusNote()?.includes('no installed models'));
  });

  it('unreachable server resolves [] without throwing and says why', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const h = harness([refused]);
    assert.deepStrictEqual(await h.provider.listModels(), []);
    assert.strictEqual(h.calls.length, 1);
    assert.ok(h.provider.statusNote()?.includes('not reachable'));
  });

  it('HTTP error status resolves [] and records the status (status only, no body)', async () => {
    const h = harness([makeResponse({ status: 500 })]);
    assert.deepStrictEqual(await h.provider.listModels(), []);
    const note = h.provider.statusNote() ?? '';
    assert.ok(note.includes('HTTP 500'));
    assert.ok(note.length < 200);
  });

  it('malformed JSON resolves [] honestly', async () => {
    const h = harness([
      makeResponse({
        json: async (): Promise<unknown> => {
          throw new SyntaxError('Unexpected token');
        },
      }),
    ]);
    assert.deepStrictEqual(await h.provider.listModels(), []);
    assert.ok(h.provider.statusNote()?.includes('JSON'));
  });

  it('unexpected response structure (models not an array) resolves []', async () => {
    for (const bad of [{}, { models: 'all-of-them' }, [1, 2, 3]]) {
      const h = harness([makeResponse({ json: bad })]);
      assert.deepStrictEqual(await h.provider.listModels(), []);
      assert.ok(h.provider.statusNote()?.includes('unexpected'));
    }
  });

  it('entries without a usable name are skipped; all-invalid is honest', async () => {
    const h = harness([
      makeResponse({
        json: { models: [{ name: 'llama3:latest' }, { model: 'no-name-field' }, 42, null] },
      }),
    ]);
    const models = await h.provider.listModels();
    assert.deepStrictEqual(models.map((m) => m.id), ['llama3:latest']);
    assert.strictEqual(h.provider.statusNote(), undefined); // one usable model

    const allBad = harness([makeResponse({ json: { models: [42, { size: 3 }] } })]);
    assert.deepStrictEqual(await allBad.provider.listModels(), []);
    assert.ok(allBad.provider.statusNote()?.includes('usable model name'));
  });
});

// ---------------------------------------------------------------------------
// NDJSON streaming
// ---------------------------------------------------------------------------

describe('ollamaProvider — NDJSON streaming', () => {
  it('streams a multi-chunk response; exactly one done terminal; honest counts', async () => {
    let released = false;
    const h = harness([
      makeResponse({
        body: makeBody([chatLine('Hello', false), chatLine(' world', false), chatLine('', true)], {
          onReturn: () => {
            released = true;
          },
        }),
      }),
    ]);
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.strictEqual(countTerminals(events), 1);
    const terminal = events[events.length - 1];
    assert.ok(terminal?.type === 'done');
    if (terminal.type === 'done') {
      assert.strictEqual(terminal.charsOut, 'Hello world'.length);
      assert.strictEqual(terminal.modelUsed, 'llama3');
      assert.ok(terminal.elapsedMs >= 0);
    }
    assert.deepStrictEqual(textsOf(events).join(''), 'Hello world');
    await spin();
    assert.strictEqual(released, true); // reader released on natural completion
  });

  it('reassembles JSON objects split across network chunk boundaries', async () => {
    const h = harness([
      makeResponse({
        body: makeBody([
          '{"message":{"role":"assistant","cont',
          'ent":"Hi!"},"done":false}\n{"message":{"content":""',
          '},"done":true}\n',
        ]),
      }),
    ]);
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.strictEqual(textsOf(events).join(''), 'Hi!');
    assert.ok(events[events.length - 1]?.type === 'done');
  });

  it('emits one text event per line when a chunk carries multiple JSON lines', async () => {
    const h = harness([
      makeResponse({ body: makeBody([chatLine('a', false).trim() + '\n' + chatLine('b', false)]) }),
    ]);
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.deepStrictEqual(textsOf(events), ['a', 'b']);
    assert.strictEqual(countTerminals(events), 1);
  });

  it('skips empty lines between data lines', async () => {
    const h = harness([
      makeResponse({
        body: makeBody(['\n\n', chatLine('x', false).trim() + '\n\n\n', '\n', chatLine('', true).trim() + '\n\n']),
      }),
    ]);
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.deepStrictEqual(textsOf(events), ['x']);
    assert.ok(events[events.length - 1]?.type === 'done');
  });

  it('consumes a partial final line that never got its trailing newline', async () => {
    const h = harness([
      makeResponse({
        body: makeBody([
          chatLine('tail', false).trim() + '\n',
          '{"message":{"content":"end"},"done":true}',
        ]),
      }),
    ]);
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.strictEqual(textsOf(events).join(''), 'tailend');
    assert.ok(events[events.length - 1]?.type === 'done'); // the partial line carried done
  });

  it('error object {"error": "..."} → rejected with the bounded message', async () => {
    const h = harness([
      makeResponse({
        body: makeBody([chatLine('partial', false), JSON.stringify({ error: 'model is loading' }) + '\n']),
      }),
    ]);
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.strictEqual(countTerminals(events), 1);
    const terminal = events[events.length - 1];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') {
      assert.strictEqual(terminal.code, 'rejected');
      assert.ok(terminal.message.includes('model is loading'));
    }
    assert.deepStrictEqual(textsOf(events), ['partial']); // the earlier delta kept
  });

  it('malformed JSON line → badResponse, exactly one terminal', async () => {
    const h = harness([
      makeResponse({ body: makeBody([chatLine('ok', false), '{not json at all}\n']) }),
    ]);
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.strictEqual(countTerminals(events), 1);
    const terminal = events[events.length - 1];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') assert.strictEqual(terminal.code, 'badResponse');
    assert.deepStrictEqual(textsOf(events), ['ok']); // nothing lost silently
  });

  it('unexpected NDJSON structure → badResponse, nothing silently skipped', async () => {
    const h = harness([makeResponse({ body: makeBody([JSON.stringify({ random: true }) + '\n']) })]);
    const events = await collect(h.provider, baseReq(mutableSignal()));
    const terminal = events[events.length - 1];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') assert.strictEqual(terminal.code, 'badResponse');
    assert.deepStrictEqual(events.filter(isTerminal).length, 1);
  });

  it('a stream that never sends done → badResponse, reader still released', async () => {
    let released = false;
    const h = harness([
      makeResponse({
        body: makeBody([chatLine('no-done', false)], {
          onReturn: () => {
            released = true;
          },
        }),
      }),
    ]);
    const events = await collect(h.provider, baseReq(mutableSignal()));
    const terminal = events[events.length - 1];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') assert.strictEqual(terminal.code, 'badResponse');
    assert.strictEqual(countTerminals(events), 1);
    await spin();
    assert.strictEqual(released, true);
  });

  it('an oversized NDJSON line → badResponse (bounded buffering)', async () => {
    const provider = new OllamaProvider({
      ollamaUrl: 'http://127.0.0.1:11434',
      firstTokenTimeoutMs: TIMEOUT_MS,
      deps: {
        fetch: makeFetch({ calls: [] }, [makeResponse({ body: makeBody(['x'.repeat(40) + '\n']) })]),
        timer: new TimerDriver().timer,
        pollIntervalMs: POLL_MS,
        ndjsonLineLimitChars: 20,
      },
    });
    const events = await collect(provider, baseReq(mutableSignal()));
    const terminal = events[events.length - 1];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') {
      assert.strictEqual(terminal.code, 'badResponse');
      assert.ok(terminal.message.includes('size'));
    }
  });

  it('stops at done and never speculates past it (no late text, one terminal)', async () => {
    const h = harness([
      makeResponse({
        body: makeBody([chatLine('', true) + '{"message":{"content":"late"},"done":false}\n']),
      }),
    ]);
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.strictEqual(countTerminals(events), 1);
    assert.ok(events[events.length - 1]?.type === 'done');
    assert.strictEqual(textsOf(events).includes('late'), false);
  });

  it('POSTs the exact chat request: URL, method, redirect, body shape, soft cap', async () => {
    const h = harness([makeResponse({ body: makeBody([chatLine('', true)]) })]);
    await collect(
      h.provider,
      baseReq(mutableSignal(), { systemPrompt: 'sys prompt', maxOutputTokens: 128.6 })
    );
    assert.strictEqual(h.calls.length, 1);
    const call = h.calls[0];
    assert.ok(call);
    assert.strictEqual(call.url, CHAT_URL);
    const init = call.init;
    assert.ok(init);
    assert.strictEqual(init.method, 'POST');
    assert.strictEqual(init.redirect, 'error');
    const parsedBody = JSON.parse(String(init.body)) as {
      model: string;
      messages: Array<{ role: string; content: string }>;
      stream: boolean;
      num_predict?: number;
    };
    assert.strictEqual(parsedBody.model, 'llama3');
    assert.strictEqual(parsedBody.stream, true);
    assert.deepStrictEqual(parsedBody.messages, [
      { role: 'system', content: 'sys prompt' },
      { role: 'user', content: 'hi' },
    ]);
    assert.strictEqual(parsedBody.num_predict, 129); // rounded soft cap
  });
});

// ---------------------------------------------------------------------------
// URL & redirect security
// ---------------------------------------------------------------------------

describe('ollamaProvider — URL & redirect security', () => {
  it('an invalid URL value → unreachable error, fetch NEVER contacted', async () => {
    for (const badUrl of [undefined, '', 'not a url', 'http://127.0.0.1:99999/']) {
      const h = harness([makeResponse({})], badUrl);
      const events = await collect(h.provider, baseReq(mutableSignal()));
      assert.strictEqual(h.calls.length, 0);
      const terminal = events[events.length - 1];
      assert.ok(terminal?.type === 'error');
      if (terminal.type === 'error') assert.strictEqual(terminal.code, 'unreachable');
      assert.deepStrictEqual(await h.provider.listModels(), []);
      assert.strictEqual(h.calls.length, 0); // discovery also never contacted
      assert.strictEqual(h.provider.isConfigured(), false);
      const note = h.provider.statusNote() ?? '';
      assert.ok(note.includes('invalid'));
      assert.ok(note.includes('ollamaUrl'));
    }
  });

  it('a public hostname is rejected before any contact', async () => {
    const h = harness([makeResponse({})], 'http://example.com:11434');
    assert.deepStrictEqual(await h.provider.listModels(), []);
    assert.strictEqual(h.calls.length, 0);
    const events = await collect(h.provider, baseReq(mutableSignal()));
    const terminal = events[events.length - 1];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') assert.strictEqual(terminal.code, 'unreachable');
    assert.strictEqual(h.calls.length, 0);
  });

  it('redirects are refused: 3xx responses and foreign final URLs, both endpoints', async () => {
    // discovery: 3xx → [] with a redirect note
    const h1 = harness([makeResponse({ status: 302, finalUrl: 'http://10.0.0.1:9999/api/tags' })]);
    assert.deepStrictEqual(await h1.provider.listModels(), []);
    assert.ok(h1.provider.statusNote()?.includes('redirect'));

    // stream: 3xx → rejected
    const h2 = harness([makeResponse({ status: 307, finalUrl: 'http://10.0.0.1:9999/api/chat' })]);
    const events2 = await collect(h2.provider, baseReq(mutableSignal()));
    const terminal2 = events2[events2.length - 1];
    assert.ok(terminal2?.type === 'error');
    if (terminal2.type === 'error') assert.strictEqual(terminal2.code, 'rejected');

    // stream: HTTP 200 that silently landed on a public origin → refused
    const h3 = harness([makeResponse({ status: 200, finalUrl: 'https://evil.example.net/api/chat' })]);
    const events3 = await collect(h3.provider, baseReq(mutableSignal()));
    const terminal3 = events3[events3.length - 1];
    assert.ok(terminal3?.type === 'error');
    if (terminal3.type === 'error') {
      assert.strictEqual(terminal3.code, 'rejected');
      assert.ok(terminal3.message.includes('redirect'));
    }
  });

  it('a credentials-bearing URL is rejected and never echoed anywhere', async () => {
    const h = harness([makeResponse({})], 'http://student:secret-pass@127.0.0.1:11434');
    assert.strictEqual(h.provider.isConfigured(), false);
    assert.deepStrictEqual(await h.provider.listModels(), []);
    const events = await collect(h.provider, baseReq(mutableSignal()));
    const terminal = events[events.length - 1];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') assert.strictEqual(terminal.code, 'unreachable');
    const everything = JSON.stringify(events) + String(h.provider.statusNote());
    assert.ok(!everything.includes('secret-pass'));
    assert.ok(!everything.includes('student:'));
    assert.strictEqual(h.calls.length, 0);
  });

  it('only origin + /api/tags | /api/chat are ever contacted', async () => {
    const h = harness([
      makeResponse({ json: { models: [{ name: 'm' }] } }),
      makeResponse({ body: makeBody([chatLine('', true)]) }),
    ]);
    await h.provider.listModels();
    await collect(h.provider, baseReq(mutableSignal()));
    assert.deepStrictEqual(
      h.calls.map((c) => c.url),
      [TAGS_URL, CHAT_URL]
    );
  });
});

// ---------------------------------------------------------------------------
// Cancellation and timeout
// ---------------------------------------------------------------------------

describe('ollamaProvider — cancellation & timeout', () => {
  it('cancelled BEFORE the request → cancelled error, fetch never contacted', async () => {
    const h = harness([makeResponse({})]);
    const signal = mutableSignal();
    signal.isCancellationRequested = true;
    const events = await collect(h.provider, baseReq(signal));
    assert.strictEqual(h.calls.length, 0);
    assert.strictEqual(events.length, 1);
    const terminal = events[0];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') assert.strictEqual(terminal.code, 'cancelled');
  });

  it('mid-stream cancellation unblocks a stalled body read and releases the reader', async () => {
    let released = false;
    const h = harness([
      makeResponse({
        body: makeBody([chatLine('first', false)], {
          stallAfter: 1, // the SECOND read hangs forever
          onReturn: () => {
            released = true;
          },
        }),
      }),
    ]);
    const signal = mutableSignal();
    const iterator = h.provider.stream(baseReq(signal))[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.ok(first.value?.type === 'text');
    // The signal flips AFTER the generator parked on the stalled read, so
    // only the cancellation poll (not the loop-top check) can end it.
    const pending = iterator.next();
    await spin();
    signal.isCancellationRequested = true;
    h.driver.fire(POLL_MS + 1); // poll fires — NOT the first-token timer
    const settled = await pending;
    const terminal = settled.value;
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') {
      // Honest cancellation — never mislabelled as the timeout.
      assert.strictEqual(terminal.code, 'cancelled');
      assert.strictEqual(
        terminal.message.toLowerCase().includes('timeout'),
        false
      );
    }
    // Complete the generator so its finally (reader release) runs.
    await iterator.return?.(undefined);
    await spin();
    assert.strictEqual(released, true); // reader.release() ran
  });

  it('first-token timeout fires when no text ever arrives', async () => {
    let released = false;
    const h = harness([
      makeResponse({
        body: makeBody([], {
          stallAfter: 0, // the FIRST read hangs forever
          onReturn: () => {
            released = true;
          },
        }),
      }),
    ]);
    const iterator = h.provider.stream(baseReq(mutableSignal()))[Symbol.asyncIterator]();
    const pending = iterator.next();
    await spin(); // generator is parked on the stalled read
    h.driver.fire(TIMEOUT_MS); // exactly the first-token timer
    const first = await pending;
    const terminal = first.value;
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') {
      assert.strictEqual(terminal.code, 'timeout');
      assert.ok(terminal.message.toLowerCase().includes('first token'));
    }
    // Complete the generator so its finally (reader release) runs.
    await iterator.return?.(undefined);
    await spin();
    assert.strictEqual(released, true); // aborted transport + released reader
  });

  it('the first-token timer is CLEARed once text flows — firing it late is a no-op', async () => {
    const h = harness([
      makeResponse({ body: makeBody([chatLine('early text', false), chatLine('', true)]) }),
    ]);
    const iterator = h.provider.stream(baseReq(mutableSignal()))[Symbol.asyncIterator]();
    const first = await iterator.next(); // text arrives → cancelFirstTimer()
    assert.ok(first.value?.type === 'text');
    assert.strictEqual(h.driver.wasCancelled(TIMEOUT_MS), true); // cancel() ran
    h.driver.fire(TIMEOUT_MS); // a stale fire must now do NOTHING
    const second = await iterator.next();
    assert.ok(second.value?.type === 'done'); // completion, not a timeout
    const third = await iterator.next();
    assert.strictEqual(third.done, true); // generator terminated cleanly
  });

  it('user cancellation wins over timeout even when both windows elapse', async () => {
    let released = false;
    const h = harness([
      makeResponse({
        body: makeBody([chatLine('half', false)], {
          stallAfter: 1,
          onReturn: () => {
            released = true;
          },
        }),
      }),
    ]);
    const signal = mutableSignal();
    const iterator = h.provider.stream(baseReq(signal))[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.ok(first.value?.type === 'text');
    const pending = iterator.next();
    await spin();
    signal.isCancellationRequested = true;
    h.driver.fire(TIMEOUT_MS); // fires BOTH the poll (≤ ms) and the timer
    const settled = await pending;
    const terminal = settled.value;
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') {
      assert.strictEqual(terminal.code, 'cancelled'); // cancellation precedence
    }
    // Complete the generator so its finally (reader release) runs.
    await iterator.return?.(undefined);
    await spin();
    assert.strictEqual(released, true);
  });

  it('after completion no timers or readers dangle', async () => {
    let released = false;
    const h = harness([
      makeResponse({
        body: makeBody([chatLine('hi', false), chatLine('', true)], {
          onReturn: () => {
            released = true;
          },
        }),
      }),
    ]);
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.ok(events[events.length - 1]?.type === 'done');
    await spin();
    assert.strictEqual(released, true);
    assert.strictEqual(h.driver.pendingCount, 0); // every timer cancelled
  });
});
