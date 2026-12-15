import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { actClick, actKey, actRender, mockViewport, mustQuery, withMountedRoot } from './helpers/dom-harness.js'
import { TabSwitcherDialog, type TabStripItem, type TabSwitcherModeTab } from '../src/index.js'

const makeTabs = (n: number): TabStripItem[] => Array.from({ length: n }, (_, i) => ({ key: `tab-${i + 1}`, label: `Topic ${i + 1}`, subtitle: `sub-${i + 1}` }))
const noop = () => {}

test('TabSwitcherDialog SSR: modes >= 2 renders sr-only DialogTitle, SegmentedControl, StatusLight, and TabCount', () => {
  const modes: readonly TabSwitcherModeTab[] = [
    { id: 'tabs', label: 'Tabs', count: 4 },
    { id: 'activity', label: 'Activity', count: 2, statusTone: 'blocked', statusLabel: 'Needs attention', ariaLabel: 'Activity (2 · Needs attention)' },
  ]
  const host = document.createElement('div')
  host.innerHTML = renderToString(
    <TabSwitcherDialog open inline onOpenChange={noop} title="Workspace Switcher" modes={modes} activeMode="activity" onModeChange={noop}
      labels={{ modesAriaLabel: 'Switch tabs or activity' }} items={makeTabs(4)} activeKey="tab-1" onActivate={noop}
      customBody={<div className="test-activity-panel">Activity items</div>} />,
  )
  const heading = mustQuery(host, '.helmx-tab-switcher-heading')
  assert.equal(mustQuery(heading, 'h2.sr-only').textContent, 'Workspace Switcher')
  assert.ok(!heading.querySelector('.helmx-tab-switcher-title') && !heading.querySelector('.helmx-tab-switcher-count'))

  const tablist = mustQuery<HTMLElement>(heading, '[role="tablist"].helmx-tab-switcher-modes')
  assert.ok(tablist.getAttribute('aria-label') === 'Switch tabs or activity' && tablist.closest('.helmx-tabs-sm.helmx-tabs-segmented') !== null)
  const triggers = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
  assert.equal(triggers.length, 2)
  const [tabsTr, actTr] = triggers
  assert.deepEqual([tabsTr!.querySelector('.helmx-tab-switcher-mode-label')?.textContent, tabsTr!.querySelector('.helmx-tab-count')?.textContent, tabsTr!.querySelector('.helmx-status-light'), tabsTr!.getAttribute('data-state')], ['Tabs', '4', null, 'inactive'])
  assert.deepEqual([actTr!.getAttribute('aria-label'), actTr!.querySelector('.helmx-tab-switcher-mode-label')?.textContent, actTr!.querySelector('.helmx-tab-count')?.textContent, actTr!.getAttribute('data-state')], ['Activity (2 · Needs attention)', 'Activity', '2', 'active'])

  const light = mustQuery<HTMLElement>(actTr!, '.helmx-status-light')
  assert.deepEqual([light.getAttribute('data-tone'), light.getAttribute('aria-hidden'), light.getAttribute('title'), light.classList.contains('helmx-status-light-sm'), actTr!.querySelector('.helmx-sr-only')], ['blocked', 'true', 'Needs attention', true, null])
  assert.ok(!host.querySelector('.helmx-tab-switcher-search') && !host.querySelector('.helmx-tab-switcher-list'))
  assert.equal(host.querySelector('.helmx-tab-switcher-body .test-activity-panel')?.textContent, 'Activity items')
})

test('TabSwitcherDialog SSR: leadingActions + hideTitle shows only the leading node while title/count stay sr-only for a11y', () => {
  const render = (props: Partial<React.ComponentProps<typeof TabSwitcherDialog>>): HTMLElement => {
    const host = document.createElement('div')
    host.innerHTML = renderToString(<TabSwitcherDialog open inline onOpenChange={noop} title="Open tabs" items={makeTabs(2)} activeKey="tab-1" onActivate={noop} {...props} />)
    return host
  }

  const host = render({ leadingActions: <button type="button" data-testid="lead">Lead</button>, hideTitle: true })
  const heading = mustQuery(host, '.helmx-tab-switcher-heading')
  const [lead, title, count] = [...heading.children]
  assert.ok(lead?.classList.contains('helmx-tab-switcher-leading') && title?.tagName === 'H2' && title.classList.contains('helmx-tab-switcher-title') && title.classList.contains('sr-only') && count?.classList.contains('helmx-tab-switcher-count') && count.classList.contains('sr-only'))
  assert.equal(mustQuery(lead!, '[data-testid="lead"]').textContent, 'Lead')
  assert.deepEqual([title!.textContent, count!.textContent], ['Open tabs', '2'])

  const plain = render({})
  const plainHeading = mustQuery(plain, '.helmx-tab-switcher-heading')
  assert.ok(plainHeading.querySelector('.helmx-tab-switcher-leading') === null && plainHeading.querySelector('h2.helmx-modal-title.helmx-tab-switcher-title:not(.sr-only)') !== null && plainHeading.querySelector('.helmx-tab-switcher-count:not(.sr-only)')?.textContent === '2')
})

test('TabSwitcherDialog DOM: controlled/uncontrolled modes, count: 0, aria-labelledby, and backwards-compat headers', async () => {
  const modes: readonly TabSwitcherModeTab[] = [
    { id: 'tabs', label: 'Tabs', count: 3 },
    { id: 'activity', label: 'Activity', count: 0, statusTone: 'working', statusLabel: 'Running' },
  ]
  const changes: string[] = []
  const items = makeTabs(3)
  function Controlled() {
    const [mode, setMode] = React.useState('tabs')
    return (
      <TabSwitcherDialog open inline onOpenChange={noop} title="Tabs & Activity" modes={modes} activeMode={mode}
        onModeChange={(next) => { changes.push(next); setMode(next) }} items={items} activeKey="tab-2" onActivate={noop}
        customBody={mode === 'activity' ? <div className="test-custom-activity">Custom Activity Body</div> : undefined} />
    )
  }
  await withMountedRoot(<Controlled />, async ({ host, rerender }) => {
    const dialog = mustQuery<HTMLElement>(host, '.helmx-tab-switcher[role="dialog"]')
    const titleEl = document.getElementById(dialog.getAttribute('aria-labelledby') ?? '')
    assert.ok(titleEl !== null && titleEl.classList.contains('sr-only') && titleEl.textContent === 'Tabs & Activity')
    const tablist = mustQuery<HTMLElement>(dialog, '[role="tablist"].helmx-tab-switcher-modes')
    assert.equal(tablist.getAttribute('aria-label'), 'Tabs & Activity')
    const [t0, t1] = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    assert.deepEqual([t0?.getAttribute('data-state'), t1?.getAttribute('data-state'), t1?.querySelector('.helmx-tab-count')?.textContent, dialog.querySelectorAll('.helmx-tab-switcher-row').length, dialog.querySelector('.test-custom-activity')], ['active', 'inactive', '0', 3, null])

    await actClick(t1)
    assert.deepEqual([changes, t1?.getAttribute('data-state'), dialog.querySelectorAll('.helmx-tab-switcher-row').length, dialog.querySelector('.test-custom-activity')?.textContent], [['activity'], 'active', 0, 'Custom Activity Body'])
    await actClick(t0)
    assert.deepEqual([changes, t0?.getAttribute('data-state'), dialog.querySelectorAll('.helmx-tab-switcher-row').length], [['activity', 'tabs'], 'active', 3])

    const uncontrolled: string[] = []
    await rerender(<TabSwitcherDialog open inline onOpenChange={noop} title="Uncontrolled" modes={modes} onModeChange={(n) => uncontrolled.push(n)} items={items} activeKey="tab-1" onActivate={noop} />)
    const [u0, u1] = [...host.querySelectorAll<HTMLButtonElement>('.helmx-tab-switcher-modes [role="tab"]')]
    assert.equal(u0?.getAttribute('data-state'), 'active')
    await actClick(u1)
    assert.deepEqual([uncontrolled, u1?.getAttribute('data-state')], [['activity'], 'active'])

    const compatEvents: string[] = []
    const mkCompat = (m?: readonly TabSwitcherModeTab[]) => (
      <TabSwitcherDialog open inline onOpenChange={(n) => compatEvents.push(`open:${String(n)}`)} title="Open Tabs" modes={m} items={makeTabs(6)} activeKey="tab-1"
        onActivate={(k) => compatEvents.push(`activate:${k}`)} onClose={(k) => compatEvents.push(`close:${k}`)} />
    )
    await rerender(mkCompat(undefined))
    const compatDlg = mustQuery<HTMLElement>(host, '.helmx-tab-switcher')
    const assertStd = () => assert.deepEqual([compatDlg.querySelector('.helmx-tab-switcher-title')?.textContent, compatDlg.querySelector('.helmx-tab-switcher-count')?.textContent, compatDlg.querySelector('.helmx-tab-switcher-modes')], ['Open Tabs', '6', null])
    assertStd()
    assert.ok(compatDlg.querySelector('.helmx-tab-switcher-search input') !== null)
    await actKey(compatDlg, 'ArrowDown'); await actKey(compatDlg, 'Delete')
    assert.deepEqual(compatEvents, ['close:tab-2'])
    await rerender(mkCompat([{ id: 'tabs', label: 'Tabs', count: 6 }]))
    assertStd()
  })
})

test('TabSwitcherDialog DOM: customBody hides built-in search/list and isolates keyboard navigation', async () => {
  const restore = mockViewport({ width: 1280 })
  const items = makeTabs(7)
  const switcherEvents: string[] = []
  const customKeys: Array<{ key: string; defaultPrevented: boolean }> = []
  const modes: readonly TabSwitcherModeTab[] = [{ id: 'tabs', label: 'Tabs', count: 7 }, { id: 'activity', label: 'Activity', count: 2, statusTone: 'working' }]
  const renderDlg = (activeMode: 'tabs' | 'activity') => (
    <TabSwitcherDialog open onOpenChange={(n) => switcherEvents.push(`open:${String(n)}`)} title="Workspace" modes={modes} activeMode={activeMode} onModeChange={noop}
      items={items} activeKey="tab-2" onActivate={(k) => switcherEvents.push(`activate:${k}`)} onClose={(k) => switcherEvents.push(`close:${k}`)}
      customBody={activeMode === 'activity' ? (
        <div className="custom-activity-list" onKeyDown={(ev) => customKeys.push({ key: ev.key, defaultPrevented: ev.defaultPrevented })}>
          <button type="button" className="custom-activity-item">Build task</button>
        </div>
      ) : undefined} />
  )
  try {
    await withMountedRoot(renderDlg('activity'), async ({ rerender }) => {
      const dialog = mustQuery<HTMLElement>(document.body, '.helmx-tab-switcher[role="dialog"]')
      assert.ok(!dialog.querySelector('.helmx-tab-switcher-search') && !dialog.querySelector('.helmx-tab-switcher-list') && document.activeElement === dialog)
      const customBtn = mustQuery<HTMLButtonElement>(dialog, '.custom-activity-item')
      await actRender(() => customBtn.focus())
      const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', 'Delete', 'Backspace']
      for (const k of keys) await actKey(customBtn, k)
      for (const k of ['ArrowDown', 'Enter', 'Delete']) await actKey(dialog, k)
      assert.deepEqual(switcherEvents, [])
      assert.deepEqual(customKeys, keys.map((key) => ({ key, defaultPrevented: false })))

      await rerender(renderDlg('tabs'))
      assert.ok(dialog.querySelector('.helmx-tab-switcher-search input') !== null && dialog.querySelectorAll('.helmx-tab-switcher-row').length === 7)
      await actKey(dialog, 'ArrowDown'); await actKey(dialog, 'Enter')
      assert.deepEqual(switcherEvents, ['activate:tab-3', 'open:false'])
    })
  } finally { restore() }
})
