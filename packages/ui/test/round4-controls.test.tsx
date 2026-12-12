/**
 * @helmx/ui standard primitives unit + DOM interaction tests:
 * MasterDetail, ScreenSection (static + uncontrolled/controlled collapsible),
 * BatchBar, PopoverHeader/PopoverItem, and useListKeyboardNav.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import {
  actClick,
  actKey,
  actRender,
  ensureHappyDom,
  resetHappyDom,
  withMountedRoot,
} from './helpers/dom-harness.js'
import {
  BatchBar,
  MasterDetail,
  Popover,
  PopoverHeader,
  PopoverItem,
  ScreenSection,
  UiLocaleProvider,
  useListKeyboardNav,
} from '../src/index.js'

ensureHappyDom()
const e = React.createElement

afterEach(() => {
  resetHappyDom()
})

test('MasterDetail renders landmarks, mobilePane state, and numeric/string masterWidth CSS variable', () => {
  const html = renderToString(
    e(MasterDetail, {
      className: 'chg-split-stage',
      masterWidth: 320,
      masterLabel: 'Files',
      detailLabel: 'Inspector',
      mobilePane: 'detail',
      masterClassName: 'master-extra',
      detailClassName: 'detail-extra',
      master: e('div', null, 'left list'),
      detail: e('div', null, 'right diff'),
    }),
  )
  for (const re of [
    /class="helmx-master-detail chg-split-stage"/,
    /data-mobile-pane="detail"/,
    /--helmx-master-width:\s*320px/,
    /<aside class="helmx-master-detail-master master-extra" aria-label="Files"><div>left list<\/div><\/aside>/,
    /<main class="helmx-master-detail-detail detail-extra" aria-label="Inspector"><div>right diff<\/div><\/main>/,
  ]) {
    assert.match(html, re)
  }

  const strHtml = renderToString(e(MasterDetail, { masterWidth: '24rem', master: 'm', detail: 'd' }))
  assert.match(strHtml, /data-mobile-pane="master"/)
  assert.match(strHtml, /--helmx-master-width:24rem/)
})

test('ScreenSection supports static rule/leading/count and uncontrolled/controlled collapsible', async () => {
  const staticHtml = renderToString(
    e(
      ScreenSection,
      {
        title: 'Nodes',
        leading: e('span', { className: 'dot' }),
        count: 4,
        rule: true,
        'data-group-key': 'nodes',
      } as React.ComponentProps<typeof ScreenSection> & { 'data-group-key': string },
      e('p', null, 'Static body'),
    ),
  )
  for (const re of [
    /data-group-key="nodes"/,
    /class="screen-section-title"/,
    /class="screen-section-count tabular-nums">4</,
    /class="screen-section-rule" aria-hidden="true"/,
  ]) {
    assert.match(staticHtml, re)
  }

  await withMountedRoot(
    e(
      ScreenSection,
      { title: 'Quiet', count: 2, rule: true, collapsible: true, defaultOpen: true, headingId: 'sec-quiet' },
      e('div', { className: 'section-body' }, 'Visible body'),
    ),
    async ({ host, rerender }) => {
      const section = host.querySelector<HTMLElement>('section.screen-section')!
      const toggle = host.querySelector<HTMLButtonElement>('button.screen-section-toggle')!
      assert.ok(section && toggle)
      assert.equal(section.getAttribute('aria-labelledby'), 'sec-quiet')
      assert.equal(section.getAttribute('data-open'), 'true')
      assert.equal(toggle.id, 'sec-quiet')
      assert.equal(toggle.getAttribute('aria-expanded'), 'true')
      assert.ok(host.querySelector('.section-body') !== null)

      await actClick(toggle)
      assert.equal(section.getAttribute('data-open'), 'false')
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
      assert.ok(host.querySelector('.section-body') === null)

      const seenNext: boolean[] = []
      const controlled = (isOpen: boolean) =>
        e(
          ScreenSection,
          { title: 'Controlled', collapsible: true, open: isOpen, onOpenChange: (next) => seenNext.push(next) },
          e('div', { className: 'controlled-body' }, 'Body'),
        )

      await rerender(controlled(false))
      const controlledToggle = host.querySelector<HTMLButtonElement>('button.screen-section-toggle')!
      assert.equal(controlledToggle.getAttribute('aria-expanded'), 'false')
      assert.ok(host.querySelector('.controlled-body') === null)

      await actClick(controlledToggle)
      assert.deepEqual(seenNext, [true])
      assert.ok(host.querySelector('.controlled-body') === null)

      await rerender(controlled(true))
      assert.ok(host.querySelector('.controlled-body') !== null)
    },
  )
})

test('BatchBar renders count attribute, localized close label, exitDisabled, and actions/children', async () => {
  let exitCalls = 0
  await withMountedRoot(
    e(
      UiLocaleProvider,
      { locale: 'zh-CN' },
      e(BatchBar, {
        selectedCount: 3,
        selectedLabel: '已选 3 项',
        exitDisabled: true,
        onExit: () => (exitCalls += 1),
        actions: e('button', { type: 'button', className: 'bulk-delete' }, '删除'),
      }),
    ),
    async ({ host, rerender }) => {
      assert.equal(host.querySelector('.batch-bar')?.getAttribute('data-selected-count'), '3')
      assert.equal(host.querySelector('.batch-bar-count')?.textContent, '已选 3 项')
      const exitBtn = host.querySelector<HTMLButtonElement>('.batch-bar-header button')!
      assert.equal(exitBtn.textContent, '关闭')
      assert.equal(exitBtn.disabled, true)
      await actClick(exitBtn)
      assert.equal(exitCalls, 0)

      await rerender(
        e(
          BatchBar,
          { selectedCount: 2, selectedLabel: '2 selected', exitLabel: 'Done', onExit: () => (exitCalls += 1) },
          e('span', { className: 'fallback-action' }, 'Archive'),
        ),
      )
      const enabledExit = host.querySelector<HTMLButtonElement>('.batch-bar-header button')!
      assert.equal(enabledExit.textContent, 'Done')
      await actClick(enabledExit)
      assert.equal(exitCalls, 1)
      assert.equal(host.querySelector('.batch-bar-actions .fallback-action')?.textContent, 'Archive')
    },
  )
})

test('PopoverHeader and PopoverItem render structured slots, divider, and Popover namespace', () => {
  assert.ok(Popover.Header === PopoverHeader)
  assert.ok(Popover.Item === PopoverItem)

  const html = renderToString(
    e(
      'div',
      null,
      e(PopoverHeader, {
        title: 'Switch profile',
        subtitle: 'Choose default agent',
        trailing: e('span', { className: 'hint' }, 'Esc'),
        divider: true,
      }),
      e(
        PopoverItem,
        {
          active: true,
          selected: true,
          danger: true,
          icon: 'bot',
          meta: 'claude-sonnet-4',
          trailing: e('span', { className: 'check' }, 'OK'),
        },
        'Architect',
      ),
    ),
  )
  for (const re of [
    /class="popover-header popover-header-divider"/,
    /class="popover-header-main"/,
    /class="popover-header-title">Switch profile</,
    /class="popover-header-subtitle">Choose default agent</,
    /class="popover-header-trailing"><span class="hint">Esc</,
    /class="popover-item popover-item-active popover-item-danger"/,
    /data-active="true"/,
    /data-selected="true"/,
    /class="popover-item-icon"/,
    /class="popover-item-body">Architect<span class="popover-item-meta">claude-sonnet-4</,
    /class="popover-item-trailing"><span class="check">OK</,
  ]) {
    assert.match(html, re)
  }
})

test('useListKeyboardNav: wrapping, clamping, Home/End, Enter, IME, shrinking, disabled, scroll', async () => {
  const scrollCalls: Array<ScrollIntoViewOptions | boolean | undefined> = []
  const origScrollIntoView = window.HTMLElement.prototype.scrollIntoView
  window.HTMLElement.prototype.scrollIntoView = function (arg?: ScrollIntoViewOptions | boolean) {
    scrollCalls.push(arg)
  }

  try {
    const selected: number[] = []
    let latestNav!: ReturnType<typeof useListKeyboardNav>

    function UncontrolledNavHarness({
      count,
      loop = true,
      enabled = true,
      initialIndex = -1,
    }: {
      count: number
      loop?: boolean
      enabled?: boolean
      initialIndex?: number
    }) {
      const nav = useListKeyboardNav({ count, loop, enabled, initialIndex, onSelect: (idx) => selected.push(idx) })
      latestNav = nav
      return e(
        'div',
        { 'data-active-index': String(nav.activeIndex) },
        e('input', {
          className: 'nav-input',
          onKeyDown: (ev: React.KeyboardEvent<HTMLInputElement>) => nav.onKeyDown(ev),
        }),
        Array.from({ length: count }, (_, idx) =>
          e(
            'button',
            {
              key: idx,
              ref: nav.getItemRef(idx),
              type: 'button',
              className: `nav-item${idx === nav.activeIndex ? ' is-active' : ''}`,
            },
            `Item ${idx}`,
          ),
        ),
      )
    }

    await withMountedRoot(e(UncontrolledNavHarness, { count: 3, loop: true }), async ({ host, rerender }) => {
      const input = host.querySelector<HTMLInputElement>('.nav-input')!
      assert.equal(latestNav.activeIndex, -1)

      await actRender(() =>
        latestNav.onKeyDown({
          key: 'ArrowDown',
          keyCode: 229,
          isComposing: true,
          preventDefault: () => {
            throw new Error('IME event must not preventDefault')
          },
        }),
      )
      assert.equal(latestNav.activeIndex, -1)

      await actKey(input, 'ArrowDown')
      assert.equal(latestNav.activeIndex, 0)
      assert.ok(scrollCalls.length >= 1)
      assert.deepEqual(scrollCalls.at(-1), { block: 'nearest' })

      for (const [k, expected] of [
        ['End', 2],
        ['ArrowDown', 0],
        ['ArrowUp', 2],
        ['Home', 0],
      ] as const) {
        await actKey(input, k)
        assert.equal(latestNav.activeIndex, expected)
      }
      await actKey(input, 'Enter')
      assert.deepEqual(selected, [0])

      await actRender(() => latestNav.setActiveIndex(2))
      assert.equal(latestNav.activeIndex, 2)
      await rerender(e(UncontrolledNavHarness, { count: 2, loop: false }))
      assert.equal(latestNav.activeIndex, 1)

      for (const [k, expected] of [
        ['ArrowDown', 1],
        ['ArrowUp', 0],
        ['ArrowUp', 0],
      ] as const) {
        await actKey(input, k)
        assert.equal(latestNav.activeIndex, expected)
      }

      await rerender(e(UncontrolledNavHarness, { count: 2, enabled: false, initialIndex: -1 }))
      assert.equal(latestNav.activeIndex, -1)
      await actKey(input, 'ArrowDown')
      assert.equal(latestNav.activeIndex, -1)

      await rerender(e(UncontrolledNavHarness, { count: 0, enabled: true }))
      assert.equal(latestNav.activeIndex, -1)

      const controlledChanges: number[] = []
      function ControlledNavHarness({ activeIndex }: { activeIndex: number }) {
        const nav = useListKeyboardNav({ count: 3, activeIndex, onActiveIndexChange: (n) => controlledChanges.push(n) })
        latestNav = nav
        return e('div', null, String(nav.activeIndex))
      }
      await rerender(e(ControlledNavHarness, { activeIndex: 1 }))
      await actRender(() => latestNav.onKeyDown({ key: 'ArrowDown', preventDefault: () => {} }))
      assert.deepEqual(controlledChanges, [2])
    })
  } finally {
    window.HTMLElement.prototype.scrollIntoView = origScrollIntoView
  }
})
