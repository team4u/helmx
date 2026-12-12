import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, describe, test } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as React from 'react'
import { useContext } from 'react'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import { compilePluginClientModule } from '@helmx/plugin-build'
import { ToolActivityContext } from '@helmx/plugin-client'
import * as SDK from '@helmx/plugin-client'
import { ToolActivityProvider } from '../src/conversation/ToolActivityProvider.js'
import { PluginUiView } from '../src/ui/PluginUiView.js'
import { ConversationTimeline } from '../src/conversation/ConversationTimeline.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { mountDomRoot, resetHappyDom } from './helpers/dom-harness.js'
import { stubFetch } from './helpers/fetch-stub.js'
import { makeConversation } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'

const e = React.createElement

describe('tool-activity', () => {
  let dir = ''
  let compiled: Record<string, unknown> = {}
  let restoreFetch: (() => void) | undefined

  beforeAll(async () => {
    mountSharedPluginNamespaces({ realHooks: true })
    dir = await mkdtemp(join(tmpdir(), 'helmx-tool-activity-'))
    await writeFile(join(dir, 'client.tsx'), `
      import { useToolActivity, usePluginDoc } from '@helmx/plugin-client'
      export const sharedHook = useToolActivity
      export function Reporter(props) {
        useToolActivity(props.callId, props.active)
        if (props.crash) throw new Error('预期的 reporter 渲染失败')
        return <div data-reporter={props.label}>普通后台活动</div>
      }
      export function Quiet() { return <div>没有后台活动</div> }
      export function ToolPanel(props) {
        const activity = usePluginDoc('activity')
        useToolActivity(props.callId, activity?.[props.callId] === true)
        return <div>普通插件工具</div>
      }
    `)
    const { code } = await compilePluginClientModule('sample:background', dir, 'client.tsx', join(dir, 'cache'))
    compiled = (await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)) as Record<
      string,
      unknown
    >
  })

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  afterEach(() => {
    restoreFetch?.()
    restoreFetch = undefined
    resetPluginClientCache()
    resetHappyDom()
  })

  function seed() {
    seedPluginClientModule('sample:background', 'client.tsx', compiled)
    seedPluginClientModule('sample:other', 'client.tsx', compiled)
    seedPluginClientModule('sample:background', 'other.tsx', compiled)
    restoreFetch = stubFetch(async () => new Response('', { headers: { 'x-helmx-client-hash': 'seeded' } }))
  }

  const view = (
    props: Record<string, unknown>,
    key: string,
    exportName = 'Reporter',
    pluginId = 'sample:background',
    module = 'client.tsx',
  ) => e(PluginUiView, { key, pluginId, spec: { client: { module, export: exportName } }, slotProps: props })

  async function mount() {
    const mounted = await mountDomRoot(e(React.Fragment))
    return {
      host: mounted.host,
      render: (content: React.ReactNode, store: HelmxExternalStore = makeTestStore()) =>
        mounted.rerender(e(HostStoreProviders, { value: store }, content)),
      close: mounted.unmount,
    }
  }

  function Probe() {
    const registry = useContext(ToolActivityContext)
    return e('output', { 'data-active': true }, [...(registry?.activeToolCallIds ?? [])].sort().join(','))
  }

  test('共享 SDK 与真实产物持有同一个 useToolActivity；StrictMode 下同 callId 的多个来源独立释放', async () => {
    seed()
    assert.equal(compiled.sharedHook, SDK.useToolActivity)
    const ui = await mount()
    const render = (first: boolean, second: boolean, active = true, callId: string | undefined = 'same') =>
      ui.render(
        e(
          React.StrictMode,
          null,
          e(
            ToolActivityProvider,
            null,
            e(Probe),
            first ? view({ callId, active, label: 'a' }, 'a') : null,
            second ? view({ callId, active, label: 'b' }, 'b') : null,
          ),
        ),
      )
    try {
      await render(true, true)
      assert.equal(ui.host.querySelector('output')?.textContent, 'same')
      await ui.render(
        e(
          React.StrictMode,
          null,
          e(
            ToolActivityProvider,
            null,
            e(Probe),
            view({ callId: 'same', active: false, label: 'a' }, 'a'),
            view({ callId: 'same', active: true, label: 'b' }, 'b'),
          ),
        ),
      )
      assert.equal(ui.host.querySelector('output')?.textContent, 'same')
      await render(true, true)
      await render(false, true)
      assert.equal(ui.host.querySelector('output')?.textContent, 'same')
      await render(false, true, true, 'new')
      assert.equal(ui.host.querySelector('output')?.textContent, 'new')
      await render(false, true, false, 'new')
      assert.equal(ui.host.querySelector('output')?.textContent, '')
      await ui.render(
        e(React.StrictMode, null, e(ToolActivityProvider, null, e(Probe), view({ active: true, label: 'b' }, 'b'))),
      )
      assert.equal(ui.host.querySelector('output')?.textContent, '')
      await render(false, true, true, 'new')
      await render(false, false)
      assert.equal(ui.host.querySelector('output')?.textContent, '')
    } finally {
      await ui.close()
    }
  })

  test('plugin/module/export 身份替换与 error boundary 卸载真实插件时均释放原登记', async () => {
    seed()
    const ui = await mount()
    const errors: unknown[][] = []
    const originalError = console.error
    console.error = (...args) => { errors.push(args) }
    const render = (node: React.ReactNode) => ui.render(e(ToolActivityProvider, null, e(Probe), node))
    try {
      for (const [exportName, pluginId, module] of [
        ['Quiet', 'sample:background', 'client.tsx'],
        ['Quiet', 'sample:other', 'client.tsx'],
        ['Quiet', 'sample:background', 'other.tsx'],
      ] as const) {
        await render(view({ callId: 'old', active: true }, 'slot'))
        assert.equal(ui.host.querySelector('output')?.textContent, 'old')
        await render(view({}, 'slot', exportName, pluginId, module))
        assert.equal(ui.host.querySelector('output')?.textContent, '')
      }
      await render(view({ callId: 'error', active: true }, 'slot'))
      assert.equal(ui.host.querySelector('output')?.textContent, 'error')
      await render(view({ callId: 'error', active: true, crash: true }, 'slot'))
      assert.equal(ui.host.querySelector('output')?.textContent, '')
      assert.match(ui.host.textContent!, /预期的 reporter 渲染失败/)
      assert.ok(errors.length > 0)
    } finally {
      console.error = originalError
      await ui.close()
    }
  })

  test('没有 timeline provider 的组件不登记全局活动，独立回合 Provider 互不干扰', async () => {
    seed()
    const ui = await mount()
    try {
      await ui.render(
        e(
          React.Fragment,
          null,
          view({ callId: 'same', active: true }, 'workbench'),
          e(
            ToolActivityProvider,
            null,
            e('section', { 'data-turn': 'first' }, e(Probe), view({ callId: 'same', active: true }, 'timeline')),
          ),
          e(ToolActivityProvider, null, e('section', { 'data-turn': 'second' }, e(Probe))),
        ),
      )
      assert.equal(ui.host.querySelector('[data-turn="first"] output')?.textContent, 'same')
      assert.equal(ui.host.querySelector('[data-turn="second"] output')?.textContent, '')
      await ui.render(
        e(
          React.Fragment,
          null,
          view({ callId: 'same', active: true }, 'workbench'),
          e(ToolActivityProvider, null, e(Probe)),
        ),
      )
      assert.equal(ui.host.querySelector('output')?.textContent, '')
    } finally {
      await ui.close()
    }
  })

  const conversation = makeConversation({
    id: 1,
    title: '通用插件活动',
    profileId: 'default',
    cwd: '/tmp',
    model: '',
    createdAt: 1,
    updatedAt: 2,
  })
  const toolViewContribution = {
    pluginId: 'sample:background',
    surface: 'tool.view',
    spec: {
      id: 'background',
      toolNames: ['background_job'],
      replaceRow: true,
      client: { module: 'client.tsx', export: 'ToolPanel' },
    },
  } as const

  const entries = (callId: string, start: number): ConversationEntry[] => [
    { id: String(start), kind: 'helmx.input', data: { text: '启动后台任务', origin: 'human' } },
    {
      id: String(start + 1),
      kind: 'pi.assistant',
      model: [{
        role: 'assistant',
        content: [{ type: 'toolCall', id: callId, name: 'background_job', arguments: {} }],
      }],
    },
    {
      id: String(start + 2),
      kind: 'pi.tool-result',
      model: [{
        role: 'toolResult',
        toolCallId: callId,
        toolName: 'background_job',
        content: [{ type: 'text', text: '已启动' }],
      }],
    },
    {
      id: String(start + 3),
      kind: 'pi.assistant',
      model: [{ role: 'assistant', content: [{ type: 'text', text: '已提交后台执行' }], stopReason: 'stop' }],
    },
  ]

  const REGENERATE_LABEL = '重新生成回复'
  function buttons(root: ParentNode): { copy: boolean; regenerate: boolean; fork: boolean } {
    const labels = [...root.querySelectorAll('.msg-hover-bar button')].map((el) => el.getAttribute('aria-label') ?? '')
    return {
      copy: labels.includes('复制'),
      regenerate: labels.includes(REGENERATE_LABEL),
      fork: labels.includes('从此处分叉新会话'),
    }
  }

  test('非 workflow 插件真实编译产物报告活动：后台活动期间保留复制/分叉、仅收起重新生成，终态/停用释放', async () => {
    seed()
    const ui = await mount()
    const timeline = e(ConversationTimeline, {
      conversation,
      detailEntries: [...entries('call-a', 1), ...entries('call-b', 5)],
      onRequestEdit: () => {},
    })
    const store = (activity: Record<string, boolean>, enabled = true) =>
      makeTestStore({
        conversations: [conversation],
        uiContributions: enabled ? [toolViewContribution] : [],
        locale: 'zh-CN',
        pluginDocs: { 'sample:background/activity': activity },
      })
    const turns = () => [...ui.host.querySelectorAll('.msg-ai-block')]
    try {
      await ui.render(timeline, store({ 'call-a': true, 'call-b': false }))
      assert.equal(ui.host.querySelectorAll('.helmx-timeline-row').length, 0)
      assert.deepEqual(buttons(turns()[0]!), { copy: true, regenerate: false, fork: true })
      assert.deepEqual(buttons(turns()[1]!), { copy: true, regenerate: true, fork: true })
      await ui.render(timeline, store({ 'call-a': false, 'call-b': true }))
      assert.deepEqual(buttons(turns()[0]!), { copy: true, regenerate: false, fork: true })
      assert.deepEqual(buttons(turns()[1]!), { copy: true, regenerate: false, fork: true })
      for (let n = 0; n < 5; n++) await ui.render(timeline, store({ 'call-a': false, 'call-b': true }))
      assert.deepEqual(buttons(turns()[1]!), { copy: true, regenerate: false, fork: true })
      await ui.render(timeline, store({ 'call-a': false, 'call-b': false }))
      assert.deepEqual(buttons(turns()[1]!), { copy: true, regenerate: true, fork: true })
      await ui.render(timeline, store({ 'call-a': true, 'call-b': true }))
      assert.deepEqual(buttons(turns()[0]!), { copy: true, regenerate: false, fork: true })
      assert.deepEqual(buttons(turns()[1]!), { copy: true, regenerate: false, fork: true })
      await ui.render(timeline, store({ 'call-a': true, 'call-b': true }, false))
      assert.deepEqual(buttons(turns()[1]!), { copy: true, regenerate: true, fork: true })
      await ui.render(timeline, store({ 'call-a': false, 'call-b': false }))
      assert.deepEqual(buttons(turns()[1]!), { copy: true, regenerate: true, fork: true })
    } finally {
      await ui.close()
    }
  })

  function timedEntries(callId: string, start: number, startedAt: number): ConversationEntry[] {
    const identity = { role: 'assistant', provider: 'sample', model: 'demo-model' }
    return [
      { id: String(start), kind: 'helmx.input', data: { text: '派发后台子代理', origin: 'human' } },
      {
        id: String(start + 1),
        kind: 'pi.assistant',
        model: [{
          ...identity,
          timestamp: startedAt,
          durationMs: 200,
          content: [{ type: 'toolCall', id: callId, name: 'background_job', arguments: {} }],
        }],
      },
      {
        id: String(start + 2),
        createdAt: startedAt + 400,
        kind: 'pi.tool-result',
        model: [{
          role: 'toolResult',
          toolCallId: callId,
          toolName: 'background_job',
          durationMs: 200,
          content: [{ type: 'text', text: '已返回后台句柄' }],
        }],
      },
      {
        id: String(start + 3),
        kind: 'pi.assistant',
        model: [{
          ...identity,
          timestamp: startedAt + 400,
          durationMs: 1_500,
          content: [{ type: 'text', text: '已派发后台子代理' }],
        }],
      },
    ]
  }

  test('已结算回合的后台活动只收起重新生成：页脚保留模型、时间、耗时、tooltip 与复制/分叉；生成中与阻塞时不渲染页脚', async () => {
    seed()
    const ui = await mount()
    const startedAt = Date.UTC(2025, 0, 15, 10, 0, 0)
    const detailEntries = timedEntries('call-bg', 1, startedAt)
    const render = (conv: ConversationSummary, activity: Record<string, boolean>, live?: ConversationLive) =>
      ui.render(
        e(ConversationTimeline, {
          conversation: conv,
          detailEntries,
          ...(live !== undefined ? { live } : {}),
          onRequestEdit: () => {},
        }),
        makeTestStore({
          conversations: [conv],
          uiContributions: [toolViewContribution],
          locale: 'zh-CN',
          pluginDocs: { 'sample:background/activity': activity },
        }),
      )
    const footer = () => ui.host.querySelector('.msg-ai-block .msg-ai-footer')
    const hoverBar = () => ui.host.querySelector('.msg-ai-block .msg-hover-bar')
    const labels = () =>
      [...(hoverBar()?.querySelectorAll('button') ?? [])].map((el) => el.getAttribute('aria-label') ?? '')
    const titles = () =>
      [...(footer()?.querySelectorAll('.msg-time-meta[title]') ?? [])].map((el) => el.getAttribute('title') ?? '')
    try {
      await render(conversation, { 'call-bg': true })
      assert.ok(footer() !== null)
      assert.match(footer()!.textContent ?? '', /耗时 1\.9s/)
      assert.match(footer()!.textContent ?? '', /demo-model/)
      assert.ok(titles().some((title) => /^完成于 .+ · 耗时 1\.9s/.test(title)))
      assert.ok(titles().some((title) => title === '实际生成模型：sample/demo-model'))
      assert.deepEqual(labels(), ['复制', '从此处分叉新会话'])

      await render(conversation, { 'call-bg': false })
      assert.ok(footer() !== null)
      assert.deepEqual(labels(), ['复制', REGENERATE_LABEL, '从此处分叉新会话'])

      const live: ConversationLive = { conversationId: 1, text: '正在输出', tools: [], updatedAt: startedAt + 2_000 }
      await render({ ...conversation, status: 'working' }, { 'call-bg': true }, live)
      assert.ok(ui.host.querySelector('.msg-live-indicator') !== null)
      assert.ok(footer() === null)
      assert.ok(hoverBar() === null)

      await render({ ...conversation, status: 'blocked', pendingAskCount: 1 }, { 'call-bg': true })
      assert.ok(footer() === null)
      assert.ok(hoverBar() === null)
    } finally {
      await ui.close()
    }
  })
})
