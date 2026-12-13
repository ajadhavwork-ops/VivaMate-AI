import * as assert from 'assert';
import {
  AI_SHARING_MODES,
  AI_TIMEOUT_BOUNDS,
  clampTimeoutSeconds,
  DEFAULT_AI_SHARING,
  DEFAULT_OLLAMA_URL,
  isAiSharingKind,
  isProviderKind,
  resolveAiSettings,
  validateOllamaUrl,
} from '../../src/ai/settings';
import { IMPLEMENTED_PROVIDERS } from '../../src/ai/types';

describe('aiSettings — provider guards', () => {
  it('recognizes only implemented providers', () => {
    assert.deepStrictEqual([...IMPLEMENTED_PROVIDERS], ['vscode-lm', 'ollama', 'gemini']);
    assert.strictEqual(isProviderKind('vscode-lm'), true);
    assert.strictEqual(isProviderKind('ollama'), true);
    assert.strictEqual(isProviderKind('gemini'), true);
    assert.strictEqual(isProviderKind('openai-compatible'), false); // deferred
    assert.strictEqual(isProviderKind('claude'), false);
    assert.strictEqual(isProviderKind(''), false);
    assert.strictEqual(isProviderKind(undefined), false);
    assert.strictEqual(isProviderKind(42), false);
  });
});

describe('aiSettings — sharing modes', () => {
  it('declares exactly the three documented modes', () => {
    assert.deepStrictEqual([...AI_SHARING_MODES], [
      'none',
      'structure-only',
      'relevant-files',
    ]);
    assert.strictEqual(DEFAULT_AI_SHARING, 'structure-only');
  });

  it('accepts valid sharing values and rejects everything else', () => {
    for (const value of AI_SHARING_MODES) {
      assert.strictEqual(isAiSharingKind(value), true);
    }
    assert.strictEqual(isAiSharingKind('everything'), false);
    assert.strictEqual(isAiSharingKind('STRUCTURE-ONLY'), false); // case-sensitive
    assert.strictEqual(isAiSharingKind(''), false);
    assert.strictEqual(isAiSharingKind(null), false);
  });
});

describe('aiSettings — clampTimeoutSeconds', () => {
  it('keeps in-range values unchanged (rounded)', () => {
    assert.strictEqual(clampTimeoutSeconds(60), 60);
    assert.strictEqual(clampTimeoutSeconds(30.4), 30);
  });

  it('clamps values outside the documented bounds', () => {
    assert.strictEqual(clampTimeoutSeconds(0), AI_TIMEOUT_BOUNDS.min);
    assert.strictEqual(clampTimeoutSeconds(1), AI_TIMEOUT_BOUNDS.min);
    assert.strictEqual(clampTimeoutSeconds(99999), AI_TIMEOUT_BOUNDS.max);
  });

  it('falls back to the default for invalid values', () => {
    assert.strictEqual(clampTimeoutSeconds(Number.NaN), AI_TIMEOUT_BOUNDS.default);
    assert.strictEqual(clampTimeoutSeconds(Number.POSITIVE_INFINITY), AI_TIMEOUT_BOUNDS.default);
    assert.strictEqual(clampTimeoutSeconds('60'), AI_TIMEOUT_BOUNDS.default);
    assert.strictEqual(clampTimeoutSeconds(undefined), AI_TIMEOUT_BOUNDS.default);
    assert.strictEqual(clampTimeoutSeconds(null), AI_TIMEOUT_BOUNDS.default);
  });

  it('exposes the documented bounds {5, 600, default 60}', () => {
    assert.deepStrictEqual({ ...AI_TIMEOUT_BOUNDS }, { min: 5, max: 600, default: 60 });
  });
});

describe('aiSettings — validateOllamaUrl: accepted loopback forms', () => {
  const accept = (raw: string, expected?: string) => {
    const check = validateOllamaUrl(raw);
    if (!check.ok) throw new Error(`${raw} should have been accepted: ${check.reason}`);
    if (expected) assert.strictEqual(check.url, expected);
  };

  it('accepts plain loopback IPv4', () => {
    accept('http://127.0.0.1:11434', 'http://127.0.0.1:11434');
  });

  it('accepts localhost (case-insensitive, with port)', () => {
    accept('http://localhost:11434', 'http://localhost:11434');
    accept('http://LOCALHOST', 'http://localhost');
  });

  it('accepts the whole 127.0.0.0/8 range', () => {
    accept('http://127.5.4.3:11434', 'http://127.5.4.3:11434');
    accept('http://127.0.0.2/');
  });

  it('accepts IPv6 loopback with brackets', () => {
    accept('http://[::1]:11434', 'http://[::1]:11434');
  });

  it('accepts IPv4-mapped loopback for any 127.x tail octets', () => {
    // Node canonicalizes the hostname to its hex-compressed form.
    accept('http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]');
    // An explicit default :80 is normalized away in the origin.
    accept('http://[::ffff:127.0.0.1]:80/', 'http://[::ffff:7f00:1]');
    // The whole 127.0.0.0/8 range is loopback — not just 127.0.0.1.
    accept('http://[::ffff:127.0.0.255]/', 'http://[::ffff:7f00:ff]');
  });

  it('accepts percent-encoded and two-part loopback shorthand', () => {
    // The URL parser decodes percent-encoding and canonicalizes the host
    // BEFORE validation — here the decoded host really is localhost.
    accept('http://loc%61lhost:11434/', 'http://localhost:11434');
    // Two-part IPv4 shorthand canonicalizes to the full dotted quad.
    accept('http://127.1/', 'http://127.0.0.1');
  });

  it('accepts tab-normalized hosts that resolve to plain loopback', () => {
    // Control characters (tab/newline) are stripped by the URL parser
    // before host parsing; the resulting host is genuine 127.0.0.1.
    accept('http://\t127.0.0.1/', 'http://127.0.0.1');
  });

  it('accepts https on loopback', () => {
    accept('https://127.0.0.1:8443', 'https://127.0.0.1:8443');
    accept('https://localhost', 'https://localhost');
  });

  it('accepts URL shortcuts that canonicalize to a loopback', () => {
    // whatwg canonicalization turns decimal IP literals into dotted quads.
    accept('http://2130706433', 'http://127.0.0.1');
    // leading-zero octal octets canonicalize to 127.0.0.1 as well.
    accept('http://0177.0.0.1', 'http://127.0.0.1');
  });

  it('accepts trailing slashes and empty paths', () => {
    accept('http://127.0.0.1:11434/', 'http://127.0.0.1:11434');
  });
});

describe('aiSettings — validateOllamaUrl: rejected non-loopback forms', () => {
  const reject = (raw: unknown) => {
    const check = validateOllamaUrl(raw);
    assert.strictEqual(check.ok, false, `${String(raw)} should have been rejected`);
    assert.strictEqual(typeof (check as { reason: string }).reason, 'string');
    return check as { ok: false; reason: string };
  };

  it('rejects public hostnames', () => {
    reject('http://example.com/');
    reject('http://ollama.internal.corpn/');
  });

  it('rejects hostnames that merely contain loopback text', () => {
    // DNS names must not be trusted because of their spelling.
    reject('http://127.0.0.1.nip.io/');
    reject('http://localhost.evil.com/');
  });

  it('rejects public/pre-network IPv4 addresses', () => {
    reject('http://10.0.0.1:11434/');
    reject('http://192.168.0.5/');
    reject('http://8.8.8.8/');
    // 0.0.0.0 is NOT loopback (it is an unspecified address, not a peer).
    reject('http://0.0.0.0/');
  });

  it('rejects a decimal alias that canonicalizes to a PUBLIC ip', () => {
    // 1699772168 → 101.80.119.8 (public) — alias tricks must not pass.
    reject('http://1699772168/');
  });

  it('rejects non-loopback IPv6', () => {
    reject('http://[::2]:11434/');
    reject('http://[fe80::1]:11434/');
  });

  it('rejects percent-encoded separators that spell a public hostname', () => {
    // Canonicalization decodes %2E first, so the validator sees
    // 'localhost.evil.com' — never a raw, un-normalized spelling.
    reject('http://localhost%2Eevil.com/');
  });

  it('rejects credential/authority confusion in either direction', () => {
    // Encoded content in the USERNAME slot must not whitewash the host —
    // the credentials check fires before the (loopback) host check.
    reject('http://evil.com%2F@127.0.0.1/');
    // A loopback-looking username must not whitewash a public host.
    reject('http://127.0.0.1@evil.com/');
  });

  it('rejects IPv6 zone identifiers and IPv4-lookalike non-loopback hosts', () => {
    // Zone IDs (link-scope suffix `%lo`) make Node's parser throw.
    reject('http://[::1%25lo]:11434/');
    // ::c0a8:1 is ::192.168.0.1 WITHOUT the ::ffff: mapped prefix —
    // it must fail the mapped-loopback test (ff prefix required).
    reject('http://[::c0a8:1]/');
  });

  it('rejects newline-normalized hosts that end at a public name', () => {
    // Control characters are stripped pre-parse, so 'evil\n.com' collapses
    // to the public host 'evil.com' — still rejected regardless.
    reject('http://evil\n.com/');
  });

  it('rejects non-HTTP protocols (even to loopback)', () => {
    reject('ftp://127.0.0.1/');
    reject('ws://127.0.0.1:11434/');
    reject('file://127.0.0.1/');
  });

  it('rejects URLs with embedded credentials', () => {
    reject('http://user:pass@127.0.0.1:11434/');
    reject('http://u@localhost/');
  });

  it('rejects URLs with paths, queries or fragments', () => {
    reject('http://127.0.0.1:11434/api/tags');
    reject('http://localhost/?x=1');
    reject('http://localhost/#z');
  });
});

describe('aiSettings — validateOllamaUrl: invalid input', () => {
  it('rejects non-strings and empty strings', () => {
    assert.strictEqual(validateOllamaUrl(undefined).ok, false);
    assert.strictEqual(validateOllamaUrl(null).ok, false);
    assert.strictEqual(validateOllamaUrl(42).ok, false);
    assert.strictEqual(validateOllamaUrl('').ok, false);
    assert.strictEqual(validateOllamaUrl('   ').ok, false);
  });

  it('rejects unparseable URLs without throwing', () => {
    // Node's URL parser rejects octet overflow outright (ERR_INVALID_URL).
    assert.strictEqual(validateOllamaUrl('http://1270.0.0.1/').ok, false);
  });
});

describe('aiSettings — resolveAiSettings: defaults', () => {
  it('resolves all documented defaults for empty input', () => {
    const resolved = resolveAiSettings({});
    assert.strictEqual(resolved.provider, 'vscode-lm');
    assert.strictEqual(resolved.model, '');
    assert.strictEqual(resolved.aiSharing, 'structure-only');
    assert.strictEqual(resolved.aiAllowRemote, false);
    assert.strictEqual(resolved.ollamaUrl, DEFAULT_OLLAMA_URL);
    assert.strictEqual(resolved.firstTokenTimeoutMs, 60000);
    assert.strictEqual(resolved.ollamaUrlInvalid, undefined);
    assert.strictEqual(resolved.ollamaUrlRejectionReason, undefined);
    assert.strictEqual(resolved.deferredProvider, undefined);
  });

  it('treats missing raw values exactly like empty input', () => {
    assert.deepStrictEqual(resolveAiSettings(), resolveAiSettings({}));
  });
});

describe('aiSettings — resolveAiSettings: provider selection', () => {
  it('honors implemented providers', () => {
    assert.strictEqual(resolveAiSettings({ provider: 'ollama' }).provider, 'ollama');
    assert.strictEqual(resolveAiSettings({ provider: 'vscode-lm' }).provider, 'vscode-lm');
  });

  it('falls back safely when openai-compatible is configured (deferred)', () => {
    const resolved = resolveAiSettings({ provider: 'openai-compatible' });
    assert.strictEqual(resolved.provider, 'vscode-lm'); // default provider
    assert.strictEqual(resolved.deferredProvider, 'openai-compatible'); // honest marker
    assert.strictEqual(resolved.providerRaw, 'openai-compatible'); // diagnostics
  });

  it('falls back to the default for unknown providers (no marker)', () => {
    const resolved = resolveAiSettings({ provider: 'gpt-9' });
    assert.strictEqual(resolved.provider, 'vscode-lm');
    assert.strictEqual(resolved.deferredProvider, undefined);
    assert.strictEqual(resolved.providerRaw, 'gpt-9');
  });

  it('falls back for non-string provider values', () => {
    assert.strictEqual(resolveAiSettings({ provider: 7 }).provider, 'vscode-lm');
    assert.strictEqual(resolveAiSettings({ provider: {} }).providerRaw, '');
  });
});

describe('aiSettings — resolveAiSettings: model, sharing, boolean, timeout', () => {
  it('trims and keeps the model id, capping pathological length', () => {
    assert.strictEqual(resolveAiSettings({ model: '  llama3.1:8b  ' }).model, 'llama3.1:8b');
    const long = 'x'.repeat(300);
    assert.strictEqual(resolveAiSettings({ model: long }).model.length, 200);
    assert.strictEqual(resolveAiSettings({ model: 12 }).model, '');
  });

  it('falls back to the default sharing mode for unknown values', () => {
    assert.strictEqual(resolveAiSettings({ aiSharing: 'relevant-files' }).aiSharing, 'relevant-files');
    assert.strictEqual(resolveAiSettings({ aiSharing: 'none' }).aiSharing, 'none');
    assert.strictEqual(resolveAiSettings({ aiSharing: 'all-my-secrets' }).aiSharing, 'structure-only');
    assert.strictEqual(resolveAiSettings({ aiSharing: null }).aiSharing, 'structure-only');
  });

  it('accepts only real booleans for aiAllowRemote', () => {
    assert.strictEqual(resolveAiSettings({ aiAllowRemote: true }).aiAllowRemote, true);
    assert.strictEqual(resolveAiSettings({ aiAllowRemote: false }).aiAllowRemote, false);
    // "true", 1, undefined etc. must NOT enable remote processing.
    assert.strictEqual(resolveAiSettings({ aiAllowRemote: 'true' }).aiAllowRemote, false);
    assert.strictEqual(resolveAiSettings({ aiAllowRemote: 1 }).aiAllowRemote, false);
    assert.strictEqual(resolveAiSettings({ aiAllowRemote: undefined }).aiAllowRemote, false);
  });

  it('bounds and converts the first-token timeout to milliseconds', () => {
    assert.strictEqual(resolveAiSettings({}).firstTokenTimeoutMs, 60000);
    assert.strictEqual(resolveAiSettings({ aiFirstTokenTimeoutSeconds: 10 }).firstTokenTimeoutMs, 10000);
    assert.strictEqual(resolveAiSettings({ aiFirstTokenTimeoutSeconds: 1 }).firstTokenTimeoutMs, 5000);
    assert.strictEqual(resolveAiSettings({ aiFirstTokenTimeoutSeconds: 5000 }).firstTokenTimeoutMs, 600000);
    assert.strictEqual(resolveAiSettings({ aiFirstTokenTimeoutSeconds: 'fast' }).firstTokenTimeoutMs, 60000);
  });
});

describe('aiSettings — resolveAiSettings: ollama URL resolution', () => {
  it('normalizes valid URLs to origins', () => {
    assert.strictEqual(
      resolveAiSettings({ ollamaUrl: 'http://localhost:11434/' }).ollamaUrl,
      'http://localhost:11434'
    );
  });

  it('falls back to the default URL and marks the rejection', () => {
    const resolved = resolveAiSettings({ ollamaUrl: 'http://example.com:11434/' });
    assert.strictEqual(resolved.ollamaUrl, DEFAULT_OLLAMA_URL);
    assert.strictEqual(resolved.ollamaUrlInvalid, true);
    assert.strictEqual(typeof resolved.ollamaUrlRejectionReason, 'string');
    assert.strictEqual(resolved.ollamaUrlRejectionReason!.length > 0, true);
  });

  it('marks nothing when the URL is simply unset', () => {
    const resolved = resolveAiSettings({});
    assert.strictEqual(resolved.ollamaUrlInvalid, undefined);
  });

  it('keeps valid URLs over other invalid-setting fallbacks', () => {
    const resolved = resolveAiSettings({
      provider: 'ollama',
      ollamaUrl: 'http://[::1]:4000',
      aiSharing: 'bogus',
      aiFirstTokenTimeoutSeconds: 999,
    });
    assert.strictEqual(resolved.provider, 'ollama');
    assert.strictEqual(resolved.ollamaUrl, 'http://[::1]:4000');
    assert.strictEqual(resolved.aiSharing, 'structure-only');
    assert.strictEqual(resolved.firstTokenTimeoutMs, 600000);
  });
});
