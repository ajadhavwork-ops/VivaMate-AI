/**
 * Provider-view honesty tests — the webview half of the P4.2 fix.
 *
 * The bug: the Assistant and Prep views rendered
 * `providers.find(p => p.configured) ?? providers[0]`. With the defaults
 * (`vivaMate.provider = 'vscode-lm'`, `aiAllowRemote: false`), Ollama is
 * "configured" (its URL is merely valid) and was shown as the active
 * provider — while every ask ran against the VS Code Language Model provider
 * and failed. These helpers make the UI render the host-echoed SELECTED
 * provider and report availability honestly.
 */
import * as assert from 'assert';
import {
  isSelectedModel,
  providerAvailabilityText,
  providerKindLabel,
  providersWithModels,
  selectedProviderStatus,
} from '../../webview-ui/utils/aiProvidersView';
import type {
  AiModelSummary,
  AiProvidersPayload,
  AiProviderStatus,
} from '../../src/ui/messages';

function model(id: string, provider: 'vscode-lm' | 'ollama' | 'gemini'): AiModelSummary {
  return { id, label: id, provider, processing: 'local' };
}

function row(
  kind: 'vscode-lm' | 'ollama' | 'gemini',
  overrides: Partial<AiProviderStatus> = {}
): AiProviderStatus {
  return { kind, configured: false, models: [], ...overrides };
}

function payload(overrides: Partial<AiProvidersPayload> = {}): AiProvidersPayload {
  return {
    providers: [],
    selectedProvider: 'vscode-lm',
    selectedModel: '',
    sharing: 'relevant-files',
    aiAllowRemote: false,
    ...overrides,
  };
}

describe('providerKindLabel', () => {
  it('uses the human provider names', () => {
    assert.strictEqual(providerKindLabel('vscode-lm'), 'VS Code Language Model');
    assert.strictEqual(providerKindLabel('ollama'), 'Ollama');
    assert.strictEqual(providerKindLabel('gemini'), 'Gemini');
  });
});

describe('selectedProviderStatus — render the SELECTED provider, never a guess', () => {
  it('returns the selected provider even when another is configured', () => {
    // The exact bug scenario: Ollama configured, VS Code LM selected.
    const p = payload({
      selectedProvider: 'vscode-lm',
      providers: [
        row('vscode-lm', { configured: false, note: 'Consent required.' }),
        row('ollama', { configured: true, models: [model('llama3', 'ollama')] }),
      ],
    });

    const active = selectedProviderStatus(p);
    assert.strictEqual(active?.kind, 'vscode-lm');
    assert.strictEqual(active?.configured, false);
    assert.strictEqual(active?.note, 'Consent required.');
  });

  it('returns undefined when the selected provider has no row', () => {
    assert.strictEqual(selectedProviderStatus(payload()), undefined);
  });
});

describe('providersWithModels — selected provider first, others still switchable', () => {
  it('puts the selected provider first and keeps other model groups', () => {
    const p = payload({
      selectedProvider: 'ollama',
      providers: [
        row('vscode-lm', { configured: true, models: [model('gpt-4o', 'vscode-lm')] }),
        row('ollama', { configured: true, models: [model('llama3', 'ollama')] }),
      ],
    });

    assert.deepStrictEqual(
      providersWithModels(p).map((r) => r.kind),
      ['ollama', 'vscode-lm']
    );
  });

  it('drops providers that discovered no models', () => {
    const p = payload({
      providers: [
        row('vscode-lm', { configured: true, models: [] }),
        row('ollama', { configured: true, models: [model('llama3', 'ollama')] }),
      ],
    });

    assert.deepStrictEqual(
      providersWithModels(p).map((r) => r.kind),
      ['ollama']
    );
  });

  it('preserves order when the selected provider has no models', () => {
    const p = payload({
      selectedProvider: 'vscode-lm',
      providers: [
        row('vscode-lm', { configured: true, models: [] }),
        row('ollama', { configured: true, models: [model('llama3', 'ollama')] }),
      ],
    });

    assert.deepStrictEqual(
      providersWithModels(p).map((r) => r.kind),
      ['ollama']
    );
  });
});

describe('isSelectedModel — exact provider+model pair only', () => {
  it('matches only the same provider and model', () => {
    const p = payload({ selectedProvider: 'ollama', selectedModel: 'llama3' });

    assert.strictEqual(isSelectedModel(p, 'ollama', 'llama3'), true);
    assert.strictEqual(isSelectedModel(p, 'vscode-lm', 'llama3'), false);
    assert.strictEqual(isSelectedModel(p, 'ollama', 'qwen'), false);
  });

  it('never marks a chip selected when the model is the provider default', () => {
    const p = payload({ selectedProvider: 'ollama', selectedModel: '' });
    assert.strictEqual(isSelectedModel(p, 'ollama', 'llama3'), false);
  });
});

describe('providerAvailabilityText — honest availability', () => {
  it('unconfigured providers show their own note', () => {
    assert.strictEqual(
      providerAvailabilityText(row('vscode-lm', { note: 'Sign in to Copilot.' })),
      'Sign in to Copilot.'
    );
    assert.strictEqual(providerAvailabilityText(row('vscode-lm')), 'unavailable');
  });

  it('configured WITH models is available', () => {
    assert.strictEqual(
      providerAvailabilityText(row('ollama', { configured: true, models: [model('m', 'ollama')] })),
      'available'
    );
  });

  it('configured with ZERO models is NOT simply "available" (regression)', () => {
    // Previously this rendered "available" with no models, hiding the probe
    // failure that explained why asks could not run.
    assert.strictEqual(
      providerAvailabilityText(
        row('ollama', { configured: true, models: [], note: 'Ollama is not reachable.' })
      ),
      'Ollama is not reachable.'
    );
    assert.strictEqual(
      providerAvailabilityText(row('ollama', { configured: true, models: [] })),
      'available — no models discovered'
    );
  });
});
