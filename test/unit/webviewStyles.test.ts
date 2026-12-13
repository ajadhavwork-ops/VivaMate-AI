/**
 * Webview stylesheet contracts — the global `hidden` reset.
 *
 * Views toggle visibility with the `hidden` property, but author rules such as
 * `.vm-prep-generating { display: flex }` override the browser's built-in
 * `[hidden] { display: none }`. Prep's generating, confirmation and error rows
 * were therefore permanently visible (the empty error banner included).
 *
 * This test reads the MERGED stylesheet the webview actually loads, exactly
 * like `webviewHtml.test.ts` reads the built template: the global reset must
 * exist there and must win with `!important`.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

/** `__dirname` = <root>/dist/test/unit → the merged webview stylesheet. */
const REAL_STYLES = path.resolve(__dirname, '..', '..', 'webview', 'styles.css');

/** A bare (not component-prefixed) `[hidden]` selector that forces none. */
const GLOBAL_HIDDEN_RULE = /(?:^|\n)\s*\[hidden\]\s*\{\s*display:\s*none\s*!important\s*;?\s*\}/;

describe('webview styles — the global [hidden] reset', () => {
  it('ships a bare [hidden] rule that always forces display: none !important', () => {
    const css = fs.readFileSync(REAL_STYLES, 'utf8');

    assert.match(
      css,
      GLOBAL_HIDDEN_RULE,
      'the merged stylesheet must define [hidden] { display: none !important; }'
    );
  });
});
