import { createContext, isValidElement, useContext, useSyncExternalStore, type ReactNode } from 'react'

import { WINDOW_DIMENSIONS, type WindowRect } from './modal-window-geometry.js'

export type ModalWindowMode = 'modal' | 'fullscreen' | 'docked' | 'minimized' | 'floating'
export type ModalWindowRestoreMode = Exclude<ModalWindowMode, 'minimized'>

export const DEFAULT_MODAL_DOCK_RATIO = 0.42
export const MIN_MODAL_DOCK_RATIO = 0.24
export const MAX_MODAL_DOCK_RATIO = 0.66
export const MODAL_DOCK_RATIO_STEP = 0.04

export function clampModalDockRatio(raw: number): number {
  if (!Number.isFinite(raw)) return DEFAULT_MODAL_DOCK_RATIO
  return Math.round(Math.min(MAX_MODAL_DOCK_RATIO, Math.max(MIN_MODAL_DOCK_RATIO, raw)) * 10_000) / 10_000
}

export function stepModalDockRatio(current: number, delta: number): number {
  return clampModalDockRatio(current + delta)
}

export function formatModalDockWidthCss(ratio: number): string {
  return `clamp(340px, ${(clampModalDockRatio(ratio) * 100).toFixed(2)}vw, calc(100vw - 320px))`
}

export function extractModalWindowTitleText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string') return node.trim()
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractModalWindowTitleText).filter(Boolean).join(' ').trim()
  if (isValidElement<{ children?: ReactNode; title?: unknown }>(node)) {
    const childText = extractModalWindowTitleText(node.props.children)
    if (childText !== '') return childText
    if (typeof node.props.title === 'string') return node.props.title.trim()
  }
  return ''
}

export interface ModalWindowMeta {
  title: ReactNode
  titleText: string
  statusTone?: import('./status-light-model.js').StatusLightTone
  icon?: string | ReactNode
  closeDisabled?: boolean
  allowDock?: boolean
  allowMinimize?: boolean
  windowSize?: keyof typeof WINDOW_DIMENSIONS
  onClose: () => void
}

export interface ModalWindowEntry {
  readonly id: string
  readonly title: ReactNode
  readonly titleText: string
  readonly statusTone?: import('./status-light-model.js').StatusLightTone
  readonly icon?: string | ReactNode
  readonly closeDisabled: boolean
  readonly mode: ModalWindowMode
  readonly restoreMode: ModalWindowRestoreMode
  readonly canFloat: boolean
  readonly floatingRect?: WindowRect
  readonly floatingSize: Pick<WindowRect, 'width' | 'height'>
  readonly floatingMaximized: boolean
  readonly close: () => void
}

export interface ModalWindowSnapshot {
  readonly entries: ReadonlyArray<ModalWindowEntry>
  readonly minimizedEntries: ReadonlyArray<ModalWindowEntry>
  readonly dockedEntry: ModalWindowEntry | null
  readonly canDock: boolean
  readonly floatingWindowsHidden: boolean
  readonly dockRatio: number
  readonly resizingDock: boolean
}

interface InternalWindowRecord {
  id: string
  meta: ModalWindowMeta
  mode: ModalWindowMode
  restoreMode: ModalWindowRestoreMode
  floatingRect?: WindowRect
  floatingMaximized: boolean
}

export interface ModalWindowRegistryOptions {
  canDock?: boolean
  initialDockRatio?: number
  onDockActivate?: () => void
  onDockRatioCommit?: (ratio: number) => void
}

export class ModalWindowRegistry {
  private readonly records = new Map<string, InternalWindowRecord>()
  private readonly listeners = new Set<() => void>()
  private canDock: boolean
  private dockRatio: number
  private resizingDock = false
  private floatingWindowsHidden = false
  private onDockActivate: (() => void) | undefined
  private onDockRatioCommit: ((ratio: number) => void) | undefined
  private snapshotCache: ModalWindowSnapshot
  private shelfPointerDown: Event | null = null

  constructor(options: ModalWindowRegistryOptions = {}) {
    this.canDock = options.canDock ?? true
    this.dockRatio = clampModalDockRatio(options.initialDockRatio ?? DEFAULT_MODAL_DOCK_RATIO)
    this.onDockActivate = options.onDockActivate
    this.onDockRatioCommit = options.onDockRatioCommit
    this.snapshotCache = this.buildSnapshot()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): ModalWindowSnapshot => this.snapshotCache

  setCallbacks(callbacks: { onDockActivate?: () => void; onDockRatioCommit?: (ratio: number) => void }): void {
    this.onDockActivate = callbacks.onDockActivate
    this.onDockRatioCommit = callbacks.onDockRatioCommit
  }

  setCanDock(next: boolean): void {
    if (this.canDock === next) return
    this.canDock = next
    if (!next) {
      for (const rec of this.records.values()) {
        if (rec.mode === 'floating') this.minimize(rec)
      }
    }
    this.commit()
  }

  setFloatingWindowsHidden(hidden: boolean): void {
    if (this.floatingWindowsHidden === hidden) return
    this.floatingWindowsHidden = hidden
    this.commit()
  }

  setDockRatio = (next: number): void => {
    const clamped = clampModalDockRatio(next)
    if (this.dockRatio === clamped) return
    this.dockRatio = clamped
    this.commit()
  }

  commitDockRatio = (next: number): void => {
    const clamped = clampModalDockRatio(next)
    const changed = this.dockRatio !== clamped
    this.dockRatio = clamped
    if (changed) this.commit()
    this.onDockRatioCommit?.(clamped)
  }

  setResizingDock = (resizing: boolean): void => {
    if (this.resizingDock === resizing) return
    this.resizingDock = resizing
    this.commit()
  }

  /** Native `pointerdown` last seen on the shelf; matches deferred Radix `pointerDownOutside` by identity. */
  noteShelfPointerDown = (event: Event): void => { this.shelfPointerDown = event }
  isShelfPointerDown = (event: Event): boolean => this.shelfPointerDown === event

  register(
    id: string,
    meta: ModalWindowMeta,
    initialMode: ModalWindowMode = 'modal',
    initialRestoreMode?: ModalWindowRestoreMode,
  ): void {
    if (this.records.has(id)) {
      this.updateMeta(id, meta)
      return
    }
    const mode = this.canEnter(initialMode, meta) ? initialMode : 'modal'
    const requestedRestore = initialRestoreMode ?? (mode === 'minimized' ? 'modal' : mode)
    const restoreMode = this.allowedByWindow(requestedRestore, meta) ? requestedRestore : 'modal'
    const enteredDock = mode === 'docked'
    this.demoteConflict(id, mode)
    this.records.set(id, { id, meta, mode, restoreMode, floatingMaximized: false })
    this.commit()
    if (enteredDock && this.canDock) this.onDockActivate?.()
  }

  updateMeta(id: string, meta: ModalWindowMeta): void {
    const rec = this.records.get(id)
    if (!rec) return
    const prev = rec.meta
    const prevIconStr = typeof prev.icon === 'string' ? prev.icon : null
    const nextIconStr = typeof meta.icon === 'string' ? meta.icon : null
    const iconChanged =
      prevIconStr !== null || nextIconStr !== null ? prevIconStr !== nextIconStr : Boolean(prev.icon) !== Boolean(meta.icon)
    const changed =
      prev.titleText !== meta.titleText || prev.statusTone !== meta.statusTone || iconChanged || prev.closeDisabled !== meta.closeDisabled ||
      prev.allowMinimize !== meta.allowMinimize || prev.windowSize !== meta.windowSize
    rec.meta = meta
    const invalidMode = !this.allowedByWindow(rec.mode, meta)
    const invalidRestore = !this.allowedByWindow(rec.restoreMode, meta)
    if (invalidRestore) {
      rec.restoreMode = 'modal'
    }
    if (invalidMode) {
      this.setMode(id, 'modal')
    } else if (changed || invalidRestore) this.commit()
  }

  unregister(id: string): void {
    if (!this.records.delete(id)) return
    this.commit()
  }

  getEntry(id: string): ModalWindowEntry | undefined {
    return this.snapshotCache.entries.find((e) => e.id === id)
  }

  setMode = (id: string, nextMode: ModalWindowMode): void => {
    const rec = this.records.get(id)
    if (!rec || rec.mode === nextMode || !this.canEnter(nextMode, rec.meta)) return
    this.demoteConflict(id, nextMode)
    if (nextMode === 'minimized') this.minimize(rec)
    else {
      rec.mode = nextMode
      rec.restoreMode = nextMode
    }
    this.commit()
    if (nextMode === 'docked' && this.canDock) this.onDockActivate?.()
  }

  restore = (id: string): void => {
    const rec = this.records.get(id)
    if (!rec) return
    const canRestore = this.canEnter(rec.restoreMode, rec.meta) && (rec.restoreMode !== 'docked' || this.canDock)
    this.setMode(id, canRestore ? rec.restoreMode : 'modal')
  }

  moveFloating = (id: string, rect: WindowRect): void => {
    const rec = this.records.get(id)
    if (!rec || !this.canEnter('floating', rec.meta)) return
    rec.floatingRect = rect
    rec.floatingMaximized = false
    if (rec.mode === 'floating') this.commit()
    else this.setMode(id, 'floating')
  }

  setFloatingMaximized = (id: string, maximized: boolean): void => {
    const rec = this.records.get(id)
    if (rec?.mode !== 'floating' || rec.floatingMaximized === maximized) return
    rec.floatingMaximized = maximized
    this.commit()
  }

  private allowedByWindow(mode: ModalWindowMode, meta: ModalWindowMeta): boolean {
    switch (mode) {
      case 'docked': return meta.allowDock !== false
      case 'floating':
      case 'minimized': return meta.allowMinimize !== false
      default: return true
    }
  }

  private canEnter(mode: ModalWindowMode, meta: ModalWindowMeta): boolean {
    return this.allowedByWindow(mode, meta) && (this.canDock || mode !== 'floating')
  }

  private minimize(rec: InternalWindowRecord): void {
    if (rec.mode === 'minimized') return
    rec.restoreMode = rec.mode
    rec.mode = 'minimized'
  }

  private demoteConflict(incomingId: string, mode: ModalWindowMode): void {
    if (mode !== 'docked' && mode !== 'floating') return
    for (const other of this.records.values()) {
      if (other.id !== incomingId && other.mode === mode) this.minimize(other)
    }
  }

  private buildSnapshot(): ModalWindowSnapshot {
    const entries: ModalWindowEntry[] = []
    const minimizedEntries: ModalWindowEntry[] = []
    let dockedEntry: ModalWindowEntry | null = null
    for (const rec of this.records.values()) {
      const entry: ModalWindowEntry = {
        id: rec.id,
        title: rec.meta.title,
        titleText: rec.meta.titleText,
        statusTone: rec.meta.statusTone,
        icon: rec.meta.icon,
        closeDisabled: rec.meta.closeDisabled === true,
        mode: rec.mode,
        restoreMode: rec.restoreMode,
        canFloat: this.canEnter('floating', rec.meta),
        floatingRect: rec.floatingRect,
        floatingSize: WINDOW_DIMENSIONS[rec.meta.windowSize ?? 'md'],
        floatingMaximized: rec.floatingMaximized,
        close: () => { if (rec.meta.closeDisabled !== true) rec.meta.onClose() },
      }
      entries.push(entry)
      if (entry.mode === 'minimized') minimizedEntries.push(entry)
      else if (entry.mode === 'docked') dockedEntry = entry
    }
    return {
      entries,
      minimizedEntries,
      dockedEntry,
      canDock: this.canDock,
      floatingWindowsHidden: this.floatingWindowsHidden,
      dockRatio: this.dockRatio,
      resizingDock: this.resizingDock,
    }
  }

  private commit(): void {
    this.snapshotCache = this.buildSnapshot()
    for (const listener of this.listeners) listener()
  }
}

const EMPTY_SERVER_SNAPSHOT: ModalWindowSnapshot = {
  entries: [],
  minimizedEntries: [],
  dockedEntry: null,
  canDock: false,
  floatingWindowsHidden: false,
  dockRatio: DEFAULT_MODAL_DOCK_RATIO,
  resizingDock: false,
}

const NOOP_UNSUBSCRIBE = (): void => {}
const GET_EMPTY = (): ModalWindowSnapshot => EMPTY_SERVER_SNAPSHOT

export const ModalWindowManagerContext = createContext<ModalWindowRegistry | null>(null)
export const useModalWindowRegistry = (): ModalWindowRegistry | null => useContext(ModalWindowManagerContext)

export function useModalWindowSnapshot(): ModalWindowSnapshot {
  const registry = useContext(ModalWindowManagerContext)
  return useSyncExternalStore(
    registry !== null ? registry.subscribe : () => NOOP_UNSUBSCRIBE,
    registry !== null ? registry.getSnapshot : GET_EMPTY,
    GET_EMPTY,
  )
}

export function useHasDockedModalWindow(): boolean {
  const snap = useModalWindowSnapshot()
  return snap.canDock && snap.dockedEntry !== null
}
