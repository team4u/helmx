import { locateCommentAnchor, stripSimpleInlineMarkdown } from '../comment-anchor.js'

export type SelectionLineRangeResult =
  | { kind: 'exact'; startLine: number; endLine: number }
  | { kind: 'excerpt'; excerpt: string }

export function locateSelectionLineRange(rawContent: string, selectedText: string): SelectionLineRangeResult {
  const quote = selectedText.split(/\r?\n/).map(stripSimpleInlineMarkdown).filter(Boolean).join(' ')
  const location = quote && locateCommentAnchor(rawContent, { quote, prefix: '', suffix: '', repeated: false })
  return location ? { kind: 'exact', startLine: location.startLine, endLine: location.endLine }
    : { kind: 'excerpt', excerpt: selectedText.trim() }
}
