import { createContext } from 'react'
import { isElementVisibleInDocument, type ZoomPanOffset } from '@helmx/ui'
import { parseMarkdownViewport, type MarkdownViewport } from '@helmx/plugin-client'
import { rightStageFrameKey, type RightStageTabMode } from './right-stage-model.js'
import type { WorkspaceFileFetchResult } from './api.js'
import type { DocumentTarget, FocusedPanel } from './types.js'
import { collectVisibleFocusRegions } from '../shell/shortcuts-model.js'

export const PreviewModeContext = createContext<RightStageTabMode | undefined>(undefined)
export const PreviewOwnerContext = createContext<string | undefined>(undefined)
export type PreviewModifiers = Pick<MouseEvent, 'shiftKey' | 'ctrlKey' | 'metaKey'> & { currentTarget?: EventTarget | null }

export function returnPreviewFocus(event: Event, origin?: HTMLElement | null, destination?: FocusedPanel) {
  const active = document.activeElement
  if (destination || active?.closest('.composer-textarea')) event.preventDefault()
  if (active && active !== document.body && isElementVisibleInDocument(active, { checkInert: true })) return
  const target = destination ? collectVisibleFocusRegions().find(region => region.kind === destination)?.element : origin
  if (target && isElementVisibleInDocument(target, { checkInert: true, checkVisibilityStyle: true })) {
    event.preventDefault()
    target.focus({ preventScroll: true })
  }
}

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

export type FilePreviewRequest = PreviewOpenIntent & Omit<Extract<DocumentTarget, { kind: 'file' }>, 'kind'>
export type ArtifactPreviewRequest = PreviewOpenIntent & Omit<Extract<DocumentTarget, { kind: 'artifact' }>, 'kind'> & {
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

export function previewKey(doc: DocumentTarget): string {
  const key = rightStageFrameKey(doc)
  return JSON.stringify(doc.kind === 'file' ? [key, doc.startLine, doc.endLine, doc.binding, doc.expectedRevision] : [key, doc.conversationId])
}

export function previewSurfaceKey(doc: DocumentTarget, owner?: string): string {
  return JSON.stringify([owner ?? null, previewKey(doc)])
}

/** Transient view data only. Target identity and navigation remain in the URL store. */
export class PreviewMemory {
  verifying?: AbortController
  verified?: { key: string; scope: string; result?: WorkspaceFileFetchResult }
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

  prepare(doc: DocumentTarget, request: FilePreviewRequest | ArtifactPreviewRequest, owner?: string) {
    this.verifying?.abort()
    const key = previewSurfaceKey(doc, owner)
    if (this.verified?.key !== key) this.verified = undefined
    const siblings = 'siblings' in request ? request.siblings : undefined
    if (siblings && siblings.length > 1) this.remember(this.groups, key, siblings)
    else this.groups.delete(key)
    if (request.position) this.remember(this.requests, key, { position: request.position })
    else if (doc.kind === 'file' && doc.startLine !== undefined) this.remember(this.requests, key, { line: doc.startLine })
    else this.requests.delete(key)
    this.publish()
  }
  group(key: string) { return this.groups.get(key) }
  locate(doc: DocumentTarget, owner?: string) {
    if (doc.kind !== 'file' || doc.startLine === undefined) return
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
    this.verifying?.abort()
    this.verified = undefined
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
