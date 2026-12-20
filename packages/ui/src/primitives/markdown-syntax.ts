/**
 * Single source of truth for GitHub Alert kinds/icons/patterns and CommonMark
 * fenced code block matching (zero React, DOM, Milkdown, or highlight.js deps).
 */
import type { HelmxIconName } from '../icons.js'

export const GITHUB_ALERT_KINDS = ['note', 'tip', 'important', 'warning', 'caution'] as const
export type GitHubAlertKind = (typeof GITHUB_ALERT_KINDS)[number]

const GITHUB_ALERT_KIND_SET: ReadonlySet<string> = new Set(GITHUB_ALERT_KINDS)

export const isGitHubAlertKind = (value: unknown): value is GitHubAlertKind =>
  typeof value === 'string' && GITHUB_ALERT_KIND_SET.has(value)

export const GITHUB_ALERT_ICONS: Readonly<Record<GitHubAlertKind, HelmxIconName>> = {
  note: 'info',
  tip: 'lightbulb',
  important: 'message-square-warning',
  warning: 'alert-triangle',
  caution: 'octagon-alert',
}

const ALERT_PATTERN = GITHUB_ALERT_KINDS.map((kind) => kind.toUpperCase()).join('|')

/** Matches `[!NOTE]` header at start of a blockquote paragraph text node (with optional trailing newline). */
export const GITHUB_ALERT_MARKER_RE = new RegExp(`^\\[!(${ALERT_PATTERN})\\][ \\t]*(?:\\r?\\n|$)`, 'i')
/** Matches a standalone `[!NOTE]` header line after container prefixes are stripped. */
export const GITHUB_ALERT_HEADER_RE = new RegExp(`^\\[!(?:${ALERT_PATTERN})\\][ \\t]*$`, 'i')
/** Matches `[!NOTE]` at start of a ProseMirror blockquote paragraph (allows leading whitespace). */
export const GITHUB_ALERT_PREFIX_RE = new RegExp(`^[ \\t]*\\[!(${ALERT_PATTERN})\\](?=[ \\t]*(?:\\n|$))`, 'i')
/** Matches remark's escaped `> \\[!NOTE\\]` alert header line for round-trip restoration. */
export const GITHUB_ALERT_ESCAPED_RE = new RegExp(`^([ \\t]*(?:>[ \\t]*)+)\\\\\\[(!(?:${ALERT_PATTERN}))\\\\?\\]([ \\t]*)$`, 'i')

export const MARKDOWN_BLOCKQUOTE_PREFIX_RE = /^(?:[ \t]*>[ \t]?)+/
export const MARKDOWN_FENCE_MARKER_RE = /^ {0,3}(`{3,}|~{3,})/
export const MARKDOWN_FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const MARKDOWN_FENCE_OPEN_TAB_RE = /^[ \t]{0,3}(`{3,}|~{3,})/
const MARKDOWN_FENCE_CLOSE_TAB_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/

export interface FenceMarkerState {
  readonly char: '`' | '~'
  readonly length: number
  readonly indent: number
}

export interface MarkdownFenceMatchOptions {
  readonly allowBlockquote?: boolean
  readonly allowTabIndent?: boolean
}

export function matchMarkdownFenceOpen(
  line: string,
  options?: MarkdownFenceMatchOptions,
): FenceMarkerState | null {
  const candidate = options?.allowBlockquote ? line.replace(MARKDOWN_BLOCKQUOTE_PREFIX_RE, '') : line
  const re = options?.allowTabIndent ? MARKDOWN_FENCE_OPEN_TAB_RE : MARKDOWN_FENCE_MARKER_RE
  const match = re.exec(candidate)
  if (match === null) return null
  const marker = match[1]!
  const char = marker[0] as '`' | '~'
  const indent = candidate.indexOf(marker)
  const info = candidate.slice(indent + marker.length)
  if (char === '`' && info.includes('`')) return null
  return { char, length: marker.length, indent }
}

export function isMarkdownFenceClose(
  line: string,
  fence: Pick<FenceMarkerState, 'char' | 'length'>,
  options?: MarkdownFenceMatchOptions,
): boolean {
  const candidate = options?.allowBlockquote ? line.replace(MARKDOWN_BLOCKQUOTE_PREFIX_RE, '') : line
  const re = options?.allowTabIndent ? MARKDOWN_FENCE_CLOSE_TAB_RE : MARKDOWN_FENCE_CLOSE_RE
  const marker = re.exec(candidate)?.[1]
  return marker !== undefined && marker[0] === fence.char && marker.length >= fence.length
}
