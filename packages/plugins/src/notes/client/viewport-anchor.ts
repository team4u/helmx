/**
 * DOM block-level viewport anchor capture & restoration for seamless
 * Reading <-> Editing transitions in `builtin:notes`.
 */
export interface NoteViewportBlockAnchor {
  readonly tag: string
  readonly textKey: string
  readonly occurrence: number
  readonly blockIndex: number
  readonly totalBlocks: number
  readonly offsetFromVisibleTop: number
}
export interface NoteViewportSnapshot {
  readonly sourceMode: 'read' | 'edit'
  readonly scrollTop: number
  readonly scrollRatio: number
  readonly contentHeight: number
  readonly block: NoteViewportBlockAnchor | null
}
export interface NoteViewportRestoreResult {
  readonly matchedBlockEl: HTMLElement | null
  readonly scrollerRect: DOMRect
  readonly toolbarHeight: number
  readonly appliedScrollTop: number
}
export interface NoteViewportFocusTarget {
  readonly point: { readonly clientX: number; readonly clientY: number }
  readonly avoidCodeBlockPreview: boolean
}
interface CollectedProseBlock {
  readonly el: HTMLElement; readonly rectEl: HTMLElement; readonly tag: string
  readonly textKey: string; readonly occurrence: number; readonly blockIndex: number
}

const PROSE_BLOCK_SELECTOR = 'h1, h2, h3, h4, h5, h6, p, li, pre, table'
const EXCLUDED_ANCESTOR_SELECTOR = '.md-frontmatter-card, .helmx-md-frontmatter, .helmx-md-codeblock-header, .notes-attachments-strip, .notes-backlinks, .notes-outline-popover'
const TOP_EPS_PX = 4
const VISIBLE_MARGIN_PX = 4
const FOCUS_PROBE_PAD_PX = 12

const normalizeBlockTag = (el: Element): string => {
  const tag = el.tagName.toLowerCase()
  return tag === 'p' || tag === 'li' ? 'text' : tag
}

function extractBlockText(el: Element): string {
  if (el.tagName.toLowerCase() === 'li') {
    let acc = ''
    for (const child of el.childNodes) {
      if (child.nodeType === 1 && ((child as Element).tagName.toLowerCase() === 'ul' || (child as Element).tagName.toLowerCase() === 'ol')) continue
      acc += child.textContent ?? ''
    }
    return acc.replace(/\s+/g, ' ').trim().slice(0, 120)
  }
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
}

const resolveProseRoot = (scroller: HTMLElement, mode: 'read' | 'edit'): HTMLElement | null =>
  scroller.querySelector<HTMLElement>(mode === 'read' ? '.notes-reader-prose-host' : '.helmx-md-prosemirror')

export function getEditingToolbarHeight(scroller: HTMLElement): number {
  const toolbar = scroller.querySelector<HTMLElement>('.helmx-md-toolbar')
  if (!toolbar) return 0
  const h = toolbar.getBoundingClientRect().height
  return h > 0 ? h : Math.max(0, toolbar.offsetHeight)
}

function collectProseBlocks(proseRoot: HTMLElement | null): CollectedProseBlock[] {
  if (!proseRoot) return []
  const blocks: CollectedProseBlock[] = []
  const occByKey = new Map<string, number>()
  for (const el of proseRoot.querySelectorAll<HTMLElement>(PROSE_BLOCK_SELECTOR)) {
    if (el.closest(EXCLUDED_ANCESTOR_SELECTOR)) continue
    const lowerTag = el.tagName.toLowerCase()
    if (lowerTag === 'li' && Array.from(el.children).some((c) => c.tagName.toLowerCase() === 'p')) continue
    if (lowerTag === 'p' && el.closest('table, pre')) continue
    const tag = normalizeBlockTag(el)
    const textKey = extractBlockText(el)
    const key = `${tag}\0${textKey}`
    const occurrence = occByKey.get(key) ?? 0
    occByKey.set(key, occurrence + 1)
    const rectEl = lowerTag === 'pre' && el.getBoundingClientRect().height === 0 ? (el.closest<HTMLElement>('.helmx-md-codeblock') ?? el) : el
    blocks.push({ el, rectEl, tag, textKey, occurrence, blockIndex: blocks.length })
  }
  return blocks
}

const hasVerticalGeometry = (blocks: readonly CollectedProseBlock[]): boolean =>
  blocks.some((b) => { const r = b.rectEl.getBoundingClientRect(); return r.height > 0 || r.top !== 0 || r.bottom !== 0 })

function pickClosest(candidates: readonly CollectedProseBlock[], targetIdx: number): CollectedProseBlock | null {
  let best = candidates[0] ?? null
  let bestDist = best ? Math.abs(best.blockIndex - targetIdx) : Infinity
  for (let i = 1; i < candidates.length; i += 1) {
    const d = Math.abs(candidates[i]!.blockIndex - targetIdx)
    if (d < bestDist) { best = candidates[i]!; bestDist = d }
  }
  return best
}

function findMatchingBlock(blocks: readonly CollectedProseBlock[], anchor: NoteViewportBlockAnchor | null): CollectedProseBlock | null {
  if (!anchor || blocks.length === 0) return null
  const exact = blocks.filter((b) => b.tag === anchor.tag && b.textKey === anchor.textKey)
  if (exact.length > 0) return exact[anchor.occurrence] ?? pickClosest(exact, anchor.blockIndex)
  if (anchor.textKey) {
    const sameText = blocks.filter((b) => b.textKey === anchor.textKey)
    if (sameText.length > 0) return sameText[anchor.occurrence] ?? pickClosest(sameText, anchor.blockIndex)
    if (anchor.textKey.length >= 8) {
      const pref = anchor.textKey.slice(0, 40)
      const prefMatches = blocks.filter((b) => b.textKey.length >= 8 && (b.textKey.startsWith(pref) || anchor.textKey.startsWith(b.textKey.slice(0, 40))))
      if (prefMatches.length > 0) return pickClosest(prefMatches, anchor.blockIndex)
    }
  }
  return anchor.totalBlocks > 0 && blocks.length === anchor.totalBlocks ? (blocks[anchor.blockIndex] ?? null) : null
}

export function captureNoteViewportSnapshot(scroller: HTMLElement | null, sourceMode: 'read' | 'edit'): NoteViewportSnapshot | null {
  if (!scroller) return null
  const scrollTop = Math.max(0, scroller.scrollTop)
  const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
  const scrollRatio = maxScrollTop > 0 ? Math.max(0, Math.min(1, scrollTop / maxScrollTop)) : 0
  const contentHeight = Math.max(scroller.scrollHeight, scrollTop + scroller.clientHeight)
  const blocks = collectProseBlocks(resolveProseRoot(scroller, sourceMode))
  const scrollerRect = scroller.getBoundingClientRect()
  const toolbarHeight = sourceMode === 'edit' ? getEditingToolbarHeight(scroller) : 0
  const visibleTop = sourceMode === 'edit' && scrollTop > TOP_EPS_PX ? scrollerRect.top + toolbarHeight : scrollerRect.top

  let block: NoteViewportBlockAnchor | null = null
  if (scrollTop > TOP_EPS_PX && hasVerticalGeometry(blocks)) {
    const first = blocks.find((b) => {
      const r = b.rectEl.getBoundingClientRect()
      return (r.height > 0 || r.top !== 0 || r.bottom !== 0) && r.bottom > visibleTop + VISIBLE_MARGIN_PX
    })
    if (first) {
      block = {
        tag: first.tag, textKey: first.textKey, occurrence: first.occurrence,
        blockIndex: first.blockIndex, totalBlocks: blocks.length,
        offsetFromVisibleTop: first.rectEl.getBoundingClientRect().top - visibleTop,
      }
    }
  }
  return { sourceMode, scrollTop, scrollRatio, contentHeight, block }
}

export function restoreNoteViewportSnapshot(scroller: HTMLElement | null, targetMode: 'read' | 'edit', snapshot: NoteViewportSnapshot): NoteViewportRestoreResult {
  if (!scroller) {
    return { matchedBlockEl: null, scrollerRect: { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect, toolbarHeight: 0, appliedScrollTop: 0 }
  }
  const scrollerRect = scroller.getBoundingClientRect()
  const toolbarHeight = targetMode === 'edit' ? getEditingToolbarHeight(scroller) : 0
  const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
  if (snapshot.scrollTop <= TOP_EPS_PX) {
    scroller.scrollTop = 0
    return { matchedBlockEl: null, scrollerRect, toolbarHeight, appliedScrollTop: 0 }
  }

  const blocks = collectProseBlocks(resolveProseRoot(scroller, targetMode))
  const matched = findMatchingBlock(blocks, snapshot.block)
  if (matched && snapshot.block && hasVerticalGeometry(blocks)) {
    const desired = targetMode === 'edit' ? toolbarHeight + snapshot.block.offsetFromVisibleTop : snapshot.block.offsetFromVisibleTop
    const rawNext = scroller.scrollTop + (matched.rectEl.getBoundingClientRect().top - scrollerRect.top) - desired
    const nextScrollTop = Math.max(0, Math.min(maxScrollTop > 0 ? maxScrollTop : Math.max(0, rawNext), Math.round(rawNext)))
    scroller.scrollTop = nextScrollTop
    return { matchedBlockEl: matched.rectEl, scrollerRect, toolbarHeight, appliedScrollTop: nextScrollTop }
  }

  const fallbackTop = maxScrollTop > 0
    ? (snapshot.scrollRatio > 0 ? Math.round(snapshot.scrollRatio * maxScrollTop) : Math.min(maxScrollTop, Math.round(snapshot.scrollTop)))
    : Math.round(snapshot.scrollTop)
  scroller.scrollTop = fallbackTop
  return { matchedBlockEl: matched?.rectEl ?? null, scrollerRect, toolbarHeight, appliedScrollTop: fallbackTop }
}

export function computeEditorFocusTarget(restoreResult: NoteViewportRestoreResult, snapshot: NoteViewportSnapshot): NoteViewportFocusTarget | null {
  if (snapshot.scrollTop <= TOP_EPS_PX) return null
  const { matchedBlockEl, scrollerRect, toolbarHeight } = restoreResult
  const visibleTop = scrollerRect.top + toolbarHeight + FOCUS_PROBE_PAD_PX
  if (matchedBlockEl) {
    const rect = matchedBlockEl.getBoundingClientRect()
    if (rect.height > 0 && rect.bottom > scrollerRect.top + toolbarHeight + VISIBLE_MARGIN_PX) {
      return {
        point: {
          clientX: rect.left + Math.min(12, Math.max(2, rect.width / 4)),
          clientY: Math.max(visibleTop, Math.min(rect.bottom - 2, rect.top + Math.min(FOCUS_PROBE_PAD_PX, rect.height / 2))),
        },
        avoidCodeBlockPreview: true,
      }
    }
  }
  if (scrollerRect.width > 0 && scrollerRect.height > 0) {
    return { point: { clientX: scrollerRect.left + Math.min(48, Math.max(12, scrollerRect.width * 0.15)), clientY: visibleTop }, avoidCodeBlockPreview: true }
  }
  return null
}
