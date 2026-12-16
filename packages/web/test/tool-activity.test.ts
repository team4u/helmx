import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, describe, test } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as React from 'react'
import { act, useContext } from 'react'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import { compilePluginClientModule } from '@helmx/plugin-build'
import { ToolActivityContext } from '@helmx/plugin-client'
import * as SDK from '@helmx/plugin-client'
import { ToolActivityProvider } from '../src/conversation/ToolActivityProvider.js'
import { PluginUiView } from '../src/ui/PluginUiView.js'
import { ConversationTimeline } from '../src/conversation/ConversationTimeline.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { actKey, flushMicrotasks, mountDomRoot, resetHappyDom } from './helpers/dom-harness.js'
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
    compiled = (await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)) as Record<string, unknown>
  })

  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }) })
  afterEach(() => { restoreFetch?.(); restoreFetch = undefined; resetPluginClientCache(); resetHappyDom() })

  function seed() {
    for (const [pid, mod] of [['sample:background', 'client.tsx'], ['sample:other', 'client.tsx'], ['sample:background', 'other.tsx']] as const) {
      seedPluginClientModule(pid, mod, compiled)
    }
    restoreFetch = stubFetch(async () => new Response('', { headers: { 'x-helmx-client-hash': 'seeded' } }))
  }

  const view = (props: Record<string, unknown>, key: string, exportName = 'Reporter', pluginId = 'sample:background', module = 'client.tsx') =>
    e(PluginUiView, { key, pluginId, spec: { client: { module, export: exportName } }, slotProps: props })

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

  test('共享 useToolActivity、StrictMode 独立释放、身份替换/error boundary 卸载与多 Provider 隔离', async () => {
    seed()
    assert.equal(compiled.sharedHook, SDK.useToolActivity)
    const ui = await mount()
    const out = () => ui.host.querySelector('output')?.textContent
    const renderPair = (a: boolean, b: boolean, activeA = true, activeB = true, callId?: string) =>
      ui.render(e(React.StrictMode, null, e(ToolActivityProvider, null, e(Probe),
        a ? view({ callId, active: activeA, label: 'a' }, 'a') : null,
        b ? view({ callId, active: activeB, label: 'b' }, 'b') : null)))
    try {
      await renderPair(true, true, true, true, 'same'); assert.equal(out(), 'same')
      await renderPair(true, true, false, true, 'same'); assert.equal(out(), 'same')
      await renderPair(true, true, true, true, 'same'); await renderPair(false, true, true, true, 'same'); assert.equal(out(), 'same')
      await renderPair(false, true, true, true, 'new'); assert.equal(out(), 'new')
      await renderPair(false, true, false, false, 'new'); assert.equal(out(), '')
      await renderPair(false, true, true, true, undefined); assert.equal(out(), '')
      await renderPair(false, true, true, true, 'new'); await renderPair(false, false); assert.equal(out(), '')

      // Identity replacement & error boundary release
      const errors: unknown[][] = []
      const origErr = console.error
      console.error = (...args) => { errors.push(args) }
      try {
        for (const [exp, pid, mod] of [['Quiet', 'sample:background', 'client.tsx'], ['Quiet', 'sample:other', 'client.tsx'], ['Quiet', 'sample:background', 'other.tsx']] as const) {
          await ui.render(e(ToolActivityProvider, null, e(Probe), view({ callId: 'old', active: true }, 'slot')))
          assert.equal(out(), 'old')
          await ui.render(e(ToolActivityProvider, null, e(Probe), view({}, 'slot', exp, pid, mod)))
          assert.equal(out(), '')
        }
        await ui.render(e(ToolActivityProvider, null, e(Probe), view({ callId: 'error', active: true }, 'slot')))
        assert.equal(out(), 'error')
        await ui.render(e(ToolActivityProvider, null, e(Probe), view({ callId: 'error', active: true, crash: true }, 'slot')))
        assert.ok(out() === '' && /预期的 reporter 渲染失败/.test(ui.host.textContent!) && errors.length > 0)
      } finally { console.error = origErr }

      // Provider scoping isolation
      await ui.render(e(React.Fragment, null,
        view({ callId: 'same', active: true }, 'workbench'),
        e(ToolActivityProvider, null, e('section', { 'data-turn': 'first' }, e(Probe), view({ callId: 'same', active: true }, 'timeline'))),
        e(ToolActivityProvider, null, e('section', { 'data-turn': 'second' }, e(Probe))),
      ))
      assert.ok(ui.host.querySelector('[data-turn="first"] output')?.textContent === 'same' && ui.host.querySelector('[data-turn="second"] output')?.textContent === '')
      await ui.render(e(React.Fragment, null, view({ callId: 'same', active: true }, 'workbench'), e(ToolActivityProvider, null, e(Probe))))
      assert.equal(out(), '')
    } finally { ui.close() }
  })

  const conversation = makeConversation({ id: 1, title: '通用插件活动', profileId: 'default', cwd: '/tmp', model: '', createdAt: 1, updatedAt: 2 })
  const toolViewContribution = {
    pluginId: 'sample:background', surface: 'tool.view',
    spec: { id: 'background', toolNames: ['background_job'], replaceRow: true, client: { module: 'client.tsx', export: 'ToolPanel' } },
  } as const
  const makeTurnEntries = (callId: string, start: number, startedAt?: number): ConversationEntry[] => {
    const idMeta = startedAt !== undefined ? { provider: 'sample', model: 'demo-model' } : {}
    return [
      { id: String(start), kind: 'helmx.input', data: { text: '启动后台任务', origin: 'human' } },
      { id: String(start + 1), kind: 'pi.assistant', model: [{ role: 'assistant', ...idMeta, ...(startedAt !== undefined ? { timestamp: startedAt, durationMs: 200 } : {}), content: [{ type: 'toolCall', id: callId, name: 'background_job', arguments: {} }] }] },
      { id: String(start + 2), ...(startedAt !== undefined ? { createdAt: startedAt + 400 } : {}), kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: callId, toolName: 'background_job', ...(startedAt !== undefined ? { durationMs: 200 } : {}), content: [{ type: 'text', text: '已启动' }] }] },
      { id: String(start + 3), kind: 'pi.assistant', model: [{ role: 'assistant', ...idMeta, ...(startedAt !== undefined ? { timestamp: startedAt + 400, durationMs: 1_500 } : { stopReason: 'stop' }), content: [{ type: 'text', text: '已提交后台执行' }] }] },
    ]
  }
  const REGEN = '重新生成回复'
  // 历史轮只留一个「消息操作」入口（复制/分叉在菜单内，永不含重新生成）；最新轮保留内联复制/重新生成/分叉。
  const inlineActions = (root: ParentNode) => [...root.querySelectorAll('.msg-hover-bar button')].map((el) => el.getAttribute('aria-label') ?? '')
  const historyActions = (root: ParentNode) => assert.deepEqual(inlineActions(root), ['消息操作'])
  const openMoreMenu = async (root: ParentNode) => {
    const btn = root.querySelector<HTMLButtonElement>('.msg-more-trigger')!
    await act(async () => { btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
    await flushMicrotasks()
    const items = [...document.body.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].map((el) => (el.querySelector('.helmx-dropdown-item-label')?.textContent ?? el.textContent ?? '').trim())
    await actKey(document.body.querySelector<HTMLElement>('[role="menu"]')!, 'Escape')
    await flushMicrotasks()
    return items
  }

  test('非 workflow 插件后台活动：仅收起重新生成、保留页脚/复制/分叉，终态与停用释放；生成中/阻塞不渲染页脚', async () => {
    seed()
    const ui = await mount()
    const storeFor = (conv: ConversationSummary, activity: Record<string, boolean>, enabled = true) =>
      makeTestStore({ conversations: [conv], uiContributions: enabled ? [toolViewContribution] : [], locale: 'zh-CN', pluginDocs: { 'sample:background/activity': activity } })
    try {
      const timeline = e(ConversationTimeline, { conversation, detailEntries: [...makeTurnEntries('call-a', 1), ...makeTurnEntries('call-b', 5)], onRequestEdit: () => {} })
      const turns = () => [...ui.host.querySelectorAll('.msg-ai-block')]

      await ui.render(timeline, storeFor(conversation, { 'call-a': true, 'call-b': false }))
      assert.equal(ui.host.querySelectorAll('.helmx-timeline-row').length, 0)
      historyActions(turns()[0]!)
      assert.deepEqual(await openMoreMenu(turns()[0]!), ['复制回复', '从此处分叉新会话'])
      assert.deepEqual(inlineActions(turns()[1]!), ['复制', REGEN, '从此处分叉新会话'])

      await ui.render(timeline, storeFor(conversation, { 'call-a': false, 'call-b': true }))
      historyActions(turns()[0]!)
      assert.deepEqual(inlineActions(turns()[1]!), ['复制', '从此处分叉新会话'])
      for (let n = 0; n < 5; n++) await ui.render(timeline, storeFor(conversation, { 'call-a': false, 'call-b': true }))
      assert.deepEqual(inlineActions(turns()[1]!), ['复制', '从此处分叉新会话'])

      await ui.render(timeline, storeFor(conversation, { 'call-a': false, 'call-b': false }))
      assert.deepEqual(inlineActions(turns()[1]!), ['复制', REGEN, '从此处分叉新会话'])

      await ui.render(timeline, storeFor(conversation, { 'call-a': true, 'call-b': true }))
      assert.deepEqual(inlineActions(turns()[1]!), ['复制', '从此处分叉新会话'])
      await ui.render(timeline, storeFor(conversation, { 'call-a': true, 'call-b': true }, false))
      assert.deepEqual(inlineActions(turns()[1]!), ['复制', REGEN, '从此处分叉新会话'])

      // Timed settled footer + working/blocked suppression
      const startedAt = Date.UTC(2025, 0, 15, 10, 0, 0)
      const timed = makeTurnEntries('call-bg', 1, startedAt)
      const renderTimed = (conv: ConversationSummary, activity: Record<string, boolean>, live?: ConversationLive) =>
        ui.render(e(ConversationTimeline, { conversation: conv, detailEntries: timed, ...(live !== undefined ? { live } : {}), onRequestEdit: () => {} }), storeFor(conv, activity))
      const footer = () => ui.host.querySelector('.msg-ai-block .msg-ai-footer')
      const hoverBar = () => ui.host.querySelector('.msg-ai-block .msg-hover-bar')
      const labels = () => [...(hoverBar()?.querySelectorAll('button') ?? [])].map((el) => el.getAttribute('aria-label') ?? '')
      const titles = () => [...(footer()?.querySelectorAll('.msg-time-meta[title]') ?? [])].map((el) => el.getAttribute('title') ?? '')

      await renderTimed(conversation, { 'call-bg': true })
      assert.ok(footer() !== null && /耗时 1\.9s/.test(footer()!.textContent ?? '') && /demo-model/.test(footer()!.textContent ?? ''))
      assert.ok(titles().some((t) => /^完成于 .+ · 耗时 1\.9s/.test(t)) && titles().some((t) => t === '实际生成模型：sample/demo-model'))
      assert.deepEqual(labels(), ['复制', '从此处分叉新会话'])

      await renderTimed(conversation, { 'call-bg': false })
      assert.deepEqual(labels(), ['复制', REGEN, '从此处分叉新会话'])

      await renderTimed({ ...conversation, status: 'working' }, { 'call-bg': true }, { conversationId: 1, text: '正在输出', tools: [], updatedAt: startedAt + 2_000 })
      assert.ok(ui.host.querySelector('.msg-live-indicator') !== null && footer() === null && hoverBar() === null)

      await renderTimed({ ...conversation, status: 'blocked', pendingAskCount: 1 }, { 'call-bg': true })
      assert.ok(footer() === null && hoverBar() === null)
    } finally { ui.close() }
  })
})
