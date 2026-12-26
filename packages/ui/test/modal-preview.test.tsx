import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { useState } from 'react'
import { renderToString } from 'react-dom/server'
import { actClick, actKey, actPointer, actRender, flushMacrotask, mockMatchMedia, mustQuery, withMountedRoot } from './helpers/dom-harness.js'
import { getOpenOverlayCount, KeepAliveBoundary, MobilePreviewBar, MobilePreviewProvider, ModalDialog } from '../src/index.js'

const openFull = '[aria-label="Fullscreen"]'
const exitFull = '[aria-label="Exit fullscreen"]'
const suspend = '[aria-label="Suspend preview"]'
const resume = '[data-resume-preview]'
const click = (selector: string) => actClick(mustQuery(document, selector))

function Reader() {
  const [count, setCount] = useState(0)
  return <button type="button" id="counter" onClick={() => setCount(c => c + 1)}>{count}</button>
}

test('a reader expands in place and retains scroll through viewport clamping', async () => {
  const modal = <ModalDialog open inline allowFullscreen size="lg" title="Reader" onClose={() => {}}><Reader /></ModalDialog>
  assert.match(renderToString(modal), /Reader/)
  await withMountedRoot(modal, async () => {
    const body = mustQuery<HTMLElement>(document, '.helmx-modal-body')
    await click('#counter')
    await actRender(() => { body.scrollTop = 250; body.dispatchEvent(new Event('scroll')) })
    await click(openFull)
    assert.ok(document.querySelector('.helmx-modal-fullscreen .helmx-modal-body') === body)
    await actRender(() => { body.scrollTop = 120; body.dispatchEvent(new Event('scroll')) })
    await click(exitFull)
    assert.ok(document.querySelector('.helmx-modal-lg .helmx-modal-body') === body)
    assert.equal(body.scrollTop, 250)
    assert.equal(body.textContent, '1')
  })
})

test('a suspended mobile reader releases the modal layer, keeps state across breakpoints and returns to the sheet', async () => {
  let narrow = true, closed = 0
  const media = mockMatchMedia(q => narrow && q.includes('max-width'), { act: actRender })
  const tree = (active = true) => <MobilePreviewProvider>
    <main tabIndex={-1}><MobilePreviewBar /></main>
    <KeepAliveBoundary active={active}>
      <ModalDialog open allowFullscreen mobilePreview title={<span>Diagram</span>} onClose={() => { closed++ }}><Reader /></ModalDialog>
    </KeepAliveBoundary>
  </MobilePreviewProvider>
  try {
    await withMountedRoot(tree(), async ({ rerender }) => {
      const counter = mustQuery(document, '#counter')
      const body = mustQuery<HTMLElement>(document, '.helmx-modal-body')
      await actRender(() => { body.scrollTop = 275; body.dispatchEvent(new Event('scroll')) })
      await click('#counter')
      await click(openFull)
      await click(suspend)
      await flushMacrotask()
      assert.equal(getOpenOverlayCount(), 0)
      assert.notEqual(document.body.style.pointerEvents, 'none')
      assert.match(mustQuery(document, resume).textContent!, /Diagram/)
      assert.ok(document.activeElement === document.querySelector(resume))
      await actKey(document, 'Escape')
      assert.equal(closed, 0)
      body.scrollTop = 0
      await rerender(tree(false))
      await rerender(tree())
      narrow = false
      await media.notify()
      await click(resume)
      assert.equal(getOpenOverlayCount(), 1)
      assert.ok(document.activeElement === document.querySelector('.helmx-modal-fullscreen'))
      assert.ok(document.querySelector('#counter') === counter && counter.textContent === '1')
      assert.equal(body.scrollTop, 275)
      assert.ok(!document.querySelector(suspend))
      await click(exitFull)
      narrow = true
      await media.notify()
      const header = mustQuery(document, '.helmx-mobile-sheet-header')
      for (const type of ['pointerdown', 'pointerup']) await actPointer(header, type, {
        isPrimary: true, pointerType: 'touch', pointerId: 1, clientY: type === 'pointerdown' ? 1 : 100,
      })
      assert.equal(closed, 1)
    })
  } finally { media.restore() }
})

test('resuming a reader preserves the opener and nested Escape closes only the topmost dialog', async t => {
  t.onTestFinished(mockMatchMedia(q => q.includes('max-width')).restore)
  function Example() {
    const [open, setOpen] = useState(false)
    const [nested, setNested] = useState(false)
    return <MobilePreviewProvider>
      <main><button type="button" id="origin" onClick={() => setOpen(true)}>Open</button><MobilePreviewBar /></main>
      <ModalDialog open={open} mobilePreview allowFullscreen title={<span className="sr-only">Guide</span>} onClose={() => setOpen(false)}>
        <button type="button" id="nested" onClick={() => setNested(true)}>Read more</button>
        <ModalDialog open={nested} allowFullscreen mobilePreview title="Details" onClose={() => setNested(false)}><Reader /></ModalDialog>
      </ModalDialog>
    </MobilePreviewProvider>
  }
  await withMountedRoot(<Example />, async () => {
    const origin = mustQuery<HTMLButtonElement>(document, '#origin')
    await actRender(() => origin.focus())
    await click('#origin')
    await click(suspend)
    await flushMacrotask()
    assert.equal(mustQuery(document, resume).textContent, 'Guide')
    await click(resume)
    const nested = mustQuery<HTMLButtonElement>(document, '#nested')
    await actRender(() => nested.focus())
    await click('#nested')
    assert.equal(getOpenOverlayCount(), 2)
    assert.equal(document.querySelectorAll(suspend).length, 1)
    await actKey(mustQuery(document, '#counter'), 'Escape')
    await flushMacrotask()
    assert.ok(!document.querySelector('#counter') && document.activeElement === nested)
    await actKey(nested, 'Escape')
    await flushMacrotask()
    assert.ok(document.activeElement === origin)
  })
})
