import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { Badge, Button, MobilePreviewBar, MobilePreviewProvider, DISCLOSURE_SCROLLING_ATTR, IconButton, StatusLight, TimelineDetailGroup, TimelineDetailRow, TimelineRow, TimelineRowAction } from '../src/index.js'
import { childClasses, actClick, actRender, mockMatchMedia, mustQuery, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

import { place, scroller } from './helpers/disclosure.js'

afterEach(() => resetHappyDom())

const UI_CSS = ['primitives/TimelineRow.css', 'tokens.css', 'primitives/Button.css', 'primitives/Badge.css']
  .map((rel) => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8')).join('\n')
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

test('TimelineRow interactive modes: disclosure-only, navigation-only, and details with independent navigation and actions', async () => {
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
      detail={{ label: 'Show input & output for swarm_dispatch_worker', onOpen: (trigger) => { assert.ok(document.activeElement === trigger); log.push('detail') } }}
      navigation={{ label: 'Dispatch member — open @author', onClick: () => { log.push('navigation') } }}
      statusLight={<StatusLight tone="done" label="Delivered" />}
      actions={<TimelineRowAction><button type="button" aria-label="Copy">copy</button></TimelineRowAction>} />,
    async ({ host }) => {
      const root = mustQuery<HTMLElement>(host, '.helmx-timeline-row')
      const body = mustQuery<HTMLButtonElement>(root, 'button.helmx-timeline-row-body')
      const jump = mustQuery<HTMLButtonElement>(root, 'button.helmx-timeline-row-navigation')
      const action = mustQuery<HTMLButtonElement>(root, '.helmx-timeline-row-actions button')
      assert.ok(root.hasAttribute('data-error') && host.querySelectorAll('button').length === 3)
      assert.ok(!body.contains(jump) && !body.contains(action) && !body.querySelector('.helmx-timeline-row-chevron'))
      assert.deepEqual([body.getAttribute('aria-haspopup'), body.getAttribute('aria-expanded'), body.getAttribute('aria-controls'), body.title], ['dialog', null, null, 'Show input & output for swarm_dispatch_worker'])
      assert.equal(jump.getAttribute('aria-label'), 'Dispatch member — open @author')
      assert.deepEqual(childClasses(root), ['helmx-timeline-row-body', 'btn', 'helmx-timeline-row-actions', 'helmx-timeline-row-light'])
      await actClick(body)
      await actClick(jump)
      await actClick(action)
      await actClick(mustQuery(root, '.helmx-timeline-row-light'))
      assert.deepEqual(log, ['detail', 'navigation', 'detail'])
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
      assert.ok(root.getAttribute('data-stacked') === '' && root.querySelector('.helmx-timeline-row-navigation') !== null && root.hasAttribute('data-error') && root.querySelector('.helmx-timeline-row-secondary')?.textContent === '#12' && root.querySelectorAll('button').length === 2)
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
      <TimelineRowAction><Button variant="secondary" size="xs">Open</Button></TimelineRowAction>
      <span style={{ display: 'contents' }} data-helmx-slot="x/y"><TimelineRowAction><button type="button" className="btn btn-ghost btn-sm" aria-label="Inspect"><svg width={12} height={12} /></button></TimelineRowAction></span>
    </>} />,
    (host) => {
      const btns = [...host.querySelectorAll<HTMLButtonElement>('.helmx-timeline-row-actions button')]
      assert.equal(btns.length, 4)
      for (const el of btns) {
        const s = getComputedStyle(el)
        assert.deepEqual([s.height, s.fontSize], ['22px', '11px'])
        if (el.textContent === 'Open') {
          assert.notEqual(s.width, '22px')
          assert.equal(s.padding, '0px 6px')
        } else assert.deepEqual([s.width, s.padding], ['22px', '0px'])
      }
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
      const sr = mustQuery<HTMLElement>(host, '.helmx-sr-only')
      assert.ok(sr.closest('button') === body && body.getAttribute('aria-labelledby')?.split(' ').includes(sr.id))
      assert.equal(mustQuery(host, '.helmx-timeline-row-icon').getAttribute('title'), 'Failed')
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

function Demo({ panelHeight, controlled }: { panelHeight: number; controlled?: boolean }) {
  const [expanded, setExpanded] = React.useState(false)
  const open = controlled ?? expanded
  const id = controlled === undefined ? 'reveal-panel' : 'auto-panel'
  return (
    <div className="outer-scroller">
      <div className="inner-scroller">
        <TimelineRow title="Thinking" disclosure={{ open, controls: id, label: open ? 'Collapse' : 'Expand', onToggle: () => setExpanded(!open) }} />
        <div id={id} hidden={!open} style={{ height: `${panelHeight}px` }} />
      </div>
    </div>
  )
}

type ScrollBox = [top: number, height: number, scrollHeight: number, scrollTop?: number]
const mobile: ScrollBox = [100, 240, 900, 260]
const clipped: ScrollBox = [60, 500, 1000, 200]

// Long panels peek 45% of the viewport, short panels fit with 8px to spare.
// The hybrid case projects the inner scroll and clips to its viewport before scrolling the outer one.
const revealCases: Array<{
  name: string; height: number; inner: ScrollBox; outer?: ScrollBox; row?: number; panel?: number
  delta?: number; outerDelta?: number; wheel?: boolean; controlled?: boolean; reduced?: boolean
}> = [
  { name: 'mobile peek', height: 400, inner: mobile, outer: [0, 600, 800], delta: 110 },
  { name: 'short panel, wheel cancels', height: 56, inner: [100, 240, 500, 100], delta: 66, wheel: true },
  { name: 'header stays visible', height: 400, inner: [100, 240, 900, 100], row: 120, panel: 330, delta: 12 },
  { name: 'non-overflowing inner', height: 140, inner: [492, 210, 210], outer: clipped, row: 528, panel: 562, outerDelta: 150 },
  { name: 'hybrid', height: 200, inner: [380, 240, 382], outer: clipped, row: 528, panel: 562, delta: 50, outerDelta: 68 },
  { name: 'programmatic open', height: 400, inner: mobile, controlled: true },
  { name: 'instant reduced motion', height: 400, inner: mobile, reduced: true },
]

test.each(revealCases)('TimelineRow disclosure reveal: $name', async ({ height, inner, outer, row = 308, panel = 342, delta, outerDelta, wheel, controlled, reduced }) => {
  const media = reduced && mockMatchMedia(query => query.includes('prefers-reduced-motion'))
  try {
    await withMountedRoot(<Demo panelHeight={height} controlled={controlled ? false : undefined} />, async ({ host, rerender }) => {
      const container = mustQuery<HTMLElement>(host, '.inner-scroller')
      const checkInner = scroller(container, ...inner)
      const checkOuter = outer && scroller(mustQuery(host, '.outer-scroller'), ...outer)
      place(mustQuery(host, '.helmx-timeline-row'), row, 32)
      place(mustQuery(host, controlled ? '#auto-panel' : '#reveal-panel'), panel, height)
      if (controlled) await rerender(<Demo panelHeight={height} controlled />)
      else await actClick(mustQuery(host, 'button.helmx-timeline-row-body'))
      if (controlled) assert.ok(!container.hasAttribute(DISCLOSURE_SCROLLING_ATTR))
      if (reduced) assert.equal(container.scrollTop, 370)
      checkInner(delta, wheel ? new WheelEvent('wheel', { deltaY: -10 }) : undefined)
      checkOuter?.(outerDelta)
    })
  } finally {
    if (media) media.restore()
  }
})

test('a grouped detail keeps the portalled body and local edits while its mobile sheet is suspended', async t => {
  const media = mockMatchMedia(query => query.includes('max-width'))
  t.onTestFinished(media.restore)
  await withMountedRoot(<MobilePreviewProvider>
    <MobilePreviewBar />
    <TimelineDetailGroup previousLabel="Previous" nextLabel="Next">
      <TimelineDetailRow title="Result"><textarea aria-label="Follow up" /></TimelineDetailRow>
    </TimelineDetailGroup>
  </MobilePreviewProvider>, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    const editor = mustQuery<HTMLTextAreaElement>(document.body, 'textarea')
    editor.value = 'Keep this text'
    await actClick(mustQuery(document.body, '[aria-label="Suspend preview"]'))
    await actClick(mustQuery(host, '[data-resume-preview]'))
    assert.ok(document.body.querySelector('textarea') === editor && editor.value === 'Keep this text')
  })
})

test('TimelineDetailGroup follows mounted message order, refreshes the active title and drops removed content', async () => {
  const render = (titles: Record<string, string>) => <TimelineDetailGroup previousLabel="Previous" nextLabel="Next">
    {Object.entries(titles).map(([id, title]) => <TimelineDetailRow key={id} title={title}>Body {id}</TimelineDetailRow>)}
  </TimelineDetailGroup>
  await withMountedRoot(render({ b: 'Checking' }), async ({ host, rerender }) => {
    await actClick(mustQuery(host, 'button'))
    const dialog = mustQuery(document.body, '.helmx-timeline-detail')
    await rerender(render({ b: 'Blocked' }))
    assert.match(dialog.textContent ?? '', /Blocked.*Body b/)
    await rerender(render({ a: 'Earlier', b: 'Blocked', c: 'Later' }))
    assert.match(dialog.textContent ?? '', /2\/3.*Body b/)
    await rerender(render({ c: 'Later', a: 'Earlier', b: 'Blocked' }))
    assert.match(dialog.textContent ?? '', /3\/3.*Body b/)
    await actClick(mustQuery(dialog, '[aria-label="Previous"]'))
    assert.match(dialog.textContent ?? '', /Earlier.*2\/3.*Body a/)
    await rerender(render({ b: 'Blocked', c: 'Later' }))
    assert.ok(!document.querySelector('.helmx-timeline-detail'))
  })
})

test('独立记录按稳定标识跨行重挂，过期的关闭回调不影响下一条记录', async () => {
  let dismissFirst!: () => void
  let inspections = 0
  const render = (history: boolean) => <TimelineDetailGroup previousLabel="Previous" nextLabel="Next" onInspect={() => { inspections++ }}>
    <TimelineDetailRow key={history ? 'history' : 'alert'} detailId="failure:1" title={history ? 'Earlier' : 'Failed'}>
      {close => { dismissFirst = close; return history ? 'Recorded' : 'Retry' }}
    </TimelineDetailRow>
    <TimelineDetailRow title="Report">Result</TimelineDetailRow>
  </TimelineDetailGroup>
  assert.doesNotMatch(renderToString(render(false)), /Retry|Result/)
  await withMountedRoot(render(false), async ({ host, rerender }) => {
    await actClick(mustQuery(host, 'button'))
    const dialog = mustQuery(document.body, '.helmx-timeline-detail')
    await rerender(render(true))
    assert.ok(dialog.isConnected)
    assert.match(dialog.textContent ?? '', /Earlier.*1\/2.*Recorded/)
    await actClick(mustQuery(dialog, '[aria-label="Next"]'))
    await actRender(dismissFirst)
    assert.equal(inspections, 1)
    assert.ok(dialog.isConnected && dialog.textContent?.includes('Result'))
  })
})

test('时间线作用域隔离同名记录，移除独立记录后重新挂载不恢复旧弹窗', async () => {
  const group = (name: string, visible = true) => <TimelineDetailGroup previousLabel="Previous" nextLabel="Next">
    {visible && <TimelineDetailRow detailId="same" title={name}>{name} body</TimelineDetailRow>}
  </TimelineDetailGroup>
  const render = (visible: boolean) => <>{group('Left', visible)}{group('Right')}</>
  await withMountedRoot(render(true), async ({ host, rerender }) => {
    const buttons = host.querySelectorAll('button')
    await actClick(buttons[0]!)
    await actClick(buttons[1]!)
    const dialogs = () => [...document.querySelectorAll('.helmx-timeline-detail')]
    assert.equal(dialogs().length, 2)
    await rerender(render(false))
    await rerender(render(true))
    assert.equal(dialogs().length, 1)
    assert.match(dialogs()[0]!.textContent ?? '', /Right body/)
  })
})
