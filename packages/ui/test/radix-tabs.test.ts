import './helpers/register-happy-dom.js'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import {
  actClick,
  actEvent,
  actKey,
  actRender,
  ensureHappyDom,
  flushMacrotask,
  flushMicrotasks,
  resetHappyDom,
  withMountedRoot,
} from './helpers/dom-harness.js'

ensureHappyDom()
const {
  Screen,
  ScreenToolbar,
  SearchBox,
  SegmentedControl,
  TabCount,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} = await import('../src/index.js')

const e = React.createElement

afterEach(() => {
  resetHappyDom()
})

function simpleTabs(
  props: Record<string, unknown>,
  triggers: Array<{ value: string; label: string; disabled?: boolean }>,
  listLabel?: string,
) {
  return e(
    Tabs,
    props as React.ComponentProps<typeof Tabs>,
    e(
      TabsList,
      listLabel ? { 'aria-label': listLabel } : null,
      ...triggers.map((t) => e(TabsTrigger, { key: t.value, value: t.value, disabled: t.disabled }, t.label)),
    ),
  )
}

function makeControlledTabs(
  items: Array<{ value: string; label: string }>,
  changes: string[],
  extra?: { variant?: 'underline' | 'segmented' | 'pills'; listLabel?: string },
) {
  return function ControlledTabs() {
    const [val, setVal] = React.useState(items[0]!.value)
    return simpleTabs(
      {
        value: val,
        variant: extra?.variant,
        onValueChange: (next: string) => {
          changes.push(next)
          setVal(next)
        },
      },
      items,
      extra?.listLabel,
    )
  }
}

test('SSR：Tabs 默认下划线、variant="segmented"、variant="pills" 与 SegmentedControl 语义与类名契约', () => {
  const underlineHtml = renderToString(
    e(
      Tabs,
      { value: 'tab1' },
      e(
        TabsList,
        { 'aria-label': 'Main navigation' },
        e(TabsTrigger, { value: 'tab1' }, '选项卡一'),
        e(TabsTrigger, { value: 'tab2' }, '选项卡二'),
      ),
      e(TabsContent, { value: 'tab1' }, '内容一'),
      e(TabsContent, { value: 'tab2' }, '内容二'),
    ),
  )
  for (const re of [
    /role="tablist"/,
    /role="tab"/,
    /role="tabpanel"/,
    /class="[^"]*tabs-bar[^"]*"/,
    /class="[^"]*tab-btn[^"]*tab-btn-active[^"]*"/,
    /data-state="active"/,
    /data-state="inactive"/,
    /aria-selected="true"/,
    /aria-selected="false"/,
    /内容一/,
  ]) {
    assert.match(underlineHtml, re)
  }

  const segHtml = renderToString(
    simpleTabs(
      { value: 'rich', variant: 'segmented' },
      [
        { value: 'rich', label: 'Rich text' },
        { value: 'source', label: '源码' },
      ],
      'View mode',
    ),
  )
  assert.match(segHtml, /class="[^"]*segmented-control[^"]*"/)
  assert.match(segHtml, /class="[^"]*segmented-control-btn[^"]*is-active[^"]*"/)
  assert.match(segHtml, /data-state="active"/)

  const segCompHtml = renderToString(
    e(SegmentedControl, {
      value: 'all',
      'aria-label': '状态筛选',
      className: 'provider-filters',
      items: [
        { value: 'all', label: '全部', title: '查看全部供应商' },
        { value: 'configured', label: '已配置', disabled: true },
        { value: 'unconfigured', label: '待配置' },
      ],
    }),
  )
  for (const re of [
    /class="[^"]*segmented-control[^"]*provider-filters[^"]*"/,
    /data-state="active"/,
    /title="查看全部供应商"/,
    /disabled=""/,
    /data-disabled=""/,
  ]) {
    assert.match(segCompHtml, re)
  }

  const pillsHtml = renderToString(
    simpleTabs(
      { value: 'enabled', variant: 'pills' },
      [
        { value: 'all', label: 'All' },
        { value: 'enabled', label: 'Enabled' },
        { value: 'disabled', label: 'Disabled', disabled: true },
      ],
      'Filter plugins',
    ),
  )
  for (const re of [
    /class="[^"]*helmx-tabs-pills[^"]*"/,
    /class="[^"]*tabs-pills[^"]*"/,
    /role="tablist"/,
    /class="[^"]*tabs-pill[^"]*is-active[^"]*"/,
    /data-state="active"/,
    /aria-selected="true"/,
    /data-disabled=""/,
  ]) {
    assert.match(pillsHtml, re)
  }
})

test('DOM：SegmentedControl 受控点击、禁用项拦截与 Tabs underline 复合组件激活切换', async () => {
  const changes: string[] = []
  await withMountedRoot(
    e(SegmentedControl, {
      value: 'rich',
      onValueChange: (val: string) => changes.push(val),
      items: [
        { value: 'rich', label: 'Rich text' },
        { value: 'source', label: '源码' },
      ],
    }),
    async ({ host }) => {
      const buttons = host.querySelectorAll('button')
      assert.equal(buttons.length, 2)
      assert.equal(buttons[0]?.getAttribute('data-state'), 'active')
      assert.equal(buttons[1]?.getAttribute('data-state'), 'inactive')
      await actClick(buttons[1])
      assert.deepEqual(changes, ['source'])
    },
  )

  const disabledChanges: string[] = []
  await withMountedRoot(
    e(SegmentedControl, {
      value: 'a',
      onValueChange: (val: string) => disabledChanges.push(val),
      items: [
        { value: 'a', label: '选项 A' },
        { value: 'b', label: '选项 B (禁用)', disabled: true },
      ],
    }),
    async ({ host }) => {
      const buttons = host.querySelectorAll('button')
      assert.equal(buttons[1]?.disabled, true)
      await actClick(buttons[1])
      assert.deepEqual(disabledChanges, [])
    },
  )

  const underlineChanges: string[] = []
  await withMountedRoot(
    simpleTabs(
      {
        value: 'basic',
        variant: 'underline',
        onValueChange: (val: string) => underlineChanges.push(val),
      },
      [
        { value: 'basic', label: '基础信息' },
        { value: 'system', label: 'SYSTEM.md' },
        { value: 'memory', label: 'MEMORY.md' },
      ],
    ),
    async ({ host }) => {
      const triggers = host.querySelectorAll('button')
      assert.equal(triggers.length, 3)
      assert.equal(triggers[0]?.getAttribute('data-state'), 'active')
      assert.ok(triggers[0]?.classList.contains('tab-btn-active'))
      await actClick(triggers[1])
      assert.deepEqual(underlineChanges, ['system'])
    },
  )
})

test('键盘导航：ArrowRight/ArrowLeft 自动激活、manual 模式 Enter/Space 与 roving tabindex', async () => {
  let currentTab = 'tab1'
  await withMountedRoot(
    simpleTabs(
      { defaultValue: 'tab1', onValueChange: (val: string) => (currentTab = val) },
      [
        { value: 'tab1', label: '选项 1' },
        { value: 'tab2', label: '选项 2' },
        { value: 'tab3', label: '选项 3' },
      ],
    ),
    async ({ host }) => {
      const triggers = host.querySelectorAll('button')
      assert.equal(triggers.length, 3)
      await actRender(() => triggers[0]?.focus())
      await actKey(triggers[0]!, 'ArrowRight')
      await flushMacrotask(20)
      assert.equal(currentTab, 'tab2')

      await actKey(document.activeElement as HTMLElement, 'ArrowRight')
      await flushMacrotask(20)
      assert.equal(currentTab, 'tab3')

      await actKey(document.activeElement as HTMLElement, 'ArrowLeft')
      await flushMacrotask(20)
      assert.equal(currentTab, 'tab2')
    },
  )

  let manualTab = 'first'
  await withMountedRoot(
    simpleTabs(
      { defaultValue: 'first', activationMode: 'manual', onValueChange: (val: string) => (manualTab = val) },
      [
        { value: 'first', label: 'First' },
        { value: 'second', label: 'Second' },
      ],
    ),
    async ({ host }) => {
      const triggers = host.querySelectorAll('button')
      await actRender(() => triggers[1]?.focus())
      await actKey(triggers[1]!, 'Enter')
      assert.equal(manualTab, 'second')

      await actRender(() => triggers[0]?.focus())
      await actKey(triggers[0]!, ' ')
      assert.equal(manualTab, 'first')
    },
  )

  await withMountedRoot(
    simpleTabs({ defaultValue: 't2' }, [
      { value: 't1', label: 'T1' },
      { value: 't2', label: 'T2' },
      { value: 't3', label: 'T3' },
    ]),
    async ({ host }) => {
      const triggers = host.querySelectorAll('button')
      await actRender(() => triggers[1]?.focus())
      assert.equal(triggers[0]?.getAttribute('tabindex'), '-1')
      assert.equal(triggers[1]?.getAttribute('tabindex'), '0')
      assert.equal(triggers[2]?.getAttribute('tabindex'), '-1')
    },
  )
})

test('DOM：Tabs variant="pills" mousedown+click 去重、方向键、roving tabindex 与程序化 .click()', async () => {
  const changes: string[] = []
  const ControlledPills = makeControlledTabs(
    [
      { value: 'all', label: 'All' },
      { value: 'local', label: 'Local' },
      { value: 'remote', label: 'Remote' },
    ],
    changes,
    { variant: 'pills', listLabel: 'Category filters' },
  )

  await withMountedRoot(e(ControlledPills), async ({ host }) => {
    const getTriggers = () => Array.from(host.querySelectorAll<HTMLButtonElement>('.tabs-pill'))
    assert.equal(getTriggers().length, 3)
    assert.equal(getTriggers()[0]!.getAttribute('aria-selected'), 'true')
    assert.equal(getTriggers()[0]!.getAttribute('data-state'), 'active')
    assert.ok(getTriggers()[0]!.classList.contains('is-active'))

    await actRender(() => {
      const target = getTriggers()[1]!
      target.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }))
      target.dispatchEvent(new MouseEvent('click', { button: 0, bubbles: true }))
    })
    assert.deepEqual(changes, ['local'])
    assert.equal(getTriggers()[1]!.getAttribute('aria-selected'), 'true')
    assert.equal(getTriggers()[1]!.getAttribute('data-state'), 'active')
    assert.ok(getTriggers()[1]!.classList.contains('is-active'))
    assert.equal(getTriggers()[0]!.classList.contains('is-active'), false)

    await actRender(() => getTriggers()[1]!.focus())
    assert.equal(getTriggers()[0]!.getAttribute('tabindex'), '-1')
    assert.equal(getTriggers()[1]!.getAttribute('tabindex'), '0')
    assert.equal(getTriggers()[2]!.getAttribute('tabindex'), '-1')

    await actKey(getTriggers()[1]!, 'ArrowRight')
    await flushMacrotask(20)
    assert.deepEqual(changes, ['local', 'remote'])
    assert.equal(getTriggers()[2]!.getAttribute('aria-selected'), 'true')
    assert.equal(getTriggers()[2]!.getAttribute('data-state'), 'active')
    assert.ok(getTriggers()[2]!.classList.contains('is-active'))

    await actKey(document.activeElement as HTMLElement, 'ArrowLeft')
    await flushMacrotask(20)
    assert.deepEqual(changes, ['local', 'remote', 'local'])
    assert.equal(getTriggers()[1]!.getAttribute('aria-selected'), 'true')

    await actClick(getTriggers()[0])
    assert.deepEqual(changes, ['local', 'remote', 'local', 'all'])
    assert.equal(getTriggers()[0]!.getAttribute('aria-selected'), 'true')
  })
})

test('DOM：ScreenToolbar 组合 Radix Tabs pills + TabCount + SearchBox toolbar(sm) 与方向键切换', async () => {
  const selected: string[] = []
  const pills = [
    { key: 'all' as const, label: 'All', count: 5 },
    { key: 'enabled' as const, label: 'Enabled', count: 3 },
    { key: 'disabled' as const, label: 'Disabled', count: 2 },
  ]
  function ToolbarHarness() {
    const [query, setQuery] = React.useState('')
    const [activePill, setActivePill] = React.useState<'all' | 'enabled' | 'disabled'>('all')
    return e(
      ScreenToolbar,
      {
        label: 'Status filter',
        actions: e(SearchBox, {
          variant: 'toolbar',
          size: 'sm',
          value: query,
          onChange: setQuery,
          placeholder: 'Search items',
          ariaLabel: 'Search items',
          clearLabel: 'Clear',
        }),
      },
      e(
        Tabs,
        {
          value: activePill,
          onValueChange: (key: string) => {
            selected.push(key)
            setActivePill(key as 'all' | 'enabled' | 'disabled')
          },
          variant: 'pills',
          size: 'sm',
        },
        e(
          TabsList,
          { 'aria-label': 'Status filter' },
          pills.map((pill) =>
            e(
              TabsTrigger,
              { key: pill.key, value: pill.key, 'aria-controls': undefined },
              e('span', null, pill.label),
              e(TabCount, null, pill.count),
            ),
          ),
        ),
      ),
    )
  }

  await withMountedRoot(e(ToolbarHarness), async ({ host }) => {
    assert.ok(host.querySelector('.search-box.search-box-toolbar.search-box-sm') !== null)
    const tablist = host.querySelector<HTMLElement>('.tabs-pills[role="tablist"]')
    assert.ok(tablist !== null)
    assert.equal(tablist.getAttribute('aria-label'), 'Status filter')

    const renderedPills = Array.from(host.querySelectorAll<HTMLButtonElement>('.tabs-pill[role="tab"]'))
    assert.equal(renderedPills.length, 3)
    assert.equal(renderedPills[0]!.getAttribute('aria-selected'), 'true')
    assert.equal(host.querySelectorAll('.helmx-tab-count.tabular-nums').length, 3)
    for (const pill of renderedPills) {
      assert.equal(pill.hasAttribute('aria-controls'), false)
    }

    await actRender(() => renderedPills[0]!.focus())
    await actKey(renderedPills[0]!, 'ArrowRight')
    await flushMacrotask(20)
    assert.deepEqual(selected, ['enabled'])
    assert.equal(renderedPills[1]!.getAttribute('aria-selected'), 'true')
    assert.equal(renderedPills[1]!.getAttribute('data-state'), 'active')
    assert.equal(renderedPills[1]!.getAttribute('tabindex'), '0')
    assert.equal(renderedPills[0]!.getAttribute('tabindex'), '-1')
  })
})

test('DOM：Screen(topbar) + ScreenToolbar 每个 [role="tab"] aria-controls 均指向真实 [role="tabpanel"]', async () => {
  function ShellToolbarHarness() {
    const panelId = React.useId()
    const [query, setQuery] = React.useState('')
    const [activePill, setActivePill] = React.useState<'all' | 'enabled'>('all')
    return e(
      Screen,
      {
        topbar: true,
        dataView: 'test-center',
        icon: 'layers',
        title: 'Test Center',
        bodyId: panelId,
        bodyRole: 'tabpanel',
        toolbar: e(
          ScreenToolbar,
          {
            label: 'Status filter',
            actions: e(SearchBox, {
              variant: 'toolbar',
              size: 'sm',
              value: query,
              onChange: setQuery,
              placeholder: 'Search',
              ariaLabel: 'Search',
              clearLabel: 'Clear',
            }),
          },
          e(
            Tabs,
            {
              value: activePill,
              onValueChange: (val: string) => setActivePill(val as 'all' | 'enabled'),
              variant: 'pills',
              size: 'sm',
            },
            e(
              TabsList,
              { 'aria-label': 'Status filter' },
              e(TabsTrigger, { value: 'all', 'aria-controls': panelId }, e('span', null, 'All'), e(TabCount, null, 2)),
              e(
                TabsTrigger,
                { value: 'enabled', 'aria-controls': panelId },
                e('span', null, 'Enabled'),
                e(TabCount, null, 1),
              ),
            ),
          ),
        ),
      },
      e('div', { className: 'test-center-cards' }, 'Cards'),
    )
  }

  await withMountedRoot(e(ShellToolbarHarness), async ({ host }) => {
    const tabs = Array.from(host.querySelectorAll<HTMLElement>('[role="tab"]'))
    assert.equal(tabs.length, 2)
    for (const tab of tabs) {
      const controlsId = tab.getAttribute('aria-controls')
      assert.ok(controlsId && controlsId.length > 0)
      const panel = host.querySelector(`[id="${CSS.escape(controlsId)}"]`)
      assert.ok(panel !== null)
      assert.equal(panel.getAttribute('role'), 'tabpanel')
    }
  })
})

test('DOM：TabsTrigger Ctrl-click 与非主按键 mousedown+click 被拒绝，绝不通过 fallback 激活', async () => {
  const changes: string[] = []
  const Harness = makeControlledTabs(
    [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B' },
    ],
    changes,
    { listLabel: 'Filter' },
  )

  await withMountedRoot(e(Harness), async ({ host }) => {
    const [, tabB] = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    assert.ok(tabB !== undefined)

    for (const init of [
      { button: 0, ctrlKey: true, bubbles: true, cancelable: true },
      { button: 2, bubbles: true, cancelable: true },
    ]) {
      await actRender(() => {
        tabB.dispatchEvent(new MouseEvent('mousedown', init))
        tabB.dispatchEvent(new MouseEvent('click', init))
      })
      assert.deepEqual(changes, [])
      assert.equal(tabB.getAttribute('aria-selected'), 'false')
    }
  })
})

test('DOM：受控父级异步未更新 value 时，keydown(Enter/Space) + click 各只触发一次 onValueChange', async () => {
  const items = [
    { value: 'a', label: 'A' },
    { value: 'b', label: 'B' },
  ]
  for (const [key, label] of [
    ['Enter', 'Async Enter'],
    [' ', 'Async Space'],
  ] as const) {
    const changes: string[] = []
    await withMountedRoot(
      simpleTabs({ value: 'a', onValueChange: (next: string) => changes.push(next) }, items, label),
      async ({ host }) => {
        const [, tabB] = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
        await actRender(() => {
          tabB!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
          tabB!.dispatchEvent(new MouseEvent('click', { button: 0, bubbles: true, cancelable: true }))
        })
        assert.deepEqual(changes, ['b'])
      },
    )
  }
})

test('DOM：受控/非受控纯程序化 .click() 及 keydown(Enter) 切走再切回后 .click() 均正常单次触发', async () => {
  const items = [
    { value: 'a', label: 'A' },
    { value: 'b', label: 'B' },
  ]
  const controlledChanges: string[] = []
  const ControlledHarness = makeControlledTabs(items, controlledChanges, { listLabel: 'Controlled click' })

  await withMountedRoot(e(ControlledHarness), async ({ host, rerender }) => {
    const tabs = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    await actClick(tabs()[1])
    assert.deepEqual(controlledChanges, ['b'])
    assert.equal(tabs()[1]!.getAttribute('aria-selected'), 'true')

    await actClick(tabs()[0])
    assert.deepEqual(controlledChanges, ['b', 'a'])

    await actKey(tabs()[1]!, 'Enter')
    assert.deepEqual(controlledChanges, ['b', 'a', 'b'])
    await actKey(tabs()[0]!, 'Enter')
    assert.deepEqual(controlledChanges, ['b', 'a', 'b', 'a'])
    await actClick(tabs()[1])
    assert.deepEqual(controlledChanges, ['b', 'a', 'b', 'a', 'b'])

    const uncontrolledChanges: string[] = []
    await rerender(
      simpleTabs(
        { defaultValue: 'a', onValueChange: (next: string) => uncontrolledChanges.push(next) },
        items,
        'Uncontrolled',
      ),
    )
    const uTabs = tabs()
    await actClick(uTabs[1])
    assert.deepEqual(uncontrolledChanges, ['b'])
    assert.equal(uTabs[1]!.getAttribute('aria-selected'), 'true')
  })
})

test('DOM：TabsList scrollable 在 resize/scroll 及动态文本变更时同步 data-overflow-left/right', async () => {
  function ScrollableTabsHarness({ count }: { count: number }) {
    return e(
      Tabs,
      { value: 't1', variant: 'underline', size: 'sm' },
      e(
        TabsList,
        { scrollable: true, 'aria-label': 'Scrollable tabs' },
        e(TabsTrigger, { value: 't1' }, e('span', null, 'Artifacts'), e(TabCount, null, count)),
        e(TabsTrigger, { value: 't2' }, 'Changes'),
      ),
    )
  }

  await withMountedRoot(e(ScrollableTabsHarness, { count: 2 }), async ({ host, rerender }) => {
    const listEl = host.querySelector<HTMLElement>('.tabs-bar.helmx-tabs-scrollable.helmx-scroll-fade-x')!
    assert.ok(listEl !== null)

    let mockClientWidth = 240
    let mockScrollWidth = 240
    let mockScrollLeft = 0
    Object.defineProperty(listEl, 'clientWidth', { configurable: true, get: () => mockClientWidth })
    Object.defineProperty(listEl, 'scrollWidth', { configurable: true, get: () => mockScrollWidth })
    Object.defineProperty(listEl, 'scrollLeft', { configurable: true, get: () => mockScrollLeft })

    await actEvent(window, new Event('resize'))
    assert.equal(listEl.getAttribute('data-overflow-left'), null)
    assert.equal(listEl.getAttribute('data-overflow-right'), null)

    mockScrollWidth = 420
    await rerender(e(ScrollableTabsHarness, { count: 123456 }))
    await flushMicrotasks(1)
    await flushMacrotask(0)
    assert.equal(listEl.getAttribute('data-overflow-left'), null)
    assert.equal(listEl.getAttribute('data-overflow-right'), 'true')

    mockScrollLeft = 90
    await actEvent(listEl, new Event('scroll'))
    assert.equal(listEl.getAttribute('data-overflow-left'), 'true')
    assert.equal(listEl.getAttribute('data-overflow-right'), 'true')

    mockScrollLeft = 180
    await actEvent(listEl, new Event('scroll'))
    assert.equal(listEl.getAttribute('data-overflow-left'), 'true')
    assert.equal(listEl.getAttribute('data-overflow-right'), null)

    mockScrollLeft = 0
    mockClientWidth = 440
    await actEvent(window, new Event('resize'))
    assert.equal(listEl.getAttribute('data-overflow-left'), null)
    assert.equal(listEl.getAttribute('data-overflow-right'), null)
  })
})
