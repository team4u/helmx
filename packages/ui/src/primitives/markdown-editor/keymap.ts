/**
 * Shared keyboard intents for `<MarkdownEditor />`: one resolver feeds the WYSIWYG runtime,
 * the Source textarea and the YAML frontmatter textarea so every mode agrees on the same keys.
 * Pure (no React / DOM listeners); callers guard IME composition before consulting it.
 */
import { isApplePlatform } from '@helmx/protocol/browser'
import { isStrictModModifier, resolveEditorShortcutKeyLower, type EditorShortcutKeyEventLike } from './config.js'
import { isFindShortcut, isPlainPasteShortcut, isReplaceShortcut } from './find-replace.js'

/** Inline marks mirrored from the Milkdown keymaps (`Mod+B` / `Mod+I` / `Mod+Alt+X` / `Mod+E`). */
export type MarkdownInlineMark = 'bold' | 'italic' | 'strike' | 'inlineCode'

export type MarkdownEditorKeyIntent =
  | 'save' | 'find' | 'replace' | 'plain-paste' | 'link'
  | MarkdownInlineMark

export function resolveInlineMarkIntent(event: EditorShortcutKeyEventLike, apple = isApplePlatform()): MarkdownInlineMark | null {
  if (!isStrictModModifier(event, apple)) return null
  const key = resolveEditorShortcutKeyLower(event)
  if (!event.shiftKey && !event.altKey) {
    if (key === 'b') return 'bold'
    if (key === 'i') return 'italic'
    if (key === 'e') return 'inlineCode'
  }
  // Milkdown's GFM strikethrough keymap is `Mod+Alt+X`; mirror it so Source mode matches WYSIWYG.
  if (event.altKey && !event.shiftKey && key === 'x') return 'strike'
  return null
}

export function resolveEditorKeyIntent(event: EditorShortcutKeyEventLike, apple = isApplePlatform()): MarkdownEditorKeyIntent | null {
  if (event.metaKey || event.ctrlKey) {
    const key = resolveEditorShortcutKeyLower(event)
    // `Mod+Shift+S` stays free (hosts may bind "save as"); only the plain `Mod+S` saves.
    if (!event.altKey && !event.shiftKey && key === 's') return 'save'
    if (isFindShortcut(event, apple)) return 'find'
    if (isReplaceShortcut(event, apple)) return 'replace'
    if (isPlainPasteShortcut(event, apple)) return 'plain-paste'
    if (isStrictModModifier(event, apple) && event.shiftKey && !event.altKey && key === 'k') return 'link'
    return resolveInlineMarkIntent(event, apple)
  }
  return null
}

const INLINE_MARK_TOKENS: Readonly<Record<MarkdownInlineMark, readonly [string, string]>> = {
  bold: ['**', '__'], italic: ['*', '_'], strike: ['~~', '~~'], inlineCode: ['`', '`'],
}

export interface SourceTextEdit {
  readonly next: string
  readonly from: number
  readonly to: number
}

/**
 * Toggle an inline Markdown mark around `[from, to)` of a plain-text document.
 * Wrapped selections unwrap; caret-only selections insert an empty pair; ambiguous delimiters
 * (`*` next to `*`) fall back to the alternate token so CommonMark still parses the span.
 */
export function applyInlineMarkToSource(text: string, from: number, to: number, mark: MarkdownInlineMark): SourceTextEdit {
  const [token, altToken] = INLINE_MARK_TOKENS[mark]
  const selected = text.slice(from, to)
  if (selected === '') {
    const delimiter = text[from - 1] === token[0] || text[from] === token[0] ? altToken : token
    return { next: `${text.slice(0, from)}${delimiter}${delimiter}${text.slice(to)}`, from: from + delimiter.length, to: from + delimiter.length }
  }
  if (selected.startsWith(token) && selected.endsWith(token) && selected.length >= token.length * 2) {
    return { next: `${text.slice(0, from)}${selected.slice(token.length, selected.length - token.length)}${text.slice(to)}`, from, to: to - token.length * 2 }
  }
  const wrappedBefore = text.slice(Math.max(0, from - token.length), from) === token
  const wrappedAfter = text.slice(to, to + token.length) === token
  if (wrappedBefore && wrappedAfter) {
    return {
      next: `${text.slice(0, from - token.length)}${selected}${text.slice(to + token.length)}`,
      from: from - token.length, to: to - token.length,
    }
  }
  const delimiter = text[from - 1] === token[0] || text[to] === token[0] ? altToken : token
  return { next: `${text.slice(0, from)}${delimiter}${selected}${delimiter}${text.slice(to)}`, from: from + delimiter.length, to: to + delimiter.length }
}

/** Insert a Markdown link around `[from, to)` with the caret parked inside the `()` target. */
export function applyLinkToSource(text: string, from: number, to: number): SourceTextEdit {
  const label = text.slice(from, to).trim() || 'link'
  const caret = from + label.length + 3
  return { next: `${text.slice(0, from)}[${label}]()${text.slice(to)}`, from: caret, to: caret }
}
