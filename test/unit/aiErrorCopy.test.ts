/**
 * Honest AI error-copy mapping tests — the webview-rendering half of the
 * P4.2 "Something went wrong" bugfix (`webview-ui/utils/aiErrors.ts`).
 *
 * The bug: an 'unknown' AI error was ALWAYS rendered as the generic
 * "Something went wrong — try again." line while the host's honest
 * payload.message (why the ask really failed) was discarded. These tests
 * pin the contract: known codes keep their fixed actionable copy, and for
 * unknown codes the host detail WINS.
 */
import * as assert from 'assert';
import {
  aiErrorCopy,
  ASSISTANT_ERROR_COPY,
  ASSISTANT_GENERIC_COPY,
  PREP_ERROR_COPY,
  PREP_GENERIC_COPY,
} from '../../webview-ui/utils/aiErrors';

/** The two view binders, exactly as the views call them. */
const assistantCopy = (code: string, message?: string): string =>
  aiErrorCopy(ASSISTANT_ERROR_COPY, ASSISTANT_GENERIC_COPY, code, message);
const prepCopy = (code: string, message?: string): string =>
  aiErrorCopy(PREP_ERROR_COPY, PREP_GENERIC_COPY, code, message);

const HOST_DETAIL = 'The configured provider "vscode-lm" is currently unavailable.';

describe('assistant error copy — known codes keep their fixed copy', () => {
  it('consentDenied keeps its actionable consent explanation', () => {
    assert.match(assistantCopy('consentDenied'), /aiAllowRemote/);
    assert.match(assistantCopy('consentDenied'), /local models via Ollama/);
  });

  it('every known code is a specific line, never the generic one (spot check)', () => {
    assert.match(assistantCopy('noModel'), /No usable model/);
    assert.match(assistantCopy('timeout'), /first token/);
    assert.match(assistantCopy('unreachable'), /provider is unreachable/);
    assert.match(assistantCopy('cancelled'), /cancelled/);
  });
});

describe('assistant error copy — unknown codes surface the host detail (regression)', () => {
  it("code 'unknown' renders the host's honest message instead of the generic line", () => {
    assert.strictEqual(assistantCopy('unknown', HOST_DETAIL), HOST_DETAIL);
  });

  it('whitespace-only detail is discarded; non-empty detail is trimmed verbatim', () => {
    assert.strictEqual(assistantCopy('unknown', '   '), 'Something went wrong — try again.');
    assert.strictEqual(assistantCopy('unknown', '  detail text  '), 'detail text');
  });

  it('unknown code with NO message keeps the generic fallback (never blank)', () => {
    assert.strictEqual(assistantCopy('unknown'), 'Something went wrong — try again.');
    assert.strictEqual(assistantCopy('unknown', undefined), 'Something went wrong — try again.');
  });

  it('a brand-new unfixed code behaves like unknown: host message wins when present', () => {
    assert.strictEqual(assistantCopy('someFutureCode', HOST_DETAIL), HOST_DETAIL);
    assert.strictEqual(assistantCopy('someFutureCode'), 'Something went wrong — try again.');
  });
});

describe('prep error copy — the collected flow keeps the same honest mapping', () => {
  it("code 'unknown' shows the host detail; cancelled keeps the viva-specific copy", () => {
    assert.strictEqual(prepCopy('unknown', HOST_DETAIL), HOST_DETAIL);
    assert.strictEqual(prepCopy('unknown'), 'Something went wrong — try generating again.');
    assert.match(prepCopy('cancelled'), /preparation is untouched/);
  });

  it('the two views disagree where it matters (viva copy must stay prep-specific)', () => {
    assert.notStrictEqual(prepCopy('cancelled'), assistantCopy('cancelled'));
  });
});
