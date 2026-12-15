/** Pure selection, line-location, authorization, formatting, and drag-data helpers for previews. */
import { CORE_WORKSPACE_REF_PROVIDER, type ContextReference } from '@helmx/protocol/browser'
import { HELMX_ARTIFACT_DRAG_MIME, HELMX_CONTEXT_REF_MIME, isArtifactLineageAuthorized, type DroppedArtifactDescriptor } from './composer-drag-drop.js'
import { isOutsideCwdPath } from './workspace-file-url.js'

export { HELMX_ARTIFACT_DRAG_MIME, HELMX_CONTEXT_REF_MIME, isArtifactLineageAuthorized }
export interface PreviewSelectionSnapshot { readonly text: string; readonly startLine?: number; readonly endLine?: number }
export interface PreviewLineRange { readonly start: number; readonly end?: number }
export type ArtifactDragPayload = DroppedArtifactDescriptor

function readDataLine(node: Node | null, root: HTMLElement): number | undefined {
  const el = node === null ? null : node instanceof Element ? node : node.parentElement
  const lineEl = el?.closest('[data-line]')
  if (!lineEl || !root.contains(lineEl)) return undefined
  const raw = lineEl.getAttribute('data-line')
  if (!raw || !/^\d+$/.test(raw)) return undefined
  const line = Number(raw)
  return Number.isSafeInteger(line) && line > 0 ? line : undefined
}

export function extractPreviewSelection(container: HTMLElement | null): PreviewSelectionSnapshot | null {
  if (container === null) return null
  const sel = container.ownerDocument.getSelection?.() ?? (typeof window !== 'undefined' ? window.getSelection?.() : null)
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return null
  const text = sel.toString().trim()
  if (text === '') return null
  const a = readDataLine(range.startContainer, container)
  const b = readDataLine(range.endContainer, container)
  if (a !== undefined && b !== undefined) {
    const startLine = Math.min(a, b), endLine = Math.max(a, b)
    return { text, startLine, ...(endLine > startLine ? { endLine } : {}) }
  }
  const single = a ?? b
  return single !== undefined ? { text, startLine: single } : { text }
}

export function computeClickedLineRange(current: PreviewLineRange | undefined, clickedLine: number, shiftKey: boolean): PreviewLineRange | null {
  if (!Number.isSafeInteger(clickedLine) || clickedLine <= 0) return null
  if (shiftKey && current !== undefined) {
    const start = Math.min(current.start, clickedLine), end = Math.max(current.start, clickedLine)
    return end > start ? { start, end } : { start }
  }
  return current !== undefined && current.start === clickedLine && current.end === undefined ? null : { start: clickedLine }
}

export function formatPreviewLineSuffix(startLine?: number, endLine?: number): string {
  if (startLine === undefined || !Number.isSafeInteger(startLine) || startLine <= 0) return ''
  return endLine !== undefined && Number.isSafeInteger(endLine) && endLine > startLine ? `#L${startLine}-L${endLine}` : `#L${startLine}`
}

export function formatPreviewDisplayRange(startLine?: number, endLine?: number): string {
  if (startLine === undefined || !Number.isSafeInteger(startLine) || startLine <= 0) return ''
  return endLine !== undefined && Number.isSafeInteger(endLine) && endLine > startLine ? `:${startLine}-${endLine}` : `:${startLine}`
}

function longestBacktickRun(text: string): number {
  let max = 0, cur = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '`') { if (++cur > max) max = cur } else cur = 0
  }
  return max
}

export function formatPreviewSelectionPrompt(input: {
  title: string; text: string; startLine?: number; endLine?: number; language?: string; isCode?: boolean
}): string {
  const cleanTitle = input.title.trim()
  const header = cleanTitle !== '' ? `\`${cleanTitle}${formatPreviewDisplayRange(input.startLine, input.endLine)}\`` : ''
  const body = input.text.trim()
  if (body === '') return header !== '' ? `${header}\n\n` : ''
  if (input.isCode === true) {
    const fence = '`'.repeat(Math.max(3, longestBacktickRun(body) + 1))
    const lang = input.language?.trim() ?? ''
    const block = `${fence}${lang}\n${body}\n${fence}`
    return header !== '' ? `${header}\n${block}\n\n` : `${block}\n\n`
  }
  const quoted = body.split(/\r?\n/).map((l) => (l === '' ? '>' : `> ${l}`)).join('\n')
  return header !== '' ? `${header}\n${quoted}\n\n` : `${quoted}\n\n`
}

export function buildAuthorizedWorkspaceReference(input: {
  path: string; insideCwd: boolean; startLine?: number; endLine?: number
}): ContextReference | null {
  const cleanPath = input.path.trim()
  if (!input.insideCwd || cleanPath === '' || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(cleanPath) || isOutsideCwdPath(cleanPath)) return null
  const sep = Math.max(cleanPath.lastIndexOf('/'), cleanPath.lastIndexOf('\\'))
  const basename = sep === -1 ? cleanPath : cleanPath.slice(sep + 1)
  return {
    provider: CORE_WORKSPACE_REF_PROVIDER,
    id: `${cleanPath}${formatPreviewLineSuffix(input.startLine, input.endLine)}`,
    label: `${basename}${formatPreviewDisplayRange(input.startLine, input.endLine)}`,
    hint: cleanPath,
    icon: 'file-text',
  }
}

export const buildOutsideWorkspacePathReference = (path: string, startLine?: number, endLine?: number): string =>
  `\`${path.trim()}${formatPreviewDisplayRange(startLine, endLine)}\` `

export function buildArtifactTextReference(artifactId: string, name: string): string {
  const cleanName = name.trim()
  return cleanName !== '' && cleanName !== artifactId ? `\`artifact:${artifactId}\` (${cleanName}) ` : `\`artifact:${artifactId}\` `
}

function writeDrag(dt: DataTransfer | null | undefined, mime: string, payload: unknown, plainText: string): void {
  if (!dt) return
  try { dt.effectAllowed = 'copy'; dt.setData(mime, JSON.stringify(payload)); dt.setData('text/plain', plainText) } catch { /* synthetic DT */ }
}

export const writeContextRefDragData = (dt: DataTransfer | null | undefined, ref: ContextReference, fallbackText?: string): void =>
  writeDrag(dt, HELMX_CONTEXT_REF_MIME, ref, fallbackText ?? ref.id)

export const writeArtifactDragData = (dt: DataTransfer | null | undefined, artifact: ArtifactDragPayload): void =>
  writeDrag(dt, HELMX_ARTIFACT_DRAG_MIME, artifact, buildArtifactTextReference(artifact.artifactId, artifact.name).trim())
