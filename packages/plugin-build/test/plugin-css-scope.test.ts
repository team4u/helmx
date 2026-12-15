import assert from 'node:assert/strict'
import { test } from 'vitest'
import { PLUGIN_CSS_SCOPE_ATTR, PLUGIN_LAYER_NAME, scopePluginCss } from '../src/index.js'
import { assertThrowsHelmx } from './helpers/plugin-fixtures.js'

test('scopePluginCss: wraps in @layer plugin-ui, scopes selectors & @keyframes/animation names, handles leading @charset/@import, and is idempotent', () => {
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
    @media (max-width: 680px) { .grid { display: block; } }
    @supports (display: grid) { .grid { display: grid; } }
    @container panel (max-width: 500px) { .row { gap: 4px; } }
    @layer inner { .layered { opacity: 0.9; } }
    @font-face { font-family: "PluginMono"; src: local("monospace"); }
    @property --plugin-angle { syntax: "<angle>"; inherits: false; initial-value: 0deg; }
    @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
    @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
  `
  const scoped = scopePluginCss(raw, 'builtin:alpha')
  const scope = ':where([data-plugin-id="builtin:alpha"])'

  for (const pat of [
    /^@layer plugin-ui \{[\s\S]*\}$/,
    /:where\(\[data-plugin-id="builtin:alpha"\]\)\s*\{\s*--my-accent: #123456;\s*\}/,
    /:where\(\[data-plugin-id="builtin:alpha"\]\)\.dark\s*\{\s*--my-accent: #abcdef;\s*\}/,
    /:where\(\[data-plugin-id="builtin:alpha"\]\)\s*\{\s*display: block;\s*\}/,
    /:where\(\[data-plugin-id="builtin:alpha"\]\)\s*>\s*body\s*\{\s*margin: 0;\s*\}/,
    /:where\(\[data-plugin-id="builtin:alpha"\]\) \*\s*\{\s*box-sizing: border-box;\s*\}/,
    /:where\(\[data-plugin-id="builtin:alpha"\]\) \* > span\s*\{\s*display: inline;\s*\}/,
    /@media \(max-width: 680px\)\s*\{[\s\S]*?:where\(\[data-plugin-id="builtin:alpha"\]\) \.grid/,
    /@supports \(display: grid\)\s*\{[\s\S]*?:where\(\[data-plugin-id="builtin:alpha"\]\) \.grid/,
    /@container panel \(max-width: 500px\)\s*\{[\s\S]*?:where\(\[data-plugin-id="builtin:alpha"\]\) \.row/,
    /@layer inner\s*\{[\s\S]*?:where\(\[data-plugin-id="builtin:alpha"\]\) \.layered/,
    /@font-face\s*\{\s*font-family: "PluginMono";/,
    /@property --plugin-angle\s*\{/,
  ]) assert.match(scoped, pat)

  assert.ok(scoped.includes(`${scope} .card, ${scope}.card, ${scope} .card:hover, ${scope}.card:hover`))
  assert.ok(scoped.includes(`${scope} button.primary, button${scope}.primary`))

  const scopedBeta = scopePluginCss('@keyframes spin { from { opacity: 0; } to { opacity: 1; } } .x { animation: spin 1s linear; }', 'builtin:beta')
  const alphaKf = scoped.match(/@keyframes\s+([a-zA-Z0-9_-]+)/)?.[1]
  const betaKf = scopedBeta.match(/@keyframes\s+([a-zA-Z0-9_-]+)/)?.[1]
  assert.ok(alphaKf?.endsWith('-spin') && alphaKf !== 'spin' && betaKf?.endsWith('-spin') && alphaKf !== betaKf)
  assert.match(scoped, new RegExp(`animation:\\s*${alphaKf} 1s linear infinite, [a-zA-Z0-9_-]+-fadeIn 200ms ease-out;`))
  assert.match(scoped, new RegExp(`animation-name:\\s*${alphaKf};`))

  assert.match(scopePluginCss('@charset "utf-8";\n@import url("./reset.css");\n.foo { color: red; }', 'ext:c'), /^@charset "utf-8";\n@import url\("\.\/reset\.css"\);\s*@layer plugin-ui \{/)
  assert.equal(scopePluginCss(scoped, 'builtin:alpha'), scoped)
})

test('scopePluginCss: prefixed/quoted @keyframes, quote-aware comment stripping, nested rules, comma splitting, and pluginId escaping', () => {
  const animScoped = scopePluginCss(`
    @-webkit-keyframes "slide-up" { from { transform: translateY(8px); } to { transform: translateY(0); } }
    @-moz-keyframes 'pulse' { 0% { opacity: 0.4; } 100% { opacity: 1; } }
    .panel { -webkit-animation: "slide-up" 250ms cubic-bezier(0.2, 0, 0, 1) forwards; -moz-animation-name: 'pulse'; animation: var(--custom-anim) 1.5s ease-in-out alternate infinite; }
  `, 'ext:anim')
  const wk = animScoped.match(/@-webkit-keyframes\s+"([^"]+)"/)?.[1]
  const mz = animScoped.match(/@-moz-keyframes\s+'([^']+)'/)?.[1]
  assert.ok(wk?.endsWith('-slide-up') && mz?.endsWith('-pulse'))
  assert.ok(animScoped.includes(`-webkit-animation: "${wk}" 250ms cubic-bezier(0.2, 0, 0, 1) forwards;`))
  assert.ok(animScoped.includes(`-moz-animation-name: '${mz}';`))
  assert.ok(animScoped.includes('animation: var(--custom-anim) 1.5s ease-in-out alternate infinite;'))

  const nestedScoped = scopePluginCss(`
    @keyframes fadeSpin { from { opacity: 0; } to { opacity: 1; } }
    .badge[data-glob="/*keep*/"] /* real comment */ {
      content: "/*also-keep*/"; --custom-block: { animation: fadeSpin 1s; }; animation: fadeSpin 1s ease-in;
      &:hover { color: blue; animation-name: fadeSpin; }
      @media (max-width: 640px) { animation: fadeSpin 400ms linear; }
    }
  `, 'ext:nested')
  assert.match(nestedScoped, /\[data-glob="\/\*keep\*\/"\]/)
  assert.doesNotMatch(nestedScoped, /real comment/)
  assert.match(nestedScoped, /content:\s*"\/\*also-keep\*\/";/)
  const kf = nestedScoped.match(/@keyframes\s+([a-zA-Z0-9_-]+)/)?.[1]
  assert.ok(kf && nestedScoped.includes('--custom-block: { animation: fadeSpin 1s; };'))
  assert.match(nestedScoped, new RegExp(`animation:\\s*${kf} 1s ease-in;`))
  assert.match(nestedScoped, new RegExp(`&:hover\\s*\\{[\\s\\S]*?animation-name:\\s*${kf};`))
  assert.match(nestedScoped, new RegExp(`@media \\(max-width: 640px\\)\\s*\\{[\\s\\S]*?animation:\\s*${kf} 400ms linear;`))

  const scope = ':where([data-plugin-id="builtin:alpha"])'
  assert.equal(
    scopePluginCss(':is(.a, .b):not(.c, .d), [data-tags="x,y"], .lead /* drop, me */ .tail { color: red; }', 'builtin:alpha'),
    `@layer plugin-ui {\n${scope} :is(.a, .b):not(.c, .d), ${scope}:is(.a, .b):not(.c, .d), ${scope} [data-tags="x,y"], ${scope}[data-tags="x,y"], ${scope} .lead  .tail, ${scope}.lead  .tail { color: red; }\n}`,
  )
  assert.equal(scopePluginCss('a:not(b], c) { color: blue; }', 'builtin:alpha'), `@layer plugin-ui {\n${scope} a:not(b], c), a${scope}:not(b], c) { color: blue; }\n}`)
  assert.equal(scopePluginCss('.foo\\,bar > *, .b { color: green; }', 'builtin:alpha'), `@layer plugin-ui {\n${scope} .foo\\,bar > *, ${scope}.foo\\,bar > *, ${scope} .b, ${scope}.b { color: green; }\n}`)

  const tricky = scopePluginCss('@keyframes pop { to { opacity: 1; } } .box { animation: pop 100ms; }', 'ext:a\\b"c/d')
  assert.ok(tricky.includes(':where([data-plugin-id="ext:a\\\\b\\"c/d"]) .box'))
  assert.match(tricky.match(/@keyframes\s+([a-zA-Z0-9_-]+)/)?.[1] ?? '', /^[a-zA-Z0-9_-]+-pop$/)
  assert.equal(scopePluginCss('', 'builtin:alpha'), '')
  assert.equal(scopePluginCss('   \n\t  ', 'builtin:alpha'), '   \n\t  ')
  assert.equal(scopePluginCss('.raw { color: red; }', ''), '.raw { color: red; }')
  assert.equal(scopePluginCss('.raw { color: red; }', '   '), '.raw { color: red; }')
})

test('scopePluginCss: sibling combinator containment, fail-closed malformed input, custom property blocks, and dropped-rule hygiene', () => {
  const scope = ':where([data-plugin-id="builtin:sib"])'
  const scoped = scopePluginCss(`
    .a + .b { color: red; } #one ~ .two { color: green; } button + span { color: blue; } button.primary ~ div { color: orange; }
    *.item + .next { color: pink; } [data-op="a > b"] + .b { color: teal; } :is(.x > .y) + .b { color: navy; }
    :nth-child(2n + 1) { color: purple; } :nth-child(2n + 1) + .row { color: brown; }
    .foo\\+bar { color: gray; } .foo\\+bar + .baz { color: black; }
    html > body { margin: 0; } :root .inside + .sib { color: cyan; }
    :root + .leak { display: none; } :host ~ .leak { display: none; } html + body { background: red; }
    body ~ .modal { z-index: 9999; } html.dark + body { color: white; } + .bare-adj { color: red; } ~ .bare-gen { color: red; }
    .ok-keep, :root + .dropped-part { color: olive; }
    .card { color: red; &:hover { color: pink; } & + .next-card { color: blue; } & ~ .later-card { color: green; } + .rel-next { color: gold; } @media (max-width: 600px) { & + .mobile-next { color: silver; } } }
  `, 'builtin:sib')

  for (const [mustInclude, mustExclude] of [
    [`${scope} .a + .b {`, `${scope}.a + .b`],
    [`${scope} #one ~ .two {`, `${scope}#one ~ .two`],
    [`${scope} button + span {`, `button${scope} + span`],
    [`${scope} button.primary ~ div {`, `button${scope}.primary ~ div`],
    [`${scope} *.item + .next {`, `${scope}*.item`],
    [`${scope} [data-op="a > b"] + .b {`, `${scope}[data-op="a > b"] + .b`],
    [`${scope} :is(.x > .y) + .b {`, `${scope}:is(.x > .y) + .b`],
    [`${scope} :nth-child(2n + 1) + .row {`, `${scope}:nth-child(2n + 1) + .row`],
    [`${scope} .foo\\+bar + .baz {`, `${scope}.foo\\+bar + .baz`],
  ] as const) {
    assert.ok(scoped.includes(mustInclude), mustInclude)
    assert.equal(scoped.includes(mustExclude), false, mustExclude)
  }

  for (const expected of [
    `${scope} :nth-child(2n + 1), ${scope}:nth-child(2n + 1) {`,
    `${scope} .foo\\+bar, ${scope}.foo\\+bar {`,
    `${scope} > body {`,
    `${scope} .inside + .sib {`,
    `${scope} .ok-keep, ${scope}.ok-keep {`,
    '&:hover { color: pink; }',
    `${scope} & + .next-card { color: blue; }`,
    `${scope} & ~ .later-card { color: green; }`,
    `${scope} & + .rel-next { color: gold; }`,
    `${scope} & + .mobile-next { color: silver; }`,
  ]) assert.ok(scoped.includes(expected), expected)

  for (const leaked of ['.leak', 'html + body', '.modal', 'html.dark', '.bare-adj', '.bare-gen', '.dropped-part']) {
    assert.equal(scoped.includes(leaked), false, leaked)
  }
  assert.equal(scopePluginCss(':root + .only-leak { color: red; }', 'builtin:sib'), '')
  assert.equal(scopePluginCss('+ .only-bare { color: red; }', 'builtin:sib'), '')
  assert.equal(scopePluginCss(scoped, 'builtin:sib'), scoped)

  // Fail-closed malformed CSS, custom property blocks, dropped-rule hygiene
  const guardScope = ':where([data-plugin-id="ext:guard"])'
  for (const broken of ['.a { color: red color: blue; }', '.a { color: red', '.a { content: "unterminated; }']) {
    assertThrowsHelmx(() => scopePluginCss(broken, 'ext:guard'), 'client_compile_failed', undefined, /stylesheet cannot be scoped/, broken)
  }
  assert.equal(
    scopePluginCss('@media (max-width: 1px) { --blk: { animation: spin 1s; }; }\n.a { --blk: { animation: spin 1s; }; }', 'ext:guard'),
    `@layer plugin-ui {\n@media (max-width: 1px) { --blk: { animation: spin 1s; }; }\n${guardScope} .a, ${guardScope}.a { --blk: { animation: spin 1s; }; }\n}`,
  )
  assert.equal(
    scopePluginCss(' /* c */ @import url("./reset.css");\n:root + .leak { color: red; }\n  .keep { color: blue; }\n', 'ext:guard'),
    ` /* c */ @import url("./reset.css");@layer plugin-ui {\n\n\n  ${guardScope} .keep, ${guardScope}.keep { color: blue; }\n\n}`,
  )
  assert.equal(
    scopePluginCss(':root + .leak { } @import url(x); .keep { color: blue; }', 'ext:guard'),
    `@layer plugin-ui {\n @import url(x); ${guardScope} .keep, ${guardScope}.keep { color: blue; }\n}`,
  )
})
