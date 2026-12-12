import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, beforeAll, afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ToastNotice } from '../src/lib/types.js'
import {
  actClick,
  ensureHappyDom,
  flushMacrotask,
  mountDomRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { stubFetch } from './helpers/fetch-stub.js'
import { makeConversation, makeTestStore } from './helpers/fixtures.js'

ensureHappyDom()
const { Screen, ScreenToolbar } = await import('@helmx/ui')
const { resetPluginClientCache, seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { mountSharedPluginNamespaces } = await import('./helpers/builtin-clients.js')
const { ScreenHost } = await import('../src/screens/ScreenHost.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')
const { AuthGate } = await import('../src/shell/AuthGate.js')
const { ToastOverlay } = await import('../src/shell/ToastOverlay.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')

let mounted: MountedDomRoot | undefined
let restoreFetch: (() => void) | undefined

async function mount(element: React.ReactElement): Promise<HTMLElement> {
  mounted?.unmount()
  mounted = await mountDomRoot(element)
  return mounted.host
}

function stubClientHash(pluginId: string, hash: string): void {
  restoreFetch?.()
  restoreFetch = stubFetch(async (input) =>
    String(input).includes(`/api/plugins/${pluginId}/client.mjs`)
      ? new Response('', { status: 200, headers: { 'x-helmx-client-hash': hash } })
      : new Response('{}', { status: 200 }),
  )
}

describe('screen-host-shell', () => {
  beforeAll(() => {
    mountSharedPluginNamespaces({ realHooks: true })
  })

  afterEach(() => {
    mounted?.unmount()
    mounted = undefined
    document.body.innerHTML = ''
    restoreFetch?.()
    restoreFetch = undefined
    resetPluginClientCache()
  })

  test('ScreenHost 双重头部去重容器、ScreenProps 注入与缺失视图 warn 原语', async () => {
    // 1) 未注册视图渲染统一 .callout.callout-warn
    const emptyStore = makeTestStore({
      primaryTarget: { kind: 'screen', pluginId: 'ext:missing', screenId: 'overview' },
    })
    let host = await mount(
      <HostStoreProviders value={emptyStore}>
        <ScreenHost pluginId="ext:missing" screenId="overview" />
      </HostStoreProviders>,
    )
    const warnBox = host.querySelector('.callout.callout-warn')!
    assert.ok(warnBox !== null && host.querySelector('.screen-host-body[data-screen-host="true"]') !== null)
    const missingPane = host.querySelector<HTMLElement>('.helmx-pane.screen-pane')!
    assert.deepEqual([...missingPane.children].map((el) => el.className), ['pane-topbar', 'screen-host-body'])
    assert.ok(missingPane.querySelector('.pane-topbar .pane-title-group svg') !== null)
    assert.ok(missingPane.querySelector('.pane-topbar .pane-actions .split-toggle-btn') === null)
    assert.ok(missingPane.querySelector('.pane-actions-slot') === null)
    assert.ok(warnBox.parentElement === missingPane.querySelector('.screen-host-body'))
    assert.ok(host.querySelector('.timeline-scroll') === null && host.querySelector('.timeline-inner') === null)

    // 2) 已注册 client screen 注入 ScreenProps + useScreenParams，主/分屏隔离
    const { useScreenParams } = await import('@helmx/plugin-client')
    const receivedProps: Array<Record<string, unknown>> = []
    const receivedScopes: Array<{ hasScope: boolean; params: unknown; isSplit: boolean | undefined }> = []
    function NestedScopeProbe(): React.JSX.Element {
      const scope = useScreenParams()
      receivedScopes.push({ hasScope: scope !== null, params: scope?.params, isSplit: scope?.isSplit })
      return <div data-nested-scope={scope !== null ? 'yes' : 'no'}>nested</div>
    }
    seedPluginClientModule(
      'ext-demo',
      'index.tsx',
      {
        Board: (props: Record<string, unknown>) => {
          receivedProps.push(props)
          return (
            <Screen title="插件看板" subtitle="副标题说明" actions={<button type="button">刷新</button>}>
              <div>正文内容</div>
              <NestedScopeProbe />
            </Screen>
          )
        },
      },
      'demo-hash-1',
    )
    stubClientHash('ext-demo', 'demo-hash-1')

    const paramCalls: Array<{ patch: Record<string,
      string | undefined>; options?: { split?: boolean; push?: boolean } }> = []
    const activeStore = makeTestStore({
      primaryTarget: { kind: 'screen', pluginId: 'ext-demo', screenId: 'board', params: { view: 'main' } },
      rightTarget: { kind: 'screen', pluginId: 'ext-demo', screenId: 'board', params: { view: 'right' } },
      uiContributions: [
        { pluginId: 'ext-demo', surface: 'screen',
          spec: { id: 'board', label: '插件看板', client: { module: 'index.tsx', export: 'Board' } } },
      ],
    })
    const realSetScreenParams = activeStore.actions.setScreenParams
    ;(activeStore.actions as unknown as {
      setScreenParams: (patch: Record<string, string | undefined>,
        options?: { split?: boolean; push?: boolean }) => void
    }).setScreenParams = (patch, options) => {
      paramCalls.push({ patch, options })
      realSetScreenParams(patch, options)
    }

    host = await mount(
      <HostStoreProviders value={activeStore}>
        <ScreenHost pluginId="ext-demo" screenId="board" />
      </HostStoreProviders>,
    )
    await flushMacrotask(0)

    const topbar = host.querySelector('.pane-topbar')!
    const stage = host.querySelector<HTMLElement>('.screen-host-body[data-screen-host="true"]')!
    assert.deepEqual(
      [...host.querySelector<HTMLElement>('.helmx-pane.screen-pane')!.children].map((el) => el.className),
      ['pane-topbar', 'screen-host-toolbar-slot', 'screen-host-body'],
    )
    assert.ok(host.querySelector('.timeline-scroll') === null && host.querySelector('.timeline-inner') === null)
    assert.ok(stage.querySelector('.screen-header') !== null && stage.querySelector('.screen-title') === null)
    assert.ok(stage.querySelector('.screen-subtitle') !== null && stage.querySelector('button') === null)
    assert.ok(topbar.querySelector('.pane-actions .pane-actions-slot .stack-row button') !== null)
    assert.ok(topbar.querySelector('.pane-actions .split-toggle-btn') === null)
    assert.ok(stage.querySelector('[data-nested-scope="yes"]') !== null)

    const primaryScope = receivedScopes.at(-1)!
    assert.deepEqual(primaryScope, { hasScope: true, params: { view: 'main' }, isSplit: false })
    const primaryProps = receivedProps.at(-1)!
    assert.ok(primaryProps.pluginId === 'ext-demo' && primaryProps.screenId === 'board' &&
      primaryProps.isSplit === false)
    assert.deepEqual(primaryProps.params, { view: 'main' })
    ;(primaryProps.setParams as (patch: Record<string, string | undefined>, options?: { push?: boolean }) => void)(
      { tab: 'overview' },
      { push: true },
    )

    await mount(
      <HostStoreProviders value={activeStore}>
        <ScreenHost pluginId="ext-demo" screenId="board" isSplit />
      </HostStoreProviders>,
    )
    await flushMacrotask(0)
    const splitProps = receivedProps.at(-1)!
    assert.equal(splitProps.isSplit, true)
    assert.deepEqual(splitProps.params, { view: 'right' })
    assert.deepEqual(receivedScopes.at(-1), { hasScope: true, params: { view: 'right' }, isSplit: true })
    ;(splitProps.setParams as (patch: Record<string, string | undefined>, options?: { push?: boolean }) => void)(
      { tab: 'logs' },
      { push: false },
    )
    assert.deepEqual(paramCalls, [
      { patch: { tab: 'overview' }, options: { split: false, push: true } },
      { patch: { tab: 'logs' }, options: { split: true, push: false } },
    ])

    // 3-4) 仅传 title / full-bleed / 仅传 actions 均不渲染空 .screen-header
    seedPluginClientModule(
      'ext-demo',
      'modes.tsx',
      {
        TitleOnly: () => <Screen title="仅主标题"><div data-testid="title-only-body">纯正文</div></Screen>,
        FullBleed: () => <Screen layout="full-bleed" title="全出血画布"><div data-testid="canvas-body">宽画布</div></Screen>,
        ActionsOnly: () => (
          <Screen layout="full-bleed" title="仅动作" actions={<button type="button">新建映射</button>}>
            <div data-testid="actions-only-body">正文</div>
          </Screen>
        ),
      },
      'demo-hash-2',
    )
    stubClientHash('ext-demo', 'demo-hash-2')

    const modesStore = makeTestStore({
      primaryTarget: { kind: 'screen', pluginId: 'ext-demo', screenId: 'title-only' },
      uiContributions: [
        { pluginId: 'ext-demo', surface: 'screen',
          spec: { id: 'title-only', label: '仅主标题', client: { module: 'modes.tsx', export: 'TitleOnly' } } },
        { pluginId: 'ext-demo', surface: 'screen',
          spec: { id: 'full-bleed', label: '全出血画布', client: { module: 'modes.tsx', export: 'FullBleed' } } },
        { pluginId: 'ext-demo', surface: 'screen',
          spec: { id: 'actions-only', label: '仅动作', client: { module: 'modes.tsx', export: 'ActionsOnly' } } },
      ],
    })

    for (const [screenId, layout, testId, text] of [
      ['title-only', 'contained', 'title-only-body', '纯正文'],
      ['full-bleed', 'full-bleed', 'canvas-body', '宽画布'],
    ] as const) {
      host = await mount(
        <HostStoreProviders value={modesStore}>
          <ScreenHost pluginId="ext-demo" screenId={screenId} />
        </HostStoreProviders>,
      )
      await flushMacrotask(0)
      const st = host.querySelector<HTMLElement>('.screen-host-body[data-screen-host="true"]')!
      assert.ok(st.querySelector('.screen-header') === null && st.querySelector('.screen-title') === null)
      assert.equal(st.querySelector('.screen-container')?.getAttribute('data-screen-layout'), layout)
      assert.equal(st.querySelector(`[data-testid="${testId}"]`)?.textContent, text)
    }

    host = await mount(
      <HostStoreProviders value={modesStore}>
        <ScreenHost pluginId="ext-demo" screenId="actions-only" />
      </HostStoreProviders>,
    )
    await flushMacrotask(0)
    const actionsStage = host.querySelector<HTMLElement>('.screen-host-body[data-screen-host="true"]')!
    assert.ok(actionsStage.querySelector('.screen-header') === null && actionsStage.querySelector('button') === null)
    assert.equal(host.querySelector('.pane-topbar .pane-actions-slot .stack-row button')?.textContent, '新建映射')
    assert.ok(host.querySelector('.pane-topbar .pane-actions .split-toggle-btn') === null)
    assert.equal(actionsStage.querySelector('[data-testid="actions-only-body"]')?.textContent, '正文')
    assert.equal(host.querySelector('.screen-host-toolbar-slot')?.childElementCount, 0)

    // 5) Screen toolbar 经 toolbarSlot portal 到顶栏与舞台之间，且主/分屏互不串槽
    seedPluginClientModule(
      'ext-demo',
      'toolbar.tsx',
      {
        WithToolbar: (props: Record<string, unknown>) => (
          <Screen
            layout="contained"
            title="带工具栏视图"
            actions={<button type="button" data-action-pane={props.isSplit ? 'split' : 'primary'}>新建</button>}
            toolbar={
              <ScreenToolbar label="工具栏">
                <span data-toolbar-pane={props.isSplit ? 'split' : 'primary'}>筛选条</span>
              </ScreenToolbar>
            }
          >
            <div data-testid="toolbar-body">主体</div>
          </Screen>
        ),
      },
      'demo-hash-3',
    )
    stubClientHash('ext-demo', 'demo-hash-3')

    const toolbarStore = makeTestStore({
      primaryTarget: { kind: 'screen', pluginId: 'ext-demo', screenId: 'with-toolbar' },
      rightTarget: { kind: 'screen', pluginId: 'ext-demo', screenId: 'with-toolbar' },
      uiContributions: [
        { pluginId: 'ext-demo', surface: 'screen',
          spec: { id: 'with-toolbar', label: '带工具栏视图', client: { module: 'toolbar.tsx', export: 'WithToolbar' } } },
      ],
    })
    host = await mount(
      <HostStoreProviders value={toolbarStore}>
        <div className="split-test-wrapper">
          <div data-pane="primary"><ScreenHost pluginId="ext-demo" screenId="with-toolbar" /></div>
          <div data-pane="split"><ScreenHost pluginId="ext-demo" screenId="with-toolbar" isSplit /></div>
        </div>
      </HostStoreProviders>,
    )
    await flushMacrotask(0)

    for (const side of ['primary', 'split'] as const) {
      const pane = host.querySelector<HTMLElement>(`[data-pane="${side}"] .helmx-pane.screen-pane`)!
      assert.deepEqual([...pane.children].map((el) => el.className),
        ['pane-topbar', 'screen-host-toolbar-slot', 'screen-host-body'])
      const slot = pane.querySelector<HTMLElement>('.screen-host-toolbar-slot')!
      const body = pane.querySelector<HTMLElement>('.screen-host-body[data-screen-host="true"]')!
      assert.ok(slot.previousElementSibling?.classList.contains('pane-topbar') && slot.nextElementSibling === body)
      const bar = slot.querySelector<HTMLElement>('.screen-toolbar-bar[data-screen-layout="contained"]')!
      assert.ok(bar !== null && !bar.classList.contains('screen-toolbar-bar-inline'))
      assert.ok(bar.querySelector(`[data-toolbar-pane="${side}"]`) !== null &&
        body.querySelector('.screen-toolbar-bar') === null)
      assert.ok(pane.querySelector(`.pane-topbar .pane-actions-slot [data-action-pane="${side}"]`) !== null)
    }
  })

  test('ScreenHost 顶栏 titlePopover 替换静态标题、点击展开浮层并在清空后恢复静态标题', async () => {
    let togglePopover: ((enabled: boolean) => void) | undefined
    seedPluginClientModule(
      'ext-title-pop',
      'index.tsx',
      {
        TitlePopoverDemo: () => {
          const [enabled, setEnabled] = React.useState(true)
          togglePopover = setEnabled
          return (
            <Screen
              title="详情演示视图"
              titlePopover={
                enabled ? (
                  <>
                    <div className="pane-title-popover-heading">详情演示视图</div>
                    <div className="kv-grid pane-title-popover-meta">
                      <span className="kv-key">ID</span>
                      <span className="kv-val mono">demo-42</span>
                    </div>
                  </>
                ) : undefined
              }
            >
              <div data-testid="title-pop-body">正文</div>
            </Screen>
          )
        },
      },
      'title-pop-hash-1',
    )
    stubClientHash('ext-title-pop', 'title-pop-hash-1')

    const store = makeTestStore({
      primaryTarget: { kind: 'screen', pluginId: 'ext-title-pop', screenId: 'demo' },
      uiContributions: [
        { pluginId: 'ext-title-pop', surface: 'screen',
          spec: { id: 'demo', label: '详情演示视图', client: { module: 'index.tsx', export: 'TitlePopoverDemo' } } },
      ],
    })
    const host = await mount(
      <HostStoreProviders value={store}>
        <ScreenHost pluginId="ext-title-pop" screenId="demo" />
      </HostStoreProviders>,
    )
    await flushMacrotask(0)

    const titleGroup = host.querySelector<HTMLElement>('.pane-topbar .pane-title-group')!
    assert.ok(titleGroup.querySelector('span.pane-title') === null)
    const triggerBtn = titleGroup.querySelector<HTMLButtonElement>(
      'button.pane-title.pane-title-btn[data-testid="screen-title-popover-trigger"]',
    )!
    assert.equal(triggerBtn.textContent, '详情演示视图')
    assert.ok(document.body.querySelector('.pane-title-popover') === null)

    await actClick(triggerBtn)
    await flushMacrotask(0)
    const popover = document.body.querySelector<HTMLElement>('.pane-title-popover')!
    assert.equal(popover.querySelector('.pane-title-popover-heading')?.textContent, '详情演示视图')
    assert.ok((popover.textContent ?? '').includes('demo-42'))

    await act(async () => togglePopover?.(false))
    await flushMacrotask(0)
    assert.ok(titleGroup.querySelector('.pane-title-btn') === null)
    assert.equal(titleGroup.querySelector<HTMLElement>('span.pane-title')?.textContent, '详情演示视图')
    assert.ok(document.body.querySelector('.pane-title-popover') === null)
  })

  test('CommandPaletteModal 单键快捷键徽章、聚焦分屏上下文与空查询排序', async () => {
    const dispatched: Array<CustomEvent> = []
    const onShortcut = (ev: Event) => { dispatched.push(ev as CustomEvent) }
    window.addEventListener('helmx:shortcut', onShortcut)

    try {
      const store = makeTestStore({
        activeModal: { kind: 'command-palette' },
        conversations: [1, 2, 3, 4, 5, 6, 7].map((id) =>
          makeConversation({ id, title: `最近话题 ${id}`, updatedAt: id * 100 }),
        ),
        primaryTarget: { kind: 'conversation', conversationId: 1 },
        rightTarget: { kind: 'conversation', conversationId: 6 },
        focusedPanel: 'split',
      })

      let closed = false
      await mount(
        <HostStoreProviders value={store}>
          <OmniboxModal onClose={() => { closed = true }} />
        </HostStoreProviders>,
      )
      await flushMacrotask(0)

      const modal = document.querySelector<HTMLElement>('.helmx-modal[aria-label="Command palette and global search"]')!
      const hints = [...modal.querySelectorAll<HTMLElement>('.helmx-kbd')]
      assert.ok(hints.length >= 4)
      for (const hint of hints) {
        const label = hint.textContent?.trim() ?? ''
        assert.ok(label.length > 0 && !(label.includes('/') && label !== '⌘/' && label !== 'Ctrl+/'))
      }

      const allRows = [...modal.querySelectorAll<HTMLElement>('[data-idx].nav-item')]
      const recentItems = allRows.filter((el) => (el.textContent ?? '').includes('最近话题'))
      assert.equal(recentItems.length, 5)
      assert.equal(recentItems.some((el) => (el.textContent ?? '').includes('最近话题 6')), false)

      const modelIdx = allRows.findIndex((el) => (el.textContent ?? '').includes('Switch current model'))
      const firstRecentIdx = allRows.findIndex((el) => (el.textContent ?? '').includes('最近话题'))
      const navIdx = allRows.findIndex((el) => (el.textContent ?? '').includes('Open agent profile center'))
      assert.ok(modelIdx >= 0 && firstRecentIdx > modelIdx && navIdx > firstRecentIdx)

      await actClick(allRows[modelIdx]!)
      assert.equal(closed, true)
      assert.deepEqual(dispatched.map((ev) => ev.detail), [{ action: 'toggle-model-picker', panel: 'split' }])
    } finally {
      window.removeEventListener('helmx:shortcut', onShortcut)
    }
  })

  test('AuthGate / ToastOverlay / Sidebar 原语与折叠按钮及零 Emoji / 零原生 select', async () => {
    // 1) AuthGate 表单短密码触发 .callout.callout-error
    const authStore = makeTestStore({ authConfigured: false, authenticated: false })
    let host = await mount(<HostStoreProviders value={authStore}><AuthGate /></HostStoreProviders>)
    assert.ok(host.querySelector('.helmx-card.auth-gate-card') !== null)
    const authLabels = [...host.querySelectorAll('label.helmx-field-label')]
    const authInputs = [...host.querySelectorAll('input.input')]
    assert.ok(authLabels.length === 2 && authInputs.length === 2)
    assert.equal(authLabels[0]?.getAttribute('for'), authInputs[0]?.getAttribute('id'))
    assert.equal(authLabels[1]?.getAttribute('for'), authInputs[1]?.getAttribute('id'))
    await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit',
      { bubbles: true, cancelable: true })))
    assert.ok(host.querySelector('.callout.callout-error') !== null && document.querySelectorAll('select').length === 0)

    // 2) ToastOverlay 卡片、语义级别、倒序堆叠与 4 条栈上限
    const toastStore = makeTestStore({
      notices: [
        { id: 'n-err', type: 'notification', level: 'error', title: '连接失败', createdAt: 1000 },
        { id: 'n-warn', type: 'notification', level: 'warning', title: '操作提示', createdAt: 2000 },
      ],
    })
    host = await mount(<HostStoreProviders value={toastStore}><ToastOverlay /></HostStoreProviders>)
    const toastRegion = host.querySelector<HTMLElement>('.toast-overlay[role="region"]')!
    assert.ok((toastRegion.getAttribute('aria-label') ?? '').trim().length > 0)
    const errToast = host.querySelector<HTMLElement>(
      '[data-notice-id="n-err"].toast-item[data-level="error"][role="alert"]')!
    const warnToast = host.querySelector<HTMLElement>(
      '[data-notice-id="n-warn"].toast-item[data-level="warning"][role="status"]')!
    assert.ok(errToast.getAttribute('data-compact') === 'true' && warnToast.getAttribute('data-compact') === 'true')
    for (const el of [errToast, warnToast]) {
      assert.ok(!el.classList.contains('callout') && !el.classList.contains('callout-error') &&
        !el.classList.contains('callout-warn'))
    }
    assert.deepEqual([...host.querySelectorAll('.toast-item')].map((el) => el.getAttribute('data-notice-id')),
      ['n-warn', 'n-err'])

    // 2b) 标准「查看」按钮深链解析、紧凑/非紧凑位置与关闭按钮
    const openedTargets: unknown[] = []
    const dismissedIds: string[] = []
    const viewStore = makeTestStore({
      notices: [
        { id: 'n-view', type: 'notification', level: 'info', title: '应用 demo-1 已就绪', body: 'x'.repeat(200),
          createdAt: 3000, view: 'screen:demo-desk/main?app=demo-1' },
        { id: 'n-conv', type: 'notification', level: 'info', title: 'explicit target', createdAt: 3100,
          target: { kind: 'conversation', conversationId: 42 } },
        { id: 'n-legacy', type: 'notification', level: 'info', title: 'legacy only', createdAt: 3150,
          conversationId: 42 } as unknown as ToastNotice,
        { id: 'n-bad', type: 'notification', level: 'info', title: 'broken target', createdAt: 3200,
          view: 'not-a-target' },
      ],
    })
    const viewActions = viewStore.actions as unknown as {
      openTarget: (t: unknown) => void; dismissNotice: (id: string) => void }
    viewActions.openTarget = (t) => openedTargets.push(t)
    viewActions.dismissNotice = (id) => dismissedIds.push(id)

    host = await mount(<HostStoreProviders value={viewStore}><ToastOverlay /></HostStoreProviders>)
    const viewToast = host.querySelector<HTMLElement>('[data-notice-id="n-view"]')!
    const convToast = host.querySelector<HTMLElement>('[data-notice-id="n-conv"]')!
    assert.ok(viewToast.getAttribute('data-compact') === null &&
      viewToast.querySelector('.toast-content .toast-action-btn') !== null)
    assert.ok(viewToast.querySelector('.toast-trailing .toast-action-btn') === null)
    assert.ok(convToast.getAttribute('data-compact') === 'true' &&
      convToast.querySelector('.toast-trailing .toast-action-btn') !== null)
    assert.ok(convToast.querySelector('.toast-content .toast-action-btn') === null)

    const viewBtn = viewToast.querySelector<HTMLButtonElement>('.toast-action-btn')!
    assert.equal(viewBtn.textContent, 'View')
    await actClick(viewBtn)
    assert.deepEqual(openedTargets[0],
      { kind: 'screen', pluginId: 'demo-desk', screenId: 'main', params: { app: 'demo-1' } })
    assert.equal(dismissedIds[0], 'n-view')

    await actClick(convToast.querySelector<HTMLButtonElement>('.toast-action-btn')!)
    assert.deepEqual(openedTargets[1], { kind: 'conversation', conversationId: 42 })
    assert.ok(host.querySelector('[data-notice-id="n-legacy"] .toast-action-btn') === null)
    assert.ok(host.querySelector('[data-notice-id="n-bad"] .toast-action-btn') === null)
    await actClick(host.querySelector<HTMLButtonElement>('[data-notice-id="n-bad"] .toast-close-btn')!)
    assert.equal(dismissedIds[2], 'n-bad')

    // 2c) 5 条通知栈上限：最多渲染最新 4 条倒序
    const stackStore = makeTestStore({
      notices: [1, 2, 3, 4, 5].map((n) => ({
        id: `n-${n}`,
        type: 'notification',
        level: 'info' as const,
        title: `通知 ${n}`,
        createdAt: 4000 + n,
      })),
    })
    host = await mount(<HostStoreProviders value={stackStore}><ToastOverlay /></HostStoreProviders>)
    assert.deepEqual(
      [...host.querySelectorAll('.toast-item')].map((el) => el.getAttribute('data-notice-id')),
      ['n-5', 'n-4', 'n-3', 'n-2'],
    )

    // 2d) LocalizedText 通知按 locale 解析并去重
    const { notificationEventToToastNotice } = await import('../src/lib/use-sse-events.js')
    const localizedEvent = {
      type: 'notification' as const,
      level: 'warning' as const,
      title: { en: 'Auto-upgrade failed for node mac', 'zh-CN': '节点 mac 自动升级失败' },
      body: { en: 'Open node details.', 'zh-CN': '查看节点详情。' },
      view: 'nodes:mac',
    }
    const i18nStore = makeTestStore({ locale: 'zh-CN' })
    try {
      i18nStore.pushNotice(notificationEventToToastNotice(localizedEvent, i18nStore.translate))
      i18nStore.pushNotice(notificationEventToToastNotice(localizedEvent, i18nStore.translate))
      assert.equal(i18nStore.getNotices().length, 1)
      assert.equal(i18nStore.getNotices()[0]?.title, '节点 mac 自动升级失败')
      assert.equal(i18nStore.getNotices()[0]?.body, '查看节点详情。')
      assert.equal(i18nStore.getNotices()[0]?.view, 'nodes:mac')

      host = await mount(<HostStoreProviders value={i18nStore}><ToastOverlay /></HostStoreProviders>)
      assert.equal(host.querySelector('.toast-title')?.textContent, '节点 mac 自动升级失败')
      assert.equal(host.querySelector('.toast-body')?.textContent, '查看节点详情。')

      i18nStore.setLocale('en')
      const enNotice = notificationEventToToastNotice(localizedEvent, i18nStore.translate)
      assert.ok(enNotice.title === 'Auto-upgrade failed for node mac' && enNotice.body === 'Open node details.')
    } finally {
      i18nStore.dispose()
    }

    // 3) Sidebar 折叠 / 展开按钮联动 toggleSidebarCollapsed
    let toggleCount = 0
    for (const [collapsed, btnSel] of [[false, '.desktop-sidebar-collapse-btn'],
      [true, '.desktop-sidebar-expand-btn']] as const) {
      const s = makeTestStore({ sidebarCollapsed: collapsed })
      ;(s.actions as unknown as { toggleSidebarCollapsed: () => void }).toggleSidebarCollapsed = () => {
        toggleCount += 1
        s.actions.setSidebarCollapsed(!collapsed)
      }
      host = await mount(<HostStoreProviders value={s}><Sidebar /></HostStoreProviders>)
      await actClick(host.querySelector<HTMLButtonElement>(btnSel)!)
    }
    assert.equal(toggleCount, 2)
  })
})
