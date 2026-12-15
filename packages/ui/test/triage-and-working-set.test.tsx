import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import {
  Badge, Button, DropdownMenuItem, IconButton, PointDropdownMenu, StatusLight,
  TRIAGE_CARD_ACTION_SELECTOR, TRIAGE_CARD_SELECTOR, TRIAGE_CARD_TRIGGER_SELECTOR,
  TriageCard, TriageCardGrid, TriageProjectPill,
  WORKING_SET_ROW_ACTION_SELECTOR, WORKING_SET_ROW_SELECTOR, WORKING_SET_ROW_TRIGGER_SELECTOR,
  WORKING_SET_SECTION_HEAD_SELECTOR, WORKING_SET_SECTION_TOGGLE_SELECTOR,
  WorkingSetActionBar, WorkingSetControlRow, WorkingSetGroupTrigger, WorkingSetList, WorkingSetRow, WorkingSetSection,
  useContextMenuTrigger,
} from '../src/index.js'
import {
  actClick, actKey, actMouse, actRender, assertExcludesAll, assertIncludesAll, makeRect, mustQuery, resetHappyDom, withMountedRoot,
} from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

const IS_APPLE = typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent)
const MOD_ENTER = { metaKey: IS_APPLE, ctrlKey: !IS_APPLE }
const MORE_BTN = <IconButton variant="ghost" size="xs" icon="more-horizontal" label="More" tabIndex={-1} />

test('TriageCard + WorkingSet*: SSR renders tones, quiet, slots, hooks, collapsedAttention, and actions-only', () => {
  const triageHtml = renderToString(
    <TriageCardGrid className="custom-grid" data-testid="grid">
      <TriageCard tone="attention" selected data-testid="card-attn" data-terminal-id="term-1"
        className="overview-card-hook" headClassName="head-hook" triggerClassName="trigger-hook"
        titleClassName="title-hook" headMetaClassName="head-meta-hook" statusSlotClassName="status-slot-hook"
        actionsClassName="actions-hook" attentionClassName="attn-hook" subtitleClassName="sub-hook" contextClassName="ctx-hook"
        leading={<span className="mono">#12</span>} title="Deploy pipeline" titleTitle="Open #12"
        headLeading={<span data-testid="pin-mark">P</span>} status={<StatusLight tone="blocked" label="Blocked" />}
        actions={MORE_BTN} attention="Waiting for approval" attentionId="attn-12" subtitle={<span>assistant · 2m</span>}
        context={<TriageProjectPill icon="folder" label="helm" title="/srv/helm" onClick={() => {}} />}
      ><div data-testid="card-extra">Ask card</div></TriageCard>
      <TriageCard tone="danger" quiet disabled title="Exited shell" actions={MORE_BTN} context={<TriageProjectPill label="static-repo" title="/srv/static-repo" />} />
      <TriageCard tone="running" title="Build worker" />
    </TriageCardGrid>,
  )
  assertIncludesAll(triageHtml, [
    'helmx-triage-grid custom-grid', 'helmx-triage-card helmx-triage-card-attention is-selected overview-card-hook',
    'data-terminal-id="term-1"', 'helmx-triage-card-head head-hook', 'helmx-triage-card-open trigger-hook',
    'aria-describedby="attn-12"', 'id="attn-12" class="helmx-triage-card-attention attn-hook"',
    'helmx-triage-card-status-slot status-slot-hook', 'helmx-triage-card-actions actions-hook',
    'helmx-triage-project helmx-triage-project-interactive', 'helmx-triage-card-danger helmx-triage-card-quiet is-disabled',
    'helmx-triage-card-head-meta-actions-only', 'helmx-triage-card-running',
  ])
  assertExcludesAll(triageHtml, ['helmx-select-card-icon', 'helmx-card-footer'])

  const wsHtml = renderToString(
    <div>
      <WorkingSetActionBar className="sidebar-topic-actions"><Button size="sm" aria-current="page">Overview</Button><Button size="sm">New</Button></WorkingSetActionBar>
      <WorkingSetControlRow start={<WorkingSetGroupTrigger label="Status" labelClassName="sidebar-group-by-label" aria-expanded={false} />} actions={<IconButton variant="ghost" size="sm" icon="list-filter" label="Filter" />} />
      <WorkingSetList variant="sections">
        <WorkingSetSection title="Running" toggleId="sec-running" open count={2} collapsedAttention={<StatusLight size="sm" tone="blocked" label="Needs attention" />} actions={<IconButton variant="ghost" size="xs" icon="plus" label="New" tabIndex={-1} />}>
          <WorkingSetList role="list" keyboardNav={false}>
            <WorkingSetRow role="listitem" data-terminal-row-id="t-1" active title="Main shell" status={<StatusLight size="sm" tone="working" label="Working" />} actions={MORE_BTN} actionsProps={{ 'data-sidebar-nav-close': 'false' }} meta={<span>zsh · helm</span>} metaTrailing={<span className="tabular-nums">1m</span>} />
            <WorkingSetRow role="listitem" quiet selected leading={<span data-testid="batch-box">[]</span>} title="Idle shell" triggerProps={{ 'aria-current': undefined, 'aria-pressed': true }} actions={MORE_BTN} />
            <WorkingSetRow role="listitem" renaming located titleSlot={<input type="text" className="rename-input" defaultValue="Renamed" aria-label="Rename" />} />
          </WorkingSetList>
        </WorkingSetSection>
        <WorkingSetSection title="remote-a" monoTitle open={false} badge={<Badge tone="warn">Offline</Badge>} count={1} collapsedAttention={<StatusLight size="sm" tone="blocked" label="Attention" />} collapsedAttentionProps={{ 'data-testid': 'collapsed-attn' }}>
          <WorkingSetRow title="Hidden child" />
        </WorkingSetSection>
      </WorkingSetList>
    </div>,
  )
  assertIncludesAll(wsHtml, [
    'helmx-working-set-actions sidebar-topic-actions', 'helmx-working-set-group-label sidebar-group-by-label',
    'aria-labelledby="sec-running"', 'helmx-working-set-row is-active', 'data-sidebar-nav-close="false"',
    'helmx-working-set-row-quiet helmx-working-set-row-has-leading is-selected', 'aria-pressed="true"',
    'helmx-working-set-row-head-meta-actions-only', 'is-located is-renaming', 'class="rename-input"',
    'data-testid="collapsed-attn"', 'helmx-working-set-section-title mono',
  ])
  assertExcludesAll(wsHtml, ['Needs attention', 'Hidden child'])
})

test('TriageCard: click delegation, text selection guard, Mod+Enter split, and 4-way roving nav', async () => {
  const events: string[] = []
  await withMountedRoot(
    <TriageCardGrid>
      <TriageCard data-testid="card" title="Active task" subtitle={<span data-testid="sub">assistant · running</span>}
        actions={<button type="button" className="menu-btn" tabIndex={-1} onClick={() => events.push('menu')}>More</button>}
        context={<TriageProjectPill label="helm" onClick={() => events.push('project')} />}
        onActivate={() => events.push('activate')} onSplitOpen={() => events.push('split')}>
        <button type="button" className="child-btn" onClick={() => events.push('child')}>Jump</button>
      </TriageCard>
      <TriageCard data-testid="disabled-card" disabled title="Disabled" onActivate={() => events.push('dis-act')} onSplitOpen={() => events.push('dis-split')} />
    </TriageCardGrid>,
    async ({ host }) => {
      const card = mustQuery<HTMLElement>(host, '[data-testid="card"]')
      const trigger = mustQuery<HTMLButtonElement>(card, TRIAGE_CARD_TRIGGER_SELECTOR)
      const sub = mustQuery<HTMLElement>(card, '[data-testid="sub"]')
      const disabledCard = mustQuery<HTMLElement>(host, '[data-testid="disabled-card"]')
      const disabledTrigger = mustQuery<HTMLButtonElement>(disabledCard, TRIAGE_CARD_TRIGGER_SELECTOR)

      await actClick(sub); assert.deepEqual(events, ['activate'])
      await actClick(trigger); assert.deepEqual(events, ['activate', 'activate'])
      await actRender(() => {
        mustQuery<HTMLButtonElement>(card, '.menu-btn').click()
        mustQuery<HTMLButtonElement>(card, '.helmx-triage-project-interactive').click()
        mustQuery<HTMLButtonElement>(card, '.child-btn').click()
      })
      assert.deepEqual(events, ['activate', 'activate', 'menu', 'project', 'child'])

      const origGetSel = window.getSelection
      window.getSelection = () => ({ isCollapsed: false, anchorNode: sub, focusNode: sub, rangeCount: 0, toString: () => 'running' }) as unknown as Selection
      try { await actClick(sub) } finally { window.getSelection = origGetSel }
      assert.deepEqual(events, ['activate', 'activate', 'menu', 'project', 'child'])

      await actKey(trigger, 'Enter', { ctrlKey: true, isComposing: true })
      assert.deepEqual(events, ['activate', 'activate', 'menu', 'project', 'child'])
      assert.equal((await actKey(trigger, 'Enter', MOD_ENTER)).defaultPrevented, true)
      assert.deepEqual(events, ['activate', 'activate', 'menu', 'project', 'child', 'split'])

      await actRender(() => { disabledCard.click(); disabledTrigger.click() })
      await actKey(disabledTrigger, 'Enter', MOD_ENTER)
      assert.deepEqual(events, ['activate', 'activate', 'menu', 'project', 'child', 'split'])
    },
  )

  await withMountedRoot(
    <div>
      <TriageCardGrid data-testid="roving-grid">
        {['a', 'b', 'c'].map((id) => <TriageCard key={id} title={id} actions={<button type="button" className="act-btn">{id}-act</button>} />)}
      </TriageCardGrid>
      <TriageCardGrid data-testid="static-grid" keyboardNav={false}><TriageCard title="x" /><TriageCard title="y" /></TriageCardGrid>
    </div>,
    async ({ host }) => {
      const grid = mustQuery<HTMLElement>(host, '[data-testid="roving-grid"]')
      const triggers = [...grid.querySelectorAll<HTMLButtonElement>(TRIAGE_CARD_TRIGGER_SELECTOR)]
      const actions = [...grid.querySelectorAll<HTMLButtonElement>(TRIAGE_CARD_ACTION_SELECTOR)]
      assert.deepEqual([grid.querySelectorAll(TRIAGE_CARD_SELECTOR).length, triggers.length, actions.length], [3, 3, 3])
      const rects = [makeRect({ left: 0, top: 0, width: 120, height: 60 }), makeRect({ left: 160, top: 0, width: 120, height: 60 }), makeRect({ left: 160, top: 80, width: 120, height: 60 })]
      triggers.forEach((b, i) => { b.getBoundingClientRect = () => rects[i]! })
      assert.ok(triggers[0]!.tabIndex === 0 && triggers[1]!.tabIndex === -1 && triggers[2]!.tabIndex === -1 && actions.every((b) => b.tabIndex === -1))

      await actRender(() => triggers[0]!.focus())
      await actKey(triggers[0]!, 'ArrowRight'); assert.ok(document.activeElement === actions[0])
      await actKey(actions[0]!, 'ArrowLeft'); assert.ok(document.activeElement === triggers[0])
      await actKey(triggers[0]!, 'ArrowRight'); await actKey(actions[0]!, 'ArrowRight'); assert.ok(document.activeElement === triggers[1])
      await actKey(triggers[1]!, 'ArrowDown'); assert.ok(document.activeElement === triggers[2])
      await actKey(triggers[2]!, 'ArrowUp'); assert.ok(document.activeElement === triggers[1])
      const staticTriggers = [...host.querySelectorAll<HTMLButtonElement>(`[data-testid="static-grid"] ${TRIAGE_CARD_TRIGGER_SELECTOR}`)]
      assert.ok(staticTriggers.length === 2 && staticTriggers.every((b) => b.tabIndex === 0))
    },
  )
})

test('WorkingSet* DOM: zero default icons, refs, roving, onKeyDown precedence, context menu, and Mod+Enter split', async () => {
  const [triggerRef, rowRef, listRef] = [React.createRef<HTMLButtonElement>(), React.createRef<HTMLDivElement>(), React.createRef<HTMLDivElement>()]
  const [keyOrder, activated]: [string[], string[]] = [[], []]

  await withMountedRoot(
    <div>
      <WorkingSetControlRow start={<WorkingSetGroupTrigger ref={triggerRef} label="By status" />} />
      <WorkingSetList ref={listRef} variant="sections"
        itemSelector={`${WORKING_SET_SECTION_TOGGLE_SELECTOR}, ${WORKING_SET_ROW_TRIGGER_SELECTOR}`}
        rowSelector={`${WORKING_SET_SECTION_HEAD_SELECTOR}, ${WORKING_SET_ROW_SELECTOR}`}
        rowActionSelector={`.sec-add-btn, ${WORKING_SET_ROW_ACTION_SELECTOR}`}
        onKeyDown={(ev) => {
          keyOrder.push(`caller:${ev.key}`)
          if (ev.key === 'ArrowRight' && (ev.target as Element).matches(WORKING_SET_SECTION_TOGGLE_SELECTOR)) { ev.preventDefault(); keyOrder.push('caller-handled-section-right') }
        }}>
        <WorkingSetSection title="Group A" open count={2} actions={<button type="button" className="sec-add-btn" tabIndex={-1}>+</button>}>
          <WorkingSetList role="list" keyboardNav={false}>
            <WorkingSetRow ref={rowRef} role="listitem" title="Row 1" onActivate={() => activated.push('row-1')} actions={<button type="button" className="row-act-1" tabIndex={-1} onClick={() => activated.push('act-1')}>...</button>} />
            <WorkingSetRow role="listitem" active title="Row 2" onActivate={() => activated.push('row-2')} actions={<button type="button" className="row-act-2" tabIndex={-1} onClick={() => activated.push('act-2')}>...</button>} />
          </WorkingSetList>
        </WorkingSetSection>
      </WorkingSetList>
    </div>,
    async ({ host }) => {
      assert.ok(triggerRef.current instanceof HTMLButtonElement && rowRef.current instanceof HTMLDivElement && listRef.current instanceof HTMLDivElement)
      const toggle = mustQuery<HTMLButtonElement>(host, WORKING_SET_SECTION_TOGGLE_SELECTOR)
      const rows = [...host.querySelectorAll<HTMLButtonElement>(WORKING_SET_ROW_TRIGGER_SELECTOR)]
      assert.ok(toggle.querySelectorAll('svg').length === 1 && toggle.getAttribute('data-sidebar-nav-close') === null && rows.length === 2 && rows.every((r) => r.querySelectorAll('svg').length === 0))
      assert.deepEqual([toggle.tabIndex, rows[0]!.tabIndex, rows[1]!.tabIndex], [-1, -1, 0])

      await actRender(() => rows[1]!.focus())
      await actKey(rows[1]!, 'ArrowUp'); assert.ok(document.activeElement === rows[0])
      await actKey(rows[0]!, 'ArrowUp'); assert.ok(document.activeElement === toggle)
      keyOrder.length = 0
      await actKey(toggle, 'ArrowRight')
      assert.ok(document.activeElement === toggle); assert.deepEqual(keyOrder, ['caller:ArrowRight', 'caller-handled-section-right'])
      await actKey(toggle, 'ArrowDown'); assert.ok(document.activeElement === rows[0])
      const rowAct1 = mustQuery<HTMLButtonElement>(host, '.row-act-1')
      await actKey(rows[0]!, 'ArrowRight'); assert.ok(document.activeElement === rowAct1)
      await actKey(rowAct1, 'ArrowLeft'); assert.ok(document.activeElement === rows[0])
      await actClick(rowAct1); assert.deepEqual(activated, ['act-1'])
      await actClick(rows[0]!); assert.deepEqual(activated, ['act-1', 'row-1'])
    },
  )

  const splits: string[] = []
  function CtxHarness() {
    const cardMenu = useContextMenuTrigger<string>({ returnFocusSelector: TRIAGE_CARD_TRIGGER_SELECTOR })
    const rowMenu = useContextMenuTrigger<string>({ returnFocusSelector: WORKING_SET_ROW_TRIGGER_SELECTOR })
    return (
      <div>
        <TriageCardGrid><TriageCard data-testid="ctx-card" title="Card" {...cardMenu.getTriggerProps('card-1')} /></TriageCardGrid>
        <PointDropdownMenu {...cardMenu.menuProps} aria-label="Card menu"><DropdownMenuItem onSelect={cardMenu.close}>Card action</DropdownMenuItem></PointDropdownMenu>
        <WorkingSetList><WorkingSetRow data-testid="ctx-row" title="Row" onSplitOpen={() => splits.push('row-1')} {...rowMenu.getTriggerProps('row-1')} /></WorkingSetList>
        <PointDropdownMenu {...rowMenu.menuProps} aria-label="Row menu"><DropdownMenuItem onSelect={rowMenu.close}>Row action</DropdownMenuItem></PointDropdownMenu>
      </div>
    )
  }
  await withMountedRoot(<CtxHarness />, async ({ host }) => {
    const [card, row] = [mustQuery<HTMLElement>(host, '[data-testid="ctx-card"]'), mustQuery<HTMLElement>(host, '[data-testid="ctx-row"]')]
    await actMouse(card, 'contextmenu', { clientX: 40, clientY: 40 }); assert.equal(card.getAttribute('data-context-menu-open'), 'true')
    await actMouse(row, 'contextmenu', { clientX: 40, clientY: 80 }); assert.equal(row.getAttribute('data-context-menu-open'), 'true')
    await actKey(mustQuery(row, WORKING_SET_ROW_TRIGGER_SELECTOR), 'Enter', MOD_ENTER); assert.deepEqual(splits, ['row-1'])
  })
})
