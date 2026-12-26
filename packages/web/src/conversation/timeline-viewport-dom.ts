import { findOutlineReadingIndex, getOutlineReadingLine } from '@helmx/ui'
import type { OutlineAnchor } from './outline-model.js'
import { matchesElementEntryId } from './timeline-containment-model.js'
import { answerReadingOffset } from './timeline-reading-position.js'
import type { AnswerPosition } from './timeline-scroll-anchor.js'

const HEADING_SELECTOR = ':is(h1, h2, h3):not(.sr-only)'
const ANSWER_HEADINGS = `.msg-ai-block > .msg-ai-body ${HEADING_SELECTOR}`
const PROCESS_TEXT = '.msg-ai-process-body > .trace-group-steps > .msg-ai-body'

export function findOutlineTarget(wrapper: HTMLElement, { cardId, processBlock, headingIndex }: OutlineAnchor) {
  if (cardId !== undefined) return wrapper.querySelector<HTMLElement>(`[data-outline-card-id="${escapeAttrValue(cardId)}"]`)
  if (processBlock === undefined) return headingIndex === undefined ? wrapper : wrapper.querySelectorAll<HTMLElement>(ANSWER_HEADINGS)[headingIndex]
  const block = wrapper.querySelectorAll<HTMLElement>(PROCESS_TEXT)[processBlock]
  return headingIndex === undefined ? block : block?.querySelectorAll<HTMLElement>(HEADING_SELECTOR)[headingIndex]
}

type AnchorAlignment = 'start' | 'center' | number | AnswerPosition

const escapeAttrValue = (value: string): string => value.replace(/["\\]/g, (ch) => `\\${ch}`)

export function findEntryElement(container: HTMLElement, entryId: string): HTMLElement | null {
  for (const el of container.children) {
    if (!(el instanceof HTMLElement)) continue
    if (matchesElementEntryId(el, entryId)) return el
  }
  return null
}

export function readingAnchor(scroller: HTMLElement, inner: HTMLElement): OutlineAnchor | undefined {
  const wrappers = inner.children
  const line = getOutlineReadingLine(scroller)
  if (line === undefined || !wrappers.length) return
  const atLine = (elements: ArrayLike<Element>) => findOutlineReadingIndex(elements.length, i => elements[i]!.getBoundingClientRect().top, line)
  // The live children collection also contains the fork boundary and trailing notices.
  let indexAtLine = Math.max(0, atLine(wrappers))
  while (indexAtLine > 0 && !wrappers[indexAtLine]!.hasAttribute('data-entry-id')) indexAtLine--
  while (indexAtLine < wrappers.length && !wrappers[indexAtLine]!.hasAttribute('data-entry-id')) indexAtLine++
  const wrapper = wrappers[indexAtLine]
  if (!wrapper) return
  const entryId = wrapper.getAttribute('data-entry-id')
  if (!entryId) return
  const headings = wrapper.querySelectorAll<HTMLElement>(ANSWER_HEADINGS)
  const index = atLine(headings)
  if (index >= 0) return { entryId, headingIndex: index }
  const process = wrapper.querySelector<HTMLElement>('.msg-ai-process-body:not([hidden])')
  if (process && process.getBoundingClientRect().bottom >= line) {
    const updates = wrapper.querySelectorAll<HTMLElement>(PROCESS_TEXT)
    const processBlock = atLine(updates)
    const block = updates[processBlock]
    if (block) {
      const title = atLine(block.querySelectorAll<HTMLElement>(HEADING_SELECTOR))
      return { entryId, processBlock, headingIndex: title < 0 ? undefined : title }
    }
  }
  return { entryId }
}

// Wait for smooth scrolling and content-visibility layout to settle before correcting residual drift.
export function calibrationStep(scroller: HTMLElement, goal?: { target: HTMLElement; alignment: AnchorAlignment }) {
  const readingWidth = goal && typeof goal.alignment !== 'string' ? scroller.clientWidth : undefined
  let lastTop = Number.NaN, lastSample = Number.NaN
  let corrections = 0, quietFrames = 0, frames = 0
  return (): boolean => {
    if (!(goal?.target ?? scroller).isConnected || ++frames > (goal ? 450 : 300)) return false
    if (readingWidth !== undefined && scroller.clientWidth !== readingWidth) return false
    const top = scroller.scrollTop
    let value: number
    if (goal) {
      const { target, alignment } = goal
      const rect = target.getBoundingClientRect(), viewport = scroller.getBoundingClientRect()
      // A placeholder can be shorter than the saved offset until the answer finishes rendering.
      if (typeof alignment === 'object' && rect.height <= -alignment.offset) {
        quietFrames = 0
        return true
      }
      const offset = typeof alignment === 'object' ? answerReadingOffset(alignment, rect, scroller.clientHeight)
        : alignment === 'center' ? (viewport.height - rect.height) / 2 : alignment === 'start' ? 0 : alignment
      value = rect.top - viewport.top - offset
    } else value = scroller.scrollHeight
    const stable = goal ? Math.abs(value - lastSample) <= 1 : value === lastSample
    quietFrames = top === lastTop && stable ? quietFrames + 1 : 0
    lastTop = top
    lastSample = value
    if (quietFrames >= 3 && (goal ? Math.abs(value) > 2 : value - top - scroller.clientHeight > 1)) {
      if (++corrections > (goal ? 3 : 8)) return false
      quietFrames = 0
      scroller.scrollTop = goal ? top + value : value
    } else if (quietFrames >= (goal ? 45 : 48)) return false
    return true
  }
}
