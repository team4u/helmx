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
  isHistoricalEdit,
  type PendingAttachment,
} from '../src/conversation/composer-model.js'
import { EMPTY_DRAFT, sameComposerDraft, type ComposerDraft } from '../src/conversation/composer-editor.js'
import { makeConversation } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

;(globalThis as Record<string, unknown>).React = React
const { TimelineFixture: ConversationTimeline } = await import('./helpers/timeline-fixture.js')

const att = (id: string, name: string, size = 100): PendingAttachment => ({ artifactId: id, name, size, mimeType: 'image/png' })

test('historical edits retain their target and ordered attachments', () => {
  assert.deepEqual(
    attachmentsOfEditTarget({ text: '带图的问题', entryId: 7, attachments: [{ id: 'a1', name: '截图.png', mimeType: 'image/png', size: 2048 }] }),
    [att('a1', '截图.png', 2048)],
  )
  assert.deepEqual(attachmentsOfEditTarget({ text: '撤回的排队消息' }), [])
  assert.deepEqual(attachmentsOfEditTarget({ text: '无附件历史', entryId: 9 }), [])
  assert.deepEqual(attachmentsOfEditTarget({ text: 'x', attachments: [] }), [])

  assert.deepEqual([isHistoricalEdit({ text: 'x', entryId: 5 }), isHistoricalEdit({ text: 'x' }), isHistoricalEdit({ text: 'x', attachments: [] })], [true, false, false])

  const base: ComposerDraft = { ...EMPTY_DRAFT, text: '文本', editingEntryId: 5, attachments: [att('a1', '图'), att('a2', '图2')] }
  assert.ok(sameComposerDraft(base, { ...base, attachments: [att('a1', '新标题'), att('a2', '图2')] }))
  for (const change of [
    { text: '新文本' }, { editingEntryId: null }, { editingEntryId: 6 }, { attachments: [] },
    { attachments: [att('a1', '图')] }, { attachments: [...base.attachments].reverse() },
    { references: [{ provider: 'files', kind: 'document', id: 'a', label: 'a' }] }, { modelOverride: { model: 'provider/model' } },
    { personalAssistant: true }, { groups: [{ pluginId: 'test', id: 'b' }] },
    { commandOwner: { pluginId: 'test', id: 'ping', slash: 'ping' } },
    { templateSession: { template: '{{slot}}', values: { slot: '文本' } } },
  ] satisfies Partial<ComposerDraft>[]) assert.equal(sameComposerDraft(base, { ...base, ...change }), false)
})

test('SSR 仅人类消息直接展示复制、分叉和编辑，外部消息使用详情行', () => {
  const entries: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { text: '人类提问', origin: 'human' } },
    { id: 2, kind: 'helmx.input', data: { text: 'Worker 已完成', origin: 'agent' } },
    { id: 3, kind: 'helmx.input', data: { text: 'cron 触发', origin: 'trigger' } },
  ]
  const conversation = makeConversation(1, { title: '测试会话', cwd: '/tmp', model: 'faux/faux-1', thinkingLevel: 'off', createdAt: 1, updatedAt: 1 })
  const store = makeTestStore({ conversations: [conversation], conversationDetails: { 1: { ...conversation, entries } } })
  const html = renderToString(React.createElement(HostStoreProviders, { value: store }, React.createElement(ConversationTimeline, { conversation, detailEntries: entries, onRequestEdit: () => {} })))
  assert.ok(/人类提问/.test(html) && /Agent message/.test(html) && /Trigger/.test(html))
  assert.equal([...html.matchAll(/aria-haspopup="dialog"/g)].length, 2)
  assert.equal([...html.matchAll(/aria-label="Copy"/g)].length, 1)
  assert.equal([...html.matchAll(/aria-label="Fork a new conversation from this message"/g)].length, 1)
  assert.equal([...html.matchAll(/aria-label="Edit and resend"/g)].length, 1)
})
