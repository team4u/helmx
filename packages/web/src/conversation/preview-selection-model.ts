/**
 * Pure selection, line-location, authorization, formatting, and drag-data helpers
 * shared by `PreviewShell`, `WorkspaceFileSurface`, `ArtifactPreviewSurface`,
 * `WorkbenchView`, and `FilePreviewBody` (zero React component exports; Fast Refresh safe).
 */
import {
  CORE_WORKSPACE_REF_PROVIDER,
  type ContextReference,
} from '@helmx/protocol/browser'
import {
  HELMX_ARTIFACT_DRAG_MIME,
  HELMX_CONTEXT_REF_MIME,
  isArtifactLineageAuthorized,
  type DroppedArtifactDescriptor,
} from './composer-drag-drop.js'
import { isOutsideCwdPath } from './workspace-file-url.js'

export {
  HELMX_ARTIFACT_DRAG_MIME,
  HELMX_CONTEXT_REF_MIME,
  isArtifactLineageAuthorized,
}

export interface PreviewSelectionSnapshot {
  readonly text: string
  readonly startLine?: number
  readonly endLine?: number
}

export interface PreviewLineRange {
  readonly start: number
  readonly end?: number
}

export type ArtifactDragPayload = DroppedArtifactDescriptor

function elementOfSelectionNode(node: Node | null): Element | null {
  if (node === null) return null
  if (node instanceof Element) return node
  return node.parentElement
}

function readDataLine(node: Node | null, root: HTMLElement): number | undefined {
  const el = elementOfSelectionNode(node)
  const lineEl = el?.closest('[data-line]')
  if (lineEl === null || lineEl === undefined || !root.contains(lineEl)) return undefined
  const raw = lineEl.getAttribute('data-line')
  if (raw === null || !/^\d+$/.test(raw)) return undefined
  const line = Number(raw)
  return Number.isSafeInteger(line) && line > 0 ? line : undefined
}

/**
 * Extract the active non-empty text selection inside `container`, along with
 * any 1-based `[data-line]` range when selecting within line-numbered code.
 */
export function extractPreviewSelection(container: HTMLElement | null): PreviewSelectionSnapshot | null {
  if (container === null) return null
  const sel = container.ownerDocument.getSelection?.() ?? (typeof window !== 'undefined' ? window.getSelection?.() : null)
  if (sel === null || sel === undefined || sel.isCollapsed || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
    return null
  }
  const text = sel.toString().trim()
  if (text === '') return null

  const a = readDataLine(range.startContainer, container)
  const b = readDataLine(range.endContainer, container)
  if (a !== undefined && b !== undefined) {
    const startLine = Math.min(a, b)
    const endLine = Math.max(a, b)
    return {
      text,
      startLine,
      ...(endLine > startLine ? { endLine } : {}),
    }
  }
  const single = a ?? b
  return single !== undefined ? { text, startLine: single } : { text }
}

/** Update a selected line range when clicking a `[data-line]` row (Shift extends range). */
export function computeClickedLineRange(
  current: PreviewLineRange | undefined,
  clickedLine: number,
  shiftKey: boolean,
): PreviewLineRange | null {
  if (!Number.isSafeInteger(clickedLine) || clickedLine <= 0) return null
  if (shiftKey && current !== undefined) {
    const start = Math.min(current.start, clickedLine)
    const end = Math.max(current.start, clickedLine)
    return end > start ? { start, end } : { start }
  }
  if (current !== undefined && current.start === clickedLine && current.end === undefined) {
    return null
  }
  return { start: clickedLine }
}

export function formatPreviewLineSuffix(startLine?: number, endLine?: number): string {
  if (startLine === undefined || !Number.isSafeInteger(startLine) || startLine <= 0) return ''
  if (endLine !== undefined && Number.isSafeInteger(endLine) && endLine > startLine) {
    return `#L${startLine}-L${endLine}`
  }
  return `#L${startLine}`
}

export function formatPreviewDisplayRange(startLine?: number, endLine?: number): string {
  if (startLine === undefined || !Number.isSafeInteger(startLine) || startLine <= 0) return ''
  if (endLine !== undefined && Number.isSafeInteger(endLine) && endLine > startLine) {
    return `:${startLine}-${endLine}`
  }
  return `:${startLine}`
}

function longestBacktickRun(text: string): number {
  let max = 0
  let cur = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '`') {
      cur += 1
      if (cur > max) max = cur
    } else {
      cur = 0
    }
  }
  return max
}

/** Format a preview selection into a clean Markdown quote/code prompt ready for user follow-up. */
export function formatPreviewSelectionPrompt(input: {
  title: string
  text: string
  startLine?: number
  endLine?: number
  language?: string
  isCode?: boolean
}): string {
  const cleanTitle = input.title.trim()
  const range = formatPreviewDisplayRange(input.startLine, input.endLine)
  const header = cleanTitle !== '' ? `\`${cleanTitle}${range}\`` : ''
  const body = input.text.trim()
  if (body === '') return header !== '' ? `${header}\n\n` : ''

  if (input.isCode === true) {
    const fence = '`'.repeat(Math.max(3, longestBacktickRun(body) + 1))
    const lang = input.language !== undefined && input.language.trim() !== '' ? input.language.trim() : ''
    const block = `${fence}${lang}\n${body}\n${fence}`
    return header !== '' ? `${header}\n${block}\n\n` : `${block}\n\n`
  }

  const quoted = body
    .split(/\r?\n/)
    .map((line) => (line === '' ? '>' : `> ${line}`))
    .join('\n')
  return header !== '' ? `${header}\n${quoted}\n\n` : `${quoted}\n\n`
}

/**
 * Build an authorized `core:workspace` `ContextReference` for a workspace file.
 * Returns `null` when the path is outside the conversation's `cwd` so callers never
 * submit an unauthorized reference that the kernel workspace reader rejects.
 */
export function buildAuthorizedWorkspaceReference(input: {
  path: string
  insideCwd: boolean
  startLine?: number
  endLine?: number
}): ContextReference | null {
  const cleanPath = input.path.trim()
  const hasParentTraversal =
    cleanPath === '..' ||
    cleanPath.startsWith('../') ||
    cleanPath.startsWith('..\\') ||
    /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(cleanPath)
  if (!input.insideCwd || cleanPath === '' || hasParentTraversal || isOutsideCwdPath(cleanPath)) {
    return null
  }
  const sep = Math.max(cleanPath.lastIndexOf('/'), cleanPath.lastIndexOf('\\'))
  const basename = sep === -1 ? cleanPath : cleanPath.slice(sep + 1)
  const rangeSuffix = formatPreviewDisplayRange(input.startLine, input.endLine)
  const idSuffix = formatPreviewLineSuffix(input.startLine, input.endLine)
  return {
    provider: CORE_WORKSPACE_REF_PROVIDER,
    id: `${cleanPath}${idSuffix}`,
    label: `${basename}${rangeSuffix}`,
    hint: cleanPath,
    icon: 'file-text',
  }
}

export function buildOutsideWorkspacePathReference(path: string, startLine?: number, endLine?: number): string {
  return `\`${path.trim()}${formatPreviewDisplayRange(startLine, endLine)}\` `
}

export function buildArtifactTextReference(artifactId: string, name: string): string {
  const cleanName = name.trim()
  return cleanName !== '' && cleanName !== artifactId
    ? `\`artifact:${artifactId}\` (${cleanName}) `
    : `\`artifact:${artifactId}\` `
}

export function writeContextRefDragData(
  dt: DataTransfer | null | undefined,
  ref: ContextReference,
  fallbackText?: string,
): void {
  if (dt === null || dt === undefined) return
  try {
    dt.effectAllowed = 'copy'
    dt.setData(HELMX_CONTEXT_REF_MIME, JSON.stringify(ref))
    dt.setData('text/plain', fallbackText ?? ref.id)
  } catch {
    /* ignore synthetic DataTransfer write failures */
  }
}

export function writeArtifactDragData(
  dt: DataTransfer | null | undefined,
  artifact: ArtifactDragPayload,
): void {
  if (dt === null || dt === undefined) return
  try {
    dt.effectAllowed = 'copy'
    dt.setData(HELMX_ARTIFACT_DRAG_MIME, JSON.stringify(artifact))
    dt.setData('text/plain', buildArtifactTextReference(artifact.artifactId, artifact.name).trim())
  } catch {
    /* ignore synthetic DataTransfer write failures */
  }
}
