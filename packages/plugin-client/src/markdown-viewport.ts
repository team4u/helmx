/** Markdown reading positions use text blocks and viewport-relative geometry. */
interface BlockIdentity {
  readonly tag: string
  readonly textKey: string
  readonly occurrence: number
  readonly blockIndex: number
}

export interface MarkdownViewportBlockAnchor extends BlockIdentity {
  readonly totalBlocks: number
  readonly offsetFromVisibleTop: number
  readonly sourceLine?: number
}
export interface MarkdownViewport {
  readonly scrollTop: number
  readonly scrollRatio: number
  readonly contentHeight: number
  readonly block: MarkdownViewportBlockAnchor | null
  readonly neighbors?: readonly BlockIdentity[]
}
export interface MarkdownViewportBlock {
  readonly el: HTMLElement; readonly rectEl: HTMLElement; readonly tag: string
  readonly textKey: string; readonly occurrence: number; readonly blockIndex: number
  readonly sourceLine?: number; readonly endLine?: number
}

const PROSE_BLOCK_SELECTOR = 'h1, h2, h3, h4, h5, h6, p, li, pre, table'

const EXCLUDED_ANCESTOR_SELECTOR = '.md-frontmatter-card, .helmx-md-frontmatter, .helmx-md-codeblock-header'
const TOP_EPS_PX = 4
const VISIBLE_MARGIN_PX = 4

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

interface BlockCollectionOptions { exclude?: string; source?: boolean; revision?: unknown }
const blockCache = new WeakMap<HTMLElement, { options: BlockCollectionOptions; blocks: MarkdownViewportBlock[] }>()

export function collectMarkdownBlocks(proseRoot: HTMLElement | null, options?: BlockCollectionOptions): MarkdownViewportBlock[] {
  if (!proseRoot) return []
  const cached = options?.revision !== undefined ? blockCache.get(proseRoot) : undefined
  if (cached && cached.options.revision === options?.revision && cached.options.exclude === options?.exclude &&
      cached.options.source === options?.source && cached.blocks[0] && proseRoot.contains(cached.blocks[0].el)) return cached.blocks
  const blocks: MarkdownViewportBlock[] = []
  const occByKey = new Map<string, number>()
  for (const el of proseRoot.querySelectorAll<HTMLElement>(options?.source ? '[data-line]' : PROSE_BLOCK_SELECTOR)) {
    if (el.closest(EXCLUDED_ANCESTOR_SELECTOR) || (options?.exclude && el.closest(options.exclude))) continue
    const lowerTag = el.tagName.toLowerCase()
    if (el.hidden || el.closest('[hidden]')) continue
    if (lowerTag === 'li' && Array.from(el.children).some((c) => c.tagName.toLowerCase() === 'p')) continue
    if (lowerTag === 'p' && el.closest('table, pre')) continue
    const tag = normalizeBlockTag(el)
    const textKey = extractBlockText(options?.source ? el.querySelector('code') ?? el : el)
    const key = `${tag}\0${textKey}`
    const occurrence = occByKey.get(key) ?? 0
    occByKey.set(key, occurrence + 1)
    const rectEl = lowerTag === 'pre' && el.getBoundingClientRect().height === 0 ? (el.closest<HTMLElement>('.helmx-md-codeblock') ?? el) : el
    const sourceBlock = options?.source ? el : el.closest('[data-md-start-line]')
    const sourceLine = Number(sourceBlock?.getAttribute(options?.source ? 'data-line' : 'data-md-start-line')) || undefined
    const endLine = Number(sourceBlock?.getAttribute('data-md-end-line')) || sourceLine
    blocks.push({ el, rectEl, tag, textKey, occurrence, blockIndex: blocks.length, sourceLine, endLine })
  }
  if (options?.revision !== undefined && blocks.length > 0) blockCache.set(proseRoot, { options, blocks })
  return blocks
}

const hasVerticalGeometry = (blocks: readonly MarkdownViewportBlock[]): boolean =>
  blocks.some((b) => { const r = b.rectEl.getBoundingClientRect(); return r.height > 0 || r.top !== 0 || r.bottom !== 0 })

function pickClosest(candidates: readonly MarkdownViewportBlock[], targetIdx: number): MarkdownViewportBlock | null {
  let best = candidates[0] ?? null
  let bestDist = best ? Math.abs(best.blockIndex - targetIdx) : Infinity
  for (let i = 1; i < candidates.length; i += 1) {
    const d = Math.abs(candidates[i]!.blockIndex - targetIdx)
    if (d < bestDist) { best = candidates[i]!; bestDist = d }
  }
  return best
}

function exactBlock(blocks: readonly MarkdownViewportBlock[], anchor: BlockIdentity): MarkdownViewportBlock | null {
  const exact = blocks.filter((b) => b.tag === anchor.tag && b.textKey === anchor.textKey)
  return exact[anchor.occurrence] ?? pickClosest(exact, anchor.blockIndex)
}

function findMatchingBlock(blocks: readonly MarkdownViewportBlock[], anchor: MarkdownViewportBlockAnchor | null): MarkdownViewportBlock | null {
  if (!anchor || blocks.length === 0) return null
  const exact = exactBlock(blocks, anchor)
  if (exact) return exact
  if (anchor.textKey) {
    const sameText = blocks.filter((b) => b.textKey === anchor.textKey)
    if (sameText.length > 0) return sameText[anchor.occurrence] ?? pickClosest(sameText, anchor.blockIndex)
    if (anchor.textKey.length >= 8) {
      const pref = anchor.textKey.slice(0, 40)
      const prefMatches = blocks.filter((b) => b.textKey.length >= 8 && (b.textKey.startsWith(pref) || anchor.textKey.startsWith(b.textKey.slice(0, 40))))
      if (prefMatches.length > 0) return pickClosest(prefMatches, anchor.blockIndex)
    }
  }
  return null
}

export function parseMarkdownViewport(raw: unknown): MarkdownViewport | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const value = raw as Partial<MarkdownViewport>
  const finite = (item: unknown): item is number => typeof item === 'number' && Number.isFinite(item)
  if (!finite(value.scrollTop) || !finite(value.scrollRatio) || !finite(value.contentHeight)) return undefined
  const isIdentity = (b: Partial<BlockIdentity> | null | undefined): b is BlockIdentity =>
    Boolean(b && typeof b === 'object' && typeof b.tag === 'string' && typeof b.textKey === 'string' && finite(b.occurrence) && finite(b.blockIndex))
  const b = value.block
  const block = b && isIdentity(b) && finite(b.totalBlocks) && finite(b.offsetFromVisibleTop)
    && (b.sourceLine === undefined || (Number.isSafeInteger(b.sourceLine) && b.sourceLine > 0)) ? b : null
  const neighbors = Array.isArray(value.neighbors) ? value.neighbors.slice(0, 2).filter(isIdentity) : undefined
  return { scrollTop: value.scrollTop, scrollRatio: value.scrollRatio, contentHeight: value.contentHeight, block, neighbors }
}

export function captureMarkdownViewport(scroller: HTMLElement, blocks: readonly MarkdownViewportBlock[], inset = 0): MarkdownViewport {
  const scrollTop = Math.max(0, scroller.scrollTop)
  const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
  const scrollRatio = maxScrollTop > 0 ? Math.max(0, Math.min(1, scrollTop / maxScrollTop)) : 0
  const contentHeight = Math.max(scroller.scrollHeight, scrollTop + scroller.clientHeight)
  const visibleTop = scroller.getBoundingClientRect().top + (scrollTop > TOP_EPS_PX ? inset : 0)

  let block: MarkdownViewportBlockAnchor | null = null
  if (scrollTop > TOP_EPS_PX && hasVerticalGeometry(blocks)) {
    // Block starts follow document flow. The predecessor may contain the reading line.
    const edge = visibleTop + VISIBLE_MARGIN_PX
    let low = 0, high = blocks.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (blocks[middle]!.rectEl.getBoundingClientRect().top <= edge) low = middle + 1
      else high = middle
    }
    const preceding = blocks[low - 1]
    const first = preceding && preceding.rectEl.getBoundingClientRect().bottom > edge ? preceding : blocks[low]
    if (first) {
      block = {
        tag: first.tag, textKey: first.textKey, occurrence: first.occurrence,
        blockIndex: first.blockIndex, totalBlocks: blocks.length,
        offsetFromVisibleTop: first.rectEl.getBoundingClientRect().top - visibleTop,
        sourceLine: first.sourceLine,
      }
    }
  }
  const neighbors = block ? [blocks[block.blockIndex + 1], blocks[block.blockIndex - 1]].flatMap((nearby) => {
    if (!nearby?.textKey) return []
    const { tag, textKey, occurrence, blockIndex } = nearby
    return [{ tag, textKey, occurrence, blockIndex }]
  }) : undefined
  return { scrollTop, scrollRatio, contentHeight, block, neighbors }
}

export function restoreMarkdownViewport(scroller: HTMLElement, blocks: readonly MarkdownViewportBlock[], snapshot: MarkdownViewport, inset = 0, options?: { sourceLine?: boolean; preserveEnd?: boolean }): HTMLElement | null {
  const scrollerRect = scroller.getBoundingClientRect()
  const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
  if (snapshot.scrollTop <= TOP_EPS_PX) {
    scroller.scrollTop = 0
    return null
  }

  if (options?.preserveEnd && snapshot.scrollRatio === 1 && snapshot.contentHeight === scroller.scrollHeight) {
    scroller.scrollTop = maxScrollTop
    return null
  }

  const line = snapshot.block?.sourceLine
  const byLine = options?.sourceLine && line !== undefined
    ? blocks.findLast((block) => block.sourceLine !== undefined && block.sourceLine <= line && (block.endLine ?? block.sourceLine) >= line)
      ?? blocks.find((block) => block.sourceLine !== undefined && block.sourceLine >= line)
    : undefined
  const exact = byLine ?? findMatchingBlock(blocks, snapshot.block)
  const nearby = !exact && snapshot.neighbors?.map(neighbor => exactBlock(blocks, neighbor)).find(Boolean)
  const sameLength = snapshot.block?.totalBlocks === blocks.length ? blocks[snapshot.block.blockIndex] : undefined
  const matched = exact ?? (nearby || sameLength)
  if (matched && snapshot.block && hasVerticalGeometry(blocks)) {
    const rect = matched.rectEl.getBoundingClientRect()
    const desired = inset + (nearby ? 0 : Math.max(snapshot.block.offsetFromVisibleTop, VISIBLE_MARGIN_PX - rect.height))
    const rawNext = scroller.scrollTop + (rect.top - scrollerRect.top) - desired
    const nextScrollTop = Math.max(0, Math.min(maxScrollTop > 0 ? maxScrollTop : Math.max(0, rawNext), Math.round(rawNext)))
    scroller.scrollTop = nextScrollTop
    return matched.rectEl
  }

  const fallbackTop = maxScrollTop > 0
    ? (snapshot.scrollRatio > 0 ? Math.round(snapshot.scrollRatio * maxScrollTop) : Math.min(maxScrollTop, Math.round(snapshot.scrollTop)))
    : Math.round(snapshot.scrollTop)
  scroller.scrollTop = fallbackTop
  return matched?.rectEl ?? null
}
