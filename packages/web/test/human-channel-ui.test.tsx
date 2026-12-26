import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationEntry, ConversationLive, PluginSummary } from '@helmx/protocol'
import { ensureHappyDom, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import { HelmxExternalStoreContext, makeTestStore } from './helpers/store.js'
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import { parseHelmxInputData } from '../src/conversation/timeline-input.js'
import { TimelineHumanMessage } from '../src/conversation/TimelineHumanMessage.js'
import { PluginCard } from '../src/plugins/PluginCard.js'
import { PluginCapabilitiesCard } from '../src/plugins/plugin-detail/PluginCapabilitiesCard.js'

ensureHappyDom()
const e = React.createElement
const EMOJI_REGEX = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

afterEach(() => resetHappyDom())

test('parseHelmxInputData & buildTimelineItems preserve channel provenance on committed and queued inputs', () => {
  const valid = parseHelmxInputData({
    id: 'in-1', text: 'hello from wechat', origin: 'human',
    channel: { pluginId: 'ext:wechat', externalMessageId: 'wx-msg-1', externalThreadId: 'wx-chat-1', senderName: 'Alice' },
  })
  assert.deepEqual(valid?.channel, { pluginId: 'ext:wechat', externalMessageId: 'wx-msg-1', externalThreadId: 'wx-chat-1', senderName: 'Alice' })
  assert.equal(parseHelmxInputData({ text: 'hi', origin: 'human', channel: { pluginId: '   ', senderName: 'Alice' } })?.channel, undefined)

  const entries: ConversationEntry[] = [{
    id: 10, kind: 'helmx.input', createdAt: 1000,
    data: { id: 'in-committed', text: 'Committed channel message', origin: 'human', channel: { pluginId: 'ext:wechat', senderName: 'Bob' } },
  }]
  const live: ConversationLive = {
    conversationId: 1, text: '', tools: [], updatedAt: 2000,
    queuedInputs: [{ id: 'in-queued', submissionId: 55, text: 'Queued channel message', mode: 'followUp', origin: 'human', channel: { pluginId: 'ext:feishu', externalThreadId: 'oc_1' }, createdAt: 2000 }],
  }
  const items = buildTimelineItems(entries, { live })
  assert.equal(items.length, 2)
  assert.deepEqual(items[0]?.kind === 'human' ? items[0].channel : undefined, { pluginId: 'ext:wechat', senderName: 'Bob' })
  assert.ok(items[1]?.kind === 'human' && items[1].queuedMode === 'followUp')
  assert.deepEqual(items[1]?.kind === 'human' ? items[1].channel : undefined, { pluginId: 'ext:feishu', externalThreadId: 'oc_1' })
})

test('TimelineHumanMessage, PluginCard, and PluginCapabilitiesCard render humanChannel provenance & capabilities (0 Emoji)', async () => {
  const wechatPlugin: PluginSummary = {
    id: 'ext:wechat', name: { en: 'WeChat Bridge', 'zh-CN': '微信桥接' }, enabled: true, hooks: [], actions: [], tools: [],
    humanChannel: { label: { en: 'WeChat', 'zh-CN': '微信' }, icon: 'message-circle' },
  }
  const conv = makeConversation(1, { title: 'Test', cwd: '/repo', model: 'anthropic/claude-sonnet-4-5', thinkingLevel: 'medium' })
  const store = makeTestStore({ conversations: [conv], plugins: [wechatPlugin] })
  const handlers = { conversation: conv, onRequestEdit: () => {}, onForkFromHere: async () => {}, onWithdrawQueuedEdit: async () => {} }

  await withMountedRoot(
    e(HelmxExternalStoreContext.Provider, { value: store },
      e('div', null,
        e(TimelineHumanMessage, { ...handlers, item: { kind: 'human', key: 'h-known', entryId: 11, text: 'Known', origin: 'human', channel: { pluginId: 'ext:wechat', senderName: 'Alice' }, fallback: false } }),
        e(TimelineHumanMessage, { ...handlers, item: { kind: 'human', key: 'h-queued-unknown', queuedSubmissionId: 99, inputId: 'q-99', text: 'Queued', origin: 'human', queuedMode: 'steer', channel: { pluginId: 'ext:removed-channel' }, fallback: false } }),
      )),
    ({ host }) => {
      const rows = host.querySelectorAll('.msg-human-row')
      assert.equal(rows.length, 2)
      const knownTag = rows[0]!.querySelector('.msg-channel-tag')
      assert.ok(knownTag?.textContent?.includes('WeChat · Alice') && knownTag.getAttribute('title')?.includes('ext:wechat'))
      const queuedTag = rows[1]!.querySelector('.msg-channel-tag')
      assert.ok(queuedTag?.textContent?.includes('ext:removed-channel') && rows[1]!.querySelectorAll('.msg-origin-tag').length === 2)
      assert.doesNotMatch(host.innerHTML, EMOJI_REGEX)
    },
  )

  const disabledPlugin: PluginSummary = {
    id: 'ext:wechat-bridge', name: { en: 'WeChat Bridge', 'zh-CN': '微信桥接' }, enabled: false, status: 'disabled',
    hooks: ['turn_settled'], actions: [], tools: [],
    humanChannel: { label: { en: 'WeChat', 'zh-CN': '微信' }, icon: 'message-circle', description: { en: 'Relay messages with WeChat contacts', 'zh-CN': '转发微信联系人消息' } },
  }
  const cardHtml = renderToString(e(PluginCard, { plugin: disabledPlugin, selected: false, onSelect: () => {}, onToggle: () => {} }))
  assert.ok(/WeChat/.test(cardHtml) && /Human Channel|Interactive human channel/.test(cardHtml) && !EMOJI_REGEX.test(cardHtml))

  const capEn = renderToString(e(PluginCapabilitiesCard, { plugin: disabledPlugin, actions: null }))
  assert.ok(/Human Channel/.test(capEn) && /WeChat/.test(capEn) && /Relay messages with WeChat contacts/.test(capEn) && /Enabling this plugin authorizes it/.test(capEn) && !EMOJI_REGEX.test(capEn))

  const capZh = renderToString(e(HelmxExternalStoreContext.Provider, { value: makeTestStore({ locale: 'zh-CN' }) }, e(PluginCapabilitiesCard, { plugin: disabledPlugin, actions: null })))
  assert.ok(/人类交互渠道/.test(capZh) && /微信/.test(capZh) && /转发微信联系人消息/.test(capZh) && !EMOJI_REGEX.test(capZh))
})
