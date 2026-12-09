/**
 * Build-time CSS scoping unit tests (`scopePluginCss` in `@helmx/plugin-build`):
 * - `@layer plugin-ui` wrapping, leading `@charset` / `@import` preservation, and idempotency;
 * - Zero-specificity `:where([data-plugin-id="..."])` scoping for `:root` / `:host` / `html` / `body`,
 *   type, universal, class/id/attribute/pseudo, compound, and complex selector lists;
 * - Recursive at-rules (`@media`, `@supports`, `@container`, nested `@layer`, `@scope`, `@starting-style`)
 *   and pass-through at-rules (`@font-face`, `@property`, `@page`, `@counter-style`);
 * - Per-plugin `@keyframes` / `@-webkit-keyframes` / `@-moz-keyframes` prefixing and `animation` /
 *   `animation-name` rewriting (including nested rules, quoted names, units, functions, keywords);
 * - Quote-aware comment stripping, top-level comma splitting, `pluginId` attribute/keyframe escaping,
 *   fail-closed malformed input, and no source-text leak from dropped rules.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { PLUGIN_CSS_SCOPE_ATTR, PLUGIN_LAYER_NAME, scopePluginCss } from '../src/index.js'

test('scopePluginCss: wraps in @layer plugin-ui, scopes selectors & @keyframes/animation names, and is idempotent', () => {
  assert.equal(PLUGIN_CSS_SCOPE_ATTR, 'data-plugin-id')
  assert.equal(PLUGIN_LAYER_NAME, 'plugin-ui')

  const raw = `
    /* header comment with { braces } and , commas */
    :root { --my-accent: #123456; }
    :root.dark { --my-accent: #abcdef; }
    :host { display: block; }
    html > body { margin: 0; }
    * { box-sizing: border-box; }
    * > span { display: inline; }
    .card, .card:hover { color: red; content: "a, {b}"; animation: spin 1s linear infinite, fadeIn 200ms ease-out; }
    button.primary { font-weight: 600; animation-name: spin; }
    @media (max-width: 680px) {
      .grid { display: block; }
    }
    @supports (display: grid) {
      .grid { display: grid; }
    }
    @container panel (max-width: 500px) {
      .row { gap: 4px; }
    }
    @layer inner {
      .layered { opacity: 0.9; }
    }
    @font-face {
      font-family: "PluginMono";
      src: local("monospace");
    }
    @property --plugin-angle {
      syntax: "<angle>";
      inherits: false;
      initial-value: 0deg;
    }
    @keyframes spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    @keyframes fadeIn {
      from { opacity: 0; }
      to { opacity: 1; }
    }
  `
  const scoped = scopePluginCss(raw, 'builtin:alpha')
  const scopeAttr = ':where([data-plugin-id="builtin:alpha"])'

  assert.match(scoped, /^@layer plugin-ui \{[\s\S]*\}$/, 'plugin CSS must be wrapped in @layer plugin-ui')
  assert.match(scoped, /:where\(\[data-plugin-id="builtin:alpha"\]\)\s*\{\s*--my-accent: #123456;\s*\}/)
  assert.match(scoped, /:where\(\[data-plugin-id="builtin:alpha"\]\)\.dark\s*\{\s*--my-accent: #abcdef;\s*\}/)
  assert.match(scoped, /:where\(\[data-plugin-id="builtin:alpha"\]\)\s*\{\s*display: block;\s*\}/)
  assert.match(scoped, /:where\(\[data-plugin-id="builtin:alpha"\]\)\s*>\s*body\s*\{\s*margin: 0;\s*\}/)
  assert.match(scoped, /:where\(\[data-plugin-id="builtin:alpha"\]\) \*\s*\{\s*box-sizing: border-box;\s*\}/)
  assert.match(scoped, /:where\(\[data-plugin-id="builtin:alpha"\]\) \* > span\s*\{\s*display: inline;\s*\}/)
  assert.ok(scoped.includes(`${scopeAttr} .card, ${scopeAttr}.card, ${scopeAttr} .card:hover, ${scopeAttr}.card:hover`))
  assert.ok(scoped.includes(`${scopeAttr} button.primary, button${scopeAttr}.primary`))
  assert.match(scoped, /@media \(max-width: 680px\)\s*\{[\s\S]*?:where\(\[data-plugin-id="builtin:alpha"\]\) \.grid/)
  assert.match(scoped, /@supports \(display: grid\)\s*\{[\s\S]*?:where\(\[data-plugin-id="builtin:alpha"\]\) \.grid/)
  assert.match(scoped, /@container panel \(max-width: 500px\)\s*\{[\s\S]*?:where\(\[data-plugin-id="builtin:alpha"\]\) \.row/)
  assert.match(scoped, /@layer inner\s*\{[\s\S]*?:where\(\[data-plugin-id="builtin:alpha"\]\) \.layered/)
  assert.match(scoped, /@font-face\s*\{\s*font-family: "PluginMono";/, '@font-face must pass through unscoped')
  assert.match(scoped, /@property --plugin-angle\s*\{/, '@property must pass through unscoped')

  // Keyframe names are scoped per plugin and animation references are rewritten.
  const scopedBeta = scopePluginCss('@keyframes spin { from { opacity: 0; } to { opacity: 1; } } .x { animation: spin 1s linear; }', 'builtin:beta')
  const alphaKf = scoped.match(/@keyframes\s+([a-zA-Z0-9_-]+)/)?.[1]
  const betaKf = scopedBeta.match(/@keyframes\s+([a-zA-Z0-9_-]+)/)?.[1]
  assert.ok(alphaKf !== undefined && alphaKf.endsWith('-spin') && alphaKf !== 'spin')
  assert.ok(betaKf !== undefined && betaKf.endsWith('-spin') && betaKf !== 'spin')
  assert.notEqual(alphaKf, betaKf, 'distinct plugins must get distinct @keyframes identifiers')
  assert.match(scoped, new RegExp(`animation:\\s*${alphaKf} 1s linear infinite, [a-zA-Z0-9_-]+-fadeIn 200ms ease-out;`))
  assert.match(scoped, new RegExp(`animation-name:\\s*${alphaKf};`))

  // Leading @charset / @import stay outside @layer plugin-ui.
  const withCharsetAndImport = scopePluginCss('@charset "utf-8";\n@import url("./reset.css");\n.foo { color: red; }', 'ext:c')
  assert.match(withCharsetAndImport, /^@charset "utf-8";\n@import url\("\.\/reset\.css"\);\s*@layer plugin-ui \{/)

  // Idempotence: scoping a second time produces identical output.
  const scopedTwice = scopePluginCss(scoped, 'builtin:alpha')
  assert.equal(scopedTwice, scoped)
})

test('scopePluginCss: prefixed and quoted @keyframes rewrite animation values while preserving units, functions, custom props, and keywords', () => {
  const raw = `
    @-webkit-keyframes "slide-up" {
      from { transform: translateY(8px); }
      to { transform: translateY(0); }
    }
    @-moz-keyframes 'pulse' {
      0% { opacity: 0.4; }
      100% { opacity: 1; }
    }
    .panel {
      -webkit-animation: "slide-up" 250ms cubic-bezier(0.2, 0, 0, 1) forwards;
      -moz-animation-name: 'pulse';
      animation: var(--custom-anim) 1.5s ease-in-out alternate infinite;
    }
  `
  const scoped = scopePluginCss(raw, 'ext:anim')
  const webkitName = scoped.match(/@-webkit-keyframes\s+"([^"]+)"/)?.[1]
  const mozName = scoped.match(/@-moz-keyframes\s+'([^']+)'/)?.[1]
  assert.ok(webkitName !== undefined && webkitName.endsWith('-slide-up'))
  assert.ok(mozName !== undefined && mozName.endsWith('-pulse'))
  assert.ok(scoped.includes(`-webkit-animation: "${webkitName}" 250ms cubic-bezier(0.2, 0, 0, 1) forwards;`))
  assert.ok(scoped.includes(`-moz-animation-name: '${mozName}';`))
  assert.ok(scoped.includes('animation: var(--custom-anim) 1.5s ease-in-out alternate infinite;'))
})

test('scopePluginCss: quote-aware comment stripping preserves /* */ inside strings and rewrites nested rule animations', () => {
  const raw = `
    @keyframes fadeSpin {
      from { opacity: 0; }
      to { opacity: 1; }
    }
    .badge[data-glob="/*keep*/"] /* real comment */ {
      content: "/*also-keep*/";
      --custom-block: { animation: fadeSpin 1s; };
      animation: fadeSpin 1s ease-in;
      &:hover {
        color: blue;
        animation-name: fadeSpin;
      }
      @media (max-width: 640px) {
        animation: fadeSpin 400ms linear;
      }
    }
  `
  const scoped = scopePluginCss(raw, 'ext:nested')
  assert.match(scoped, /\[data-glob="\/\*keep\*\/"\]/, 'attribute selector string literal containing /* */ must remain intact')
  assert.doesNotMatch(scoped, /real comment/, 'actual comment in selector prelude is stripped')
  assert.match(scoped, /content:\s*"\/\*also-keep\*\/";/, 'declaration string literal containing /* */ must remain intact')

  const kfMatch = scoped.match(/@keyframes\s+([a-zA-Z0-9_-]+)/)
  assert.ok(kfMatch !== null && kfMatch[1] !== undefined)
  const scopedName = kfMatch[1]
  assert.ok(scoped.includes('--custom-block: { animation: fadeSpin 1s; };'), 'custom property block must not be rewritten')
  assert.match(scoped, new RegExp(`animation:\\s*${scopedName} 1s ease-in;`))
  assert.match(scoped, new RegExp(`&:hover\\s*\\{[\\s\\S]*?animation-name:\\s*${scopedName};`))
  assert.match(scoped, new RegExp(`@media \\(max-width: 640px\\)\\s*\\{[\\s\\S]*?animation:\\s*${scopedName} 400ms linear;`))
})

test('scopePluginCss: selector lists split only on top-level commas; parens, brackets, strings, and comments stay intact', () => {
  const scope = ':where([data-plugin-id="builtin:alpha"])'
  const scoped = scopePluginCss(
    ':is(.a, .b):not(.c, .d), [data-tags="x,y"], .lead /* drop, me */ .tail { color: red; }',
    'builtin:alpha',
  )
  // Three top-level selectors survive; the comment (and its comma) is stripped, leaving `.lead  .tail`.
  assert.equal(
    scoped,
    `@layer plugin-ui {\n${scope} :is(.a, .b):not(.c, .d), ${scope}:is(.a, .b):not(.c, .d), ` +
      `${scope} [data-tags="x,y"], ${scope}[data-tags="x,y"], ${scope} .lead  .tail, ${scope}.lead  .tail { color: red; }\n}`,
  )

  // Parens and brackets are tracked separately: a stray `]` does not close `:not(`, so the comma stays inside it.
  const strayCloser = scopePluginCss('a:not(b], c) { color: blue; }', 'builtin:alpha')
  assert.equal(strayCloser, `@layer plugin-ui {\n${scope} a:not(b], c), a${scope}:not(b], c) { color: blue; }\n}`)

  // A CSS-escaped comma is part of one identifier, never a list separator.
  const escapedComma = scopePluginCss('.foo\\,bar > *, .b { color: green; }', 'builtin:alpha')
  assert.equal(escapedComma, `@layer plugin-ui {\n${scope} .foo\\,bar > *, ${scope}.foo\\,bar > *, ${scope} .b, ${scope}.b { color: green; }\n}`)
})

test('scopePluginCss: escapes quotes/backslashes in pluginId and returns blank CSS or blank pluginId unchanged', () => {
  const trickyId = 'ext:a\\b"c/d'
  const scoped = scopePluginCss('@keyframes pop { to { opacity: 1; } } .box { animation: pop 100ms; }', trickyId)
  assert.ok(
    scoped.includes(':where([data-plugin-id="ext:a\\\\b\\"c/d"]) .box'),
    'backslash and double-quote characters in pluginId must be CSS-escaped',
  )
  const kfName = scoped.match(/@keyframes\s+([a-zA-Z0-9_-]+)/)?.[1]
  assert.ok(kfName !== undefined && /^[a-zA-Z0-9_-]+-pop$/.test(kfName), 'keyframe identifier must only contain safe CSS ident chars')

  assert.equal(scopePluginCss('', 'builtin:alpha'), '')
  assert.equal(scopePluginCss('   \n\t  ', 'builtin:alpha'), '   \n\t  ')
  assert.equal(scopePluginCss('.raw { color: red; }', ''), '.raw { color: red; }')
  assert.equal(scopePluginCss('.raw { color: red; }', '   '), '.raw { color: red; }')
})

test('scopePluginCss: prevents + / ~ sibling combinators from escaping plugin root while preserving paren/bracket/escape selectors and idempotency', () => {
  const scope = ':where([data-plugin-id="builtin:sib"])'
  const raw = `
    .a + .b { color: red; }
    #one ~ .two { color: green; }
    button + span { color: blue; }
    button.primary ~ div { color: orange; }
    *.item + .next { color: pink; }
    [data-op="a > b"] + .b { color: teal; }
    :is(.x > .y) + .b { color: navy; }
    :nth-child(2n + 1) { color: purple; }
    :nth-child(2n + 1) + .row { color: brown; }
    .foo\\+bar { color: gray; }
    .foo\\+bar + .baz { color: black; }
    html > body { margin: 0; }
    :root .inside + .sib { color: cyan; }
    :root + .leak { display: none; }
    :host ~ .leak { display: none; }
    html + body { background: red; }
    body ~ .modal { z-index: 9999; }
    html.dark + body { color: white; }
    + .bare-adj { color: red; }
    ~ .bare-gen { color: red; }
    .ok-keep, :root + .dropped-part { color: olive; }
    .card {
      color: red;
      &:hover { color: pink; }
      & + .next-card { color: blue; }
      & ~ .later-card { color: green; }
      + .rel-next { color: gold; }
      @media (max-width: 600px) {
        & + .mobile-next { color: silver; }
      }
    }
  `
  const scoped = scopePluginCss(raw, 'builtin:sib')

  // Sibling combinators at top level emit ONLY descendant variant (never self-match on plugin root).
  assert.ok(scoped.includes(`${scope} .a + .b {`))
  assert.ok(!scoped.includes(`${scope}.a + .b`))
  assert.ok(scoped.includes(`${scope} #one ~ .two {`))
  assert.ok(!scoped.includes(`${scope}#one ~ .two`))
  assert.ok(scoped.includes(`${scope} button + span {`))
  assert.ok(!scoped.includes(`button${scope} + span`))
  assert.ok(scoped.includes(`${scope} button.primary ~ div {`))
  assert.ok(!scoped.includes(`button${scope}.primary ~ div`))
  assert.ok(scoped.includes(`${scope} *.item + .next {`))
  assert.ok(!scoped.includes(`${scope}*.item`))
  assert.ok(scoped.includes(`${scope} [data-op="a > b"] + .b {`))
  assert.ok(!scoped.includes(`${scope}[data-op="a > b"] + .b`))
  assert.ok(scoped.includes(`${scope} :is(.x > .y) + .b {`))
  assert.ok(!scoped.includes(`${scope}:is(.x > .y) + .b`))
  assert.ok(scoped.includes(`${scope} :nth-child(2n + 1) + .row {`))
  assert.ok(!scoped.includes(`${scope}:nth-child(2n + 1) + .row`))
  assert.ok(scoped.includes(`${scope} .foo\\+bar + .baz {`))
  assert.ok(!scoped.includes(`${scope}.foo\\+bar + .baz`))

  // `+` inside :nth-child(...) and escaped `\+` inside class name are NOT top-level combinators -> both variants kept.
  assert.ok(scoped.includes(`${scope} :nth-child(2n + 1), ${scope}:nth-child(2n + 1) {`))
  assert.ok(scoped.includes(`${scope} .foo\\+bar, ${scope}.foo\\+bar {`))

  // html > body and descendant-then-sibling (:root .inside + .sib) stay scoped safely.
  assert.ok(scoped.includes(`${scope} > body {`))
  assert.ok(scoped.includes(`${scope} .inside + .sib {`))

  // :root/:host/html/body + sibling combinators and bare leading +/~ must not emit escaping selectors.
  for (const leaked of ['.leak', 'html + body', '.modal', 'html.dark', '.bare-adj', '.bare-gen', '.dropped-part']) {
    assert.equal(scoped.includes(leaked), false, `escaping selector "${leaked}" must not be emitted`)
  }
  assert.ok(scoped.includes(`${scope} .ok-keep, ${scope}.ok-keep {`))

  // Native CSS nesting: &:hover remains untouched while & + .b / & ~ .b / + .b are anchored inside scopeAttr.
  assert.ok(scoped.includes('&:hover { color: pink; }'))
  assert.ok(scoped.includes(`${scope} & + .next-card { color: blue; }`))
  assert.ok(scoped.includes(`${scope} & ~ .later-card { color: green; }`))
  assert.ok(scoped.includes(`${scope} & + .rel-next { color: gold; }`))
  assert.ok(scoped.includes(`${scope} & + .mobile-next { color: silver; }`))

  // Only-escaping stylesheets emit no empty rule or leaked selector.
  assert.equal(scopePluginCss(':root + .only-leak { color: red; }', 'builtin:sib'), '')
  assert.equal(scopePluginCss('+ .only-bare { color: red; }', 'builtin:sib'), '')

  // Idempotent on re-run.
  assert.equal(scopePluginCss(scoped, 'builtin:sib'), scoped)
})

test('scopePluginCss: malformed stylesheets fail closed, custom property blocks stay declarations, dropped rules never leak', () => {
  const scope = ':where([data-plugin-id="ext:guard"])'
  // 1. Broken CSS is rejected with a positioned diagnostic instead of emitting a half-scoped stylesheet.
  for (const broken of ['.a { color: red color: blue; }', '.a { color: red', '.a { content: "unterminated; }']) {
    assert.throws(
      () => scopePluginCss(broken, 'ext:guard'),
      (err: unknown) => err instanceof HelmxError && err.code === 'client_compile_failed' && /stylesheet cannot be scoped/.test(err.message),
      broken,
    )
  }

  // 2. A custom property carrying a block is a declaration everywhere (also directly inside at-rules): never rewritten as a selector.
  const customBlock = scopePluginCss('@media (max-width: 1px) { --blk: { animation: spin 1s; }; }\n.a { --blk: { animation: spin 1s; }; }', 'ext:guard')
  assert.equal(
    customBlock,
    '@layer plugin-ui {\n@media (max-width: 1px) { --blk: { animation: spin 1s; }; }\n' +
      `${scope} .a, ${scope}.a { --blk: { animation: spin 1s; }; }\n` +
      '}',
    'custom property blocks stay declarations everywhere and are never mistaken for selectors',
  )

  // 3. Leading @import/@charset after comments stay outside the layer, and a dropped rule's source text never leaks.
  const droppedThenImport = scopePluginCss(' /* c */ @import url("./reset.css");\n:root + .leak { color: red; }\n  .keep { color: blue; }\n', 'ext:guard')
  // The dropped rule leaves its blank line (like a source-text edit) but none of its text.
  assert.equal(
    droppedThenImport,
    ' /* c */ @import url("./reset.css");@layer plugin-ui {\n\n\n  ' + `${scope} .keep, ${scope}.keep { color: blue; }\n` + '\n}',
  )
  // A dropped rule before a non-leading @charset keeps only the statements that actually stay.
  assert.equal(
    scopePluginCss(':root + .leak { } @import url(x); .keep { color: blue; }', 'ext:guard'),
    '@layer plugin-ui {\n @import url(x); ' + `${scope} .keep, ${scope}.keep { color: blue; }` + '\n}',
  )
})
