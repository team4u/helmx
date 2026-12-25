import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { test } from 'vitest'
import { PresentedCard } from '@helmx/plugin-client'
import { ensureHappyDom } from '@helmx/test-kit/dom'
import type { MarkdownCodeBlockProps, ToolViewProps } from '@helmx/protocol/browser'
import { cardMeasurement } from '../src/visual/client/document.ts'

const code = 'root = Card([Text("hello")])\n'
const receipt = { language: 'ui', accepted: true }
const direct = { language: 'ui', code }
const call: ToolViewProps = { callId: 'a', conversationId: 12, toolName: 'present_ui', input: direct, status: 'done', presentationMeta: receipt }

test('answer renderer uses verbatim arguments on completed direct or wrapped calls only', () => {
  ensureHappyDom()
  const seen: MarkdownCodeBlockProps[] = []
  const render = (props: MarkdownCodeBlockProps) => { seen.push(props); return <div>checked</div> }
  const view = (props: Partial<ToolViewProps>) => renderToStaticMarkup(<PresentedCard call={{ ...call, ...props }} languages={['ui']} render={render} />)
  for (const rejected of [
    { isError: true }, { status: 'running' as const }, { presentationMeta: undefined, result: 'oops' },
    { presentationMeta: { ...receipt, accepted: false } }, { presentationMeta: { ...receipt, language: 'svg' } },
    { input: { _truncated: true } }, { input: undefined }, { input: { language: 'svg', code }, presentationMeta: { language: 'svg', accepted: true } },
  ]) assert.ok(!view(rejected).includes('checked'))
  assert.equal(seen.length, 0)
  assert.match(view({}), /checked/)
  assert.match(view({ input: { input: direct }, presentationMeta: undefined, result: JSON.stringify(receipt) }), /checked/)
  assert.deepEqual(seen.map(({ language, code, conversationId }) => ({ language, code, conversationId })), Array(2).fill({ ...direct, conversationId: 12 }))
})

test('only bounded numeric measurements leave a visual preview', () => {
  const reading = { width: 280, height: 760, smallText: 10, collisions: 1, overflow: 30 }
  assert.deepEqual(cardMeasurement({ ...reading, other: 'ignored' }), reading)
  for (const invalid of [null, '280', { ...reading, width: 0 }, { ...reading, collisions: 800 }, { ...reading, smallText: 1.1 }, { ...reading, height: Infinity }, { ...reading, overflow: -1 }])
    assert.equal(cardMeasurement(invalid), undefined)
})
