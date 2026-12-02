/**
 * useCenterDrawerNavigation 机制测试（直接挂载 hook 宿主 + 真实 external store）：
 * - 当前目标：主屏 / 分屏各取其位，异类目标归 null；
 * - 选中项：id -> 列表项解析、`new` 保留段进入新建态、由此推导抽屉开合；
 * - select / openCreate / close / navigate 一律寻址当前窗格（分屏携带 `split: true`，`history` 透传）；
 * - toggleSplit：以当前目标镜像开分屏（含 buildTarget 不产生的 tab 等字段，无选中时回落裸列表目标），
 *   已有分屏则关闭，分屏内转为 onCloseSplit。
 * 各中心自身的 tab / scope / 领域差异由对应 center 测试覆盖，此处不重复。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import {
  HelmxExternalStoreContext,
  makeTestStore,
  type TestStoreOverrides,
} from './helpers/store.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')

import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import type { ResolvedTarget } from '../src/lib/types.js'
import {
  useCenterDrawerNavigation,
  useCenterTarget,
  type CenterDrawerNavigation,
  type CenterTargetKind,
  type UseCenterDrawerNavigationOptions,
} from '../src/ui/use-center-drawer-navigation.js'

interface Item {
  id: string
}

const ITEMS: Item[] = [{ id: 'a' }, { id: 'b' }]

const nodesTarget = (nodeId?: string): ResolvedTarget => (nodeId !== undefined ? { kind: 'nodes', nodeId } : { kind: 'nodes' })
const modelsTarget = (providerId?: string): ResolvedTarget => ({ kind: 'models', ...(providerId !== undefined ? { providerId } : {}) })

type NavOptions<K extends CenterTargetKind, T extends Item> = UseCenterDrawerNavigationOptions<K, T>

interface OpenCall {
  target: unknown
  opts: unknown
}

interface Harness<K extends CenterTargetKind, T extends Item> {
  store: HelmxExternalStore
  nav: () => CenterDrawerNavigation<K, T>
  probedTarget: () => ResolvedTarget | null
  calls: () => OpenCall[]
  unmount: () => void
}

/** afterEach 只需要卸载能力；具体泛型形态由各用例持有。 */
let mounted: { unmount: () => void } | null = null

function mount<K extends CenterTargetKind, T extends Item>(
  options: NavOptions<K, T>,
  overrides: TestStoreOverrides = {},
): Harness<K, T> {
  const store = makeTestStore(overrides)
  const calls: OpenCall[] = []
  const realOpenTarget = store.actions.openTarget
  ;(store.actions as unknown as { openTarget: typeof realOpenTarget }).openTarget = (target, opts) => {
    calls.push({ target, opts })
    realOpenTarget(target, opts)
  }
  let nav: CenterDrawerNavigation<K, T> | null = null
  let probedTarget: ResolvedTarget | null = null
  const Probe = (): null => {
    probedTarget = useCenterTarget(options.kind, options.isSplit)
    nav = useCenterDrawerNavigation(options)
    return null
  }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => {
    root.render(React.createElement(HelmxExternalStoreContext.Provider, { value: store }, React.createElement(Probe)))
  })
  const h: Harness<K, T> = {
    store,
    nav: () => nav!,
    probedTarget: () => probedTarget,
    calls: () => calls,
    unmount: () => {
      act(() => root.unmount())
      host.remove()
    },
  }
  mounted = h
  return h
}

/** 节点形态（单 id 字段）宿主：默认主屏、无新建。 */
function mountNodes(options: Partial<NavOptions<'nodes', Item>> = {}, overrides: TestStoreOverrides = {}): Harness<'nodes', Item> {
  return mount<'nodes', Item>(
    {
      kind: 'nodes',
      isSplit: false,
      items: ITEMS,
      readSelectedId: (target) => target.nodeId,
      buildTarget: (nodeId) => ({ kind: 'nodes', ...(nodeId !== undefined ? { nodeId } : {}) }),
      ...options,
    },
    overrides,
  )
}

/** 在宿主 store 中切换分屏目标（经真实 openTarget，与组件同链路）。 */
function setSplit(h: { store: HelmxExternalStore }, target: ResolvedTarget | null): void {
  act(() => {
    if (target === null) h.store.navActions.closeRightStage()
    else h.store.actions.openTarget(target, { split: true })
  })
}

afterEach(() => {
  mounted?.unmount()
  mounted = null
  resetHappyDom()
}, { timeout: 60_000 })

test('useCenterDrawerNavigation：主屏按 primaryTarget 解析选中项；未知 id 与异类目标均关闭抽屉', { timeout: 60_000 }, () => {
  const h = mountNodes({}, { primaryTarget: { kind: 'nodes', nodeId: 'b' } })
  assert.deepEqual(h.probedTarget(), { kind: 'nodes', nodeId: 'b' })
  assert.deepEqual(h.nav().target, { kind: 'nodes', nodeId: 'b' })
  assert.equal(h.nav().selectedId, 'b')
  assert.equal(h.nav().selectedItem, ITEMS[1])
  assert.equal(h.nav().isCreating, false)
  assert.equal(h.nav().isDrawerOpen, true)
  assert.equal(h.nav().isSplitActive, false, '无分屏时 split 开关处于未激活态')

  // 列表尚未包含该 id（加载中或失效深链）：保持关闭，不编造选中项
  act(() => h.store.navActions.applyPrimaryTarget({ kind: 'nodes', nodeId: 'missing' }))
  assert.equal(h.nav().selectedId, 'missing')
  assert.equal(h.nav().selectedItem, null)
  assert.equal(h.nav().isDrawerOpen, false)

  // 窗格显示异类目标：当前目标归 null
  act(() => h.store.navActions.applyPrimaryTarget({ kind: 'profiles', profileId: 'x' }))
  assert.equal(h.probedTarget(), null)
  assert.equal(h.nav().target, null)
  assert.equal(h.nav().selectedId, undefined)
  assert.equal(h.nav().isDrawerOpen, false)
})

test('useCenterDrawerNavigation：分屏内读 rightTarget，select / close / navigate 携带 split: true 且不触碰主屏', { timeout: 60_000 }, () => {
  let closed = 0
  const h = mountNodes(
    { isSplit: true, onCloseSplit: () => { closed += 1 } },
    {
      primaryTarget: { kind: 'nodes', nodeId: 'a' },
      rightTarget: { kind: 'nodes', nodeId: 'b' },
    },
  )
  assert.deepEqual(h.nav().target, { kind: 'nodes', nodeId: 'b' }, '分屏内选中项来自 rightTarget 而非主屏')
  assert.equal(h.nav().selectedItem, ITEMS[1])
  assert.equal(h.nav().isDrawerOpen, true)
  assert.equal(h.nav().isSplitActive, true)

  act(() => h.nav().select('a'))
  assert.deepEqual(h.calls().at(-1), { target: { kind: 'nodes', nodeId: 'a' }, opts: { split: true } })
  assert.deepEqual(h.store.getLocationTargetsSlice().rightTarget, { kind: 'nodes', nodeId: 'a' })
  assert.deepEqual(h.store.getLocationTargetsSlice().primaryTarget, { kind: 'nodes', nodeId: 'a' }, '主屏目标保持不变')

  act(() => h.nav().navigate(nodesTarget(), { history: 'replace' }))
  assert.deepEqual(h.calls().at(-1), { target: { kind: 'nodes' }, opts: { split: true, history: 'replace' } })
  assert.equal(h.nav().isDrawerOpen, false)

  const beforeOpenCreate = h.calls().length
  act(() => h.nav().openCreate())
  assert.equal(h.calls().length, beforeOpenCreate, '未声明 createId：openCreate 不产生任何导航')

  // 分屏内的开关退化为关闭本分屏，绝不在分屏内再开一层
  act(() => h.nav().toggleSplit())
  assert.equal(closed, 1)

  // 分屏显示异类目标：同样归 null
  setSplit(h, { kind: 'conversation', conversationId: 7 })
  assert.equal(h.nav().target, null)
  assert.equal(h.nav().isDrawerOpen, false)
})

test('useCenterDrawerNavigation：createId 保留段进入新建态并打开抽屉；未声明 createId 时 new 只是普通 id', { timeout: 60_000 }, () => {
  const creating = mountNodes({ createId: 'new' }, { primaryTarget: { kind: 'nodes', nodeId: 'new' } })
  assert.equal(creating.nav().selectedId, 'new')
  assert.equal(creating.nav().selectedItem, null)
  assert.equal(creating.nav().isCreating, true)
  assert.equal(creating.nav().isDrawerOpen, true)

  act(() => creating.nav().close())
  assert.deepEqual(creating.calls().at(-1), { target: { kind: 'nodes' }, opts: undefined }, '非分屏不传导航选项')
  assert.equal(creating.nav().isDrawerOpen, false)

  act(() => creating.nav().openCreate())
  assert.deepEqual(creating.calls().at(-1), { target: { kind: 'nodes', nodeId: 'new' }, opts: undefined })
  assert.equal(creating.nav().isCreating, true)
  creating.unmount()

  const plain = mountNodes({}, { primaryTarget: { kind: 'nodes', nodeId: 'new' } })
  assert.equal(plain.nav().isCreating, false)
  assert.equal(plain.nav().isDrawerOpen, false)
})

test('useCenterDrawerNavigation：navigate 透传 history 且允许跨中心目标', { timeout: 60_000 }, () => {
  const h = mountNodes({}, { primaryTarget: { kind: 'nodes', nodeId: 'b' } })
  act(() => h.nav().navigate({ kind: 'skills', skillId: 'git-commit' }, { history: 'push' }))
  assert.deepEqual(h.calls().at(-1), { target: { kind: 'skills', skillId: 'git-commit' }, opts: { history: 'push' } })
  assert.deepEqual(h.store.getLocationTargetsSlice().primaryTarget, { kind: 'skills', skillId: 'git-commit' })
  assert.equal(h.nav().target, null, '主屏切走后当前中心目标为 null')
})

test('useCenterDrawerNavigation：toggleSplit 镜像当前目标开分屏（含 buildTarget 不产生的 tab 字段）、已开则关闭', { timeout: 60_000 }, () => {
  const h = mount<'models', Item>(
    {
      kind: 'models',
      isSplit: false,
      items: ITEMS,
      readSelectedId: (target) => target.providerId,
      buildTarget: (providerId) => ({ kind: 'models', ...(providerId !== undefined ? { providerId } : {}) }),
    },
    { primaryTarget: { kind: 'models', providerId: 'b', tab: 'defaults' } },
  )
  assert.equal(h.nav().isDrawerOpen, true)
  assert.equal(h.nav().isSplitActive, false)

  // 镜像当前目标：defaults 页签随分屏保留（buildTarget 本身从不产出 tab）
  act(() => h.nav().toggleSplit())
  assert.deepEqual(h.calls().at(-1), { target: { kind: 'models', providerId: 'b', tab: 'defaults' }, opts: { split: true } })
  assert.deepEqual(h.store.getLocationTargetsSlice().rightTarget, { kind: 'models', providerId: 'b', tab: 'defaults' })
  assert.equal(h.nav().isSplitActive, true)

  // 已有分屏：开关转为关闭分屏
  act(() => h.nav().toggleSplit())
  assert.equal(h.store.getLocationTargetsSlice().rightTarget, null)
  assert.equal(h.nav().isSplitActive, false)

  // 无选中：镜像裸列表目标（仅 defaults 页签）
  act(() => h.store.navActions.applyPrimaryTarget({ kind: 'models', tab: 'defaults' }))
  assert.equal(h.nav().isDrawerOpen, false)
  act(() => h.nav().toggleSplit())
  assert.deepEqual(h.calls().at(-1), { target: { kind: 'models', tab: 'defaults' }, opts: { split: true } })

  // 异类主屏：回落 buildTarget() 的裸列表目标
  act(() => h.store.navActions.applyPrimaryTarget({ kind: 'conversation', conversationId: 1 }))
  act(() => h.store.navActions.closeRightStage())
  act(() => h.nav().toggleSplit())
  assert.deepEqual(h.calls().at(-1), { target: modelsTarget(), opts: { split: true } })
  assert.deepEqual(h.store.getLocationTargetsSlice().rightTarget, { kind: 'models' })
})
