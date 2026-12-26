import { createContext } from 'react'
import type { ZoomPanOffset } from '@helmx/ui'
import type { RightStageTabMode } from './right-stage-model.js'
import type { ActiveModal } from './types.js'

export const PreviewModeContext = createContext<RightStageTabMode | undefined>(undefined)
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
  anchor?: { selector: string; offset: number }
  scale: number
  offset: ZoomPanOffset
  time?: number
  archivePage?: string
  range?: { start: number; end?: number }
}

export function previewKey(doc: DocumentModal): string {
  return doc.kind === 'workspace-file'
    ? JSON.stringify([doc.conversationId, doc.path, doc.startLine, doc.endLine])
    : JSON.stringify([doc.conversationId, doc.artifactId])
}

export function previewSurfaceKey(doc: DocumentModal, modal: boolean): string {
  return `${modal ? 'modal' : 'surface'}:${previewKey(doc)}`
}

/** Transient view data only. Target identity and navigation remain in the URL store. */
export class PreviewMemory {
  origin: HTMLElement | null = null
  onPromote: (() => void) | undefined
  handingOff = false
  private readonly positions = new Map<string, PreviewPosition>()
  private readonly groups = new Map<string, readonly string[]>()
  private readonly transfers = new Map<string, PreviewPosition>()

  private remember<T>(map: Map<string, T>, key: string, value: T) {
    map.delete(key)
    if (map.size >= 32) map.delete(map.keys().next().value!)
    map.set(key, value)
  }

  prepare(doc: DocumentModal, request: FilePreviewRequest | ArtifactPreviewRequest) {
    const key = previewSurfaceKey(doc, request.mode === undefined)
    const siblings = 'siblings' in request ? request.siblings : undefined
    if (siblings && siblings.length > 1) this.remember(this.groups, key, siblings)
    else this.groups.delete(key)
    if (request.position) this.remember(this.transfers, key, request.position)
    else this.transfers.delete(key)
  }
  group(key: string) { return this.groups.get(key) }
  save(key: string, position: PreviewPosition) { this.remember(this.positions, key, position) }
  position(key: string) { return this.positions.get(key) }
  pending(key: string) { return this.transfers.get(key) }
  take(key: string) {
    const position = this.transfers.get(key)
    this.transfers.delete(key)
    return position
  }
  clear() {
    this.origin = null
    this.onPromote = undefined
    this.handingOff = false
    this.positions.clear()
    this.groups.clear()
    this.transfers.clear()
  }
}

export const PreviewHistoryContext = createContext<{
  back?: () => void
  forward?: () => void
}>({})
