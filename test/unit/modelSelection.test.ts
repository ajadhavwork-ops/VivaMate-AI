/**
 * Model-selection invariant tests — the host half of the P4.2 fix.
 *
 * The bug: `selectAiModel(provider, modelId)` ignored `provider` and wrote
 * ONLY `vivaMate.model`. Picking an Ollama model therefore left
 * `vivaMate.provider = 'vscode-lm'`, so every ask ran against the VS Code
 * Language Model provider (failing its consent/no-model gate) while the UI
 * displayed Ollama. `modelSelectionPatch` is the pure fix: provider and model
 * are written together, and deferred/unknown providers are never written.
 */
import * as assert from 'assert';
import { modelSelectionPatch } from '../../src/ui/modelSelection';

describe('modelSelectionPatch — provider travels WITH the model', () => {
  it('writes BOTH provider and model for a real pick', () => {
    assert.deepStrictEqual(modelSelectionPatch('ollama', 'llama3:8b'), {
      provider: 'ollama',
      model: 'llama3:8b',
    });
    assert.deepStrictEqual(modelSelectionPatch('vscode-lm', 'gpt-4o'), {
      provider: 'vscode-lm',
      model: 'gpt-4o',
    });
    assert.deepStrictEqual(modelSelectionPatch('gemini', 'gemini-2.0-flash'), {
      provider: 'gemini',
      model: 'gemini-2.0-flash',
    });
  });

  it('switching provider+model is one patch (no provider drift)', () => {
    // The regression: previously the provider argument was dropped entirely.
    const patch = modelSelectionPatch('ollama', 'qwen2.5:7b');
    assert.ok(patch);
    assert.strictEqual(patch.provider, 'ollama');
    assert.strictEqual(patch.model, 'qwen2.5:7b');
  });

  it('an empty/whitespace model means "provider default" (undefined clears it)', () => {
    assert.deepStrictEqual(modelSelectionPatch('ollama', ''), {
      provider: 'ollama',
      model: undefined,
    });
    assert.deepStrictEqual(modelSelectionPatch('ollama', '   '), {
      provider: 'ollama',
      model: undefined,
    });
  });

  it('trims surrounding whitespace from a picked id', () => {
    assert.deepStrictEqual(modelSelectionPatch('ollama', '  llama3:8b  '), {
      provider: 'ollama',
      model: 'llama3:8b',
    });
  });

  it('rejects deferred/unknown providers instead of writing them', () => {
    // `openai-compatible` is declared in package.json but not implemented;
    // writing it would put settings into the deferred-fallback state.
    assert.strictEqual(
      modelSelectionPatch('openai-compatible' as never, 'some-model'),
      undefined
    );
    assert.strictEqual(modelSelectionPatch('bogus' as never, 'x'), undefined);
  });
});
