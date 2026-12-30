interface TextRun {
  node: Text
  offset: number
  start: number
  end: number
}

const BLOCK = /^(?:ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|BR|DD|DIV|DT|FIGCAPTION|H[1-6]|HR|LI|P|PRE|SECTION|TD|TH)$/

/** Map selectable prose to whitespace-normalized offsets, preserving inline markup and block boundaries. */
export function indexTextRanges(root: HTMLElement, exclude?: string) {
  const runs: TextRun[] = []
  let text = ''
  let space = false
  function visit(node: Node) {
    if (node.nodeType === 3) {
      const value = (node as Text).data
      let offset = 0
      for (const word of value.matchAll(/\S+/g)) {
        if (text && (space || word.index > offset)) text += ' '
        const start = text.length
        text += word[0]
        runs.push({ node: node as Text, offset: word.index, start, end: text.length })
        offset = word.index + word[0].length
        space = false
      }
      if (offset < value.length) space = true
      return
    }
    if (node.nodeType !== 1 || (exclude && (node as Element).matches(exclude))) return
    const block = BLOCK.test(node.nodeName)
    if (block) space = true
    for (const child of node.childNodes) visit(child)
    if (block) space = true
  }
  visit(root)

  function offsets(range: Range) {
    if (range.collapsed || !root.contains(range.commonAncestorContainer)) return null
    let start: number | undefined
    let end = 0
    for (const run of runs) {
      const { node, offset } = run
      if (!range.intersectsNode(node)) continue
      const from = node === range.startContainer ? Math.max(run.start, run.start + range.startOffset - offset) : run.start
      const to = node === range.endContainer ? Math.min(run.end, run.start + range.endOffset - offset) : run.end
      if (to <= from) continue
      start ??= from
      end = to
    }
    return start === undefined ? null : { start, end }
  }

  function range(start: number, end: number) {
    if (start >= end) return null
    const first = runs.find(run => run.end > start)
    const last = runs.find(run => run.end >= end)
    if (!first || !last || first.start > start || last.start >= end) return null
    const result = root.ownerDocument.createRange()
    result.setStart(first.node, first.offset + start - first.start)
    result.setEnd(last.node, last.offset + end - last.start)
    return result
  }
  return { text, offsets, range }
}

/** CSS Custom Highlights leave the native selection, editor history and React-owned DOM untouched. */
export function highlightTextRanges(ranges: readonly Range[], tone: 'subtle' | 'active' = 'subtle'): () => void {
  const win = ranges[0]?.startContainer.ownerDocument?.defaultView
  if (!win?.CSS?.highlights || !win.Highlight) return () => {}
  const registry = win.CSS.highlights
  const key = `helmx-text-${tone}`
  const highlight = registry.get(key) ?? new win.Highlight()
  highlight.priority = tone === 'active' ? 1 : 0
  for (const range of ranges) highlight.add(range)
  registry.set(key, highlight)
  // Several visible panes can contribute to the same document-wide highlight.
  return () => {
    for (const range of ranges) highlight.delete(range)
    if (!highlight.size && registry.get(key) === highlight) registry.delete(key)
  }
}
