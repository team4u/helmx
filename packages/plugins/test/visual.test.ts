import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'vitest'
import { cardDocument, cardHeight } from '../src/visual/client/document.js'
import { VisualError } from '../src/visual/client/policy.js'
import { MAX_SOURCE, validateCard, type Format } from '../src/visual/client/sanitize.js'

function clean(code: string, language: Format = 'visual') {
  const card = validateCard({ code, language })
  assert.ok(!(card instanceof VisualError), card instanceof VisualError ? `${card.issue} ${card.detail}` : '')
  return card
}

function rejected(code: string, language: Format = 'visual') {
  assert.ok(validateCard({ code, language }) instanceof VisualError, code.slice(0, 120))
}

test('all complete examples validate and remain safe on a second parse', () => {
  for (const path of ['../src/visual/skill/SKILL.md', '../../../docs/plugins/visual.md']) {
    const markdown = readFileSync(new URL(path, import.meta.url), 'utf8')
    const found = new Set<string>()
    for (const [, language, code] of markdown.matchAll(/^```(svg|visual)\r?\n([\s\S]*?)^```/gm)) {
      if (language !== 'visual' && language !== 'svg') assert.fail()
      found.add(language)
      const card = clean(code!, language)
      assert.ok(card.title)
      assert.deepEqual(clean(card.markup, language), card)
    }
    assert.deepEqual(found, new Set(['visual', 'svg']))
  }
})

test('parser rebuilds text, attributes, responsive layout and SVG paints without interpreting entities as markup', () => {
  const card = clean(`<style>.k{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr))}
    @media(max-width:480px){.k>div{display:flex}}</style>
    <div class="k" title="&quot; onload=&quot;test"><div>&lt;script&gt; &amp; text</div></div>
    <svg viewBox="0 0 100 60"><defs><linearGradient id="wash"><stop stop-color="var(--accent)"/></linearGradient></defs>
    <path fill="url(#wash)" d="M0 0h10v10Z"/></svg>`)
  assert.match(card.markup, /title="&quot; onload=&quot;test"/)
  assert.match(card.markup, /&lt;script&gt; &amp; text/)
  assert.ok(card.markup.includes('url(#wash)') && card.markup.includes('display:flex'))
  assert.deepEqual(clean('<svg width="120px" height="30"><rect width="95%"/></svg>', 'svg').size, { width: 120, height: 30 })
})

test('blocks navigation, active content, resource loading and nested namespaces', () => {
  for (const code of [
    '<script>parent.hack()</script>', '<p OnClIck="f()">unsafe</p>', '<body onload="f()"><p>x</p></body>',
    '<a href="https://example.invalid">open</a>', '<base href="/">', '<link rel="prefetch" href="/">',
    '<meta http-equiv="refresh" content="0;url=/">', '<form><button formaction="/">post</button></form>',
    '<iframe srcdoc="<script>1</script>"></iframe>', '<object data="/"></object>', '<video poster="/"></video>',
    '<img srcset="/tracking">', '<p is="custom-element">hi</p>', '<div autofocus>hi</div>',
    '<div class="ok" class="overwritten"></div>', '<div><span>truncated', '<math><mtext><img src="/"></mtext></math>',
    '<template><img src="/"></template>', '<style>.x{color:red}</style>',
  ]) rejected(code)
  for (const child of [
    '<script>alert(1)</script>', '<image href="/"> </image>', '<foreignObject><p>Content</p></foreignObject>',
    '<use xlink:href="#x"/>', '<animate attributeName="href" to="/"/>', '<a href="javascript:f()"/>',
    '<path fill="url(&#104;ttps://example.invalid)"/>', '<rect stroke="url(data:text/plain,a)"/>',
    '<filter><feGaussianBlur stdDeviation="999"/></filter>', '<style>&lt;/style&gt;&lt;script&gt;</style>',
    '<desc><img src="/"></desc>', '<g onload="parent.f()"/>',
  ]) rejected(`<svg viewBox="0 0 20 20">${child}</svg>`, 'svg')
  for (const code of ['<div>x</div>', '<svg></svg>', '<svg viewBox="0 0 0 12"/>', '<svg viewBox="0 0 5 5"/><div>extra</div>']) rejected(code, 'svg')
})

test('CSS checks declarations, functions, escaped tokens and selector complexity', () => {
  for (const css of [
    '@import "https://example.invalid";', '@font-face{src:local(x)}', '@keyframes k{to{color:red}}',
    '.x:has(*){color:red}', 'div~div{opacity:.5}', '.x{color:red}</style><img src="/"><style>',
    'p{background:u/**/rl(//example.invalid)}', 'p{background:u\\72l(/)}', 'p{background:-webkit-image-set("/" 1x)}',
    'p{background:image-set("/" 1x)}', 'p{background:var(--x,url(/a))}', 'p{--x:url(//example.invalid)}',
    'p{--x:var(--y) var(--y)}', 'p{position:fixed}', 'p{filter:blur(30px)}', 'p{animation:k .1s infinite}',
    'p{width:expression(f())}', 'p{width:calc(100px / 0)}', 'p{background:paint(x)}', 'p{color:attr(data-x)}',
    'p{width:1e90px}', 'p{grid-template-columns:repeat(99999,1fr)}', 'p{grid-template-columns:repeat(auto-fit,minmax(0px,1fr))}',
  ]) rejected(`<style>${css}</style><p>x</p>`)
  rejected('<div style="background:&#117;rl(//example.invalid/x)">x</div>')
})

test('bounds input bytes, tree depth, node count, path data and CSS before rendering', () => {
  for (const code of [
    `<p>${'字'.repeat(MAX_SOURCE / 2)}</p>`, '<div>'.repeat(25) + '</div>'.repeat(25),
    '<span>a</span>'.repeat(640), `<svg viewBox="0 0 8 8"><path d="M${'1 '.repeat(5100)}"/></svg>`,
    `<div style="width:${'min('.repeat(100)}1px${')'.repeat(100)}">x</div>`,
  ]) rejected(code)
})

test('CSP matches only the fixed sizing script, expanded and downloaded documents contain no scripts', () => {
  const card = clean('<div>&lt;/style&gt;&lt;script&gt;not executable&lt;/script&gt;</div>')
  const inline = cardDocument(card, '', 'inline')
  const scripts = [...inline.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  assert.equal(scripts.length, 1)
  const digest = createHash('sha256').update(scripts[0]![1]!).digest('base64')
  assert.ok(inline.includes(`script-src 'sha256-${digest}';`))
  for (const directive of ['default-src', 'base-uri', 'connect-src', 'form-action', 'img-src', 'object-src', 'frame-src']) {
    assert.ok(inline.includes(`${directive} 'none'`))
  }
  for (const mode of ['expanded', 'export'] as const) {
    const html = cardDocument(card, '', mode)
    assert.ok(html.includes("script-src 'none'") && !html.includes('<script'))
  }
  const svg = cardDocument(clean('<svg viewBox="0 0 8 8"><text>A &amp; B</text></svg>', 'svg'), '', 'export')
  assert.ok(svg.startsWith('<svg ') && svg.includes('xmlns="http://www.w3.org/2000/svg"') && !svg.includes('<script'))
})

test('sizing rejects non-integers and foreign envelopes and clamps trusted measurements', () => {
  for (const value of [NaN, Infinity, -1, 0, 1.5, 100001, null, '110', { height: 110 }, [42]]) assert.equal(cardHeight(value), undefined)
  assert.equal(cardHeight(4), 32)
  assert.equal(cardHeight(197), 197)
  assert.equal(cardHeight(5000), 760)
})

test('disclosures and bounded, optional movement support single-variable aliases without exponential concatenation', () => {
  const card = clean('<details open><summary style="--ink:var(--accent);color:var(--ink)">Summary</summary><div style="animation:rise-in 230ms ease-out">Detail</div></details>')
  assert.match(card.markup, /<details open=/)
  assert.match(cardDocument(card, '', 'inline'), /prefers-reduced-motion/)
  rejected('<p style="animation:fade-in 500ms infinite">x</p>')
  rejected('<p style="--x:var(--y) var(--y)">x</p>')
})

test('preserves meaningful whitespace across both parsing passes and counts style contents', () => {
  const card = clean('<span>1</span> <span>2</span>&nbsp;<b>3</b><pre>\n\nbody</pre>')
  assert.equal(card.markup, '<span>1</span> <span>2</span>\u00a0<b>3</b><pre>\n\nbody</pre>')
  assert.deepEqual(clean(card.markup), card)
  rejected('<style>p{color:red}</style>' + '<br>'.repeat(1199))
  rejected('<div>'.repeat(23) + '<style>p{color:red}</style>' + '</div>'.repeat(23))
})

test('SVG export preserves structural selectors, presentation attributes and reduced motion', () => {
  const card = clean('<svg viewBox="0 0 12 8" color="red"><rect fill="currentColor"/><style>rect:nth-child(2){fill:blue}</style></svg>', 'svg')
  const exported = cardDocument(card, '', 'export')
  assert.equal(exported.split('<style>').length, 2)
  assert.ok(exported.indexOf('<rect') < exported.indexOf('<style>'))
  assert.ok(exported.includes(':root:not([color])') && exported.includes('prefers-reduced-motion:no-preference'))
  assert.ok(exported.includes('@keyframes rise-in'))
})
