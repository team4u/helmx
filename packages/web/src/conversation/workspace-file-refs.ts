/**
 * Workspace file reference helpers shared across Composer drafting and
 * Timeline message capsule rendering (pure functions, zero React/DOM deps).
 */
import {
  parseLeadingSkillInvocation,
  type WorkspaceFileReference,
} from '@helmx/protocol/browser'
import {
  resolveWorkspaceFileRef,
  type WorkspaceConversationNode,
} from './workspace-file-url.js'

export type { WorkspaceFileReference }

export interface ParsedLeadingFileRef {
  readonly label: string
  readonly path: string
  readonly conversationId: number
  readonly startLine?: number
  readonly endLine?: number
}

export interface WorkspaceFileRefResolveOptions {
  conversationId: number
  conversationCwd?: string
  workspaceBaseDir?: string
  treeWorkspaces?: ReadonlyArray<Pick<WorkspaceConversationNode, 'id' | 'cwd'>>
}

export interface LeadingWorkspaceFileRefsParseResult {
  readonly fileRefs: ParsedLeadingFileRef[]
  readonly remainder: string
}

const TRAILING_LINE_SUFFIX_RE = /(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?::\d+)?(?:-\d+(?::\d+)?)?)$/i

function isMarkdownUnsafeTargetChar(ch: string): boolean {
  const code = ch.charCodeAt(0)
  if (code <= 0x20 || code === 0x7f) return true
  return (
    ch === '(' ||
    ch === ')' ||
    ch === '#' ||
    ch === '?' ||
    ch === '%' ||
    ch === '<' ||
    ch === '>' ||
    ch === '[' ||
    ch === ']' ||
    ch === '"' ||
    ch === '`' ||
    ch === "'" ||
    ch === '\\'
  )
}

function encodeMarkdownTargetPath(relPath: string): string {
  return relPath
    .split('/')
    .map((segment) => {
      if (segment === '.' || segment === '..') return segment
      let out = ''
      for (const ch of segment) {
        out += isMarkdownUnsafeTargetChar(ch)
          ? `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
          : ch
      }
      return out
    })
    .join('/')
}

function escapeMarkdownLinkLabel(label: string): string {
  return label
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .replace(/([\\[\]])/g, '\\$1')
}

function unescapeMarkdownLinkLabel(rawLabel: string): string {
  let out = ''
  for (let i = 0; i < rawLabel.length; i += 1) {
    if (rawLabel[i] === '\\' && i + 1 < rawLabel.length) {
      out += rawLabel[i + 1]
      i += 1
    } else {
      out += rawLabel[i]
    }
  }
  return out
}

function basenameOfPath(filePath: string): string {
  const parts = filePath.split(/[\\/]+/).filter((seg) => seg !== '')
  return parts.at(-1) ?? filePath
}

function formatLineRangeSuffix(startLine?: number, endLine?: number): string {
  if (startLine === undefined) return ''
  if (endLine !== undefined && endLine !== startLine) {
    return `#L${startLine}-L${endLine}`
  }
  return `#L${startLine}`
}

export function normalizeWorkspaceFileReference(
  ref: WorkspaceFileReference,
): WorkspaceFileReference | null {
  const path = typeof ref.path === 'string' ? ref.path.trim() : ''
  if (path === '') return null

  const normalizedLabel =
    typeof ref.label === 'string' ? ref.label.replace(/[\r\n\t]+/g, ' ').trim() : ''
  const label = normalizedLabel !== '' ? normalizedLabel : undefined

  const startLine =
    typeof ref.startLine === 'number' && Number.isSafeInteger(ref.startLine) && ref.startLine > 0
      ? ref.startLine
      : undefined
  const endLine =
    startLine !== undefined &&
    typeof ref.endLine === 'number' &&
    Number.isSafeInteger(ref.endLine) &&
    ref.endLine >= startLine
      ? ref.endLine
      : undefined

  return {
    path,
    ...(label !== undefined ? { label } : {}),
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  }
}

function workspaceFileRefDedupeKey(
  ref: Pick<WorkspaceFileReference, 'path' | 'startLine' | 'endLine'>,
): string {
  return `${ref.path}${formatLineRangeSuffix(ref.startLine, ref.endLine)}`
}

export function workspaceFileRefDisplayLabel(
  ref: Pick<WorkspaceFileReference, 'path' | 'label' | 'startLine' | 'endLine'>,
): string {
  const base =
    typeof ref.label === 'string' && ref.label.trim() !== ''
      ? ref.label.trim()
      : basenameOfPath(ref.path)
  if (ref.startLine === undefined || TRAILING_LINE_SUFFIX_RE.test(base)) {
    return base
  }
  return `${base}${formatLineRangeSuffix(ref.startLine, ref.endLine)}`
}

export function mergeStandbyFileRefs(
  existing: ReadonlyArray<WorkspaceFileReference>,
  incoming: ReadonlyArray<WorkspaceFileReference>,
): { fileRefs: WorkspaceFileReference[]; changed: boolean } {
  const next: WorkspaceFileReference[] = []
  const seen = new Set<string>()
  for (const raw of existing) {
    const item = normalizeWorkspaceFileReference(raw)
    if (item === null) continue
    const key = workspaceFileRefDedupeKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    next.push(item)
  }

  let changed = false
  for (const raw of incoming) {
    const item = normalizeWorkspaceFileReference(raw)
    if (item === null) continue
    const key = workspaceFileRefDedupeKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    next.push(item)
    changed = true
  }

  return { fileRefs: next, changed }
}

export function formatWorkspaceFileRefMarkdown(ref: WorkspaceFileReference): string {
  const normalized = normalizeWorkspaceFileReference(ref)
  if (normalized === null) return ''
  const labelText = escapeMarkdownLinkLabel(normalized.label ?? basenameOfPath(normalized.path))
  const safeLabel = labelText !== '' ? labelText : escapeMarkdownLinkLabel(normalized.path)
  const target = `${encodeMarkdownTargetPath(normalized.path)}${formatLineRangeSuffix(normalized.startLine, normalized.endLine)}`
  return `[${safeLabel}](${target})`
}

/**
 * Serialize staged workspace file references into Markdown file links ahead of the user prompt.
 * When the prompt begins with a valid `/skill:<id>` command, keep `/skill:<id>` at index 0
 * so kernel skill expansion continues to recognize it.
 */
export function composeTextWithWorkspaceFileRefs(
  text: string,
  fileRefs: ReadonlyArray<WorkspaceFileReference>,
): string {
  const normalized = mergeStandbyFileRefs([], fileRefs).fileRefs
  if (normalized.length === 0) return text

  const linksLine = normalized.map((ref) => formatWorkspaceFileRefMarkdown(ref)).join(' ')
  const leadingSkill = parseLeadingSkillInvocation(text)
  if (leadingSkill.kind === 'match') {
    const skillPrefix = `/skill:${leadingSkill.skillId}`
    return leadingSkill.remainder === ''
      ? `${skillPrefix}\n${linksLine}`
      : `${skillPrefix}\n${linksLine}\n\n${leadingSkill.remainder}`
  }

  const trimmed = text.trim()
  return trimmed === '' ? linksLine : `${linksLine}\n\n${trimmed}`
}

interface RawMarkdownLink {
  rawLabel: string
  rawHref: string
}

function parseStandaloneLinksLine(line: string): RawMarkdownLink[] | null {
  const links: RawMarkdownLink[] = []
  let i = 0
  const len = line.length

  const skipSpaces = (): void => {
    while (i < len && (line[i] === ' ' || line[i] === '\t')) i += 1
  }

  skipSpaces()
  if (i >= len) return null

  while (i < len) {
    if (line[i] !== '[') return null
    i += 1
    const labelStart = i
    let bracketDepth = 1
    while (i < len && bracketDepth > 0) {
      const ch = line[i]
      if (ch === '\\' && i + 1 < len) {
        i += 2
        continue
      }
      if (ch === '[') {
        bracketDepth += 1
      } else if (ch === ']') {
        bracketDepth -= 1
        if (bracketDepth === 0) break
      }
      i += 1
    }
    if (bracketDepth !== 0) return null
    const rawLabel = line.slice(labelStart, i)
    if (rawLabel.trim() === '') return null
    i += 1 // consume ']'

    if (i >= len || line[i] !== '(') return null
    i += 1 // consume '('

    let rawHref = ''
    if (i < len && line[i] === '<') {
      i += 1
      const hrefStart = i
      while (i < len && line[i] !== '>') {
        if (line[i] === '\\' && i + 1 < len) {
          i += 2
          continue
        }
        if (line[i] === '<') return null
        i += 1
      }
      if (i >= len || line[i] !== '>') return null
      rawHref = line.slice(hrefStart, i)
      i += 1 // consume '>'
      skipSpaces()
      if (i >= len || line[i] !== ')') return null
      i += 1 // consume ')'
    } else {
      const hrefStart = i
      let parenDepth = 0
      while (i < len) {
        const ch = line[i]
        if (ch === '\\' && i + 1 < len) {
          i += 2
          continue
        }
        if (ch === ' ' || ch === '\t') return null
        if (ch === '(') {
          parenDepth += 1
        } else if (ch === ')') {
          if (parenDepth === 0) break
          parenDepth -= 1
        }
        i += 1
      }
      if (i >= len || line[i] !== ')') return null
      rawHref = line.slice(hrefStart, i)
      i += 1 // consume ')'
    }

    if (rawHref.trim() === '') return null
    links.push({ rawLabel, rawHref })
    skipSpaces()
  }

  return links.length > 0 ? links : null
}

/**
 * Extract consecutive leading lines consisting solely of resolvable workspace Markdown file links
 * `[label](href)` and return the parsed file references plus the remaining message body.
 * Unresolvable links (e.g. external https:// URLs) or mixed prose stop extraction immediately
 * so remaining content is preserved verbatim for regular Markdown rendering.
 */
export function parseLeadingWorkspaceFileRefs(
  text: string,
  resolveOpts: WorkspaceFileRefResolveOptions,
): LeadingWorkspaceFileRefsParseResult {
  if (text === '') return { fileRefs: [], remainder: '' }

  const fileRefs: ParsedLeadingFileRef[] = []
  let pos = 0
  let consumedEnd = 0

  while (pos < text.length) {
    const nlIdx = text.indexOf('\n', pos)
    const rawLineEnd = nlIdx === -1 ? text.length : nlIdx
    const nextPos = nlIdx === -1 ? text.length : nlIdx + 1
    const cleanLine =
      rawLineEnd > pos && text[rawLineEnd - 1] === '\r'
        ? text.slice(pos, rawLineEnd - 1)
        : text.slice(pos, rawLineEnd)

    if (cleanLine.trim() === '') {
      if (fileRefs.length > 0) {
        consumedEnd = nextPos
        break
      }
      pos = nextPos
      continue
    }

    const parsedLinks = parseStandaloneLinksLine(cleanLine)
    if (parsedLinks === null) break

    const resolvedLineRefs: ParsedLeadingFileRef[] = []
    let allResolved = true
    for (const link of parsedLinks) {
      const target = resolveWorkspaceFileRef(link.rawHref, resolveOpts)
      if (target === null) {
        allResolved = false
        break
      }
      const unescapedLabel = unescapeMarkdownLinkLabel(link.rawLabel).trim()
      resolvedLineRefs.push({
        label: unescapedLabel !== '' ? unescapedLabel : basenameOfPath(target.path),
        path: target.path,
        conversationId: target.conversationId,
        ...(target.startLine !== undefined ? { startLine: target.startLine } : {}),
        ...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
      })
    }

    if (!allResolved) break
    fileRefs.push(...resolvedLineRefs)
    consumedEnd = nextPos
    pos = nextPos
  }

  if (fileRefs.length === 0) {
    return { fileRefs: [], remainder: text }
  }

  const tail = text.slice(consumedEnd)
  return {
    fileRefs,
    remainder: tail.trim() === '' ? '' : tail.replace(/^(?:[ \t]*\r?\n)+/, ''),
  }
}
