/** Single source of truth for GitHub Alert kinds/icons/patterns and CommonMark fenced code blocks. */
import type { HelmxIconName } from '../icons.js'

export const GITHUB_ALERT_KINDS = ['note', 'tip', 'important', 'warning', 'caution'] as const
export type GitHubAlertKind = (typeof GITHUB_ALERT_KINDS)[number]

const GITHUB_ALERT_KIND_SET: ReadonlySet<string> = new Set(GITHUB_ALERT_KINDS)
export const isGitHubAlertKind = (value: unknown): value is GitHubAlertKind =>
  typeof value === 'string' && GITHUB_ALERT_KIND_SET.has(value)

export const GITHUB_ALERT_ICONS: Readonly<Record<GitHubAlertKind, HelmxIconName>> = {
  note: 'info', tip: 'lightbulb', important: 'message-square-warning', warning: 'alert-triangle', caution: 'octagon-alert',
}

const ALERT_PATTERN = GITHUB_ALERT_KINDS.map((kind) => kind.toUpperCase()).join('|')
export const GITHUB_ALERT_MARKER_RE = new RegExp(`^\\[!(${ALERT_PATTERN})\\][ \\t]*(?:\\r?\\n|$)`, 'i')
export const GITHUB_ALERT_HEADER_RE = new RegExp(`^\\[!(?:${ALERT_PATTERN})\\][ \\t]*$`, 'i')
export const GITHUB_ALERT_PREFIX_RE = new RegExp(`^[ \\t]*\\[!(${ALERT_PATTERN})\\](?=[ \\t]*(?:\\n|$))`, 'i')
export const GITHUB_ALERT_ESCAPED_RE = new RegExp(`^([ \\t]*(?:>[ \\t]*)+)\\\\\\[(!(?:${ALERT_PATTERN}))\\\\?\\]([ \\t]*)$`, 'i')

const BLOCKQUOTE_PREFIX_RE = /^(?:[ \t]*>[ \t]?)+/
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const FENCE_OPEN_TAB_RE = /^[ \t]{0,3}(`{3,}|~{3,})/
const FENCE_CLOSE_TAB_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/

export interface FenceMarkerState { readonly char: '`' | '~'; readonly length: number; readonly indent: number }
interface FenceMatchOptions { readonly allowBlockquote?: boolean; readonly allowTabIndent?: boolean }

export function matchMarkdownFenceOpen(line: string, options?: FenceMatchOptions): FenceMarkerState | null {
  const candidate = options?.allowBlockquote ? line.replace(BLOCKQUOTE_PREFIX_RE, '') : line
  const marker = (options?.allowTabIndent ? FENCE_OPEN_TAB_RE : FENCE_OPEN_RE).exec(candidate)?.[1]
  if (marker === undefined) return null
  const char = marker[0] as '`' | '~'
  const indent = candidate.indexOf(marker)
  if (char === '`' && candidate.slice(indent + marker.length).includes('`')) return null
  return { char, length: marker.length, indent }
}

export function isMarkdownFenceClose(line: string, fence: Pick<FenceMarkerState, 'char' | 'length'>, options?: FenceMatchOptions): boolean {
  const candidate = options?.allowBlockquote ? line.replace(BLOCKQUOTE_PREFIX_RE, '') : line
  const marker = (options?.allowTabIndent ? FENCE_CLOSE_TAB_RE : FENCE_CLOSE_RE).exec(candidate)?.[1]
  return marker !== undefined && marker[0] === fence.char && marker.length >= fence.length
}
