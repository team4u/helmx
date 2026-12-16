/**
 * 历史消息编辑态（编辑并重发）纯函数与 SSR 行为测试。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationEntry } from '@helmx/protocol'
import {
  attachmentsOfEditTarget,
  draftVersionOf,
  isHistoricalEdit,
  sameDraftVersion,
  shouldRestoreEditOnFailure,
  type PendingAttachment,
} from '../src/conversation/composer-model.js'
import { makeConversation } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

;(globalThis as Record<string, unknown>).React = React
const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')

const att = (id: string, name: string, size = 100): PendingAttachment => ({ artifactId: id, name, size, mimeType: 'image/png' })

test('attachmentsOfEditTarget, isHistoricalEdit, draftVersionOf/sameDraftVersion, and shouldRestoreEditOnFailure', () => {
  assert.deepEqual(
    attachmentsOfEditTarget({ text: '带图的问题', entryId: 7, attachments: [{ id: 'a1', name: '截图.png', mimeType: 'image/png', size: 2048 }] }),
    [att('a1', '截图.png', 2048)],
  )
  assert.deepEqual(attachmentsOfEditTarget({ text: '撤回的排队消息' }), [])
  assert.deepEqual(attachmentsOfEditTarget({ text: '无附件历史', entryId: 9 }), [])
  assert.deepEqual(attachmentsOfEditTarget({ text: 'x', attachments: [] }), [])

  assert.deepEqual([isHistoricalEdit({ text: 'x', entryId: 5 }), isHistoricalEdit({ text: 'x' }), isHistoricalEdit({ text: 'x', attachments: [] })], [true, false, false])

  const base = draftVersionOf('文本', 5, [att('a1', '图')])
  assert.equal(sameDraftVersion(base, draftVersionOf('文本', 5, [att('a1', '图')])), true)
  for (const diff of [
    draftVersionOf('新文本', 5, [att('a1', '图')]),
    draftVersionOf('文本', null, [att('a1', '图')]),
    draftVersionOf('文本', 6, [att('a1', '图')]),
    draftVersionOf('文本', 5, [att('a1', '图'), att('a2', '图2')]),
    draftVersionOf('文本', 5, []),
  ]) assert.equal(sameDraftVersion(base, diff), false)
  assert.equal(sameDraftVersion(draftVersionOf('t', null, [att('a1', 'x'), att('a2', 'y')]), draftVersionOf('t', null, [att('a2', 'y'), att('a1', 'x')])), false)

  const expected = draftVersionOf('', null, [att('a1', '图')])
  assert.equal(shouldRestoreEditOnFailure(draftVersionOf('', null, [att('a1', '图')]), expected), true)
  for (const mutated of [
    draftVersionOf('新输入', null, [att('a1', '图')]),
    draftVersionOf('', 9, [att('a1', '图')]),
    draftVersionOf('', null, []),
    draftVersionOf('', null, [att('a1', '图'), att('a2', 'y')]),
  ]) assert.equal(shouldRestoreEditOnFailure(mutated, expected), false)
})

test('SSR 行为：human/agent/trigger 历史消息都只渲染单个「更多」入口，编辑/复制收进菜单不再内联', () => {
  const entries: ConversationEntry[] = [
    { id: '1', kind: 'helmx.input', data: { text: '人类提问', origin: 'human' } },
    { id: '2', kind: 'helmx.input', data: { text: 'Worker 已完成', origin: 'agent' } },
    { id: '3', kind: 'helmx.input', data: { text: 'cron 触发', origin: 'trigger' } },
  ]
  const conversation = makeConversation(1, { title: '测试会话', cwd: '/tmp', model: 'faux/faux-1', thinkingLevel: 'off', createdAt: 1, updatedAt: 1 })
  const store = makeTestStore({ conversations: [conversation], conversationDetails: { 1: { ...conversation, entries } } })
  const html = renderToString(React.createElement(HostStoreProviders, { value: store }, React.createElement(ConversationTimeline, { conversation, detailEntries: entries, onRequestEdit: () => {} })))
  assert.ok(/人类提问/.test(html) && /From agent report/.test(html) && /From trigger/.test(html))
  // 页脚降噪：三种来源都只保留一个「消息操作」入口；编辑并重发与复制只在菜单内（human 才有编辑，见 timeline-message-footer.test）。
  assert.equal([...html.matchAll(/aria-label="Message actions"/g)].length, 3)
  assert.doesNotMatch(html, /title="Edit and resend"|title="Copy"/)
})
