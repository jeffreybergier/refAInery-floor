// Static shell checks for the standalone session page: the obligations here
// are page metadata and stylesheet constraints, so the tests read the real
// served artifacts and assert their content deterministically.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = name => readFileSync(new URL(`../source/public/${name}`, import.meta.url), 'utf8');
const page = source('sessions.html');
const sessionsCss = source('sessions.css');
const baseCss = source('refainery.css');

// @relation(RF-SWT-FLOOR-143, scope=range_start, role=Test)
test('the session list page shell declares its language, encoding, viewport and scheme', () => {
  assert.match(page, /<html lang="en"/, 'the page must declare its language');
  assert.match(page, /<meta charset="utf-8">/, 'the page must declare UTF-8');
  assert.match(page, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(page, /<meta name="color-scheme" content="dark">/, 'the page must declare a dark colour scheme');
  assert.match(page, /<title>Pi sessions · refAInery<\/title>/, 'the page must give itself a title');
  assert.match(page, /<link rel="icon" href="data:,">/, 'the implicit favicon request must be suppressed');
  assert.match(page, /<a class="skip-link" href="#main">Skip to Content<\/a>/,
    'a skip link must offer access to the main region');
  assert.match(page, /<main id="main"/, 'the skip link must target the real main region');
  assert.match(baseCss, /\.skip-link \{[^}]*position: absolute[^}]*top: -100px/,
    'the skip link must stay off-screen until focused');
  assert.match(baseCss, /\.skip-link:focus \{/, 'the skip link must appear on focus');
  assert.match(page, /<noscript><p[^>]*>Enable JavaScript to submit goals and browse Pi sessions\.<\/p><\/noscript>/,
    'the scripting-required notice must be displayed without fetching it');
});
// @relation(RF-SWT-FLOOR-143, scope=range_end)

// @relation(RF-SWT-FLOOR-144, scope=range_start, role=Test)
test('the configuration report is bounded by the viewport and scrolls within itself', () => {
  assert.match(page, /<dialog id="config-dialog"/, 'the settings report lives in its own dialog');
  assert.match(sessionsCss,
    /#config-dialog \{[^}]*width: min\(46rem, calc\(100% - 2rem\)\)/,
    'the dialog width must be bounded by the viewport');
  assert.match(sessionsCss, /#config-dialog \{[^}]*max-height: min\(80vh, 46rem\)/,
    'the dialog height must be bounded by the viewport');
  assert.match(sessionsCss, /#config-dialog \{[^}]*overflow-y: auto/,
    'overflow must scroll inside the dialog');
  assert.match(sessionsCss,
    /\.config-schema \{[^}]*max-height: 18rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere/,
    'tool schemas must wrap and scroll within the report');
  assert.match(page, /id="open-config"/, 'the report is opened from the Settings control');
});
// @relation(RF-SWT-FLOOR-144, scope=range_end)

// @relation(RF-SWT-FLOOR-145, scope=range_start, role=Test)
test('the standalone dialogs keep a viewport-bounded width and dim the background', () => {
  assert.match(page, /<dialog id="goal-dialog"/);
  assert.match(page, /<dialog id="config-dialog"/);
  for (const id of ['goal-dialog', 'config-dialog']) {
    const rule = new RegExp(`#${id} \\{[^}]*width: min\\([^)]*calc\\(100% - [\\d.]+rem\\)\\)`);
    assert.match(sessionsCss, rule, `#${id} must be bounded by the viewport`);
    const backdrop = new RegExp(`#${id}::backdrop \\{[^}]*background:`);
    assert.match(sessionsCss, backdrop, `#${id} must dim the background behind it`);
  }
  assert.match(sessionsCss, /#config-dialog \{[^}]*overflow-y: auto/,
    'the configuration dialog scrolls overflow within itself');
});
// @relation(RF-SWT-FLOOR-145, scope=range_end)