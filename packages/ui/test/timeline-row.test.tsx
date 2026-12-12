import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { Badge, IconButton, StatusLight, TimelineRow, TimelineRowAction } from '../src/index.js'
import { actClick, actRender, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

const readUiCss = (rel: string): string => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8')

async function withStyledRow(
  el: React.ReactElement,
  fn: (host: HTMLElement) => Promise<void> | void,
): Promise<void> {
  const style = document.createElement('style')
  style.textContent = [
    readUiCss('primitives/TimelineRow.css'),
    readUiCss('tokens.css'),
    readUiCss('primitives/Button.css'),
    readUiCss('primitives/Badge.css'),
  ].join('\n')
  document.head.appendChild(style)
  try {
    await withMountedRoot(el, ({ host }) => fn(host))
  } finally {
    style.remove()
  }
}

test('TimelineRow: display-only row is a labelled non-interactive group in four-zone order with no button', () => {
  const html = renderToString(
    <TimelineRow title="Done" icon="check" summary="3 files" status={<Badge tone="ok">ok</Badge>} trailing="120ms" />,
  )
  assert.doesNotMatch(html, /<button/)
  assert.match(
    html,
    new RegExp(
      'class="helmx-timeline-row-body" ' +
        'aria-labelledby="[^"]*-title [^"]*-summary [^"]*-status [^"]*-trailing" role="group"',
    ),
  )
  assert.equal(html.includes('helmx-timeline-row-chevron'), false)
  assert.match(html, /helmx-timeline-row-leading"[^>]*><span class="helmx-timeline-row-icon">/)
  assert.match(html, /helmx-timeline-row-title" id="[^"]*">Done<\/span>/)
})

test('TimelineRow: disclosure-only row toggles through one real button and flips chevron + aria-expanded', async () => {
  let toggles = 0
  let open = false
  await withMountedRoot(
    <TimelineRow
      title="Thinking and execution (3 steps)"
      summary="first line"
      disclosure={{
        open: false,
        controls: 'panel-1',
        label: 'Expand details',
        onToggle: () => {
          toggles += 1
          open = !open
        },
      }}
    />,
    async ({ host }) => {
      const body = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
      assert.ok(body !== null)
      assert.equal(host.querySelectorAll('button').length, 1)
      assert.equal(body.getAttribute('aria-expanded'), 'false')
      assert.equal(body.getAttribute('aria-controls'), 'panel-1')
      assert.equal(body.getAttribute('aria-labelledby')?.split(' ').length, 2)
      assert.equal(body.getAttribute('title'), 'Expand details')
      assert.equal(body.getAttribute('aria-describedby'), null)
      assert.ok(body.querySelector('.helmx-timeline-row-leading .lucide-chevron-right.helmx-timeline-row-chevron'))
      assert.deepEqual([...body.children].map((el) => el.classList[0]), [
        'helmx-timeline-row-leading',
        'helmx-timeline-row-content',
      ])
      assert.ok(host.querySelector('.helmx-timeline-row-disclosure') === null)

      await actClick(body)
      assert.equal(toggles, 1)
      assert.equal(open, true)
    },
  )
})

test('TimelineRow: navigation-only row navigates without declaring disclosure semantics', async () => {
  let navigations = 0
  await withMountedRoot(
    <TimelineRow
      title="Dispatch member"
      summary="@author"
      navigation={{ label: 'Dispatch member — open @author', onClick: () => { navigations += 1 } }}
      status={<StatusLight tone="done" label="Done" />}
    />,
    async ({ host }) => {
      const body = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
      assert.ok(body !== null)
      assert.equal(body.getAttribute('aria-expanded'), null)
      assert.equal(body.getAttribute('aria-controls'), null)
      assert.equal(body.getAttribute('aria-labelledby')?.split(' ').length, 3)
      assert.equal(body.getAttribute('title'), 'Dispatch member — open @author')
      assert.ok(body.querySelector('.helmx-timeline-row-link.lucide-external-link'))
      assert.ok(host.querySelector('.helmx-timeline-row-chevron') === null)
      await actClick(body)
      assert.equal(navigations, 1)
    },
  )
})

test('TimelineRow: disclosure + nav renders two sibling buttons with independent hit areas', async () => {
  const log: string[] = []
  await withMountedRoot(
    <TimelineRow
      title="Dispatch member"
      icon="bot"
      summary="@author · Implement token refresh"
      error
      disclosure={{
        open: false,
        controls: 'io-panel',
        label: 'Show input & output for swarm_dispatch_worker',
        onToggle: () => { log.push('disclosure') },
      }}
      navigation={{ label: 'Dispatch member — open @author', onClick: () => { log.push('navigation') } }}
      status={<StatusLight tone="failed" label="Failed" />}
      actions={
        <TimelineRowAction>
          <button type="button" aria-label="Copy">copy</button>
        </TimelineRowAction>
      }
    />,
    async ({ host }) => {
      const root = host.querySelector<HTMLElement>('.helmx-timeline-row')!
      assert.equal(root.hasAttribute('data-error'), true)
      assert.equal(root.hasAttribute('data-split'), true)
      const disclosure = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
      const body = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      const action = host.querySelector<HTMLButtonElement>('.helmx-timeline-row-actions button')!
      assert.ok(disclosure && body && action)
      assert.equal(host.querySelectorAll('button').length, 3)
      assert.equal(disclosure.contains(body) || body.contains(disclosure) || body.contains(action), false)
      assert.ok(disclosure.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING)
      assert.ok(disclosure.querySelector('.helmx-timeline-row-leading .helmx-timeline-row-chevron'))
      assert.ok(disclosure.querySelector('.helmx-timeline-row-leading .helmx-timeline-row-icon .lucide-bot'))
      assert.ok(body.querySelector('.helmx-timeline-row-leading') === null)
      assert.equal(disclosure.getAttribute('aria-expanded'), 'false')
      assert.equal(disclosure.getAttribute('aria-controls'), 'io-panel')
      assert.equal(disclosure.getAttribute('aria-labelledby'), body.getAttribute('aria-labelledby'))
      assert.equal(disclosure.getAttribute('title'), 'Show input & output for swarm_dispatch_worker')
      assert.equal(body.getAttribute('aria-expanded'), null)
      assert.equal(body.getAttribute('aria-labelledby')?.split(' ').length, 3)
      assert.equal(body.getAttribute('title'), 'Dispatch member — open @author')
      assert.deepEqual([...root.children].map((el) => el.classList[0]), [
        'helmx-timeline-row-disclosure',
        'helmx-timeline-row-body',
        'helmx-timeline-row-actions',
      ])
      assert.deepEqual([...body.children].map((el) => el.classList[0]), [
        'helmx-timeline-row-content',
        'helmx-timeline-row-result',
        'lucide',
      ])
      assert.ok(action.parentElement?.classList.contains('helmx-timeline-row-action'))

      await actClick(body)
      await actClick(disclosure)
      await actClick(action)
      assert.deepEqual(log, ['navigation', 'disclosure'])
    },
  )
})

test('TimelineRow: actions container wraps slot-injected IconButtons in the shared action language', async () => {
  await withMountedRoot(
    <TimelineRow
      title="Subagent report"
      disclosure={{ open: false, controls: 'p', label: 'Expand', onToggle: () => {} }}
      actions={
        <span style={{ display: 'contents' }} data-helmx-slot="builtin:changes/worktree-trace-inspect">
          <TimelineRowAction>
            <IconButton variant="ghost" size="xs" icon="file-diff" label="View changes" />
          </TimelineRowAction>
        </span>
      }
    />,
    ({ host }) => {
      const slot = host.querySelector<HTMLElement>('[data-helmx-slot]')
      assert.ok(slot?.parentElement?.classList.contains('helmx-timeline-row-actions'))
      const btn = host.querySelector<HTMLButtonElement>('.helmx-timeline-row-actions button')!
      assert.ok(btn !== null && btn.closest('.helmx-timeline-row-action') !== null)
      assert.equal(btn.getAttribute('aria-label'), 'View changes')
      assert.equal(host.querySelectorAll('button').length, 2)
      assert.ok(
        btn.compareDocumentPosition(host.querySelector('button.helmx-timeline-row-body')!) &
          Node.DOCUMENT_POSITION_PRECEDING,
      )
    },
  )
})

test('TimelineRow: composed accessible name references real nodes and blank optionals leave no dangling ids', () => {
  const html = renderToString(
    <TimelineRow
      title="Question"
      summary="Pick engine"
      status={<StatusLight tone="done" label="Replied" />}
      trailing="1.5s"
      disclosure={{ open: false, label: 'Expand details', onToggle: () => {} }}
    />,
  )
  const ids = /aria-labelledby="([^"]+)"/.exec(html)?.[1]?.split(' ') ?? []
  assert.equal(ids.length, 4)
  for (const id of ids) assert.ok(html.includes(`id="${id}"`), `referenced node ${id} exists`)
  assert.match(html, /title="Expand details"/)
  assert.doesNotMatch(html, /aria-describedby/)

  const sparse = renderToString(
    <TimelineRow title="Bash" disclosure={{ open: true, label: 'Collapse', onToggle: () => {} }} />,
  )
  assert.match(sparse, /aria-labelledby="[^"]*-title"/)
  assert.doesNotMatch(sparse, /aria-labelledby="[^"]*(summary|status|trailing)/)
  assert.match(sparse, /aria-expanded="true"/)
})

test('TimelineRow computed styles: single-line layout, muted icon, ellipsis summary, wrapper', async () => {
  await withStyledRow(
    <TimelineRow
      title="bash"
      icon="loader"
      spinning
      summary='cd /root/code/helm && rg -n "timeline-row" packages/web/src'
      trailing="1.5s"
      status={<Badge tone="ok">ok</Badge>}
      disclosure={{ open: false, label: 'Expand', onToggle: () => {} }}
    />,
    (host) => {
      const body = host.querySelector<HTMLElement>('.helmx-timeline-row-body')!
      const icon = host.querySelector<HTMLElement>('.helmx-timeline-row-icon')!
      const title = host.querySelector<HTMLElement>('.helmx-timeline-row-title')!
      const summary = host.querySelector<HTMLElement>('.helmx-timeline-row-summary')!
      const trailing = host.querySelector<HTMLElement>('.helmx-timeline-row-trailing')!
      const status = host.querySelector<HTMLElement>('.helmx-timeline-row-status')!
      const content = host.querySelector<HTMLElement>('.helmx-timeline-row-content')!
      assert.equal(getComputedStyle(body).flexWrap, 'nowrap')
      assert.equal(getComputedStyle(icon).opacity, '0.65')
      const titleStyle = getComputedStyle(title)
      assert.equal(titleStyle.flexShrink, '0')
      assert.notEqual(titleStyle.textOverflow, 'ellipsis')
      assert.equal(titleStyle.whiteSpace, 'nowrap')
      assert.equal(getComputedStyle(trailing).whiteSpace, 'nowrap')
      assert.equal(getComputedStyle(summary).flexShrink, '1')
      assert.equal(getComputedStyle(summary).textOverflow, 'ellipsis')
      assert.equal(getComputedStyle(trailing).flexShrink, '0')
      assert.ok(['', 'none'].includes(getComputedStyle(trailing).maxWidth))
      assert.equal(getComputedStyle(status).flexShrink, '0')
      assert.ok(['', 'none'].includes(getComputedStyle(status).maxWidth))
      assert.equal(getComputedStyle(content).display, 'flex')
      assert.equal(getComputedStyle(content).flexWrap, 'nowrap')

      const wrapper = host.querySelector<HTMLElement>('.helmx-timeline-row-container')!
      assert.ok(wrapper !== null && wrapper.contains(host.querySelector('.helmx-timeline-row')!))
      assert.equal(getComputedStyle(wrapper).containerType, 'inline-size')
      assert.equal(getComputedStyle(wrapper).width, '100%')
      assert.notEqual(getComputedStyle(host.querySelector('.helmx-timeline-row')!).containerType, 'inline-size')
    },
  )
})

test('TimelineRow computed styles: actions container normalizes controls and keeps square icon', async () => {
  await withStyledRow(
    <TimelineRow
      title="Subagent report"
      disclosure={{ open: false, label: 'Expand', onToggle: () => {} }}
      actions={
        <>
          <TimelineRowAction>
            <button type="button" className="btn btn-ghost btn-sm" aria-label="Copy">
              <svg width={12} height={12} />
            </button>
          </TimelineRowAction>
          <TimelineRowAction>
            <IconButton variant="ghost" size="xs" icon="file-diff" label="View changes" />
          </TimelineRowAction>
          <TimelineRowAction>
            <button type="button" className="btn btn-secondary btn-xs">
              <span className="btn-label">Open</span>
            </button>
          </TimelineRowAction>
          <span style={{ display: 'contents' }} data-helmx-slot="x/y">
            <TimelineRowAction>
              <button type="button" className="btn btn-ghost btn-sm" aria-label="Inspect">
                <svg width={12} height={12} />
              </button>
            </TimelineRowAction>
          </span>
        </>
      }
    />,
    (host) => {
      const buttons = [...host.querySelectorAll<HTMLButtonElement>('.helmx-timeline-row-actions button')]
      assert.equal(buttons.length, 4)
      const [copy, iconBtn, labelled, injected] = buttons as [
        HTMLButtonElement,
        HTMLButtonElement,
        HTMLButtonElement,
        HTMLButtonElement,
      ]
      const box = (el: HTMLElement) => ({
        h: getComputedStyle(el).height,
        w: getComputedStyle(el).width,
        pad: getComputedStyle(el).padding,
        fs: getComputedStyle(el).fontSize,
      })
      for (const el of [copy, iconBtn, labelled, injected]) {
        const b = box(el)
        assert.equal(b.h, '22px')
        assert.equal(b.fs, '11px')
        assert.equal(b.pad, '0px')
      }
      assert.ok(box(copy).w === '22px' && box(iconBtn).w === '22px' && box(injected).w === '22px')
      assert.ok(box(labelled).w !== '22px')
    },
  )
})

test('TimelineRow computed styles: empty slot collapses wrappers while real control stays visible', async () => {
  await withStyledRow(
    <TimelineRow
      title="Subagent"
      disclosure={{ open: false, label: 'Expand', onToggle: () => {} }}
      actions={
        <TimelineRowAction>
          <span style={{ display: 'contents' }} data-helmx-slot="builtin:changes/worktree-trace-inspect" />
        </TimelineRowAction>
      }
    />,
    (host) => {
      const actions = host.querySelector<HTMLElement>('.helmx-timeline-row-actions')!
      const wrapper = host.querySelector<HTMLElement>('.helmx-timeline-row-action')!
      assert.ok(actions !== null && wrapper !== null)
      assert.equal(getComputedStyle(actions).display, 'none')
      assert.equal(getComputedStyle(wrapper).display, 'none')
    },
  )

  await withStyledRow(
    <TimelineRow
      title="Subagent"
      disclosure={{ open: false, label: 'Expand', onToggle: () => {} }}
      actions={
        <TimelineRowAction>
          <IconButton variant="ghost" size="xs" icon="file-diff" label="View changes" />
        </TimelineRowAction>
      }
    />,
    (host) => {
      assert.notEqual(getComputedStyle(host.querySelector<HTMLElement>('.helmx-timeline-row-actions')!).display, 'none')
    },
  )
})

test('TimelineRow computed styles: badges stay compact 18px single-line and status is flex group', async () => {
  await withStyledRow(
    <TimelineRow
      title="Update steps"
      summary="2 of 3 done"
      status={
        <>
          <Badge tone="accent" mono>0/6</Badge>
          <StatusLight tone="working" label="Running" />
        </>
      }
      secondary={<span className="badge" title="branch">feat/oauth-flow</span>}
      trailing="1.5s"
      disclosure={{ open: false, label: 'Expand', onToggle: () => {} }}
    />,
    (host) => {
      const statusBadge = host.querySelector<HTMLElement>('.helmx-timeline-row-status .badge')!
      assert.equal(getComputedStyle(statusBadge).height, '18px')
      assert.equal(getComputedStyle(statusBadge).flexShrink, '0')
      const status = host.querySelector<HTMLElement>('.helmx-timeline-row-status')!
      const result = host.querySelector<HTMLElement>('.helmx-timeline-row-result')!
      assert.deepEqual([...result.children].map((el) => el.classList[0]), [
        'helmx-timeline-row-trailing',
        'helmx-timeline-row-status',
      ])
      assert.deepEqual([...status.children].map((el) => el.classList[0]), ['badge', 'helmx-status-light'])
      assert.equal(getComputedStyle(status).display, 'flex')
      assert.equal(getComputedStyle(status).whiteSpace, 'nowrap')
    },
  )
})

test('TimelineRow: stacked is an explicit opt-in attribute leaving other attributes untouched', async () => {
  await withMountedRoot(
    <TimelineRow
      title="Subagent"
      icon="bot"
      stacked
      secondary="#12"
      summary="prompt"
      error
      disclosure={{ open: false, controls: 'panel-stacked', label: 'Expand', onToggle: () => {} }}
      navigation={{ label: 'Open subagent conversation #12', onClick: () => {} }}
    />,
    ({ host }) => {
      const root = host.querySelector<HTMLElement>('.helmx-timeline-row')!
      assert.equal(root.hasAttribute('data-stacked'), true)
      assert.equal(root.getAttribute('data-stacked'), '')
      assert.ok(root.hasAttribute('data-split') && root.hasAttribute('data-error'))
      assert.equal(root.querySelector('.helmx-timeline-row-secondary')?.textContent, '#12')
      assert.equal(root.querySelectorAll('button').length, 2)
    },
  )
  assert.doesNotMatch(renderToString(<TimelineRow title="bash" summary="ls" stacked={false} />), /data-stacked/)
  assert.doesNotMatch(renderToString(<TimelineRow title="bash" summary="ls" />), /data-stacked/)
})

test('TimelineRow: statusLight pins rightmost after actions, wires aria-labelledby, and delegates clicks', async () => {
  let navClicks = 0
  let actionClicks = 0
  await withMountedRoot(
    <TimelineRow
      title="Fix auth"
      icon="bot"
      summary="editing..."
      trailing="2m04s"
      status={<Badge tone="neutral" mono>2/3</Badge>}
      navigation={{ label: 'Open Fix auth', onClick: () => { navClicks += 1 } }}
      actions={
        <TimelineRowAction>
          <IconButton
            variant="ghost"
            size="xs"
            icon="file-diff"
            label="View diff"
            onClick={() => {
              actionClicks += 1
            }}
          />
        </TimelineRowAction>
      }
      statusLight={<StatusLight tone="working" label="Running" />}
    />,
    async ({ host }) => {
      const root = host.querySelector<HTMLElement>('.helmx-timeline-row')!
      assert.deepEqual([...root.children].map((el) => el.classList[0]), [
        'helmx-timeline-row-body',
        'helmx-timeline-row-actions',
        'helmx-timeline-row-light',
      ])
      const body = root.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
      const light = root.querySelector<HTMLElement>('.helmx-timeline-row-light')!
      const actionBtn = root.querySelector<HTMLButtonElement>('.helmx-timeline-row-actions button')!
      assert.ok(body.getAttribute('aria-labelledby')?.includes(light.id))
      assert.equal(body.querySelector('.helmx-timeline-row-status .badge')?.textContent, '2/3')

      await actRender(() => {
        light.click()
        actionBtn.click()
      })
      assert.equal(navClicks, 1)
      assert.equal(actionClicks, 1)
    },
  )
})
