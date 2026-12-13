/**
 * AiService tests (P4.2) — the pure orchestration layer over the P4.1
 * contracts, exercised entirely through fakes:
 *
 * - FakeProvider: a scripted AIProvider with strict spies (every stream()
 *   and listModels() call is recorded and asserted on — nothing is called
 *   behind the test's back).
 * - Fake context packages: shaped exactly like the P4.1b AiContextPackage,
 *   so prompt-composition assertions prove real content flow.
 * - Emitted = the full HostToWebviewMessage record, asserted in exact order.
 *
 * Coverage: happy-path event order, prompt composition (the question never
 * enters the system prompt), history turn plumbing, model resolution
 * (discovered / noModel pre-send / empty → provider default), provider
 * unavailability (no silent fallback), stream forwarding (chunks, done,
 * error, dry stream, throwing stream), cancellation, single-flight supersede
 * (both pre-stream and mid-stream), and describeProviders (discovery runs
 * ONLY for configured providers; deferred provider + sharing posture).
 */
import * as assert from 'assert';
import { AiService, type AiRuntime, type AiServiceDeps } from '../../src/ai/aiService';
import type {
  AIErrorCode,
  AIModelInfo,
  AIProvider,
  AIRequest,
  AIStreamEvent,
  ChatTurn,
  ProviderKind,
} from '../../src/ai/types';
import type { AiContextPackage } from '../../src/ai/contextBuilder';
import { resolveAiSettings, type ResolvedAiSettings } from '../../src/ai/settings';
import type { HostToWebviewMessage } from '../../src/ui/messages';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const MODEL: AIModelInfo = {
  id: 'llama3:8b',
  label: 'Llama 3 (8B)',
  provider: 'ollama',
  processing: 'local',
};

/** Scripted stream entry: the generator awaits `awaitFirst` before yielding. */
interface ScriptedEvent {
  event: AIStreamEvent;
  awaitFirst?: Promise<void>;
}

interface FakeProviderSpec {
  kind?: ProviderKind;
  configured?: boolean;
  note?: string | undefined;
  /**
   * Note that only becomes available AFTER discovery runs — mirrors real
   * providers recording the discovery failure in `statusNote()`.
   */
  noteAfterDiscovery?: string;
  /** The provider's own declared unavailability reason (P4.2 consent fix). */
  unavailabilityCode?: AIErrorCode;
  models?: AIModelInfo[];
  script?: ScriptedEvent[];
  /** Thrown from the generator body when stream() is entered. */
  throwOnStream?: string;
}

interface FakeProvider extends AIProvider {
  readonly streamCalls: AIRequest[];
  readonly listModelCalls: number;
}

function makeProvider(spec: FakeProviderSpec = {}): FakeProvider {
  let listModelCalls = 0;
  let note = spec.note;
  const streamCalls: AIRequest[] = [];
  return {
    kind: spec.kind ?? 'ollama',
    isConfigured: () => spec.configured ?? true,
    statusNote: () => note,
    // Optional contract method: only present when the fake declares one.
    ...(spec.unavailabilityCode === undefined
      ? {}
      : { unavailabilityCode: (): AIErrorCode => spec.unavailabilityCode as AIErrorCode }),
    listModels: () => {
      listModelCalls++;
      if (spec.noteAfterDiscovery !== undefined) note = spec.noteAfterDiscovery;
      return Promise.resolve(spec.models ?? [MODEL]);
    },
    stream(req: AIRequest) {
      streamCalls.push(req);
      const script = spec.script ?? [];
      async function* gen(): AsyncGenerator<AIStreamEvent> {
        if (spec.throwOnStream !== undefined) throw new Error(spec.throwOnStream);
        for (const entry of script) {
          if (entry.awaitFirst) await entry.awaitFirst;
          yield entry.event;
        }
        // Ends WITHOUT a terminal → exercises the honest dry-stream path.
      }
      return gen();
    },
    streamCalls,
    get listModelCalls() {
      return listModelCalls;
    },
  };
}

const EMPTY_COUNTS: AiContextPackage['counts'] = {
  filesConsidered: 0,
  filesSelected: 0,
  filesRead: 0,
  filesShared: 0,
  filesExcludedByPrivacy: 0,
  filesUnreadable: 0,
  filesSkippedBudget: 0,
};

function makeContext(question: string, overrides: Partial<AiContextPackage> = {}): AiContextPackage {
  return {
    question,
    sharing: 'relevant-files',
    structure: 'root/\n  src/\n    main.ts',
    excerpts: [
      { relativePath: 'src/main.ts', content: 'export const main = 1;', truncated: false },
    ],
    counts: { ...EMPTY_COUNTS, filesShared: 1 },
    budget: { configuredChars: 65536, usedChars: 40, exhausted: false },
    cancelled: false,
    notices: ['No previous analysis profile found.'],
    sharingStatement: 'Project structure plus 1 relevant file excerpt will be shared',
    ...overrides,
  };
}

function makeSettings(model: string, overrides: Record<string, unknown> = {}): ResolvedAiSettings {
  return resolveAiSettings({
    provider: 'ollama',
    model,
    aiSharing: 'relevant-files',
    aiAllowRemote: false,
    ollamaUrl: 'http://127.0.0.1:11434',
    ...overrides,
  });
}

interface Harness {
  service: AiService;
  emitted: AiEmission[];
  provider: FakeProvider;
  settings: ResolvedAiSettings;
  /** The cancellation signal handed to buildContext (service-owned). */
  lastBuildSignal?: { isCancellationRequested: boolean };
  nextSession: () => string;
}

/** Every emission asserted on carries a payload ('analysisStarted' has none). */
type AiEmission = Extract<HostToWebviewMessage, { payload: unknown }>;

function createHarness(options: {
  settings?: ResolvedAiSettings;
  provider?: FakeProvider;
  context?: AiContextPackage;
  providers?: AiRuntime['providers'];
} = {}): Harness {
  const settings = options.settings ?? makeSettings(MODEL.id);
  const provider = options.provider ?? makeProvider();
  const emitted: AiEmission[] = [];
  let session = 0;

  const runtime: AiRuntime = {
    settings,
    providers: options.providers ?? { ollama: provider },
  };
  const deps: AiServiceDeps = {
    resolveRuntime: () => runtime,
    buildContext: (_question, signal) => {
      harness.lastBuildSignal = signal;
      return options.context ?? makeContext(_question);
    },
    emit: (message) => {
      emitted.push(message as AiEmission);
    },
    nextSessionId: () => `s${++session}`,
  };
  const harness: Harness = {
    service: new AiService(deps),
    emitted,
    provider,
    settings,
    nextSession: () => `s${session}`,
  };
  return harness;
}

// Assertion helpers ------------------------------------------------------------

/** Indexes with an assertion — noUncheckedIndexedAccess never bites twice. */
function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  assert.ok(item !== undefined, `expected an item at index ${index}, got ${items.length} items`);
  return item;
}

const sessionOf = (message: AiEmission): string =>
  (message.payload as { session?: string }).session ?? '';

function types(emitted: AiEmission[]): string[] {
  return emitted.map((m) => m.type);
}

function payloadOf(emitted: AiEmission[], type: HostToWebviewMessage['type']): { payload: unknown; session: string } {
  const found = emitted.filter((m) => m.type === type);
  assert.ok(found.length > 0, `expected at least one ${type} event, got: ${emitted.map((m) => m.type).join(',')}`);
  const message = found[found.length - 1];
  assert.ok(message !== undefined);
  return { payload: message.payload, session: sessionOf(message) };
}

/** Lets all pending microtasks (and one macrotask) drain. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1));

// ---------------------------------------------------------------------------
// Event flow
// ---------------------------------------------------------------------------

describe('aiService.ask — event flow', () => {
  it('happy path: exactly aiStarted → aiChunk* → aiDone in order with measured context', async () => {
    const provider = makeProvider({
      script: [
        { event: { type: 'text', text: 'Hello ' } },
        { event: { type: 'text', text: 'world.' } },
        { event: { type: 'done', charsOut: 12, elapsedMs: 800, modelUsed: MODEL.id } },
      ],
    });
    const h = createHarness({ provider });
    await h.service.ask('Explain my project architecture.');

    assert.deepStrictEqual(types(h.emitted), ['aiStarted', 'aiChunk', 'aiChunk', 'aiDone']);

    const started = at(h.emitted, 0).payload as {
      session: string;
      provider: ProviderKind;
      modelId: string;
      modelLabel: string;
      processing: string;
      contextShared: { mode: string; filesIncluded: number; charsIncluded: number };
    };
    assert.deepStrictEqual(started, {
      session: 's1',
      provider: 'ollama',
      modelId: MODEL.id,
      modelLabel: MODEL.label,
      processing: 'local',
      contextShared: { mode: 'relevant-files', filesIncluded: 1, charsIncluded: 40 },
    });

    assert.deepStrictEqual(at(h.emitted, 1).payload, { session: 's1', text: 'Hello ' });
    assert.deepStrictEqual(at(h.emitted, 2).payload, { session: 's1', text: 'world.' });
    assert.deepStrictEqual(at(h.emitted, 3).payload, {
      session: 's1',
      charsOut: 12,
      elapsedMs: 800,
      model: MODEL.id,
    });
  });

  it('forwards a provider error event as the terminal aiError (code preserved)', async () => {
    const provider = makeProvider({
      script: [
        { event: { type: 'text', text: 'partial…' } },
        { event: { type: 'error', code: 'timeout', message: 'no first token in time' } },
      ],
    });
    const h = createHarness({ provider });
    await h.service.ask('What does this file do?');

    assert.deepStrictEqual(types(h.emitted), ['aiStarted', 'aiChunk', 'aiError']);
    const error = at(h.emitted, 2).payload as { session: string; code: AIErrorCode; message: string };
    assert.deepStrictEqual(error, {
      session: 's1',
      code: 'timeout',
      message: 'no first token in time',
    });
  });

  it('a stream that runs dry (no done/error) fails honestly with badResponse', async () => {
    const provider = makeProvider({
      script: [{ event: { type: 'text', text: 'trailing chunk…' } }],
    });
    const h = createHarness({ provider });
    await h.service.ask('Which database does this project use?');

    assert.deepStrictEqual(types(h.emitted), ['aiStarted', 'aiChunk', 'aiError']);
    const error = payloadOf(h.emitted, 'aiError').payload as { code: AIErrorCode; message: string };
    assert.strictEqual(error.code, 'badResponse');
    assert.match(error.message, /without a completion or error/);
  });

  it('aiDone keeps the provider-reported modelUsed when it is non-empty', async () => {
    const provider = makeProvider({
      script: [{ event: { type: 'done', charsOut: 5, elapsedMs: 10, modelUsed: 'actually-used' } }],
    });
    const h = createHarness({ provider });
    await h.service.ask('How does my frontend talk to my backend?');

    const done = payloadOf(h.emitted, 'aiDone').payload as { model: string };
    assert.strictEqual(done.model, 'actually-used');
  });

  it('provider.stream() throwing never escapes ask() — exactly one aiError unknown', async () => {
    const provider = makeProvider({ throwOnStream: 'boom' });
    const h = createHarness({ provider });
    await assert.doesNotReject(() => h.service.ask('Where is the API configuration?'));

    assert.deepStrictEqual(types(h.emitted), ['aiStarted', 'aiError']);
    const error = payloadOf(h.emitted, 'aiError').payload as { code: AIErrorCode; message: string };
    assert.strictEqual(error.code, 'unknown');
    assert.match(error.message, /boom/);
  });

  it('an empty question is refused honestly, without touching any provider', async () => {
    const provider = makeProvider();
    const h = createHarness({ provider, context: makeContext('') });
    await h.service.ask('   ');

    assert.deepStrictEqual(types(h.emitted), ['aiError']);
    const error = payloadOf(h.emitted, 'aiError').payload as { code: AIErrorCode };
    assert.strictEqual(error.code, 'badResponse');
    assert.strictEqual(provider.listModelCalls, 0);
    assert.strictEqual(provider.streamCalls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Request / prompt composition
// ---------------------------------------------------------------------------

describe('aiService.ask — request composition', () => {
  const completionScript = [
    { event: { type: 'done', charsOut: 1, elapsedMs: 1, modelUsed: MODEL.id } } as ScriptedEvent,
  ];

  it('system prompt carries instruction + statement + structure + excerpts + notices, NEVER the question', async () => {
    const provider = makeProvider({ script: completionScript });
    const h = createHarness({ provider });
    await h.service.ask('What happens when a user logs in?');

    const req = provider.streamCalls[0];
    assert.ok(req);
    assert.match(req.systemPrompt, /VivaMate AI/);
    assert.match(req.systemPrompt, /Project structure plus 1 relevant file excerpt will be shared/);
    assert.match(req.systemPrompt, /src\/main\.ts/);
    assert.match(req.systemPrompt, /export const main = 1;/);
    assert.match(req.systemPrompt, /No previous analysis profile found\./);
    assert.ok(
      !req.systemPrompt.includes('What happens when a user logs in?'),
      'the question must NOT be embedded in the system prompt'
    );
  });

  it('history turns pass through verbatim with the current question LAST — no duplication', async () => {
    const provider = makeProvider({ script: completionScript });
    const h = createHarness({ provider });
    const history: ChatTurn[] = [
      { role: 'user', text: 'Explain my project folder structure.' },
      { role: 'assistant', text: 'It has src/ and test/.' },
    ];
    await h.service.ask('Now explain the authentication flow.', history);

    assert.deepStrictEqual(at(provider.streamCalls, 0).turns, [
      ...history,
      { role: 'user', text: 'Now explain the authentication flow.' },
    ]);
  });

  it('the request carries the resolved model id and the service-owned signal', async () => {
    const provider = makeProvider({ script: completionScript });
    const h = createHarness({ provider });
    await h.service.ask('What technologies are used?');

    assert.strictEqual(at(provider.streamCalls, 0).model, MODEL.id);
    assert.strictEqual(at(provider.streamCalls, 0).signal, h.lastBuildSignal);
  });

  it('the buildContext signal is the SAME object cancel() flips', async () => {
    let ungate!: () => void;
    const gate = new Promise<void>((resolve) => {
      ungate = resolve;
    });
    const provider = makeProvider({
      script: [{ event: { type: 'text', text: 'stalled' }, awaitFirst: gate }],
    });
    const h = createHarness({ provider });
    const pending = h.service.ask('Explain the authentication flow.');
    await settle();

    assert.strictEqual(h.lastBuildSignal?.isCancellationRequested, false);
    h.service.cancel();
    assert.strictEqual(h.lastBuildSignal?.isCancellationRequested, true);

    // Let the gated stream finish; cancellation is cooperative, so the fake
    // still yields once — the ask then ends with a dry-stream failure. The
    // notification flow itself is asserted in the dedicated event tests.
    ungate();
    await pending;
  });
});

// ---------------------------------------------------------------------------
// Model resolution
// ---------------------------------------------------------------------------

describe('aiService.ask — model resolution', () => {
  const completionScript = [
    { event: { type: 'done', charsOut: 1, elapsedMs: 1, modelUsed: MODEL.id } } as ScriptedEvent,
  ];

  it('uses the configured model ONLY when discovery confirms it (one discovery per ask)', async () => {
    const provider = makeProvider({
      script: completionScript,
      models: [
        MODEL,
        { id: 'other', label: 'Other', provider: 'ollama', processing: 'local' },
      ],
    });
    const h = createHarness({ provider });
    await h.service.ask('q');

    assert.strictEqual(provider.listModelCalls, 1);
    const done = payloadOf(h.emitted, 'aiDone').payload as { model: string };
    assert.strictEqual(done.model, MODEL.id);
  });

  it('a configured model discovery cannot find fails with noModel BEFORE anything is sent', async () => {
    const provider = makeProvider({
      script: completionScript,
      models: [{ id: 'other', label: 'Other', provider: 'ollama', processing: 'local' }],
    });
    const h = createHarness({ provider, settings: makeSettings('missing-model') });
    await h.service.ask('q');

    assert.deepStrictEqual(types(h.emitted), ['aiError']);
    const error = payloadOf(h.emitted, 'aiError').payload as { code: AIErrorCode; message: string };
    assert.strictEqual(error.code, 'noModel');
    assert.match(error.message, /missing-model/);
    assert.strictEqual(provider.streamCalls.length, 0); // nothing was sent
    assert.strictEqual(provider.listModelCalls, 1); // discovery DID run
  });

  it('no configured model → honest provider-default labels; the request still gets id ""', async () => {
    const provider = makeProvider({ script: completionScript });
    const h = createHarness({ provider, settings: makeSettings('') });
    await h.service.ask('q');

    const started = payloadOf(h.emitted, 'aiStarted').payload as {
      modelId: string;
      modelLabel: string;
    };
    assert.strictEqual(started.modelId, '');
    assert.strictEqual(started.modelLabel, 'provider default');
    assert.strictEqual(at(provider.streamCalls, 0).model, '');
  });
});

// ---------------------------------------------------------------------------
// Provider availability — NO silent fallback
// ---------------------------------------------------------------------------

describe('aiService.ask — provider availability', () => {
  it('a registry missing the configured kind fails honestly and never uses a DIFFERENT provider', async () => {
    const vslm = makeProvider({ kind: 'vscode-lm' });
    const h = createHarness({
      providers: { 'vscode-lm': vslm }, // configured kind is 'ollama'
    });
    await h.service.ask('q');

    assert.deepStrictEqual(types(h.emitted), ['aiError']);
    const error = payloadOf(h.emitted, 'aiError').payload as { code: AIErrorCode; message: string };
    assert.strictEqual(error.code, 'unknown');
    assert.match(error.message, /ollama/);
    assert.strictEqual(vslm.streamCalls.length, 0); // the wrong provider was never used
  });

  it('an unconfigured provider surfaces its statusNote — no stream, no fallback', async () => {
    const provider = makeProvider({
      configured: false,
      note: 'Ollama server unreachable at http://127.0.0.1:11434 — is it running?',
    });
    const h = createHarness({ provider });
    await h.service.ask('q');

    assert.deepStrictEqual(types(h.emitted), ['aiError']);
    const error = payloadOf(h.emitted, 'aiError').payload as { code: AIErrorCode; message: string };
    assert.strictEqual(error.code, 'unknown');
    assert.match(error.message, /unreachable/);
    assert.strictEqual(provider.streamCalls.length, 0);
    assert.strictEqual(provider.listModelCalls, 0);
  });

  it('a provider with a DECLARED consent posture reports consentDenied — no more generic "unknown" (regression: assistant showed "Something went wrong")', async () => {
    // The real default scenario: vscode-lm selected with aiAllowRemote off.
    // The privacy posture is honest; the CODE must say exactly that so the
    // webview can map it, never buried under the unknown bucket again.
    const provider = makeProvider({
      configured: false,
      unavailabilityCode: 'consentDenied',
      note: 'Remote AI processing is disabled — enable vivaMate.aiAllowRemote to use VS Code language models.',
    });
    const h = createHarness({ provider });
    await h.service.ask('q');

    assert.deepStrictEqual(types(h.emitted), ['aiError']);
    const error = payloadOf(h.emitted, 'aiError').payload as { code: AIErrorCode; message: string };
    assert.strictEqual(error.code, 'consentDenied');
    assert.match(error.message, /Remote AI processing is disabled/);
    assert.strictEqual(provider.streamCalls.length, 0);
    assert.strictEqual(provider.listModelCalls, 0);
  });

  it('collect() inherits the same honest consent classification through the shared pipeline', async () => {
    const provider = makeProvider({
      configured: false,
      unavailabilityCode: 'consentDenied',
      note: 'Remote AI processing is disabled — enable vivaMate.aiAllowRemote to use VS Code language models.',
    });
    const h = createHarness({ provider });
    const outcome = await h.service.collect('q');

    assert.deepStrictEqual(types(h.emitted), []); // collect stays silent regardless
    assert.deepStrictEqual(outcome, {
      status: 'failed',
      code: 'consentDenied',
      message:
        'Remote AI processing is disabled — enable vivaMate.aiAllowRemote to use VS Code language models.',
    });
  });
});

// ---------------------------------------------------------------------------
// Cancellation & single-flight
// ---------------------------------------------------------------------------

describe('aiService — cancellation & single-flight', () => {
  it('buildContext reporting cancelled → aiError cancelled without any streaming', async () => {
    const provider = makeProvider({ script: [
      { event: { type: 'done', charsOut: 1, elapsedMs: 1, modelUsed: MODEL.id } },
    ] });
    const h = createHarness({ provider, context: makeContext('q', { cancelled: true }) });
    await h.service.ask('q');

    assert.deepStrictEqual(types(h.emitted), ['aiError']);
    const error = payloadOf(h.emitted, 'aiError').payload as { code: AIErrorCode };
    assert.strictEqual(error.code, 'cancelled');
    assert.strictEqual(provider.streamCalls.length, 0);
  });

  it('supersede BEFORE streaming: the abandoned ask emits NOTHING, only the new session does', async () => {
    // ask1 halts inside buildContext? no — it halts at the first await, so the
    // back-to-back second ask supersedes it before it can emit anything.
    const provider = makeProvider({
      script: [{ event: { type: 'done', charsOut: 9, elapsedMs: 2, modelUsed: MODEL.id } }],
    });
    const h = createHarness({ provider });

    const ask1 = h.service.ask('first question');
    const ask2 = h.service.ask('second question'); // back-to-back: supersedes ask1
    await Promise.all([ask1, ask2]);

    assert.ok(!h.emitted.some((m) => sessionOf(m) === 's1'), 'the superseded ask must never emit');
    const started = payloadOf(h.emitted, 'aiStarted').payload as { session: string };
    assert.strictEqual(started.session, 's2');
    assert.deepStrictEqual(types(h.emitted), ['aiStarted', 'aiDone']);
  });

  it('supersede MID-STREAM: late events of the old session are suppressed after the new ask', async () => {
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });

    // ONE provider instance (same settings for both asks); the script
    // branches on the question text.
    const provider: FakeProvider = {
      kind: 'ollama',
      isConfigured: () => true,
      statusNote: () => undefined,
      listModels: () => Promise.resolve([MODEL]),
      stream(req: AIRequest) {
        const question = req.turns[req.turns.length - 1]?.text ?? '';
        if (question === 'old question') {
          async function* oldStream(): AsyncGenerator<AIStreamEvent> {
            await oldGate; // blocked until AFTER the new ask superseded it
            yield { type: 'text', text: 'late stale chunk' };
            yield { type: 'done', charsOut: 9, elapsedMs: 1, modelUsed: MODEL.id };
          }
          return oldStream();
        }
        async function* newStream(): AsyncGenerator<AIStreamEvent> {
          yield { type: 'text', text: 'fresh answer' };
          yield { type: 'done', charsOut: 12, elapsedMs: 2, modelUsed: MODEL.id };
        }
        return newStream();
      },
      streamCalls: [],
      get listModelCalls() {
        return 0;
      },
    };

    const h = createHarness({ provider, providers: { ollama: provider } });
    const ask1 = h.service.ask('old question');
    await settle(); // let ask1 reach its stream and block inside oldGate
    assert.strictEqual(h.lastBuildSignal?.isCancellationRequested, false);

    const ask2 = h.service.ask('new question');
    await settle(); // let ask2 finish its whole exchange
    releaseOld(); // unblock ask1 — its late events must be suppressed
    await Promise.all([ask1, ask2]);

    // ask1 emitted BEFORE supersession (aiStarted only — it was blocked in the
    // stream before its first chunk). Everything AFTER the supersede belongs
    // to ask2, and ask1's late 'stale chunk' never appears.
    assert.ok(
      !h.emitted.some((m) => m.type === 'aiChunk' && sessionOf(m) === 's1'),
      'a superseded session must not emit chunks after the supersede'
    );
    const dones = h.emitted.filter((m) => m.type === 'aiDone');
    assert.strictEqual(dones.length, 1);
    assert.strictEqual(sessionOf(at(dones, 0)), 's2');
    assert.ok(h.emitted.some((m) => m.type === 'aiChunk' && sessionOf(m) === 's2'));
  });
});

// ---------------------------------------------------------------------------
// describeProviders
// ---------------------------------------------------------------------------

describe('aiService.describeProviders', () => {
  it('discovers ONLY for configured providers; unconfigured ones just carry their note', async () => {
    const ollama = makeProvider({
      kind: 'ollama',
      configured: true,
      models: [
        MODEL,
        {
          id: 'llama3:70b',
          label: 'Llama 3 (70B)',
          provider: 'ollama',
          processing: 'local',
          isDefault: true,
          maxInputTokens: 8192,
        },
      ],
    });
    const vslm = makeProvider({
      kind: 'vscode-lm',
      configured: false,
      note: 'Sign in to GitHub Copilot to enable language models.',
    });
    const settings = makeSettings(MODEL.id);
    const service = new AiService({
      resolveRuntime: () => ({ settings, providers: { ollama, 'vscode-lm': vslm } }),
      buildContext: () => makeContext('q'),
      emit: () => undefined,
      nextSessionId: () => 's',
    });

    const out = await service.describeProviders();

    assert.deepStrictEqual(
      out.providers.map((p) => p.kind),
      ['vscode-lm', 'ollama', 'gemini'] // IMPLEMENTED_PROVIDERS order preserved
    );
    const vslmRow = out.providers.find((p) => p.kind === 'vscode-lm');
    assert.strictEqual(vslmRow?.configured, false);
    assert.match(vslmRow?.note ?? '', /Sign in/);
    assert.deepStrictEqual(vslmRow?.models, []);

    const ollamaRow = out.providers.find((p) => p.kind === 'ollama');
    assert.strictEqual(ollamaRow?.configured, true);
    assert.deepStrictEqual(ollamaRow?.models[1], {
      id: 'llama3:70b',
      label: 'Llama 3 (70B)',
      provider: 'ollama',
      processing: 'local',
      maxInputTokens: 8192,
      isDefault: true,
    });
    assert.strictEqual(ollama.listModelCalls, 1);
    assert.strictEqual(vslm.listModelCalls, 0); // discovery skipped for unconfigured

    assert.strictEqual(out.sharing, 'relevant-files');
    assert.strictEqual(out.aiAllowRemote, false);
    // The host echoes the provider/model the NEXT ask will use, so the UI can
    // render the truth instead of guessing "first configured provider".
    assert.strictEqual(out.selectedProvider, 'ollama');
    assert.strictEqual(out.selectedModel, MODEL.id);
  });

  it('reads statusNote AFTER discovery so a failed probe is reported honestly', async () => {
    // Regression: reading the note before listModels() meant a provider that
    // only records its failure during discovery looked "available" with zero
    // models — hiding why the Assistant could not ask.
    const ollama = makeProvider({
      kind: 'ollama',
      configured: true,
      models: [],
      noteAfterDiscovery: 'Ollama is not reachable at http://127.0.0.1:11434.',
    });
    const settings = makeSettings('', { provider: 'ollama' });
    const service = new AiService({
      resolveRuntime: () => ({ settings, providers: { ollama } }),
      buildContext: () => makeContext('q'),
      emit: () => undefined,
      nextSessionId: () => 's',
    });

    const out = await service.describeProviders();

    const row = out.providers.find((p) => p.kind === 'ollama');
    assert.strictEqual(row?.configured, true);
    assert.deepStrictEqual(row?.models, []);
    assert.match(row?.note ?? '', /not reachable/);
    assert.strictEqual(ollama.listModelCalls, 1);
  });

  it('echoes the selected provider and model independently of discovery', async () => {
    // The default configuration: vscode-lm selected + remote off, while Ollama
    // is merely "configured" (valid URL) and would win a "first configured"
    // guess — the exact UI/back-end mismatch this fixes.
    const ollama = makeProvider({ kind: 'ollama', configured: true });
    const vslm = makeProvider({ kind: 'vscode-lm', configured: false, note: 'Consent required.' });
    const settings = makeSettings('', { provider: 'vscode-lm', aiAllowRemote: false });
    const service = new AiService({
      resolveRuntime: () => ({ settings, providers: { ollama, 'vscode-lm': vslm } }),
      buildContext: () => makeContext('q'),
      emit: () => undefined,
      nextSessionId: () => 's',
    });

    const out = await service.describeProviders();

    assert.strictEqual(out.selectedProvider, 'vscode-lm');
    assert.strictEqual(out.selectedModel, '');
    assert.strictEqual(out.providers.find((p) => p.kind === 'ollama')?.configured, true);
    assert.strictEqual(out.providers.find((p) => p.kind === 'vscode-lm')?.configured, false);
  });

  it('surfaces the deferred provider, the sharing mode and the remote posture', async () => {
    const provider = makeProvider();
    const settings = makeSettings(MODEL.id, {
      provider: 'openai-compatible',
      aiSharing: 'none',
      aiAllowRemote: true,
    });
    const service = new AiService({
      resolveRuntime: () => ({ settings, providers: { ollama: provider } }),
      buildContext: () => makeContext('q'),
      emit: () => undefined,
      nextSessionId: () => 's',
    });

    const out = await service.describeProviders();
    assert.strictEqual(out.deferredProvider, 'openai-compatible');
    assert.strictEqual(out.sharing, 'none');
    assert.strictEqual(out.aiAllowRemote, true);
  });

  it('awaits an ASYNC runtime resolver (Gemini key read from SecretStorage)', async () => {
    // PanelHost resolves the key via `await context.secrets.get(...)`, so the
    // runtime arrives as a Promise. Every call site must await it once.
    const provider = makeProvider({ kind: 'ollama', configured: true });
    const settings = makeSettings(MODEL.id, { provider: 'ollama' });
    const service = new AiService({
      resolveRuntime: async () => {
        await settle();
        return { settings, providers: { ollama: provider } };
      },
      buildContext: () => makeContext('q'),
      emit: () => undefined,
      nextSessionId: () => 's',
    });

    const out = await service.describeProviders();

    assert.strictEqual(out.selectedProvider, 'ollama');
    assert.strictEqual(out.providers.find((p) => p.kind === 'ollama')?.configured, true);
    assert.strictEqual(provider.listModelCalls, 1);
  });
});

// ---------------------------------------------------------------------------
// collect() — structured (non-chat) completion, added in P4.3
// ---------------------------------------------------------------------------

describe('aiService.collect — collected structured flow', () => {
  it('collects text across chunks, emits NOTHING to the UI, reports the runtime info', async () => {
    const provider = makeProvider({
      script: [
        { event: { type: 'text', text: '{"cat' } },
        { event: { type: 'text', text: 'egories": []}' } },
        { event: { type: 'done', charsOut: 22, elapsedMs: 50, modelUsed: MODEL.id } },
      ],
    });
    const h = createHarness({ provider });
    const outcome = await h.service.collect('q');

    assert.deepStrictEqual(types(h.emitted), []); // silent — host validates first
    assert.strictEqual(outcome.status, 'collected');
    if (outcome.status !== 'collected') return;
    assert.strictEqual(outcome.text, '{"categories": []}');
    assert.deepStrictEqual(outcome.info, {
      session: 's1',
      provider: 'ollama',
      modelLabel: MODEL.label,
      modelId: MODEL.id,
      processing: 'local',
      sharing: 'relevant-files',
      aiAllowRemote: false,
      contextShared: { mode: 'relevant-files', filesIncluded: 1, charsIncluded: 40 },
    });
    assert.strictEqual(h.service.isBusy, false); // session released after the run
  });

  it('appends the task suffix to the context prompt and uses the user turn', async () => {
    const provider = makeProvider({
      script: [{ event: { type: 'done', charsOut: 1, elapsedMs: 1, modelUsed: MODEL.id } }],
    });
    const h = createHarness({ provider });
    await h.service.collect('seed question', {
      systemSuffix: 'TASK: produce JSON only.',
      userTurn: 'Generate now.',
    });

    const req = provider.streamCalls[0] as AIRequest; // single streaming call
    assert.ok(req);
    assert.match(req.systemPrompt, /TASK: produce JSON only\./);
    assert.match(req.systemPrompt, /SHARED PROJECT CONTEXT/); // the approved context stays
    assert.deepStrictEqual(req.turns, [{ role: 'user', text: 'Generate now.' }]);
  });

  it('with no userTurn given, the question itself is the final user turn', async () => {
    const provider = makeProvider({
      script: [{ event: { type: 'done', charsOut: 1, elapsedMs: 1, modelUsed: MODEL.id } }],
    });
    const h = createHarness({ provider });
    await h.service.collect('seed question', { systemSuffix: 'TASK: x' });

    const req = provider.streamCalls[0] as AIRequest;
    assert.deepStrictEqual(req.turns, [{ role: 'user', text: 'seed question' }]);
  });

  it('a provider error event becomes a failed outcome (code preserved)', async () => {
    const provider = makeProvider({
      script: [
        { event: { type: 'text', text: 'part…' } },
        { event: { type: 'error', code: 'timeout', message: 'too slow' } },
      ],
    });
    const h = createHarness({ provider });
    const outcome = await h.service.collect('q');
    assert.deepStrictEqual(outcome, { status: 'failed', code: 'timeout', message: 'too slow' });
  });

  it('a dry stream fails honestly with badResponse', async () => {
    const provider = makeProvider({
      script: [{ event: { type: 'text', text: 'trailing…' } }],
    });
    const h = createHarness({ provider });
    const outcome = await h.service.collect('q');
    assert.strictEqual(outcome.status, 'failed');
    if (outcome.status !== 'failed') return;
    assert.strictEqual(outcome.code, 'badResponse');
  });

  it('buildContext reporting cancelled → failed cancelled, no streaming', async () => {
    const provider = makeProvider({
      script: [{ event: { type: 'done', charsOut: 1, elapsedMs: 1, modelUsed: MODEL.id } }],
    });
    const h = createHarness({ provider, context: makeContext('q', { cancelled: true }) });
    const outcome = await h.service.collect('q');
    assert.strictEqual(outcome.status, 'failed');
    if (outcome.status !== 'failed') return;
    assert.strictEqual(outcome.code, 'cancelled');
    assert.strictEqual(provider.streamCalls.length, 0);
  });

  it('cancel() flips the shared signal while the collection is in flight', async () => {
    let ungate!: () => void;
    const gate = new Promise<void>((resolve) => {
      ungate = resolve;
    });
    const provider = makeProvider({
      script: [{ event: { type: 'text', text: 'stalled' }, awaitFirst: gate }],
    });
    const h = createHarness({ provider });
    const pending = h.service.collect('Explain the project.');
    await settle();

    assert.strictEqual(h.lastBuildSignal?.isCancellationRequested, false);
    h.service.cancel();
    assert.strictEqual(h.lastBuildSignal?.isCancellationRequested, true);
    ungate(); // cooperative provider finishes → dry stream failure
    await pending;
  });

  it('a concurrent chat ask supersedes a running collection: abandoned + silent', async () => {
    let releaseCollect!: () => void;
    const collectGate = new Promise<void>((resolve) => {
      releaseCollect = resolve;
    });
    const provider: FakeProvider = {
      kind: 'ollama',
      isConfigured: () => true,
      statusNote: () => undefined,
      listModels: () => Promise.resolve([MODEL]),
      stream(req: AIRequest) {
        if (req.turns[req.turns.length - 1]?.text === 'seed question') {
          async function* gated(): AsyncGenerator<AIStreamEvent> {
            await collectGate; // blocked until AFTER the chat ask superseded it
            yield { type: 'text', text: 'late stale JSON' };
            yield { type: 'done', charsOut: 9, elapsedMs: 1, modelUsed: MODEL.id };
          }
          return gated();
        }
        async function* chat(): AsyncGenerator<AIStreamEvent> {
          yield { type: 'text', text: 'chat answer' };
          yield { type: 'done', charsOut: 11, elapsedMs: 2, modelUsed: MODEL.id };
        }
        return chat();
      },
      streamCalls: [],
      get listModelCalls() {
        return 0;
      },
    };
    const h = createHarness({ provider, providers: { ollama: provider } });

    const collectPromise = h.service.collect('seed question');
    await settle(); // collection reaches its stream and blocks
    const askPromise = h.service.ask('chat answer?!'); // supersedes the collection
    await settle();
    releaseCollect(); // unblock the stale collection
    const [collectOutcome, askOutcome] = await Promise.all([collectPromise, askPromise]);

    assert.deepStrictEqual(collectOutcome, { status: 'abandoned' });
    assert.deepStrictEqual(types(h.emitted), ['aiStarted', 'aiChunk', 'aiDone']); // only the chat ask
    const started = at(h.emitted, 0).payload as { session: string };
    assert.strictEqual(started.session, 's2');
  });
});
