/**
 * Webview HTML assembly tests — the CSP half of the P4.2 hardening.
 *
 * VS Code warns in development when a webview document has no CSP meta tag.
 * Our template has one, but the old inline `replace()` chain would silently
 * emit a broken/unprotected document if a placeholder or the meta ever went
 * missing. `renderWebviewHtml` is fail-closed and these tests pin that:
 * the REAL built template renders a complete strict CSP, and every malformed
 * input throws instead of loading.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { renderWebviewHtml, type WebviewHtmlParts } from '../../src/ui/webviewHtml';

/** `__dirname` = <root>/dist/test/unit → the built webview template. */
const REAL_TEMPLATE = path.resolve(__dirname, '..', '..', 'webview', 'index.html');

const PARTS: WebviewHtmlParts = {
  template: '',
  nonce: 'abc123',
  scriptUri: 'https://example.test/main.js',
  styleUri: 'https://example.test/styles.css',
  cspSource: 'https://example.test',
};

function render(template: string, overrides: Partial<WebviewHtmlParts> = {}): string {
  return renderWebviewHtml({ ...PARTS, template, ...overrides });
}

describe('renderWebviewHtml — the real template', () => {
  it('keeps the strict CSP meta and substitutes every placeholder', () => {
    const template = fs.readFileSync(REAL_TEMPLATE, 'utf8');
    const html = render(template);

    assert.match(html, /http-equiv="Content-Security-Policy"/i);
    assert.match(html, /default-src 'none'/);
    assert.match(html, /script-src 'nonce-abc123'/);
    assert.match(html, /style-src https:\/\/example\.test/);
    assert.match(html, /img-src https:\/\/example\.test data:/);
    assert.ok(html.includes('src="https://example.test/main.js"'));
    assert.ok(html.includes('href="https://example.test/styles.css"'));
    assert.match(html, /<script nonce="abc123"/);
    // No template placeholder survives into the document VS Code loads.
    assert.doesNotMatch(html, /%[A-Z][A-Z0-9_]*%/);
  });

  it('uses a fresh nonce per render (no cached document)', () => {
    const template = fs.readFileSync(REAL_TEMPLATE, 'utf8');
    const a = render(template, { nonce: 'aaa' });
    const b = render(template, { nonce: 'bbb' });

    assert.match(a, /'nonce-aaa'/);
    assert.match(b, /'nonce-bbb'/);
    assert.doesNotMatch(b, /aaa/);
  });
});

describe('renderWebviewHtml — fail-closed validation', () => {
  it('throws when the template has no CSP meta tag', () => {
    assert.throws(
      () => render('<!DOCTYPE html><html><head></head><body></body></html>'),
      /no Content-Security-Policy meta tag/
    );
  });

  it('throws when a placeholder is left unsubstituted', () => {
    const template = [
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'nonce-%NONCE%\'; style-src %CSP_SOURCE%;" />',
      '<script nonce="%NONCE%" src="%SCRIPT%"></script>',
      '<link rel="stylesheet" href="%STYLE%" />',
      '%EXTRA%',
    ].join('\n');

    assert.throws(() => render(template), /unsubstituted placeholder %EXTRA%/);
  });

  it('throws when the CSP does not pin the per-load nonce', () => {
    const template =
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; style-src %CSP_SOURCE%;" />';

    assert.throws(() => render(template), /does not pin the per-load script nonce/);
  });

  it("throws when the CSP drops default-src 'none'", () => {
    const template =
      '<meta http-equiv="Content-Security-Policy" content="script-src \'nonce-%NONCE%\'; style-src %CSP_SOURCE%;" />';

    assert.throws(() => render(template), /missing `default-src 'none'`/);
  });

  it('throws when the CSP omits the webview resource source', () => {
    const template =
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'nonce-%NONCE%\';" />';

    assert.throws(() => render(template), /does not allow the webview resource source/);
  });

  it('refuses an empty nonce', () => {
    const template = fs.readFileSync(REAL_TEMPLATE, 'utf8');
    assert.throws(() => render(template, { nonce: '  ' }), /empty CSP nonce/);
  });
});

describe('renderWebviewHtml — attribute escaping', () => {
  it('escapes quotes in URIs so a value cannot break out of the attribute', () => {
    const template = [
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'nonce-%NONCE%\'; style-src %CSP_SOURCE%;" />',
      '<script nonce="%NONCE%" src="%SCRIPT%"></script>',
      '<link rel="stylesheet" href="%STYLE%" />',
    ].join('\n');

    const html = render(template, { scriptUri: 'https://x.test/a"onload="evil' });
    assert.ok(html.includes('&quot;'));
    assert.doesNotMatch(html, /a"onload="evil/);
  });
});
