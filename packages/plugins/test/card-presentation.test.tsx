import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, test, vi } from 'vitest'
import { PresentedCard } from '@helmx/plugin-client'
import { createReactDomHarness, resetHappyDom } from '@helmx/test-kit/dom'
import type { MarkdownCodeBlockProps, ToolViewProps } from '@helmx/protocol/browser'
import { cardMeasurement } from '../src/visual/client/document.ts'
import { validateVisual } from '../src/visual/validate.ts'
import { normalizeAcpToolCallSteps } from '../src/acp/tool-normalize.ts'
import { buildToolViewProps } from '../../web/src/conversation/timeline-model.js'

const dom = createReactDomHarness({ react: React, act: async fn => { await React.act(fn) }, loadCreateRoot: async () => createRoot })
afterEach(() => resetHappyDom())

function receiptFor({ code, language }: { language: string; code: string }) {
  return { language, accepted: true, inputSha256: createHash('sha256').update(JSON.stringify({ code, language })).digest('hex') }
}

test('answer renderer checks native metadata and wrapped JSON receipts before mounting any controls', async () => {
  const direct = { language: 'ui', code: 'root = Card([Text("原文")])\r\n' }
  const receipt = receiptFor(direct)
  const call: ToolViewProps = { callId: 'a', conversationId: 12, toolName: 'present_ui', input: direct, status: 'done', presentationMeta: receipt }
  const seen: MarkdownCodeBlockProps[] = []
  const render = (props: MarkdownCodeBlockProps) => { seen.push(props); return <div>checked</div> }
  const view = (props: Partial<ToolViewProps>) => <PresentedCard call={{ ...call, ...props }} languages={['ui']} render={render} />
  await dom.withMountedRoot(view({ status: 'running' }), async ({ container, rerender }) => {
    assert.match(container.textContent!, /Checking card/)
    for (const rejected of [
      { isError: true }, { presentationMeta: undefined, result: 'oops' }, { presentationMeta: { accepted: true, language: 'ui' } },
      { presentationMeta: { ...receipt, accepted: false }, result: receipt }, { presentationMeta: { ...receipt, language: 'svg' } },
      { input: { _truncated: true, input: direct } }, { input: { ...direct, _truncated: true } }, { input: undefined },
      { input: { ...direct, language: 'svg' }, presentationMeta: receiptFor({ ...direct, language: 'svg' }) },
    ]) {
      await rerender(view(rejected))
      assert.match(container.textContent!, /Card unavailable/)
    }
    assert.equal(seen.length, 0)
    await rerender(view({}))
    await dom.waitForCondition(() => container.textContent === 'checked')
    await rerender(view({ input: { ...direct, code: direct.code.replace('原文', '替换') } }))
    await dom.waitForCondition(() => container.textContent!.includes('Card unavailable'))
    await rerender(view({ toolName: 'run_action', input: { actionId: 'builtin:openui.present', input: direct }, presentationMeta: undefined, result: JSON.stringify(receipt) }))
    await dom.waitForCondition(() => container.textContent === 'checked')
    assert.deepEqual(seen.map(({ language, code, conversationId }) => ({ language, code, conversationId })), Array(2).fill({ ...direct, conversationId: 12 }))
  })
})

test('missing browser digest support leaves the card unavailable', async t => {
  const input = { language: 'ui', code: 'root = Card([Text("checked")])' }
  const call: ToolViewProps = { callId: 'a', conversationId: 12, toolName: 'present_ui', status: 'done', input, result: receiptFor(input) }
  vi.stubGlobal('crypto', {})
  t.onTestFinished(() => vi.unstubAllGlobals())
  await dom.withMountedRoot(<PresentedCard call={call} languages={['ui']} render={() => <div>checked</div>} />, async ({ container }) => {
    await dom.waitForCondition(() => container.textContent!.includes('Web Crypto'))
    assert.ok(!container.textContent!.includes('checked'))
  })
})

test('ACP direct and meta tools render the full source and reject even a syntactically valid clipped preview', async () => {
  const source = { language: 'visual' as const, code: '<p>first</p>'.padEnd(16381) + '<p>END</p>' }
  const clipped = { ...source, code: source.code.slice(0, 16381) + '...' }
  assert.ok(validateVisual(source).ok && validateVisual(clipped).ok)
  const text = JSON.stringify(receiptFor(source))
  const seen: string[] = []
  const render = ({ code }: MarkdownCodeBlockProps) => { seen.push(code); return <div>checked</div> }
  for (const [toolName, rawInput] of [
    ['mcp__helmx__present_visual', source],
    ['mcp__helmx__helmx_action', { actionId: 'builtin:visual.present', input: source }],
  ] as const) {
    const [step] = normalizeAcpToolCallSteps({
      toolCallId: 'a', toolName, status: 'completed', rawInput: JSON.stringify(rawInput),
      content: [{ type: 'text', text: 'accepted' }], rawOutput: { content: [{ type: 'text', text }] },
    }, { afterContentIndex: 0, redact: s => s })
    assert.ok(step)
    const call = buildToolViewProps({ key: 'a', ...step }, 12)
    const view = (input: unknown) => <PresentedCard call={{ ...call, input }} languages={['visual', 'svg']} render={render} />
    await dom.withMountedRoot(view(call.input), async ({ container, rerender }) => {
      await dom.waitForCondition(() => container.textContent === 'checked')
      await rerender(view('input' in rawInput ? { ...rawInput, input: clipped } : clipped))
      await dom.waitForCondition(() => container.textContent!.includes('Card unavailable'))
    })
  }
  assert.deepEqual(seen, [source.code, source.code])
})

test('only bounded numeric measurements leave a visual preview', () => {
  const reading = { width: 280, height: 760, smallText: 10, collisions: 1, overflow: 30 }
  assert.deepEqual(cardMeasurement({ ...reading, other: 'ignored' }), reading)
  for (const invalid of [null, '280', { ...reading, width: 0 }, { ...reading, collisions: 800 }, { ...reading, smallText: 1.1 }, { ...reading, height: Infinity }, { ...reading, overflow: -1 }])
    assert.equal(cardMeasurement(invalid), undefined)
})
