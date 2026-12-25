import assert from 'node:assert/strict'
import { test } from 'vitest'
import { parseFragment } from 'parse5'
import { inspectDrawing } from '../src/visual/layout.js'

const diagram = (fill: number, transform = '') => parseFragment(`<svg viewBox="0 0 560 236">
  <g><rect x="96" y="152" width="340" height="14"/></g>
  <rect x="96" y="152" width="${fill}" height="14" ${transform}/>
  <g font-size="11"><text x="446" y="164">68.1%</text></g>
</svg>`, { sourceCodeLocationInfo: true })

test('a 360-unit calculation on a 340-unit track is reported at the fill, not mistaken for a validation error', () => {
  const { minWidth, warnings } = inspectDrawing(diagram(245.1), 'svg')
  assert.equal(minWidth, 611)
  assert.deepEqual(warnings.map(i => [i.code, i.severity, i.line]), [['small_text', 'warning', 4], ['bar_ratio', 'warning', 3]])
  assert.match(warnings[0]!.message, /5\.5px/)
  assert.match(warnings[1]!.message, /72\.09%.*68\.1%/)
  assert.match(warnings[1]!.suggestion, /231\.54/)
  for (const sample of [diagram(231.5), diagram(232), diagram(245.1, 'transform="translate(0 20)"')]) {
    assert.deepEqual(inspectDrawing(sample, 'svg').warnings.map(i => i.code), ['small_text'])
  }
})

test('responsive HTML and captions stay independent from standalone drawing width', () => {
  assert.deepEqual(inspectDrawing(parseFragment('<div style="width:600px;max-width:100%">text</div>'), 'visual'), { warnings: [] })
  assert.deepEqual(inspectDrawing(parseFragment('<div style="min-width:650px">x</div>'), 'visual').warnings.map(w => w.code), ['fixed_width'])
  assert.equal(inspectDrawing(diagram(245.1), 'visual').minWidth, undefined)
})

test('interactive progress rejects contradictory data and tolerates floating-point summation', async () => {
  const { inspectProgram } = await import('../src/openui/program.js')
  const inspect = (value: number, a: number) => inspectProgram(`root = Card([Progress(${value},1,{segments:[{value:${a}},{value:0.2}]})])`)
  assert.ok(inspect(0.3, 0.1).ok)
  assert.ok(!inspect(0.1, -0.1).ok)
  assert.match(inspect(0.8, 0.1).issues[0]!.message, /sum/)
})

test('multi-row chart checks each label against its own track and accepts one-decimal rounding', () => {
  const labels = [41.7, 4.0, 68.1, 6.1]
  const chart = (widths: number[]) => parseFragment(`<svg viewBox="0 0 480 168" font-size="22">
${labels.map((percent, i) => `<g><rect x="60" y="${13 + i * 40}" width="340" height="14"/><rect x="60" y="${13 + i * 40}" width="${widths[i]}" height="14"/><text x="411" y="${25 + i * 40}">${percent.toFixed(1)}%</text></g>`).join('\n')}
</svg>`, { sourceCodeLocationInfo: true })
  const warnings = inspectDrawing(chart([150.2, 14.3, 245.1, 22.1]), 'svg').warnings
  assert.deepEqual(warnings.map(({ code, line }) => [code, line]), [2, 3, 4, 5].map(line => ['bar_ratio', line]))
  assert.deepEqual(inspectDrawing(chart(labels.map(percent => Math.round(percent * 34) / 10)), 'svg').warnings, [])
})
