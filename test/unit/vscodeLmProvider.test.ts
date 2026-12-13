/**
 * VS Code Language Model provider tests (P4.1d) — discovery mapping, message
 * conversion, streaming shape, privacy fail-closed, cancellation and timeout —
 * all through an INJECTED vscode shim + timer dependencies so no real
 * `vscode` module is ever imported here (unit tests run in plain Node).
 *
 * Harness pieces:
 * - `TimerDriver`: every scheduled timer is recorded and fired MANUALLY via
 *   `fire(ms)`; `wasCancelled(ms)` proves a timer's cancel function ran.
 * - `makeLmStream`: a controllable async-iterable of stream parts whose reads
 *   can STALL (to prove the cancel-poll/timeout breaks a hung read), can
 *   REJECT mid-stream, and whose `return()` is hookable (release proof).
 * - The fake vscode api is a strict spy: `selectChatModels` and
 *   `sendRequest` record every argument, and a call that should never
 *   happen is directly observable as zero records.
 */
import * as assert from 'assert';
import {
  VsCodeLmProvider,
  buildLmMessages,
  classifyLmError,
  type TimerDeps,
  type VsCancellationTokenLike,
  type VsLmApi,
  type VsLmChat,
  type VsLmMessageStatics,
  type VsLmRequestOptions,
  type VsLmResponseLike,
} from '../../src/ai/providers/vscodeLmProvider';
import type { AIRequest, AIModelInfo, AIStreamEvent } from '../../src/ai/types';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TIMEOUT_MS = 12_345; // distinctive so fire() cannot accidentally hit polls
const POLL_MS = 5;
const MODEL_ID = 'copilot/gpt-5-mini';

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

interface StreamHooks {
  /** next() stalls forever AFTER this many parts until return() is called. */
  stallAfter?: number;
  /** The read AFTER the last part throws this (mid-stream data error). */
  rejectWith?: unknown;
  onReturn?: () => void;
}

/** Controllable async-iterable of model stream parts; `return()` is hookable. */
function makeLmStream(
  parts: readonly unknown[],
  hooks: StreamHooks = {}
): AsyncIterable<unknown> {
  let index = 0;
  let stalledResolve: ((result: IteratorResult<unknown>) => void) | undefined;
  const iterator: AsyncIterator<unknown> = {
    next: (): Promise<IteratorResult<unknown>> => {
      if (hooks.stallAfter !== undefined && index === hooks.stallAfter) {
        index += 1;
        return new Promise<IteratorResult<unknown>>((resolve) => {
          stalledResolve = resolve;
        });
      }
      if (hooks.rejectWith !== undefined && index >= parts.length) {
        throw hooks.rejectWith;
      }
      if (index < parts.length) {
        const part = parts[index];
        index += 1;
        if (part !== undefined) return Promise.resolve({ value: part, done: false });
      }
      return Promise.resolve({ value: undefined as unknown as unknown, done: true });
    },
    return: async (): Promise<IteratorResult<unknown>> => {
      hooks.onReturn?.();
      if (stalledResolve) {
        const resolve = stalledResolve;
        stalledResolve = undefined;
        resolve({ value: undefined as unknown as unknown, done: true });
      }
      return { value: undefined as unknown as unknown, done: true };
    },
  };
  return { [Symbol.asyncIterator]: () => iterator };
}

/** One recorded `sendRequest` call, with every argument the shim received. */
interface SendCall {
  messages: readonly { role: number; content: string | readonly unknown[] }[];
  options?: VsLmRequestOptions;
  token?: VsCancellationTokenLike;
}

/** How one named model should behave when it is discovered / called. */
interface ModelSpec {
  name?: string;
  id?: string;
  maxInputTokens?: number;
  /** Override the resolved response entirely (e.g. null / missing stream). */
  response?: unknown;
  /** sendRequest rejects with this instead of resolving. */
  rejectWith?: unknown;
  streamParts?: readonly unknown[];
  streamHooks?: StreamHooks;
}

/** A RAW discovery entry (unusable shapes are tested through these verbatim). */
interface RawEntry {
  raw: unknown;
}

const isRawEntry = (entry: unknown): entry is RawEntry =>
  typeof entry === 'object' && entry !== null && 'raw' in (entry as object);

/** Real-shaped chat model with a recordable `sendRequest`. */
function fakeModel(spec: ModelSpec, onCall?: (call: SendCall) => void): VsLmChat {
  const model = {
    name: spec.name ?? 'GPT-5 mini',
    id: spec.id ?? MODEL_ID,
    vendor: 'copilot',
    family: 'gpt-5-mini',
    version: '1.0',
    maxInputTokens: spec.maxInputTokens ?? 64_000,
    sendRequest(
      messages: { role: number; content: string | readonly unknown[] }[],
      options?: VsLmRequestOptions,
      token?: VsCancellationTokenLike
    ): PromiseLike<VsLmResponseLike> {
      onCall?.({ messages, options, token });
      if (spec.rejectWith !== undefined) {
        return Promise.reject(spec.rejectWith) as unknown as PromiseLike<VsLmResponseLike>;
      }
      const response =
        'response' in spec
          ? spec.response
          : {
              stream: makeLmStream(spec.streamParts ?? [], spec.streamHooks ?? {}),
            };
      return Promise.resolve(response as VsLmResponseLike);
    },
  };
  return model as unknown as VsLmChat;
}

/** A message record matching the shim's structural message shape. */
function msg(
  role: number,
  content: string | readonly unknown[],
  name?: string
): { role: number; content: string | readonly unknown[]; name?: string } {
  return name === undefined ? { role, content } : { role, content, name };
}

/** Real-shaped message statics — plain records, no vscode import. */
const statics: VsLmMessageStatics = {
  User: (content, name) => msg(1, content, name),
  Assistant: (content, name) => msg(2, content, name),
};

/** Fake CancellationTokenSource instance — records every cancel/dispose call. */
interface FakeCtsInterface {
  token: VsCancellationTokenLike;
  cancelCount: number;
  disposed: boolean;
  cancel(): void;
  dispose(): void;
}

function makeFakeCts(): FakeCtsInterface {
  const inst = {
    cancelCount: 0,
    disposed: false,
    token: {
      isCancellationRequested: false,
      onCancellationRequested: (): { dispose(): void } => ({ dispose(): void {} }),
    },
    cancel(): void {
      inst.cancelCount += 1;
      inst.token.isCancellationRequested = true;
    },
    dispose(): void {
      inst.disposed = true;
    },
  };
  return inst;
}

interface Harness {
  provider: VsCodeLmProvider;
  driver: TimerDriver;
  /** Every selector passed to selectChatModels, in order. */
  selectCalls: Array<Record<string, string> | undefined>;
  /** Every sendRequest call, in order (only wired ModelSpec models record). */
  sendCalls: SendCall[];
  /** Every CancellationTokenSource the provider created, in order. */
  ctsInstances: FakeCtsInterface[];
}

/**
 * Builds a provider wired to a strict fake vscode shim.
 * - `models`: ModelSpec entries become real-shaped fakes wired to the
 *   sendCalls log; RawEntry values flow through discovery verbatim.
 * - an `Error` in `models` makes discovery REJECT (fail path).
 * - `allowRemoteRaw`: the EXACT value passed to the provider (even
 *   `undefined` — the key's presence is what carries it, so no defaulting
 *   footgun can swallow an explicit "off" value). Absent = `true`.
 */
function harness(
  opts: {
    models?: Array<ModelSpec | RawEntry> | Error;
    allowRemoteRaw?: unknown;
    firstTokenTimeoutMs?: number;
    /** No shim at all → the lazy `require('vscode')` path fails in Node. */
    withoutVscode?: boolean;
  } = {}
): Harness {
  const driver = new TimerDriver();
  const selectCalls: Harness['selectCalls'] = [];
  const sendCalls: Harness['sendCalls'] = [];
  const ctsInstances: Harness['ctsInstances'] = [];

  const ctsFactory = function ctsFactory(): FakeCtsInterface {
    const inst = makeFakeCts();
    ctsInstances.push(inst);
    return inst;
  } as unknown as VsLmApi['CancellationTokenSource'];

  const api: VsLmApi = {
    lm: {
      selectChatModels: async (
        selector?: Record<string, string>
      ): Promise<VsLmChat[]> => {
        selectCalls.push(selector);
        if (opts.models instanceof Error) throw opts.models;
        // ModelSpec entries get wired models; RawEntry values stay raw.
        return ((opts.models ?? []) as Array<ModelSpec | RawEntry>).map((entry) =>
          isRawEntry(entry)
            ? (entry.raw as VsLmChat)
            : fakeModel(entry, (call) => sendCalls.push(call))
        );
      },
    },
    LanguageModelChatMessage: statics,
    CancellationTokenSource: ctsFactory,
  };

  const provider = new VsCodeLmProvider({
    ...(opts.withoutVscode ? {} : { vscode: api }),
    allowRemote: 'allowRemoteRaw' in opts ? opts.allowRemoteRaw : true,
    firstTokenTimeoutMs: opts.firstTokenTimeoutMs ?? TIMEOUT_MS,
    deps: { timer: driver.timer, pollIntervalMs: POLL_MS },
  });
  return { provider, driver, selectCalls, sendCalls, ctsInstances };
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
    model: MODEL_ID,
    signal,
    ...overrides,
  };
}

/** Lets microtasks (send resolution, race parking) settle. */
async function spin(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Collects a FULL run of stream() — the generator always terminates itself. */
async function collect(provider: VsCodeLmProvider, req: AIRequest): Promise<AIStreamEvent[]> {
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

// ---------------------------------------------------------------------------
// Message conversion (the honest system-prompt fold)
// ---------------------------------------------------------------------------

describe('vscodeLmProvider — message conversion', () => {
  it('folds the system prompt into the FIRST user turn (1.95 has no system role)', () => {
    const messages = buildLmMessages(statics, 'sys prompt', [
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: 'hey' },
      { role: 'user', text: 'again' },
    ]);
    assert.deepStrictEqual(
      messages.map((m) => ({ role: m.role, content: m.content })),
      [
        { role: 1, content: 'sys prompt\n\nhi' },
        { role: 2, content: 'hey' },
        { role: 1, content: 'again' },
      ]
    );
  });

  it('a system-only request is sent as its own user message', () => {
    const messages = buildLmMessages(statics, 'only instructions', []);
    assert.deepStrictEqual(
      messages.map((m) => ({ role: m.role, content: m.content })),
      [{ role: 1, content: 'only instructions' }]
    );
  });

  it('blank system prompt adds nothing; empty request yields true emptiness', () => {
    assert.deepStrictEqual(
      buildLmMessages(statics, '   ', [{ role: 'user', text: 'q' }]).map((m) => m.content),
      ['q']
    );
    assert.deepStrictEqual(buildLmMessages(statics, '', []), []);
  });

  it('classifyLmError maps the LanguageModelError names honestly — and never throws', () => {
    assert.strictEqual(classifyLmError({ code: 'NoPermissions' }), 'consentDenied');
    assert.strictEqual(classifyLmError({ code: 'NotFound' }), 'noModel');
    assert.strictEqual(classifyLmError({ code: 'Blocked' }), 'rejected');
    assert.strictEqual(classifyLmError(new Error('anything')), 'unknown');
    assert.strictEqual(classifyLmError(undefined), 'unknown');
    // A hostile `code` getter cannot escape the mapper either.
    const hostile = {
      get code(): string {
        throw new Error('no peeking');
      },
    };
    assert.strictEqual(classifyLmError(hostile), 'unknown');
  });
});

// ---------------------------------------------------------------------------
// Model discovery
// ---------------------------------------------------------------------------

describe('vscodeLmProvider — model discovery', () => {
  it('maps discovered models with real ids/labels and conservative remote processing', async () => {
    const h = harness({
      models: [
        { id: 'copilot/gpt-5-mini', name: 'GPT-5 mini', maxInputTokens: 64_000 },
        { id: 'copilot/gpt-5', name: 'GPT-5', maxInputTokens: 128_000 },
      ],
    });
    const models: AIModelInfo[] = await h.provider.listModels();
    assert.deepStrictEqual(
      models.map((m) => ({ id: m.id, label: m.label, provider: m.provider, processing: m.processing })),
      [
        { id: 'copilot/gpt-5-mini', label: 'GPT-5 mini', provider: 'vscode-lm', processing: 'remote' },
        { id: 'copilot/gpt-5', label: 'GPT-5', provider: 'vscode-lm', processing: 'remote' },
      ]
    );
    assert.strictEqual(models[0]?.maxInputTokens, 64_000);
    assert.strictEqual(models[0]?.isDefault, undefined); // no fabricated default
    assert.strictEqual(h.provider.statusNote(), undefined); // usable — no note
    assert.strictEqual(h.provider.isConfigured(), true);
  });

  it('an empty discovery list resolves [] with an honest status note', async () => {
    const h = harness({ models: [] });
    assert.deepStrictEqual(await h.provider.listModels(), []);
    assert.ok(h.provider.statusNote()?.includes('No VS Code language models'));
  });

  it('discovery rejection resolves [] without throwing and says why', async () => {
    const h = harness({ models: new Error('host exploded') });
    assert.deepStrictEqual(await h.provider.listModels(), []);
    assert.strictEqual(h.selectCalls.length, 1); // attempted, then failed honestly
    assert.ok(h.provider.statusNote()?.includes('discovery failed'));
  });

  it('a non-array discovery result resolves [] honestly', async () => {
    const driver = new TimerDriver();
    const badApi = {
      lm: {
        selectChatModels: async (): Promise<unknown> => ({ not: 'a list' }),
      },
      LanguageModelChatMessage: statics,
    } as unknown as VsLmApi;
    const provider = new VsCodeLmProvider({
      vscode: badApi,
      allowRemote: true,
      deps: { timer: driver.timer },
    });
    assert.deepStrictEqual(await provider.listModels(), []);
    assert.ok(provider.statusNote()?.includes('unexpected'));
  });

  it('unusable entries are DROPPED, never fabricated; all-invalid is honest', async () => {
    const h = harness({
      models: [
        { id: 'ok/model' },
        { raw: { name: 'no-id' } },
        { raw: { id: '  ' } },
        { raw: { id: 'x/model' /* no usable sendRequest */ } },
        { raw: null },
        { raw: 42 },
      ],
    });
    const models = await h.provider.listModels();
    assert.deepStrictEqual(models.map((m) => m.id), ['ok/model']);
    assert.strictEqual(h.provider.statusNote(), undefined);

    const allBad = harness({
      models: [{ raw: null }, { raw: 42 }, { raw: { name: 'x' } }],
    });
    assert.deepStrictEqual(await allBad.provider.listModels(), []);
    assert.ok(allBad.provider.statusNote()?.includes('none were usable'));
  });

  it('an id without a label falls back to the real identifier — never invented text', async () => {
    const h = harness({ models: [{ id: 'only-id', name: '   ' }] });
    const models = await h.provider.listModels();
    assert.strictEqual(models[0]?.label, 'only-id');
  });

  it('remote processing DISALLOWED: nothing listed, discovery never contacted', async () => {
    for (const off of [false, undefined, 'yes', 1]) {
      const h = harness({ models: [{ id: 'm' }], allowRemoteRaw: off });
      assert.deepStrictEqual(await h.provider.listModels(), []);
      assert.strictEqual(h.selectCalls.length, 0); // fail closed BEFORE any API use
      assert.ok(h.provider.statusNote()?.includes('vivaMate.aiAllowRemote'));
      assert.strictEqual(h.provider.isConfigured(), false);
    }
  });

  it('without a real VS Code host: [], honest note, still never throws', async () => {
    const h = harness({ withoutVscode: true });
    assert.deepStrictEqual(await h.provider.listModels(), []);
    assert.ok(h.provider.statusNote()?.includes('not available in this environment'));
    assert.strictEqual(h.provider.isConfigured(), false);
  });
});

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

describe('vscodeLmProvider — streaming', () => {
  it('streams text parts incrementally; exactly one done terminal; honest counts', async () => {
    const h = harness({
      models: [{ streamParts: [{ value: 'Hello' }, { value: ' world' }] }],
    });
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.strictEqual(countTerminals(events), 1);
    const terminal = events[events.length - 1];
    assert.ok(terminal?.type === 'done');
    if (terminal.type === 'done') {
      assert.strictEqual(terminal.charsOut, 'Hello world'.length);
      assert.strictEqual(terminal.modelUsed, MODEL_ID);
      assert.ok(terminal.elapsedMs >= 0);
    }
    assert.deepStrictEqual(textsOf(events).join(''), 'Hello world');
  });

  it('non-text parts (tool calls, data) are skipped without inventing text', async () => {
    const h = harness({
      models: [
        { streamParts: [{ value: 'a' }, { callId: 't1', arguments: '{}' }, { value: 'b' }] },
      ],
    });
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.deepStrictEqual(textsOf(events), ['a', 'b']);
    assert.ok(events[events.length - 1]?.type === 'done');
  });

  it('sends the converted messages, a justification, and the bridge token', async () => {
    const h = harness({ models: [{ streamParts: [] }] });
    await collect(
      h.provider,
      baseReq(mutableSignal(), { systemPrompt: 'sys prompt' })
    );
    assert.strictEqual(h.sendCalls.length, 1);
    const sendCall = h.sendCalls[0];
    assert.ok(sendCall);
    assert.deepStrictEqual(
      sendCall.messages.map((m) => ({ role: m.role, content: m.content })),
      [{ role: 1, content: 'sys prompt\n\nhi' }]
    );
    // Justification: a fixed explanatory phrase, carries NO prompt content.
    assert.strictEqual(typeof sendCall.options?.justification, 'string');
    assert.ok(!JSON.stringify(sendCall.options).includes('hi'));
    // The created token source is handed to the request.
    assert.strictEqual(h.ctsInstances.length, 1);
    assert.strictEqual(sendCall.token, h.ctsInstances[0]?.token);
  });

  it('an empty stream still terminates with one done event (zero chars)', async () => {
    const h = harness({ models: [{ streamParts: [] }] });
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.strictEqual(events.length, 1);
    const terminal = events[0];
    assert.ok(terminal?.type === 'done');
    if (terminal.type === 'done') assert.strictEqual(terminal.charsOut, 0);
  });

  it('an empty/invalid model selection → noModel, nothing sent', async () => {
    for (const badModel of [undefined, '', '   ']) {
      const h = harness({ models: [{ streamParts: [] }] });
      const events = await collect(
        h.provider,
        baseReq(mutableSignal(), { model: badModel })
      );
      assert.strictEqual(h.sendCalls.length, 0);
      assert.strictEqual(h.selectCalls.length, 0);
      assert.strictEqual(events.length, 1);
      const terminal = events[0];
      assert.ok(terminal?.type === 'error');
      if (terminal.type === 'error') assert.strictEqual(terminal.code, 'noModel');
    }
  });

  it('an UNKNOWN model id → noModel; the selector carried exactly that id', async () => {
    const h = harness({ models: [] });
    const events = await collect(
      h.provider,
      baseReq(mutableSignal(), { model: 'ghost/model' })
    );
    assert.deepStrictEqual(h.selectCalls, [{ id: 'ghost/model' }]);
    assert.strictEqual(h.sendCalls.length, 0);
    const terminal = events[events.length - 1];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') assert.strictEqual(terminal.code, 'noModel');
  });

  it('a model id that cannot be used (no sendRequest) → noModel, nothing sent', async () => {
    const h = harness({
      models: [{ raw: { id: MODEL_ID /* no usable sendRequest */ } }],
    });
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.strictEqual(h.sendCalls.length, 0);
    const terminal = events[events.length - 1];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') assert.strictEqual(terminal.code, 'noModel');
  });

  it('discovery failing inside stream() → one unknown error with bounded raw', async () => {
    const h = harness({ models: new Error('discovery boom') });
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.strictEqual(events.length, 1);
    const terminal = events[0];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') {
      assert.strictEqual(terminal.code, 'unknown');
      assert.ok(terminal.message.includes('discovery'));
      assert.ok((terminal.raw ?? '').includes('discovery boom'));
    }
  });

  it('nothing to send after conversion → one badResponse error', async () => {
    const h = harness({ models: [{ streamParts: [] }] });
    const events = await collect(
      h.provider,
      baseReq(mutableSignal(), { systemPrompt: '   ', turns: [] })
    );
    assert.strictEqual(h.sendCalls.length, 0);
    const terminal = events[events.length - 1];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') assert.strictEqual(terminal.code, 'badResponse');
  });

  it('a response without a usable stream → exactly one badResponse error', async () => {
    for (const response of [null, undefined, {}, { stream: 'not-iterable' }]) {
      const h = harness({ models: [{ response }] });
      const events = await collect(h.provider, baseReq(mutableSignal()));
      assert.strictEqual(countTerminals(events), 1);
      const terminal = events[events.length - 1];
      assert.ok(terminal?.type === 'error');
      if (terminal.type === 'error') assert.strictEqual(terminal.code, 'badResponse');
    }
  });

  it('a mid-stream data error → text deltas kept, one unknown terminal', async () => {
    const h = harness({
      models: [
        { streamParts: [{ value: 'partial' }], streamHooks: { rejectWith: new Error('data oops') } },
      ],
    });
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.deepStrictEqual(textsOf(events), ['partial']);
    assert.strictEqual(countTerminals(events), 1);
    const terminal = events[events.length - 1];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') {
      assert.strictEqual(terminal.code, 'unknown');
      assert.ok((terminal.raw ?? '').includes('data oops'));
    }
  });

  it('stream() NEVER throws across the boundary — even hostile error values', async () => {
    const hostile: unknown = {
      get code(): string {
        throw new Error('no peeking');
      },
      toString(): string {
        throw new Error('unprintable');
      },
    };
    const h = harness({ models: [{ rejectWith: hostile }] });
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.strictEqual(events.length, 1);
    const terminal = events[0];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') assert.strictEqual(terminal.code, 'unknown');
  });
});

// ---------------------------------------------------------------------------
// Privacy & consent (fail closed)
// ---------------------------------------------------------------------------

describe('vscodeLmProvider — privacy & consent', () => {
  it('remote DISALLOWED: stream fails closed with consentDenied BEFORE any contact', async () => {
    for (const off of [false, undefined, 'yes', 1]) {
      const h = harness({ models: [{ streamParts: [] }], allowRemoteRaw: off });
      const events = await collect(h.provider, baseReq(mutableSignal()));
      assert.strictEqual(h.selectCalls.length, 0); // not even model resolution
      assert.strictEqual(h.sendCalls.length, 0);
      assert.strictEqual(events.length, 1);
      const terminal = events[0];
      assert.ok(terminal?.type === 'error');
      if (terminal.type === 'error') assert.strictEqual(terminal.code, 'consentDenied');
      assert.ok(terminal.message.includes('vivaMate.aiAllowRemote'));
    }
  });

  it('consent refusal (NoPermissions) → one consentDenied terminal', async () => {
    const h = harness({
      models: [{ rejectWith: Object.assign(new Error('not allowed'), { code: 'NoPermissions' }) }],
    });
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.strictEqual(countTerminals(events), 1);
    const terminal = events[events.length - 1];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') assert.strictEqual(terminal.code, 'consentDenied');
  });

  it('NotFound and Blocked rejections map honestly, one terminal each', async () => {
    const gone = harness({
      models: [{ rejectWith: Object.assign(new Error('gone'), { code: 'NotFound' }) }],
    });
    const goneEvents = await collect(gone.provider, baseReq(mutableSignal()));
    const goneTerminal = goneEvents[goneEvents.length - 1];
    assert.ok(goneTerminal?.type === 'error');
    if (goneTerminal.type === 'error') assert.strictEqual(goneTerminal.code, 'noModel');

    const blocked = harness({
      models: [{ rejectWith: Object.assign(new Error('quota'), { code: 'Blocked' }) }],
    });
    const blockedEvents = await collect(blocked.provider, baseReq(mutableSignal()));
    const blockedTerminal = blockedEvents[blockedEvents.length - 1];
    assert.ok(blockedTerminal?.type === 'error');
    if (blockedTerminal.type === 'error') assert.strictEqual(blockedTerminal.code, 'rejected');
  });

  it('a generic sendRequest rejection → one unknown terminal with bounded raw', async () => {
    const h = harness({ models: [{ rejectWith: new Error('mystery failure') }] });
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.strictEqual(countTerminals(events), 1);
    const terminal = events[events.length - 1];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') {
      assert.strictEqual(terminal.code, 'unknown');
      assert.ok((terminal.raw ?? '').includes('mystery failure'));
    }
  });

  it('without a real VS Code host the stream fails honestly (unknown), never throws', async () => {
    const h = harness({ withoutVscode: true });
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.strictEqual(events.length, 1);
    const terminal = events[0];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') assert.strictEqual(terminal.code, 'unknown');
    assert.ok(terminal.message.includes('not available in this environment'));
  });
});

// ---------------------------------------------------------------------------
// Cancellation and timeout
// ---------------------------------------------------------------------------

describe('vscodeLmProvider — cancellation & timeout', () => {
  it('cancelled BEFORE the request → cancelled error, nothing contacted', async () => {
    const h = harness({ models: [{ streamParts: [] }] });
    const signal = mutableSignal();
    signal.isCancellationRequested = true;
    const events = await collect(h.provider, baseReq(signal));
    assert.strictEqual(h.selectCalls.length, 0);
    assert.strictEqual(h.sendCalls.length, 0);
    assert.strictEqual(events.length, 1);
    const terminal = events[0];
    assert.ok(terminal?.type === 'error');
    if (terminal.type === 'error') assert.strictEqual(terminal.code, 'cancelled');
  });

  it('mid-stream cancellation unblocks a stalled read, cancels the token, releases the stream', async () => {
    let released = false;
    const h = harness({
      models: [
        {
          streamParts: [{ value: 'first' }],
          streamHooks: { stallAfter: 1, onReturn: () => { released = true; } },
        },
      ],
    });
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
      assert.strictEqual(terminal.message.toLowerCase().includes('timeout'), false);
    }
    // The bridge propagated the cancellation into the Language Model request.
    assert.ok((h.ctsInstances[0]?.cancelCount ?? 0) >= 1);
    // Complete the generator so its finally (stream release) runs.
    await iterator.return?.(undefined);
    await spin();
    assert.strictEqual(released, true);
  });

  it('first-token timeout fires when no text ever arrives', async () => {
    let released = false;
    const h = harness({
      models: [
        { streamParts: [], streamHooks: { stallAfter: 0, onReturn: () => { released = true; } } },
      ],
    });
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
    // The timeout propagated into the Language Model request too.
    assert.ok((h.ctsInstances[0]?.cancelCount ?? 0) >= 1);
    await iterator.return?.(undefined);
    await spin();
    assert.strictEqual(released, true);
  });

  it('the first-token timer is CLEARed once text flows — firing it late is a no-op', async () => {
    const h = harness({ models: [{ streamParts: [{ value: 'early text' }, { value: ' plus' }] }] });
    const iterator = h.provider.stream(baseReq(mutableSignal()))[Symbol.asyncIterator]();
    const first = await iterator.next(); // text arrives → cancelFirstTimer()
    assert.ok(first.value?.type === 'text');
    assert.strictEqual(h.driver.wasCancelled(TIMEOUT_MS), true); // cancel() ran
    h.driver.fire(TIMEOUT_MS); // a stale fire must now do NOTHING
    const second = await iterator.next();
    assert.ok(second.value?.type === 'text'); // the second part still streams
    const third = await iterator.next();
    assert.ok(third.value?.type === 'done'); // completion, not a timeout
    const fourth = await iterator.next();
    assert.strictEqual(fourth.done, true); // generator terminated cleanly
  });

  it('user cancellation wins over timeout even when both windows elapse', async () => {
    let released = false;
    const h = harness({
      models: [
        {
          streamParts: [{ value: 'half' }],
          streamHooks: { stallAfter: 1, onReturn: () => { released = true; } },
        },
      ],
    });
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
    await iterator.return?.(undefined);
    await spin();
    assert.strictEqual(released, true);
  });

  it('after completion no timers, readers, or token sources dangle', async () => {
    const h = harness({ models: [{ streamParts: [{ value: 'hi' }] }] });
    const events = await collect(h.provider, baseReq(mutableSignal()));
    assert.ok(events[events.length - 1]?.type === 'done');
    await spin();
    assert.strictEqual(h.driver.pendingCount, 0); // every timer cancelled
    const cts = h.ctsInstances[0];
    assert.ok(cts);
    assert.strictEqual(cts.disposed, true); // the bridge source is disposed
  });

  it('the default first-token timeout is the P4.1a default (60 s)', async () => {
    const driver = new TimerDriver();
    const provider = new VsCodeLmProvider({
      vscode: {
        lm: {
          selectChatModels: async (): Promise<VsLmChat[]> => [
            fakeModel({ streamParts: [{ value: 'x' }] }),
          ],
        },
        LanguageModelChatMessage: statics,
      },
      allowRemote: true,
      deps: { timer: driver.timer, pollIntervalMs: POLL_MS },
    });
    const events = await collect(
      provider,
      baseReq(mutableSignal(), { model: MODEL_ID })
    );
    assert.ok(events[events.length - 1]?.type === 'done');
    assert.strictEqual(driver.wasCancelled(60_000), true); // the P4.1a default
  });
});

// ---------------------------------------------------------------------------
// unavailabilityCode — WHY nothing may be sent, honestly classified.
// (P4.2 "Something went wrong" fix: the remote-consent posture used to
// surface as 'unknown', which the webview rendered generically — hiding the
// exact fix from the student.)
// ---------------------------------------------------------------------------

describe('vscodeLmProvider — unavailabilityCode', () => {
  it('an usable provider has nothing to explain → undefined', () => {
    const { provider } = harness({ allowRemoteRaw: true });
    assert.strictEqual(provider.isConfigured(), true);
    assert.strictEqual(provider.unavailabilityCode(), undefined);
  });

  it('remote consent OFF → consentDenied, the honest reason (never mislabeled unknown)', () => {
    const h = harness({ allowRemoteRaw: false });
    assert.strictEqual(h.provider.isConfigured(), false);
    assert.strictEqual(h.provider.unavailabilityCode(), 'consentDenied');
    // statusNote() remains the authoritative human line.
    assert.match(h.provider.statusNote() ?? '', /Remote AI processing is disabled/);
  });

  it('no VS Code host at all → undefined (service falls back to unknown + the honest statusNote)', () => {
    const h = harness({ allowRemoteRaw: false, withoutVscode: true });
    assert.strictEqual(h.provider.isConfigured(), false);
    assert.strictEqual(h.provider.unavailabilityCode(), undefined);
    assert.match(h.provider.statusNote() ?? '', /not available in this environment/);
  });
});
