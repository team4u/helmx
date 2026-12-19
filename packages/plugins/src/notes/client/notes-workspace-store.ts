/**
 * Cohesive external store controller for `NotesLibraryScreen` (`builtin:notes`).
 * Replaces the 5-hook prop-bag & 25-ref architecture with a single state machine
 * subscribed via `useSyncExternalStore` — zero stale closures, unified tab/session
 * migration, serialized CAS autosave, IME-safe live sync, and folder/vault CRUD.
 */
import type { MouseEvent } from 'react'
import type {
  ContextReference,
  ConversationSummary,
  HelmxLocale,
  PluginClientContext,
} from '@helmx/protocol/browser'
import {
  activateTab,
  closeAllClosableTabs,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  copyToClipboard,
  openTab,
  pinTab,
  pruneTabs,
  reorderTab,
  resolveLocalizedText,
  updateTabMeta,
  type TabStripState,
} from '@helmx/ui'
import { parseNavigationTarget, type MarkdownViewProps } from '@helmx/plugin-client'
import {
  NOTES_CLIENT_PLUGIN_ID,
  NOTES_CLIENT_PROFILE_ID,
  NOTES_DEFAULT_VAULT_ID,
  buildClientNoteDeepLinkTarget,
  buildClientNotesListTarget,
  collectAncestorDirPaths,
  formatClientNoteRefId,
  getNoteBasenameTitle,
  getParentFolder,
  hasPendingTitleRename,
  isAlreadyExistsError,
  isConflictError,
  isNoteContentDirty,
  isNoteSessionDirty,
  makeNoteTabKey,
  normalizeClientVaultId,
  normalizeFolderParam,
  parseNoteTabKey,
  resolveNoteLink,
  validateNoteRevision,
  vaultActionParam,
  type CreateFolderResult,
  type DeleteFolderResult,
  type NoteDeleteResult,
  type NoteHistoryEntry,
  type NoteHistoryResult,
  type NoteLinkTarget,
  type NoteReadResult,
  type NoteRenameResult,
  type NoteRevisionResult,
  type NoteSaveResult,
  type NoteSearchHit,
  type NoteSummary,
  type NoteTabSession,
  type NotesIndexResult,
  type NotesListAssetsResult,
  type NotesSearchResult,
  type NotesVaultInfo,
  type RenameFolderResult,
} from './models.ts'
import {
  VaultAssetBlobCache,
  downloadVaultAsset,
  extractAllNoteAssetPaths,
  resolveRelativeAssetPath,
  uploadVaultAssetFile,
  type UploadedVaultAsset,
} from './asset-cache.ts'
import {
  NOTES_COPY,
  NOTES_EDITOR_COPY,
  notesActionFailed,
  notesAssetDownloadFailed,
  notesAssetUploadFailed,
  notesDeletedNotice,
  notesFolderCreatedNotice,
  notesFolderDeletedNotice,
  notesFolderRenameDirtyBlockedError,
  notesFolderRenamedNotice,
  notesGitInitializedNotice,
  notesLinkOpenFailed,
  notesHistoryRestoredNotice,
  notesNoteMovedNotice,
  notesNoteRenamedNotice,
  notesSavedNotice,
  notesVaultAutoCommitNotice,
  notesVaultLinkedNotice,
  notesVaultRenamedNotice,
  notesVaultUnlinkedNotice,
} from './copy.ts'
import { buildCopyableNoteMarkdown, validateClientNoteTitle, type NoteTitleValidationError } from './note-title.ts'
import {
  clearNotesVaultIndexOfflineState,
  consumePendingInitialEdit,
  ensureNotesVaultIndex,
  ensureNotesVaults,
  invalidateNotesCacheForMetaRev,
  invalidateNotesVaultIndex,
  markPendingInitialEdit,
} from './notes-cache.ts'
import { formatSelectionQuote, locateSelectionLineRange } from './selection-quote.ts'
import type { NoteViewportSnapshot } from './viewport-anchor.ts'
import type { NoteLinkCompleterItem } from './NoteLinkCompleter.tsx'

export type PendingTabCloseRequest =
  | { kind: 'single'; key: string; dirtyCount: number }
  | { kind: 'others'; keepKey: string; dirtyCount: number }
  | { kind: 'right'; pivotKey: string; dirtyCount: number }
  | { kind: 'all'; dirtyCount: number }

export interface PendingDeleteTarget { vaultId?: string; path: string; title: string }
export interface PendingDeleteAssetItem {
  path: string; name: string; referencedBy: string[]; inOtherDraft: boolean; existsOnDisk: boolean
}
export interface PendingDeleteAssetsState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  orphanAssets: PendingDeleteAssetItem[]
  sharedAssets: PendingDeleteAssetItem[]
  scanComplete: boolean
  error?: string
}
export interface NoteHistoryDrawerModel {
  open: boolean; noteTitle: string; notePath: string
  gitAvailable: boolean; canInitGit: boolean; initializingGit: boolean
  entries: readonly NoteHistoryEntry[]; selectedRev: string | null; selectedContent: string | null
  currentContent: string; loadingHistory: boolean; loadingRevision: boolean; restoring: boolean; error: string | null
  openForTab: (tabKey: string) => void; close: () => void; selectRev: (rev: string) => void
  initGit: () => void; restore: (rev: string) => void
}

export type CompleteEditResult =
  | { readonly ok: true; readonly finalTabKey: string; readonly vaultId: string; readonly path: string; readonly note: NoteReadResult }
  | { readonly ok: false }

export interface CompleteEditOptions {
  onBeforeExitEdit?: (finalTabKey: string) => NoteViewportSnapshot | null | void
}

interface TitleRenameOptions {
  keepEditing?: boolean
  nextFocus?: 'title' | 'body' | null
  skipNavigation?: boolean
}

interface HistoryState {
  open: boolean; tabKey: string; gitAvailable: boolean; canInitGit: boolean; initializingGit: boolean
  entries: NoteHistoryEntry[]; selectedRev: string | null; selectedContent: string | null
  loadingHistory: boolean; loadingRevision: boolean; restoring: boolean; error: string | null
}

export interface NotesWorkspaceState {
  tabState: TabStripState
  sessionsByPath: Record<string, NoteTabSession>
  refreshing: boolean
  creating: boolean
  deleting: boolean
  pendingReloadTabKey: string | null
  pendingClose: PendingTabCloseRequest | null
  pendingDelete: PendingDeleteTarget | null
  pendingDeleteAssets: PendingDeleteAssetsState
  deleteOrphanAssetsChecked: boolean
  historyState: HistoryState
  anchorRequest: number
  remoteSearchState: { key: string; hits: NoteSearchHit[] } | null
}

export interface NotesWorkspaceHostBridge {
  ctx: PluginClientContext
  locale: HelmxLocale
  multiDocHosted: boolean
  isSplit: boolean
  hostTabActive: boolean
  pinHostTab?: () => void
  closeHostTab?: (options?: { force?: boolean }) => void
  conversations: ConversationSummary[]
  activeVaultId: string
  folder: string
  selectedPath: string
  anchor?: string
  revision?: string
  metaRev: number
  sourcesKey: string
  vaults: NotesVaultInfo[]
  index: NotesIndexResult | undefined
  allNotes: NoteSummary[]
  summaryByPath: ReadonlyMap<string, NoteSummary>
  activeVaultOffline: boolean
  query: string
  persistedExpandedDirs: string[]
  writeExpandedDirs: (nextDirs: readonly string[]) => void
  setPersistedVaultId: (v: string) => void
  clearPersistedVaultId: () => void
  setQueryPersisted: (v: string) => void
  clearQueryPersisted: () => void
  updateParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) => void
  autoSaveDelayMs: number
}

const EMPTY_DELETE_ASSETS: PendingDeleteAssetsState = { status: 'idle', orphanAssets: [], sharedAssets: [], scanComplete: true }
const INITIAL_HISTORY: HistoryState = {
  open: false, tabKey: '', gitAvailable: false, canInitGit: false, initializingGit: false,
  entries: [], selectedRev: null, selectedContent: null, loadingHistory: false, loadingRevision: false, restoring: false, error: null,
}

const countSavedLines = (content: string): number => {
  if (!content) return 0
  const n = content.replace(/\r\n?/g, '\n')
  const lines = n.split('\n')
  if (n.endsWith('\n')) lines.pop()
  return lines.length
}

const resolveTitleErr = (code: Exclude<NoteTitleValidationError, 'empty'>, locale: HelmxLocale): string =>
  resolveLocalizedText(
    code === 'illegal_chars' ? NOTES_EDITOR_COPY.titleIllegalCharsError : code === 'reserved_dot' ? NOTES_EDITOR_COPY.titleReservedDotError : NOTES_EDITOR_COPY.titleTooLongError,
    locale,
  )

const cleanSessionFields = (note?: NoteReadResult, editing = false, focus: 'title' | 'body' | null = null) => ({
  loading: false, error: undefined, editing,
  draftContent: note?.content ?? '', draftTitle: editing ? note?.title : undefined,
  renamingTitle: false, titleError: undefined, saving: false, completing: false,
  saveConflict: false, saveError: undefined,
  lastSavedAt: undefined, initialEditFocus: focus,
})

function makeEmptySession(tabKey: string, overrides?: Partial<NoteTabSession>): NoteTabSession {
  const { vaultId, relPath } = parseNoteTabKey(tabKey)
  return { key: tabKey, mountId: tabKey, vaultId, path: relPath, note: undefined, ...cleanSessionFields(), reloadSeq: 0, ...overrides }
}

function buildInitialTabState(vaultId: string, initialPath: string): TabStripState {
  const empty: TabStripState = { tabs: [], activeKey: '', mru: [] }
  if (!initialPath) return empty
  const key = makeNoteTabKey(vaultId, initialPath)
  return openTab(empty, { key, label: getNoteBasenameTitle(initialPath), icon: 'file-text', title: initialPath }, { mode: 'pinned' })
}

function replaceTabKeyInStrip(prev: TabStripState, oldKey: string, newKey: string, meta: { label: string; title: string; dirty?: boolean }): TabStripState {
  if (!prev.tabs.some((t) => t.key === oldKey)) return prev
  return {
    tabs: prev.tabs.map((t) => (t.key === oldKey ? { ...t, key: newKey, label: meta.label, title: meta.title, ...(meta.dirty !== undefined ? { dirty: meta.dirty } : {}) } : t)),
    activeKey: prev.activeKey === oldKey ? newKey : prev.activeKey,
    mru: prev.mru.map((k) => (k === oldKey ? newKey : k)),
  }
}

export function addAssetPathToSessionMap(map: Map<string, Set<string>>, notePath: string, assetPath: string): void {
  if (!notePath || !assetPath) return
  let set = map.get(notePath)
  if (!set) { set = new Set(); map.set(notePath, set) }
  set.add(assetPath)
}

export function consumeAssetPathsFromSessionMap(map: Map<string, Set<string>>, notePath: string): string[] {
  const set = map.get(notePath)
  if (!set) return []
  map.delete(notePath)
  return [...set]
}

function migrateAssetMapKey(map: Map<string, Set<string>>, oldKey: string, newKey: string): void {
  if (oldKey === newKey) return
  const existing = map.get(oldKey)
  if (!existing) return
  map.delete(oldKey)
  const merged = map.get(newKey) ?? new Set<string>()
  for (const item of existing) merged.add(item)
  map.set(newKey, merged)
}

export class NotesWorkspaceStore {
  host: NotesWorkspaceHostBridge
  state: NotesWorkspaceState
  assetCache: VaultAssetBlobCache
  private listeners = new Set<() => void>()
  private mounted = true
  private lastSyncedPath: string
  private prevVaultId: string
  private prevMetaRev: number | null = null
  private lastReconciledIndex: { vaultId: string; data: NotesIndexResult } | null = null
  private keptAliveKeys: ReadonlySet<string> = new Set()

  // Internal async / timer tracking (plain fields — zero React refs needed!)
  private tabStateByVault = new Map<string, TabStripState>()
  private stagedRemovedAssets = new Map<string, Set<string>>()
  private sessionUploadedAssets = new Map<string, Set<string>>()
  private resolveImageFnCache = new Map<string, NonNullable<MarkdownViewProps['resolveImage']>>()
  private autoSaveTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private compositionFlushTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private saveInFlight = new Map<string, Promise<boolean>>()
  private renameInFlight = new Map<string, Promise<string | null>>()
  private renamingRpcKeys = new Set<string>()
  private pendingMultiDocReplaceFrom = new Map<string, { oldPath: string; vaultId: string }>()
  private pendingInitialReadViewport = new Map<string, NoteViewportSnapshot>()
  private completingPaths = new Set<string>()
  private composingPaths = new Set<string>()
  private pendingRemoteNote = new Map<string, { res: NoteReadResult; baseSha256: string | undefined }>()
  private pendingEditAfterFetch = new Set<string>()
  private readReqSeq = new Map<string, number>()
  private linkOpenSeq = 0
  private selfSavesInFlight = 0
  private selfSaveAckTimestamps: number[] = []
  private selfSaveMetaRevConsumedInFlight = 0
  private deferredIndexTimer: ReturnType<typeof setTimeout> | null = null
  private searchTimer: ReturnType<typeof setTimeout> | null = null
  private indexReqSeq = 0
  private deleteInspectReqSeq = 0
  private historyReqSeq = 0
  private revisionReqSeq = 0
  private searchReqSeq = 0
  private creatingInFlight = false
  private lastCtx: PluginClientContext

  /** Both primary workspace tabs and split right-stage doc frames own their own document tabs. */
  private get hostDocumentTabs(): boolean {
    return this.host.multiDocHosted || this.host.isSplit
  }

  private openHostDocument(
    target: string,
    options?: { tabMode?: 'preview' | 'pinned'; history?: 'push' | 'replace'; replaceTarget?: string },
  ): void {
    if (this.host.isSplit) this.host.ctx.openSplitScreen(target, options)
    else this.host.ctx.openScreen(target, options)
  }

  private closeHostDocumentTarget(target: string, options?: { force?: boolean }): void {
    this.host.ctx.closeScreen?.(target, options)
  }

  private closeHostDocumentByKey(tabKey: string, options?: { force?: boolean }): void {
    const { vaultId, relPath } = parseNoteTabKey(tabKey)
    const target = buildClientNoteDeepLinkTarget(relPath, vaultId)
    if (tabKey === this.state.tabState.activeKey && this.host.closeHostTab) this.host.closeHostTab(options)
    else this.closeHostDocumentTarget(target, options)
  }

  constructor(host: NotesWorkspaceHostBridge) {
    this.host = host
    this.lastCtx = host.ctx
    this.lastSyncedPath = host.selectedPath
    this.prevVaultId = host.activeVaultId
    this.assetCache = new VaultAssetBlobCache((routePath, init) => this.host.ctx.fetchRoute(routePath, init))
    this.state = {
      tabState: buildInitialTabState(host.activeVaultId, host.selectedPath),
      sessionsByPath: {},
      refreshing: false,
      creating: false,
      deleting: false,
      pendingReloadTabKey: null,
      pendingClose: null,
      pendingDelete: null,
      pendingDeleteAssets: EMPTY_DELETE_ASSETS,
      deleteOrphanAssetsChecked: true,
      historyState: INITIAL_HISTORY,
      anchorRequest: 0,
      remoteSearchState: null,
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = (): NotesWorkspaceState => this.state

  private setState(patch: Partial<NotesWorkspaceState> | ((prev: NotesWorkspaceState) => NotesWorkspaceState)): void {
    const next = typeof patch === 'function' ? patch(this.state) : { ...this.state, ...patch }
    if (next === this.state) return
    if (next.tabState.activeKey !== this.state.tabState.activeKey) this.linkOpenSeq += 1
    this.state = next
    if (this.mounted) {
      for (const l of [...this.listeners]) { try { l() } catch {} }
    }
  }

  syncHost(host: NotesWorkspaceHostBridge): void {
    if (host.hostTabActive !== this.host.hostTabActive || host.selectedPath !== this.host.selectedPath || host.activeVaultId !== this.host.activeVaultId) {
      this.linkOpenSeq += 1
    }
    this.host = host
    if (host.ctx !== this.lastCtx) {
      this.lastCtx = host.ctx
      this.assetCache.disposeAll()
      this.assetCache = new VaultAssetBlobCache((routePath, init) => this.host.ctx.fetchRoute(routePath, init))
      this.resolveImageFnCache.clear()
    }
  }

  setKeptAliveKeys(keys: ReadonlySet<string>): void { this.keptAliveKeys = keys }

  markMounted(): void { this.mounted = true }

  handleEffectCleanup(): void {
    this.linkOpenSeq += 1
    if (!this.hostDocumentTabs) this.mounted = false
    if (this.deferredIndexTimer !== null) { clearTimeout(this.deferredIndexTimer); this.deferredIndexTimer = null }
    if (this.searchTimer !== null) { clearTimeout(this.searchTimer); this.searchTimer = null }
    for (const t of this.autoSaveTimers.values()) clearTimeout(t)
    this.autoSaveTimers.clear()
    for (const t of this.compositionFlushTimers.values()) clearTimeout(t)
    this.compositionFlushTimers.clear()
  }

  disposeAssetCache(): void { this.assetCache.disposeAll() }

  // --- Primitive state mutators ---
  private patchSession(tabKey: string, updater: (prev: NoteTabSession) => NoteTabSession): void {
    const cur = this.state.sessionsByPath[tabKey] ?? makeEmptySession(tabKey)
    const updated = updater(cur)
    if (updated === cur && this.state.sessionsByPath[tabKey] !== undefined) return
    this.setState({ sessionsByPath: { ...this.state.sessionsByPath, [tabKey]: updated } })
  }

  private updateTabState(updater: (prev: TabStripState) => TabStripState): void {
    const next = updater(this.state.tabState)
    if (next !== this.state.tabState) this.setState({ tabState: next })
  }

  private syncUrlPath(nextPath: string, options?: { push?: boolean; anchor?: string; revision?: string }): void {
    this.lastSyncedPath = nextPath
    this.host.updateParams({ path: nextPath || undefined, anchor: options?.anchor, revision: options?.revision }, options)
  }

  private applyTabStateAndSyncUrl(next: TabStripState, options?: { push?: boolean; anchor?: string; revision?: string }): void {
    this.setState({ tabState: next })
    const nextPath = next.activeKey ? parseNoteTabKey(next.activeKey).relPath : ''
    if (nextPath !== this.lastSyncedPath || options?.anchor) this.syncUrlPath(nextPath, options)
  }

  private hasOpenTabAcrossVaults(tabKey: string): boolean {
    if (this.state.tabState.tabs.some((t) => t.key === tabKey)) return true
    for (const saved of this.tabStateByVault.values()) {
      if (saved.tabs.some((t) => t.key === tabKey)) return true
    }
    return false
  }

  resolveNoteLabel = (tabKey: string): string => {
    const sessTitle = this.state.sessionsByPath[tabKey]?.note?.title
    if (sessTitle) return sessTitle
    const { vaultId, relPath } = parseNoteTabKey(tabKey)
    if (vaultId === this.host.activeVaultId) {
      const sumTitle = this.host.summaryByPath.get(relPath)?.title
      if (sumTitle) return sumTitle
    }
    return getNoteBasenameTitle(relPath)
  }

  private isNoteWriteInFlight = (tabKey: string): boolean =>
    this.saveInFlight.has(tabKey) || this.renameInFlight.has(tabKey) || this.renamingRpcKeys.has(tabKey) || this.completingPaths.has(tabKey)

  consumeInitialReadViewportSnapshot = (tabKey: string): NoteViewportSnapshot | null => {
    const snap = this.pendingInitialReadViewport.get(tabKey) ?? null
    if (snap !== null) this.pendingInitialReadViewport.delete(tabKey)
    return snap
  }

  private clearAutoSaveTimer(tabKey: string): void {
    const t = this.autoSaveTimers.get(tabKey)
    if (t !== undefined) { clearTimeout(t); this.autoSaveTimers.delete(tabKey) }
  }

  private clearCompositionFlushTimer(tabKey: string): void {
    const t = this.compositionFlushTimers.get(tabKey)
    if (t !== undefined) { clearTimeout(t); this.compositionFlushTimers.delete(tabKey) }
  }

  private recordSelfMutationAck(): void {
    if (this.selfSaveMetaRevConsumedInFlight > 0) { this.selfSaveMetaRevConsumedInFlight -= 1; return }
    this.selfSaveAckTimestamps.push(Date.now())
  }

  expandDirAndAncestors = (dirPath: string): void => {
    const ancestors = collectAncestorDirPaths(dirPath)
    if (ancestors.length === 0) return
    const cur = this.host.persistedExpandedDirs
    const existing = new Set(cur)
    const added = ancestors.filter((a) => !existing.has(a))
    if (added.length > 0) this.host.writeExpandedDirs([...cur, ...added])
  }

  // --- Orchestration effects invoked from `useNotesLibraryModel` ---
  pruneClosedSessions(): void {
    const openKeys = new Set(this.state.tabState.tabs.map((t) => t.key))
    for (const saved of this.tabStateByVault.values()) {
      for (const t of saved.tabs) if (!t.fixed) openKeys.add(t.key)
    }
    for (const k of this.saveInFlight.keys()) openKeys.add(k)
    for (const k of this.renameInFlight.keys()) openKeys.add(k)
    for (const k of this.completingPaths) openKeys.add(k)
    for (const k of [...this.autoSaveTimers.keys()]) if (!openKeys.has(k)) this.clearAutoSaveTimer(k)

    let changed = false
    const next: Record<string, NoteTabSession> = {}
    for (const [k, sess] of Object.entries(this.state.sessionsByPath)) {
      if (openKeys.has(k)) next[k] = sess
      else {
        changed = true
        this.readReqSeq.delete(k)
        this.pendingMultiDocReplaceFrom.delete(k)
        this.pendingInitialReadViewport.delete(k)
      }
    }
    if (changed) this.setState({ sessionsByPath: next })
  }

  reconcileInnerTabs(targetVaultId: string, res: NotesIndexResult): void {
    if (this.hostDocumentTabs || targetVaultId !== this.host.activeVaultId) return
    if (this.lastReconciledIndex?.vaultId === targetVaultId && this.lastReconciledIndex.data === res) return
    this.lastReconciledIndex = { vaultId: targetVaultId, data: res }
    const validKeys = new Set(res.notes.map((n) => makeNoteTabKey(targetVaultId, n.path)))
    for (const [k, s] of Object.entries(this.state.sessionsByPath)) {
      if (s.editing && s.vaultId === targetVaultId) validKeys.add(k)
    }
    const titleMap = new Map(res.notes.map((n) => [makeNoteTabKey(targetVaultId, n.path), n.title] as const))
    const prev = this.state.tabState
    let next = pruneTabs(prev, validKeys, { keepDirty: true })
    if (!prev.activeKey && next.activeKey) next = { ...next, activeKey: '' }
    for (const tab of next.tabs) {
      if (tab.fixed) continue
      const freshTitle = titleMap.get(tab.key)
      if (freshTitle && freshTitle !== tab.label) next = updateTabMeta(next, tab.key, { label: freshTitle })
    }
    if (next !== prev) {
      this.setState({ tabState: next })
      if (next.activeKey !== prev.activeKey) this.syncUrlPath(next.activeKey ? parseNoteTabKey(next.activeKey).relPath : '')
    }
  }

  syncUrlSelection(): void {
    const { activeVaultId, selectedPath } = this.host
    const tabKey = selectedPath ? makeNoteTabKey(activeVaultId, selectedPath) : ''
    const applySeedOrFetch = (key: string): void => {
      const s = this.state.sessionsByPath[key]
      const pending = consumePendingInitialEdit(key)
      if (s && (s.note !== undefined || s.loading || s.error !== undefined)) {
        if (pending.seedNote && !pending.shouldEdit && !s.editing) this.applyLinkedNote(key, pending.seedNote)
        return
      }
      if (pending.seedNote) {
        const seeded = pending.seedNote
        const carriedDraft = pending.shouldEdit && pending.draftContent !== undefined ? pending.draftContent : seeded.content
        const hasCarriedDraft = pending.shouldEdit && carriedDraft !== seeded.content
        if (!pending.shouldEdit && pending.viewportSnapshot) {
          this.pendingInitialReadViewport.set(key, pending.viewportSnapshot)
        }
        const seededFocus = pending.shouldEdit
          ? (pending.initialFocus !== undefined ? pending.initialFocus : 'title')
          : null
        this.patchSession(key, () =>
          makeEmptySession(key, {
            path: seeded.path, note: seeded,
            ...cleanSessionFields(seeded, pending.shouldEdit, seededFocus),
            draftContent: carriedDraft,
          }),
        )
        if (hasCarriedDraft) {
          this.updateTabState((prev) => updateTabMeta(prev, key, { dirty: true }))
          this.scheduleAutoSave(key)
        }
        if (pending.shouldEdit) this.host.pinHostTab?.()
        return
      }
      if (pending.shouldEdit) this.pendingEditAfterFetch.add(key)
      void this.fetchNote(key)
    }

    if (selectedPath === this.lastSyncedPath) {
      if (tabKey) applySeedOrFetch(tabKey)
      return
    }
    this.lastSyncedPath = selectedPath
    if (!tabKey) {
      this.updateTabState((prev) => (!prev.activeKey ? prev : { ...prev, activeKey: '' }))
      return
    }
    this.expandDirAndAncestors(getParentFolder(selectedPath))
    this.updateTabState((prev) =>
      prev.tabs.some((t) => t.key === tabKey)
        ? activateTab(prev, tabKey)
        : openTab(prev, { key: tabKey, label: this.resolveNoteLabel(tabKey), icon: 'file-text', title: selectedPath }, { mode: 'pinned' }),
    )
    applySeedOrFetch(tabKey)
  }

  ensureActiveTabLoaded(): void {
    const key = this.state.tabState.activeKey
    if (!key) return
    const s = this.state.sessionsByPath[key]
    if (!s || (s.note === undefined && !s.loading && s.error === undefined)) void this.fetchNote(key)
  }

  handleMetaRevChange(metaRev: number): void {
    if (this.prevMetaRev === null) {
      this.prevMetaRev = metaRev
      invalidateNotesCacheForMetaRev(metaRev)
      return
    }
    if (metaRev === this.prevMetaRev) return
    this.prevMetaRev = metaRev
    invalidateNotesCacheForMetaRev(metaRev)

    const now = Date.now()
    this.selfSaveAckTimestamps = this.selfSaveAckTimestamps.filter((ts) => now - ts < 2000)
    const anyEditing = Object.values(this.state.sessionsByPath).some((s) => s.editing)
    if (anyEditing && (this.selfSavesInFlight > 0 || this.selfSaveAckTimestamps.length > 0)) {
      if (this.selfSavesInFlight > 0) this.selfSaveMetaRevConsumedInFlight += 1
      else this.selfSaveAckTimestamps.shift()
      if (this.deferredIndexTimer !== null) clearTimeout(this.deferredIndexTimer)
      this.deferredIndexTimer = setTimeout(() => {
        this.deferredIndexTimer = null
        if (this.mounted) void this.fetchIndex({ silent: true })
      }, 2000)
    } else {
      void this.fetchVaults()
      void this.fetchIndex({ silent: true })
    }

    for (const key of this.keptAliveKeys) {
      if (!key || this.isNoteWriteInFlight(key)) continue
      const s = this.state.sessionsByPath[key]
      if (s?.note !== undefined || this.state.tabState.activeKey === key) void this.fetchNote(key, { silent: true })
    }
  }

  handleVaultSwitch(): void {
    const { activeVaultId, selectedPath } = this.host
    if (activeVaultId === this.prevVaultId) return
    const prevVault = this.prevVaultId
    this.prevVaultId = activeVaultId
    this.flushEditingTabIfDirty(this.state.tabState.activeKey)
    this.tabStateByVault.set(prevVault, this.state.tabState)

    const restored = this.tabStateByVault.get(activeVaultId)
    const targetTabKey = selectedPath ? makeNoteTabKey(activeVaultId, selectedPath) : ''
    let nextTabs = restored ?? buildInitialTabState(activeVaultId, selectedPath)
    if (targetTabKey) {
      nextTabs = nextTabs.tabs.some((t) => t.key === targetTabKey)
        ? activateTab(nextTabs, targetTabKey)
        : openTab(nextTabs, { key: targetTabKey, label: this.resolveNoteLabel(targetTabKey), icon: 'file-text', title: selectedPath }, { mode: 'pinned' })
    } else if (restored) {
      nextTabs = { ...nextTabs, activeKey: '' }
    }
    this.lastSyncedPath = nextTabs.activeKey ? parseNoteTabKey(nextTabs.activeKey).relPath : ''
    this.setState({ tabState: nextTabs })
  }

  scheduleRemoteSearch(trimmedQuery: string, activeSearchKey: string): void {
    if (this.searchTimer !== null) { clearTimeout(this.searchTimer); this.searchTimer = null }
    if (!trimmedQuery || this.host.index === undefined || this.host.activeVaultOffline) {
      this.searchReqSeq += 1
      if (this.state.remoteSearchState !== null) this.setState({ remoteSearchState: null })
      return
    }
    const reqSeq = ++this.searchReqSeq
    const vaultId = this.host.activeVaultId
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null
      void (async () => {
        try {
          const res = (await this.host.ctx.callAction('search', { ...vaultActionParam(vaultId), query: trimmedQuery, limit: 100 })) as NotesSearchResult | undefined
          if (this.searchReqSeq !== reqSeq) return
          this.setState({ remoteSearchState: { key: activeSearchKey, hits: Array.isArray(res?.hits) ? res.hits : [] } })
        } catch {
          if (this.searchReqSeq !== reqSeq) return
          this.setState({ remoteSearchState: { key: activeSearchKey, hits: [] } })
        }
      })()
    }, 180)
  }

  // --- Vaults, SWR Index & List View ---
  fetchVaults = async (opts?: { force?: boolean }): Promise<void> => {
    await ensureNotesVaults(this.host.ctx, { metaRev: this.host.metaRev, sourcesKey: this.host.sourcesKey, force: opts?.force === true })
  }

  fetchIndex = async (opts: { silent?: boolean; vaultId?: string; force?: boolean } = {}): Promise<void> => {
    const targetVaultId = opts.vaultId ?? this.host.activeVaultId
    const reqId = ++this.indexReqSeq
    if (!opts.silent) this.setState({ refreshing: true })
    try {
      const entry = await ensureNotesVaultIndex(this.host.ctx, targetVaultId, { metaRev: this.host.metaRev, force: opts.force === true })
      if (reqId !== this.indexReqSeq || targetVaultId !== this.host.activeVaultId) return
      if (entry.data && !this.hostDocumentTabs) this.reconcileInnerTabs(targetVaultId, entry.data)
    } finally {
      if (reqId === this.indexReqSeq) this.setState({ refreshing: false })
    }
  }

  clearIndexOfflineState = (vaultId: string): void => clearNotesVaultIndexOfflineState(vaultId)

  selectVault = (nextVaultId: string): void => {
    const normalized = normalizeClientVaultId(nextVaultId)
    if (normalized === this.host.activeVaultId) return
    this.flushEditingTabIfDirty(this.state.tabState.activeKey)
    if (!this.host.isSplit) {
      if (normalized === NOTES_DEFAULT_VAULT_ID) this.host.clearPersistedVaultId()
      else this.host.setPersistedVaultId(normalized)
    }
    if (this.hostDocumentTabs && this.host.selectedPath !== '') {
      this.openHostDocument(buildClientNotesListTarget(normalized), { history: 'push' })
      return
    }
    this.lastSyncedPath = ''
    this.host.updateParams({ vault: normalized === NOTES_DEFAULT_VAULT_ID ? undefined : normalized, folder: undefined, path: undefined, anchor: undefined, revision: undefined })
  }

  addVault = async (spec: { nodeId?: string; path: string; label?: string; autoCommit?: boolean }): Promise<NotesVaultInfo> => {
    const cleanNodeId = spec.nodeId?.trim()
    const created = (await this.host.ctx.callAction('add_vault', {
      path: spec.path,
      ...(cleanNodeId && cleanNodeId !== 'local' ? { nodeId: cleanNodeId } : {}),
      ...(spec.label?.trim() ? { label: spec.label.trim() } : {}),
      ...(spec.autoCommit === true ? { autoCommit: true } : {}),
    })) as NotesVaultInfo
    await this.fetchVaults({ force: true })
    if (this.mounted) {
      this.host.ctx.notify(notesVaultLinkedNotice(created.label, this.host.locale), 'info')
      this.selectVault(created.id)
    }
    return created
  }

  renameVault = async (id: string, label: string): Promise<NotesVaultInfo> => {
    const updated = (await this.host.ctx.callAction('update_vault', { id, label })) as NotesVaultInfo
    await this.fetchVaults({ force: true })
    if (this.mounted) this.host.ctx.notify(notesVaultRenamedNotice(updated.label, this.host.locale), 'info')
    return updated
  }

  setVaultAutoCommit = async (id: string, autoCommit: boolean): Promise<NotesVaultInfo> => {
    const updated = (await this.host.ctx.callAction('update_vault', { id, autoCommit })) as NotesVaultInfo
    await this.fetchVaults({ force: true })
    if (this.mounted) this.host.ctx.notify(notesVaultAutoCommitNotice(updated.label, updated.autoCommit, this.host.locale), 'info')
    return updated
  }

  removeVault = async (id: string): Promise<void> => {
    const existing = this.host.vaults.find((v) => v.id === id)
    await this.host.ctx.callAction('remove_vault', { id })
    invalidateNotesVaultIndex(id)
    this.tabStateByVault.delete(id)
    if (this.host.activeVaultId === id) this.selectVault(NOTES_DEFAULT_VAULT_ID)
    await this.fetchVaults({ force: true })
    if (this.mounted) this.host.ctx.notify(notesVaultUnlinkedNotice(existing?.label ?? id, this.host.locale), 'info')
  }

  setQuery = (nextQuery: string): void => {
    if (!nextQuery) this.host.clearQueryPersisted()
    else this.host.setQueryPersisted(nextQuery)
    if (this.hostDocumentTabs) return
    const activeKey = this.state.tabState.activeKey
    if (nextQuery.trim() && activeKey && !this.state.sessionsByPath[activeKey]?.editing) {
      this.applyTabStateAndSyncUrl({ ...this.state.tabState, activeKey: '' })
    }
  }

  resetFilters = (): void => this.host.clearQueryPersisted()

  toggleDir = (dirPath: string): void => {
    const norm = normalizeFolderParam(dirPath)
    if (!norm) return
    const cur = this.host.persistedExpandedDirs
    this.host.writeExpandedDirs(cur.includes(norm) ? cur.filter((d) => d !== norm) : [...cur, norm])
  }

  private deactivateActiveTabForList(): void {
    if (this.state.tabState.activeKey) this.setState({ tabState: { ...this.state.tabState, activeKey: '' } })
    this.lastSyncedPath = ''
  }

  showListView = (): void => {
    this.flushEditingTabIfDirty(this.state.tabState.activeKey, '')
    if (this.hostDocumentTabs && this.host.selectedPath) {
      this.openHostDocument(buildClientNotesListTarget(this.host.activeVaultId), { history: 'push' })
      return
    }
    if (this.state.tabState.activeKey) this.applyTabStateAndSyncUrl({ ...this.state.tabState, activeKey: '' })
  }

  selectAllNotes = (): void => {
    this.flushEditingTabIfDirty(this.state.tabState.activeKey, '')
    if (this.hostDocumentTabs && this.host.selectedPath) {
      this.openHostDocument(buildClientNotesListTarget(this.host.activeVaultId), { history: 'push' })
      return
    }
    this.deactivateActiveTabForList()
    if (!this.host.folder && !this.host.selectedPath) return
    this.host.updateParams({ folder: undefined, path: undefined, anchor: undefined, revision: undefined })
  }

  selectFolder = (dirPath: string): void => {
    const norm = normalizeFolderParam(dirPath)
    if (!norm) { this.selectAllNotes(); return }
    this.flushEditingTabIfDirty(this.state.tabState.activeKey, '')
    this.expandDirAndAncestors(norm)
    if (this.hostDocumentTabs && this.host.selectedPath) {
      this.openHostDocument(buildClientNotesListTarget(this.host.activeVaultId, { folder: norm }), { history: 'push' })
      return
    }
    this.deactivateActiveTabForList()
    if (norm === this.host.folder && !this.host.selectedPath) return
    this.host.updateParams({ folder: norm, path: undefined, anchor: undefined, revision: undefined })
  }

  rescueSearchInAllNotes = (): void => {
    this.flushEditingTabIfDirty(this.state.tabState.activeKey, '')
    this.deactivateActiveTabForList()
    this.host.updateParams({ folder: undefined, path: undefined, anchor: undefined, revision: undefined })
  }

  refresh = (): void => {
    void this.fetchVaults({ force: true })
    void this.fetchIndex({ force: true })
    for (const key of this.keptAliveKeys) {
      if (!key || this.isNoteWriteInFlight(key)) continue
      const s = this.state.sessionsByPath[key]
      if (s?.note !== undefined || this.state.tabState.activeKey === key) {
        void this.fetchNote(key, { silent: s?.editing === true || key !== this.state.tabState.activeKey })
      }
    }
  }

  // --- Assets ---
  collectOtherOpenDraftAssets = (excludeTabKey: string): Set<string> => {
    const { vaultId: targetVaultId } = parseNoteTabKey(excludeTabKey)
    const used = new Set<string>()
    for (const tab of this.state.tabState.tabs) {
      if (tab.fixed || tab.key === excludeTabKey) continue
      const parsed = parseNoteTabKey(tab.key)
      if (parsed.vaultId !== targetVaultId) continue
      const sess = this.state.sessionsByPath[tab.key]
      if (!sess?.editing) continue
      for (const p of extractAllNoteAssetPaths(parsed.relPath, sess.draftContent)) used.add(p)
    }
    return used
  }

  cleanupUnusedAssetsSilently = async (candidates: Iterable<string>, excludeTabKey: string): Promise<number> => {
    const unique = [...new Set(candidates)].filter(Boolean)
    if (unique.length === 0) return 0
    const { vaultId } = parseNoteTabKey(excludeTabKey)
    const otherDrafts = this.collectOtherOpenDraftAssets(excludeTabKey)
    let deleted = 0
    for (const assetPath of unique) {
      if (otherDrafts.has(assetPath)) continue
      try {
        await this.host.ctx.callAction('delete_asset', { ...vaultActionParam(vaultId), path: assetPath })
        this.assetCache.evict(assetPath, vaultId)
        deleted += 1
      } catch {}
    }
    return deleted
  }

  stageRemoveAssetForNote = (notePath: string, assetPath: string): void =>
    addAssetPathToSessionMap(this.stagedRemovedAssets, notePath, assetPath)

  downloadAsset = async (assetPath: string, filename?: string, vaultId?: string): Promise<void> => {
    try {
      await downloadVaultAsset((p, init) => this.host.ctx.fetchRoute(p, init), assetPath, filename, vaultId ?? this.host.activeVaultId)
    } catch (err) {
      this.host.ctx.notify(notesAssetDownloadFailed(err, this.host.locale), 'error')
    }
  }

  uploadAssetForNote = async (tabKey: string, file: File): Promise<UploadedVaultAsset> => {
    const { vaultId, relPath } = parseNoteTabKey(tabKey)
    try {
      const uploaded = await uploadVaultAssetFile((p, init) => this.host.ctx.fetchRoute(p, init), file, relPath, vaultId)
      addAssetPathToSessionMap(this.sessionUploadedAssets, tabKey, uploaded.path)
      return uploaded
    } catch (err) {
      this.host.ctx.notify(notesAssetUploadFailed(err, this.host.locale), 'error')
      throw err
    }
  }

  getResolveImageForNote = (tabKey: string): NonNullable<MarkdownViewProps['resolveImage']> => {
    let fn = this.resolveImageFnCache.get(tabKey)
    if (!fn) {
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      const allowAnyVaultFolder = vaultId !== NOTES_DEFAULT_VAULT_ID
      fn = async (src: string, signal: AbortSignal) => {
        const assetPath = resolveRelativeAssetPath(relPath, src, { allowAnyVaultFolder })
        if (!assetPath) return null
        const acquired = await this.assetCache.acquire(assetPath, signal, vaultId)
        return acquired ? { url: acquired.url, mime: acquired.mime, dispose: acquired.release } : null
      }
      this.resolveImageFnCache.set(tabKey, fn)
    }
    return fn
  }

  // --- Editor Autosave, Live Sync, Rename, Complete, Reload ---
  flushSave = async (tabKey: string, opts?: { overwriteSha256?: string; allowDuringRename?: boolean }): Promise<boolean> => {
    this.clearAutoSaveTimer(tabKey)
    let overwriteSha256 = opts?.overwriteSha256
    const allowDuringRename = opts?.allowDuringRename === true
    while (true) {
      if (!allowDuringRename) {
        const activeRename = this.renameInFlight.get(tabKey)
        if (activeRename) {
          const renamedKey = await activeRename
          if (!this.mounted || renamedKey === null) return false
          if (renamedKey !== tabKey) return this.flushSave(renamedKey, opts)
          continue
        }
      }
      const inFlight = this.saveInFlight.get(tabKey)
      if (inFlight) {
        const ok = await inFlight
        if (!this.mounted || !ok) return false
        if (overwriteSha256 === undefined && !isNoteContentDirty(this.state.sessionsByPath[tabKey])) return true
        continue
      }
      const cur = this.state.sessionsByPath[tabKey]
      if (!cur?.note || !cur.editing) return false
      if (!isNoteContentDirty(cur) && !(overwriteSha256 !== undefined && cur.saveConflict)) return true
      const expectedOverwriteSha256 = overwriteSha256
      overwriteSha256 = undefined

      const runPromise = (async (): Promise<boolean> => {
        try {
          let overwriteRevision = expectedOverwriteSha256
          while (true) {
            this.clearAutoSaveTimer(tabKey)
            if (!allowDuringRename && (this.renamingRpcKeys.has(tabKey) || this.renameInFlight.has(tabKey))) return true
            const latest = this.state.sessionsByPath[tabKey]
            if (!latest?.note || !latest.editing) return false
            if (!isNoteContentDirty(latest) && !(overwriteRevision !== undefined && latest.saveConflict)) return true

            const targetNote = latest.note
            const snapshotContent = latest.draftContent
            const startReloadSeq = latest.reloadSeq
            const expectedSha256 = overwriteRevision ?? targetNote.sha256
            overwriteRevision = undefined

            this.patchSession(tabKey, (s) => ({ ...s, saving: true, saveConflict: false, saveError: undefined }))
            this.selfSavesInFlight += 1
            try {
              const res = (await this.host.ctx.callAction('save', {
                ...vaultActionParam(latest.vaultId), path: targetNote.path, content: snapshotContent,
                ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
              })) as NoteSaveResult

              const after = this.state.sessionsByPath[tabKey]
              if (!after?.note || after.reloadSeq !== startReloadSeq || !this.hasOpenTabAcrossVaults(tabKey)) return false
              this.recordSelfMutationAck()
              this.pendingRemoteNote.delete(tabKey)
              const savedContent = res.content
              const nextTitle = after.note.title || getNoteBasenameTitle(targetNote.path)
              const lineCount = countSavedLines(savedContent)
              const stillDirty = after.editing && after.draftContent !== snapshotContent
              const updatedNote: NoteReadResult = {
                ...after.note, content: savedContent, totalLines: lineCount,
                startLine: lineCount === 0 ? 0 : 1, endLine: lineCount, hasMore: false,
                title: nextTitle, sha256: res.sha256, modifiedAt: res.modifiedAt, size: res.size,
              }
              this.patchSession(tabKey, (s) => ({
                ...s, note: updatedNote, previousDiskContent: undefined,
                draftContent: s.editing && s.draftContent !== snapshotContent ? s.draftContent : savedContent,
                saving: false, saveConflict: false, saveError: undefined, lastSavedAt: Date.now(),
              }))
              this.updateTabState((prev) => updateTabMeta(prev, tabKey, { dirty: stillDirty || hasPendingTitleRename(after), label: nextTitle }))
              if (!stillDirty || !after.editing) return true
            } catch (err) {
              const conflict = isConflictError(err)
              this.patchSession(tabKey, (s) => ({
                ...s, saving: false, saveConflict: conflict,
                saveError: conflict ? undefined : notesActionFailed(err, this.host.locale),
              }))
              return false
            } finally {
              this.selfSavesInFlight = Math.max(0, this.selfSavesInFlight - 1)
            }
          }
        } finally {
          this.saveInFlight.delete(tabKey)
        }
      })()
      this.saveInFlight.set(tabKey, runPromise)
      const result = await runPromise
      if (!result) return false
      if (!allowDuringRename && this.renameInFlight.has(tabKey)) continue
      return true
    }
  }

  private scheduleAutoSave(tabKey: string): void {
    this.clearAutoSaveTimer(tabKey)
    this.autoSaveTimers.set(
      tabKey,
      setTimeout(() => { this.autoSaveTimers.delete(tabKey); void this.flushSave(tabKey) }, this.host.autoSaveDelayMs),
    )
  }

  flushEditingTabIfDirty = (tabKey: string, nextKey?: string): void => {
    if (!tabKey || nextKey === tabKey) return
    const sess = this.state.sessionsByPath[tabKey]
    if (!sess?.editing || sess.saveConflict || sess.saveError !== undefined) return
    if (isNoteContentDirty(sess)) void this.flushSave(tabKey)
  }

  private reconcileRemoteIntoEditing(tabKey: string, res: NoteReadResult, baseSha256: string | undefined): void {
    let synced = false
    this.patchSession(tabKey, (s) => {
      if (!s.editing || (s.note && res.sha256 === s.note.sha256)) return s
      if (this.isNoteWriteInFlight(tabKey) || s.saving || s.renamingTitle || s.completing) return s
      if (baseSha256 !== undefined && s.note?.sha256 !== baseSha256) return s
      if (this.composingPaths.has(tabKey)) { this.pendingRemoteNote.set(tabKey, { res, baseSha256 }); return s }
      if (isNoteSessionDirty(s) || this.autoSaveTimers.has(tabKey)) {
        this.clearAutoSaveTimer(tabKey)
        return { ...s, loading: false, saveConflict: true, saveError: undefined }
      }
      this.pendingRemoteNote.delete(tabKey)
      synced = true
      return { ...s, note: res, ...cleanSessionFields(res, true, s.initialEditFocus), reloadSeq: s.reloadSeq + 1, previousDiskContent: s.note?.content }
    })
    if (synced) {
      const { relPath } = parseNoteTabKey(tabKey)
      this.updateTabState((prev) => updateTabMeta(prev, tabKey, { label: res.title || getNoteBasenameTitle(relPath), dirty: false }))
    }
  }

  setEditorComposing = (tabKey: string, composing: boolean): void => {
    if (!tabKey) return
    if (composing) { this.clearCompositionFlushTimer(tabKey); this.composingPaths.add(tabKey); return }
    this.composingPaths.delete(tabKey)
    if (!this.pendingRemoteNote.has(tabKey)) return
    this.clearCompositionFlushTimer(tabKey)
    this.compositionFlushTimers.set(
      tabKey,
      setTimeout(() => {
        this.compositionFlushTimers.delete(tabKey)
        if (!this.mounted || this.composingPaths.has(tabKey)) return
        const pending = this.pendingRemoteNote.get(tabKey)
        if (!pending) return
        this.pendingRemoteNote.delete(tabKey)
        this.reconcileRemoteIntoEditing(tabKey, pending.res, pending.baseSha256)
      }, 0),
    )
  }

  fetchNote = async (tabKey: string, opts: { silent?: boolean; forceResetDraft?: boolean } = {}): Promise<void> => {
    if (!tabKey) return
    const { vaultId, relPath } = parseNoteTabKey(tabKey)
    const reqId = (this.readReqSeq.get(tabKey) ?? 0) + 1
    this.readReqSeq.set(tabKey, reqId)
    const baseSha256 = this.state.sessionsByPath[tabKey]?.note?.sha256

    if (!opts.silent || this.state.sessionsByPath[tabKey]?.error !== undefined) {
      this.patchSession(tabKey, (s) => ({ ...s, loading: opts.silent ? s.loading : true, error: undefined }))
    }
    try {
      const res = (await this.host.ctx.callAction('read', { ...vaultActionParam(vaultId), path: relPath })) as NoteReadResult
      if (this.readReqSeq.get(tabKey) !== reqId || !this.hasOpenTabAcrossVaults(tabKey)) return
      if (this.state.sessionsByPath[tabKey]?.editing && !opts.forceResetDraft) {
        this.reconcileRemoteIntoEditing(tabKey, res, baseSha256)
        return
      }
      const enterInitialEdit = this.pendingEditAfterFetch.delete(tabKey)
      if (opts.forceResetDraft) { this.pendingRemoteNote.delete(tabKey); this.clearCompositionFlushTimer(tabKey) }
      this.patchSession(tabKey, (s) => {
        if (s.editing && !opts.forceResetDraft) return s
        if (enterInitialEdit) return { ...s, note: res, ...cleanSessionFields(res, true, 'title') }
        if (opts.forceResetDraft) return { ...s, note: res, ...cleanSessionFields(res, s.editing, s.initialEditFocus), reloadSeq: s.reloadSeq + 1 }
        const externalContent = opts.silent && s.note?.sha256 !== res.sha256 && s.note?.content !== res.content ? s.note?.content : undefined
        return { ...s, note: res, loading: false, error: undefined, ...(externalContent !== undefined ? { previousDiskContent: externalContent } : {}) }
      })
      if (enterInitialEdit) this.host.pinHostTab?.()
      this.updateTabState((prev) =>
        updateTabMeta(prev, tabKey, { label: res.title || getNoteBasenameTitle(relPath), ...(opts.forceResetDraft ? { dirty: false } : {}) }),
      )
    } catch (err) {
      if (this.readReqSeq.get(tabKey) !== reqId || !this.hasOpenTabAcrossVaults(tabKey)) return
      this.patchSession(tabKey, (s) => {
        if (s.editing && opts.silent) return s.loading ? { ...s, loading: false } : s
        return { ...s, loading: false, error: err instanceof Error ? err.message : String(err), ...(opts.silent ? {} : { note: undefined }) }
      })
    }
  }

  createNote = async (overrideFolder?: string): Promise<void> => {
    if (this.creatingInFlight) return
    this.creatingInFlight = true
    this.setState({ creating: true })
    this.flushEditingTabIfDirty(this.state.tabState.activeKey)

    const targetVaultId = this.host.activeVaultId
    const targetFolder = normalizeFolderParam(overrideFolder ?? this.host.folder)
    this.selfSavesInFlight += 1
    try {
      const created = (await this.host.ctx.callAction('create', {
        ...vaultActionParam(targetVaultId),
        ...(targetFolder ? { folder: targetFolder } : {}),
        title: resolveLocalizedText(NOTES_COPY.defaultNewNoteTitle, this.host.locale),
      })) as NoteReadResult
      if (!this.mounted) return
      this.recordSelfMutationAck()
      const createdTabKey = makeNoteTabKey(targetVaultId, created.path)
      this.expandDirAndAncestors(getParentFolder(created.path))
      invalidateNotesVaultIndex(targetVaultId)
      if (this.hostDocumentTabs) {
        markPendingInitialEdit(createdTabKey, created, { editing: true, initialFocus: 'title' })
        void this.fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
        this.openHostDocument(buildClientNoteDeepLinkTarget(created.path, targetVaultId), { tabMode: 'pinned', history: 'push' })
      } else {
        this.stagedRemovedAssets.delete(createdTabKey)
        this.sessionUploadedAssets.delete(createdTabKey)
        this.patchSession(createdTabKey, () =>
          makeEmptySession(createdTabKey, { path: created.path, note: created, ...cleanSessionFields(created, true, 'title') }),
        )
        const prevTabs = this.state.tabState
        const nextTabs = openTab(prevTabs, { key: createdTabKey, label: created.title || getNoteBasenameTitle(created.path), icon: 'file-text', title: created.path }, { mode: 'pinned' })
        this.applyTabStateAndSyncUrl(nextTabs, !prevTabs.activeKey ? { push: true } : undefined)
        void this.fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
      }
    } catch (err) {
      if (this.mounted) this.host.ctx.notify(notesActionFailed(err, this.host.locale), 'error')
    } finally {
      this.selfSavesInFlight = Math.max(0, this.selfSavesInFlight - 1)
      this.creatingInFlight = false
      this.setState({ creating: false })
    }
  }

  startEdit = (tabKey: string, focusTarget: 'title' | 'body' = 'body'): void => {
    const sess = this.state.sessionsByPath[tabKey]
    if (!sess?.note || sess.editing) return
    this.stagedRemovedAssets.delete(tabKey)
    this.sessionUploadedAssets.delete(tabKey)
    this.pendingRemoteNote.delete(tabKey)
    this.composingPaths.delete(tabKey)
    this.clearCompositionFlushTimer(tabKey)
    this.patchSession(tabKey, (s) => ({ ...s, ...cleanSessionFields(s.note, true, focusTarget) }))
    this.updateTabState((prev) => pinTab(prev, tabKey))
    this.host.pinHostTab?.()
  }

  setDraftTitle = (tabKey: string, value: string): void => {
    const cur = this.state.sessionsByPath[tabKey]
    if (!cur) return
    const val = validateClientNoteTitle(value)
    const nextSession: NoteTabSession = {
      ...cur, draftTitle: value, titleError: val && val !== 'empty' ? resolveTitleErr(val, this.host.locale) : undefined,
    }
    this.setState({ sessionsByPath: { ...this.state.sessionsByPath, [tabKey]: nextSession } })
    this.updateTabState((prev) => updateTabMeta(prev, tabKey, { dirty: isNoteSessionDirty(nextSession) }))
  }

  setDraftContent = (tabKey: string, value: string): void => {
    const cur = this.state.sessionsByPath[tabKey]
    if (!cur) return
    const nextSession: NoteTabSession = { ...cur, draftContent: value, saveError: undefined }
    this.setState({ sessionsByPath: { ...this.state.sessionsByPath, [tabKey]: nextSession } })
    const contentDirty = isNoteContentDirty(nextSession)
    this.updateTabState((prev) => updateTabMeta(prev, tabKey, { dirty: contentDirty || hasPendingTitleRename(nextSession) }))
    if (contentDirty && nextSession.editing && !nextSession.saveConflict && !this.renamingRpcKeys.has(tabKey) && !this.renameInFlight.has(tabKey)) {
      this.scheduleAutoSave(tabKey)
    } else {
      this.clearAutoSaveTimer(tabKey)
    }
  }

  // Unified session/tab migration shared across commitTitleRename, renameFolder, and moveOrRenameNoteByPath
  private migrateSingleSession(
    oldTabKey: string,
    newPath: string,
    opts: {
      vaultId: string
      oldPath: string
      updatedNote?: NoteReadResult
      newTitle: string
      keepEditing: boolean
      nextFocus?: 'title' | 'body' | null
      skipNavigation?: boolean
      markLastSaved?: boolean
      viewportSnapshot?: NoteViewportSnapshot | null
    },
  ): string {
    const newTabKey = makeNoteTabKey(opts.vaultId, newPath)
    this.clearAutoSaveTimer(oldTabKey)
    this.pendingRemoteNote.delete(oldTabKey)
    this.clearCompositionFlushTimer(oldTabKey)
    migrateAssetMapKey(this.stagedRemovedAssets, oldTabKey, newTabKey)
    migrateAssetMapKey(this.sessionUploadedAssets, oldTabKey, newTabKey)

    const cur = this.state.sessionsByPath[oldTabKey]
    const preservedDraftContent = opts.keepEditing && cur !== undefined ? cur.draftContent : opts.updatedNote?.content

    if (this.hostDocumentTabs && opts.skipNavigation && !opts.keepEditing) {
      this.patchSession(oldTabKey, (s) => ({
        ...s, ...(opts.updatedNote ? { note: opts.updatedNote, draftContent: opts.updatedNote.content } : {}),
        editing: false, draftTitle: undefined, renamingTitle: false, titleError: undefined, saving: false, completing: false,
      }))
      return newTabKey
    }

    if (this.hostDocumentTabs && !opts.skipNavigation && opts.updatedNote) {
      // Cold-mount fallback if the host mounts a fresh screen instance instead of rebinding in-place.
      markPendingInitialEdit(newTabKey, opts.updatedNote, {
        editing: opts.keepEditing,
        ...(opts.keepEditing && preservedDraftContent !== undefined ? { draftContent: preservedDraftContent } : {}),
        initialFocus: opts.nextFocus ?? null,
        ...(opts.viewportSnapshot !== undefined ? { viewportSnapshot: opts.viewportSnapshot } : {}),
      })
    }

    if (cur) {
      const stillDirty = opts.keepEditing && opts.updatedNote !== undefined && cur.draftContent !== opts.updatedNote.content
      const nextSessions = { ...this.state.sessionsByPath }
      if (newTabKey !== oldTabKey) { delete nextSessions[oldTabKey]; this.readReqSeq.delete(oldTabKey) }
      nextSessions[newTabKey] = {
        ...cur, key: newTabKey, path: newPath, note: opts.updatedNote ?? cur.note,
        editing: opts.keepEditing,
        draftContent: preservedDraftContent ?? cur.draftContent,
        draftTitle: opts.keepEditing ? opts.newTitle : undefined,
        renamingTitle: false, titleError: undefined,
        ...(opts.markLastSaved ? { lastSavedAt: Date.now() } : {}),
        ...(opts.nextFocus !== undefined ? { initialEditFocus: opts.nextFocus } : {}),
      }
      this.setState({ sessionsByPath: nextSessions })
      const nextTabState = replaceTabKeyInStrip(this.state.tabState, oldTabKey, newTabKey, {
        label: opts.newTitle, title: newPath, ...(opts.markLastSaved ? { dirty: stillDirty } : {}),
      })
      if (this.hostDocumentTabs) {
        if (!opts.skipNavigation) this.lastSyncedPath = newPath
        this.setState({ tabState: nextTabState })
      } else {
        this.applyTabStateAndSyncUrl(nextTabState)
      }
      if ((!this.hostDocumentTabs || !opts.skipNavigation) && stillDirty && !this.completingPaths.has(oldTabKey) && !this.completingPaths.has(newTabKey)) {
        this.scheduleAutoSave(newTabKey)
      }
    }

    if (this.hostDocumentTabs && !opts.skipNavigation) {
      this.openHostDocument(buildClientNoteDeepLinkTarget(newPath, opts.vaultId), {
        tabMode: 'pinned', history: 'replace', replaceTarget: buildClientNoteDeepLinkTarget(opts.oldPath, opts.vaultId),
      })
    }
    return newTabKey
  }

  commitTitleRename = async (tabKey: string, options?: TitleRenameOptions): Promise<string | null> => {
    // Completion owns the title commit once it starts flushing the body.
    if (this.completingPaths.has(tabKey)) return null
    return this.renameTitle(tabKey, options)
  }

  private async renameTitle(tabKey: string, options?: TitleRenameOptions): Promise<string | null> {
    const existingInFlight = this.renameInFlight.get(tabKey)
    if (existingInFlight) return existingInFlight
    const cur = this.state.sessionsByPath[tabKey]
    if (!cur?.note || !cur.editing || cur.draftTitle === undefined) return tabKey

    const trimmed = cur.draftTitle.replace(/[\r\n]+/g, ' ').trim()
    if (!trimmed) {
      this.patchSession(tabKey, (s) => ({ ...s, draftTitle: s.note?.title ?? s.draftTitle, titleError: undefined }))
      this.updateTabState((prev) => updateTabMeta(prev, tabKey, { dirty: isNoteContentDirty(this.state.sessionsByPath[tabKey]) }))
      return tabKey
    }
    if (trimmed === cur.note.title) {
      if (cur.titleError !== undefined || cur.draftTitle !== trimmed) {
        this.patchSession(tabKey, (s) => ({ ...s, draftTitle: trimmed, titleError: undefined }))
      }
      return tabKey
    }
    const val = validateClientNoteTitle(trimmed)
    if (val && val !== 'empty') {
      this.patchSession(tabKey, (s) => ({ ...s, titleError: resolveTitleErr(val, this.host.locale) }))
      return null
    }

    const runPromise = (async (): Promise<string | null> => {
      try {
        if (isNoteContentDirty(this.state.sessionsByPath[tabKey]) || this.saveInFlight.has(tabKey)) {
          const saved = await this.flushSave(tabKey, { allowDuringRename: true })
          if (!this.mounted || !saved) return null
        }
        const latest = this.state.sessionsByPath[tabKey]
        if (!latest?.note || !latest.editing) return null

        this.clearAutoSaveTimer(tabKey)
        this.renamingRpcKeys.add(tabKey)
        this.patchSession(tabKey, (s) => ({ ...s, renamingTitle: true, titleError: undefined }))
        this.selfSavesInFlight += 1
        try {
          const res = (await this.host.ctx.callAction('rename', { ...vaultActionParam(latest.vaultId), path: latest.note.path, title: trimmed })) as NoteRenameResult
          if (!this.mounted) return null
          if (typeof res?.path !== 'string' || !res.path.trim()) throw new Error('Rename returned an invalid note path')
          this.recordSelfMutationAck()
          const after = this.state.sessionsByPath[tabKey] ?? latest
          const updatedNote: NoteReadResult = { ...(after.note ?? latest.note), path: res.path, title: res.title, modifiedAt: res.modifiedAt, size: res.size }
          // When completeEdit joined or owns this rename, migrate locally first so any edits typed during rename flush to the new path before exit/navigation.
          const ownedByCompleteEdit = this.completingPaths.has(tabKey)
          const newTabKey = this.migrateSingleSession(tabKey, res.path, {
            vaultId: latest.vaultId, oldPath: latest.note.path, updatedNote, newTitle: res.title,
            keepEditing: ownedByCompleteEdit ? true : (options?.keepEditing ?? true),
            nextFocus: options?.nextFocus,
            skipNavigation: ownedByCompleteEdit ? true : options?.skipNavigation,
            markLastSaved: true,
          })
          invalidateNotesVaultIndex(latest.vaultId)
          void this.fetchIndex({ silent: true, vaultId: latest.vaultId, force: true })
          return newTabKey
        } catch (err) {
          if (!this.mounted) return null
          const msg = isAlreadyExistsError(err) ? resolveLocalizedText(NOTES_EDITOR_COPY.titleAlreadyExistsError, this.host.locale) : notesActionFailed(err, this.host.locale)
          this.patchSession(tabKey, (s) => ({ ...s, renamingTitle: false, titleError: msg }))
          const afterErr = this.state.sessionsByPath[tabKey]
          if (isNoteContentDirty(afterErr) && !afterErr?.saveConflict && !this.completingPaths.has(tabKey)) {
            this.scheduleAutoSave(tabKey)
          }
          return null
        } finally {
          this.renamingRpcKeys.delete(tabKey)
          this.selfSavesInFlight = Math.max(0, this.selfSavesInFlight - 1)
        }
      } finally {
        this.renameInFlight.delete(tabKey)
      }
    })()
    this.renameInFlight.set(tabKey, runPromise)
    return await runPromise
  }

  completeEdit = async (tabKey: string, options?: CompleteEditOptions): Promise<CompleteEditResult> => {
    const cur = this.state.sessionsByPath[tabKey]
    if (!cur?.editing || this.completingPaths.has(tabKey)) return { ok: false }
    let currentKey = tabKey
    this.completingPaths.add(currentKey)
    this.patchSession(currentKey, (s) => ({ ...s, completing: true }))
    let multiDocReplaceOrigin: { oldPath: string; vaultId: string } | null =
      this.pendingMultiDocReplaceFrom.get(currentKey) ?? null

    const moveCompletingKey = (fromKey: string, toKey: string, oldPath: string, vaultId: string): void => {
      if (fromKey === toKey) return
      if (multiDocReplaceOrigin === null) multiDocReplaceOrigin = { oldPath, vaultId }
      this.pendingMultiDocReplaceFrom.delete(fromKey)
      if (this.hostDocumentTabs) this.pendingMultiDocReplaceFrom.set(toKey, multiDocReplaceOrigin)
      this.completingPaths.delete(fromKey)
      this.completingPaths.add(toKey)
      currentKey = toKey
    }

    try {
      for (let pass = 0; pass < 10; pass += 1) {
        const activeRename = this.renameInFlight.get(currentKey)
        if (activeRename) {
          const before = this.state.sessionsByPath[currentKey]
          const beforePath = before?.note?.path ?? parseNoteTabKey(currentKey).relPath
          const beforeVault = before?.vaultId ?? parseNoteTabKey(currentKey).vaultId
          const renamedKey = await activeRename
          if (!this.mounted || renamedKey === null) return { ok: false }
          moveCompletingKey(currentKey, renamedKey, beforePath, beforeVault)
        }

        const saved = await this.flushSave(currentKey)
        if (!this.mounted || !saved) return { ok: false }

        const afterSave = this.state.sessionsByPath[currentKey]
        if (!afterSave?.editing || !afterSave.note || afterSave.saveConflict || afterSave.saveError !== undefined) {
          return { ok: false }
        }

        if (hasPendingTitleRename(afterSave)) {
          const beforePath = afterSave.note.path
          const beforeVault = afterSave.vaultId
          const renamedKey = await this.renameTitle(currentKey, { keepEditing: true, nextFocus: null, skipNavigation: true })
          if (!this.mounted || renamedKey === null) return { ok: false }
          moveCompletingKey(currentKey, renamedKey, beforePath, beforeVault)
        }

        const afterPass = this.state.sessionsByPath[currentKey]
        if (!afterPass?.editing || !afterPass.note || afterPass.saveConflict || afterPass.saveError !== undefined || afterPass.titleError !== undefined) {
          return { ok: false }
        }
        if (
          !this.renameInFlight.has(currentKey) &&
          !this.saveInFlight.has(currentKey) &&
          !isNoteContentDirty(afterPass) &&
          !hasPendingTitleRename(afterPass)
        ) {
          break
        }
      }

      const finalSession = this.state.sessionsByPath[currentKey]
      const finalNote = finalSession?.note
      if (
        !finalSession?.editing || !finalNote ||
        finalSession.saveConflict || finalSession.saveError !== undefined || finalSession.titleError !== undefined ||
        isNoteSessionDirty(finalSession) || this.saveInFlight.has(currentKey) || this.renameInFlight.has(currentKey)
      ) {
        return { ok: false }
      }

      const finalTabKey = currentKey
      const renamedInMultiDoc = this.hostDocumentTabs && multiDocReplaceOrigin !== null && finalNote.path !== multiDocReplaceOrigin.oldPath
      const staged = consumeAssetPathsFromSessionMap(this.stagedRemovedAssets, finalTabKey)
      const uploaded = consumeAssetPathsFromSessionMap(this.sessionUploadedAssets, finalTabKey)
      const savedTitle = finalNote.title || this.resolveNoteLabel(finalTabKey)
      const stillRef = new Set(extractAllNoteAssetPaths(parseNoteTabKey(finalTabKey).relPath, finalNote.content))
      const candidates = [...new Set([...staged, ...uploaded])].filter((p) => !stillRef.has(p))

      this.clearAutoSaveTimer(finalTabKey)
      this.clearCompositionFlushTimer(finalTabKey)
      this.pendingRemoteNote.delete(finalTabKey)
      this.composingPaths.delete(finalTabKey)
      this.pendingMultiDocReplaceFrom.delete(finalTabKey)

      const capturedViewport = options?.onBeforeExitEdit?.(finalTabKey) ?? null

      if (renamedInMultiDoc && multiDocReplaceOrigin !== null) {
        markPendingInitialEdit(finalTabKey, finalNote, {
          editing: false,
          initialFocus: null,
          ...(capturedViewport !== null ? { viewportSnapshot: capturedViewport } : {}),
        })
        this.lastSyncedPath = finalNote.path
        this.patchSession(finalTabKey, (s) => ({ ...s, ...cleanSessionFields(finalNote, false, null), draftContent: finalNote.content }))
        this.openHostDocument(buildClientNoteDeepLinkTarget(finalNote.path, finalSession.vaultId), {
          tabMode: 'pinned', history: 'replace', replaceTarget: buildClientNoteDeepLinkTarget(multiDocReplaceOrigin.oldPath, multiDocReplaceOrigin.vaultId),
        })
      } else {
        this.patchSession(finalTabKey, (s) => ({ ...s, ...cleanSessionFields(finalNote, false, null), draftContent: finalNote.content }))
        this.updateTabState((prev) => updateTabMeta(prev, finalTabKey, { dirty: false, label: savedTitle }))
      }

      const savedVaultId = finalSession.vaultId
      if (this.deferredIndexTimer !== null) { clearTimeout(this.deferredIndexTimer); this.deferredIndexTimer = null }
      invalidateNotesVaultIndex(savedVaultId)

      void (async () => {
        const pruned = candidates.length > 0 ? await this.cleanupUnusedAssetsSilently(candidates, finalTabKey) : 0
        if (pruned > 0 && this.mounted) this.host.ctx.notify(notesSavedNotice(savedTitle, this.host.locale, pruned), 'info')
        await Promise.all([
          ...(renamedInMultiDoc ? [] : [this.fetchNote(finalTabKey, { silent: true })]),
          this.fetchIndex({ silent: true, vaultId: savedVaultId, force: true }),
        ])
      })()

      return { ok: true, finalTabKey, vaultId: savedVaultId, path: finalNote.path, note: finalNote }
    } finally {
      this.completingPaths.delete(tabKey)
      this.completingPaths.delete(currentKey)
      if (this.mounted && this.state.sessionsByPath[currentKey]?.completing) {
        this.patchSession(currentKey, (s) => ({ ...s, completing: false }))
      }
      if (currentKey !== tabKey && this.mounted && this.state.sessionsByPath[tabKey]?.completing) {
        this.patchSession(tabKey, (s) => ({ ...s, completing: false }))
      }
    }
  }

  saveEdit = async (tabKey: string): Promise<void> => {
    if (!(await this.flushSave(tabKey))) return
    if (hasPendingTitleRename(this.state.sessionsByPath[tabKey])) await this.commitTitleRename(tabKey, { keepEditing: true, nextFocus: null })
  }

  overwriteSave = async (tabKey: string, comparedSha256: string): Promise<void> => {
    const session = this.state.sessionsByPath[tabKey]
    if (!session?.editing || !session.saveConflict || !comparedSha256) return
    if (!(await this.flushSave(tabKey, { overwriteSha256: comparedSha256 }))) return
    if (hasPendingTitleRename(this.state.sessionsByPath[tabKey])) await this.commitTitleRename(tabKey, { keepEditing: true, nextFocus: null })
  }

  reloadNote = (tabKey: string): void => {
    if (!tabKey) return
    this.clearAutoSaveTimer(tabKey)
    this.clearCompositionFlushTimer(tabKey)
    this.pendingRemoteNote.delete(tabKey)
    this.composingPaths.delete(tabKey)
    this.stagedRemovedAssets.delete(tabKey)
    const uploaded = consumeAssetPathsFromSessionMap(this.sessionUploadedAssets, tabKey)
    void this.fetchNote(tabKey, { forceResetDraft: true })
    if (uploaded.length > 0) void this.cleanupUnusedAssetsSilently(uploaded, tabKey)
  }

  requestReloadNote = (tabKey: string): void => {
    if (!tabKey) return
    if (isNoteSessionDirty(this.state.sessionsByPath[tabKey])) this.setState({ pendingReloadTabKey: tabKey })
    else this.reloadNote(tabKey)
  }

  confirmPendingReload = (): void => {
    const key = this.state.pendingReloadTabKey
    this.setState({ pendingReloadTabKey: null })
    if (key) this.reloadNote(key)
  }

  cancelPendingReload = (): void => this.setState({ pendingReloadTabKey: null })

  // --- Tab Lifecycle, Close Guard & Note Deletion ---
  private openNoteInternal(notePath: string, mode: 'preview' | 'pinned', options?: { push?: boolean; anchor?: string; revision?: string }): void {
    if (!notePath) return
    const targetVaultId = this.host.activeVaultId
    const tabKey = makeNoteTabKey(targetVaultId, notePath)
    const prev = this.state.tabState
    this.flushEditingTabIfDirty(prev.activeKey, tabKey)
    this.expandDirAndAncestors(getParentFolder(notePath))
    if (this.hostDocumentTabs) {
      if (tabKey === prev.activeKey) {
        if (mode === 'pinned') this.host.pinHostTab?.()
        if (options?.anchor) this.jumpInActiveNote(options.anchor, options.revision)
        return
      }
      this.openHostDocument(buildClientNoteDeepLinkTarget(notePath, targetVaultId, options?.anchor, options?.revision), { tabMode: mode, history: 'push' })
      return
    }
    const next = openTab(prev, { key: tabKey, label: this.resolveNoteLabel(tabKey), icon: 'file-text', title: notePath }, { mode })
    this.applyTabStateAndSyncUrl(next, { push: options?.push ?? !prev.activeKey, anchor: options?.anchor, revision: options?.revision })
    if (tabKey === prev.activeKey && options?.anchor) this.setState({ anchorRequest: this.state.anchorRequest + 1 })
    const existing = this.state.sessionsByPath[tabKey]
    if (!existing || (existing.note === undefined && !existing.loading)) void this.fetchNote(tabKey)
  }

  selectNote = (notePath: string): void => this.openNoteInternal(notePath, 'pinned')
  openNotePinned = this.selectNote

  activateTabByKey = (key: string): void => {
    const prev = this.state.tabState
    if (!prev.tabs.some((t) => t.key === key)) return
    this.flushEditingTabIfDirty(prev.activeKey, key)
    this.applyTabStateAndSyncUrl(activateTab(prev, key))
    if (key) {
      const s = this.state.sessionsByPath[key]
      if (!s || (s.note === undefined && !s.loading)) void this.fetchNote(key)
    }
  }

  pinTabByKey = (key: string): void => this.updateTabState((prev) => pinTab(prev, key))
  reorderTabByKey = (fromKey: string, toIndex: number): void => this.updateTabState((prev) => reorderTab(prev, fromKey, toIndex))

  private jumpInActiveNote(anchor: string, revision?: string): void {
    this.host.updateParams({ anchor, revision }, { push: anchor !== this.host.anchor || revision !== this.host.revision })
    this.setState({ anchorRequest: this.state.anchorRequest + 1 })
  }

  openNoteTarget = (targetVaultId: string, targetPath: string, anchor?: string, revision?: string): void => {
    this.linkOpenSeq += 1
    if (targetVaultId === this.host.activeVaultId) { this.openNoteInternal(targetPath, 'pinned', { push: true, anchor, revision }); return }
    const nextTabKey = makeNoteTabKey(targetVaultId, targetPath)
    this.flushEditingTabIfDirty(this.state.tabState.activeKey, nextTabKey)
    if (this.hostDocumentTabs) {
      this.openHostDocument(buildClientNoteDeepLinkTarget(targetPath, targetVaultId, anchor, revision), { tabMode: 'pinned', history: 'push' })
      return
    }
    this.host.updateParams({ vault: targetVaultId === NOTES_DEFAULT_VAULT_ID ? undefined : targetVaultId, folder: undefined, path: targetPath, anchor, revision }, { push: true })
  }

  readNotePreview = async (target: NoteLinkTarget): Promise<NoteReadResult> => {
    return await this.host.ctx.callAction('read', { ...vaultActionParam(target.vaultId), path: target.relPath }) as NoteReadResult
  }

  private applyLinkedNote(tabKey: string, note: NoteReadResult): void {
    this.readReqSeq.set(tabKey, (this.readReqSeq.get(tabKey) ?? 0) + 1)
    this.patchSession(tabKey, (session) => ({ ...session, note, loading: false, error: undefined }))
    this.updateTabState((prev) => updateTabMeta(prev, tabKey, { label: note.title || getNoteBasenameTitle(note.path) }))
  }

  verifyNoteLink = async (
    target: NoteLinkTarget, accept: (note: NoteReadResult) => void, preview?: { source: HTMLElement; note?: NoteReadResult },
  ): Promise<boolean> => {
    const seq = ++this.linkOpenSeq
    const isCurrent = (): boolean => seq === this.linkOpenSeq && this.mounted && this.host.hostTabActive && (preview?.source.isConnected ?? true)
    if (!isCurrent()) return false
    let note: NoteReadResult
    try {
      note = preview?.note ?? await this.readNotePreview(target)
    } catch (err) {
      if (isCurrent()) this.host.ctx.notify(notesLinkOpenFailed(target.relPath, err, this.host.locale), 'error')
      return false
    }
    if (!isCurrent()) return false
    accept(note)
    return true
  }

  openVerifiedNoteLink = async (target: NoteLinkTarget, preview?: { source: HTMLElement; note?: NoteReadResult }): Promise<boolean> => {
    const { vaultId, relPath, anchor, revision } = target
    const tabKey = makeNoteTabKey(vaultId, relPath)
    if (tabKey === this.state.tabState.activeKey) {
      this.openNoteTarget(vaultId, relPath, anchor, revision)
      return true
    }
    return this.verifyNoteLink(target, (note) => {
      if (this.hostDocumentTabs) {
        markPendingInitialEdit(tabKey, note, { editing: false })
      } else if (!this.state.sessionsByPath[tabKey]?.editing) {
        this.applyLinkedNote(tabKey, note)
      }
      this.openNoteTarget(vaultId, relPath, anchor, revision)
    }, preview)
  }

  handleMarkdownLinkClick = (tabKey: string, href: string, event: MouseEvent<HTMLAnchorElement>): void | Promise<void> => {
    this.linkOpenSeq += 1
    if (parseNavigationTarget(href)?.kind === 'conversation') { event.preventDefault(); this.host.ctx.openSplitScreen(href); return }
    const cur = parseNoteTabKey(tabKey)
    const noteLink = resolveNoteLink(cur, href)
    if (noteLink && !(href.startsWith('#') && (event.currentTarget.hasAttribute('data-footnote-ref') || event.currentTarget.hasAttribute('data-footnote-backref')))) {
      event.preventDefault()
      return this.openVerifiedNoteLink(noteLink).then(() => undefined)
    }
    const resolvedAsset = resolveRelativeAssetPath(cur.relPath, href, { allowAnyVaultFolder: cur.vaultId !== NOTES_DEFAULT_VAULT_ID })
    if (resolvedAsset) { event.preventDefault(); return this.downloadAsset(resolvedAsset, undefined, cur.vaultId) }
  }

  private collectAssetsToReclaim(tabKey: string): string[] {
    const candidates = [...new Set([...consumeAssetPathsFromSessionMap(this.stagedRemovedAssets, tabKey), ...consumeAssetPathsFromSessionMap(this.sessionUploadedAssets, tabKey)])]
    const cur = this.state.sessionsByPath[tabKey]
    if (candidates.length === 0 || !cur?.note) return candidates
    const stillRef = new Set(extractAllNoteAssetPaths(parseNoteTabKey(tabKey).relPath, cur.note.content))
    return candidates.filter((p) => !stillRef.has(p))
  }

  private cleanupSingleClosedTab(tabKey: string): void {
    this.clearAutoSaveTimer(tabKey)
    const assets = this.collectAssetsToReclaim(tabKey)
    if (assets.length > 0) void this.cleanupUnusedAssetsSilently(assets, tabKey)
  }

  private resetClosedSessions(closedPaths: readonly string[]): void {
    if (closedPaths.length === 0) return
    const nextSessions = { ...this.state.sessionsByPath }
    let changed = false
    for (const key of closedPaths) {
      const cur = nextSessions[key]
      if (cur && (cur.editing || cur.draftContent !== (cur.note?.content ?? '') || cur.draftTitle !== undefined)) {
        nextSessions[key] = { ...cur, ...cleanSessionFields(cur.note, false, null) }
        changed = true
      }
    }
    if (changed) this.setState({ sessionsByPath: nextSessions })
  }

  private executeTabClose(req: PendingTabCloseRequest): void {
    const prev = this.state.tabState
    let next = req.kind === 'single' ? closeTab(prev, req.key)
      : req.kind === 'others' ? closeOtherTabs(prev, req.keepKey, { skipDirty: false })
      : req.kind === 'right' ? closeTabsToRight(prev, req.pivotKey, { skipDirty: false })
      : closeAllClosableTabs(prev, { skipDirty: false })
    if (!prev.activeKey && next.activeKey) next = { ...next, activeKey: '' }

    const surviving = new Set(next.tabs.map((t) => t.key))
    const closedPaths: string[] = []
    const toReclaim: Array<{ tabKey: string; paths: string[] }> = []
    for (const tab of prev.tabs) {
      if (!surviving.has(tab.key)) {
        closedPaths.push(tab.key)
        this.clearAutoSaveTimer(tab.key)
        const paths = this.collectAssetsToReclaim(tab.key)
        if (paths.length > 0) toReclaim.push({ tabKey: tab.key, paths })
      }
    }
    this.resetClosedSessions(closedPaths)
    this.applyTabStateAndSyncUrl(next)
    for (const item of toReclaim) void this.cleanupUnusedAssetsSilently(item.paths, item.tabKey)
  }

  private async closeWithAutoFlush(req: PendingTabCloseRequest, dirtyKeys: string[]): Promise<void> {
    if (dirtyKeys.length === 0) { this.executeTabClose(req); return }
    if (dirtyKeys.some((k) => this.state.sessionsByPath[k]?.saveConflict || this.state.sessionsByPath[k]?.saveError !== undefined)) {
      this.setState({ pendingClose: { ...req, dirtyCount: dirtyKeys.length } })
      return
    }
    const results = await Promise.all(
      dirtyKeys.map(async (key) => {
        if (!(await this.flushSave(key))) return false
        if (hasPendingTitleRename(this.state.sessionsByPath[key])) {
          return (await this.commitTitleRename(key, { keepEditing: false, nextFocus: null, skipNavigation: true })) !== null
        }
        return true
      }),
    )
    if (!this.mounted) return
    const remainingDirty = dirtyKeys.filter((key, idx) => !results[idx] || isNoteSessionDirty(this.state.sessionsByPath[key]) || this.state.tabState.tabs.find((t) => t.key === key)?.dirty === true)
    if (remainingDirty.length === 0) this.executeTabClose(req)
    else this.setState({ pendingClose: { ...req, dirtyCount: remainingDirty.length } })
  }

  handleBeforeHostTabClose = async (): Promise<boolean> => {
    if (!this.hostDocumentTabs) return true
    const tabKey = this.state.tabState.activeKey
    if (!tabKey) return true
    const sess = this.state.sessionsByPath[tabKey]
    if (!isNoteSessionDirty(sess)) { this.cleanupSingleClosedTab(tabKey); return true }
    if (sess?.saveConflict || sess?.saveError !== undefined || sess?.titleError !== undefined) {
      this.setState({ pendingClose: { kind: 'single', key: tabKey, dirtyCount: 1 } })
      return false
    }
    const ok = await this.flushSave(tabKey)
    if (!this.mounted) return true
    if (ok && hasPendingTitleRename(this.state.sessionsByPath[tabKey])) {
      const renamed = await this.commitTitleRename(tabKey, { keepEditing: false, nextFocus: null, skipNavigation: true })
      if (!this.mounted) return true
      if (renamed !== null) { this.cleanupSingleClosedTab(tabKey); return true }
      this.setState({ pendingClose: { kind: 'single', key: tabKey, dirtyCount: 1 } })
      return false
    }
    if (ok && !isNoteSessionDirty(this.state.sessionsByPath[tabKey])) { this.cleanupSingleClosedTab(tabKey); return true }
    this.setState({ pendingClose: { kind: 'single', key: tabKey, dirtyCount: 1 } })
    return false
  }

  private collectDirtyKeys(targets: ReadonlyArray<{ key: string; dirty?: boolean }>): string[] {
    return targets.filter((t) => isNoteSessionDirty(this.state.sessionsByPath[t.key]) || t.dirty === true).map((t) => t.key)
  }

  requestCloseTab = (key: string): void => {
    if (this.hostDocumentTabs) {
      this.closeHostDocumentByKey(key, { force: !isNoteSessionDirty(this.state.sessionsByPath[key]) })
      return
    }
    const tab = this.state.tabState.tabs.find((t) => t.key === key)
    if (!tab || tab.fixed) return
    const dirtyKeys = this.collectDirtyKeys([tab])
    void this.closeWithAutoFlush({ kind: 'single', key, dirtyCount: dirtyKeys.length }, dirtyKeys)
  }

  requestCloseOtherTabs = (keepKey: string): void => {
    const targets = this.state.tabState.tabs.filter((t) => !t.fixed && t.key !== keepKey)
    if (targets.length === 0) return
    const dirtyKeys = this.collectDirtyKeys(targets)
    void this.closeWithAutoFlush({ kind: 'others', keepKey, dirtyCount: dirtyKeys.length }, dirtyKeys)
  }

  requestCloseTabsToRight = (pivotKey: string): void => {
    const idx = this.state.tabState.tabs.findIndex((t) => t.key === pivotKey)
    const targets = idx === -1 ? [] : this.state.tabState.tabs.filter((t, i) => i > idx && !t.fixed)
    if (targets.length === 0) return
    const dirtyKeys = this.collectDirtyKeys(targets)
    void this.closeWithAutoFlush({ kind: 'right', pivotKey, dirtyCount: dirtyKeys.length }, dirtyKeys)
  }

  requestCloseAllTabs = (): void => {
    const targets = this.state.tabState.tabs.filter((t) => !t.fixed)
    if (targets.length === 0) return
    const dirtyKeys = this.collectDirtyKeys(targets)
    void this.closeWithAutoFlush({ kind: 'all', dirtyCount: dirtyKeys.length }, dirtyKeys)
  }

  confirmPendingClose = (): void => {
    const req = this.state.pendingClose
    this.setState({ pendingClose: null })
    if (!req) return
    if (this.hostDocumentTabs && req.kind === 'single') {
      this.resetClosedSessions([req.key])
      this.cleanupSingleClosedTab(req.key)
      this.closeHostDocumentByKey(req.key, { force: true })
      return
    }
    this.executeTabClose(req)
  }

  cancelPendingClose = (): void => this.setState({ pendingClose: null })

  setDeleteOrphanAssetsChecked = (checked: boolean): void => this.setState({ deleteOrphanAssetsChecked: checked })

  requestDelete = (target: PendingDeleteTarget | null): void => {
    const reqId = ++this.deleteInspectReqSeq
    if (!target) {
      this.setState({ pendingDelete: null, pendingDeleteAssets: EMPTY_DELETE_ASSETS, deleteOrphanAssetsChecked: true })
      return
    }
    const targetVaultId = target.vaultId ?? this.host.activeVaultId
    const targetTabKey = makeNoteTabKey(targetVaultId, target.path)
    const existing = this.state.sessionsByPath[targetTabKey]
    if (existing?.note && !existing.editing && extractAllNoteAssetPaths(target.path, existing.note.content).length === 0) {
      this.setState({ pendingDelete: target, deleteOrphanAssetsChecked: true, pendingDeleteAssets: { status: 'ready', orphanAssets: [], sharedAssets: [], scanComplete: true } })
      return
    }
    this.setState({ pendingDelete: target, deleteOrphanAssetsChecked: true, pendingDeleteAssets: { status: 'loading', orphanAssets: [], sharedAssets: [], scanComplete: true } })
    void (async () => {
      try {
        const res = (await this.host.ctx.callAction('list_assets', { ...vaultActionParam(targetVaultId), notePath: target.path, includeReferences: true })) as NotesListAssetsResult
        if (this.deleteInspectReqSeq !== reqId) return
        const scanComplete = res.referenceScanComplete !== false
        const otherDrafts = this.collectOtherOpenDraftAssets(targetTabKey)
        const orphanAssets: PendingDeleteAssetItem[] = []
        const sharedAssets: PendingDeleteAssetItem[] = []
        for (const a of res.assets) {
          if (a.existsOnDisk === false) continue
          const otherNotes = (a.referencedBy ?? []).filter((p) => p !== target.path)
          const inOtherDraft = otherDrafts.has(a.path)
          const item: PendingDeleteAssetItem = { path: a.path, name: a.name, referencedBy: otherNotes, inOtherDraft, existsOnDisk: true }
          ;(scanComplete && otherNotes.length === 0 && !inOtherDraft ? orphanAssets : sharedAssets).push(item)
        }
        this.setState({ pendingDeleteAssets: { status: 'ready', orphanAssets, sharedAssets, scanComplete } })
      } catch (err) {
        if (this.deleteInspectReqSeq !== reqId) return
        this.setState({ pendingDeleteAssets: { status: 'error', orphanAssets: [], sharedAssets: [], scanComplete: false, error: err instanceof Error ? err.message : String(err) } })
      }
    })()
  }

  confirmDelete = (): void => {
    const target = this.state.pendingDelete
    const assetsState = this.state.pendingDeleteAssets
    if (!target || assetsState.status === 'loading') return
    const targetVaultId = target.vaultId ?? this.host.activeVaultId
    const targetTabKey = makeNoteTabKey(targetVaultId, target.path)
    const shouldDeleteOrphans = this.state.deleteOrphanAssetsChecked && assetsState.status === 'ready' && assetsState.scanComplete && assetsState.orphanAssets.length > 0
    const excludeAssets = shouldDeleteOrphans ? [...this.collectOtherOpenDraftAssets(targetTabKey)] : []

    this.deleteInspectReqSeq += 1
    this.setState({ pendingDelete: null, pendingDeleteAssets: EMPTY_DELETE_ASSETS, deleteOrphanAssetsChecked: true, deleting: true })
    void (async () => {
      try {
        const raw = (await this.host.ctx.callAction('delete', {
          ...vaultActionParam(targetVaultId), path: target.path,
          ...(shouldDeleteOrphans ? { deleteOrphanAssets: true, ...(excludeAssets.length > 0 ? { excludeAssets } : {}) } : {}),
        })) as Partial<NoteDeleteResult> | undefined
        const deletedAssets = Array.isArray(raw?.deletedAssets) ? raw.deletedAssets : []
        for (const p of deletedAssets) this.assetCache.evict(p, targetVaultId)
        this.stagedRemovedAssets.delete(targetTabKey)
        this.sessionUploadedAssets.delete(targetTabKey)
        this.clearAutoSaveTimer(targetTabKey)
        this.host.ctx.notify(notesDeletedNotice(target.title, this.host.locale, deletedAssets.length), 'info')
        invalidateNotesVaultIndex(targetVaultId)
        void this.fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
        if (this.hostDocumentTabs) {
          this.closeHostDocumentByKey(targetTabKey, { force: true })
        } else {
          this.applyTabStateAndSyncUrl(closeTab(this.state.tabState, targetTabKey))
        }
      } catch (err) {
        this.host.ctx.notify(notesActionFailed(err, this.host.locale), 'error')
      } finally {
        this.setState({ deleting: false })
      }
    })()
  }

  // --- Folder CRUD & Sidebar Note Move/Rename ---
  createFolder = async (folderPath: string): Promise<CreateFolderResult> => {
    const targetVaultId = this.host.activeVaultId
    const normalized = normalizeFolderParam(folderPath)
    const res = (await this.host.ctx.callAction('create_folder', { ...vaultActionParam(targetVaultId), path: normalized })) as CreateFolderResult
    if (!this.mounted) return res
    const createdPath = typeof res?.path === 'string' && res.path ? res.path : normalized
    this.expandDirAndAncestors(createdPath)
    invalidateNotesVaultIndex(targetVaultId)
    void this.fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
    this.host.ctx.notify(notesFolderCreatedNotice(createdPath, this.host.locale), 'info')
    return res
  }

  renameFolder = async (oldFolderPath: string, newFolderPath: string): Promise<RenameFolderResult> => {
    const targetVaultId = this.host.activeVaultId
    const oldNorm = normalizeFolderParam(oldFolderPath)
    const newNorm = normalizeFolderParam(newFolderPath)
    const prefix = `${oldNorm}/`
    const affectedKeys = Object.entries(this.state.sessionsByPath)
      .filter(([, s]) => s.vaultId === targetVaultId && s.path.startsWith(prefix))
      .map(([k]) => k)

    for (const key of affectedKeys) {
      if (isNoteSessionDirty(this.state.sessionsByPath[key])) {
        const ok = await this.flushSave(key)
        if (!this.mounted || !ok) throw new Error(notesFolderRenameDirtyBlockedError(this.host.locale))
      }
    }

    this.selfSavesInFlight += 1
    try {
      const res = (await this.host.ctx.callAction('rename_folder', { ...vaultActionParam(targetVaultId), path: oldNorm, newPath: newNorm })) as RenameFolderResult
      if (!this.mounted) return res
      this.selfSaveAckTimestamps.push(Date.now())
      const movedMap = new Map((Array.isArray(res?.movedNotes) ? res.movedNotes : []).map((p) => [p.oldPath, p.path]))
      const finalNewFolder = typeof res?.path === 'string' && res.path ? res.path : newNorm

      for (const oldKey of affectedKeys) {
        const sess = this.state.sessionsByPath[oldKey]
        if (!sess) continue
        const nextRel = movedMap.get(sess.path) ?? (sess.path.startsWith(prefix) ? `${finalNewFolder}${sess.path.slice(oldNorm.length)}` : sess.path)
        if (nextRel === sess.path) continue
        const updatedNote = sess.note ? { ...sess.note, path: nextRel } : undefined
        this.migrateSingleSession(oldKey, nextRel, {
          vaultId: targetVaultId, oldPath: sess.path, updatedNote,
          newTitle: updatedNote?.title ?? getNoteBasenameTitle(nextRel), keepEditing: sess.editing, nextFocus: null,
        })
      }

      if (this.host.folder === oldNorm) this.host.updateParams({ folder: finalNewFolder })
      else if (this.host.folder.startsWith(prefix)) this.host.updateParams({ folder: `${finalNewFolder}${this.host.folder.slice(oldNorm.length)}` })
      this.expandDirAndAncestors(finalNewFolder)
      invalidateNotesVaultIndex(targetVaultId)
      void this.fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
      this.host.ctx.notify(notesFolderRenamedNotice(oldNorm, finalNewFolder, this.host.locale), 'info')
      return res
    } finally {
      this.selfSavesInFlight = Math.max(0, this.selfSavesInFlight - 1)
    }
  }

  deleteFolder = async (folderPath: string, options?: { recursive?: boolean; deleteOrphanAssets?: boolean }): Promise<DeleteFolderResult> => {
    const targetVaultId = this.host.activeVaultId
    const normFolder = normalizeFolderParam(folderPath)
    const prefix = `${normFolder}/`
    const res = (await this.host.ctx.callAction('delete_folder', {
      ...vaultActionParam(targetVaultId), path: normFolder,
      ...(options?.recursive ? { recursive: true } : {}),
      ...(options?.deleteOrphanAssets ? { deleteOrphanAssets: true } : {}),
    })) as DeleteFolderResult
    if (!this.mounted) return res

    const deletedAssets = Array.isArray(res?.deletedAssets) ? res.deletedAssets : []
    for (const p of deletedAssets) this.assetCache.evict(p, targetVaultId)
    const deletedPaths = new Set<string>(Array.isArray(res?.deletedNotes) ? res.deletedNotes : [])
    for (const s of Object.values(this.state.sessionsByPath)) {
      if (s.vaultId === targetVaultId && s.path.startsWith(prefix)) deletedPaths.add(s.path)
    }

    if (this.hostDocumentTabs) {
      for (const relPath of deletedPaths) {
        const key = makeNoteTabKey(targetVaultId, relPath)
        this.clearAutoSaveTimer(key); this.stagedRemovedAssets.delete(key); this.sessionUploadedAssets.delete(key)
        this.closeHostDocumentByKey(key, { force: true })
      }
    } else {
      let nextTabs = this.state.tabState
      const nextSessions = { ...this.state.sessionsByPath }
      let changedSessions = false
      for (const relPath of deletedPaths) {
        const key = makeNoteTabKey(targetVaultId, relPath)
        this.clearAutoSaveTimer(key); this.stagedRemovedAssets.delete(key); this.sessionUploadedAssets.delete(key)
        if (key in nextSessions) { delete nextSessions[key]; changedSessions = true }
        nextTabs = closeTab(nextTabs, key)
      }
      if (changedSessions) this.setState({ sessionsByPath: nextSessions })
      if (nextTabs !== this.state.tabState) this.applyTabStateAndSyncUrl(nextTabs)
    }

    if (this.host.folder === normFolder || this.host.folder.startsWith(prefix)) {
      this.host.updateParams({ folder: getParentFolder(normFolder) || undefined })
    }
    invalidateNotesVaultIndex(targetVaultId)
    void this.fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
    this.host.ctx.notify(notesFolderDeletedNotice(normFolder, Array.isArray(res?.deletedNotes) ? res.deletedNotes.length : 0, this.host.locale, deletedAssets.length), 'info')
    return res
  }

  moveOrRenameNoteByPath = async (notePath: string, options: { title?: string; newFolder?: string }): Promise<NoteRenameResult> => {
    const targetVaultId = this.host.activeVaultId
    const oldTabKey = makeNoteTabKey(targetVaultId, notePath)
    if (isNoteContentDirty(this.state.sessionsByPath[oldTabKey])) {
      const saved = await this.flushSave(oldTabKey)
      if (!this.mounted || !saved) throw new Error(notesFolderRenameDirtyBlockedError(this.host.locale))
    }

    let payload: Record<string, unknown>
    let destFolderForNotice: string | undefined
    if (options.newFolder !== undefined) {
      const cleanDest = normalizeFolderParam(options.newFolder)
      const fileName = notePath.split('/').at(-1) ?? notePath
      payload = { ...vaultActionParam(targetVaultId), path: notePath, newPath: cleanDest ? `${cleanDest}/${fileName}` : fileName }
      destFolderForNotice = cleanDest
    } else {
      payload = { ...vaultActionParam(targetVaultId), path: notePath, title: (options.title ?? '').replace(/[\r\n]+/g, ' ').trim() }
    }

    this.selfSavesInFlight += 1
    try {
      const res = (await this.host.ctx.callAction('rename', payload)) as NoteRenameResult
      if (!this.mounted) return res
      if (typeof res?.path !== 'string' || !res.path.trim()) throw new Error('Rename returned an invalid note path')
      this.selfSaveAckTimestamps.push(Date.now())
      const newTitle = res.title || getNoteBasenameTitle(res.path)
      const curSess = this.state.sessionsByPath[oldTabKey]
      if (curSess && res.path !== notePath) {
        const updatedNote = curSess.note ? { ...curSess.note, path: res.path, title: newTitle, modifiedAt: res.modifiedAt, size: res.size } : undefined
        this.migrateSingleSession(oldTabKey, res.path, {
          vaultId: targetVaultId, oldPath: notePath, updatedNote, newTitle, keepEditing: curSess.editing, nextFocus: null,
        })
      }
      this.expandDirAndAncestors(getParentFolder(res.path))
      invalidateNotesVaultIndex(targetVaultId)
      void this.fetchIndex({ silent: true, vaultId: targetVaultId, force: true })
      this.host.ctx.notify(
        destFolderForNotice !== undefined ? notesNoteMovedNotice(newTitle, destFolderForNotice, this.host.locale) : notesNoteRenamedNotice(newTitle, this.host.locale),
        'info',
      )
      return res
    } finally {
      this.selfSavesInFlight = Math.max(0, this.selfSavesInFlight - 1)
    }
  }

  // --- Git History Drawer ---
  private patchHistory(patch: Partial<HistoryState>): void {
    this.setState((s) => ({ ...s, historyState: { ...s.historyState, ...patch } }))
  }

  private async loadHistoryRevision(tabKey: string, rev: string): Promise<void> {
    const { vaultId, relPath } = parseNoteTabKey(tabKey)
    const reqId = ++this.revisionReqSeq
    this.patchHistory({ selectedRev: rev, selectedContent: null, loadingRevision: true, error: null })
    try {
      const res = (await this.host.ctx.callAction('revision', { ...vaultActionParam(vaultId), path: relPath, rev })) as NoteRevisionResult
      if (!this.mounted || this.revisionReqSeq !== reqId) return
      this.patchHistory({ selectedContent: res.content, loadingRevision: false })
    } catch (err) {
      if (!this.mounted || this.revisionReqSeq !== reqId) return
      this.patchHistory({ error: err instanceof Error ? err.message : String(err), loadingRevision: false })
    }
  }

  private async loadHistoryForTab(tabKey: string): Promise<void> {
    const { vaultId, relPath } = parseNoteTabKey(tabKey)
    const reqId = ++this.historyReqSeq
    this.patchHistory({ loadingHistory: true, error: null, entries: [], selectedRev: null, selectedContent: null })
    try {
      const res = (await this.host.ctx.callAction('history', { ...vaultActionParam(vaultId), path: relPath, limit: 50 })) as NoteHistoryResult
      if (!this.mounted || this.historyReqSeq !== reqId) return
      this.patchHistory({ gitAvailable: res.gitAvailable, canInitGit: res.canInitGit, entries: res.entries, loadingHistory: false })
      if (res.entries.length > 0) void this.loadHistoryRevision(tabKey, res.entries[0]!.rev)
    } catch (err) {
      if (!this.mounted || this.historyReqSeq !== reqId) return
      this.patchHistory({ error: err instanceof Error ? err.message : String(err), loadingHistory: false })
    }
  }

  openHistoryForTab = (tabKey: string): void => { this.patchHistory({ tabKey, open: true }); void this.loadHistoryForTab(tabKey) }
  closeHistory = (): void => { this.historyReqSeq += 1; this.revisionReqSeq += 1; this.patchHistory({ open: false }) }
  selectHistoryRev = (rev: string): void => { if (this.state.historyState.tabKey) void this.loadHistoryRevision(this.state.historyState.tabKey, rev) }

  initHistoryGit = (): void => {
    const { tabKey, initializingGit } = this.state.historyState
    if (!tabKey || initializingGit) return
    const { vaultId } = parseNoteTabKey(tabKey)
    this.patchHistory({ initializingGit: true, error: null })
    void (async () => {
      try {
        await this.host.ctx.callAction('init_git', vaultActionParam(vaultId))
        if (!this.mounted) return
        this.host.ctx.notify(notesGitInitializedNotice(this.host.locale), 'info')
        this.patchHistory({ initializingGit: false })
        await this.loadHistoryForTab(tabKey)
      } catch (err) {
        if (!this.mounted) return
        this.patchHistory({ error: err instanceof Error ? err.message : String(err), initializingGit: false })
      }
    })()
  }

  restoreHistoryRev = (rev: string): void => {
    const hs = this.state.historyState
    if (!hs.tabKey || hs.restoring) return
    const tabKey = hs.tabKey
    const { vaultId, relPath } = parseNoteTabKey(tabKey)
    const currentSha = this.state.sessionsByPath[tabKey]?.note?.sha256
    this.patchHistory({ restoring: true, error: null })
    void (async () => {
      try {
        const contentToRestore = hs.selectedRev === rev && hs.selectedContent !== null
          ? hs.selectedContent
          : ((await this.host.ctx.callAction('revision', { ...vaultActionParam(vaultId), path: relPath, rev })) as NoteRevisionResult).content
        await this.host.ctx.callAction('save', {
          ...vaultActionParam(vaultId), path: relPath, content: contentToRestore,
          ...(currentSha !== undefined ? { expectedSha256: currentSha } : {}),
        })
        if (!this.mounted) return
        const shortRev = hs.entries.find((e) => e.rev === rev)?.shortRev ?? rev.slice(0, 7)
        this.host.ctx.notify(notesHistoryRestoredNotice(shortRev, this.host.locale), 'info')
        this.patchHistory({ restoring: false, open: false })
        await Promise.all([this.fetchNote(tabKey, { forceResetDraft: true }), this.fetchIndex({ silent: true, vaultId, force: true })])
      } catch (err) {
        if (!this.mounted) return
        this.patchHistory({ error: err instanceof Error ? err.message : String(err), restoring: false })
      }
    })()
  }

  // --- Clipboard & AI Assistant ---
  copyNoteContent = async (tabKey: string): Promise<boolean> => {
    const sess = this.state.sessionsByPath[tabKey]
    const raw = sess?.editing ? sess.draftContent : sess?.note?.content
    if (raw === undefined) return false
    const effectiveTitle = (sess?.editing ? sess.draftTitle?.trim() : undefined) || sess?.note?.title || getNoteBasenameTitle(parseNoteTabKey(tabKey).relPath)
    const ok = await copyToClipboard(buildCopyableNoteMarkdown(raw, effectiveTitle))
    this.host.ctx.notify(resolveLocalizedText(ok ? NOTES_COPY.contentCopied : NOTES_COPY.copyContentFailed, this.host.locale), ok ? 'info' : 'error')
    return ok
  }

  copyNotePath = async (notePath: string): Promise<void> => {
    const ok = await copyToClipboard(notePath)
    this.host.ctx.notify(resolveLocalizedText(ok ? NOTES_COPY.pathCopied : NOTES_COPY.copyPathFailed, this.host.locale), ok ? 'info' : 'error')
  }

  private buildNoteContextRef(vaultId: string, relPath: string, title: string | undefined, suffix?: string, revision?: string): ContextReference {
    const label = (title ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 256) || getNoteBasenameTitle(relPath)
    const vaultLabel = this.host.vaults.find((v) => v.id === vaultId)?.label ?? vaultId
    const baseRefId = formatClientNoteRefId(vaultId, relPath)
    const baseHint = vaultId === NOTES_DEFAULT_VAULT_ID ? relPath : `${vaultLabel} · ${relPath}`
    return {
      provider: NOTES_CLIENT_PLUGIN_ID,
      id: suffix ? `${baseRefId}${suffix}` : baseRefId,
      label: suffix ? `${label} (${suffix.slice(1)})` : label,
      hint: suffix ? `${baseHint}${suffix}` : baseHint,
      icon: 'file-text',
      target: buildClientNoteDeepLinkTarget(relPath, vaultId, suffix?.slice(1), validateNoteRevision(revision)),
    }
  }

  openAssistant = (): void => {
    const hasTopLevel = this.host.conversations.some((c) => c.profileId === NOTES_CLIENT_PROFILE_ID && c.parentConversationId === undefined && (c.ownedBy ?? 'human') === 'human')
    const target = hasTopLevel ? `conversation:profile:${NOTES_CLIENT_PROFILE_ID}` : `agent:${NOTES_CLIENT_PROFILE_ID}`
    if (this.host.isSplit) this.host.ctx.openScreen(target)
    else this.host.ctx.openSplitScreen(target)
  }

  askAiForNote = (tabKey: string): void => {
    const sess = this.state.sessionsByPath[tabKey]
    if (sess?.editing) return
    const { vaultId, relPath } = parseNoteTabKey(tabKey)
    const title = sess?.note?.title ?? this.host.allNotes.find((n) => n.path === relPath)?.title
    this.host.ctx.openAgentStandby(NOTES_CLIENT_PROFILE_ID, { split: true, references: [this.buildNoteContextRef(vaultId, relPath, title)] })
  }

  private openStandbyForNoteSelection(vaultId: string, relPath: string, note: NoteReadResult, selectionText: string): void {
    const trimmed = selectionText.trim()
    if (!trimmed) return
    const located = locateSelectionLineRange(note.content, trimmed)
    if (located.kind === 'exact') {
      const suffix = located.startLine === located.endLine ? `#L${located.startLine}` : `#L${located.startLine}-L${located.endLine}`
      this.host.ctx.openAgentStandby(NOTES_CLIENT_PROFILE_ID, {
        split: true,
        references: [this.buildNoteContextRef(vaultId, relPath, note.title, suffix, note.sha256)],
      })
      return
    }
    this.host.ctx.openAgentStandby(NOTES_CLIENT_PROFILE_ID, {
      split: true,
      references: [this.buildNoteContextRef(vaultId, relPath, note.title)],
      appendText: `${formatSelectionQuote(located.excerpt)}\n\n`,
    })
  }

  askAiForSelection = async (
    tabKey: string,
    selectionText: string,
    options?: CompleteEditOptions,
  ): Promise<void> => {
    const trimmed = selectionText.trim()
    if (!trimmed) return
    const sess = this.state.sessionsByPath[tabKey]
    if (!sess?.note) return
    if (sess.editing) {
      const completed = await this.completeEdit(tabKey, options)
      if (!completed.ok) return
      this.openStandbyForNoteSelection(completed.vaultId, completed.path, completed.note, trimmed)
      return
    }
    const { vaultId, relPath } = parseNoteTabKey(tabKey)
    this.openStandbyForNoteSelection(vaultId, relPath, sess.note, trimmed)
  }

  searchNotesForLink = async (searchQuery: string): Promise<NoteLinkCompleterItem[]> => {
    const res = (await this.host.ctx.callAction('search', { query: searchQuery, limit: 15 })) as NotesSearchResult
    return (Array.isArray(res?.hits) ? res.hits : []).map((hit) => ({
      vault: hit.vault, vaultLabel: this.host.vaults.find((v) => v.id === hit.vault)?.label ?? hit.vault, path: hit.path, title: hit.title,
    }))
  }

  isCreating(): boolean { return this.creatingInFlight }
}
