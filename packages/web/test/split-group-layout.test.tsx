import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, useState } from 'react'
import { afterEach, describe, test, vi } from 'vitest'
import type { SplitGroupLayoutProps } from '../src/shell/SplitGroupLayout.js'
import { planSplitGroup, resizeSplitGroup, sizeSplitGroup } from '../src/shell/split-group-layout-model.js'
import {
  actClick, actEvent, actKey, ensureHappyDom, mockMatchMedia, mountDomRoot, mustQuery, resetHappyDom, stubResizeObserver,
  waitForCondition, type MountedDomRoot,
} from './helpers/dom-harness.js'
import { actDoubleClick, actPointerDown, findByRole, getByRole, openMenuAndClick, queryAllByRole } from './helpers/dom-interactions.js'
import { makeTestStore } from './helpers/fixtures.js'

ensureHappyDom()
const { SplitGroupLayout } = await import('../src/shell/SplitGroupLayout.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { createPortal } = await import('react-dom')

type Layout = SplitGroupLayoutProps['layout']
const samplePanes = [
  { id: 'alpha', title: 'Alpha', canMoveToTab: true },
  { id: 'beta', title: 'Beta', statusTone: 'working' },
  { id: 'gamma', title: 'Gamma', icon: <span data-pane-icon /> },
] satisfies SplitGroupLayoutProps['panes']

function PaneContent({ id, visible }: { id: string; visible: boolean }) {
  const [count, setCount] = useState(0)
  return (
    <>
      <button type="button" data-content={id} data-visible={visible} onClick={() => setCount(count + 1)}>{count}</button>
      {id === 'gamma' && createPortal(<button type="button" data-pane-portal>Portal</button>, document.body)}
    </>
  )
}

let mounted: MountedDomRoot | undefined
const cleanups: (() => void)[] = []
afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  resetHappyDom()
})

async function mountGroup(initial: Partial<SplitGroupLayoutProps> = {}, options: { mobile?: boolean; chinese?: boolean } = {}) {
  const media = mockMatchMedia((query) => Boolean(options.mobile && query.includes('max-width')), { innerWidth: options.mobile ? 420 : 1200 })
  const observer = stubResizeObserver()
  cleanups.push(media.restore, observer.restore)
  const store = options.chinese ? makeTestStore({ locale: 'zh-CN' }) : undefined
  if (store) cleanups.push(() => store.dispose())
  const onLayout = vi.fn<SplitGroupLayoutProps['onLayout']>()
  const onFocusPane = vi.fn<SplitGroupLayoutProps['onFocusPane']>()
  const onMaximize = vi.fn<SplitGroupLayoutProps['onMaximize']>()
  const onRatios = vi.fn<SplitGroupLayoutProps['onRatios']>()
  const onSwap = vi.fn<SplitGroupLayoutProps['onSwap']>()
  const onAdd = vi.fn()
  const onRename = vi.fn()
  const onReplace = vi.fn<SplitGroupLayoutProps['onReplace']>()
  const onRemove = vi.fn<SplitGroupLayoutProps['onRemove']>()
  const onMoveToTab = vi.fn<SplitGroupLayoutProps['onMoveToTab']>()

  function ControlledGroup() {
    const [panes, setPanes] = useState(initial.panes ?? samplePanes)
    const [layout, setLayout] = useState(initial.layout ?? 'auto')
    const [focusedId, setFocusedId] = useState(initial.focusedId ?? panes[0]?.id ?? '')
    const [maximizedId, setMaximizedId] = useState(initial.maximizedId)
    const [ratios, setRatios] = useState(initial.ratios)
    return (
      <SplitGroupLayout
        mode="tiled" canTransfer={false}
        onDissolve={vi.fn()} onCloseGroup={vi.fn()} onTransfer={vi.fn()} onMode={vi.fn()} onReorder={vi.fn()}
        {...initial}
        title="Workspace pair" panes={panes} layout={layout} focusedId={focusedId} maximizedId={maximizedId} ratios={ratios}
        onLayout={(value) => { onLayout(value); setLayout(value); setRatios(undefined) }}
        onFocusPane={(id) => { onFocusPane(id); setFocusedId(id) }}
        onMaximize={(id) => { onMaximize(id); setMaximizedId(id) }}
        onRatios={(value) => { onRatios(value); setRatios(value) }}
        onSwap={(a, b) => {
          onSwap(a, b)
          setPanes((current) => current.map((pane) => pane.id === a ? current.find(({ id }) => id === b)! : pane.id === b ? current.find(({ id }) => id === a)! : pane))
        }}
        onAdd={onAdd} onRename={onRename} onReplace={onReplace} onRemove={onRemove} onMoveToTab={onMoveToTab}
        renderPane={(id, visible) => <PaneContent id={id} visible={visible} />}
      />
    )
  }

  mounted = await mountDomRoot(store ? <HostStoreProviders value={store}><ControlledGroup /></HostStoreProviders> : <ControlledGroup />)
  const { host } = mounted
  const stage = mustQuery<HTMLElement>(host, '.split-group-stage')
  const resize = async (width: number, height = 800) => act(() => observer.trigger(width, height, observer.observed.indexOf(stage)))
  await resize(options.mobile ? 420 : 1200)
  return { host, stage, resize, onLayout, onFocusPane, onMaximize, onRatios, onSwap, onAdd, onRename, onReplace, onRemove, onMoveToTab }
}

const pane = (host: HTMLElement, id: string) => mustQuery<HTMLElement>(host, `[data-pane-id="${id}"]`)
const content = (host: HTMLElement, id: string) => mustQuery<HTMLButtonElement>(pane(host, id), `[data-content="${id}"]`)
const titlebar = (host: HTMLElement, id: string) => mustQuery<HTMLElement>(pane(host, id), '[draggable]')
const separators = (host: HTMLElement) => queryAllByRole(host, 'separator')
const visiblePanes = (host: HTMLElement) => Array.from(host.querySelectorAll('[data-pane-id]:not([hidden])'), (el) => el.getAttribute('data-pane-id'))
const button = (host: ParentNode, name: string) => getByRole<HTMLButtonElement>(host, 'button', { name, exact: true })
const pointer = (el: HTMLElement, type: string, init: PointerEventInit) => actEvent(el, new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }))
function drag(el: HTMLElement, type: string, dataTransfer: DataTransfer) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer })
  return actEvent(el, event)
}

describe('split group tracks', () => {
  test.each([
    [1, 1, 1, 0], [2, 2, 1, 1], [3, 2, 2, 2], [4, 2, 2, 2], [6, 3, 2, 3], [9, 3, 3, 4],
  ])('plans automatic tiling for %i panes', (count, columns, rows, dividers) => {
    const plan = planSplitGroup('auto', count)
    assert.equal(plan.cells.length, count)
    assert.equal(plan.defaults.column.length, columns)
    assert.equal(plan.defaults.row.length, rows)
    assert.equal(plan.dividers.length, dividers)
  })

  test('fills partial rows, reserves the primary column, and limits separators to adjacent cells', () => {
    const grid = planSplitGroup('grid', 5)
    assert.deepEqual(grid.cells[4], { column: { start: 1, end: 3 }, row: { start: 1, end: 2 } })
    assert.deepEqual(grid.dividers[1]?.cross, { start: 0, end: 1 })
    const primary = planSplitGroup('primary', 4)
    assert.deepEqual(primary.cells[0], { column: { start: 0, end: 1 }, row: { start: 0, end: 3 } })
    assert.deepEqual(primary.dividers[1]?.cross, { start: 1, end: 2 })
    assert.deepEqual(primary.defaults.column, [2 / 3, 1 / 3])
    assert.deepEqual(planSplitGroup('columns', 4).defaults, { column: [0.25, 0.25, 0.25, 0.25], row: [1] })
    assert.deepEqual(planSplitGroup('rows', 4).defaults, { column: [1], row: [0.25, 0.25, 0.25, 0.25] })
  })

  test('clamps restored ratios and changes only the two tracks touching the moved separator', () => {
    const plan = planSplitGroup('auto', 6)
    const sizes = sizeSplitGroup(plan, [0.1, 0.45, 0.45, 0.4, 0.6], 1112, 806)
    assert.deepEqual(sizes.column.shares, [0.2, 0.4, 0.4])
    assert.deepEqual(sizes.row.shares, [0.4, 0.6])
    const next = resizeSplitGroup(sizes, plan.dividers[1]!, 0.7)
    assert.ok(Math.abs(next[1]! - 0.6) < 1e-8)
    assert.deepEqual([next[0], next[3], next[4]], [0.2, 0.4, 0.6])
    for (const ratios of [[NaN, 0.45, 0.45, 0.4, 0.6], [0.4, 0.6]]) {
      assert.deepEqual(sizeSplitGroup(plan, ratios, 1112, 806).column.shares, plan.defaults.column)
    }
  })
})

describe('split group interactions', () => {
  test('switches desktop layouts through the group menu while keeping each keyed pane mounted', async () => {
    const { host, stage, onLayout, onAdd, onRename } = await mountGroup()
    assert.deepEqual(visiblePanes(host), ['alpha', 'beta', 'gamma'])
    assert.ok(host.querySelector('[data-helmx-panel]') === null)
    assert.equal(separators(host).length, 2)
    assert.equal(pane(host, 'alpha').style.gridRow, '1 / 4')
    assert.equal(separators(host)[1]?.style.gridColumn, '3 / 4')
    const beta = content(host, 'beta')
    await actClick(beta)
    const menu = button(host, 'Layout')
    for (const [name, layout, columnCount, rowCount] of [
      ['Columns', 'columns', 3, 1], ['Rows', 'rows', 1, 3], ['Grid', 'grid', 2, 2],
      ['Primary and secondary', 'primary', 2, 2], ['Automatic', 'auto', 2, 2],
    ] satisfies [string, Layout, number, number][]) {
      await actPointerDown(menu)
      const option = await findByRole(document.body, 'menuitemradio', { name, exact: true })
      await actClick(option)
      await waitForCondition(() => document.activeElement === menu && menu.getAttribute('aria-expanded') === 'false')
      assert.equal(onLayout.mock.lastCall?.[0], layout)
      assert.equal(stage.style.gridTemplateColumns.split('minmax').length - 1, columnCount)
      assert.equal(stage.style.gridTemplateRows.split('minmax').length - 1, rowCount)
      assert.ok(content(host, 'beta') === beta)
      assert.equal(beta.textContent, '1')
    }
    await openMenuAndClick(button(host, 'Tab group actions'), 'Rename group')
    await actClick(button(host, 'Add members…'))
    assert.equal(onRename.mock.calls.length, 1)
    assert.equal(onAdd.mock.calls.length, 1)
  })

  test('activates visible panes on pointer and keyboard focus, and keeps hidden panes inert across maximization', async () => {
    const { host, onFocusPane, onMaximize } = await mountGroup()
    const beta = content(host, 'beta')
    const gamma = content(host, 'gamma')
    await actPointerDown(beta, { button: 2 })
    assert.equal(onFocusPane.mock.calls.length, 0)
    await actPointerDown(beta)
    assert.deepEqual(onFocusPane.mock.calls, [['beta']])
    assert.equal(pane(host, 'beta').dataset.focused, 'true')
    await act(() => gamma.focus())
    assert.deepEqual(onFocusPane.mock.calls, [['beta'], ['gamma']])
    const outside = mustQuery<HTMLButtonElement>(document.body, '[data-pane-portal]')
    await actPointerDown(beta)
    await actPointerDown(outside)
    await act(() => outside.focus())
    assert.deepEqual(onFocusPane.mock.calls, [['beta'], ['gamma'], ['beta']])
    await actClick(gamma)
    await actClick(button(pane(host, 'beta'), 'Maximize pane'))
    assert.deepEqual(onMaximize.mock.calls, [['beta']])
    assert.deepEqual(visiblePanes(host), ['beta'])
    assert.ok(pane(host, 'gamma').inert && content(host, 'gamma') === gamma)
    assert.equal(gamma.dataset.visible, 'false')
    assert.equal(separators(host).length, 0)
    await actPointerDown(gamma)
    assert.equal(onFocusPane.mock.calls.length, 3)
    await actClick(button(pane(host, 'beta'), 'Restore layout'))
    assert.deepEqual(onMaximize.mock.lastCall, [undefined])
    assert.equal(gamma.textContent, '1')
    assert.equal(gamma.dataset.visible, 'true')
  })

  test('swaps from the dragged title or a primary-layout secondary title without taking page drops or action double-clicks', async () => {
    const onFloat = vi.fn<NonNullable<SplitGroupLayoutProps['onFloat']>>()
    const { host, onSwap, onReplace, onRemove, onMoveToTab } = await mountGroup({ layout: 'primary', onFloat })
    const alpha = content(host, 'alpha')
    const beta = content(host, 'beta')
    const data = new DataTransfer()
    await drag(beta, 'dragstart', data)
    await drag(alpha, 'drop', data)
    await actDoubleClick(beta)
    await actDoubleClick(button(pane(host, 'beta'), 'Pane actions'))
    assert.equal(onSwap.mock.calls.length, 0)
    await drag(titlebar(host, 'beta'), 'dragstart', data)
    await drag(beta, 'dragover', data)
    await drag(beta, 'drop', data)
    assert.equal(data.dropEffect, 'none')
    assert.equal(onSwap.mock.calls.length, 0)
    await drag(titlebar(host, 'beta'), 'dragstart', data)
    await drag(alpha, 'dragover', data)
    assert.equal(data.dropEffect, 'move')
    assert.equal(pane(host, 'alpha').dataset.dropTarget, 'true')
    await drag(alpha, 'drop', data)
    assert.deepEqual(onSwap.mock.calls, [['beta', 'alpha']])
    assert.deepEqual(visiblePanes(host), ['beta', 'alpha', 'gamma'])
    assert.ok(content(host, 'beta') === beta && content(host, 'alpha') === alpha)
    assert.equal(pane(host, 'alpha').dataset.dropTarget, undefined)
    await actDoubleClick(titlebar(host, 'beta'))
    assert.equal(onSwap.mock.calls.length, 1)
    await actDoubleClick(titlebar(host, 'gamma'))
    assert.deepEqual(onSwap.mock.lastCall, ['beta', 'gamma'])
    const menu = button(pane(host, 'alpha'), 'Pane actions')
    for (const action of ['Replace pane', 'Move to standalone tab', 'Open in floating window', 'Close pane']) {
      await openMenuAndClick(menu, action)
      await waitForCondition(() => document.activeElement === menu && menu.getAttribute('aria-expanded') === 'false')
    }
    assert.deepEqual(onReplace.mock.calls, [['alpha']])
    assert.deepEqual(onMoveToTab.mock.calls, [['alpha']])
    assert.deepEqual(onFloat.mock.calls, [['alpha']])
    assert.deepEqual(onRemove.mock.calls, [['alpha']])
  })

  test('supports pointer resizing, axis-specific keyboard resizing and reset with accurate separator bounds', async () => {
    const { host, onRatios, onFocusPane } = await mountGroup({ layout: 'grid' })
    const [vertical, horizontal] = separators(host) as [HTMLElement, HTMLElement]
    assert.equal(vertical.getAttribute('aria-orientation'), 'vertical')
    assert.equal(horizontal.getAttribute('aria-orientation'), 'horizontal')
    assert.equal(vertical.getAttribute('aria-controls'), pane(host, 'alpha').id)
    assert.equal(vertical.getAttribute('aria-valuenow'), '50')
    assert.equal(vertical.tabIndex, 0)
    await pointer(vertical, 'pointerdown', { clientX: 500, pointerId: 1, button: 2 })
    await pointer(vertical, 'pointermove', { clientX: 560, pointerId: 1 })
    assert.equal(onRatios.mock.calls.length, 0)
    await pointer(vertical, 'pointerdown', { clientX: 500, pointerId: 1 })
    await pointer(vertical, 'pointermove', { clientX: 620, pointerId: 2 })
    assert.equal(onRatios.mock.calls.length, 0)
    await pointer(vertical, 'pointermove', { clientX: 620, pointerId: 1 })
    await pointer(vertical, 'pointerup', { clientX: 620, pointerId: 1 })
    assert.equal(vertical.getAttribute('aria-valuenow'), '60.1')
    assert.equal(horizontal.getAttribute('aria-valuenow'), '50')
    assert.equal(vertical.dataset.dragging, undefined)
    assert.equal(onFocusPane.mock.calls.length, 0)
    await actKey(vertical, 'End')
    assert.equal(vertical.getAttribute('aria-valuenow'), vertical.getAttribute('aria-valuemax'))
    await actKey(vertical, 'Home')
    assert.equal(vertical.getAttribute('aria-valuenow'), vertical.getAttribute('aria-valuemin'))
    await actKey(vertical, 'ArrowDown')
    await actKey(vertical, 'ArrowRight', { altKey: true })
    assert.equal(vertical.getAttribute('aria-valuenow'), vertical.getAttribute('aria-valuemin'))
    await actDoubleClick(vertical)
    assert.equal(vertical.getAttribute('aria-valuenow'), '50')
    await actKey(horizontal, 'ArrowDown')
    assert.equal(horizontal.getAttribute('aria-valuenow'), '55')
    await actKey(horizontal, 'Enter')
    assert.equal(horizontal.getAttribute('aria-valuenow'), '50')
  })

  test('single mode keeps one visible page, preserves its state and targets the selected member', async () => {
    const onMode = vi.fn()
    const onTransfer = vi.fn()
    const { host, onRemove, onAdd } = await mountGroup({
      mode: 'single', onMode, onTransfer, canTransfer: true,
    })
    const alpha = content(host, 'alpha')
    await actClick(alpha)
    assert.deepEqual(visiblePanes(host), ['alpha'])
    assert.equal(separators(host).length, 0)
    await actClick(mustQuery<HTMLButtonElement>(host, '[role="tab"][data-tab-key="beta"]'))
    assert.deepEqual(visiblePanes(host), ['beta'])
    assert.equal(alpha.dataset.visible, 'false')
    assert.ok(pane(host, 'alpha').inert)
    await openMenuAndClick(button(host, 'Tab group actions'), 'Move to another group…')
    assert.deepEqual(onTransfer.mock.calls, [['beta']])
    await actClick(mustQuery<HTMLButtonElement>(host, '[role="tab"][data-tab-key="alpha"]'))
    assert.ok(content(host, 'alpha') === alpha)
    assert.equal(alpha.textContent, '1')
    await actClick(button(host, 'Add members…'))
    assert.equal(onAdd.mock.calls.length, 1)
    await actClick(button(host, 'Tile panes'))
    assert.deepEqual(onMode.mock.calls, [['tiled']])
    assert.equal(host.querySelectorAll('.helmx-tab-strip-end button[aria-haspopup="menu"]').length, 1)
    await actClick(button(host, 'Close pane Alpha'))
    assert.deepEqual(onRemove.mock.calls, [['alpha']])
  })

  test('only offers ungrouping when every member can move to a standalone tab', async () => {
    const onDissolve = vi.fn()
    const { host } = await mountGroup({
      mode: 'single', onDissolve, panes: samplePanes.map((pane) => ({ ...pane, canMoveToTab: true })),
    })
    await openMenuAndClick(button(host, 'Tab group actions'), 'Ungroup')
    assert.equal(onDissolve.mock.calls.length, 1)
  })

  test('mobile keeps the group name, active status and close action without desktop controls', async () => {
    const { host, onRemove } = await mountGroup({ mode: 'single', focusedId: 'beta' }, { mobile: true })
    assert.ok(host.textContent?.includes('Workspace pair'))
    assert.ok(host.querySelector('[title="Working"]'))
    assert.ok(host.querySelector('[role="tablist"]') === null)
    assert.deepEqual(visiblePanes(host), ['beta'])
    await openMenuAndClick(button(host, 'Tab group actions'), 'Close pane')
    assert.deepEqual(onRemove.mock.calls, [['beta']])
  })

  test('uses the localized shared switcher at narrow stage and viewport widths while preserving inactive content', async () => {
    const { host, resize, onFocusPane } = await mountGroup({ focusedId: 'beta' }, { chinese: true })
    const beta = content(host, 'beta')
    await actClick(beta)
    await resize(620)
    assert.deepEqual(visiblePanes(host), ['beta'])
    assert.equal(separators(host).length, 0)
    const trigger = button(host, '切换窗格')
    assert.equal(trigger.dataset.count, '3')
    await actClick(trigger)
    const dialog = await findByRole(document.body, 'dialog', { name: '切换窗格' })
    assert.equal(button(dialog, 'Beta').getAttribute('aria-current'), 'true')
    await actClick(button(dialog, 'Gamma'))
    await waitForCondition(() => document.activeElement === trigger)
    assert.deepEqual(onFocusPane.mock.lastCall, ['gamma'])
    assert.deepEqual(visiblePanes(host), ['gamma'])
    assert.ok(pane(host, 'beta').inert && content(host, 'beta') === beta)
    assert.equal(beta.textContent, '1')
    await resize(1200)
    assert.deepEqual(visiblePanes(host), ['alpha', 'beta', 'gamma'])
    assert.equal(separators(host).length, 2)
  })

  test('uses the single-pane viewport interaction even in a wide stage and switches away from a maximized pane', async () => {
    const { host, resize, onMaximize, onFocusPane } = await mountGroup({ maximizedId: 'beta' }, { mobile: true })
    await resize(1200)
    assert.deepEqual(visiblePanes(host), ['beta'])
    await actClick(button(host, 'Switch panes'))
    const dialog = await findByRole(document.body, 'dialog', { name: 'Switch panes' })
    await actClick(button(dialog, 'Gamma'))
    assert.deepEqual(onMaximize.mock.calls, [[undefined]])
    assert.deepEqual(onFocusPane.mock.calls, [['gamma']])
    assert.deepEqual(visiblePanes(host), ['gamma'])
    assert.ok(host.querySelector('[draggable=true]') === null)
  })
})
