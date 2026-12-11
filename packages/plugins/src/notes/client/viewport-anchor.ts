/**
 * Pure DOM block-level viewport anchor capture & restoration for seamless
 * Reading <-> Editing transitions in `builtin:notes`.
 *
 * Compensates for layout differences between `<MarkdownView />` and
 * `<MarkdownEditor />` (sticky `.helmx-md-toolbar`, YAML frontmatter card vs
 * raw YAML textarea, read-only metadata row, tight `<li>` vs Milkdown `<li><p>`).
 * Zero React dependencies; Fast Refresh friendly.
 */

export interface NoteViewportPointerAnchor {
  readonly clientX: number
  readonly ratioY: number
}

export interface NoteViewportBlockAnchor {
  /** Normalized prose block family: 'h1'..'h6' | 'pre' | 'table' | 'text'. */
  readonly tag: string
  /** Collapsed trimmed text prefix (up to 120 chars). */
  readonly textKey: string
  /** 0-based occurrence among blocks sharing (tag, textKey). */
  readonly occurrence: number
  /** 0-based index among all prose blocks in the container. */
  readonly blockIndex: number
  /** Total prose blocks when captured. */
  readonly totalBlocks: number
  /**
   * Distance in px from the reference top edge to `blockRect.top`:
   * - `intent === 'viewport'`: relative to visible content top (`reading: scrollerTop`, `editing: scrollerTop + toolbarHeight` when scrolled);
   * - `intent === 'double-click'`: relative to `scrollerRect.top` so the clicked paragraph stays put unless covered by the sticky toolbar.
   */
  readonly offsetFromVisibleTop: number
  /** Relative click coordinates within the double-clicked block. */
  readonly pointer?: NoteViewportPointerAnchor
}

export interface NoteViewportSnapshot {
  readonly sourceMode: 'read' | 'edit'
  readonly intent: 'viewport' | 'double-click'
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
  readonly el: HTMLElement
  readonly rectEl: HTMLElement
  readonly tag: string
  readonly textKey: string
  readonly occurrence: number
  readonly blockIndex: number
}

const PROSE_BLOCK_SELECTOR = 'h1, h2, h3, h4, h5, h6, p, li, pre, table'
const EXCLUDED_ANCESTOR_SELECTOR =
  '.md-frontmatter-card, .helmx-md-frontmatter, .helmx-md-codeblock-header, .notes-attachments-strip, .notes-backlinks, .notes-outline-popover'
const TOP_SCROLL_EPSILON_PX = 4
const VISIBLE_LINE_MARGIN_PX = 4
const STICKY_TOOLBAR_CLEARANCE_PX = 8
const FOCUS_PROBE_TOP_PADDING_PX = 12

function normalizeBlockTag(el: Element): string {
  const tag = el.tagName.toLowerCase()
  if (tag === 'p' || tag === 'li') return 'text'
  return tag
}

function extractBlockText(el: Element): string {
  if (el.tagName.toLowerCase() === 'li') {
    let acc = ''
    for (const child of el.childNodes) {
      if (child.nodeType === 1) {
        const childTag = (child as Element).tagName.toLowerCase()
        if (childTag === 'ul' || childTag === 'ol') continue
      }
      acc += child.textContent ?? ''
    }
    return acc.replace(/\s+/g, ' ').trim().slice(0, 120)
  }
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
}

function resolveProseRoot(scroller: HTMLElement, mode: 'read' | 'edit'): HTMLElement | null {
  return mode === 'read'
    ? scroller.querySelector<HTMLElement>('.notes-reader-prose-host')
    : scroller.querySelector<HTMLElement>('.helmx-md-prosemirror')
}

export function getEditingToolbarHeight(scroller: HTMLElement): number {
  const toolbar = scroller.querySelector<HTMLElement>('.helmx-md-toolbar')
  if (toolbar === null) return 0
  const rectHeight = toolbar.getBoundingClientRect().height
  return rectHeight > 0 ? rectHeight : Math.max(0, toolbar.offsetHeight)
}

function resolveMeasurableBlockElement(el: HTMLElement): HTMLElement {
  if (el.tagName.toLowerCase() === 'pre') {
    const rect = el.getBoundingClientRect()
    if (rect.height === 0) {
      const codeWrap = el.closest<HTMLElement>('.helmx-md-codeblock')
      if (codeWrap !== null) return codeWrap
    }
  }
  return el
}

function collectProseBlocks(proseRoot: HTMLElement | null): CollectedProseBlock[] {
  if (proseRoot === null) return []
  const candidates = proseRoot.querySelectorAll<HTMLElement>(PROSE_BLOCK_SELECTOR)
  const blocks: CollectedProseBlock[] = []
  const occurrenceByKey = new Map<string, number>()

  for (const el of candidates) {
    if (el.closest(EXCLUDED_ANCESTOR_SELECTOR) !== null) continue
    const lowerTag = el.tagName.toLowerCase()
    // Milkdown wraps every list item in `<li><p>...</p></li>`, whereas tight GFM lists in
    // reading mode render text directly inside `<li>`. Skip `<li>` that owns a `<p>` so both
    // sides emit one unified `'text'` entry per list item.
    if (lowerTag === 'li') {
      let hasDirectParagraph = false
      for (const child of el.children) {
        if (child.tagName.toLowerCase() === 'p') {
          hasDirectParagraph = true
          break
        }
      }
      if (hasDirectParagraph) continue
    }
    if (lowerTag === 'p' && el.closest('table, pre') !== null) continue

    const tag = normalizeBlockTag(el)
    const textKey = extractBlockText(el)
    const mapKey = `${tag}\0${textKey}`
    const occurrence = occurrenceByKey.get(mapKey) ?? 0
    occurrenceByKey.set(mapKey, occurrence + 1)

    blocks.push({
      el,
      rectEl: resolveMeasurableBlockElement(el),
      tag,
      textKey,
      occurrence,
      blockIndex: blocks.length,
    })
  }
  return blocks
}

function hasVerticalBlockGeometry(blocks: readonly CollectedProseBlock[]): boolean {
  for (const block of blocks) {
    const rect = block.rectEl.getBoundingClientRect()
    if (rect.height > 0 || rect.top !== 0 || rect.bottom !== 0) return true
  }
  return false
}

function findClickedProseBlock(
  blocks: readonly CollectedProseBlock[],
  clickedElement: Element | null | undefined,
): CollectedProseBlock | null {
  if (clickedElement == null || blocks.length === 0) return null
  const byEl = new Map<Element, CollectedProseBlock>()
  for (const block of blocks) {
    byEl.set(block.el, block)
    if (block.rectEl !== block.el) byEl.set(block.rectEl, block)
  }
  for (let cur: Element | null = clickedElement; cur !== null; cur = cur.parentElement) {
    const direct = byEl.get(cur)
    if (direct !== undefined) return direct
    if (cur.tagName.toLowerCase() === 'blockquote') {
      const inner = cur.querySelector('p, li, h1, h2, h3, h4, h5, h6, pre')
      if (inner !== null) {
        const innerHit = byEl.get(inner)
        if (innerHit !== undefined) return innerHit
      }
    }
  }
  return null
}

function pickClosestByIndex(
  candidates: readonly CollectedProseBlock[],
  targetIndex: number,
): CollectedProseBlock | null {
  if (candidates.length === 0) return null
  let best = candidates[0]!
  let bestDist = Math.abs(best.blockIndex - targetIndex)
  for (let i = 1; i < candidates.length; i += 1) {
    const cur = candidates[i]!
    const dist = Math.abs(cur.blockIndex - targetIndex)
    if (dist < bestDist) {
      best = cur
      bestDist = dist
    }
  }
  return best
}

function findMatchingProseBlock(
  blocks: readonly CollectedProseBlock[],
  anchor: NoteViewportBlockAnchor | null,
): CollectedProseBlock | null {
  if (anchor === null || blocks.length === 0) return null

  const exactMatches = blocks.filter((b) => b.tag === anchor.tag && b.textKey === anchor.textKey)
  if (exactMatches.length > 0) {
    return exactMatches[anchor.occurrence] ?? pickClosestByIndex(exactMatches, anchor.blockIndex)
  }

  if (anchor.textKey !== '') {
    const sameTextAnyTag = blocks.filter((b) => b.textKey === anchor.textKey)
    if (sameTextAnyTag.length > 0) {
      return sameTextAnyTag[anchor.occurrence] ?? pickClosestByIndex(sameTextAnyTag, anchor.blockIndex)
    }

    if (anchor.textKey.length >= 8) {
      const anchorPrefix = anchor.textKey.slice(0, 40)
      const prefixMatches = blocks.filter((b) => {
        if (b.textKey.length < 8) return false
        const blockPrefix = b.textKey.slice(0, 40)
        return b.textKey.startsWith(anchorPrefix) || anchor.textKey.startsWith(blockPrefix)
      })
      if (prefixMatches.length > 0) {
        return pickClosestByIndex(prefixMatches, anchor.blockIndex)
      }
    }
  }

  if (anchor.totalBlocks > 0 && blocks.length === anchor.totalBlocks) {
    return blocks[anchor.blockIndex] ?? null
  }
  return null
}

export function captureNoteViewportSnapshot(
  scroller: HTMLElement | null,
  sourceMode: 'read' | 'edit',
  options?: {
    readonly clickedElement?: Element | null
    readonly clientX?: number
    readonly clientY?: number
  },
): NoteViewportSnapshot | null {
  if (scroller === null) return null

  const scrollTop = Math.max(0, scroller.scrollTop)
  const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
  const scrollRatio = maxScrollTop > 0 ? Math.max(0, Math.min(1, scrollTop / maxScrollTop)) : 0
  const contentHeight = Math.max(scroller.scrollHeight, scrollTop + scroller.clientHeight)
  const isDoubleClick = options?.clickedElement != null
  const intent: 'viewport' | 'double-click' = isDoubleClick ? 'double-click' : 'viewport'

  const proseRoot = resolveProseRoot(scroller, sourceMode)
  const blocks = collectProseBlocks(proseRoot)
  const scrollerRect = scroller.getBoundingClientRect()
  const toolbarHeight = sourceMode === 'edit' ? getEditingToolbarHeight(scroller) : 0
  const visibleTop =
    sourceMode === 'edit' && scrollTop > TOP_SCROLL_EPSILON_PX
      ? scrollerRect.top + toolbarHeight
      : scrollerRect.top

  let blockAnchor: NoteViewportBlockAnchor | null = null

  if (isDoubleClick) {
    const clickedBlock = findClickedProseBlock(blocks, options?.clickedElement)
    if (clickedBlock !== null) {
      const rect = clickedBlock.rectEl.getBoundingClientRect()
      const ratioY =
        rect.height > 0 && options?.clientY !== undefined
          ? Math.max(0, Math.min(1, (options.clientY - rect.top) / rect.height))
          : 0.5
      blockAnchor = {
        tag: clickedBlock.tag,
        textKey: clickedBlock.textKey,
        occurrence: clickedBlock.occurrence,
        blockIndex: clickedBlock.blockIndex,
        totalBlocks: blocks.length,
        offsetFromVisibleTop: rect.top - scrollerRect.top,
        ...(options?.clientX !== undefined
          ? { pointer: { clientX: options.clientX, ratioY } }
          : {}),
      }
    }
  } else if (scrollTop > TOP_SCROLL_EPSILON_PX && hasVerticalBlockGeometry(blocks)) {
    let firstVisible: CollectedProseBlock | null = null
    for (const block of blocks) {
      const rect = block.rectEl.getBoundingClientRect()
      if (rect.height === 0 && rect.top === 0 && rect.bottom === 0) continue
      if (rect.bottom > visibleTop + VISIBLE_LINE_MARGIN_PX) {
        firstVisible = block
        break
      }
    }
    if (firstVisible !== null) {
      const rect = firstVisible.rectEl.getBoundingClientRect()
      blockAnchor = {
        tag: firstVisible.tag,
        textKey: firstVisible.textKey,
        occurrence: firstVisible.occurrence,
        blockIndex: firstVisible.blockIndex,
        totalBlocks: blocks.length,
        offsetFromVisibleTop: rect.top - visibleTop,
      }
    }
  }

  return {
    sourceMode,
    intent,
    scrollTop,
    scrollRatio,
    contentHeight,
    block: blockAnchor,
  }
}

export function restoreNoteViewportSnapshot(
  scroller: HTMLElement | null,
  targetMode: 'read' | 'edit',
  snapshot: NoteViewportSnapshot,
): NoteViewportRestoreResult {
  if (scroller === null) {
    return {
      matchedBlockEl: null,
      scrollerRect: {
        top: 0,
        bottom: 0,
        left: 0,
        right: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect,
      toolbarHeight: 0,
      appliedScrollTop: 0,
    }
  }

  const scrollerRect = scroller.getBoundingClientRect()
  const toolbarHeight = targetMode === 'edit' ? getEditingToolbarHeight(scroller) : 0
  const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)

  if (snapshot.intent === 'viewport' && snapshot.scrollTop <= TOP_SCROLL_EPSILON_PX) {
    scroller.scrollTop = 0
    return { matchedBlockEl: null, scrollerRect, toolbarHeight, appliedScrollTop: 0 }
  }

  const proseRoot = resolveProseRoot(scroller, targetMode)
  const blocks = collectProseBlocks(proseRoot)
  const matched = findMatchingProseBlock(blocks, snapshot.block)
  const hasGeometry = matched !== null && hasVerticalBlockGeometry(blocks)

  if (matched !== null && snapshot.block !== null && hasGeometry) {
    const targetRect = matched.rectEl.getBoundingClientRect()
    const currentOffsetFromScrollerTop = targetRect.top - scrollerRect.top
    let desiredOffsetFromScrollerTop: number
    if (targetMode === 'edit' && snapshot.intent === 'double-click') {
      const minClearTop = toolbarHeight > 0 ? toolbarHeight + STICKY_TOOLBAR_CLEARANCE_PX : 0
      desiredOffsetFromScrollerTop = Math.max(minClearTop, snapshot.block.offsetFromVisibleTop)
    } else if (targetMode === 'edit') {
      desiredOffsetFromScrollerTop = toolbarHeight + snapshot.block.offsetFromVisibleTop
    } else {
      desiredOffsetFromScrollerTop = snapshot.block.offsetFromVisibleTop
    }

    const rawNextScrollTop = scroller.scrollTop + currentOffsetFromScrollerTop - desiredOffsetFromScrollerTop
    const upperBound = maxScrollTop > 0 ? maxScrollTop : Math.max(0, rawNextScrollTop)
    const nextScrollTop = Math.max(0, Math.min(upperBound, Math.round(rawNextScrollTop)))
    scroller.scrollTop = nextScrollTop
    return {
      matchedBlockEl: matched.rectEl,
      scrollerRect,
      toolbarHeight,
      appliedScrollTop: nextScrollTop,
    }
  }

  const fallbackTop =
    maxScrollTop > 0
      ? snapshot.scrollRatio > 0
        ? Math.round(snapshot.scrollRatio * maxScrollTop)
        : Math.min(maxScrollTop, Math.round(snapshot.scrollTop))
      : Math.round(snapshot.scrollTop)
  scroller.scrollTop = fallbackTop
  return {
    matchedBlockEl: matched?.rectEl ?? null,
    scrollerRect,
    toolbarHeight,
    appliedScrollTop: fallbackTop,
  }
}

export function computeEditorFocusTarget(
  restoreResult: NoteViewportRestoreResult,
  snapshot: NoteViewportSnapshot,
): NoteViewportFocusTarget | null {
  if (snapshot.intent === 'viewport' && snapshot.scrollTop <= TOP_SCROLL_EPSILON_PX) {
    return null
  }

  const { matchedBlockEl, scrollerRect, toolbarHeight } = restoreResult
  const visibleTop = scrollerRect.top + toolbarHeight + FOCUS_PROBE_TOP_PADDING_PX

  if (snapshot.intent === 'double-click') {
    const pointer = snapshot.block?.pointer
    if (matchedBlockEl !== null && pointer !== undefined) {
      const rect = matchedBlockEl.getBoundingClientRect()
      if (rect.height > 0) {
        const clampedRatio = Math.max(0.05, Math.min(0.95, pointer.ratioY))
        return {
          point: {
            clientX: pointer.clientX,
            clientY: rect.top + clampedRatio * rect.height,
          },
          avoidCodeBlockPreview: false,
        }
      }
    }
    if (pointer !== undefined) {
      return {
        point: { clientX: pointer.clientX, clientY: visibleTop },
        avoidCodeBlockPreview: false,
      }
    }
  }

  if (matchedBlockEl !== null) {
    const rect = matchedBlockEl.getBoundingClientRect()
    if (rect.height > 0 && rect.bottom > scrollerRect.top + toolbarHeight + VISIBLE_LINE_MARGIN_PX) {
      const clientY = Math.max(
        visibleTop,
        Math.min(rect.bottom - 2, rect.top + Math.min(FOCUS_PROBE_TOP_PADDING_PX, rect.height / 2)),
      )
      const clientX = rect.left + Math.min(12, Math.max(2, rect.width / 4))
      return {
        point: { clientX, clientY },
        avoidCodeBlockPreview: true,
      }
    }
  }

  if (scrollerRect.width > 0 && scrollerRect.height > 0) {
    const clientX = scrollerRect.left + Math.min(48, Math.max(12, scrollerRect.width * 0.15))
    return {
      point: { clientX, clientY: visibleTop },
      avoidCodeBlockPreview: true,
    }
  }

  return null
}
