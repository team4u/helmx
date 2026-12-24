import type { MouseEvent } from 'react'
import type {
  ContextReference,
  ConversationSummary,
  HelmxLocale,
  PluginClientContext,
} from '@helmx/protocol/browser'
import { copyToClipboard, resolveLocalizedText } from '@helmx/ui'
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
  notesVaultLinkedNotice,
} from './copy.ts'
import { buildCopyableNoteMarkdown, validateClientNoteTitle, type NoteTitleValidationError } from './note-title.ts'
import {
  clearNotesVaultIndexOfflineState,
  takeNotesDocumentSeed,
  ensureNotesVaultIndex,
  ensureNotesVaults,
  invalidateNotesCacheForMetaRev,
  invalidateNotesVaultIndex,
  seedNotesDocument,
} from './notes-cache.ts'
import { subscribeNotesWatch } from './notes-watch.ts'
import { formatSelectionQuote, locateSelectionLineRange } from './selection-quote.ts'
import type { NoteViewportSnapshot } from './viewport-anchor.ts'
import type { NoteLinkCompleterItem } from './NoteLinkCompleter.tsx'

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
export type CompleteEditResult =
  | { readonly ok: true; readonly vaultId: string; readonly path: string; readonly note: NoteReadResult }
  | { readonly ok: false }

export interface CompleteEditOptions {
  onBeforeExitEdit?: () => NoteViewportSnapshot | null | void
}

interface TitleRenameOptions {
  nextFocus?: 'title' | 'body' | null
}

interface HistoryState {
  gitAvailable: boolean; canInitGit: boolean; initializingGit: boolean
  entries: NoteHistoryEntry[]; selectedRev: string | null; selectedContent: string | null
  loadingHistory: boolean; loadingRevision: boolean; restoring: boolean; error: string | null; notice?: string
}

export interface NotesWorkspaceState {
  document: NoteTabSession | undefined
  watchError?: string
  refreshing: boolean
  creating: boolean
  deleting: boolean
  pendingReload: boolean
  pendingClose: boolean
  pendingDelete: PendingDeleteTarget | null
  pendingDeleteAssets: PendingDeleteAssetsState
  deleteOrphanAssetsChecked: boolean
  history?: HistoryState
  anchorRequest: number
  remoteSearchState: { key: string; hits: NoteSearchHit[] } | null
}

export interface NotesWorkspaceHostBridge {
  ctx: PluginClientContext
  locale: HelmxLocale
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
  activeVaultOffline: boolean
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
export const INITIAL_HISTORY: HistoryState = {
  gitAvailable: false, canInitGit: false, initializingGit: false,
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

interface DocumentResources {
  stagedAssets: Set<string>
  uploadedAssets: Set<string>
  resolveImage?: NonNullable<MarkdownViewProps['resolveImage']>
  autosaveTimer?: ReturnType<typeof setTimeout>
  compositionTimer?: ReturnType<typeof setTimeout>
  save?: Promise<boolean>
  rename?: Promise<string | null>
  completion?: { closing: boolean; result: Promise<CompleteEditResult> }
  replaceFrom?: string
  initialViewport?: NoteViewportSnapshot
  composing?: boolean
  remote?: { note: NoteReadResult; baseSha256: string | undefined }
  recheck?: boolean
  reloading?: boolean
  readSeq: number
  historySeq: number
  revisionSeq: number
}

const openNotesStores = new Set<NotesWorkspaceStore>()
const previewListeners = new Set<() => void>()

export function subscribeNotePreviews(listener: () => void): () => void {
  previewListeners.add(listener)
  return () => { previewListeners.delete(listener) }
}

function notifyNotePreviews(): void {
  for (const listener of previewListeners) listener()
}

export function getOpenNoteContent(vaultId: string, path: string): string | undefined {
  let saved: string | undefined
  for (const store of openNotesStores) {
    const session = store.getSnapshot().document
    if (session?.vaultId !== vaultId || session.path !== path) continue
    if (session.editing) return session.draftContent
    saved ??= session.note?.content
  }
  return saved
}

export class NotesWorkspaceStore {
  host: NotesWorkspaceHostBridge
  state: NotesWorkspaceState
  assetCache: VaultAssetBlobCache
  private listeners = new Set<() => void>()
  private mounted = true
  private prevMetaRev: number | null = null

  private document?: DocumentResources
  private linkOpenSeq = 0
  private searchTimer: ReturnType<typeof setTimeout> | null = null
  private indexReqSeq = 0
  private deleteInspectReqSeq = 0
  private searchReqSeq = 0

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
    if (tabKey === this.activeKey && this.host.closeHostTab) this.host.closeHostTab(options)
    else this.closeHostDocumentTarget(target, options)
  }

  constructor(host: NotesWorkspaceHostBridge) {
    this.host = host
    this.assetCache = new VaultAssetBlobCache((routePath, init) => this.host.ctx.fetchRoute(routePath, init))
    this.state = {
      document: undefined,
      refreshing: false,
      creating: false,
      deleting: false,
      pendingReload: false,
      pendingClose: false,
      pendingDelete: null,
      pendingDeleteAssets: EMPTY_DELETE_ASSETS,
      deleteOrphanAssetsChecked: true,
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
    const previousDocument = this.state.document
    this.state = next
    if (this.mounted) {
      if (next.document !== previousDocument) notifyNotePreviews()
      for (const l of [...this.listeners]) { try { l() } catch {} }
    }
  }

  syncHost(host: NotesWorkspaceHostBridge): void {
    if (host.hostTabActive !== this.host.hostTabActive || host.selectedPath !== this.host.selectedPath || host.activeVaultId !== this.host.activeVaultId) {
      this.linkOpenSeq += 1
    }
    this.host = host
  }

  private beforeUnload = (event: BeforeUnloadEvent): void => {
    if (!isNoteSessionDirty(this.state.document)) return
    event.preventDefault()
    event.returnValue = ''
  }

  markMounted(): void {
    this.mounted = true
    openNotesStores.add(this)
    if (this.state.document) notifyNotePreviews()
    if (typeof window !== 'undefined') window.addEventListener('beforeunload', this.beforeUnload)
  }

  pause(): void {
    this.linkOpenSeq += 1
    if (this.searchTimer !== null) { clearTimeout(this.searchTimer); this.searchTimer = null }
    this.searchReqSeq += 1
    if (this.mounted) this.flushEditingTabIfDirty(this.activeKey)
  }

  dispose(): void {
    this.mounted = false
    openNotesStores.delete(this)
    if (this.state.document) notifyNotePreviews()
    if (typeof window !== 'undefined') window.removeEventListener('beforeunload', this.beforeUnload)
    this.linkOpenSeq += 1
    this.searchReqSeq += 1
    this.deleteInspectReqSeq += 1
    if (this.searchTimer !== null) { clearTimeout(this.searchTimer); this.searchTimer = null }
    this.assetCache.disposeAll()
    // StrictMode replays setup in the same turn. Keep the session that already
    // consumed its seed until a real unmount has left the store detached.
    queueMicrotask(() => { if (!this.mounted) this.releaseDocument() })
  }

  private releaseDocument(): void {
    const doc = this.document
    if (!doc) return
    this.resetEditorResources(doc)
    this.document = undefined
    this.setState({ document: undefined, pendingClose: false, pendingReload: false, history: undefined })
  }

  // --- Primitive state mutators ---
  private get activeKey(): string { return this.state.document?.key ?? '' }

  private getSession(key: string): NoteTabSession | undefined {
    return this.state.document?.key === key ? this.state.document : undefined
  }

  private patchSession(key: string, updater: (current: NoteTabSession) => NoteTabSession): void {
    const current = this.getSession(key)
    if (current === undefined) return
    const next = updater(current)
    if (next !== current) this.setState({ document: next })
  }

  private resources(key: string): DocumentResources | undefined {
    return key === this.activeKey ? this.document : undefined
  }

  private isNoteWriteInFlight(): boolean {
    return Boolean(this.document?.save || this.document?.rename || this.document?.completion)
  }

  consumeInitialReadViewportSnapshot = (key: string): NoteViewportSnapshot | null => {
    const doc = this.resources(key)
    const snapshot = doc?.initialViewport ?? null
    if (doc) doc.initialViewport = undefined
    return snapshot
  }

  private clearAutoSaveTimer(doc: DocumentResources): void {
    clearTimeout(doc.autosaveTimer)
    doc.autosaveTimer = undefined
  }

  private clearCompositionTimer(doc: DocumentResources): void {
    clearTimeout(doc.compositionTimer)
    doc.compositionTimer = undefined
  }

  private resetEditorResources(doc: DocumentResources): void {
    this.clearAutoSaveTimer(doc)
    this.clearCompositionTimer(doc)
    doc.remote = undefined
    doc.composing = false
    doc.stagedAssets.clear()
    doc.uploadedAssets.clear()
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
  syncSelection(): void {
    const { activeVaultId, selectedPath } = this.host
    const key = makeNoteTabKey(activeVaultId, selectedPath)
    if (!key) {
      this.releaseDocument()
      return
    }
    // Done may save to the renamed file before replacing the host tab.
    if (key === this.document?.replaceFrom) return
    const pending = takeNotesDocumentSeed(key)
    if (key !== this.activeKey) {
      this.releaseDocument()
      this.document = { stagedAssets: new Set(), uploadedAssets: new Set(), readSeq: 0, historySeq: 0, revisionSeq: 0 }
      this.setState({ document: makeEmptySession(key) })
      this.expandDirAndAncestors(getParentFolder(selectedPath))
    }
    const doc = this.document!
    doc.replaceFrom = undefined
    const current = this.getSession(key)
    if (current?.note || current?.loading || current?.error) {
      if (pending && !pending.editing && !current.editing) this.applyLinkedNote(key, pending.note)
      return
    }
    if (!pending) {
      void this.fetchNote(key)
      return
    }
    const { note, editing = false, initialFocus, viewportSnapshot } = pending
    if (viewportSnapshot) doc.initialViewport = viewportSnapshot
    const draftContent = editing ? pending.draftContent ?? note.content : note.content
    const focus = editing ? initialFocus ?? null : null
    this.patchSession(key, (s) => ({ ...s, note, ...cleanSessionFields(note, editing, focus), draftContent }))
    if (draftContent !== note.content) this.scheduleAutoSave(doc)
    if (editing) this.host.pinHostTab?.()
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

    void this.fetchVaults()
    void this.fetchIndex({ silent: true })
    if (this.host.hostTabActive && this.state.document?.vaultId === this.host.activeVaultId) this.recheckDocument()
  }

  captureReadViewport?: () => NoteViewportSnapshot | null

  watchVault(vault: string, signal: AbortSignal): void {
    if (!this.host.ctx.requestChannelTicket) {
      this.setState({ watchError: resolveLocalizedText(NOTES_COPY.watchUnsupported, this.host.locale) })
      return
    }
    if (this.state.watchError) this.setState({ watchError: undefined })
    subscribeNotesWatch(this.host.ctx, vault, signal, (change, refreshIndex) => {
      if (signal.aborted) return
      if (change instanceof Error) {
        this.setState({ watchError: `${resolveLocalizedText(NOTES_COPY.watchFailed, this.host.locale)} ${change.message}` })
        return
      }
      if (this.state.watchError) this.setState({ watchError: undefined })
      const ready = change.type === 'ready'
      if (refreshIndex && (ready || change.tree || change.overflow)) {
        void this.fetchIndex({ silent: true, force: true, live: true, vaultId: vault })
      }
      const session = this.state.document
      if (session?.vaultId === vault && this.host.activeVaultId === vault) {
        // The initial read may have completed before coverage was established.
        const affected = ready || change.overflow || change.paths.some((path) =>
          path === '' || session.path === path || session.path.startsWith(`${path.replace(/\/$/, '')}/`))
        if (affected) this.recheckDocument()
      }
    })
  }

  private recheckDocument(): void {
    const doc = this.document
    if (!doc) return
    if (this.isNoteWriteInFlight() || doc.reloading) {
      doc.recheck = true
      return
    }
    doc.recheck = false
    void this.fetchNote(this.activeKey, { silent: true, live: true })
  }

  private drainRecheck(doc: DocumentResources): void {
    if (this.document === doc && doc.recheck && this.mounted && this.host.hostTabActive) this.recheckDocument()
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

  fetchIndex = async (opts: { silent?: boolean; live?: boolean; vaultId?: string; force?: boolean } = {}): Promise<void> => {
    const targetVaultId = opts.vaultId ?? this.host.activeVaultId
    const reqId = ++this.indexReqSeq
    if (!opts.silent) this.setState({ refreshing: true })
    try {
      await ensureNotesVaultIndex(this.host.ctx, targetVaultId, { metaRev: this.host.metaRev, live: opts.live, force: opts.force === true })
    } finally {
      if (reqId === this.indexReqSeq) this.setState({ refreshing: false })
    }
  }

  private refreshVaultIndex(vaultId: string): void {
    invalidateNotesVaultIndex(vaultId)
    void this.fetchIndex({ silent: true, vaultId, force: true })
  }

  clearIndexOfflineState = (vaultId: string): void => clearNotesVaultIndexOfflineState(vaultId)

  selectVault = (nextVaultId: string): void => {
    const normalized = normalizeClientVaultId(nextVaultId)
    if (normalized === this.host.activeVaultId) return
    this.flushEditingTabIfDirty(this.activeKey)
    if (!this.host.isSplit) {
      if (normalized === NOTES_DEFAULT_VAULT_ID) this.host.clearPersistedVaultId()
      else this.host.setPersistedVaultId(normalized)
    }
    if (this.host.selectedPath !== '') {
      this.openHostDocument(buildClientNotesListTarget(normalized), { history: 'push' })
      return
    }
    this.host.updateParams({ vault: normalized === NOTES_DEFAULT_VAULT_ID ? undefined : normalized, folder: undefined, path: undefined, anchor: undefined, revision: undefined })
  }

  addVault = async (spec: { nodeId?: string; path: string; label?: string }): Promise<NotesVaultInfo> => {
    const cleanNodeId = spec.nodeId?.trim()
    const created = (await this.host.ctx.callAction('add_vault', {
      path: spec.path,
      ...(cleanNodeId && cleanNodeId !== 'local' ? { nodeId: cleanNodeId } : {}),
      ...(spec.label?.trim() ? { label: spec.label.trim() } : {}),
    })) as NotesVaultInfo
    await this.fetchVaults({ force: true })
    if (this.mounted) {
      this.host.ctx.notify(notesVaultLinkedNotice(created.label, this.host.locale), 'success')
      this.selectVault(created.id)
    }
    return created
  }

  renameVault = async (id: string, label: string): Promise<NotesVaultInfo> => {
    const updated = (await this.host.ctx.callAction('update_vault', { id, label })) as NotesVaultInfo
    await this.fetchVaults({ force: true })
    return updated
  }


  removeVault = async (id: string): Promise<void> => {
    await this.host.ctx.callAction('remove_vault', { id })
    invalidateNotesVaultIndex(id)
    if (this.host.activeVaultId === id) this.selectVault(NOTES_DEFAULT_VAULT_ID)
    await this.fetchVaults({ force: true })
  }

  setQuery = (nextQuery: string): void => {
    if (!nextQuery) this.host.clearQueryPersisted()
    else this.host.setQueryPersisted(nextQuery)
  }

  resetFilters = (): void => this.host.clearQueryPersisted()

  toggleDir = (dirPath: string): void => {
    const norm = normalizeFolderParam(dirPath)
    if (!norm) return
    const cur = this.host.persistedExpandedDirs
    this.host.writeExpandedDirs(cur.includes(norm) ? cur.filter((d) => d !== norm) : [...cur, norm])
  }

  selectAllNotes = (): void => this.selectFolder('')

  selectFolder = (dirPath: string): void => {
    const folder = normalizeFolderParam(dirPath)
    this.expandDirAndAncestors(folder)
    if (this.host.selectedPath) {
      this.flushEditingTabIfDirty(this.activeKey)
      this.openHostDocument(buildClientNotesListTarget(this.host.activeVaultId, { folder }), { history: 'push' })
    } else if (folder !== this.host.folder) {
      this.host.updateParams({ folder: folder || undefined })
    }
  }

  refresh = (): void => {
    void this.fetchVaults({ force: true })
    void this.fetchIndex({ force: true })
  }

  // --- Assets ---
  collectOtherOpenDraftAssets = (excludeTabKey: string): Set<string> => {
    const { vaultId } = parseNoteTabKey(excludeTabKey)
    const used = new Set<string>()
    for (const store of openNotesStores) {
      const session = store.state.document
      if (store !== this && session?.editing && session.vaultId === vaultId && session.key !== excludeTabKey) {
        for (const path of extractAllNoteAssetPaths(session.path, session.draftContent)) used.add(path)
      }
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

  stageRemoveAssetForNote = (key: string, path: string): void => {
    if (path) this.resources(key)?.stagedAssets.add(path)
  }

  downloadAsset = async (assetPath: string, filename?: string, vaultId?: string): Promise<void> => {
    try {
      await downloadVaultAsset((p, init) => this.host.ctx.fetchRoute(p, init), assetPath, filename, vaultId ?? this.host.activeVaultId)
    } catch (err) {
      this.host.ctx.notify(notesAssetDownloadFailed(err, this.host.locale), 'error')
    }
  }

  uploadAssetForNote = async (tabKey: string, file: File): Promise<UploadedVaultAsset> => {
    const doc = this.resources(tabKey)
    const { vaultId, relPath } = parseNoteTabKey(tabKey)
    try {
      const uploaded = await uploadVaultAssetFile((p, init) => this.host.ctx.fetchRoute(p, init), file, relPath, vaultId)
      if (doc && this.mounted && this.document === doc && this.state.document?.editing) doc.uploadedAssets.add(uploaded.path)
      else void this.cleanupUnusedAssetsSilently([uploaded.path], tabKey)
      return uploaded
    } catch (err) {
      this.host.ctx.notify(notesAssetUploadFailed(err, this.host.locale), 'error')
      throw err
    }
  }

  getResolveImageForNote = (tabKey: string): NonNullable<MarkdownViewProps['resolveImage']> => {
    const doc = this.resources(tabKey)
    if (doc?.resolveImage) return doc.resolveImage
    const { vaultId, relPath } = parseNoteTabKey(tabKey)
    const resolveImage: NonNullable<MarkdownViewProps['resolveImage']> = async (src, signal) => {
      const path = resolveRelativeAssetPath(relPath, src, { allowAnyVaultFolder: vaultId !== NOTES_DEFAULT_VAULT_ID })
      if (!path) return null
      const acquired = await this.assetCache.acquire(path, signal, vaultId)
      return acquired ? { url: acquired.url, mime: acquired.mime, dispose: acquired.release } : null
    }
    if (doc) doc.resolveImage = resolveImage
    return resolveImage
  }

  // --- Editor Autosave, Live Sync, Rename, Complete, Reload ---
  private async flushSave(doc: DocumentResources, overwriteSha256?: string, calledByRename = false): Promise<boolean> {
    this.clearAutoSaveTimer(doc)
    while (this.mounted && this.document === doc) {
      if (!calledByRename && doc.rename) {
        if (await doc.rename === null) return false
        continue
      }
      if (doc.save) {
        if (!(await doc.save)) return false
        continue
      }
      if (!this.state.document?.editing || this.state.document.error || doc.reloading || doc.composing) return false
      if (!isNoteContentDirty(this.state.document) && !(overwriteSha256 && this.state.document.saveConflict)) return true
      doc.save = this.saveDraft(doc, overwriteSha256).finally(() => { doc.save = undefined; this.drainRecheck(doc) })
      if (!(await doc.save)) return false
      overwriteSha256 = undefined
    }
    return false
  }

  private async saveDraft(doc: DocumentResources, overwriteSha256: string | undefined): Promise<boolean> {
    const session = this.state.document
    if (!session?.note) return false
    const { key, note, draftContent, reloadSeq, vaultId } = session
    const expectedSha256 = overwriteSha256 ?? note.sha256
    this.patchSession(key, (s) => ({ ...s, saving: true, saveConflict: false, saveError: undefined }))
    try {
      const result = await this.host.ctx.callAction('save', {
        ...vaultActionParam(vaultId), path: note.path, content: draftContent,
        ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
      }) as NoteSaveResult
      if (this.document !== doc || this.getSession(key)?.reloadSeq !== reloadSeq) return false
      doc.remote = undefined
      const totalLines = countSavedLines(result.content)
      this.patchSession(key, (s) => ({
        ...s,
        note: { ...note, ...result, totalLines, startLine: totalLines === 0 ? 0 : 1, endLine: totalLines, hasMore: false },
        draftContent: s.draftContent === draftContent ? result.content : s.draftContent,
        previousDiskContent: undefined, saving: false, lastSavedAt: Date.now(),
      }))
      return true
    } catch (err) {
      if (this.document === doc && this.getSession(key)?.reloadSeq === reloadSeq) {
        const conflict = isConflictError(err)
        this.patchSession(key, (s) => ({ ...s, saving: false, saveConflict: conflict, saveError: conflict ? undefined : notesActionFailed(err, this.host.locale) }))
      }
      return false
    }
  }

  private scheduleAutoSave(doc: DocumentResources): void {
    this.clearAutoSaveTimer(doc)
    doc.autosaveTimer = setTimeout(() => { doc.autosaveTimer = undefined; void this.flushSave(doc) }, this.host.autoSaveDelayMs)
  }

  private flushEditingTabIfDirty(key: string): void {
    const doc = this.resources(key)
    const session = this.getSession(key)
    if (doc && !doc.composing && !session?.error && isNoteContentDirty(session) && !session?.saveConflict && session?.saveError === undefined) void this.flushSave(doc)
  }

  private reconcileRemoteIntoEditing(doc: DocumentResources, note: NoteReadResult, baseSha256: string | undefined): void {
    const key = this.activeKey
    this.patchSession(key, (s) => {
      if (!s.editing) return s
      doc.remote = undefined
      if (note.sha256 === s.note?.sha256 && note.content === s.note?.content) {
        if (s.error && isNoteContentDirty(s) && !s.saveConflict) this.scheduleAutoSave(doc)
        return s.error || s.loading ? { ...s, error: undefined, loading: false } : s
      }
      if (baseSha256 !== undefined && s.note?.sha256 !== baseSha256) return s
      if (doc.composing || doc.compositionTimer !== undefined) {
        doc.remote = { note, baseSha256 }
        return s
      }
      if (s.saveConflict || isNoteSessionDirty(s) || s.titleError !== undefined || doc.autosaveTimer !== undefined) {
        this.clearAutoSaveTimer(doc)
        return { ...s, loading: false, error: undefined, saveConflict: true, saveError: undefined }
      }
      return { ...s, note, ...cleanSessionFields(note, true, s.initialEditFocus), reloadSeq: s.reloadSeq + 1, previousDiskContent: s.note?.content }
    })
  }

  setEditorComposing = (key: string, composing: boolean): void => {
    const doc = this.resources(key)
    if (!doc) return
    if (doc.composing === composing) return
    doc.composing = composing
    this.clearCompositionTimer(doc)
    if (composing) { this.clearAutoSaveTimer(doc); return }
    if (!doc.remote) {
      const session = this.getSession(key)
      if (isNoteContentDirty(session) && !session?.saveConflict && !session?.error) this.scheduleAutoSave(doc)
      return
    }
    doc.compositionTimer = setTimeout(() => {
      doc.compositionTimer = undefined
      if (this.document !== doc || !doc.remote) return
      if (this.isNoteWriteInFlight()) {
        doc.remote = undefined
        doc.recheck = true
        return
      }
      const { note, baseSha256 } = doc.remote
      doc.remote = undefined
      this.reconcileRemoteIntoEditing(doc, note, baseSha256)
    }, 0)
  }

  fetchNote = async (tabKey: string, opts: { silent?: boolean; live?: boolean; forceResetDraft?: boolean } = {}): Promise<void> => {
    const doc = this.resources(tabKey)
    if (!doc) return
    const { vaultId, relPath } = parseNoteTabKey(tabKey)
    const reqId = ++doc.readSeq
    const initial = this.getSession(tabKey)
    const baseSha256 = initial?.note?.sha256
    const canApply = (): boolean => {
      if (this.document !== doc || doc.readSeq !== reqId) return false
      const current = this.getSession(tabKey)
      if (opts.silent && (this.isNoteWriteInFlight() || current?.note?.sha256 !== baseSha256)) {
        doc.recheck = true
        this.drainRecheck(doc)
        return false
      }
      // A delayed confirmation only covers the draft visible when the reload began.
      return !opts.forceResetDraft || (!doc.composing && initial?.draftContent === current?.draftContent && initial?.draftTitle === current?.draftTitle)
    }

    if (!opts.silent && !initial?.note) {
      this.patchSession(tabKey, (s) => ({ ...s, loading: true, error: undefined }))
    }
    try {
      const res = (await this.host.ctx.callAction('read', { ...vaultActionParam(vaultId), path: relPath, ...(opts.live ? { live: true } : {}) })) as NoteReadResult
      if (!canApply()) return
      if (this.getSession(tabKey)?.editing && !opts.forceResetDraft) {
        this.reconcileRemoteIntoEditing(doc, res, baseSha256)
        return
      }
      const session = this.getSession(tabKey)
      if (!session?.editing && session?.note && session.note.content !== res.content) {
        doc.initialViewport = this.captureReadViewport?.() ?? undefined
      }
      if (opts.forceResetDraft) { doc.remote = undefined; this.clearCompositionTimer(doc) }
      this.patchSession(tabKey, (s) => {
        if (s.editing && !opts.forceResetDraft) return s
        if (opts.forceResetDraft) return { ...s, note: res, ...cleanSessionFields(res, s.editing, s.initialEditFocus), reloadSeq: s.reloadSeq + 1 }
        const externalContent = opts.silent && s.note?.sha256 !== res.sha256 && s.note?.content !== res.content ? s.note?.content : undefined
        return { ...s, note: res, loading: false, error: undefined, ...(externalContent !== undefined ? { previousDiskContent: externalContent } : {}) }
      })
    } catch (err) {
      if (!canApply()) return
      this.patchSession(tabKey, (s) => {
        this.clearAutoSaveTimer(doc)
        doc.remote = undefined
        return { ...s, loading: false, error: err instanceof Error ? err.message : String(err) }
      })
    }
  }

  createNote = async (overrideFolder?: string, copyContent?: string): Promise<void> => {
    if (this.state.creating) return
    this.setState({ creating: true })
    if (copyContent === undefined) this.flushEditingTabIfDirty(this.activeKey)

    const targetVaultId = this.host.activeVaultId
    const targetFolder = normalizeFolderParam(overrideFolder ?? this.host.folder)
    try {
      const created = (await this.host.ctx.callAction('create', {
        ...vaultActionParam(targetVaultId),
        ...(targetFolder ? { folder: targetFolder } : {}),
        title: resolveLocalizedText(NOTES_COPY.defaultNewNoteTitle, this.host.locale),
        ...(copyContent !== undefined ? { content: copyContent } : {}),
      })) as NoteReadResult
      if (!this.mounted) return
      const createdTabKey = makeNoteTabKey(targetVaultId, created.path)
      this.expandDirAndAncestors(getParentFolder(created.path))
      seedNotesDocument(createdTabKey, { note: created, editing: true, initialFocus: 'title' })
      this.refreshVaultIndex(targetVaultId)
      this.openHostDocument(buildClientNoteDeepLinkTarget(created.path, targetVaultId), { tabMode: 'pinned', history: 'push' })
    } catch (err) {
      if (this.mounted) this.host.ctx.notify(notesActionFailed(err, this.host.locale), 'error')
    } finally {
      this.setState({ creating: false })
    }
  }

  saveCopy = (): void => {
    const session = this.state.document
    if (!session?.note || this.document?.composing) return
    void this.createNote('', session.editing ? session.draftContent : session.note.content)
  }

  startEdit = (tabKey: string, focusTarget: 'title' | 'body' = 'body'): void => {
    const sess = this.getSession(tabKey)
    if (!sess?.note || sess.editing || sess.error) return
    const doc = this.resources(tabKey)
    if (doc) this.resetEditorResources(doc)
    this.patchSession(tabKey, (s) => ({ ...s, ...cleanSessionFields(s.note, true, focusTarget) }))
    this.host.pinHostTab?.()
  }

  setDraftTitle = (tabKey: string, value: string): void => {
    const cur = this.getSession(tabKey)
    if (!cur) return
    const val = validateClientNoteTitle(value)
    const nextSession: NoteTabSession = {
      ...cur, draftTitle: value, titleError: val && val !== 'empty' ? resolveTitleErr(val, this.host.locale) : undefined,
    }
    this.setState({ document: nextSession })
  }

  setDraftContent = (tabKey: string, value: string): void => {
    const cur = this.getSession(tabKey)
    if (!cur) return
    const nextSession: NoteTabSession = { ...cur, draftContent: value, saveError: undefined }
    this.setState({ document: nextSession })
    const contentDirty = isNoteContentDirty(nextSession)
    const doc = this.resources(tabKey)
    if (!doc) return
    if (contentDirty && !nextSession.error && !doc.composing && nextSession.editing && !nextSession.saveConflict && !doc.rename && !doc.save) this.scheduleAutoSave(doc)
    else this.clearAutoSaveTimer(doc)
  }

  private rebaseDocument(session: NoteTabSession, path: string, note: NoteReadResult | undefined, nextFocus?: 'title' | 'body' | null): NoteTabSession {
    const doc = this.document!
    const key = makeNoteTabKey(session.vaultId, path)
    if (key !== session.key) {
      doc.replaceFrom ??= session.key
      doc.resolveImage = undefined
      doc.readSeq += 1
      doc.recheck = this.isNoteWriteInFlight()
      doc.remote = undefined
      this.clearCompositionTimer(doc)
      this.closeHistory()
    }
    const next = { ...session, key, path, note, ...(nextFocus !== undefined ? { initialEditFocus: nextFocus } : {}) }
    this.setState({ document: next })
    return next
  }

  private replaceHostTab(doc: DocumentResources, session: NoteTabSession, viewport?: NoteViewportSnapshot | null): boolean {
    const origin = doc.replaceFrom
    if (!origin || origin === session.key) return false
    if (session.note) {
      // Both stages normally rebind the frame. A replaced frame can also mount cold.
      seedNotesDocument(session.key, {
        note: session.note, editing: session.editing, draftContent: session.draftContent, initialFocus: session.initialEditFocus,
        viewportSnapshot: viewport,
      })
    }
    const old = parseNoteTabKey(origin)
    this.openHostDocument(buildClientNoteDeepLinkTarget(session.path, session.vaultId), {
      tabMode: 'pinned', history: 'replace', replaceTarget: buildClientNoteDeepLinkTarget(old.relPath, old.vaultId),
    })
    return true
  }

  commitTitleRename = (key: string, options?: TitleRenameOptions): Promise<string | null> => {
    const doc = this.resources(key)
    if (!doc || doc.completion) return Promise.resolve(null)
    return this.renameTitle(doc, options)
  }

  private renameTitle(doc: DocumentResources, options?: TitleRenameOptions): Promise<string | null> {
    if (doc.rename) return doc.rename
    doc.rename = this.writeTitle(doc, options).finally(() => { doc.rename = undefined; this.drainRecheck(doc) })
    return doc.rename
  }

  private async writeTitle(doc: DocumentResources, options?: TitleRenameOptions): Promise<string | null> {
    const current = this.state.document
    if (this.document !== doc || !current?.note || !current.editing || current.draftTitle === undefined || current.error || current.saveConflict || doc.composing) return null
    const title = current.draftTitle.replace(/[\r\n]+/g, ' ').trim() || current.note.title
    if (title === current.note.title) {
      this.patchSession(current.key, (s) => s.draftTitle === title && s.titleError === undefined ? s : { ...s, draftTitle: title, titleError: undefined })
      return current.key
    }
    const invalid = validateClientNoteTitle(title)
    if (invalid && invalid !== 'empty') {
      this.patchSession(current.key, (s) => ({ ...s, titleError: resolveTitleErr(invalid, this.host.locale) }))
      return null
    }
    if (!(await this.flushSave(doc, undefined, true)) || !this.mounted || this.document !== doc) return null
    const session = this.getSession(current.key)
    if (!session?.note || !session.editing) return null

    this.patchSession(session.key, (s) => ({ ...s, renamingTitle: true, titleError: undefined }))
    try {
      const result = await this.host.ctx.callAction('rename', { ...vaultActionParam(session.vaultId), path: session.path, title }) as NoteRenameResult
      const latest = this.getSession(session.key)
      if (!this.mounted || this.document !== doc || !latest?.note) return null
      if (typeof result?.path !== 'string' || !result.path.trim()) throw new Error('Rename returned an invalid note path')
      const note = { ...latest.note, path: result.path, title: result.title, modifiedAt: result.modifiedAt, size: result.size }
      const updated = this.rebaseDocument({
        ...latest,
        draftTitle: latest.draftTitle === current.draftTitle ? result.title : latest.draftTitle,
        renamingTitle: false, lastSavedAt: Date.now(),
      }, result.path, note, options?.nextFocus)
      // Done and close must settle drafts against the final file path before the host changes tabs.
      if (!updated.completing) {
        this.replaceHostTab(doc, updated)
        if (isNoteContentDirty(updated) && !updated.saveConflict && !updated.error) this.scheduleAutoSave(doc)
      }
      this.refreshVaultIndex(session.vaultId)
      return updated.key
    } catch (err) {
      if (this.document !== doc) return null
      const titleError = isAlreadyExistsError(err) ? resolveLocalizedText(NOTES_EDITOR_COPY.titleAlreadyExistsError, this.host.locale) : notesActionFailed(err, this.host.locale)
      this.patchSession(session.key, (s) => ({ ...s, renamingTitle: false, titleError }))
      const after = this.getSession(session.key)
      if (isNoteContentDirty(after) && !after?.saveConflict && !after?.completing) this.scheduleAutoSave(doc)
      return null
    }
  }

  completeEdit = (key: string, options?: CompleteEditOptions): Promise<CompleteEditResult> => {
    const doc = this.resources(key)
    if (!doc || !this.state.document?.editing || doc.completion) return Promise.resolve({ ok: false })
    return this.startCompletion(doc, key, false, options)
  }

  private startCompletion(doc: DocumentResources, key: string, closing: boolean, options?: CompleteEditOptions): Promise<CompleteEditResult> {
    const result = Promise.resolve().then(() => this.finishEdit(doc, options)).finally(() => {
      doc.completion = undefined
      this.drainRecheck(doc)
      if (this.document === doc && this.state.document?.completing) this.patchSession(this.activeKey, (s) => ({ ...s, completing: false }))
    })
    doc.completion = { closing, result }
    this.patchSession(key, (s) => ({ ...s, completing: true }))
    return result
  }

  private async finishEdit(doc: DocumentResources, options?: CompleteEditOptions): Promise<CompleteEditResult> {
    for (let pass = 0; pass < 10; pass += 1) {
      if (!(await this.flushSave(doc)) || !this.mounted || this.document !== doc) break
      const current = this.state.document
      if (!current?.editing || !current.note || current.saveConflict || current.saveError !== undefined) break
      if (hasPendingTitleRename(current)) {
        if (await this.renameTitle(doc, { nextFocus: null }) === null) break
        continue
      }
      if (isNoteSessionDirty(current) || current.titleError !== undefined) break

      const viewport = options?.onBeforeExitEdit?.() ?? null
      const candidates = this.collectAssetsToReclaim(doc, current)
      this.resetEditorResources(doc)
      const next = { ...current, ...cleanSessionFields(current.note, false) }
      this.setState({ document: next })
      const closing = doc.completion?.closing === true
      const replaced = !closing && this.replaceHostTab(doc, next, viewport)
      this.refreshVaultIndex(next.vaultId)
      void this.cleanupUnusedAssetsSilently(candidates, next.key).then((count) => {
        if (count > 0 && this.mounted) this.host.ctx.notify(notesSavedNotice(current.note!.title, this.host.locale, count), 'success')
      })
      if (!replaced && !closing) doc.recheck = true
      return { ok: true, vaultId: next.vaultId, path: current.note.path, note: current.note }
    }
    return { ok: false }
  }

  saveEdit = async (key: string, overwriteSha256?: string): Promise<void> => {
    const doc = this.resources(key)
    if (!doc || !(await this.flushSave(doc, overwriteSha256)) || this.document !== doc) return
    if (hasPendingTitleRename(this.state.document)) await this.commitTitleRename(this.activeKey, { nextFocus: null })
  }

  overwriteSave = async (key: string, comparedSha256: string): Promise<void> => {
    if (this.getSession(key)?.saveConflict && comparedSha256) await this.saveEdit(key, comparedSha256)
  }

  reloadNote = (key: string): void => {
    const doc = this.resources(key)
    if (!doc) return
    const uploaded = [...doc.uploadedAssets]
    if (doc.reloading || doc.composing || this.isNoteWriteInFlight()) return
    doc.reloading = true
    this.clearAutoSaveTimer(doc)
    void this.fetchNote(key, { forceResetDraft: true }).finally(() => {
      doc.reloading = false
      if (this.document !== doc) return
      if (!this.getSession(key)?.error && !isNoteSessionDirty(this.getSession(key))) {
        this.resetEditorResources(doc)
        if (uploaded.length > 0) void this.cleanupUnusedAssetsSilently(uploaded, key)
      }
      this.drainRecheck(doc)
    })
  }

  requestReloadNote = (tabKey: string): void => {
    if (!tabKey) return
    if (isNoteSessionDirty(this.getSession(tabKey))) this.setState({ pendingReload: true })
    else this.reloadNote(tabKey)
  }

  confirmPendingReload = (): void => {
    this.setState({ pendingReload: false })
    this.reloadNote(this.activeKey)
  }

  cancelPendingReload = (): void => this.setState({ pendingReload: false })

  // --- Tab Lifecycle, Close Guard & Note Deletion ---
  selectNote = (path: string): void => this.openNoteTarget(this.host.activeVaultId, path)

  private jumpInActiveNote(anchor: string, revision?: string): void {
    this.host.updateParams({ anchor, revision }, { push: anchor !== this.host.anchor || revision !== this.host.revision })
    this.setState({ anchorRequest: this.state.anchorRequest + 1 })
  }

  openNoteTarget = (targetVaultId: string, targetPath: string, anchor?: string, revision?: string): void => {
    this.linkOpenSeq += 1
    if (!targetPath) return
    const key = makeNoteTabKey(targetVaultId, targetPath)
    if (key === this.activeKey) {
      this.host.pinHostTab?.()
      if (anchor) this.jumpInActiveNote(anchor, revision)
      return
    }
    this.flushEditingTabIfDirty(this.activeKey)
    if (targetVaultId === this.host.activeVaultId) this.expandDirAndAncestors(getParentFolder(targetPath))
    this.openHostDocument(buildClientNoteDeepLinkTarget(targetPath, targetVaultId, anchor, revision), { tabMode: 'pinned', history: 'push' })
  }

  readNotePreview = async (target: NoteLinkTarget): Promise<NoteReadResult> => {
    return await this.host.ctx.callAction('read', { ...vaultActionParam(target.vaultId), path: target.relPath }) as NoteReadResult
  }

  private applyLinkedNote(tabKey: string, note: NoteReadResult): void {
    const doc = this.resources(tabKey)
    if (!doc) return
    doc.readSeq += 1
    this.patchSession(tabKey, (session) => ({ ...session, note, loading: false, error: undefined }))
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
    if (tabKey === this.activeKey) {
      this.openNoteTarget(vaultId, relPath, anchor, revision)
      return true
    }
    return this.verifyNoteLink(target, (note) => {
      seedNotesDocument(tabKey, { note })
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

  private collectAssetsToReclaim(doc: DocumentResources, session: NoteTabSession): string[] {
    const candidates = new Set([...doc.stagedAssets, ...doc.uploadedAssets])
    if (candidates.size && session.note) {
      for (const path of extractAllNoteAssetPaths(session.path, session.note.content)) candidates.delete(path)
    }
    return [...candidates]
  }

  private cleanupClosingDocument(): void {
    const doc = this.document
    const session = this.state.document
    if (!doc || !session) return
    const candidates = this.collectAssetsToReclaim(doc, session)
    this.resetEditorResources(doc)
    if (candidates.length) void this.cleanupUnusedAssetsSilently(candidates, session.key)
  }

  handleBeforeHostTabClose = async (): Promise<boolean> => {
    const doc = this.document
    const session = this.state.document
    const completion = doc?.completion
    if (doc && session && (completion || isNoteSessionDirty(session))) {
      // The host is waiting on the current tab key, even if Done renamed the file.
      if (completion) completion.closing = true
      const failed = session.saveConflict || session.saveError !== undefined || session.titleError !== undefined
      const result = completion?.result ?? (failed ? undefined : this.startCompletion(doc, session.key, true))
      const saved = (await result)?.ok === true
      if (this.document !== doc) return true
      if (!saved) {
        this.setState({ pendingClose: true })
        return false
      }
    }
    this.cleanupClosingDocument()
    return true
  }

  requestCloseTab = (): void => this.closeHostDocumentByKey(this.activeKey)

  confirmPendingClose = (): void => {
    this.setState({ pendingClose: false })
    this.cleanupClosingDocument()
    this.closeHostDocumentByKey(this.activeKey, { force: true })
  }

  cancelPendingClose = (): void => this.setState({ pendingClose: false })

  setDeleteOrphanAssetsChecked = (checked: boolean): void => this.setState({ deleteOrphanAssetsChecked: checked })

  requestDelete = (target: PendingDeleteTarget | null): void => {
    const reqId = ++this.deleteInspectReqSeq
    if (!target) {
      this.setState({ pendingDelete: null, pendingDeleteAssets: EMPTY_DELETE_ASSETS, deleteOrphanAssetsChecked: true })
      return
    }
    const targetVaultId = target.vaultId ?? this.host.activeVaultId
    const targetTabKey = makeNoteTabKey(targetVaultId, target.path)
    const existing = this.getSession(targetTabKey)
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
        const doc = this.resources(targetTabKey)
        if (doc) this.resetEditorResources(doc)
        this.host.ctx.notify(notesDeletedNotice(target.title, this.host.locale, deletedAssets.length), 'success')
        this.refreshVaultIndex(targetVaultId)
        this.closeHostDocumentByKey(targetTabKey, { force: true })
      } catch (err) {
        this.host.ctx.notify(notesActionFailed(err, this.host.locale), 'error')
      } finally {
        this.setState({ deleting: false })
      }
    })()
  }

  // --- Folder CRUD & Sidebar Note Move/Rename ---
  createFolder = async (folderPath: string, { announce = true, vaultId: targetVaultId = this.host.activeVaultId } = {}): Promise<CreateFolderResult> => {
    const normalized = normalizeFolderParam(folderPath)
    const res = (await this.host.ctx.callAction('create_folder', { ...vaultActionParam(targetVaultId), path: normalized })) as CreateFolderResult
    if (!this.mounted) return res
    const createdPath = typeof res?.path === 'string' && res.path ? res.path : normalized
    if (this.host.activeVaultId === targetVaultId) this.expandDirAndAncestors(createdPath)
    this.refreshVaultIndex(targetVaultId)
    if (announce) this.host.ctx.notify(notesFolderCreatedNotice(createdPath, this.host.locale), 'success')
    return res
  }

  renameFolder = async (oldFolderPath: string, newFolderPath: string): Promise<RenameFolderResult> => {
    const targetVaultId = this.host.activeVaultId
    const oldNorm = normalizeFolderParam(oldFolderPath)
    const newNorm = normalizeFolderParam(newFolderPath)
    const prefix = `${oldNorm}/`
    const affected = this.state.document?.vaultId === targetVaultId && this.state.document.path.startsWith(prefix) ? this.state.document : undefined
    if (affected && isNoteSessionDirty(affected) && this.document && !(await this.flushSave(this.document))) {
      throw new Error(notesFolderRenameDirtyBlockedError(this.host.locale))
    }

    const res = (await this.host.ctx.callAction('rename_folder', { ...vaultActionParam(targetVaultId), path: oldNorm, newPath: newNorm })) as RenameFolderResult
    if (!this.mounted) return res
    const movedMap = new Map((Array.isArray(res?.movedNotes) ? res.movedNotes : []).map((p) => [p.oldPath, p.path]))
    const finalNewFolder = typeof res?.path === 'string' && res.path ? res.path : newNorm

    const session = affected && this.getSession(affected.key)
    if (session) {
      const path = movedMap.get(session.path) ?? `${finalNewFolder}${session.path.slice(oldNorm.length)}`
      const note = session.note ? { ...session.note, path } : undefined
      this.replaceHostTab(this.document!, this.rebaseDocument(session, path, note))
    }

    if (this.host.folder === oldNorm) this.host.updateParams({ folder: finalNewFolder })
    else if (this.host.folder.startsWith(prefix)) this.host.updateParams({ folder: `${finalNewFolder}${this.host.folder.slice(oldNorm.length)}` })
    this.expandDirAndAncestors(finalNewFolder)
    this.refreshVaultIndex(targetVaultId)
    this.host.ctx.notify(notesFolderRenamedNotice(oldNorm, finalNewFolder, this.host.locale), 'success')
    return res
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
    const session = this.state.document
    if (session?.vaultId === targetVaultId && session.path.startsWith(prefix)) deletedPaths.add(session.path)
    for (const path of deletedPaths) {
      const key = makeNoteTabKey(targetVaultId, path)
      this.closeHostDocumentByKey(key, { force: true })
      if (key === this.activeKey) this.releaseDocument()
    }

    if (this.host.folder === normFolder || this.host.folder.startsWith(prefix)) {
      this.host.updateParams({ folder: getParentFolder(normFolder) || undefined })
    }
    this.refreshVaultIndex(targetVaultId)
    this.host.ctx.notify(notesFolderDeletedNotice(normFolder, Array.isArray(res?.deletedNotes) ? res.deletedNotes.length : 0, this.host.locale, deletedAssets.length), 'success')
    return res
  }

  moveOrRenameNoteByPath = async (notePath: string, options: { title?: string; newFolder?: string; vaultId?: string }): Promise<NoteRenameResult> => {
    const targetVaultId = options.vaultId ?? this.host.activeVaultId
    const oldTabKey = makeNoteTabKey(targetVaultId, notePath)
    if (isNoteContentDirty(this.getSession(oldTabKey))) {
      const saved = this.document && await this.flushSave(this.document)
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

    const res = (await this.host.ctx.callAction('rename', payload)) as NoteRenameResult
    if (!this.mounted) return res
    if (typeof res?.path !== 'string' || !res.path.trim()) throw new Error('Rename returned an invalid note path')
    const newTitle = res.title || getNoteBasenameTitle(res.path)
    const curSess = this.getSession(oldTabKey)
    if (curSess && res.path !== notePath) {
      const updatedNote = curSess.note ? { ...curSess.note, path: res.path, title: newTitle, modifiedAt: res.modifiedAt, size: res.size } : undefined
      this.replaceHostTab(this.document!, this.rebaseDocument(curSess, res.path, updatedNote))
    }
    if (this.host.activeVaultId === targetVaultId) this.expandDirAndAncestors(getParentFolder(res.path))
    this.refreshVaultIndex(targetVaultId)
    this.host.ctx.notify(
      destFolderForNotice !== undefined ? notesNoteMovedNotice(newTitle, destFolderForNotice, this.host.locale) : notesNoteRenamedNotice(newTitle, this.host.locale),
      'success',
    )
    return res
  }

  // --- Git History Drawer ---
  private patchHistory(patch: Partial<HistoryState>): void {
    if (this.state.history) this.setState({ history: { ...this.state.history, ...patch } })
  }

  selectHistoryRev = async (rev: string): Promise<void> => {
    const doc = this.document
    const session = this.state.document
    if (!doc || !session || !this.state.history) return
    const reqId = ++doc.revisionSeq
    this.patchHistory({ selectedRev: rev, selectedContent: null, loadingRevision: true, error: null })
    try {
      const result = await this.host.ctx.callAction('revision', { ...vaultActionParam(session.vaultId), path: session.path, rev }) as NoteRevisionResult
      if (this.document === doc && doc.revisionSeq === reqId) this.patchHistory({ selectedContent: result.content, loadingRevision: false })
    } catch (err) {
      if (this.document === doc && doc.revisionSeq === reqId) this.patchHistory({ error: err instanceof Error ? err.message : String(err), loadingRevision: false })
    }
  }

  openHistoryForTab = async (key: string, notice?: string): Promise<void> => {
    const doc = this.resources(key)
    const session = this.getSession(key)
    if (!doc || !session) return
    const reqId = ++doc.historySeq
    doc.revisionSeq += 1
    this.setState({ history: { ...INITIAL_HISTORY, loadingHistory: true, notice } })
    try {
      const result = await this.host.ctx.callAction('history', { ...vaultActionParam(session.vaultId), path: session.path, limit: 50 }) as NoteHistoryResult
      if (this.document !== doc || doc.historySeq !== reqId) return
      this.patchHistory({ gitAvailable: result.gitAvailable, canInitGit: result.canInitGit, entries: result.entries, loadingHistory: false })
      if (result.entries[0]) void this.selectHistoryRev(result.entries[0].rev)
    } catch (err) {
      if (this.document === doc && doc.historySeq === reqId) this.patchHistory({ error: err instanceof Error ? err.message : String(err), loadingHistory: false })
    }
  }

  closeHistory = (): void => {
    if (this.document) {
      this.document.historySeq += 1
      this.document.revisionSeq += 1
    }
    if (this.state.history) this.setState({ history: undefined })
  }

  initHistoryGit = async (): Promise<void> => {
    const doc = this.document
    const session = this.state.document
    const history = this.state.history
    if (!doc || !session || !history || history.initializingGit) return
    const reqId = doc.historySeq
    this.patchHistory({ initializingGit: true, error: null })
    try {
      await this.host.ctx.callAction('init_git', vaultActionParam(session.vaultId))
      if (this.document === doc && doc.historySeq === reqId) await this.openHistoryForTab(session.key, notesGitInitializedNotice(this.host.locale))
    } catch (err) {
      if (this.document === doc && doc.historySeq === reqId) this.patchHistory({ error: err instanceof Error ? err.message : String(err), initializingGit: false })
    }
  }

  restoreHistoryRev = async (rev: string): Promise<void> => {
    const doc = this.document
    const session = this.state.document
    const history = this.state.history
    if (!doc || !session || !history || history.restoring) return
    const reqId = doc.historySeq
    const target = { ...vaultActionParam(session.vaultId), path: session.path }
    const currentSha = session.note?.sha256
    this.patchHistory({ restoring: true, error: null })
    try {
      const content = history.selectedRev === rev && history.selectedContent !== null
        ? history.selectedContent
        : (await this.host.ctx.callAction('revision', { ...target, rev }) as NoteRevisionResult).content
      await this.host.ctx.callAction('save', { ...target, content, ...(currentSha !== undefined ? { expectedSha256: currentSha } : {}) })
      if (!this.mounted) return
      const shortRev = history.entries.find((entry) => entry.rev === rev)?.shortRev ?? rev.slice(0, 7)
      this.host.ctx.notify(notesHistoryRestoredNotice(shortRev, this.host.locale), 'success')
      this.refreshVaultIndex(session.vaultId)
      if (this.document === doc && this.activeKey === session.key) {
        if (doc.historySeq === reqId) this.closeHistory()
        await this.fetchNote(session.key, { forceResetDraft: true })
      }
    } catch (err) {
      if (this.document === doc && doc.historySeq === reqId) this.patchHistory({ error: err instanceof Error ? err.message : String(err), restoring: false })
    }
  }

  // --- Clipboard & AI Assistant ---
  copyNoteContent = async (tabKey: string): Promise<boolean> => {
    const sess = this.getSession(tabKey)
    const raw = sess?.editing ? sess.draftContent : sess?.note?.content
    if (raw === undefined) return false
    const effectiveTitle = (sess?.editing ? sess.draftTitle?.trim() : undefined) || sess?.note?.title || getNoteBasenameTitle(parseNoteTabKey(tabKey).relPath)
    const ok = await copyToClipboard(buildCopyableNoteMarkdown(raw, effectiveTitle))
    this.host.ctx.notify(resolveLocalizedText(ok ? NOTES_COPY.contentCopied : NOTES_COPY.copyContentFailed, this.host.locale), ok ? 'success' : 'error')
    return ok
  }

  copyNotePath = async (notePath: string): Promise<void> => {
    const ok = await copyToClipboard(notePath)
    this.host.ctx.notify(resolveLocalizedText(ok ? NOTES_COPY.pathCopied : NOTES_COPY.copyPathFailed, this.host.locale), ok ? 'success' : 'error')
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
    const sess = this.getSession(tabKey)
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
    const sess = this.getSession(tabKey)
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

  isCreating(): boolean { return this.state.creating }
}
