import { locateCommentAnchor } from './comment-anchor.ts'

export type SelectionLineRangeResult =
  | { kind: 'exact'; startLine: number; endLine: number }
  | { kind: 'excerpt'; excerpt: string }

export function locateSelectionLineRange(rawContent: string, selectedText: string): SelectionLineRangeResult {
  const quote = selectedText.replace(/\s+/g, ' ').trim()
  const location = quote && locateCommentAnchor(rawContent, { quote, prefix: '', suffix: '', repeated: false })
  return location ? { kind: 'exact', startLine: location.startLine, endLine: location.endLine }
    : { kind: 'excerpt', excerpt: selectedText.trim() }
}
