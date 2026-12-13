/**
 * Webview HTML assembly (P4.2 hardening) — PURE and FAIL-CLOSED.
 *
 * VS Code warns in development when a webview document has no
 * `Content-Security-Policy` meta tag ("created a webview without a content
 * security policy"). Our template HAS one, but the previous inline
 * `replace(...)` chain silently produced whatever it produced: a typo in a
 * placeholder, a template edit that dropped the meta, or a stale/partial
 * build would all ship an unprotected (or broken) webview with no signal.
 *
 * This renderer keeps the strict policy and verifies the RESULT before it is
 * handed to VS Code: every placeholder must be substituted, the CSP meta must
 * be present, and it must carry the per-load nonce + `default-src 'none'`.
 * Any violation throws — the panel fails visibly instead of loading without a
 * CSP. Nothing here weakens the policy.
 */

/** Everything the template needs substituted in. All values are host-provided. */
export interface WebviewHtmlParts {
  /** Raw template with `%NONCE%`, `%SCRIPT%`, `%STYLE%`, `%CSP_SOURCE%`. */
  template: string;
  /** Per-load nonce (hex); also expected in the CSP `script-src`. */
  nonce: string;
  /** `webview.asWebviewUri(...)` for the bundled script. */
  scriptUri: string;
  /** `webview.asWebviewUri(...)` for the merged stylesheet. */
  styleUri: string;
  /** `webview.cspSource` — the only allowed resource origin. */
  cspSource: string;
}

/** Escapes a value for a double-quoted HTML attribute context. */
function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const CSP_META = /<meta\b[^>]*\bhttp-equiv\s*=\s*["']?Content-Security-Policy["']?[^>]*>/i;
const CONTENT_ATTR = /\bcontent\s*=\s*"([^"]*)"/i;
const LEFTOVER_PLACEHOLDER = /%[A-Z][A-Z0-9_]*%/;

/**
 * Substitutes the template placeholders and validates the resulting document.
 * @throws Error when a placeholder is left over or the CSP meta is missing or
 *   does not pin the nonce — never returns HTML that would load unprotected.
 */
export function renderWebviewHtml(parts: WebviewHtmlParts): string {
  if (parts.nonce.trim() === '') {
    throw new Error('Webview HTML: refusing to render with an empty CSP nonce.');
  }

  const escapedNonce = escapeAttribute(parts.nonce);
  const escapedSource = escapeAttribute(parts.cspSource);

  const html = parts.template
    .replace(/%NONCE%/g, escapedNonce)
    .replace(/%SCRIPT%/g, escapeAttribute(parts.scriptUri))
    .replace(/%STYLE%/g, escapeAttribute(parts.styleUri))
    .replace(/%CSP_SOURCE%/g, escapedSource);

  const leftover = html.match(LEFTOVER_PLACEHOLDER);
  if (leftover) {
    throw new Error(`Webview HTML: unsubstituted placeholder ${leftover[0]}.`);
  }

  const meta = html.match(CSP_META);
  if (!meta) {
    throw new Error(
      'Webview HTML: template has no Content-Security-Policy meta tag; refusing to load an unprotected webview.'
    );
  }
  const content = meta[0].match(CONTENT_ATTR)?.[1] ?? '';
  if (!content.includes("default-src 'none'")) {
    throw new Error("Webview HTML: CSP is missing `default-src 'none'`.");
  }
  if (!content.includes(`'nonce-${escapedNonce}'`)) {
    throw new Error('Webview HTML: CSP does not pin the per-load script nonce.');
  }
  if (!content.includes(escapedSource)) {
    throw new Error('Webview HTML: CSP does not allow the webview resource source.');
  }

  return html;
}
