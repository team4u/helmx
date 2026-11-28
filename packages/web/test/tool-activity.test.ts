import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, test } from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as React from 'react'
import { act, useContext } from 'react'
import { createRoot } from 'react-dom/client'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import { compilePluginClientModule } from '@helmx/plugin-build'
import { ToolActivityProvider } from '../src/conversation/ToolActivityProvider.js'
import { ToolActivityContext } from '@helmx/plugin-client'
import { PluginUiView } from '../src/ui/PluginUiView.js'
import { ConversationTimeline } from '../src/conversation/ConversationTimeline.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { getBaselineFetch } from './helpers/dom-harness.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import * as SDK from '@helmx/plugin-client'

const e = React.createElement

describe('tool-activity', () => {
  let dir = ''
  let compiled: Record<string, unknown> = {}

  before(async () => {
    Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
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
    compiled = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`) as Record<string, unknown>
  }, { timeout: 60_000 })

  after(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  }, { timeout: 60_000 })

  afterEach(() => { globalThis.fetch = getBaselineFetch(); resetPluginClientCache() })

  function seed() {
    seedPluginClientModule('sample:background', 'client.tsx', compiled)
    seedPluginClientModule('sample:other', 'client.tsx', compiled)
    seedPluginClientModule('sample:background', 'other.tsx', compiled)
    globalThis.fetch = async () => new Response('', { headers: { 'x-helmx-client-hash': 'seeded' } })
  }
  function view(props: Record<string, unknown>, key: string, exportName = 'Reporter', pluginId = 'sample:background', module = 'client.tsx') {
    return e(PluginUiView, { key, pluginId, spec: { client: { module, export: exportName } }, slotProps: props })
  }
  function mount() {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    return {
      host,
      render: async (content: React.ReactNode, store: HelmxExternalStore = makeTestStore()) => {
        await act(async () => root.render(e(HostStoreProviders, { value: store }, content)))
      },
      close: async () => { await act(async () => root.unmount()); host.remove() },
    }
  }

  function Probe() {
    const registry = useContext(ToolActivityContext)
    return e('output', { 'data-active': true }, [...(registry?.activeToolCallIds ?? [])].sort().join(','))
  }

  test('共享 SDK 与真实产物持有同一个 useToolActivity；StrictMode 下同 callId 的多个来源独立释放', { timeout: 60_000 }, async () => {
    seed()
    assert.equal(compiled.sharedHook, SDK.useToolActivity)
    const ui = mount()
    const render = async (first: boolean, second: boolean, active = true, callId: string | undefined = 'same') => {
      await ui.render(e(React.StrictMode, null, e(ToolActivityProvider, null, e(Probe),
        first ? view({ callId, active, label: 'a' }, 'a') : null,
        second ? view({ callId, active, label: 'b' }, 'b') : null)))
    }
    try {
      await render(true, true)
      assert.equal(ui.host.querySelector('output')?.textContent, 'same')
      await ui.render(e(React.StrictMode, null, e(ToolActivityProvider, null, e(Probe),
        view({ callId: 'same', active: false, label: 'a' }, 'a'),
        view({ callId: 'same', active: true, label: 'b' }, 'b'))))
      assert.equal(ui.host.querySelector('output')?.textContent, 'same', '一个来源 active=false 不影响同 callId 的其他来源')
      await render(true, true)
      await render(false, true)
      assert.equal(ui.host.querySelector('output')?.textContent, 'same', '卸载一个来源不得释放另一个活跃来源')
      await render(false, true, true, 'new')
      assert.equal(ui.host.querySelector('output')?.textContent, 'new', 'callId 改变必须释放旧登记')
      await render(false, true, false, 'new')
      assert.equal(ui.host.querySelector('output')?.textContent, '', 'active=false 必须释放')
      await ui.render(e(React.StrictMode, null, e(ToolActivityProvider, null, e(Probe), view({ active: true, label: 'b' }, 'b'))))
      assert.equal(ui.host.querySelector('output')?.textContent, '', '没有 callId 不能创建可关联活动')
      await render(false, true, true, 'new')
      await render(false, false)
      assert.equal(ui.host.querySelector('output')?.textContent, '', '最后来源卸载后释放登记')
    } finally { await ui.close() }
  })

  test('plugin/module/export 身份替换与 error boundary 卸载真实插件时均释放原登记', { timeout: 60_000 }, async () => {
    seed()
    const ui = mount()
    const errors: unknown[][] = []
    const originalError = console.error
    console.error = (...args) => { errors.push(args) }
    const render = async (node: React.ReactNode) => { await ui.render(e(ToolActivityProvider, null, e(Probe), node)) }
    try {
      for (const [exportName, pluginId, module] of [
        ['Quiet', 'sample:background', 'client.tsx'],
        ['Quiet', 'sample:other', 'client.tsx'],
        ['Quiet', 'sample:background', 'other.tsx'],
      ] as const) {
        await render(view({ callId: 'old', active: true }, 'slot'))
        assert.equal(ui.host.querySelector('output')?.textContent, 'old')
        await render(view({}, 'slot', exportName, pluginId, module))
        assert.equal(ui.host.querySelector('output')?.textContent, '', '新身份不能继承旧来源')
      }
      await render(view({ callId: 'error', active: true }, 'slot'))
      assert.equal(ui.host.querySelector('output')?.textContent, 'error')
      await render(view({ callId: 'error', active: true, crash: true }, 'slot'))
      assert.equal(ui.host.querySelector('output')?.textContent, '')
      assert.match(ui.host.textContent!, /预期的 reporter 渲染失败/)
      assert.ok(errors.length > 0, '真实 React error boundary 应捕获组件异常')
    } finally { console.error = originalError; await ui.close() }
  })

  test('没有 timeline provider 的组件不登记全局活动，独立回合 Provider 互不干扰', { timeout: 60_000 }, async () => {
    seed()
    const ui = mount()
    try {
      await ui.render(e(React.Fragment, null,
        view({ callId: 'same', active: true }, 'workbench'),
        e(ToolActivityProvider, null, e('section', { 'data-turn': 'first' }, e(Probe), view({ callId: 'same', active: true }, 'timeline'))),
        e(ToolActivityProvider, null, e('section', { 'data-turn': 'second' }, e(Probe))),
      ))
      assert.equal(ui.host.querySelector('[data-turn="first"] output')?.textContent, 'same')
      assert.equal(ui.host.querySelector('[data-turn="second"] output')?.textContent, '')
      await ui.render(e(React.Fragment, null, view({ callId: 'same', active: true }, 'workbench'), e(ToolActivityProvider, null, e(Probe))))
      assert.equal(ui.host.querySelector('output')?.textContent, '', '工作台活动不能遗留到后续时间线 Provider')
    } finally { await ui.close() }
  })

  const conversation: ConversationSummary = {
    id: 1, title: '通用插件活动', profileId: 'default', tags: [], cwd: '/tmp', model: '', thinkingLevel: '', status: 'idle',
    stateChangeSeq: 1, completionSeq: 0, unread: false, pinned: false, pendingAskCount: 0, createdAt: 1, updatedAt: 2,
  }
  const toolViewContribution = { pluginId: 'sample:background', surface: 'tool.view', spec: {
    id: 'background', toolNames: ['background_job'], replaceRow: true, client: { module: 'client.tsx', export: 'ToolPanel' },
  } } as const
  function entries(callId: string, start: number): ConversationEntry[] {
    return [
      { id: String(start), kind: 'helmx.input', data: { text: '启动后台任务', origin: 'human' } },
      { id: String(start + 1), kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: callId, name: 'background_job', arguments: {} }] }] },
      { id: String(start + 2), kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: callId, toolName: 'background_job', content: [{ type: 'text', text: '已启动' }] }] },
      { id: String(start + 3), kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: '已提交后台执行' }], stopReason: 'stop' }] },
    ]
  }

  // 重新生成只挂在最新回合（ConversationTimeline 仅给 lastAssistantKey 传 onRegenerate），
  // 用固定 zh-CN 的本地化无障碍文案定位，避免依赖图标或 DOM 结构。
  const REGENERATE_LABEL = '重新生成回复'
  function buttons(root: ParentNode): { copy: boolean; regenerate: boolean; fork: boolean } {
    const labels = [...root.querySelectorAll('.msg-hover-bar button')].map((el) => el.getAttribute('aria-label') ?? '')
    return { copy: labels.includes('复制'), regenerate: labels.includes(REGENERATE_LABEL), fork: labels.includes('从此处分叉新会话') }
  }

  test('非 workflow 插件真实编译产物报告活动：后台活动期间保留复制/分叉、仅收起重新生成，重复 SSE 不循环，终态/停用释放', { timeout: 60_000 }, async () => {
    seed()
    const ui = mount()
    const timeline = e(ConversationTimeline, { conversation, detailEntries: [...entries('call-a', 1), ...entries('call-b', 5)], onRequestEdit: () => {} })
    const store = (activity: Record<string, boolean>, enabled = true) => makeTestStore({
      conversations: [conversation], uiContributions: enabled ? [toolViewContribution] : [], locale: 'zh-CN',
      pluginDocs: { 'sample:background/activity': activity },
    })
    const turns = () => [...ui.host.querySelectorAll('.msg-ai-block')]
    try {
      await ui.render(timeline, store({ 'call-a': true, 'call-b': false }))
      assert.equal(ui.host.querySelectorAll('div.trace-row').length, 0, 'replaceRow: true 接管后不得同时渲染宿主默认 div.trace-row')
      assert.deepEqual(buttons(turns()[0]!), { copy: true, regenerate: false, fork: true }, '非最新回合有后台活动：复制/分叉保留，且本来就没有重新生成')
      assert.deepEqual(buttons(turns()[1]!), { copy: true, regenerate: true, fork: true }, '最新回合无后台活动：三个操作齐全')
      await ui.render(timeline, store({ 'call-a': false, 'call-b': true }))
      assert.deepEqual(buttons(turns()[0]!), { copy: true, regenerate: false, fork: true }, '非最新回合活动释放后仍只有复制/分叉')
      assert.deepEqual(buttons(turns()[1]!), { copy: true, regenerate: false, fork: true }, '最新回合有后台活动：只收起重新生成，复制与分叉不受影响')
      for (let n = 0; n < 5; n++) await ui.render(timeline, store({ 'call-a': false, 'call-b': true }))
      assert.deepEqual(buttons(turns()[1]!), { copy: true, regenerate: false, fork: true }, '相同 SSE 业务值不应清掉或重复累积登记')
      await ui.render(timeline, store({ 'call-a': false, 'call-b': false }))
      assert.deepEqual(buttons(turns()[1]!), { copy: true, regenerate: true, fork: true }, '真实终态后重新生成恢复')
      await ui.render(timeline, store({ 'call-a': true, 'call-b': true }))
      assert.deepEqual(buttons(turns()[0]!), { copy: true, regenerate: false, fork: true }, '两回合均有活动：非最新回合仍只有复制/分叉')
      assert.deepEqual(buttons(turns()[1]!), { copy: true, regenerate: false, fork: true }, '两回合均有活动：最新回合仍只收起重新生成')
      await ui.render(timeline, store({ 'call-a': true, 'call-b': true }, false))
      assert.deepEqual(buttons(turns()[1]!), { copy: true, regenerate: true, fork: true }, '插件停用卸载 renderer 后必须释放活动')
      await ui.render(timeline, store({ 'call-a': false, 'call-b': false }))
      assert.deepEqual(buttons(turns()[1]!), { copy: true, regenerate: true, fork: true }, '恢复插件不能留下旧活动来源')
    } finally { await ui.close() }
  })

  /** 已结算的父回合：带可信模型身份、时间与耗时（父回合自身 1.9s，后台句柄的工具结果仅 200ms）。 */
  function timedEntries(callId: string, start: number, startedAt: number): ConversationEntry[] {
    const identity = { role: 'assistant', provider: 'sample', model: 'demo-model' }
    return [
      { id: String(start), kind: 'helmx.input', data: { text: '派发后台子代理', origin: 'human' } },
      { id: String(start + 1), kind: 'pi.assistant', model: [{ ...identity, timestamp: startedAt, durationMs: 200, content: [{ type: 'toolCall', id: callId, name: 'background_job', arguments: {} }] }] },
      { id: String(start + 2), createdAt: startedAt + 400, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: callId, toolName: 'background_job', durationMs: 200, content: [{ type: 'text', text: '已返回后台句柄' }] }] },
      { id: String(start + 3), kind: 'pi.assistant', model: [{ ...identity, timestamp: startedAt + 400, durationMs: 1_500, content: [{ type: 'text', text: '已派发后台子代理' }] }] },
    ]
  }

  test('已结算回合的后台活动只收起重新生成：页脚保留模型、时间、耗时、tooltip 与复制/分叉；生成中与阻塞时不渲染页脚', { timeout: 60_000 }, async () => {
    seed()
    const ui = mount()
    const startedAt = Date.UTC(2025, 0, 15, 10, 0, 0)
    const detailEntries = timedEntries('call-bg', 1, startedAt)
    const render = (
      conv: ConversationSummary,
      activity: Record<string, boolean>,
      live?: ConversationLive,
    ) => ui.render(
      e(ConversationTimeline, { conversation: conv, detailEntries, ...(live !== undefined ? { live } : {}), onRequestEdit: () => {} }),
      makeTestStore({
        conversations: [conv], uiContributions: [toolViewContribution], locale: 'zh-CN',
        pluginDocs: { 'sample:background/activity': activity },
      }),
    )
    const footer = () => ui.host.querySelector('.msg-ai-block .msg-ai-footer')
    const hoverBar = () => ui.host.querySelector('.msg-ai-block .msg-hover-bar')
    const labels = () => [...(hoverBar()?.querySelectorAll('button') ?? [])].map((el) => el.getAttribute('aria-label') ?? '')
    const titles = () => [...(footer()?.querySelectorAll('.msg-time-meta[title]') ?? [])].map((el) => el.getAttribute('title') ?? '')
    try {
      await render(conversation, { 'call-bg': true })
      assert.ok(footer() !== null, '插件报告后台活动期间页脚仍须渲染，消息下方不能整行空白')
      assert.match(footer()!.textContent ?? '', /耗时 1\.9s/, '耗时沿用父回合自身 durationMs，而非后台句柄的工具耗时')
      assert.match(footer()!.textContent ?? '', /demo-model/, '模型标签照常显示')
      assert.ok(titles().some((title) => /^完成于 .+ · 耗时 1\.9s/.test(title)), '时间与耗时的完整 tooltip 照常显示')
      assert.ok(titles().some((title) => title === '实际生成模型：sample/demo-model'), '模型标签的 tooltip 照常显示')
      assert.deepEqual(labels(), ['复制', '从此处分叉新会话'], '后台活动期间保留只读的复制与分叉，只收起会回退历史的重新生成')

      await render(conversation, { 'call-bg': false })
      assert.ok(footer() !== null, '活动释放后页脚保持显示')
      assert.deepEqual(labels(), ['复制', REGENERATE_LABEL, '从此处分叉新会话'], '活动释放后重新生成恢复')

      const live: ConversationLive = { conversationId: 1, text: '正在输出', tools: [], updatedAt: startedAt + 2_000 }
      await render({ ...conversation, status: 'working' }, { 'call-bg': true }, live)
      assert.ok(ui.host.querySelector('.msg-live-indicator') !== null, '生成中回合由实时秒表指示')
      assert.ok(footer() === null, '回合 live 且会话 working 时不显示时间与模型，即使插件同时报告后台活动')
      assert.ok(hoverBar() === null, '生成中不渲染操作条')

      await render({ ...conversation, status: 'blocked', pendingAskCount: 1 }, { 'call-bg': true })
      assert.ok(footer() === null, '最新回合在会话 blocked 时同样不显示时间信息')
      assert.ok(hoverBar() === null, '会话 blocked 时同样不渲染操作条')
    } finally { await ui.close() }
  })
})
