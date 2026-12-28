import { createContext } from 'react'
import type { ZoomPanOffset } from '@helmx/ui'
import { parseMarkdownViewport, type MarkdownViewport } from '@helmx/plugin-client'
import type { RightStageTabMode } from './right-stage-model.js'
import type { ActiveModal } from './types.js'

export const PreviewModeContext = createContext<RightStageTabMode | undefined>(undefined)
export const PreviewOwnerContext = createContext<string | undefined>(undefined)
export type PreviewModifiers = Pick<MouseEvent, 'shiftKey' | 'ctrlKey' | 'metaKey'> & { currentTarget?: EventTarget | null }
export interface PreviewOpenIntent {
  mode?: RightStageTabMode
  source?: HTMLElement
  onPromote?: () => void
  position?: PreviewPosition
}

export function previewIntent(event?: PreviewModifiers, defaultMode?: RightStageTabMode): PreviewOpenIntent {
  const mode = event?.shiftKey || event?.ctrlKey || event?.metaKey ? 'pinned' : defaultMode
  const source = event?.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  return { ...(mode ? { mode } : {}), ...(source ? { source } : {}) }
}

export interface FilePreviewRequest extends PreviewOpenIntent {
  conversationId: number
  path: string
  startLine?: number
  endLine?: number
}

export type DocumentModal = Extract<ActiveModal, { kind: 'artifact-preview' | 'workspace-file' }>
export function isDocumentModal(modal: ActiveModal): modal is DocumentModal {
  return modal?.kind === 'artifact-preview' || modal?.kind === 'workspace-file'
}

export interface ArtifactPreviewRequest extends PreviewOpenIntent {
  artifactId: string
  conversationId?: number
  siblings?: readonly string[]
}

export interface PreviewPosition {
  view: 'source' | 'rich'
  wrapped: boolean
  top: number
  left: number
  viewport?: MarkdownViewport
  matchSourceLine?: boolean
  scale: number
  offset: ZoomPanOffset
  time?: number
  archivePage?: string
  range?: { start: number; end?: number }
}

export function parsePreviewPosition(raw: unknown): PreviewPosition | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const { view, wrapped, top, left, scale, offset, viewport, time, archivePage, range } = raw as Partial<PreviewPosition>
  if ((view !== 'rich' && view !== 'source') || typeof wrapped !== 'boolean' || !finite(top) || !finite(left) ||
      !finite(scale) || scale <= 0 || !offset || !finite(offset.x) || !finite(offset.y)) return undefined
  const validRange = range && Number.isSafeInteger(range.start) && range.start > 0 &&
    (range.end === undefined || (Number.isSafeInteger(range.end) && range.end >= range.start))
  return { view, wrapped, top, left, scale, offset, viewport: parseMarkdownViewport(viewport), range: validRange ? range : undefined,
    time: finite(time) && time >= 0 ? time : undefined, archivePage: typeof archivePage === 'string' ? archivePage : undefined }
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

type PreviewNavigation = { position: PreviewPosition } | { line: number }

export function previewKey(doc: DocumentModal): string {
  return doc.kind === 'workspace-file'
    ? JSON.stringify([doc.conversationId, doc.path, doc.startLine, doc.endLine])
    : JSON.stringify([doc.conversationId, doc.artifactId])
}

export function previewSurfaceKey(doc: DocumentModal, owner?: string): string {
  return JSON.stringify([owner ?? null, previewKey(doc)])
}

/** Transient view data only. Target identity and navigation remain in the URL store. */
export class PreviewMemory {
  origin: HTMLElement | null = null
  onPromote: (() => void) | undefined
  handingOff = false
  private readonly groups = new Map<string, readonly string[]>()
  private readonly requests = new Map<string, PreviewNavigation>()
  private readonly listeners = new Set<() => void>()

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish() { for (const listener of this.listeners) listener() }

  private remember<T>(map: Map<string, T>, key: string, value: T) {
    map.delete(key)
    if (map.size >= 32) map.delete(map.keys().next().value!)
    map.set(key, value)
  }

  prepare(doc: DocumentModal, request: FilePreviewRequest | ArtifactPreviewRequest, owner?: string) {
    const key = previewSurfaceKey(doc, owner)
    const siblings = 'siblings' in request ? request.siblings : undefined
    if (siblings && siblings.length > 1) this.remember(this.groups, key, siblings)
    else this.groups.delete(key)
    if (request.position) this.remember(this.requests, key, { position: request.position })
    else if (doc.kind === 'workspace-file' && doc.startLine !== undefined) this.remember(this.requests, key, { line: doc.startLine })
    else this.requests.delete(key)
    this.publish()
  }
  group(key: string) { return this.groups.get(key) }
  locate(doc: DocumentModal, owner?: string) {
    if (doc.kind !== 'workspace-file' || doc.startLine === undefined) return
    this.remember(this.requests, previewSurfaceKey(doc, owner), { line: doc.startLine })
    this.publish()
  }
  pending(key: string) { return this.requests.get(key) }
  take(key: string) {
    const request = this.requests.get(key)
    if (this.requests.delete(key)) this.publish()
    return request
  }
  clear() {
    this.origin = null
    this.onPromote = undefined
    this.handingOff = false
    this.groups.clear()
    this.requests.clear()
    this.publish()
  }
}

export const PreviewHistoryContext = createContext<{
  back?: () => void
  forward?: () => void
}>({})
