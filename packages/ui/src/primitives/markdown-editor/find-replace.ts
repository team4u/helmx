/**
 * Pure literal find/replace matching and cross-platform shortcut helpers for `<MarkdownEditor />`.
 */
import { isApplePlatform } from '@helmx/protocol/browser'
import { isStrictModModifier, resolveEditorShortcutKeyLower, type EditorShortcutKeyEventLike } from './config.js'

export interface TextMatchRange {
  readonly from: number
  readonly to: number
}

export interface PlainTextReplaceAllResult {
  readonly nextText: string
  readonly count: number
}

function buildLowercaseWithIndexMap(text: string): { lower: string; toOrig: number[] } {
  let lower = ''
  const toOrig: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    const lo = text[i]!.toLowerCase()
    lower += lo
    for (let j = 0; j < lo.length; j += 1) toOrig.push(i)
  }
  toOrig.push(text.length)
  return { lower, toOrig }
}

/**
 * Find all non-overlapping literal occurrences of `query` in `text`.
 * Handles Unicode case-folding length changes (e.g. U+0130 `İ`).
 */
export function findLiteralRangesInText(text: string, query: string, matchCase: boolean): TextMatchRange[] {
  if (query === '' || text === '') return []
  let haystack = text
  let needle = query
  let toOrig: number[] | null = null
  if (!matchCase) {
    needle = query.toLowerCase()
    if (needle === '') return []
    const lowerText = text.toLowerCase()
    if (lowerText.length === text.length) {
      haystack = lowerText
    } else {
      const mapped = buildLowercaseWithIndexMap(text)
      haystack = mapped.lower
      toOrig = mapped.toOrig
    }
  }
  const ranges: TextMatchRange[] = []
  const nLen = needle.length
  let cursor = 0
  while (cursor <= haystack.length - nLen) {
    const idx = haystack.indexOf(needle, cursor)
    if (idx === -1) break
    const from = toOrig !== null ? (toOrig[idx] ?? 0) : idx
    const to = toOrig !== null ? (toOrig[idx + nLen] ?? text.length) : idx + nLen
    if (to > from) ranges.push({ from, to })
    cursor = idx + nLen
  }
  return ranges
}

export function findClosestMatchIndex(
  ranges: ReadonlyArray<TextMatchRange>,
  anchorPos: number,
  direction: 1 | -1 = 1,
): number {
  if (ranges.length === 0) return -1
  if (direction === 1) {
    const idx = ranges.findIndex((r) => r.from >= anchorPos)
    return idx === -1 ? 0 : idx
  }
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    if (ranges[i]!.from < anchorPos) return i
  }
  return ranges.length - 1
}

export function stepMatchIndex(count: number, currentIndex: number, direction: 1 | -1): number {
  if (count <= 0) return -1
  if (currentIndex < 0 || currentIndex >= count) return direction === 1 ? 0 : count - 1
  return (currentIndex + direction + count) % count
}

export function replaceAllInPlainText(
  text: string,
  query: string,
  replacement: string,
  matchCase: boolean,
): PlainTextReplaceAllResult {
  const ranges = findLiteralRangesInText(text, query, matchCase)
  if (ranges.length === 0) return { nextText: text, count: 0 }
  let out = ''
  let lastEnd = 0
  for (const r of ranges) {
    out += text.slice(lastEnd, r.from) + replacement
    lastEnd = r.to
  }
  return { nextText: out + text.slice(lastEnd), count: ranges.length }
}

export function extractFindSeedFromSelection(selectedText: string): string {
  if (selectedText === '' || /[\r\n]/.test(selectedText)) return ''
  const trimmed = selectedText.trim()
  return trimmed === '' || trimmed.length > 120 ? '' : selectedText
}

export function isFindShortcut(event: EditorShortcutKeyEventLike, apple: boolean = isApplePlatform()): boolean {
  return isStrictModModifier(event, apple) && !event.shiftKey && !event.altKey && resolveEditorShortcutKeyLower(event) === 'f'
}

/** Apple: `Cmd+Option+F` (`Cmd+H` is reserved by macOS); Non-Apple: `Ctrl+H`. */
export function isReplaceShortcut(event: EditorShortcutKeyEventLike, apple: boolean = isApplePlatform()): boolean {
  if (!isStrictModModifier(event, apple) || event.shiftKey) return false
  const key = resolveEditorShortcutKeyLower(event)
  return apple ? Boolean(event.altKey) && key === 'f' : !event.altKey && key === 'h'
}

/** `Mod+Shift+V` (plus macOS `Cmd+Option+Shift+V`) plain-text paste bypass. */
export function isPlainPasteShortcut(event: EditorShortcutKeyEventLike, apple: boolean = isApplePlatform()): boolean {
  return (
    isStrictModModifier(event, apple) &&
    Boolean(event.shiftKey) &&
    (apple || !event.altKey) &&
    resolveEditorShortcutKeyLower(event) === 'v'
  )
}
