import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'vitest'
import { cardDocument, cardHeight } from '../src/visual/client/document.js'
import { inspectHtmlPreview } from '../src/visual/html-preview.js'
import { limits, VisualError } from '../src/visual/policy.js'
import { validateVisual } from '../src/visual/validate.js'
import { MAX_SOURCE, validateCard, type Format } from '../src/visual/sanitize.js'

function clean(code: string, language: Format = 'visual') {
  const card = validateCard({ code, language })
  assert.ok(!(card instanceof VisualError), card instanceof VisualError ? `${card.issue} ${card.detail}` : '')
  return card
}

function rejected(code: string, language: Format = 'visual') {
  const error = validateCard({ code, language })
  assert.ok(error instanceof VisualError, code.slice(0, 120))
  const { ok, issues } = validateVisual({ code, language })
  assert.ok(!ok && error.hint && error.line && error.column)
  assert.deepEqual(issues[0], { severity: 'error', code: error.code, message: error.message, line: error.line, column: error.column, suggestion: error.hint })
  return error
}

test('all examples validate and static cards remain safe on a second parse', () => {
  for (const path of ['../src/visual/skill/SKILL.md', '../../../docs/plugins/visual.md']) {
    const markdown = readFileSync(new URL(path, import.meta.url), 'utf8')
    const found = new Set<string>()
    for (const [, language, code] of markdown.matchAll(/^```(svg|visual|html-preview)\r?\n([\s\S]*?)^```/gm)) {
      if (language === 'html-preview') {
        const demo = inspectHtmlPreview(code!)
        assert.ok(!(demo instanceof VisualError) && demo.title && demo.code === code)
        found.add(language)
        continue
      }
      if (language !== 'visual' && language !== 'svg') assert.fail()
      found.add(language)
      const card = clean(code!, language)
      assert.ok(card.title)
      assert.deepEqual(clean(card.markup, language), card)
    }
    assert.deepEqual(found, new Set(['visual', 'svg', 'html-preview']))
  }
})

test('HTML demos require a complete bounded document and preserve inline JS only in the explicit format', () => {
  const demo = '<!doctype html><html><head><title>A &amp; B</title></head><body><script>const x = "</html>"</script>Demo</body></html>'
  const code = demo.padEnd(MAX_SOURCE)
  assert.deepEqual(inspectHtmlPreview(code), { language: 'html-preview', title: 'A & B', code })
  rejected(demo)
  rejected(demo, 'svg')
  for (const bad of [' ', '<p>fragment</p>', '<html></html>', '<html><body><!--empty--></body></html>',
    demo.slice(0, -7), '<html><body><script>const x = "</html>"', demo + '```']) {
    const result = inspectHtmlPreview(bad)
    assert.ok(result instanceof VisualError && result.issue === 'syntax')
  }
  const oversized = inspectHtmlPreview(code.replace('Demo', '演示'))
  assert.ok(oversized instanceof VisualError && oversized.issue === 'size' && oversized.hint.includes('Artifact'))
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

test('a flow diagram preserves forward marker references, inline styles and reusable shapes in both formats', () => {
  const code = `<svg viewBox="0 0 360 140" aria-label="从采集到发布">
    <path d="M90 70H160" fill="none" stroke="var(--accent)" stroke-width="2" marker-end="url(#arrow)"/>
    <polyline points="180,70 240,70 270,70" stroke="currentColor" marker-start="url(#arrow)" marker-mid="url(#dot)" style="marker-end:url('#arrow')"/>
    <defs>
      <marker id="arrow" viewBox="0 0 10 10" markerWidth="7" markerHeight="7" refX="9" refY="5" orient="auto-start-reverse" markerUnits="strokeWidth">
        <path d="M0,0 L10,5 L0,10 Z" fill="var(--accent)"/>
      </marker>
      <marker id="dot" markerUnits="userSpaceOnUse" refX="3" refY="3" markerWidth="6" markerHeight="6" orient="auto"><circle cx="3" cy="3" r="3"/></marker>
      <g id="station"><rect width="70" height="36" rx="8" fill="var(--surface)"/></g>
    </defs>
    <use href="#station" x="15" y="52"/><use href="#station" x="275" y="52"/>
    <text x="34" y="75">采集</text><text x="293" y="75">发布</text>
  </svg>`
  for (const language of ['svg', 'visual'] as const) {
    const source = language === 'visual' ? `<figure>${code}</figure>` : code
    const card = clean(source, language)
    assert.ok(card.markup.includes('marker-end="url(#arrow)"') && card.markup.includes('refX="9"'))
    assert.ok(card.markup.includes('style="marker-end:url(#arrow)"') && card.markup.includes('href="#station"'))
    assert.deepEqual(clean(card.markup, language), card)
    const report = validateVisual({ language, code: source })
    assert.ok(report.ok)
    assert.equal(report.stats.references, 6)
    assert.equal(report.stats.bytes, Buffer.byteLength(source))
    assert.ok(report.stats.expandedCost > 6 && report.stats.nodes > 10)
  }
})

test('a clipped progress bar uses a local mask and a patterned fill with a gradient stroke', () => {
  const code = `<svg viewBox="0 0 300 30" aria-label="完成 80%"><defs>
    <clipPath id="round" clipPathUnits="userSpaceOnUse"><rect x="0" width="300" height="30" rx="15"/></clipPath>
    <pattern id="stripes" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <rect width="4" height="8" fill="var(--success)"/>
    </pattern>
    <mask id="partial" maskUnits="userSpaceOnUse" maskContentUnits="userSpaceOnUse"><rect width="240" height="30" fill="white"/></mask>
    <radialGradient id="rim"><stop stop-color="white"/></radialGradient>
  </defs><g clip-path="url(#round)"><rect width="300" height="30" mask="url(#partial)" fill="url(#stripes)" stroke="url(#rim)"/></g></svg>`
  const card = clean(code, 'svg')
  assert.deepEqual(clean(card.markup, 'svg'), card)
  assert.ok(cardDocument(card, '', 'export').includes('clip-path="url(#round)"'))
})

test('references resolve once within the nearest svg and cannot load resources or cross namespaces', () => {
  const wrap = (child: string) => `<svg viewBox="0 0 10 10">${child}</svg>`
  for (const child of [
    '<path marker-end="url(#missing)"/>', '<path fill="url(#missing)"/>', '<marker id="a"/><path stroke="url(#a)"/>',
    '<linearGradient id="a"/><line marker-end="url(#a)"/>', '<clipPath id="a"/><path mask="url(#a)"/>',
    '<mask id="a"/><path clip-path="url(#a)"/>', '<marker id="a"/><use href="#a"/>', '<path id="a"/><use xlink:href="#a"/>',
    '<path id="a"/><use href="other.svg#a"/>', '<use href="javascript:f()"/>', '<use href="data:image/svg+xml,a"/>',
    '<use href="//example.invalid#a"/>', '<use/>', '<path href="#a"/>', '<pattern href="#p" width="1" height="1"/>',
    '<path marker-end="url(https://example.invalid#a)"/>', '<line marker-start="url(&#47;&#47;example.invalid#a)"/>',
    '<rect style="mask:url(data:image/svg+xml,a)"/>', '<rect clip-path="url(//example.invalid)"/>', '<path filter="url(#x)"/>',
    '<marker id="a"/><line marker-end="url(#a) url(#a)"/>', '<marker id="a"/><line style="--a:url(#a);marker-end:var(--a)"/>',
    '<marker id="a"/><style>path{marker-end:url(#a)}</style>', '<path id="a"/><g id="a"/>',
    '<path id="a"/><svg><use href="#a"/></svg>', '<marker id="m"/><g marker-end="url(#m)"><path/></g>',
    '<marker id="m"/><rect marker-end="url(#m)"/>', '<marker id="m"/><line marker-end="url(#m)"><path/></line>',
    '<pattern id="p" width="8" height="8"/><g fill="url(#p)"><svg><rect/></svg></g>', '<marker id="a" markerWidth="999"/>', '<marker orient="url(#x)"/>',
    '<pattern width=".00001" height="1"/>', '<pattern patternUnits="userSpaceOnUse" width=".01" height="1"/>',
    '<mask maskUnits="invalid"/>', '<marker refX="1" onload="f()"/>', '<clipPath><script>f()</script></clipPath>',
  ]) rejected(wrap(child), 'svg')
  rejected(wrap('<path id="a"/>') + wrap('<use href="#a"/>'))
  rejected('<div id="a"></div>' + wrap('<path id="a"/><use href="#a"/>'))
  rejected('<div style="fill:url(#a)"></div>' + wrap('<linearGradient id="a"/>'))
})

test('references cannot recurse, chain through presentation attributes or amplify a large target', () => {
  for (const child of [
    '<use id="a" href="#a"/>', '<g id="a"><use href="#a"/></g>',
    '<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g>',
    '<g id="a"><use href="#b"/><use href="#b"/></g><rect id="b"/><use href="#a"/>',
    '<marker id="m"><path style="marker-end:url(#m)"/></marker>',
    '<pattern id="p" width="8" height="8"><rect fill="url(#p)"/></pattern>',
    '<g fill="url(#p)"><pattern id="p" width="1" height="1"><rect/></pattern></g>',
    '<clipPath id="c"><path mask="url(#m)"/></clipPath><mask id="m"><path clip-path="url(#c)"/></mask>',
    `<rect id="r"/>${'<use href="#r"/>'.repeat(limits.references + 1)}`,
    `<g id="many">${'<circle/>'.repeat(100)}</g>${'<use href="#many"/>'.repeat(90)}`,
    `<pattern id="tile" width="8" height="8">${'<path d="M0 0 L8 8"/>'.repeat(10)}</pattern><g fill="url(#tile)">${'<rect/>'.repeat(100)}</g>`,
    `<marker id="m"><path d="M0 0 L1 1 Z"/></marker><path marker-mid="url(#m)" points="0,0" d="M0 0${'H1'.repeat(500)}"/>`,
    `<marker id="m"><path d="M0 0 L1 1 Z"/></marker><polyline marker-mid="url(#m)" points="${'1,1 '.repeat(200)}"/>`,
  ]) rejected(`<svg viewBox="0 0 10 10">${child}</svg>`, 'svg')
})

test('diagnostics point into the original fragment, including CRLF stylesheets and decoded attributes', () => {
  for (const [source, token, category] of [
    ['<section>\n  <script>bad()</script>\n</section>', '<script>', 'element'],
    ['<section>\n  <p title="字" onclick="f()">x</p></section>', 'onclick', 'attribute'],
    ['<style>\r\n.x {color:red;\r\n    filter:blur(10px)}\r\n</style><p>x</p>', 'filter', 'css'],
    ['<p style="font-family:&quot;abc&quot;; filter:blur(1px)">x</p>', 'filter', 'css'],
    ['<div style="color:blue;\n  position:fixed">text</div>', 'position', 'css'],
    ['<svg\n viewBox="0 0 0 1"/>', 'viewBox', 'svg'],
    ['<svg viewBox="0 0 10 10">\n  <line marker-end="url(#x)"/></svg>', 'marker-end', 'svg_reference'],
    ['<svg viewBox="0 0 10 10">\n  <path style="fill:url(#x)"/></svg>', 'url', 'svg_reference'],
    ['<div>ok</div>\n  <p>incomplete', '<p>', 'syntax'],
    [`<p>${'x'.repeat(MAX_SOURCE - 4)}\ny</p>`, 'y', 'size'],
  ] as const) {
    const error = rejected(source)
    const before = source.slice(0, source.indexOf(token)).split(/\r?\n/)
    assert.equal(error.line, before.length, source)
    assert.equal(error.column, before.at(-1)!.length + 1, source)
    assert.equal(error.code, category, source)
  }
})

test('grid positions remain bounded and marker paints cannot inherit an uncounted resource', () => {
  clean('<div style="display:grid;grid-template-columns:minmax(0,1fr) 2fr"><p style="grid-column:1 / -1;width:min(100%,40rem)">ok</p></div>')
  for (const rule of ['grid-column:min(64 * 64 * 64)', 'grid-row-end:calc(64 + 64)', 'grid-area:var(--row)',
    'grid-column-start:clamp(1,64 + 64,64)', 'width:max(1px,4096px * 4096)', 'width:clamp(1px,64px / 0,100px)']) {
    rejected(`<div style="${rule}">bad</div>`)
  }
  for (const paint of ['fill="context-stroke"', 'style="fill:CONTEXT-fill"', 'style="--ink:context-stroke;fill:var(--ink)"']) {
    rejected(`<svg viewBox="0 0 32 32"><marker id="m"><path ${paint} d="M0 0L1 1Z"/></marker><path d="M0 0L10 10" marker-end="url(#m)"/></svg>`, 'svg')
  }
})
