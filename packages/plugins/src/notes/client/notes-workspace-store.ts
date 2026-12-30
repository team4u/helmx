import type { DeleteFolderResult, NoteRenameResult, RenameFolderResult } from '../contracts.js'
import type { ActionInput, ActionOutput, NoteAction } from '../actions.js'
import { noteReference } from '../reference.js'
import { splitNoteLines } from '../text-primitives.js'
import type { MouseEvent } from 'react'
import type { ContextReference, ConversationListPage, ConversationListQuery } from '@helmx/protocol/browser'
import { copyToClipboard, resolveLocalizedText } from '@helmx/ui'
import { formatErrorMessage, parseNavigationTarget, selectionReference, selectionSizeIssue, type MarkdownViewProps } from '@helmx/plugin-client'
import {
  NOTES_PROFILE_ID,
  NOTES_DEFAULT_VAULT_ID,
  buildClientNoteDeepLinkTarget,
  buildClientNotesListTarget,
  collectAncestorDirPaths,
  getNoteBasenameTitle,
  getParentFolder,
  hasNoteSaveFailure,
  hasPendingTitleRename,
  isAlreadyExistsError,
  isConflictError,
  isNoteContentDirty,
  isNoteSessionDirty,
  makeNoteTabKey,
  noteLineAnchor,
  normalizeClientVaultId,
  normalizeFolderParam,
  parseNoteTabKey,
  resolveNoteLink,
  vaultActionParam,
  type CreateFolderResult,
  type NoteLinkTarget,
  type NoteReadResult,
  type NoteTabSession,
  type NotesVaultInfo,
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
  TITLE_ERR_COPY,
  notesActionFailed,
  notesAssetDownloadFailed,
  notesAssetUploadFailed,
  notesDeletedNotice,
  notesFolderCreatedNotice,
  notesFolderDeletedNotice,
  notesDestinationEditing,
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
import { buildCopyableNoteMarkdown, validateClientNoteTitle } from './note-title.ts'
import {
  type DocumentSeed,
  takeNotesDocumentSeed,
  ensureNotesVaultIndex,
  ensureNotesVaults,
  invalidateNotesCacheForMetaRev,
  invalidateNotesVaultIndex,
  seedNotesDocument,
} from './notes-cache.ts'
import { subscribeNotesWatch } from './notes-watch.ts'
import { locateSelectionLineRange } from './selection-quote.ts'
import type { NotesWorkspaceHost } from './useNotesLibraryModel.ts'
import { captureNoteViewportSnapshot, type NoteViewportSnapshot } from './viewport-anchor.ts'

export interface PendingDeleteTarget { vaultId: string; path: string; title: string }
export interface DeleteInspection extends PendingDeleteTarget {
  status: 'loading' | 'ready' | 'error'
  orphans: { path: string; name: string }[]
  shared: number
  scanComplete: boolean
  checked: boolean
  error?: string
}
type CompleteEditResult = { vaultId: string; note: NoteReadResult } | undefined

interface TitleRenameOptions {
  nextFocus?: 'title' | 'body' | null
}

export interface HistoryState {
  id: number
  selectedRev?: string
  pending?: 'init' | 'restore'
  notice?: string
  error?: string
}

export interface NotesWorkspaceState {
  document: NoteTabSession | undefined
  watchError?: string
  refreshing: boolean
  creating: boolean
  deleting: boolean
  pendingReload?: boolean
  pendingClose?: boolean
  pendingDelete: DeleteInspection | null
  history?: HistoryState
  anchorRequest: number
}

const cleanSessionFields = (note?: NoteReadResult, editing = false, focus: 'title' | 'body' | null = null) => ({
  loading: false, error: undefined, editing,
  draftContent: note?.content ?? '', draftTitle: editing ? note?.title : undefined,
  renamingTitle: false, titleError: undefined, saving: false, completing: false,
  saveConflict: false, saveError: undefined,
  lastSavedAt: undefined, initialEditFocus: focus,
})

type Workspace = Omit<NotesWorkspaceState, 'document'> & { document: OpenDocument | undefined }
type OpenDocument = NoteTabSession & { resources: DocumentResources }

function makeSession(tabKey: string, seed?: DocumentSeed): OpenDocument {
  const { vaultId, relPath } = parseNoteTabKey(tabKey)
  const { note, editing, initialFocus, viewportSnapshot, ...draft } = seed ?? {}
  return {
    key: tabKey, mountId: tabKey, vaultId, path: relPath, note, reloadSeq: 0,
    ...cleanSessionFields(note, editing, initialFocus), ...(editing && draft),
    resources: { stagedAssets: new Set(), uploadedAssets: new Set(), readSeq: 0, initialViewport: viewportSnapshot ?? undefined },
  }
}

interface DocumentResources {
  stagedAssets: Set<string>
  uploadedAssets: Set<string>
  resolveImage?: NonNullable<MarkdownViewProps['resolveImage']>
  autosaveTimer?: ReturnType<typeof setTimeout>
  compositionTimer?: ReturnType<typeof setTimeout>
  write?: Promise<boolean>
  completion?: { closing: boolean; result: Promise<CompleteEditResult> }
  replaceFrom?: string
  initialViewport?: NoteViewportSnapshot
  composing?: boolean
  remote?: { note: NoteReadResult; baseSha256: string | undefined }
  recheck?: boolean
  reloading?: boolean
  readSeq: number
}

const openNotesStores = new Set<NotesWorkspaceStore>()

export class NotesWorkspaceStore {
  private state: Workspace
  private readonly assetCache: VaultAssetBlobCache
  private listeners = new Set<() => void>()
  private mounted = true
  private prevMetaRev: number | null = null

  private linkOpenSeq = 0
  private foregroundIndex?: Promise<unknown>
  private historySeq = 0

  private openHostDocument(
    target: string,
    options?: { tabMode?: 'preview' | 'pinned'; history?: 'push' | 'replace'; replaceTarget?: string },
  ): void {
    if (this.host.isSplit) this.host.ctx.openSplitScreen(target, options)
    else this.host.ctx.openScreen(target, options)
  }

  private closeHostDocumentByKey(tabKey: string, options?: { force?: boolean }): void {
    const { vaultId, relPath } = parseNoteTabKey(tabKey)
    const target = buildClientNoteDeepLinkTarget(relPath, vaultId)
    if (tabKey === this.activeKey && this.host.closeHostTab) this.host.closeHostTab(options)
    else this.host.ctx.closeScreen?.(target, options)
  }

  constructor(private host: NotesWorkspaceHost) {
    this.assetCache = new VaultAssetBlobCache((routePath, init) => this.host.ctx.fetchRoute(routePath, init))
    this.state = {
      document: undefined,
      refreshing: false,
      creating: false,
      deleting: false,
      pendingDelete: null,
      anchorRequest: 0,
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = (): NotesWorkspaceState => this.state

  private call<K extends NoteAction>(id: K, input: ActionInput<K>): Promise<ActionOutput<K>> {
    return this.host.ctx.callAction(id, input) as Promise<ActionOutput<K>>
  }

  private setState(patch: Partial<Workspace>): void {
    this.state = { ...this.state, ...patch }
    if (this.mounted) {
      for (const l of [...this.listeners]) { try { l() } catch {} }
    }
  }

  syncHost(host: NotesWorkspaceHost): void {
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
    if (typeof window !== 'undefined') window.addEventListener('beforeunload', this.beforeUnload)
  }

  pause(): void {
    this.linkOpenSeq += 1
    if (this.mounted) this.flushEditingTabIfDirty()
  }

  dispose(): void {
    this.mounted = false
    openNotesStores.delete(this)
    if (typeof window !== 'undefined') window.removeEventListener('beforeunload', this.beforeUnload)
    this.pause()
    this.assetCache.disposeAll()
    // StrictMode replays setup in the same turn. Keep the session that already
    // consumed its seed until a real unmount has left the store detached.
    queueMicrotask(() => { if (!this.mounted) this.replaceDocument() })
  }

  private replaceDocument(document?: OpenDocument): void {
    if (this.state.document === document) return
    if (this.document) this.resetEditorResources(this.document)
    this.setState({ document, pendingClose: false, pendingReload: false, history: undefined })
  }

  // --- Primitive state mutators ---
  private get document() { return this.state.document?.resources }
  private get activeKey(): string { return this.state.document?.key ?? '' }

  private getSession(key: string): OpenDocument | undefined {
    return this.state.document?.key === key ? this.state.document : undefined
  }

  private patchSession(key: string, patch: Partial<NoteTabSession>): OpenDocument | undefined {
    const current = this.getSession(key)
    if (!current) return
    const document = { ...current, ...patch }
    this.setState({ document })
    return document
  }

  private isNoteWriteInFlight(): boolean {
    return Boolean(this.document?.write || this.document?.completion)
  }

  peekViewport(key: string) { return this.getSession(key)?.resources.initialViewport }

  takeViewport = (key: string): NoteViewportSnapshot | null => {
    const doc = this.getSession(key)?.resources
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
      this.replaceDocument()
      return
    }
    // Done may save to the renamed file before replacing the host tab.
    if (key === this.document?.replaceFrom) return
    const current = this.getSession(key)
    // An in-place rebind already owns its edits. A different reader must take over the entire session.
    const seed = takeNotesDocumentSeed(key, !current?.editing || !!current.resources.replaceFrom)
    if (current && (current.editing || !seed?.editing || current.resources.replaceFrom)) {
      current.resources.replaceFrom = undefined
      if (seed && !seed.editing && !current.editing) {
        current.resources.readSeq++
        this.patchSession(key, { note: seed.note, loading: false, error: undefined })
      }
      return
    }
    const session = makeSession(key, seed)
    this.replaceDocument(session)
    this.expandDirAndAncestors(getParentFolder(selectedPath))
    if (!seed) void this.fetchNote(key)
    else if (session.editing) {
      this.syncAutoSave(session.resources)
      this.host.pinHostTab?.()
    }
  }

  handleMetaRevChange(metaRev: number): void {
    const previous = this.prevMetaRev
    if (previous === metaRev) return
    this.prevMetaRev = metaRev
    invalidateNotesCacheForMetaRev(metaRev)
    if (previous === null) return

    void this.fetchVaults()
    void this.fetchIndex({ silent: true })
    if (this.host.hostTabActive && this.state.document?.vaultId === this.host.activeVaultId) this.recheckDocument()
  }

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
    void this.fetchNote(this.activeKey, 'live')
  }

  private drainRecheck(doc: DocumentResources): void {
    if (this.document === doc && doc.recheck && this.mounted && this.host.hostTabActive) this.recheckDocument()
  }

  // --- Vaults, SWR Index & List View ---
  fetchVaults = async (opts?: { force?: boolean }): Promise<void> => {
    await ensureNotesVaults(this.host.ctx, { metaRev: this.host.metaRev, force: opts?.force === true })
  }

  fetchIndex = async (opts: { silent?: boolean; live?: boolean; vaultId?: string; force?: boolean } = {}): Promise<void> => {
    const targetVaultId = opts.vaultId ?? this.host.activeVaultId
    const request = ensureNotesVaultIndex(this.host.ctx, targetVaultId, { metaRev: this.host.metaRev, live: opts.live, force: opts.force })
    if (opts.silent) { await request; return }
    this.foregroundIndex = request
    this.setState({ refreshing: true })
    try {
      await request
    } finally {
      if (this.foregroundIndex === request) {
        this.foregroundIndex = undefined
        this.setState({ refreshing: false })
      }
    }
  }

  private refreshVaultIndex(vaultId: string): void {
    invalidateNotesVaultIndex(vaultId)
    if (this.mounted) void this.fetchIndex({ silent: true, vaultId })
  }

  // Invalidate the affected shared tree even if the initiating frame has since navigated or closed.
  private async changeTree<K extends 'create' | 'rename' | 'delete' | 'create_folder' | 'rename_folder' | 'delete_folder'>(
    action: K, input: ActionInput<K>,
  ): Promise<ActionOutput<K>> {
    const result = await this.call(action, input)
    this.refreshVaultIndex(input.vault ?? NOTES_DEFAULT_VAULT_ID)
    return result
  }

  selectVault = (nextVaultId: string): void => {
    const normalized = normalizeClientVaultId(nextVaultId)
    if (normalized === this.host.activeVaultId) return
    this.flushEditingTabIfDirty()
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
    const created = await this.call('add_vault', {
      path: spec.path,
      ...(cleanNodeId && cleanNodeId !== 'local' ? { nodeId: cleanNodeId } : {}),
      ...(spec.label?.trim() ? { label: spec.label.trim() } : {}),
    })
    await this.fetchVaults({ force: true })
    if (this.mounted) {
      this.host.ctx.notify(notesVaultLinkedNotice(created.label, this.host.locale), 'success')
      this.selectVault(created.id)
    }
    return created
  }

  renameVault = async (id: string, label: string): Promise<NotesVaultInfo> => {
    const updated = await this.call('update_vault', { id, label })
    await this.fetchVaults({ force: true })
    return updated
  }


  removeVault = async (id: string): Promise<void> => {
    await this.call('remove_vault', { id })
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
      this.flushEditingTabIfDirty()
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
        await this.call('delete_asset', { ...vaultActionParam(vaultId), path: assetPath })
        this.assetCache.evict(assetPath, vaultId)
        deleted += 1
      } catch {}
    }
    return deleted
  }

  stageRemoveAssetForNote = (key: string, path: string): void => {
    if (path) this.getSession(key)?.resources.stagedAssets.add(path)
  }

  downloadAsset = async (assetPath: string, filename?: string, vaultId?: string): Promise<void> => {
    try {
      await downloadVaultAsset((p, init) => this.host.ctx.fetchRoute(p, init), assetPath, filename, vaultId ?? this.host.activeVaultId)
    } catch (err) {
      this.host.ctx.notify(notesAssetDownloadFailed(err, this.host.locale), 'error')
    }
  }

  uploadAssetForNote = async (tabKey: string, file: File): Promise<UploadedVaultAsset> => {
    const doc = this.getSession(tabKey)?.resources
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
    const doc = this.getSession(tabKey)?.resources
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
  private async trackWrite<T>(doc: DocumentResources, operation: () => Promise<T>): Promise<T> {
    // Publish the writer before saving notifies synchronous subscribers. Only the caller needs the original error.
    let release!: (succeeded: boolean) => void
    doc.write = new Promise(resolve => { release = resolve })
    let succeeded = false
    try {
      const result = await operation()
      succeeded = result !== false
      return result
    } finally {
      doc.write = undefined
      release(succeeded)
      this.syncAutoSave(doc)
      this.drainRecheck(doc)
    }
  }

  // One writer per open document. Re-read the session after each disk operation:
  // typing can change the payload, and a rename changes the destination of the next save.
  private async flushSave(doc: DocumentResources, overwriteSha256?: string, rename?: TitleRenameOptions): Promise<boolean> {
    let renames = 0
    while (this.mounted && this.document === doc) {
      const session = this.state.document
      if (doc.write) {
        if (!await doc.write) return false
        continue
      }
      if (!session?.editing || !session.note || session.error || doc.reloading || doc.composing) return false
      this.clearAutoSaveTimer(doc)
      if (isNoteContentDirty(session) || (overwriteSha256 && session.saveConflict)) {
        if (!await this.trackWrite(doc, () => this.saveDraft(session, overwriteSha256))) return false
        overwriteSha256 = undefined
        continue
      }
      if (!rename || !hasPendingTitleRename(session)) return true
      if (session.saveConflict || ++renames >= 10) return false
      if (!await this.trackWrite(doc, () => this.writeTitle(session, rename))) return false
      if (!doc.completion) return true
    }
    return false
  }

  private async saveDraft(session: OpenDocument, overwriteSha256: string | undefined): Promise<boolean> {
    const { key, note, draftContent, vaultId, resources: doc } = session
    if (!note) return false
    const expectedSha256 = overwriteSha256 ?? note.sha256
    this.patchSession(key, { saving: true, saveConflict: false, saveError: undefined })
    try {
      const result = await this.call('save', {
        ...vaultActionParam(vaultId), path: note.path, content: draftContent,
        expectedSha256, expectedBindingId: note.bindingId,
      })
      const latest = this.currentVersion(session)
      if (!latest) return false
      doc.remote = undefined
      const totalLines = splitNoteLines(result.content).length
      this.patchSession(key, {
        note: { ...note, ...result, totalLines, startLine: totalLines === 0 ? 0 : 1, endLine: totalLines, hasMore: false },
        draftContent: latest.draftContent === draftContent ? result.content : latest.draftContent,
        previousDiskContent: undefined, saving: false, lastSavedAt: Date.now(),
      })
      return true
    } catch (err) {
      if (this.currentVersion(session)) {
        const conflict = isConflictError(err)
        this.patchSession(key, { saving: false, saveConflict: conflict, saveError: conflict ? undefined : notesActionFailed(err, this.host.locale) })
      }
      return false
    }
  }

  // A tab key may have been reopened or its draft explicitly reloaded while the request was pending.
  private currentVersion(source: OpenDocument): OpenDocument | undefined {
    const latest = this.getSession(source.key)
    if (this.mounted && latest?.resources === source.resources && latest.reloadSeq === source.reloadSeq) return latest
  }

  private syncAutoSave(doc: DocumentResources, immediate = false): void {
    this.clearAutoSaveTimer(doc)
    const session = this.state.document
    if (!this.mounted || session?.resources !== doc || !isNoteContentDirty(session) || session.error || session.saveConflict ||
        session.saveError !== undefined || doc.composing || doc.compositionTimer !== undefined || doc.reloading || doc.completion) return
    if (immediate) void this.flushSave(doc)
    else if (!doc.write) doc.autosaveTimer = setTimeout(() => this.syncAutoSave(doc, true), this.host.autoSaveDelayMs)
  }

  private flushEditingTabIfDirty(): void {
    if (this.document) this.syncAutoSave(this.document, true)
  }

  private reconcileRemoteIntoEditing(doc: DocumentResources, note: NoteReadResult, baseSha256: string | undefined): void {
    const session = this.state.document
    if (!session?.editing) return
    const { key, note: saved } = session
    doc.remote = undefined
    if (note.sha256 === saved?.sha256 && note.content === saved?.content) {
      if (session.error || session.loading) this.patchSession(key, { error: undefined, loading: false })
      if (session.error) this.syncAutoSave(doc)
    } else if (baseSha256 !== undefined && saved?.sha256 !== baseSha256) return
    else if (doc.composing || doc.compositionTimer !== undefined) doc.remote = { note, baseSha256 }
    else if (hasNoteSaveFailure(session) || isNoteSessionDirty(session)) {
      this.clearAutoSaveTimer(doc)
      this.patchSession(key, { loading: false, error: undefined, saveConflict: true, saveError: undefined })
    } else this.resetToDisk(session, note, saved?.content)
  }

  private resetToDisk(session: NoteTabSession, note: NoteReadResult, previousDiskContent = session.previousDiskContent) {
    this.patchSession(session.key, {
      note, ...cleanSessionFields(note, session.editing, session.initialEditFocus), previousDiskContent, reloadSeq: session.reloadSeq + 1,
    })
  }

  setEditorComposing = (key: string, composing: boolean): void => {
    const doc = this.getSession(key)?.resources
    if (!doc) return
    if (doc.composing === composing) return
    doc.composing = composing
    this.clearCompositionTimer(doc)
    if (composing || !doc.remote) return this.syncAutoSave(doc)
    doc.compositionTimer = setTimeout(() => {
      doc.compositionTimer = undefined
      if (this.document !== doc) return
      if (!doc.remote) return this.syncAutoSave(doc)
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

  private async fetchNote(tabKey: string, mode: 'open' | 'live' | 'reload' = 'open'): Promise<void> {
    const initial = this.getSession(tabKey)
    if (!initial) return
    const doc = initial.resources
    const reqId = ++doc.readSeq
    const live = mode === 'live'
    const uploaded = mode === 'reload' ? [...doc.uploadedAssets] : []
    const baseSha256 = initial.note?.sha256
    const expectedBindingId = this.host.params?.['binding'] ?? initial.note?.bindingId
    const currentSession = () => {
      if (doc.readSeq !== reqId) return
      const current = this.currentVersion(initial)
      if (!current) return
      if (live && (this.isNoteWriteInFlight() || current.note?.sha256 !== baseSha256)) {
        doc.recheck = true
        this.drainRecheck(doc)
        return
      }
      // A delayed confirmation only covers the draft visible when the reload began.
      if (mode === 'reload' && (doc.composing || initial.draftContent !== current.draftContent || initial.draftTitle !== current.draftTitle)) return
      return current
    }
    if (!live && !initial.note) this.patchSession(tabKey, { loading: true, error: undefined })
    try {
      const note = await this.call('read', {
        ...vaultActionParam(initial.vaultId), path: initial.path, ...(live && { live }),
        ...(expectedBindingId !== undefined && { expectedBindingId }),
      })
      const session = currentSession()
      if (!session) return
      if (expectedBindingId !== undefined && note.bindingId !== expectedBindingId) throw new Error(resolveLocalizedText(NOTES_COPY.invalidReference, this.host.locale))
      if (session.editing && mode !== 'reload') return this.reconcileRemoteIntoEditing(doc, note, baseSha256)
      const changed = session.note && session.note.content !== note.content
      if (!session.editing && changed) {
        const scroller = this.host.readerRef.current
        doc.initialViewport = scroller && scroller.scrollTop > 4 ? captureNoteViewportSnapshot(scroller, 'read', { viewportOnly: true }) ?? undefined : undefined
      }
      if (mode === 'reload') {
        this.resetEditorResources(doc)
        this.resetToDisk(session, note)
        if (uploaded.length) void this.cleanupUnusedAssetsSilently(uploaded, tabKey)
      } else this.patchSession(tabKey, {
        note, loading: false, error: undefined,
        ...(live && changed && baseSha256 !== note.sha256 && { previousDiskContent: session.note?.content }),
      })
    } catch (err) {
      if (!currentSession()) return
      this.clearAutoSaveTimer(doc)
      doc.remote = undefined
      this.patchSession(tabKey, { loading: false, error: formatErrorMessage(err) })
    }
  }

  createNote = async (overrideFolder?: string, copyContent?: string): Promise<void> => {
    if (this.state.creating) return
    this.setState({ creating: true })
    if (copyContent === undefined) this.flushEditingTabIfDirty()

    const targetVaultId = this.host.activeVaultId
    const targetFolder = normalizeFolderParam(overrideFolder ?? this.host.folder)
    try {
      const created = await this.changeTree('create', {
        ...vaultActionParam(targetVaultId),
        ...(targetFolder ? { folder: targetFolder } : {}),
        title: resolveLocalizedText(NOTES_COPY.defaultNewNoteTitle, this.host.locale),
        ...(copyContent !== undefined ? { content: copyContent } : {}),
      })
      if (!this.mounted || this.host.activeVaultId !== targetVaultId) return
      const createdTabKey = makeNoteTabKey(targetVaultId, created.path)
      this.expandDirAndAncestors(getParentFolder(created.path))
      seedNotesDocument(createdTabKey, { note: created, editing: true, initialFocus: 'title' })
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

  startEdit = (tabKey: string): void => {
    const sess = this.getSession(tabKey)
    if (!sess?.note || sess.editing || sess.error) return
    const doc = sess.resources
    this.resetEditorResources(doc)
    doc.initialViewport = captureNoteViewportSnapshot(this.host.readerRef.current, 'read') ?? undefined
    this.patchSession(tabKey, cleanSessionFields(sess.note, true, 'body'))
    this.host.pinHostTab?.()
  }

  setDraftTitle = (tabKey: string, value: string): void => {
    const val = validateClientNoteTitle(value)
    this.patchSession(tabKey, { draftTitle: value, titleError: val && val !== 'empty' ? resolveLocalizedText(TITLE_ERR_COPY[val], this.host.locale) : undefined })
  }

  setDraftContent = (tabKey: string, value: string): void => {
    const session = this.patchSession(tabKey, { draftContent: value, saveError: undefined })
    if (session) this.syncAutoSave(session.resources)
  }

  private rebaseDocument(session: OpenDocument, destination: string | NoteRenameResult, commit?: TitleRenameOptions & { draftTitle?: string }): void {
    const path = typeof destination === 'string' ? destination : destination.path
    const doc = session.resources
    const key = makeNoteTabKey(session.vaultId, path)
    if (key !== session.key) {
      if (session.vaultId === this.host.activeVaultId) this.host.moveCommentDraft(session.path, path)
      doc.replaceFrom ??= session.key
      doc.initialViewport = undefined
      doc.resolveImage = undefined
      doc.readSeq += 1
      doc.recheck = true
      doc.remote = undefined
      this.clearCompositionTimer(doc)
    }
    const next = { ...session, key, path }
    if (session.note) {
      next.note = { ...session.note, path, target: buildClientNoteDeepLinkTarget(path, session.vaultId) }
      if (typeof destination !== 'string') {
        const { title, modifiedAt, size } = destination
        Object.assign(next.note, { title, modifiedAt, size })
        const previousTitle = commit ? commit.draftTitle : session.note.title
        if (session.editing && session.draftTitle === previousTitle) next.draftTitle = title
      }
    }
    if (commit) {
      next.renamingTitle = false
      next.lastSavedAt = Date.now()
      if (commit.nextFocus !== undefined) next.initialEditFocus = commit.nextFocus
    }
    this.setState({ document: next, ...(key !== session.key && { history: undefined }) })
    // Done and close settle any further typing against the final path before replacing the host tab.
    if (!next.completing) this.replaceHostTab(next)
  }

  private destinationEditing(key: string): boolean {
    for (const store of openNotesStores) {
      if (store !== this && store.getSession(key)?.editing) return true
    }
    return false
  }

  private replaceHostTab(session: OpenDocument, viewport?: NoteViewportSnapshot | null): boolean {
    const origin = session.resources.replaceFrom
    if (!origin || origin === session.key) return false
    // The destination may have entered edit mode while the rename was on disk. Keep the source frame alive.
    if (this.destinationEditing(session.key)) {
      this.host.ctx.notify(notesDestinationEditing(this.host.locale), 'error')
      return false
    }
    if (session.note) {
      // Both stages normally rebind the frame. A replaced frame can also mount cold.
      const { note, editing, draftContent, draftTitle, titleError, saveError, saveConflict, initialEditFocus } = session
      seedNotesDocument(session.key, {
        note, editing, initialFocus: initialEditFocus, viewportSnapshot: viewport,
        draftContent, draftTitle, titleError, saveError, saveConflict,
      })
    }
    const old = parseNoteTabKey(origin)
    const source = this.host.commentSource
    const target = buildClientNoteDeepLinkTarget(session.path, session.vaultId)
    this.openHostDocument(typeof source === 'number' ? `${target}&sourceConversationId=${source}` : target, {
      tabMode: 'pinned', history: 'replace', replaceTarget: buildClientNoteDeepLinkTarget(old.relPath, old.vaultId),
    })
    return true
  }

  commitTitleRename = async (key: string, options: TitleRenameOptions = {}): Promise<string | null> => {
    const session = this.getSession(key)
    if (!session?.note || !session.editing || session.error || session.saveConflict || session.draftTitle === undefined) return null
    const doc = session.resources
    if (doc.completion || doc.composing) return null
    if (!hasPendingTitleRename(session)) {
      if (session.draftTitle !== session.note.title || session.titleError !== undefined) {
        this.patchSession(key, { draftTitle: session.note.title, titleError: undefined })
      }
      return key
    }
    if (validateClientNoteTitle(session.draftTitle.trim())) return null
    return await this.flushSave(doc, undefined, options) && this.document === doc ? this.activeKey : null
  }

  private async renameNote(vaultId: string, path: string, target: { title: string } | { newPath: string }): Promise<NoteRenameResult> {
    const destination = 'newPath' in target ? target.newPath : `${path.slice(0, path.lastIndexOf('/') + 1)}${target.title}.md`
    if (this.destinationEditing(makeNoteTabKey(vaultId, destination))) throw new Error(notesDestinationEditing(this.host.locale))
    const result = await this.changeTree('rename', { ...vaultActionParam(vaultId), path, ...target })
    if (typeof result?.path !== 'string' || !result.path.trim()) throw new Error('Rename returned an invalid note path')
    return { ...result, title: result.title || getNoteBasenameTitle(result.path) }
  }

  private async writeTitle(session: OpenDocument, options: TitleRenameOptions): Promise<boolean> {
    const title = session.draftTitle!.replace(/[\r\n]+/g, ' ').trim()
    const invalid = validateClientNoteTitle(title)
    if (invalid) {
      this.patchSession(session.key, { titleError: resolveLocalizedText(TITLE_ERR_COPY[invalid], this.host.locale) })
      return false
    }
    this.patchSession(session.key, { renamingTitle: true, titleError: undefined })
    try {
      const result = await this.renameNote(session.vaultId, session.path, { title })
      const latest = this.currentVersion(session)
      if (!latest) return false
      this.rebaseDocument(latest, result, { ...options, draftTitle: session.draftTitle })
      return true
    } catch (err) {
      if (!this.currentVersion(session)) return false
      const titleError = isAlreadyExistsError(err) ? resolveLocalizedText(NOTES_EDITOR_COPY.titleAlreadyExistsError, this.host.locale) : notesActionFailed(err, this.host.locale)
      this.patchSession(session.key, { renamingTitle: false, titleError })
      return false
    }
  }

  completeEdit = (key: string): Promise<CompleteEditResult> => {
    const doc = this.getSession(key)?.resources
    if (!doc || !this.state.document?.editing || doc.completion) return Promise.resolve(undefined)
    return this.startCompletion(doc, key, false)
  }

  private startCompletion(doc: DocumentResources, key: string, closing: boolean): Promise<CompleteEditResult> {
    const result = Promise.resolve().then(() => this.finishEdit(doc)).finally(() => {
      doc.completion = undefined
      this.drainRecheck(doc)
      if (this.document === doc && this.state.document?.completing) {
        this.patchSession(this.activeKey, { completing: false })
        this.syncAutoSave(doc)
      }
    })
    doc.completion = { closing, result }
    this.patchSession(key, { completing: true })
    return result
  }

  private async finishEdit(doc: DocumentResources): Promise<CompleteEditResult> {
    if (!(await this.flushSave(doc, undefined, { nextFocus: null })) || !this.mounted) return
    const current = this.state.document
    if (!current?.note || current.resources !== doc || !current.editing || isNoteSessionDirty(current) || hasNoteSaveFailure(current)) return

    const viewport = doc.completion?.closing ? null : captureNoteViewportSnapshot(this.host.readerRef.current, 'edit')
    doc.initialViewport = viewport ?? undefined
    const candidates = this.finishAssets(current)
    const next = { ...current, ...cleanSessionFields(current.note, false) }
    this.setState({ document: next })
    const closing = doc.completion?.closing === true
    const replaced = !closing && this.replaceHostTab(next, viewport)
    this.refreshVaultIndex(next.vaultId)
    void this.cleanupUnusedAssetsSilently(candidates, next.key).then((count) => {
      if (count > 0 && this.mounted) this.host.ctx.notify(notesSavedNotice(current.note!.title, this.host.locale, count), 'success')
    })
    if (!replaced && !closing) doc.recheck = true
    return { vaultId: next.vaultId, note: current.note }
  }

  async saveForComments(key: string): Promise<CompleteEditResult> {
    const source = this.getSession(key)
    if (!source?.note || source.error || source.saveConflict || source.completing || source.resources.reloading) return
    if (source.editing && (!source.draftTitle?.trim() || !await this.flushSave(source.resources, undefined, {}))) return
    // A title write can change the document key. Never submit an earlier revision or a replacement tab.
    const current = this.state.document
    if (!current?.note || current.resources !== source.resources || current.reloadSeq !== source.reloadSeq || current.error
      || current.resources.composing || current.resources.reloading || isNoteSessionDirty(current) || hasNoteSaveFailure(current)) return
    return { vaultId: current.vaultId, note: current.note }
  }

  saveEdit = async (key: string, overwriteSha256?: string): Promise<void> => {
    const doc = this.getSession(key)?.resources
    if (doc) await this.flushSave(doc, overwriteSha256, { nextFocus: null })
  }

  overwriteSave = async (key: string, comparedSha256: string): Promise<void> => {
    if (this.getSession(key)?.saveConflict && comparedSha256) await this.saveEdit(key, comparedSha256)
  }

  reloadNote = (key: string): void => {
    const doc = this.getSession(key)?.resources
    if (!doc) return
    if (doc.reloading || doc.composing || this.isNoteWriteInFlight()) return
    doc.reloading = true
    this.clearAutoSaveTimer(doc)
    void this.fetchNote(key, 'reload').finally(() => {
      doc.reloading = false
      if (this.document !== doc) return
      this.syncAutoSave(doc)
      this.drainRecheck(doc)
    })
  }

  requestReloadNote = (tabKey: string): void => {
    if (!tabKey) return
    if (isNoteSessionDirty(this.getSession(tabKey))) this.setState({ pendingReload: true })
    else this.reloadNote(tabKey)
  }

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
    this.flushEditingTabIfDirty()
    if (targetVaultId === this.host.activeVaultId) this.expandDirAndAncestors(getParentFolder(targetPath))
    this.openHostDocument(buildClientNoteDeepLinkTarget(targetPath, targetVaultId, anchor, revision), { tabMode: 'pinned', history: 'push' })
  }

  readNotePreview = async (target: NoteLinkTarget): Promise<NoteReadResult> => {
    return await this.call('read', { ...vaultActionParam(target.vaultId), path: target.relPath })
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

  handleMarkdownLinkClick = (tabKey: string, href: string, event: MouseEvent<HTMLAnchorElement> | globalThis.MouseEvent): void | Promise<void> => {
    this.linkOpenSeq += 1
    const target = parseNavigationTarget(href)
    if (target?.kind === 'conversation') {
      event.preventDefault()
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) this.host.ctx.openSplitScreen(href)
      else this.host.previewConversation(target.conversationId, target.entryId)
      return
    }
    const cur = parseNoteTabKey(tabKey)
    const noteLink = resolveNoteLink(cur, href)
    if (noteLink && !(href.startsWith('#') && event.currentTarget instanceof Element && (event.currentTarget.hasAttribute('data-footnote-ref') || event.currentTarget.hasAttribute('data-footnote-backref')))) {
      event.preventDefault()
      return this.openVerifiedNoteLink(noteLink).then(() => undefined)
    }
    const resolvedAsset = resolveRelativeAssetPath(cur.relPath, href, { allowAnyVaultFolder: cur.vaultId !== NOTES_DEFAULT_VAULT_ID })
    if (resolvedAsset) { event.preventDefault(); return this.downloadAsset(resolvedAsset, undefined, cur.vaultId) }
  }

  private finishAssets(session: OpenDocument): string[] {
    const doc = session.resources
    const candidates = new Set([...doc.stagedAssets, ...doc.uploadedAssets])
    if (candidates.size && session.note) {
      for (const path of extractAllNoteAssetPaths(session.path, session.note.content)) candidates.delete(path)
    }
    this.resetEditorResources(doc)
    return [...candidates]
  }

  private cleanupClosingDocument(): void {
    const session = this.state.document
    if (!session) return
    const candidates = this.finishAssets(session)
    if (candidates.length) void this.cleanupUnusedAssetsSilently(candidates, session.key)
  }

  handleBeforeHostTabClose = (reason?: 'replace'): boolean | Promise<boolean> => {
    // A successful on-disk rename rebinds this editor, including edits made during the save.
    if (reason === 'replace' && this.document?.replaceFrom) return true
    return this.closeDocument()
  }

  private async closeDocument(): Promise<boolean> {
    const session = this.state.document
    if (!session) return true
    const doc = session.resources
    const completion = doc.completion
    if (completion || isNoteSessionDirty(session)) {
      // The host is waiting on the current tab key, even if Done renamed the file.
      if (completion) completion.closing = true
      const result = completion?.result ?? (hasNoteSaveFailure(session) ? undefined : this.startCompletion(doc, session.key, true))
      const saved = await result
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

  resolveDiscard(action: 'pendingClose' | 'pendingReload', confirmed: boolean): void {
    if (!this.state[action]) return
    this.setState({ [action]: false })
    if (!confirmed) return
    if (action === 'pendingReload') return this.reloadNote(this.activeKey)
    this.cleanupClosingDocument()
    this.closeHostDocumentByKey(this.activeKey, { force: true })
  }

  setDeleteOrphanAssetsChecked = (checked: boolean): void => {
    const current = this.state.pendingDelete
    if (current?.status === 'ready') this.setState({ pendingDelete: { ...current, checked } })
  }

  cancelDelete = (): void => this.setState({ pendingDelete: null })

  requestDelete = async (target: PendingDeleteTarget): Promise<void> => {
    const { vaultId, path } = target
    const key = makeNoteTabKey(vaultId, path)
    const existing = this.getSession(key)
    const empty = existing?.note && !existing.editing && !extractAllNoteAssetPaths(path, existing.note.content).length
    const request: DeleteInspection = {
      ...target, checked: true, status: empty ? 'ready' : 'loading', orphans: [], shared: 0, scanComplete: true,
    }
    this.setState({ pendingDelete: request })
    if (empty) return
    try {
      const res = await this.call('list_assets', {
        ...vaultActionParam(vaultId), notePath: path, includeReferences: true,
      })
      if (!this.mounted || this.state.pendingDelete !== request) return
      const scanComplete = res.referenceScanComplete !== false
      const drafts = this.collectOtherOpenDraftAssets(key)
      const orphans: DeleteInspection['orphans'] = []
      let shared = 0
      for (const asset of res.assets) {
        if (asset.existsOnDisk === false) continue
        if (!scanComplete || drafts.has(asset.path) || asset.referencedBy?.some(other => other !== path)) shared++
        else orphans.push({ path: asset.path, name: asset.name })
      }
      this.setState({ pendingDelete: { ...request, status: 'ready', orphans, shared, scanComplete } })
    } catch (err) {
      if (!this.mounted || this.state.pendingDelete !== request) return
      this.setState({ pendingDelete: { ...request, status: 'error', scanComplete: false, error: formatErrorMessage(err) } })
    }
  }

  confirmDelete = async (): Promise<void> => {
    const target = this.state.pendingDelete
    if (!target || target.status === 'loading') return
    const { vaultId, path, title, checked, orphans, scanComplete } = target
    const key = makeNoteTabKey(vaultId, path)
    const remove = target.status === 'ready' && checked && scanComplete && orphans.length > 0
    const excludeAssets = remove ? [...this.collectOtherOpenDraftAssets(key)] : []
    this.setState({ pendingDelete: null, deleting: true })
    try {
      const result = await this.changeTree('delete', {
        ...vaultActionParam(vaultId), path,
        ...(remove && { deleteOrphanAssets: true }), ...(excludeAssets.length && { excludeAssets }),
      })
      if (this.host.activeVaultId === vaultId) this.host.removeCommentDrafts(new Set([path]))
      const count = this.evictDeletedAssets(vaultId, result?.deletedAssets)
      const doc = this.getSession(key)?.resources
      if (doc) this.resetEditorResources(doc)
      this.host.ctx.notify(notesDeletedNotice(title, this.host.locale, count), 'success')
      this.closeHostDocumentByKey(key, { force: true })
    } catch (err) {
      this.host.ctx.notify(notesActionFailed(err, this.host.locale), 'error')
    } finally {
      this.setState({ deleting: false })
    }
  }

  private evictDeletedAssets(vaultId: string, paths?: string[]): number {
    if (!Array.isArray(paths)) return 0
    for (const path of paths) this.assetCache.evict(path, vaultId)
    return paths.length
  }

  // --- Folder CRUD & Sidebar Note Move/Rename ---
  createFolder = async (folderPath: string, { announce = true, vaultId: targetVaultId = this.host.activeVaultId } = {}): Promise<CreateFolderResult> => {
    const normalized = normalizeFolderParam(folderPath)
    const res = await this.changeTree('create_folder', { ...vaultActionParam(targetVaultId), path: normalized })
    if (!this.mounted) return res
    const createdPath = typeof res?.path === 'string' && res.path ? res.path : normalized
    if (this.host.activeVaultId === targetVaultId) this.expandDirAndAncestors(createdPath)
    if (announce) this.host.ctx.notify(notesFolderCreatedNotice(createdPath, this.host.locale), 'success')
    return res
  }

  // Only moves affecting this editor share its writer. Unrelated sidebar actions remain independent.
  private async moveDocument<T>(
    source: OpenDocument | undefined, move: () => Promise<T>, apply: (session: OpenDocument, result: T) => void,
  ): Promise<T> {
    if (!source) return move()
    const doc = source.resources
    const ready = (!doc.write && !isNoteContentDirty(source)) || await this.flushSave(doc)
    if (!ready || !this.currentVersion(source) || doc.reloading || doc.completion || doc.write) {
      throw new Error(notesFolderRenameDirtyBlockedError(this.host.locale))
    }
    return this.trackWrite(doc, async () => {
      const result = await move()
      const current = this.currentVersion(source)
      if (current) apply(current, result)
      return result
    })
  }

  renameFolder = async (oldFolderPath: string, newFolderPath: string): Promise<RenameFolderResult> => {
    const targetVaultId = this.host.activeVaultId
    const oldNorm = normalizeFolderParam(oldFolderPath)
    const newNorm = normalizeFolderParam(newFolderPath)
    const prefix = `${oldNorm}/`
    const affected = this.state.document?.vaultId === targetVaultId && this.state.document.path.startsWith(prefix) ? this.state.document : undefined
    if (affected && this.destinationEditing(makeNoteTabKey(targetVaultId, newNorm + affected.path.slice(oldNorm.length)))) {
      throw new Error(notesDestinationEditing(this.host.locale))
    }
    const res = await this.moveDocument(affected,
      () => this.changeTree('rename_folder', { ...vaultActionParam(targetVaultId), path: oldNorm, newPath: newNorm }),
      (session, result) => {
        const path = result.movedNotes?.find(move => move.oldPath === session.path)?.path ?? (result.path || newNorm) + session.path.slice(oldNorm.length)
        this.rebaseDocument(session, path)
      },
    )
    if (!this.mounted) return res
    const finalNewFolder = res.path || newNorm
    if (this.host.activeVaultId === targetVaultId) {
      for (const move of res.movedNotes ?? []) {
        if (move.oldPath !== affected?.path) this.host.moveCommentDraft(move.oldPath, move.path)
      }
      const { folder } = this.host
      if (folder === oldNorm || folder.startsWith(prefix)) this.host.updateParams({ folder: finalNewFolder + folder.slice(oldNorm.length) })
      this.expandDirAndAncestors(finalNewFolder)
    }
    this.host.ctx.notify(notesFolderRenamedNotice(oldNorm, finalNewFolder, this.host.locale), 'success')
    return res
  }

  deleteFolder = async (folderPath: string, options?: { recursive?: boolean; deleteOrphanAssets?: boolean }): Promise<DeleteFolderResult> => {
    const targetVaultId = this.host.activeVaultId
    const normFolder = normalizeFolderParam(folderPath)
    const prefix = `${normFolder}/`
    const res = await this.changeTree('delete_folder', {
      ...vaultActionParam(targetVaultId), path: normFolder,
      ...(options?.recursive ? { recursive: true } : {}),
      ...(options?.deleteOrphanAssets ? { deleteOrphanAssets: true } : {}),
    })
    if (!this.mounted) return res

    const deletedAssets = this.evictDeletedAssets(targetVaultId, res?.deletedAssets)
    const deletedPaths = new Set<string>(Array.isArray(res?.deletedNotes) ? res.deletedNotes : [])
    const session = this.state.document
    if (session?.vaultId === targetVaultId && session.path.startsWith(prefix)) deletedPaths.add(session.path)
    if (this.host.activeVaultId === targetVaultId) this.host.removeCommentDrafts(deletedPaths)
    for (const path of deletedPaths) {
      const key = makeNoteTabKey(targetVaultId, path)
      this.closeHostDocumentByKey(key, { force: true })
      if (key === this.activeKey) this.replaceDocument()
    }

    if (this.host.activeVaultId === targetVaultId && (this.host.folder === normFolder || this.host.folder.startsWith(prefix))) {
      this.host.updateParams({ folder: getParentFolder(normFolder) || undefined })
    }
    this.host.ctx.notify(notesFolderDeletedNotice(normFolder, Array.isArray(res?.deletedNotes) ? res.deletedNotes.length : 0, this.host.locale, deletedAssets), 'success')
    return res
  }

  moveOrRenameNoteByPath = async (notePath: string, options: { title?: string; newFolder?: string; vaultId?: string }): Promise<NoteRenameResult> => {
    const targetVaultId = options.vaultId ?? this.host.activeVaultId
    const oldTabKey = makeNoteTabKey(targetVaultId, notePath)
    const source = this.getSession(oldTabKey)
    const destFolderForNotice = options.newFolder === undefined ? undefined : normalizeFolderParam(options.newFolder)
    const filename = notePath.split('/').at(-1)!
    const target = destFolderForNotice === undefined
      ? { title: (options.title ?? '').replace(/[\r\n]+/g, ' ').trim() }
      : { newPath: destFolderForNotice ? `${destFolderForNotice}/${filename}` : filename }
    const res = await this.moveDocument(source,
      () => this.renameNote(targetVaultId, notePath, target),
      (session, result) => this.rebaseDocument(session, result),
    )
    if (!this.mounted) return res
    const newTitle = res.title
    if (this.host.activeVaultId === targetVaultId) {
      if (!source) this.host.moveCommentDraft(notePath, res.path)
      this.expandDirAndAncestors(getParentFolder(res.path))
    }
    this.host.ctx.notify(
      destFolderForNotice !== undefined ? notesNoteMovedNotice(newTitle, destFolderForNotice, this.host.locale) : notesNoteRenamedNotice(newTitle, this.host.locale),
      'success',
    )
    return res
  }

  // --- Git History Drawer ---
  openHistoryForTab(key: string, notice?: string): void {
    if (this.getSession(key)) this.setState({ history: { id: ++this.historySeq, notice } })
  }

  closeHistory = (): void => {
    if (this.state.history) this.setState({ history: undefined })
  }

  selectHistoryRev = (selectedRev: string): void => {
    const { history } = this.state
    if (history) this.setState({ history: { ...history, selectedRev, error: undefined } })
  }

  async writeHistory(id: number, restore?: { rev: string; shortRev?: string; content?: string }): Promise<void> {
    const { document: session, history } = this.state
    if (!session || history?.id !== id || history.pending) return
    const { vaultId, path, key, note, resources: doc } = session
    const target = { ...vaultActionParam(vaultId), path }
    this.setState({ history: { ...history, pending: restore ? 'restore' : 'init', error: undefined } })
    try {
      if (!restore) {
        await this.call('init_git', vaultActionParam(vaultId))
        if (this.state.history?.id === id) this.openHistoryForTab(key, notesGitInitializedNotice(this.host.locale))
        return
      }
      const { rev, shortRev } = restore
      const content = restore.content ?? (await this.call('revision', { ...target, rev })).content
      if (!note) throw new Error(this.host.locale === 'zh-CN' ? '恢复版本前请先读取当前笔记。' : 'Read the current note before restoring a revision.')
      await this.call('save', { ...target, content, expectedSha256: note.sha256, expectedBindingId: note.bindingId })
      if (!this.mounted) return
      this.host.ctx.notify(notesHistoryRestoredNotice(shortRev ?? rev.slice(0, 7), this.host.locale), 'success')
      this.refreshVaultIndex(vaultId)
      // Closing or reopening the drawer does not cancel an already confirmed disk write.
      if (this.state.history?.id === id) this.closeHistory()
      if (this.document === doc && this.activeKey === key) await this.fetchNote(key, 'reload')
    } catch (err) {
      const current = this.state.history
      if (current?.id === id) this.setState({ history: { ...current, pending: undefined, error: formatErrorMessage(err) } })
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

  private buildNoteContextRef(vaultId: string, relPath: string, note: NoteReadResult, range?: { startLine: number; endLine: number }): ContextReference {
    const { title, nodeId, bindingId } = note
    const anchor = noteLineAnchor(range?.startLine, range?.endLine)
    const label = (title ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 256) || getNoteBasenameTitle(relPath)
    const vaultLabel = this.vaultLabel(vaultId)
    const suffix = anchor ? `#${anchor}` : ''
    const baseHint = vaultId === NOTES_DEFAULT_VAULT_ID ? relPath : `${vaultLabel} · ${relPath}`
    return {
      ...noteReference({ id: vaultId, nodeId, bindingId }, relPath, range && { range, expectedRevision: note.sha256 }),
      label: (anchor ? `${label} (${anchor})` : label).slice(0, 256).trimEnd(),
      hint: (baseHint + suffix).slice(0, 512),
      icon: 'file-text',
    }
  }

  openAssistant = async (): Promise<void> => {
    const seq = ++this.linkOpenSeq
    const { ctx, getConversationWorkingSet, isSplit } = this.host
    const open = isSplit ? ctx.openScreen : ctx.openSplitScreen
    const hasTopLevel = () => getConversationWorkingSet().some(c => c.profileId === NOTES_PROFILE_ID
      && c.parentConversationId === undefined && (c.ownedBy ?? 'human') === 'human')
    const profileTarget = `conversation:profile:${NOTES_PROFILE_ID}`
    // The host's profile navigation preserves the order of its live catalog, including pins.
    if (hasTopLevel()) { open(profileTarget); return }
    try {
      const input = { profileId: NOTES_PROFILE_ID, level: 'top', ownedBy: 'human', limit: 1 } satisfies ConversationListQuery
      const { conversations } = await ctx.callAction('list', input, { pluginId: 'core:conversations', intent: 'query' }) as ConversationListPage
      if (seq !== this.linkOpenSeq || !this.mounted || !this.host.hostTabActive) return
      const id = conversations[0]?.id
      open(hasTopLevel() ? profileTarget : id === undefined ? `agent:${NOTES_PROFILE_ID}` : `conversation:${id}`)
    } catch (error) {
      if (seq === this.linkOpenSeq && this.mounted && this.host.hostTabActive) ctx.notify(notesActionFailed(error, this.host.locale), 'error')
    }
  }

  private askWithReference(reference: ContextReference): void {
    this.host.ctx.openAgentStandby(undefined, {
      dialogTitle: resolveLocalizedText(NOTES_COPY.askAi, this.host.locale), references: [reference],
    })
  }

  askAiForNote = (tabKey: string): void => {
    const sess = this.getSession(tabKey)
    if (sess?.editing || !sess?.note) return
    const { vaultId, relPath } = parseNoteTabKey(tabKey)
    const ref = this.buildNoteContextRef(vaultId, relPath, sess.note)
    this.askWithReference(ref)
  }

  async askAiForSelection(key: string, selectionText: string): Promise<void> {
    const trimmed = selectionText.trim()
    const session = this.getSession(key)
    if (!trimmed || !session?.note) return
    const result = session.editing ? await this.completeEdit(key) : session
    if (!result?.note) return
    const { note, vaultId } = result
    const path = session.editing ? note.path : session.path
    const location = locateSelectionLineRange(note.content, trimmed)
    const range = location.kind === 'exact' ? { startLine: location.startLine, endLine: location.endLine } : undefined
    const ref = selectionReference(selectionText, this.buildNoteContextRef(vaultId, path, note, range))
    const issue = selectionSizeIssue(ref, this.host.locale)
    if (issue) { this.host.ctx.notify(issue, 'error'); return }
    this.askWithReference(ref)
  }

  vaultLabel(id: string): string {
    return this.host.vaults.find(v => v.id === id)?.label ?? id
  }
}
