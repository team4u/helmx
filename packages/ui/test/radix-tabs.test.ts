import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { Screen, ScreenToolbar, SearchBox, SegmentedControl, TabCount, Tabs, TabsContent, TabsList, TabsTrigger } from '../src/index.js'
import { actClick, actEvent, actKey, actRender, flushMacrotask, flushMicrotasks, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

const e = React.createElement
afterEach(() => resetHappyDom())

const assertMatches = (html: string, patterns: readonly RegExp[]) => { for (const re of patterns) assert.match(html, re) }
const simpleTabs = (props: Record<string, unknown>, triggers: Array<{ value: string; label: string; disabled?: boolean }>, listLabel?: string) =>
  e(Tabs, props as React.ComponentProps<typeof Tabs>,
    e(TabsList, listLabel ? { 'aria-label': listLabel } : null,
      ...triggers.map((t) => e(TabsTrigger, { key: t.value, value: t.value, disabled: t.disabled }, t.label))))

const makeControlledTabs = (items: Array<{ value: string; label: string }>, changes: string[], extra?: { variant?: 'underline' | 'segmented' | 'pills'; listLabel?: string }) =>
  function ControlledTabs() {
    const [val, setVal] = React.useState(items[0]!.value)
    return simpleTabs({ value: val, variant: extra?.variant, onValueChange: (next: string) => { changes.push(next); setVal(next) } }, items, extra?.listLabel)
  }

test('SSR：Tabs 默认下划线、variant="segmented"、variant="pills" 与 SegmentedControl 语义与类名契约', () => {
  assertMatches(
    renderToString(e(Tabs, { value: 'tab1' },
      e(TabsList, { 'aria-label': 'Main navigation' }, e(TabsTrigger, { value: 'tab1' }, '选项卡一'), e(TabsTrigger, { value: 'tab2' }, '选项卡二')),
      e(TabsContent, { value: 'tab1' }, '内容一'), e(TabsContent, { value: 'tab2' }, '内容二'))),
    [/role="tablist"/, /role="tab"/, /role="tabpanel"/, /class="[^"]*tabs-bar[^"]*"/, /class="[^"]*tab-btn[^"]*tab-btn-active[^"]*"/, /data-state="active"/, /data-state="inactive"/, /aria-selected="true"/, /aria-selected="false"/, /内容一/],
  )
  assertMatches(
    renderToString(simpleTabs({ value: 'rich', variant: 'segmented' }, [{ value: 'rich', label: 'Rich text' }, { value: 'source', label: '源码' }], 'View mode')),
    [/class="[^"]*segmented-control[^"]*"/, /class="[^"]*segmented-control-btn[^"]*is-active[^"]*"/, /data-state="active"/],
  )
  assertMatches(
    renderToString(e(SegmentedControl, { value: 'all', 'aria-label': '状态筛选', className: 'provider-filters', items: [{ value: 'all', label: '全部', title: '查看全部供应商' }, { value: 'configured', label: '已配置', disabled: true }, { value: 'unconfigured', label: '待配置' }] })),
    [/class="[^"]*segmented-control[^"]*provider-filters[^"]*"/, /data-state="active"/, /title="查看全部供应商"/, /disabled=""/, /data-disabled=""/],
  )
  assertMatches(
    renderToString(simpleTabs({ value: 'enabled', variant: 'pills' }, [{ value: 'all', label: 'All' }, { value: 'enabled', label: 'Enabled' }, { value: 'disabled', label: 'Disabled', disabled: true }], 'Filter plugins')),
    [/class="[^"]*helmx-tabs-pills[^"]*"/, /class="[^"]*tabs-pills[^"]*"/, /role="tablist"/, /class="[^"]*tabs-pill[^"]*is-active[^"]*"/, /data-state="active"/, /aria-selected="true"/, /data-disabled=""/],
  )
})

test('DOM：SegmentedControl 受控点击、禁用项拦截与 Tabs underline 复合组件激活切换', async () => {
  const changes: string[] = []
  await withMountedRoot(e(SegmentedControl, { value: 'rich', onValueChange: (v: string) => changes.push(v), items: [{ value: 'rich', label: 'Rich text' }, { value: 'source', label: '源码' }] }), async ({ host }) => {
    const buttons = host.querySelectorAll('button')
    assert.deepEqual([buttons.length, buttons[0]?.getAttribute('data-state'), buttons[1]?.getAttribute('data-state')], [2, 'active', 'inactive'])
    await actClick(buttons[1])
    assert.deepEqual(changes, ['source'])
  })

  const disabledChanges: string[] = []
  await withMountedRoot(e(SegmentedControl, { value: 'a', onValueChange: (v: string) => disabledChanges.push(v), items: [{ value: 'a', label: '选项 A' }, { value: 'b', label: '选项 B (禁用)', disabled: true }] }), async ({ host }) => {
    const buttons = host.querySelectorAll('button')
    assert.equal(buttons[1]?.disabled, true)
    await actClick(buttons[1])
    assert.deepEqual(disabledChanges, [])
  })

  const underlineChanges: string[] = []
  await withMountedRoot(simpleTabs({ value: 'basic', variant: 'underline', onValueChange: (v: string) => underlineChanges.push(v) }, [{ value: 'basic', label: '基础信息' }, { value: 'system', label: 'SYSTEM.md' }, { value: 'memory', label: 'MEMORY.md' }]), async ({ host }) => {
    const triggers = host.querySelectorAll('button')
    assert.ok(triggers.length === 3 && triggers[0]?.getAttribute('data-state') === 'active' && triggers[0]?.classList.contains('tab-btn-active'))
    await actClick(triggers[1])
    assert.deepEqual(underlineChanges, ['system'])
  })
})

test('键盘导航：ArrowRight/ArrowLeft 自动激活、manual 模式 Enter/Space 与 roving tabindex', async () => {
  let currentTab = 'tab1'
  await withMountedRoot(simpleTabs({ defaultValue: 'tab1', onValueChange: (v: string) => (currentTab = v) }, [{ value: 'tab1', label: '选项 1' }, { value: 'tab2', label: '选项 2' }, { value: 'tab3', label: '选项 3' }]), async ({ host }) => {
    const triggers = host.querySelectorAll('button')
    assert.equal(triggers.length, 3)
    await actRender(() => triggers[0]?.focus())
    for (const [key, expected] of [['ArrowRight', 'tab2'], ['ArrowRight', 'tab3'], ['ArrowLeft', 'tab2']] as const) {
      await actKey(document.activeElement as HTMLElement, key)
      await flushMacrotask(20)
      assert.equal(currentTab, expected)
    }
  })

  let manualTab = 'first'
  await withMountedRoot(simpleTabs({ defaultValue: 'first', activationMode: 'manual', onValueChange: (v: string) => (manualTab = v) }, [{ value: 'first', label: 'First' }, { value: 'second', label: 'Second' }]), async ({ host }) => {
    const triggers = host.querySelectorAll('button')
    await actRender(() => triggers[1]?.focus())
    await actKey(triggers[1]!, 'Enter')
    assert.equal(manualTab, 'second')
    await actRender(() => triggers[0]?.focus())
    await actKey(triggers[0]!, ' ')
    assert.equal(manualTab, 'first')
  })

  await withMountedRoot(simpleTabs({ defaultValue: 't2' }, [{ value: 't1', label: 'T1' }, { value: 't2', label: 'T2' }, { value: 't3', label: 'T3' }]), async ({ host }) => {
    const triggers = [...host.querySelectorAll('button')]
    await actRender(() => triggers[1]?.focus())
    assert.deepEqual(triggers.map((t) => t.getAttribute('tabindex')), ['-1', '0', '-1'])
  })
})

test('DOM：Tabs variant="pills" mousedown+click 去重、方向键、roving tabindex 与程序化 .click()', async () => {
  const changes: string[] = []
  await withMountedRoot(e(makeControlledTabs([{ value: 'all', label: 'All' }, { value: 'local', label: 'Local' }, { value: 'remote', label: 'Remote' }], changes, { variant: 'pills', listLabel: 'Category filters' })), async ({ host }) => {
    const getTriggers = () => [...host.querySelectorAll<HTMLButtonElement>('.tabs-pill')]
    const isActive = (el: HTMLButtonElement) => el.getAttribute('aria-selected') === 'true' && el.getAttribute('data-state') === 'active' && el.classList.contains('is-active')
    assert.ok(getTriggers().length === 3 && isActive(getTriggers()[0]!))

    await actRender(() => {
      const target = getTriggers()[1]!
      target.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }))
      target.dispatchEvent(new MouseEvent('click', { button: 0, bubbles: true }))
    })
    assert.deepEqual(changes, ['local'])
    assert.ok(isActive(getTriggers()[1]!) && !getTriggers()[0]!.classList.contains('is-active'))

    await actRender(() => getTriggers()[1]!.focus())
    assert.deepEqual(getTriggers().map((t) => t.getAttribute('tabindex')), ['-1', '0', '-1'])

    await actKey(getTriggers()[1]!, 'ArrowRight')
    await flushMacrotask(20)
    assert.deepEqual(changes, ['local', 'remote'])
    assert.ok(isActive(getTriggers()[2]!))

    await actKey(document.activeElement as HTMLElement, 'ArrowLeft')
    await flushMacrotask(20)
    assert.deepEqual(changes, ['local', 'remote', 'local'])
    assert.equal(getTriggers()[1]!.getAttribute('aria-selected'), 'true')

    await actClick(getTriggers()[0])
    assert.deepEqual(changes, ['local', 'remote', 'local', 'all'])
    assert.equal(getTriggers()[0]!.getAttribute('aria-selected'), 'true')
  })
})

test('DOM：ScreenToolbar 组合 Radix Tabs pills + TabCount + SearchBox 与 Screen(topbar) aria-controls 契约', async () => {
  const selected: string[] = []
  function ToolbarHarness({ withScreen }: { withScreen: boolean }) {
    const panelId = React.useId()
    const [query, setQuery] = React.useState('')
    const [activePill, setActivePill] = React.useState('all')
    const pills = withScreen
      ? [{ key: 'all', label: 'All', count: 2 }, { key: 'enabled', label: 'Enabled', count: 1 }]
      : [{ key: 'all', label: 'All', count: 5 }, { key: 'enabled', label: 'Enabled', count: 3 }, { key: 'disabled', label: 'Disabled', count: 2 }]
    const toolbar = e(ScreenToolbar, {
      label: 'Status filter',
      actions: e(SearchBox, { variant: 'toolbar', size: 'sm', value: query, onChange: setQuery, placeholder: 'Search items', ariaLabel: 'Search items', clearLabel: 'Clear' }),
    }, e(Tabs, { value: activePill, onValueChange: (k: string) => { selected.push(k); setActivePill(k) }, variant: 'pills', size: 'sm' },
      e(TabsList, { 'aria-label': 'Status filter' },
        pills.map((p) => e(TabsTrigger, { key: p.key, value: p.key, 'aria-controls': withScreen ? panelId : undefined }, e('span', null, p.label), e(TabCount, null, p.count))))))
    return withScreen
      ? e(Screen, { topbar: true, dataView: 'test-center', icon: 'layers', title: 'Test Center', bodyId: panelId, bodyRole: 'tabpanel', toolbar }, e('div', { className: 'test-center-cards' }, 'Cards'))
      : toolbar
  }

  await withMountedRoot(e(ToolbarHarness, { withScreen: false }), async ({ host }) => {
    assert.ok(host.querySelector('.search-box.search-box-toolbar.search-box-sm') !== null)
    assert.equal(host.querySelector<HTMLElement>('.tabs-pills[role="tablist"]')?.getAttribute('aria-label'), 'Status filter')
    const renderedPills = [...host.querySelectorAll<HTMLButtonElement>('.tabs-pill[role="tab"]')]
    assert.ok(renderedPills.length === 3 && renderedPills[0]!.getAttribute('aria-selected') === 'true' && host.querySelectorAll('.helmx-tab-count.tabular-nums').length === 3 && renderedPills.every((p) => !p.hasAttribute('aria-controls')))

    await actRender(() => renderedPills[0]!.focus())
    await actKey(renderedPills[0]!, 'ArrowRight')
    await flushMacrotask(20)
    assert.deepEqual(selected, ['enabled'])
    assert.deepEqual([renderedPills[1]!.getAttribute('aria-selected'), renderedPills[1]!.getAttribute('data-state'), renderedPills[1]!.getAttribute('tabindex'), renderedPills[0]!.getAttribute('tabindex')], ['true', 'active', '0', '-1'])
  })

  await withMountedRoot(e(ToolbarHarness, { withScreen: true }), ({ host }) => {
    const tabs = [...host.querySelectorAll<HTMLElement>('[role="tab"]')]
    assert.equal(tabs.length, 2)
    for (const tab of tabs) {
      const controlsId = tab.getAttribute('aria-controls')
      assert.ok(controlsId && host.querySelector(`[id="${CSS.escape(controlsId)}"]`)?.getAttribute('role') === 'tabpanel')
    }
  })
})

test('DOM：Ctrl/右键拒绝、异步受控 keydown+click 去重、受控/非受控 .click() 与 TabsList scrollable', async () => {
  const items = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]
  const rejectChanges: string[] = []
  await withMountedRoot(e(makeControlledTabs(items, rejectChanges, { listLabel: 'Filter' })), async ({ host }) => {
    const [, tabB] = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    for (const init of [{ button: 0, ctrlKey: true, bubbles: true, cancelable: true }, { button: 2, bubbles: true, cancelable: true }]) {
      await actRender(() => { tabB!.dispatchEvent(new MouseEvent('mousedown', init)); tabB!.dispatchEvent(new MouseEvent('click', init)) })
      assert.deepEqual([rejectChanges, tabB!.getAttribute('aria-selected')], [[], 'false'])
    }
  })

  for (const [key, label] of [['Enter', 'Async Enter'], [' ', 'Async Space']] as const) {
    const changes: string[] = []
    await withMountedRoot(simpleTabs({ value: 'a', onValueChange: (next: string) => changes.push(next) }, items, label), async ({ host }) => {
      const [, tabB] = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      await actRender(() => {
        tabB!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
        tabB!.dispatchEvent(new MouseEvent('click', { button: 0, bubbles: true, cancelable: true }))
      })
      assert.deepEqual(changes, ['b'])
    })
  }

  const controlledChanges: string[] = []
  await withMountedRoot(e(makeControlledTabs(items, controlledChanges, { listLabel: 'Controlled click' })), async ({ host, rerender }) => {
    const tabs = () => [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    await actClick(tabs()[1])
    assert.equal(tabs()[1]!.getAttribute('aria-selected'), 'true')
    await actClick(tabs()[0])
    await actKey(tabs()[1]!, 'Enter')
    await actKey(tabs()[0]!, 'Enter')
    await actClick(tabs()[1])
    assert.deepEqual(controlledChanges, ['b', 'a', 'b', 'a', 'b'])

    const uncontrolledChanges: string[] = []
    await rerender(simpleTabs({ defaultValue: 'a', onValueChange: (next: string) => uncontrolledChanges.push(next) }, items, 'Uncontrolled'))
    await actClick(tabs()[1])
    assert.deepEqual([uncontrolledChanges, tabs()[1]!.getAttribute('aria-selected')], [['b'], 'true'])
  })

  const ScrollableTabs = ({ count }: { count: number }) =>
    e(Tabs, { value: 't1', variant: 'underline', size: 'sm' },
      e(TabsList, { scrollable: true, 'aria-label': 'Scrollable tabs' },
        e(TabsTrigger, { value: 't1' }, e('span', null, 'Artifacts'), e(TabCount, null, count)),
        e(TabsTrigger, { value: 't2' }, 'Changes')))

  await withMountedRoot(e(ScrollableTabs, { count: 2 }), async ({ host, rerender }) => {
    const listEl = host.querySelector<HTMLElement>('.tabs-bar.helmx-tabs-scrollable.helmx-scroll-fade-x')!
    let cw = 240, sw = 240, sl = 0
    Object.defineProperty(listEl, 'clientWidth', { configurable: true, get: () => cw })
    Object.defineProperty(listEl, 'scrollWidth', { configurable: true, get: () => sw })
    Object.defineProperty(listEl, 'scrollLeft', { configurable: true, get: () => sl })
    const overflow = () => [listEl.getAttribute('data-overflow-left'), listEl.getAttribute('data-overflow-right')]

    await actEvent(window, new Event('resize'))
    assert.deepEqual(overflow(), [null, null])
    sw = 420
    await rerender(e(ScrollableTabs, { count: 123456 }))
    await flushMicrotasks(1)
    await flushMacrotask(0)
    assert.deepEqual(overflow(), [null, 'true'])
    sl = 90
    await actEvent(listEl, new Event('scroll'))
    assert.deepEqual(overflow(), ['true', 'true'])
    sl = 180
    await actEvent(listEl, new Event('scroll'))
    assert.deepEqual(overflow(), ['true', null])
    sl = 0; cw = 440
    await actEvent(window, new Event('resize'))
    assert.deepEqual(overflow(), [null, null])
  })
})
