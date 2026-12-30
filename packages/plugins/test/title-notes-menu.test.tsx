import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { afterEach, test } from 'vitest'
import { createProxyMock, deferred, makeConversationSummary } from '@helmx/test-kit'
import { createReactDomHarness, ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import { PluginClientContext } from '@helmx/plugin-client'
import type { ConversationHeaderSlotProps, ConversationMenuItem, PluginClientContext as PluginContext } from '@helmx/protocol/browser'
import { ConversationCaptureMenuItem } from '../src/notes/client/ConversationCaptureMenuItem.tsx'
import { ConversationTitleMenuItem } from '../src/title/client/client.tsx'

ensureHappyDom()
const dom = createReactDomHarness({ react: React, act: fn => React.act(fn), loadCreateRoot: async () => (await import('react-dom/client')).createRoot })
afterEach(() => resetHappyDom())

for (const scenario of [
  {
    Header: ConversationCaptureMenuItem, pluginId: 'builtin:notes', action: 'capture_conversation', label: '沉淀到笔记',
    result: { title: '记录', path: 'inbox/log.md', target: 'screen:builtin:notes/library?path=inbox%2Flog.md' },
    success: ['已沉淀到笔记：记录 (inbox/log.md)', 'success', { view: 'screen:builtin:notes/library?path=inbox%2Flog.md&sourceConversationId=42' }],
  },
  {
    Header: ConversationTitleMenuItem, pluginId: 'builtin:title', action: 'generate', label: '整理会话标题',
    result: { title: '记录', changed: true }, success: ['已更新会话标题 · 记录', 'success'],
  },
]) {
  test(`${scenario.pluginId} contributes to the open conversation menu, locks while pending, and reports success and failure`, async () => {
    const { Header, pluginId, label, action, result, success } = scenario
    const request = deferred<unknown>()
    const calls: unknown[] = [], notices: unknown[][] = []
    const ctx = createProxyMock<PluginContext>({
      pluginId, locale: 'zh-CN', theme: 'dark', conversationId: 42,
      callAction: async (...args: Parameters<PluginContext['callAction']>) => {
        calls.push(args)
        if (calls.length > 1) throw new Error('model unavailable')
        return request.promise
      },
      notify: (...args: Parameters<PluginContext['notify']>) => notices.push(args),
    })
    let items: readonly ConversationMenuItem[] = []
    const registerMenuItems: ConversationHeaderSlotProps['registerMenuItems'] = next => {
      items = next
      return () => { items = [] }
    }
    const conversation = makeConversationSummary({ id: 42 })
    const render = (menuOpen: boolean) => <PluginClientContext.Provider value={ctx}>
      <Header conversation={conversation} isSplit mobile={false} menuOpen={menuOpen} registerMenuItems={registerMenuItems}/>
    </PluginClientContext.Provider>
    await dom.withMountedRoot(render(false), async ({ rerender }) => {
      assert.equal(items.length, 0)
      await rerender(render(true))
      assert.deepEqual(items.map(item => item.label), [label])
      const select = items[0]!.onSelect
      await React.act(async () => { select(); select() })
      assert.deepEqual(calls, [[action, { conversationId: 42 }, { conversationId: 42 }]])
      await rerender(render(false))
      assert.equal(items.length, 0)
      await rerender(render(true))
      assert.ok(items[0]?.disabled && items[0].icon === 'loader')
      await rerender(render(false))
      await React.act(async () => request.resolve(result))
      assert.deepEqual(notices, [success])
      await rerender(render(true))
      assert.ok(!items[0]?.disabled)
      await React.act(async () => items[0]!.onSelect())
      assert.equal(notices[1]?.[1], 'error')
      assert.match(String(notices[1]?.[0]), /model unavailable/)
      assert.ok(!items[0]?.disabled)
    })
    assert.equal(items.length, 0)
  })
}
