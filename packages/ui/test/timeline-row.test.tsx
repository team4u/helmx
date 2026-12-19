import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { Badge, DISCLOSURE_SCROLLING_ATTR, IconButton, StatusLight, TimelineRow, TimelineRowAction } from '../src/index.js'
import { actClick, actRender, mustQuery, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

const UI_CSS = ['primitives/TimelineRow.css', 'tokens.css', 'primitives/Button.css', 'primitives/Badge.css']
  .map((rel) => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8')).join('\n')
const childClasses = (el: Element) => [...el.children].map((c) => c.classList[0])
const noopDisc = (open = false, extra: Record<string, unknown> = {}) => ({ open, label: 'Expand', onToggle: () => {}, ...extra })

async function withStyledRow(el: React.ReactElement, fn: (host: HTMLElement) => Promise<void> | void): Promise<void> {
  const style = document.head.appendChild(Object.assign(document.createElement('style'), { textContent: UI_CSS }))
  try { await withMountedRoot(el, ({ host }) => fn(host)) } finally { style.remove() }
}

test('TimelineRow SSR: display-only group and composed aria-labelledby with no dangling ids', () => {
  const html = renderToString(<TimelineRow title="Done" icon="check" summary="3 files" status={<Badge tone="ok">ok</Badge>} trailing="120ms" />)
  assert.doesNotMatch(html, /<button/)
  assert.match(html, /class="helmx-timeline-row-body" aria-labelledby="[^"]*-title [^"]*-summary [^"]*-status [^"]*-trailing" role="group"/)
  assert.ok(!html.includes('helmx-timeline-row-chevron'))
  assert.match(html, /helmx-timeline-row-leading"[^>]*><span class="helmx-timeline-row-icon">/)
  assert.match(html, /helmx-timeline-row-title" id="[^"]*">Done<\/span>/)

  const full = renderToString(<TimelineRow title="Question" summary="Pick engine" status={<StatusLight tone="done" label="Replied" />} trailing="1.5s" disclosure={noopDisc(false, { label: 'Expand details' })} />)
  const ids = /aria-labelledby="([^"]+)"/.exec(full)?.[1]?.split(' ') ?? []
  assert.equal(ids.length, 4)
  for (const id of ids) assert.ok(full.includes(`id="${id}"`), `missing ${id}`)
  assert.ok(full.includes('title="Expand details"') && !full.includes('aria-describedby'))

  const sparse = renderToString(<TimelineRow title="Bash" disclosure={noopDisc(true, { label: 'Collapse' })} />)
  assert.match(sparse, /aria-labelledby="[^"]*-title"/); assert.doesNotMatch(sparse, /aria-labelledby="[^"]*(summary|status|trailing)/); assert.match(sparse, /aria-expanded="true"/)
})

test('TimelineRow interactive modes: disclosure-only, navigation-only, and split disclosure + nav + actions', async () => {
  let [toggles, open, navs] = [0, false, 0]
  await withMountedRoot(
    <TimelineRow title="Thinking and execution (3 steps)" summary="first line" disclosure={{ open: false, controls: 'panel-1', label: 'Expand details', onToggle: () => { toggles += 1; open = !open } }} />,
    async ({ host }) => {
      const body = mustQuery<HTMLButtonElement>(host, 'button.helmx-timeline-row-body')
      assert.deepEqual([host.querySelectorAll('button').length, body.getAttribute('aria-expanded'), body.getAttribute('aria-controls'), body.getAttribute('aria-labelledby')?.split(' ').length, body.getAttribute('title'), body.getAttribute('aria-describedby')], [1, 'false', 'panel-1', 2, 'Expand details', null])
      assert.ok(body.querySelector('.helmx-timeline-row-leading .lucide-chevron-right.helmx-timeline-row-chevron') && !host.querySelector('.helmx-timeline-row-disclosure'))
      assert.deepEqual(childClasses(body), ['helmx-timeline-row-leading', 'helmx-timeline-row-content'])
      await actClick(body); assert.deepEqual([toggles, open], [1, true])
    },
  )

  await withMountedRoot(
    <TimelineRow title="Dispatch member" summary="@author" navigation={{ label: 'Dispatch member — open @author', onClick: () => { navs += 1 } }} status={<StatusLight tone="done" label="Done" />} />,
    async ({ host }) => {
      const body = mustQuery<HTMLButtonElement>(host, 'button.helmx-timeline-row-body')
      assert.deepEqual([body.getAttribute('aria-expanded'), body.getAttribute('aria-controls'), body.getAttribute('aria-labelledby')?.split(' ').length, body.getAttribute('title')], [null, null, 3, 'Dispatch member — open @author'])
      assert.ok(body.querySelector('.helmx-timeline-row-link.lucide-external-link') && !host.querySelector('.helmx-timeline-row-chevron'))
      await actClick(body); assert.equal(navs, 1)
    },
  )

  const log: string[] = []
  await withMountedRoot(
    <TimelineRow title="Dispatch member" icon="bot" summary="@author · Implement token refresh" error
      disclosure={{ open: false, controls: 'io-panel', label: 'Show input & output for swarm_dispatch_worker', onToggle: () => { log.push('disclosure') } }}
      navigation={{ label: 'Dispatch member — open @author', onClick: () => { log.push('navigation') } }}
      status={<StatusLight tone="failed" label="Failed" />}
      actions={<TimelineRowAction><button type="button" aria-label="Copy">copy</button></TimelineRowAction>} />,
    async ({ host }) => {
      const root = mustQuery<HTMLElement>(host, '.helmx-timeline-row')
      const disc = mustQuery<HTMLButtonElement>(host, 'button.helmx-timeline-row-disclosure')
      const body = mustQuery<HTMLButtonElement>(host, 'button.helmx-timeline-row-body')
      const actBtn = mustQuery<HTMLButtonElement>(host, '.helmx-timeline-row-actions button')
      assert.ok(root.hasAttribute('data-error') && root.hasAttribute('data-split') && host.querySelectorAll('button').length === 3)
      assert.ok(!disc.contains(body) && !body.contains(disc) && !body.contains(actBtn) && (disc.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING))
      assert.ok(disc.querySelector('.helmx-timeline-row-leading .helmx-timeline-row-chevron') && disc.querySelector('.helmx-timeline-row-leading .helmx-timeline-row-icon .lucide-bot') && !body.querySelector('.helmx-timeline-row-leading'))
      assert.deepEqual([disc.getAttribute('aria-expanded'), disc.getAttribute('aria-controls'), disc.getAttribute('aria-labelledby'), disc.getAttribute('title')], ['false', 'io-panel', body.getAttribute('aria-labelledby'), 'Show input & output for swarm_dispatch_worker'])
      assert.deepEqual([body.getAttribute('aria-expanded'), body.getAttribute('aria-labelledby')?.split(' ').length, body.getAttribute('title')], [null, 3, 'Dispatch member — open @author'])
      assert.deepEqual(childClasses(root), ['helmx-timeline-row-disclosure', 'helmx-timeline-row-body', 'helmx-timeline-row-actions'])
      assert.deepEqual(childClasses(body), ['helmx-timeline-row-content', 'helmx-timeline-row-result', 'lucide'])
      assert.ok(actBtn.parentElement?.classList.contains('helmx-timeline-row-action'))
      await actClick(body); await actClick(disc); await actClick(actBtn); assert.deepEqual(log, ['navigation', 'disclosure'])
    },
  )
})

test('TimelineRow slots, stacked opt-in, and rightmost statusLight click delegation', async () => {
  await withMountedRoot(
    <TimelineRow title="Subagent report" disclosure={noopDisc(false, { controls: 'p' })}
      actions={<span style={{ display: 'contents' }} data-helmx-slot="builtin:changes/worktree-trace-inspect"><TimelineRowAction><IconButton variant="ghost" size="xs" icon="file-diff" label="View changes" /></TimelineRowAction></span>} />,
    ({ host }) => {
      assert.ok(host.querySelector('[data-helmx-slot]')?.parentElement?.classList.contains('helmx-timeline-row-actions'))
      const btn = mustQuery<HTMLButtonElement>(host, '.helmx-timeline-row-actions button')
      assert.ok(btn.closest('.helmx-timeline-row-action') !== null && btn.getAttribute('aria-label') === 'View changes' && host.querySelectorAll('button').length === 2)
      assert.ok(btn.compareDocumentPosition(mustQuery(host, 'button.helmx-timeline-row-body')) & Node.DOCUMENT_POSITION_PRECEDING)
    },
  )

  await withMountedRoot(
    <TimelineRow title="Subagent" icon="bot" stacked secondary="#12" summary="prompt" error disclosure={noopDisc(false, { controls: 'panel-stacked' })} navigation={{ label: 'Open #12', onClick: () => {} }} />,
    ({ host }) => {
      const root = mustQuery<HTMLElement>(host, '.helmx-timeline-row')
      assert.ok(root.getAttribute('data-stacked') === '' && root.hasAttribute('data-split') && root.hasAttribute('data-error') && root.querySelector('.helmx-timeline-row-secondary')?.textContent === '#12' && root.querySelectorAll('button').length === 2)
    },
  )
  assert.ok(!renderToString(<TimelineRow title="bash" summary="ls" stacked={false} />).includes('data-stacked') && !renderToString(<TimelineRow title="bash" summary="ls" />).includes('data-stacked'))

  let [navClicks, actionClicks] = [0, 0]
  await withMountedRoot(
    <TimelineRow title="Fix auth" icon="bot" summary="editing..." trailing="2m04s" status={<Badge tone="neutral" mono>2/3</Badge>}
      navigation={{ label: 'Open Fix auth', onClick: () => { navClicks += 1 } }}
      actions={<TimelineRowAction><IconButton variant="ghost" size="xs" icon="file-diff" label="View diff" onClick={() => { actionClicks += 1 }} /></TimelineRowAction>}
      statusLight={<StatusLight tone="working" label="Running" />} />,
    async ({ host }) => {
      const root = mustQuery<HTMLElement>(host, '.helmx-timeline-row')
      assert.deepEqual(childClasses(root), ['helmx-timeline-row-body', 'helmx-timeline-row-actions', 'helmx-timeline-row-light'])
      const [body, light, actionBtn] = [mustQuery<HTMLButtonElement>(root, 'button.helmx-timeline-row-body'), mustQuery<HTMLElement>(root, '.helmx-timeline-row-light'), mustQuery<HTMLButtonElement>(root, '.helmx-timeline-row-actions button')]
      assert.ok(body.getAttribute('aria-labelledby')?.includes(light.id) && body.querySelector('.helmx-timeline-row-status .badge')?.textContent === '2/3')
      await actRender(() => { light.click(); actionBtn.click() })
      assert.deepEqual([navClicks, actionClicks], [1, 1])
    },
  )
})

test('TimelineRow computed styles: single-line layout, action normalization, empty slot collapse, badges', async () => {
  await withStyledRow(
    <TimelineRow title="bash" icon="loader" spinning summary='cd /root/code/helm && rg -n "timeline-row" packages/web/src' trailing="1.5s" status={<Badge tone="ok">ok</Badge>} disclosure={noopDisc()} />,
    (host) => {
      const cs = (sel: string) => getComputedStyle(mustQuery<HTMLElement>(host, sel))
      const [titleCs, trailCs, statCs] = [cs('.helmx-timeline-row-title'), cs('.helmx-timeline-row-trailing'), cs('.helmx-timeline-row-status')]
      assert.ok(cs('.helmx-timeline-row-body').flexWrap === 'nowrap' && cs('.helmx-timeline-row-icon').opacity === '0.65')
      assert.ok(titleCs.flexShrink === '0' && titleCs.textOverflow !== 'ellipsis' && titleCs.whiteSpace === 'nowrap')
      assert.ok(cs('.helmx-timeline-row-summary').flexShrink === '1' && cs('.helmx-timeline-row-summary').textOverflow === 'ellipsis')
      assert.ok(trailCs.whiteSpace === 'nowrap' && trailCs.flexShrink === '0' && ['', 'none'].includes(trailCs.maxWidth) && statCs.flexShrink === '0' && ['', 'none'].includes(statCs.maxWidth))
      assert.ok(cs('.helmx-timeline-row-content').display === 'flex' && cs('.helmx-timeline-row-content').flexWrap === 'nowrap')
      const wrapper = mustQuery<HTMLElement>(host, '.helmx-timeline-row-container')
      assert.ok(wrapper.contains(mustQuery(host, '.helmx-timeline-row')) && getComputedStyle(wrapper).containerType === 'inline-size' && getComputedStyle(wrapper).width === '100%' && cs('.helmx-timeline-row').containerType !== 'inline-size')
    },
  )

  await withStyledRow(
    <TimelineRow title="Subagent report" disclosure={noopDisc()} actions={<>
      <TimelineRowAction><button type="button" className="btn btn-ghost btn-sm" aria-label="Copy"><svg width={12} height={12} /></button></TimelineRowAction>
      <TimelineRowAction><IconButton variant="ghost" size="xs" icon="file-diff" label="View changes" /></TimelineRowAction>
      <TimelineRowAction><button type="button" className="btn btn-secondary btn-xs"><span className="btn-label">Open</span></button></TimelineRowAction>
      <span style={{ display: 'contents' }} data-helmx-slot="x/y"><TimelineRowAction><button type="button" className="btn btn-ghost btn-sm" aria-label="Inspect"><svg width={12} height={12} /></button></TimelineRowAction></span>
    </>} />,
    (host) => {
      const btns = [...host.querySelectorAll<HTMLButtonElement>('.helmx-timeline-row-actions button')]
      assert.equal(btns.length, 4)
      for (const el of btns) { const s = getComputedStyle(el); assert.deepEqual([s.height, s.fontSize, s.padding], ['22px', '11px', '0px']) }
      assert.ok([btns[0]!, btns[1]!, btns[3]!].every((el) => getComputedStyle(el).width === '22px') && getComputedStyle(btns[2]!).width !== '22px')
    },
  )

  await withStyledRow(
    <TimelineRow title="Subagent" disclosure={noopDisc()} actions={<TimelineRowAction><span style={{ display: 'contents' }} data-helmx-slot="builtin:changes/worktree-trace-inspect" /></TimelineRowAction>} />,
    (host) => assert.deepEqual([getComputedStyle(mustQuery(host, '.helmx-timeline-row-actions')).display, getComputedStyle(mustQuery(host, '.helmx-timeline-row-action')).display], ['none', 'none']),
  )
  await withStyledRow(
    <TimelineRow title="Subagent" disclosure={noopDisc()} actions={<TimelineRowAction><IconButton variant="ghost" size="xs" icon="file-diff" label="View changes" /></TimelineRowAction>} />,
    (host) => assert.notEqual(getComputedStyle(mustQuery(host, '.helmx-timeline-row-actions')).display, 'none'),
  )
  await withStyledRow(
    <TimelineRow title="Update steps" summary="2 of 3 done" status={<><Badge tone="accent" mono>0/6</Badge><StatusLight tone="working" label="Running" /></>} secondary={<span className="badge" title="branch">feat/oauth-flow</span>} trailing="1.5s" disclosure={noopDisc()} />,
    (host) => {
      const badgeCs = getComputedStyle(mustQuery(host, '.helmx-timeline-row-status .badge'))
      const status = mustQuery(host, '.helmx-timeline-row-status')
      assert.deepEqual([badgeCs.height, badgeCs.flexShrink, getComputedStyle(status).display, getComputedStyle(status).whiteSpace], ['18px', '0', 'flex', 'nowrap'])
      assert.deepEqual(childClasses(mustQuery(host, '.helmx-timeline-row-result')), ['helmx-timeline-row-trailing', 'helmx-timeline-row-status'])
      assert.deepEqual(childClasses(status), ['badge', 'helmx-status-light'])
    },
  )
})

test('TimelineRow failure: only the left × carries the error — tooltip + sr label join the accessible name, icon is hidden from AT, summary stays neutral', async () => {
  const html = renderToString(<TimelineRow title="bash" icon="x" error errorLabel="Failed" summary="pnpm test" trailing="1.4s" disclosure={noopDisc(false, { controls: 'io' })} />)
  const labelled = /aria-labelledby="([^"]+)"/.exec(html)![1]!.split(' ')
  assert.equal(labelled.length, 4)
  assert.ok(html.includes(`<span id="${labelled[1]}" class="helmx-sr-only">Failed</span>`))
  assert.match(html, /<span class="helmx-timeline-row-icon" title="Failed" aria-hidden="true">/)
  // errorLabel only applies together with error; a bare error keeps the previous markup
  assert.ok(!renderToString(<TimelineRow title="bash" icon="x" error summary="x" />).includes('helmx-sr-only'))
  assert.ok(!renderToString(<TimelineRow title="bash" icon="x" errorLabel="Failed" summary="x" />).includes('helmx-sr-only'))

  await withMountedRoot(
    <TimelineRow title="Dispatch" icon="x" error errorLabel="Failed" summary="@author" disclosure={{ open: false, controls: 'io', label: 'Show IO', onToggle: () => {} }} navigation={{ label: 'Open @author', onClick: () => {} }} />,
    ({ host }) => {
      const body = mustQuery<HTMLElement>(host, 'button.helmx-timeline-row-body')
      const disc = mustQuery<HTMLElement>(host, 'button.helmx-timeline-row-disclosure')
      const sr = mustQuery<HTMLElement>(host, '.helmx-sr-only')
      assert.deepEqual([sr.closest('button'), body.getAttribute('aria-labelledby')?.split(' ').includes(sr.id), disc.getAttribute('aria-labelledby')?.split(' ').includes(sr.id), mustQuery(host, '.helmx-timeline-row-icon').getAttribute('title')], [disc, true, true, 'Failed'])
    },
  )

  await withStyledRow(<TimelineRow title="bash" icon="x" error errorLabel="Failed" summary="pnpm test" disclosure={noopDisc()} />, (host) => {
    const color = (sel: string) => getComputedStyle(mustQuery<HTMLElement>(host, sel)).color
    const probe = host.appendChild(Object.assign(document.createElement('span'), { style: 'color: var(--err)' }))
    const errRgb = getComputedStyle(probe).color
    probe.remove()
    assert.equal(color('.helmx-timeline-row-icon'), errRgb)
    assert.notEqual(color('.helmx-timeline-row-summary'), errRgb)
  })
})

function mockRect(el: HTMLElement, rect: { top: number; height: number }): void {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      top: rect.top,
      bottom: rect.top + rect.height,
      left: 0,
      right: 320,
      width: 320,
      height: rect.height,
      x: 0,
      y: rect.top,
      toJSON: () => ({}),
    }),
  })
}

function mockScroller(el: HTMLElement, opts: { top: number; height: number; clientHeight: number; scrollHeight: number; scrollTop?: number }) {
  let scrollTop = opts.scrollTop ?? 0
  const calls: Array<{ top: number; behavior?: ScrollBehavior }> = []
  el.style.overflowY = 'auto'
  mockRect(el, { top: opts.top, height: opts.height })
  Object.defineProperties(el, {
    clientTop: { configurable: true, value: 0 },
    clientHeight: { configurable: true, value: opts.clientHeight },
    scrollHeight: { configurable: true, get: () => opts.scrollHeight },
    scrollTop: { configurable: true, get: () => scrollTop, set: (v: number) => { scrollTop = v } },
    scrollBy: {
      configurable: true,
      value: (arg: ScrollToOptions | number) => {
        if (typeof arg === 'number') calls.push({ top: arg })
        else calls.push({ top: arg.top ?? 0, behavior: arg.behavior })
      },
    },
  })
  return { calls, getScrollTop: () => scrollTop }
}

test('TimelineRow disclosure reveal: peeks long bottom panel, fits short panel, respects header/reduced-motion/programmatic guards', async () => {
  function Demo({ initialOpen = false, panelHeight }: { initialOpen?: boolean; panelHeight: number }) {
    const [open, setOpen] = React.useState(initialOpen)
    return (
      <div className="outer-scroller">
        <div className="inner-scroller">
          <TimelineRow
            title="Thinking"
            disclosure={{ open, controls: 'reveal-panel', label: 'Expand', onToggle: () => setOpen((v) => !v) }}
          />
          <div id="reveal-panel" hidden={!open} style={{ height: `${panelHeight}px` }} />
        </div>
      </div>
    )
  }

  // Case 1: Long panel at bottom of 240px mobile inner scroller -> peeks 108px (+2px gap from bottom edge) = 110px
  await withMountedRoot(<Demo panelHeight={400} />, async ({ host }) => {
    const outer = mustQuery<HTMLElement>(host, '.outer-scroller')
    const inner = mustQuery<HTMLElement>(host, '.inner-scroller')
    const row = mustQuery<HTMLElement>(host, '.helmx-timeline-row')
    const panel = mustQuery<HTMLElement>(host, '#reveal-panel')
    const outerMock = mockScroller(outer, { top: 0, height: 600, clientHeight: 600, scrollHeight: 800 })
    const innerMock = mockScroller(inner, { top: 100, height: 240, clientHeight: 240, scrollHeight: 900, scrollTop: 260 })
    mockRect(row, { top: 308, height: 32 })
    mockRect(panel, { top: 342, height: 400 })

    await actClick(mustQuery<HTMLButtonElement>(host, 'button.helmx-timeline-row-body'))
    assert.deepEqual(innerMock.calls, [{ top: 110, behavior: 'smooth' }])
    assert.deepEqual(outerMock.calls, [])
    assert.ok(inner.hasAttribute(DISCLOSURE_SCROLLING_ATTR))
    assert.ok(!outer.hasAttribute(DISCLOSURE_SCROLLING_ATTR))

    inner.dispatchEvent(new Event('scrollend'))
    assert.ok(!inner.hasAttribute(DISCLOSURE_SCROLLING_ATTR))
  })

  // Case 2: Short panel at bottom -> reveals entire panel + 8px bottom gap
  await withMountedRoot(<Demo panelHeight={56} />, async ({ host }) => {
    const inner = mustQuery<HTMLElement>(host, '.inner-scroller')
    const row = mustQuery<HTMLElement>(host, '.helmx-timeline-row')
    const panel = mustQuery<HTMLElement>(host, '#reveal-panel')
    const innerMock = mockScroller(inner, { top: 100, height: 240, clientHeight: 240, scrollHeight: 500, scrollTop: 100 })
    mockRect(row, { top: 308, height: 32 })
    mockRect(panel, { top: 342, height: 56 })

    await actClick(mustQuery<HTMLButtonElement>(host, 'button.helmx-timeline-row-body'))
    assert.deepEqual(innerMock.calls, [{ top: 66, behavior: 'smooth' }])
    inner.dispatchEvent(new WheelEvent('wheel', { deltaY: -10 }))
    assert.ok(!inner.hasAttribute(DISCLOSURE_SCROLLING_ATTR))
  })

  // Case 3: Header already near top -> caps scroll so header stays >= top + 8px
  await withMountedRoot(<Demo panelHeight={400} />, async ({ host }) => {
    const inner = mustQuery<HTMLElement>(host, '.inner-scroller')
    const row = mustQuery<HTMLElement>(host, '.helmx-timeline-row')
    const panel = mustQuery<HTMLElement>(host, '#reveal-panel')
    const innerMock = mockScroller(inner, { top: 100, height: 240, clientHeight: 240, scrollHeight: 900, scrollTop: 100 })
    mockRect(row, { top: 120, height: 32 })
    mockRect(panel, { top: 330, height: 400 })

    await actClick(mustQuery<HTMLButtonElement>(host, 'button.helmx-timeline-row-body'))
    // maxDeltaByHeader = 120 - 108 = 12
    assert.deepEqual(innerMock.calls, [{ top: 12, behavior: 'smooth' }])
    inner.dispatchEvent(new Event('scrollend'))
  })

  // Case 4: Non-overflowing inner scroller (low step count below max-height) hugging outer bottom -> scrolls outer scroller
  await withMountedRoot(<Demo panelHeight={140} />, async ({ host }) => {
    const outer = mustQuery<HTMLElement>(host, '.outer-scroller')
    const inner = mustQuery<HTMLElement>(host, '.inner-scroller')
    const row = mustQuery<HTMLElement>(host, '.helmx-timeline-row')
    const panel = mustQuery<HTMLElement>(host, '#reveal-panel')
    const outerMock = mockScroller(outer, { top: 60, height: 500, clientHeight: 500, scrollHeight: 1000, scrollTop: 200 })
    const innerMock = mockScroller(inner, { top: 492, height: 210, clientHeight: 210, scrollHeight: 210, scrollTop: 0 })
    mockRect(row, { top: 528, height: 32 })
    mockRect(panel, { top: 562, height: 140 })

    await actClick(mustQuery<HTMLButtonElement>(host, 'button.helmx-timeline-row-body'))
    assert.deepEqual(innerMock.calls, [])
    // Outer viewport 500 -> peek = min(148, max(96, 225)) = 148; targetBottom = 702 + 8 = 710; needed = 710 - 560 = 150
    assert.deepEqual(outerMock.calls, [{ top: 150, behavior: 'smooth' }])
    outer.dispatchEvent(new Event('scrollend'))
  })

  // Case 5: Hybrid inner partially clipped by outer -> scrolls both proportionally
  await withMountedRoot(<Demo panelHeight={200} />, async ({ host }) => {
    const outer = mustQuery<HTMLElement>(host, '.outer-scroller')
    const inner = mustQuery<HTMLElement>(host, '.inner-scroller')
    const row = mustQuery<HTMLElement>(host, '.helmx-timeline-row')
    const panel = mustQuery<HTMLElement>(host, '#reveal-panel')
    const outerMock = mockScroller(outer, { top: 60, height: 500, clientHeight: 500, scrollHeight: 1000, scrollTop: 200 })
    const innerMock = mockScroller(inner, { top: 380, height: 240, clientHeight: 240, scrollHeight: 382, scrollTop: 0 })
    mockRect(row, { top: 528, height: 32 })
    mockRect(panel, { top: 562, height: 200 })

    await actClick(mustQuery<HTMLButtonElement>(host, 'button.helmx-timeline-row-body'))
    assert.deepEqual(innerMock.calls, [{ top: 50, behavior: 'smooth' }])
    assert.deepEqual(outerMock.calls, [{ top: 68, behavior: 'smooth' }])
    inner.dispatchEvent(new Event('scrollend'))
    outer.dispatchEvent(new Event('scrollend'))
  })

  // Case 6: Controlled/programmatic open (autoOpen / shortcut) does NOT scroll
  await withMountedRoot(
    <div className="inner-scroller">
      <TimelineRow title="Thinking" disclosure={{ open: false, controls: 'auto-panel', label: 'Expand', onToggle: () => {} }} />
      <div id="auto-panel" hidden />
    </div>,
    async ({ host, rerender }) => {
      const inner = mustQuery<HTMLElement>(host, '.inner-scroller')
      const row = mustQuery<HTMLElement>(host, '.helmx-timeline-row')
      const panel = mustQuery<HTMLElement>(host, '#auto-panel')
      const innerMock = mockScroller(inner, { top: 100, height: 240, clientHeight: 240, scrollHeight: 900, scrollTop: 260 })
      mockRect(row, { top: 308, height: 32 })
      mockRect(panel, { top: 342, height: 400 })
      await rerender(
        <div className="inner-scroller">
          <TimelineRow title="Thinking" disclosure={{ open: true, controls: 'auto-panel', label: 'Collapse', onToggle: () => {} }} />
          <div id="auto-panel" />
        </div>,
      )
      assert.deepEqual(innerMock.calls, [])
      assert.ok(!inner.hasAttribute(DISCLOSURE_SCROLLING_ATTR))
    },
  )

  // Case 7: prefers-reduced-motion falls back to instant scrollTop adjustment
  const origMatchMedia = window.matchMedia
  window.matchMedia = ((query: string) => ({
    matches: query.includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
  try {
    await withMountedRoot(<Demo panelHeight={400} />, async ({ host }) => {
      const inner = mustQuery<HTMLElement>(host, '.inner-scroller')
      const row = mustQuery<HTMLElement>(host, '.helmx-timeline-row')
      const panel = mustQuery<HTMLElement>(host, '#reveal-panel')
      const innerMock = mockScroller(inner, { top: 100, height: 240, clientHeight: 240, scrollHeight: 900, scrollTop: 260 })
      mockRect(row, { top: 308, height: 32 })
      mockRect(panel, { top: 342, height: 400 })

      await actClick(mustQuery<HTMLButtonElement>(host, 'button.helmx-timeline-row-body'))
      assert.deepEqual(innerMock.calls, [])
      assert.equal(innerMock.getScrollTop(), 370)
      inner.dispatchEvent(new Event('scrollend'))
    })
  } finally {
    window.matchMedia = origMatchMedia
  }
})
