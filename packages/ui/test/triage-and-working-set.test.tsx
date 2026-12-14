/**
 * Unit, SSR, click-delegation, roving-nav, ref-forwarding, and context-menu tests
 * for `@helmx/ui` `TriageCard*` and `WorkingSet*` primitives.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import {
  Badge,
  Button,
  DropdownMenuItem,
  IconButton,
  PointDropdownMenu,
  StatusLight,
  TRIAGE_CARD_ACTION_SELECTOR,
  TRIAGE_CARD_SELECTOR,
  TRIAGE_CARD_TRIGGER_SELECTOR,
  TriageCard,
  TriageCardGrid,
  TriageProjectPill,
  WORKING_SET_ROW_ACTION_SELECTOR,
  WORKING_SET_ROW_SELECTOR,
  WORKING_SET_ROW_TRIGGER_SELECTOR,
  WORKING_SET_SECTION_HEAD_SELECTOR,
  WORKING_SET_SECTION_TOGGLE_SELECTOR,
  WorkingSetActionBar,
  WorkingSetControlRow,
  WorkingSetGroupTrigger,
  WorkingSetList,
  WorkingSetRow,
  WorkingSetSection,
  useContextMenuTrigger,
} from '../src/index.js'
import { actRender, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => {
  resetHappyDom()
})

const rect = (left: number, top: number, width = 120, height = 60) => ({ left, top, width, height })

async function dispatchKey(el: Element, init: KeyboardEventInit): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  await actRender(() => {
    el.dispatchEvent(event)
  })
  return event
}

test('TriageCard + TriageCardGrid + TriageProjectPill: SSR renders tones, quiet, slots, passthrough hooks, and actions-only', () => {
  const html = renderToString(
    <TriageCardGrid className="custom-grid" data-testid="grid">
      <TriageCard
        tone="attention"
        selected
        data-testid="card-attn"
        data-terminal-id="term-1"
        className="overview-card-hook"
        headClassName="head-hook"
        triggerClassName="trigger-hook"
        titleClassName="title-hook"
        headMetaClassName="head-meta-hook"
        statusSlotClassName="status-slot-hook"
        actionsClassName="actions-hook"
        attentionClassName="attn-hook"
        subtitleClassName="sub-hook"
        contextClassName="ctx-hook"
        leading={<span className="mono">#12</span>}
        title="Deploy pipeline"
        titleTitle="Open #12"
        headLeading={<span data-testid="pin-mark">P</span>}
        status={<StatusLight tone="blocked" label="Blocked" />}
        actions={<IconButton variant="ghost" size="xs" icon="more-horizontal" label="More" tabIndex={-1} />}
        attention="Waiting for approval"
        attentionId="attn-12"
        subtitle={<span>assistant · 2m</span>}
        context={<TriageProjectPill icon="folder" label="helm" title="/srv/helm" onClick={() => undefined} />}
      >
        <div data-testid="card-extra">Ask card</div>
      </TriageCard>
      <TriageCard
        tone="danger"
        quiet
        disabled
        title="Exited shell"
        actions={<IconButton variant="ghost" size="xs" icon="more-horizontal" label="More" tabIndex={-1} />}
        context={<TriageProjectPill label="static-repo" title="/srv/static-repo" />}
      />
      <TriageCard tone="running" title="Build worker" />
    </TriageCardGrid>,
  )

  assert.match(html, /helmx-triage-grid custom-grid/)
  assert.match(html, /helmx-triage-card helmx-triage-card-attention is-selected overview-card-hook/)
  assert.match(html, /data-terminal-id="term-1"/)
  assert.match(html, /helmx-triage-card-head head-hook/)
  assert.match(html, /helmx-triage-card-open trigger-hook/)
  assert.match(html, /aria-describedby="attn-12"/)
  assert.match(html, /id="attn-12" class="helmx-triage-card-attention attn-hook"/)
  assert.match(html, /helmx-triage-card-status-slot status-slot-hook/)
  assert.match(html, /helmx-triage-card-actions actions-hook/)
  assert.match(html, /helmx-triage-project helmx-triage-project-interactive/)
  assert.match(html, /helmx-triage-card-danger helmx-triage-card-quiet is-disabled/)
  assert.match(html, /helmx-triage-card-head-meta-actions-only/)
  assert.match(html, /helmx-triage-card-running/)
  assert.ok(!html.includes('helmx-select-card-icon'), 'TriageCard must not render a 32x32 icon box')
  assert.ok(!html.includes('helmx-card-footer'), 'TriageCard must not render a heavy footer divider')
})

test('TriageCard: click delegation ignores nested controls and text selection, no double-fire, Mod+Enter split', async () => {
  const events: string[] = []
  await withMountedRoot(
    <TriageCardGrid>
      <TriageCard
        data-testid="card"
        title="Active task"
        subtitle={<span data-testid="sub">assistant · running</span>}
        actions={
          <button
            type="button"
            className="menu-btn"
            tabIndex={-1}
            onClick={() => events.push('menu')}
          >
            More
          </button>
        }
        context={
          <TriageProjectPill
            label="helm"
            onClick={() => events.push('project')}
          />
        }
        onActivate={() => events.push('activate')}
        onSplitOpen={() => events.push('split')}
      >
        <button type="button" className="child-btn" onClick={() => events.push('child')}>
          Jump
        </button>
      </TriageCard>
      <TriageCard
        data-testid="disabled-card"
        disabled
        title="Disabled task"
        onActivate={() => events.push('disabled-activate')}
        onSplitOpen={() => events.push('disabled-split')}
      />
    </TriageCardGrid>,
    async ({ host }) => {
      const card = host.querySelector<HTMLElement>('[data-testid="card"]')!
      const trigger = card.querySelector<HTMLButtonElement>(TRIAGE_CARD_TRIGGER_SELECTOR)!
      const sub = card.querySelector<HTMLElement>('[data-testid="sub"]')!
      const menuBtn = card.querySelector<HTMLButtonElement>('.menu-btn')!
      const projectBtn = card.querySelector<HTMLButtonElement>('.helmx-triage-project-interactive')!
      const childBtn = card.querySelector<HTMLButtonElement>('.child-btn')!
      const disabledCard = host.querySelector<HTMLElement>('[data-testid="disabled-card"]')!
      const disabledTrigger = disabledCard.querySelector<HTMLButtonElement>(TRIAGE_CARD_TRIGGER_SELECTOR)!

      // Clicking card surface delegates once
      await actRender(() => sub.click())
      assert.deepEqual(events, ['activate'])

      // Clicking trigger does not bubble to double-fire
      await actRender(() => trigger.click())
      assert.deepEqual(events, ['activate', 'activate'])

      // Clicking actions, project pill, and nested child controls must NOT activate card
      await actRender(() => {
        menuBtn.click()
        projectBtn.click()
        childBtn.click()
      })
      assert.deepEqual(events, ['activate', 'activate', 'menu', 'project', 'child'])

      // Non-collapsed text selection inside card suppresses surface activation
      const originalGetSelection = window.getSelection
      window.getSelection = () =>
        ({
          isCollapsed: false,
          anchorNode: sub,
          focusNode: sub,
          rangeCount: 0,
          toString: () => 'running',
        }) as unknown as Selection
      try {
        await actRender(() => sub.click())
      } finally {
        window.getSelection = originalGetSelection
      }
      assert.deepEqual(events, ['activate', 'activate', 'menu', 'project', 'child'])

      // Mod+Enter triggers split (respecting IME composition)
      await dispatchKey(trigger, { key: 'Enter', ctrlKey: true, isComposing: true })
      assert.deepEqual(events, ['activate', 'activate', 'menu', 'project', 'child'])

      const isApple =
        typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent)
      const splitEv = await dispatchKey(trigger, { key: 'Enter', metaKey: isApple, ctrlKey: !isApple })
      assert.equal(splitEv.defaultPrevented, true)
      assert.deepEqual(events, ['activate', 'activate', 'menu', 'project', 'child', 'split'])

      // Disabled card ignores clicks and split key
      await actRender(() => {
        disabledCard.click()
        disabledTrigger.click()
      })
      await dispatchKey(disabledTrigger, { key: 'Enter', metaKey: isApple, ctrlKey: !isApple })
      assert.deepEqual(events, ['activate', 'activate', 'menu', 'project', 'child', 'split'])
    },
  )
})

test('TriageCardGrid: 4-way roving nav + header action roving + keyboardNav={false} opt-out', async () => {
  await withMountedRoot(
    <div>
      <TriageCardGrid data-testid="roving-grid">
        {['a', 'b', 'c'].map((id) => (
          <TriageCard
            key={id}
            title={id}
            actions={<button type="button" className="act-btn">{id}-act</button>}
          />
        ))}
      </TriageCardGrid>
      <TriageCardGrid data-testid="static-grid" keyboardNav={false}>
        <TriageCard title="x" />
        <TriageCard title="y" />
      </TriageCardGrid>
    </div>,
    async ({ host }) => {
      const rovingGrid = host.querySelector<HTMLElement>('[data-testid="roving-grid"]')!
      const cards = Array.from(rovingGrid.querySelectorAll<HTMLElement>(TRIAGE_CARD_SELECTOR))
      const triggers = Array.from(rovingGrid.querySelectorAll<HTMLButtonElement>(TRIAGE_CARD_TRIGGER_SELECTOR))
      const actions = Array.from(rovingGrid.querySelectorAll<HTMLButtonElement>(TRIAGE_CARD_ACTION_SELECTOR))
      assert.equal(cards.length, 3)
      assert.equal(triggers.length, 3)
      assert.equal(actions.length, 3)

      const rects = [rect(0, 0), rect(160, 0), rect(160, 80)]
      triggers.forEach((btn, idx) => {
        btn.getBoundingClientRect = () => rects[idx]! as DOMRect
      })

      assert.equal(triggers[0]!.tabIndex, 0)
      assert.equal(triggers[1]!.tabIndex, -1)
      assert.equal(triggers[2]!.tabIndex, -1)
      assert.ok(actions.every((btn) => btn.tabIndex === -1))

      await actRender(() => triggers[0]!.focus())
      await dispatchKey(triggers[0]!, { key: 'ArrowRight' })
      assert.ok(document.activeElement === actions[0])
      await dispatchKey(actions[0]!, { key: 'ArrowLeft' })
      assert.ok(document.activeElement === triggers[0])
      await dispatchKey(triggers[0]!, { key: 'ArrowRight' })
      await dispatchKey(actions[0]!, { key: 'ArrowRight' })
      assert.ok(document.activeElement === triggers[1])
      await dispatchKey(triggers[1]!, { key: 'ArrowDown' })
      assert.ok(document.activeElement === triggers[2])
      await dispatchKey(triggers[2]!, { key: 'ArrowUp' })
      assert.ok(document.activeElement === triggers[1])

      // keyboardNav={false} leaves every trigger at natural tabIndex 0
      const staticTriggers = Array.from(
        host.querySelectorAll<HTMLButtonElement>(`[data-testid="static-grid"] ${TRIAGE_CARD_TRIGGER_SELECTOR}`),
      )
      assert.equal(staticTriggers.length, 2)
      assert.ok(staticTriggers.every((btn) => btn.tabIndex === 0))
    },
  )
})

test('WorkingSet*: SSR renders icon-free section headers, quiet two-line rows, collapsedAttention, and passthrough hooks', () => {
  const html = renderToString(
    <div>
      <WorkingSetActionBar className="sidebar-topic-actions">
        <Button size="sm" aria-current="page">Overview</Button>
        <Button size="sm">New</Button>
      </WorkingSetActionBar>
      <WorkingSetControlRow
        start={<WorkingSetGroupTrigger label="Status" labelClassName="sidebar-group-by-label" aria-expanded={false} />}
        actions={<IconButton variant="ghost" size="sm" icon="list-filter" label="Filter" />}
      />
      <WorkingSetList variant="sections">
        <WorkingSetSection
          title="Running"
          toggleId="sec-running"
          open
          count={2}
          collapsedAttention={<StatusLight size="sm" tone="blocked" label="Needs attention" />}
          actions={<IconButton variant="ghost" size="xs" icon="plus" label="New" tabIndex={-1} />}
        >
          <WorkingSetList role="list" keyboardNav={false}>
            <WorkingSetRow
              role="listitem"
              data-terminal-row-id="t-1"
              active
              title="Main shell"
              status={<StatusLight size="sm" tone="working" label="Working" />}
              actions={<IconButton variant="ghost" size="xs" icon="more-horizontal" label="More" tabIndex={-1} />}
              actionsProps={{ 'data-sidebar-nav-close': 'false' }}
              meta={<span>zsh · helm</span>}
              metaTrailing={<span className="tabular-nums">1m</span>}
            />
            <WorkingSetRow
              role="listitem"
              quiet
              selected
              leading={<span data-testid="batch-box">[]</span>}
              title="Idle shell"
              triggerProps={{ 'aria-current': undefined, 'aria-pressed': true }}
              actions={<IconButton variant="ghost" size="xs" icon="more-horizontal" label="More" tabIndex={-1} />}
            />
            <WorkingSetRow
              role="listitem"
              renaming
              located
              titleSlot={<input type="text" className="rename-input" defaultValue="Renamed" aria-label="Rename" />}
            />
          </WorkingSetList>
        </WorkingSetSection>
        <WorkingSetSection
          title="remote-a"
          monoTitle
          open={false}
          badge={<Badge tone="warn">Offline</Badge>}
          count={1}
          collapsedAttention={<StatusLight size="sm" tone="blocked" label="Attention" />}
          collapsedAttentionProps={{ 'data-testid': 'collapsed-attn' }}
        >
          <WorkingSetRow title="Hidden child" />
        </WorkingSetSection>
      </WorkingSetList>
    </div>,
  )

  assert.match(html, /helmx-working-set-actions sidebar-topic-actions/)
  assert.match(html, /helmx-working-set-group-label sidebar-group-by-label/)
  assert.match(html, /aria-labelledby="sec-running"/)
  assert.match(html, /helmx-working-set-row is-active/)
  assert.match(html, /data-sidebar-nav-close="false"/)
  assert.match(html, /helmx-working-set-row-quiet helmx-working-set-row-has-leading is-selected/)
  assert.match(html, /aria-pressed="true"/)
  assert.match(html, /helmx-working-set-row-head-meta-actions-only/)
  assert.match(html, /is-located is-renaming/)
  assert.match(html, /class="rename-input"/)
  // Open section must NOT render collapsedAttention; collapsed section MUST render it and hide children
  assert.match(html, /data-testid="collapsed-attn"/)
  assert.equal(html.includes('Needs attention'), false)
  assert.equal(html.includes('Hidden child'), false)
  assert.match(html, /helmx-working-set-section-title mono/)
})

test('WorkingSet*: zero default icons, ref forwarding, vertical roving, and caller onKeyDown precedence', async () => {
  const triggerRef = React.createRef<HTMLButtonElement>()
  const rowRef = React.createRef<HTMLDivElement>()
  const listRef = React.createRef<HTMLDivElement>()
  const keyOrder: string[] = []
  const activated: string[] = []

  await withMountedRoot(
    <div>
      <WorkingSetControlRow
        start={<WorkingSetGroupTrigger ref={triggerRef} label="By status" />}
      />
      <WorkingSetList
        ref={listRef}
        variant="sections"
        itemSelector={`${WORKING_SET_SECTION_TOGGLE_SELECTOR}, ${WORKING_SET_ROW_TRIGGER_SELECTOR}`}
        rowSelector={`${WORKING_SET_SECTION_HEAD_SELECTOR}, ${WORKING_SET_ROW_SELECTOR}`}
        rowActionSelector={`.sec-add-btn, ${WORKING_SET_ROW_ACTION_SELECTOR}`}
        onKeyDown={(event) => {
          keyOrder.push(`caller:${event.key}`)
          if (event.key === 'ArrowRight' && (event.target as Element).matches(WORKING_SET_SECTION_TOGGLE_SELECTOR)) {
            event.preventDefault()
            keyOrder.push('caller-handled-section-right')
          }
        }}
      >
        <WorkingSetSection
          title="Group A"
          open
          count={2}
          actions={
            <button type="button" className="sec-add-btn" tabIndex={-1}>
              +
            </button>
          }
        >
          <WorkingSetList role="list" keyboardNav={false}>
            <WorkingSetRow
              ref={rowRef}
              role="listitem"
              title="Row 1"
              onActivate={() => activated.push('row-1')}
              actions={
                <button type="button" className="row-act-1" tabIndex={-1} onClick={() => activated.push('act-1')}>
                  ...
                </button>
              }
            />
            <WorkingSetRow
              role="listitem"
              active
              title="Row 2"
              onActivate={() => activated.push('row-2')}
              actions={
                <button type="button" className="row-act-2" tabIndex={-1} onClick={() => activated.push('act-2')}>
                  ...
                </button>
              }
            />
          </WorkingSetList>
        </WorkingSetSection>
      </WorkingSetList>
    </div>,
    async ({ host }) => {
      assert.ok(triggerRef.current instanceof HTMLButtonElement)
      assert.ok(rowRef.current instanceof HTMLDivElement)
      assert.ok(listRef.current instanceof HTMLDivElement)

      // Zero default leading SVGs inside row trigger; exactly 1 chevron SVG inside section toggle
      const toggle = host.querySelector<HTMLButtonElement>(WORKING_SET_SECTION_TOGGLE_SELECTOR)!
      assert.equal(toggle.querySelectorAll('svg').length, 1)
      assert.equal(toggle.getAttribute('data-sidebar-nav-close'), null)

      const rowTriggers = Array.from(host.querySelectorAll<HTMLButtonElement>(WORKING_SET_ROW_TRIGGER_SELECTOR))
      assert.equal(rowTriggers.length, 2)
      assert.equal(rowTriggers[0]!.querySelectorAll('svg').length, 0)
      assert.equal(rowTriggers[1]!.querySelectorAll('svg').length, 0)

      // Active row owns the initial roving Tab stop
      assert.equal(toggle.tabIndex, -1)
      assert.equal(rowTriggers[0]!.tabIndex, -1)
      assert.equal(rowTriggers[1]!.tabIndex, 0)

      // ArrowUp from active Row 2 -> Row 1 -> Group A toggle
      await actRender(() => rowTriggers[1]!.focus())
      await dispatchKey(rowTriggers[1]!, { key: 'ArrowUp' })
      assert.ok(document.activeElement === rowTriggers[0])
      await dispatchKey(rowTriggers[0]!, { key: 'ArrowUp' })
      assert.ok(document.activeElement === toggle)

      // Caller onKeyDown runs BEFORE internal nav.onKeyDown and can consume ArrowRight on section toggle
      keyOrder.length = 0
      await dispatchKey(toggle, { key: 'ArrowRight' })
      assert.deepEqual(keyOrder, ['caller:ArrowRight', 'caller-handled-section-right'])
      assert.ok(document.activeElement === toggle, 'internal roving respected event.defaultPrevented')

      // ArrowDown to Row 1, ArrowRight into row action, ArrowLeft back to Row 1
      await dispatchKey(toggle, { key: 'ArrowDown' })
      assert.ok(document.activeElement === rowTriggers[0])
      const rowAct1 = host.querySelector<HTMLButtonElement>('.row-act-1')!
      await dispatchKey(rowTriggers[0]!, { key: 'ArrowRight' })
      assert.ok(document.activeElement === rowAct1)
      await dispatchKey(rowAct1, { key: 'ArrowLeft' })
      assert.ok(document.activeElement === rowTriggers[0])

      // Action click does not trigger row onActivate
      await actRender(() => rowAct1.click())
      assert.deepEqual(activated, ['act-1'])
      await actRender(() => rowTriggers[0]!.click())
      assert.deepEqual(activated, ['act-1', 'row-1'])
    },
  )
})

test('TriageCard & WorkingSetRow: useContextMenuTrigger integration and WorkingSetRow Mod+Enter split', async () => {
  const splits: string[] = []

  function Harness(): React.ReactElement {
    const cardMenu = useContextMenuTrigger<string>({ returnFocusSelector: TRIAGE_CARD_TRIGGER_SELECTOR })
    const rowMenu = useContextMenuTrigger<string>({ returnFocusSelector: WORKING_SET_ROW_TRIGGER_SELECTOR })
    return (
      <div>
        <TriageCardGrid>
          <TriageCard
            data-testid="ctx-card"
            title="Card target"
            {...cardMenu.getTriggerProps('card-1')}
          />
        </TriageCardGrid>
        <PointDropdownMenu {...cardMenu.menuProps} aria-label="Card menu">
          <DropdownMenuItem onSelect={cardMenu.close}>Card action</DropdownMenuItem>
        </PointDropdownMenu>

        <WorkingSetList>
          <WorkingSetRow
            data-testid="ctx-row"
            title="Row target"
            onSplitOpen={() => splits.push('row-1')}
            {...rowMenu.getTriggerProps('row-1')}
          />
        </WorkingSetList>
        <PointDropdownMenu {...rowMenu.menuProps} aria-label="Row menu">
          <DropdownMenuItem onSelect={rowMenu.close}>Row action</DropdownMenuItem>
        </PointDropdownMenu>
      </div>
    )
  }

  await withMountedRoot(<Harness />, async ({ host }) => {
    const card = host.querySelector<HTMLElement>('[data-testid="ctx-card"]')!
    const row = host.querySelector<HTMLElement>('[data-testid="ctx-row"]')!
    const rowTrigger = row.querySelector<HTMLButtonElement>(WORKING_SET_ROW_TRIGGER_SELECTOR)!

    // Right-click stamps data-context-menu-open="true" on both surfaces
    await actRender(() => {
      card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }))
    })
    assert.equal(card.getAttribute('data-context-menu-open'), 'true')

    await actRender(() => {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 80 }))
    })
    assert.equal(row.getAttribute('data-context-menu-open'), 'true')

    // Mod+Enter on WorkingSetRow trigger fires onSplitOpen
    const isApple =
      typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent)
    await dispatchKey(rowTrigger, { key: 'Enter', metaKey: isApple, ctrlKey: !isApple })
    assert.deepEqual(splits, ['row-1'])
  })
})
