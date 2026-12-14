/**
 * Pure literal find/replace matching and cross-platform shortcut helpers for
 * `<MarkdownEditor />` (zero React, DOM, or `@milkdown/*` dependencies).
 */
import { isApplePlatform } from '@helmx/protocol/browser'
import {
  isStrictModModifier,
  resolveEditorShortcutKeyLower,
  type EditorShortcutKeyEventLike,
} from './config.js'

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
    const ch = text[i]!
    const lo = ch.toLowerCase()
    lower += lo
    for (let j = 0; j < lo.length; j += 1) {
      toOrig.push(i)
    }
  }
  toOrig.push(text.length)
  return { lower, toOrig }
}

/**
 * Find all non-overlapping literal occurrences of `query` in `text`.
 * Handles case-insensitive matching safely even for Unicode characters whose
 * `.toLowerCase()` changes UTF-16 code-unit length (e.g. U+0130 `İ`).
 */
export function findLiteralRangesInText(
  text: string,
  query: string,
  matchCase: boolean,
): TextMatchRange[] {
  if (query === '' || text === '') return []
  const ranges: TextMatchRange[] = []

  if (matchCase) {
    let cursor = 0
    while (cursor <= text.length - query.length) {
      const idx = text.indexOf(query, cursor)
      if (idx === -1) break
      ranges.push({ from: idx, to: idx + query.length })
      cursor = idx + query.length
    }
    return ranges
  }

  const lowerText = text.toLowerCase()
  const lowerQuery = query.toLowerCase()
  if (lowerQuery === '') return []

  if (lowerText.length === text.length) {
    let cursor = 0
    while (cursor <= lowerText.length - lowerQuery.length) {
      const idx = lowerText.indexOf(lowerQuery, cursor)
      if (idx === -1) break
      ranges.push({ from: idx, to: idx + lowerQuery.length })
      cursor = idx + lowerQuery.length
    }
    return ranges
  }

  const { lower, toOrig } = buildLowercaseWithIndexMap(text)
  let cursor = 0
  while (cursor <= lower.length - lowerQuery.length) {
    const idx = lower.indexOf(lowerQuery, cursor)
    if (idx === -1) break
    const origFrom = toOrig[idx] ?? 0
    const origTo = toOrig[idx + lowerQuery.length] ?? text.length
    if (origTo > origFrom) {
      ranges.push({ from: origFrom, to: origTo })
    }
    cursor = idx + lowerQuery.length
  }
  return ranges
}

/**
 * Pick the next (or previous) match index relative to `anchorPos`, wrapping
 * around the document bounds cleanly.
 */
export function findClosestMatchIndex(
  ranges: ReadonlyArray<TextMatchRange>,
  anchorPos: number,
  direction: 1 | -1 = 1,
): number {
  if (ranges.length === 0) return -1
  if (direction === 1) {
    for (let i = 0; i < ranges.length; i += 1) {
      if (ranges[i]!.from >= anchorPos) return i
    }
    return 0
  }
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    if (ranges[i]!.from < anchorPos) return i
  }
  return ranges.length - 1
}

export function stepMatchIndex(
  count: number,
  currentIndex: number,
  direction: 1 | -1,
): number {
  if (count <= 0) return -1
  if (currentIndex < 0 || currentIndex >= count) {
    return direction === 1 ? 0 : count - 1
  }
  return (currentIndex + direction + count) % count
}

/** Replace all literal occurrences of `query` in plain text (used in Source mode). */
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
  out += text.slice(lastEnd)
  return { nextText: out, count: ranges.length }
}

/**
 * Normalize a single-line text selection for pre-filling the Find input:
 * returns empty string for empty, multi-line, or overly long (> 120 chars) selections.
 */
export function extractFindSeedFromSelection(selectedText: string): string {
  if (selectedText === '') return ''
  if (selectedText.includes('\n') || selectedText.includes('\r')) return ''
  const trimmed = selectedText.trim()
  if (trimmed === '' || trimmed.length > 120) return ''
  return selectedText
}

/** `Mod+F` (`Cmd+F` on Apple, `Ctrl+F` elsewhere). */
export function isFindShortcut(
  event: EditorShortcutKeyEventLike,
  apple: boolean = isApplePlatform(),
): boolean {
  if (!isStrictModModifier(event, apple)) return false
  if (event.shiftKey || event.altKey) return false
  return resolveEditorShortcutKeyLower(event) === 'f'
}

/**
 * Cross-platform Find & Replace shortcut:
 * - Apple: `Cmd+Option+F` (`Cmd+H` is reserved by macOS WindowServer for Hide Application);
 * - Non-Apple: `Ctrl+H`.
 */
export function isReplaceShortcut(
  event: EditorShortcutKeyEventLike,
  apple: boolean = isApplePlatform(),
): boolean {
  if (!isStrictModModifier(event, apple) || event.shiftKey) return false
  const keyLower = resolveEditorShortcutKeyLower(event)
  if (apple) {
    return Boolean(event.altKey) && keyLower === 'f'
  }
  return !event.altKey && keyLower === 'h'
}

/**
 * Plain-text paste shortcut (`Mod+Shift+V`, plus macOS `Cmd+Option+Shift+V`
 * "Paste and Match Style") used to bypass Markdown auto-parsing on the
 * immediately following `paste` event.
 */
export function isPlainPasteShortcut(
  event: EditorShortcutKeyEventLike,
  apple: boolean = isApplePlatform(),
): boolean {
  if (!isStrictModModifier(event, apple) || !event.shiftKey) return false
  if (!apple && event.altKey) return false
  return resolveEditorShortcutKeyLower(event) === 'v'
}
