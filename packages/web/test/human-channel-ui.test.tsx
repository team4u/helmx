/**
 * Web UI unit tests for Human Channel provenance (`input.channel` -> timeline & queued pills)
 * and Plugin Center `humanChannel` capability surfacing (PluginCard + PluginCapabilitiesCard).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import React, { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationEntry, ConversationLive, ConversationSummary, PluginSummary } from '@helmx/protocol'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'

ensureHappyDom()
const ReactDOMClient = await import('react-dom/client')
const e = React.createElement

const { buildTimelineItems, parseHelmxInputData } = await import('../src/conversation/timeline-model.js')
const { TimelineHumanMessage } = await import('../src/conversation/TimelineHumanMessage.js')
const { PluginCard } = await import('../src/plugins/PluginCard.js')
const { PluginCapabilitiesCard } = await import('../src/plugins/plugin-detail/PluginCapabilitiesCard.js')
const { HelmxExternalStoreContext, makeTestStore } = await import('./helpers/store.js')

const EMOJI_REGEX = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

afterEach(() => {
  resetHappyDom()
}, { timeout: 60_000 })

function makeSummary(over: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: 1,
    title: 'Test',
    profileId: 'assistant',
    cwd: '/repo',
    model: 'anthropic/claude-sonnet-4-5',
    thinkingLevel: 'medium',
    tags: [],
    status: 'idle',
    pendingAskCount: 0,
    unread: false,
    pinned: false,
    completionSeq: 0,
    stateChangeSeq: 1,
    lastEntryId: 0,
    runDurationMs: 0,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

test('parseHelmxInputData and buildTimelineItems preserve channel provenance on committed and queued inputs', { timeout: 60_000 }, () => {
  const valid = parseHelmxInputData({
    id: 'in-1',
    text: 'hello from wechat',
    origin: 'human',
    channel: {
      pluginId: 'ext:wechat',
      externalMessageId: 'wx-msg-1',
      externalThreadId: 'wx-chat-1',
      senderName: 'Alice',
    },
  })
  assert.deepEqual(valid?.channel, {
    pluginId: 'ext:wechat',
    externalMessageId: 'wx-msg-1',
    externalThreadId: 'wx-chat-1',
    senderName: 'Alice',
  })

  // Malformed channel (missing/blank pluginId) is dropped cleanly without crashing.
  const malformed = parseHelmxInputData({
    text: 'hi',
    origin: 'human',
    channel: { pluginId: '   ', senderName: 'Alice' },
  })
  assert.equal(malformed?.channel, undefined)

  const entries: ConversationEntry[] = [
    {
      id: '10',
      kind: 'helmx.input',
      data: {
        id: 'in-committed',
        text: 'Committed channel message',
        origin: 'human',
        channel: { pluginId: 'ext:wechat', senderName: 'Bob' },
      },
      createdAt: 1000,
    },
  ]
  const live: ConversationLive = {
    conversationId: 1,
    text: '',
    tools: [],
    queuedInputs: [
      {
        id: 'in-queued',
        submissionId: '55',
        text: 'Queued channel message',
        mode: 'followUp',
        origin: 'human',
        channel: { pluginId: 'ext:feishu', externalThreadId: 'oc_1' },
        createdAt: 2000,
      },
    ],
    updatedAt: 2000,
  }

  const items = buildTimelineItems(entries, { live })
  assert.equal(items.length, 2)
  assert.equal(items[0]?.kind, 'human')
  if (items[0]?.kind === 'human') {
    assert.deepEqual(items[0].channel, { pluginId: 'ext:wechat', senderName: 'Bob' })
  }
  assert.equal(items[1]?.kind, 'human')
  if (items[1]?.kind === 'human') {
    assert.equal(items[1].queuedMode, 'followUp')
    assert.deepEqual(items[1].channel, { pluginId: 'ext:feishu', externalThreadId: 'oc_1' })
  }
})

test('TimelineHumanMessage renders channel badge with known plugin label/sender, uninstalled fallback, and queued coexistence (0 Emoji)', { timeout: 60_000 }, async () => {
  const wechatPlugin: PluginSummary = {
    id: 'ext:wechat',
    name: { en: 'WeChat Bridge', 'zh-CN': '微信桥接' },
    enabled: true,
    hooks: [],
    actions: [],
    tools: [],
    humanChannel: {
      label: { en: 'WeChat', 'zh-CN': '微信' },
      icon: 'message-circle',
    },
  }
  const store = makeTestStore({
    conversations: [makeSummary()],
    plugins: [wechatPlugin],
  })

  const conv = makeSummary()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  await act(async () => {
    root.render(
      e(
        HelmxExternalStoreContext.Provider,
        { value: store },
        e(
          'div',
          null,
          e(TimelineHumanMessage, {
            item: {
              kind: 'human',
              key: 'h-known',
              entryId: '11',
              text: 'Known plugin channel message',
              origin: 'human',
              channel: { pluginId: 'ext:wechat', senderName: 'Alice' },
              fallback: false,
            },
            conversation: conv,
            onRequestEdit: () => {},
            onForkFromHere: async () => {},
            onWithdrawQueuedEdit: async () => {},
          }),
          e(TimelineHumanMessage, {
            item: {
              kind: 'human',
              key: 'h-queued-unknown',
              entryId: 'queued:99',
              inputId: 'q-99',
              text: 'Queued from uninstalled plugin',
              origin: 'human',
              queuedMode: 'steer',
              channel: { pluginId: 'ext:removed-channel' },
              fallback: false,
            },
            conversation: conv,
            onRequestEdit: () => {},
            onForkFromHere: async () => {},
            onWithdrawQueuedEdit: async () => {},
          }),
        ),
      ),
    )
  })

  const rows = container.querySelectorAll('.msg-human-row')
  assert.equal(rows.length, 2)

  // Row 1: known plugin resolves humanChannel.label + senderName
  const knownTag = rows[0]!.querySelector('.msg-channel-tag')
  assert.ok(knownTag !== null)
  assert.ok((knownTag.textContent ?? '').includes('WeChat · Alice'))
  assert.ok((knownTag.getAttribute('title') ?? '').includes('ext:wechat'))

  // Row 2: uninstalled plugin falls back to pluginId AND coexists with queuedMode badge
  const queuedChannelTag = rows[1]!.querySelector('.msg-channel-tag')
  assert.ok(queuedChannelTag !== null)
  assert.ok((queuedChannelTag.textContent ?? '').includes('ext:removed-channel'))
  const allOriginTags = rows[1]!.querySelectorAll('.msg-origin-tag')
  assert.equal(allOriginTags.length, 2)
  assert.doesNotMatch(container.innerHTML, EMOJI_REGEX)

  await act(async () => {
    root.unmount()
  })
})

test('PluginCard and PluginCapabilitiesCard surface humanChannel capability even while disabled (0 Emoji)', { timeout: 60_000 }, () => {
  const disabledChannelPlugin: PluginSummary = {
    id: 'ext:wechat-bridge',
    name: { en: 'WeChat Bridge', 'zh-CN': '微信桥接' },
    enabled: false,
    status: 'disabled',
    hooks: ['turn_settled'],
    actions: [],
    tools: [],
    humanChannel: {
      label: { en: 'WeChat', 'zh-CN': '微信' },
      icon: 'message-circle',
      description: { en: 'Relay messages with WeChat contacts', 'zh-CN': '转发微信联系人消息' },
    },
  }

  const cardHtml = renderToString(
    e(PluginCard, {
      plugin: disabledChannelPlugin,
      selected: false,
      onSelect: () => {},
      onToggle: () => {},
    }),
  )
  assert.match(cardHtml, /WeChat/)
  assert.match(cardHtml, /Human Channel|Interactive human channel/)
  assert.doesNotMatch(cardHtml, EMOJI_REGEX)

  const capHtmlEn = renderToString(
    e(PluginCapabilitiesCard, {
      plugin: disabledChannelPlugin,
      actions: null,
    }),
  )
  assert.match(capHtmlEn, /Human Channel/)
  assert.match(capHtmlEn, /WeChat/)
  assert.match(capHtmlEn, /Relay messages with WeChat contacts/)
  assert.match(capHtmlEn, /Enabling this plugin authorizes it/)
  assert.doesNotMatch(capHtmlEn, EMOJI_REGEX)

  // Verify zh-CN locale rendering inside HelmxExternalStoreContext.Provider
  const store = makeTestStore({ locale: 'zh-CN' })
  const capHtmlZh = renderToString(
    e(
      HelmxExternalStoreContext.Provider,
      { value: store },
      e(PluginCapabilitiesCard, {
        plugin: disabledChannelPlugin,
        actions: null,
      }),
    ),
  )
  assert.match(capHtmlZh, /人类交互渠道/)
  assert.match(capHtmlZh, /微信/)
  assert.match(capHtmlZh, /转发微信联系人消息/)
  assert.doesNotMatch(capHtmlZh, EMOJI_REGEX)
})
