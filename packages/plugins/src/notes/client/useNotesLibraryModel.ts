/**
 * Stateful view-model hook for `NotesLibraryScreen` (`builtin:notes`).
 *
 * Responsibilities:
 * - Bidirectional URL hash sync (`folder`, `tag`, `path`) via `useScreenParams()`;
 * - Initial + manual Vault `index` and on-demand `read` with stale-request guards;
 * - Silent auto-refresh driven by `usePluginDoc('meta').rev` without clobbering
 *   open editor state (`!editingRef.current`);
 * - Dirty-draft confirmation guard (`pendingNavigation`) blocking navigation away
 *   until confirmed;
 * - Auto-return to stream when typing a search query while reading (`!editing`);
 * - Cross-folder search rescue count when current folder yields 0 matches;
 * - Transient narrow-screen `mobileNavOpen` state (default `false`);
 * - CAS `save` with explicit `409 conflict` recovery and `<ConfirmDialog danger>`
 *   gated `delete`;
 * - Relative `.md` link interception and split/main "Open Notes Assistant" routing.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import type { HelmxLocale, ScreenProps } from '@helmx/protocol/browser'
import {
  useConversations,
  usePluginAction,
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  useScreenParams,
} from '@helmx/plugin-client'
import {
  NOTES_CLIENT_META_DOC,
  NOTES_CLIENT_PROFILE_ID,
  collectAllDirPaths,
  collectAncestorDirPaths,
  computeScopedTagCounts,
  filterNoteTree,
  filterNotesByFolder,
  filterScopedNotes,
  isConflictError,
  isNoteInFolder,
  matchesSearchQuery,
  normalizeFolderParam,
  readMetaRev,
  resolveRelativeNotePath,
  type NoteReadResult,
  type NotesIndexResult,
  type NoteSummary,
  type NoteTagCount,
  type NoteTreeNode,
} from './models.ts'
import type { NoteWysiwygLoader } from './editor-loader.ts'
import { notesActionFailed, notesDeletedNotice, notesSavedNotice } from './copy.ts'

export type NotesLibraryScreenProps = Partial<ScreenProps> & {
  inlineDrawer?: boolean
  editorLoader?: NoteWysiwygLoader
}

export interface PendingDeleteTarget {
  path: string
  title: string
}

interface PendingNavigationAction {
  run: () => void
}

export interface NotesLibraryModel {
  locale: HelmxLocale
  isSplit: boolean
  folder: string
  tagFilter: string
  query: string
  selectedPath: string
  mobileNavOpen: boolean
  initialLoading: boolean
  refreshing: boolean
  indexError: string | undefined
  index: NotesIndexResult | undefined
  totalNoteCount: number
  scopedNoteCount: number
  scopedTags: NoteTagCount[]
  filteredNotes: NoteSummary[]
  globalSearchMatchCount: number
  filteredTree: NoteTreeNode[]
  collapsedDirs: ReadonlySet<string>
  noteLoading: boolean
  noteError: string | undefined
  activeNote: NoteReadResult | undefined
  editing: boolean
  draftContent: string
  isDirty: boolean
  saving: boolean
  saveConflict: boolean
  saveError: string | undefined
  deleting: boolean
  pendingDelete: PendingDeleteTarget | null
  hasPendingNavigation: boolean
  setTagFilter: (tag: string) => void
  setQuery: (query: string) => void
  resetFilters: () => void
  rescueSearchInAllNotes: () => void
  toggleMobileNav: () => void
  toggleDir: (dirPath: string) => void
  selectAllNotes: () => void
  selectFolder: (dirPath: string) => void
  selectNote: (notePath: string) => void
  closeSelectedNote: () => void
  refresh: () => void
  openAssistant: () => void
  startEdit: () => void
  cancelEdit: () => void
  setDraftContent: (value: string) => void
  saveEdit: () => Promise<void>
  reloadActiveNote: () => void
  requestDelete: (target: PendingDeleteTarget | null) => void
  confirmDelete: () => void
  confirmPendingNavigation: () => void
  cancelPendingNavigation: () => void
  handleMarkdownLinkClick: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
}

export function useNotesLibraryModel(props: NotesLibraryScreenProps): NotesLibraryModel {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const screenScope = useScreenParams()
  const conversations = useConversations()
  const rawMetaDoc = usePluginDoc(NOTES_CLIENT_META_DOC)
  const metaRev = readMetaRev(rawMetaDoc)

  const [localParams, setLocalParams] = useState<Record<string, string>>(() => ({ ...(props.params ?? {}) }))
  const params = screenScope?.params ?? props.params ?? localParams
  const setParamsFn = screenScope?.setParams ?? props.setParams
  const isSplit = screenScope?.isSplit ?? props.isSplit ?? false

  const updateParams = useCallback(
    (patch: Record<string, string | undefined>, options?: { push?: boolean }): void => {
      if (setParamsFn !== undefined) {
        setParamsFn(patch, options)
        return
      }
      setLocalParams((prev) => {
        const next = { ...prev }
        for (const [k, v] of Object.entries(patch)) {
          if (v === undefined || v === '') delete next[k]
          else next[k] = v
        }
        return next
      })
    },
    [setParamsFn],
  )

  const folder = normalizeFolderParam(params['folder'])
  const tagFilter = params['tag'] ?? ''
  const selectedPath = params['path'] ?? ''

  const [query, setQueryState] = useState('')
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set())

  const [index, setIndex] = useState<NotesIndexResult | undefined>(undefined)
  const [initialLoading, setInitialLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [indexError, setIndexError] = useState<string | undefined>(undefined)

  const [activeNote, setActiveNote] = useState<NoteReadResult | undefined>(undefined)
  const [noteLoading, setNoteLoading] = useState(false)
  const [noteError, setNoteError] = useState<string | undefined>(undefined)

  const [editing, setEditing] = useState(false)
  const [draftContent, setDraftContent] = useState('')
  const [saveConflict, setSaveConflict] = useState(false)
  const [saveError, setSaveError] = useState<string | undefined>(undefined)
  const [pendingDelete, setPendingDelete] = useState<PendingDeleteTarget | null>(null)
  const [pendingNavigation, setPendingNavigation] = useState<PendingNavigationAction | null>(null)

  const mutationActions = usePluginAction({
    notifyError: false,
    formatError: (err) => notesActionFailed(err, locale),
  })

  const indexReqSeqRef = useRef(0)
  const readReqSeqRef = useRef(0)
  const hasLoadedIndexRef = useRef(false)
  const prevMetaRevRef = useRef<number | null>(null)

  // Keep refs to live editing/dirty/path state so background meta.rev refresh,
  // manual refresh, and dirty-draft navigation guards always observe current state.
  const isDirty = editing && activeNote !== undefined && draftContent !== activeNote.content
  const editingRef = useRef(false)
  editingRef.current = editing
  const isDirtyRef = useRef(false)
  isDirtyRef.current = isDirty
  const selectedPathRef = useRef(selectedPath)
  selectedPathRef.current = selectedPath

  const fetchIndex = useCallback(
    async (opts: { silent?: boolean } = {}): Promise<void> => {
      const reqId = (indexReqSeqRef.current += 1)
      if (!hasLoadedIndexRef.current && opts.silent !== true) {
        setInitialLoading(true)
      }
      if (opts.silent !== true) {
        setRefreshing(true)
      }
      try {
        const res = (await ctx.callAction('index', {})) as NotesIndexResult
        if (reqId !== indexReqSeqRef.current) return
        setIndex(res)
        setIndexError(undefined)
        hasLoadedIndexRef.current = true
      } catch (err) {
        if (reqId !== indexReqSeqRef.current) return
        const msg = err instanceof Error ? err.message : String(err)
        setIndexError(msg)
      } finally {
        if (reqId === indexReqSeqRef.current) {
          setInitialLoading(false)
          setRefreshing(false)
        }
      }
    },
    [ctx],
  )

  const fetchNote = useCallback(
    async (notePath: string, opts: { silent?: boolean; forceResetDraft?: boolean } = {}): Promise<void> => {
      const reqId = (readReqSeqRef.current += 1)
      if (notePath === '') {
        setActiveNote(undefined)
        setNoteError(undefined)
        setNoteLoading(false)
        return
      }
      if (opts.silent !== true) {
        setNoteLoading(true)
      }
      setNoteError(undefined)
      try {
        const res = (await ctx.callAction('read', { path: notePath })) as NoteReadResult
        if (reqId !== readReqSeqRef.current || selectedPathRef.current !== notePath) return
        setActiveNote(res)
        setNoteError(undefined)
        if (opts.forceResetDraft === true) {
          setDraftContent(res.content)
          setSaveConflict(false)
          setSaveError(undefined)
        }
      } catch (err) {
        if (reqId !== readReqSeqRef.current || selectedPathRef.current !== notePath) return
        const msg = err instanceof Error ? err.message : String(err)
        setNoteError(msg)
        if (opts.silent !== true) {
          setActiveNote(undefined)
        }
      } finally {
        if (reqId === readReqSeqRef.current) {
          setNoteLoading(false)
        }
      }
    },
    [ctx],
  )

  // Initial Vault index load
  useEffect(() => {
    void fetchIndex()
  }, [fetchIndex])

  // Load selected note whenever URL `path` changes
  useEffect(() => {
    setEditing(false)
    setSaveConflict(false)
    setSaveError(undefined)
    setPendingNavigation(null)
    if (selectedPath === '') {
      readReqSeqRef.current += 1
      setActiveNote(undefined)
      setNoteError(undefined)
      setNoteLoading(false)
      return
    }
    void fetchNote(selectedPath)
  }, [selectedPath, fetchNote])

  // Silent auto-refresh when `meta.rev` increments (e.g. after Notes assistant settles a turn)
  useEffect(() => {
    if (prevMetaRevRef.current === null) {
      prevMetaRevRef.current = metaRev
      return
    }
    if (metaRev === prevMetaRevRef.current) return
    prevMetaRevRef.current = metaRev

    void fetchIndex({ silent: true })
    const currentPath = selectedPathRef.current
    if (currentPath !== '' && !editingRef.current) {
      void fetchNote(currentPath, { silent: true })
    }
  }, [metaRev, fetchIndex, fetchNote])

  const allNotes = useMemo(() => index?.notes ?? [], [index])

  const summaryByPath = useMemo(() => {
    const map = new Map<string, NoteSummary>()
    for (const item of allNotes) map.set(item.path, item)
    return map
  }, [allNotes])

  const scopedNotes = useMemo(
    () => filterNotesByFolder(allNotes, folder),
    [allNotes, folder],
  )

  const scopedTags = useMemo(
    () => computeScopedTagCounts(scopedNotes),
    [scopedNotes],
  )

  const filteredNotes = useMemo(
    () => filterScopedNotes(allNotes, { folder, tag: tagFilter, query }),
    [allNotes, folder, tagFilter, query],
  )

  const globalMatchesKeepingTag = useMemo(() => {
    if (folder === '' || query.trim() === '' || filteredNotes.length > 0) return 0
    const activeTag = tagFilter.trim()
    return allNotes.filter(
      (item) => (activeTag === '' || item.tags.includes(activeTag)) && matchesSearchQuery(item, query),
    ).length
  }, [allNotes, folder, tagFilter, query, filteredNotes.length])

  const globalSearchMatchCount = useMemo(() => {
    if (folder === '' || query.trim() === '' || filteredNotes.length > 0) return 0
    if (globalMatchesKeepingTag > 0) return globalMatchesKeepingTag
    if (tagFilter.trim() === '') return 0
    return allNotes.filter((item) => matchesSearchQuery(item, query)).length
  }, [allNotes, folder, tagFilter, query, filteredNotes.length, globalMatchesKeepingTag])

  const filteredTree = useMemo(
    () => filterNoteTree(index?.tree ?? [], query, summaryByPath),
    [index, query, summaryByPath],
  )

  // Auto-expand filtered tree directories while searching so matches are immediately visible
  const effectiveCollapsedDirs = useMemo<ReadonlySet<string>>(() => {
    if (query.trim() !== '') return new Set()
    return collapsedDirs
  }, [collapsedDirs, query])

  // Prune stale collapsed directory keys when tree changes
  useEffect(() => {
    if (index === undefined) return
    const valid = new Set(collectAllDirPaths(index.tree))
    setCollapsedDirs((prev) => {
      let changed = false
      const next = new Set<string>()
      for (const dir of prev) {
        if (valid.has(dir)) next.add(dir)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [index])

  const expandDirAndAncestors = useCallback((dirPath: string): void => {
    const ancestors = collectAncestorDirPaths(dirPath)
    if (ancestors.length === 0) return
    setCollapsedDirs((prev) => {
      let changed = false
      const next = new Set(prev)
      for (const ancestor of ancestors) {
        if (next.delete(ancestor)) changed = true
      }
      return changed ? next : prev
    })
  }, [])

  const guardNavigation = useCallback((run: () => void): void => {
    if (isDirtyRef.current) {
      setPendingNavigation({ run })
      return
    }
    run()
  }, [])

  const confirmPendingNavigation = useCallback((): void => {
    const pending = pendingNavigation
    setPendingNavigation(null)
    if (pending === null) return
    editingRef.current = false
    isDirtyRef.current = false
    setEditing(false)
    setSaveConflict(false)
    setSaveError(undefined)
    pending.run()
  }, [pendingNavigation])

  const cancelPendingNavigation = useCallback((): void => {
    setPendingNavigation(null)
  }, [])

  const setTagFilter = useCallback(
    (nextTag: string): void => {
      updateParams({ tag: nextTag === '' ? undefined : nextTag })
    },
    [updateParams],
  )

  const setQuery = useCallback(
    (nextQuery: string): void => {
      setQueryState(nextQuery)
      if (nextQuery.trim() !== '' && selectedPathRef.current !== '' && !editingRef.current) {
        setMobileNavOpen(false)
        updateParams({ path: undefined })
      }
    },
    [updateParams],
  )

  const resetFilters = useCallback((): void => {
    setQueryState('')
    if (tagFilter !== '') {
      updateParams({ tag: undefined })
    }
  }, [tagFilter, updateParams])

  const rescueSearchInAllNotes = useCallback((): void => {
    setMobileNavOpen(false)
    if (tagFilter !== '' && globalMatchesKeepingTag === 0) {
      updateParams({ folder: undefined, tag: undefined, path: undefined })
    } else {
      updateParams({ folder: undefined, path: undefined })
    }
  }, [tagFilter, globalMatchesKeepingTag, updateParams])

  const toggleMobileNav = useCallback((): void => {
    setMobileNavOpen((open) => !open)
  }, [])

  const toggleDir = useCallback((dirPath: string): void => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev)
      if (next.has(dirPath)) next.delete(dirPath)
      else next.add(dirPath)
      return next
    })
  }, [])

  const selectAllNotes = useCallback((): void => {
    if (folder === '' && selectedPath === '') {
      setMobileNavOpen(false)
      return
    }
    guardNavigation(() => {
      setMobileNavOpen(false)
      updateParams({
        folder: undefined,
        path: undefined,
      })
    })
  }, [folder, selectedPath, guardNavigation, updateParams])

  const selectFolder = useCallback(
    (dirPath: string): void => {
      const normalized = normalizeFolderParam(dirPath)
      if (normalized === '') {
        selectAllNotes()
        return
      }
      if (normalized === folder && selectedPath === '') {
        expandDirAndAncestors(normalized)
        setMobileNavOpen(false)
        return
      }
      guardNavigation(() => {
        setMobileNavOpen(false)
        expandDirAndAncestors(normalized)
        const keepTag =
          tagFilter !== '' &&
          allNotes.some((n) => isNoteInFolder(n, normalized) && n.tags.includes(tagFilter))
        updateParams({
          folder: normalized,
          tag: keepTag ? tagFilter : undefined,
          path: undefined,
        })
      })
    },
    [folder, selectedPath, tagFilter, allNotes, selectAllNotes, expandDirAndAncestors, guardNavigation, updateParams],
  )

  const selectNote = useCallback(
    (notePath: string): void => {
      if (notePath === selectedPath) {
        setMobileNavOpen(false)
        return
      }
      guardNavigation(() => {
        setMobileNavOpen(false)
        updateParams(
          { path: notePath },
          selectedPathRef.current === '' ? { push: true } : undefined,
        )
      })
    },
    [selectedPath, guardNavigation, updateParams],
  )

  const closeSelectedNote = useCallback((): void => {
    if (selectedPath === '') return
    guardNavigation(() => {
      setEditing(false)
      setSaveConflict(false)
      setSaveError(undefined)
      updateParams({ path: undefined })
    })
  }, [selectedPath, guardNavigation, updateParams])

  const refresh = useCallback((): void => {
    void fetchIndex()
    if (selectedPath !== '' && !editingRef.current) {
      void fetchNote(selectedPath)
    }
  }, [fetchIndex, fetchNote, selectedPath])

  const openAssistant = useCallback((): void => {
    const hasTopLevelHumanNotesConversation = conversations.some(
      (c) =>
        c.profileId === NOTES_CLIENT_PROFILE_ID &&
        c.parentConversationId === undefined &&
        (c.ownedBy ?? 'human') === 'human',
    )
    const target = hasTopLevelHumanNotesConversation
      ? `conversation:profile:${NOTES_CLIENT_PROFILE_ID}`
      : `agent:${NOTES_CLIENT_PROFILE_ID}`
    if (isSplit) {
      ctx.openScreen(target)
    } else {
      ctx.openSplitScreen(target)
    }
  }, [conversations, isSplit, ctx])

  const startEdit = useCallback((): void => {
    if (activeNote === undefined) return
    setDraftContent(activeNote.content)
    setSaveConflict(false)
    setSaveError(undefined)
    setEditing(true)
  }, [activeNote])

  const cancelEdit = useCallback((): void => {
    setEditing(false)
    setSaveConflict(false)
    setSaveError(undefined)
  }, [])

  const reloadActiveNote = useCallback((): void => {
    if (selectedPath === '') return
    void fetchNote(selectedPath, { forceResetDraft: true })
  }, [selectedPath, fetchNote])

  const saveEdit = useCallback(async (): Promise<void> => {
    if (activeNote === undefined || !editing) return
    setSaveConflict(false)
    setSaveError(undefined)
    const targetPath = activeNote.path
    const targetTitle = activeNote.title
    const res = await mutationActions.run(
      'save',
      {
        path: targetPath,
        content: draftContent,
        expectedSha256: activeNote.sha256,
      },
      {
        key: 'save',
        onError: (message, err) => {
          if (isConflictError(err)) {
            setSaveConflict(true)
            setSaveError(undefined)
          } else {
            setSaveError(message)
          }
        },
      },
    )
    if (res === undefined) return
    setEditing(false)
    setSaveConflict(false)
    setSaveError(undefined)
    ctx.notify(notesSavedNotice(targetTitle, locale), 'info')
    await Promise.all([fetchNote(targetPath, { silent: true }), fetchIndex({ silent: true })])
  }, [activeNote, editing, draftContent, mutationActions, locale, ctx, fetchNote, fetchIndex])

  const confirmDelete = useCallback((): void => {
    const target = pendingDelete
    if (target === null) return
    setPendingDelete(null)
    void mutationActions.run(
      'delete',
      { path: target.path },
      {
        key: 'delete',
        onSuccess: () => {
          ctx.notify(notesDeletedNotice(target.title, locale), 'info')
          if (selectedPathRef.current === target.path) {
            setEditing(false)
            setSaveConflict(false)
            setSaveError(undefined)
            setActiveNote(undefined)
            updateParams({ path: undefined })
          }
          void fetchIndex({ silent: true })
        },
        onError: (message) => {
          ctx.notify(message, 'error')
        },
      },
    )
  }, [pendingDelete, mutationActions, ctx, locale, updateParams, fetchIndex])

  const handleMarkdownLinkClick = useCallback(
    (href: string, event: MouseEvent<HTMLAnchorElement>): void => {
      if (activeNote === undefined) return
      const resolved = resolveRelativeNotePath(activeNote.path, href)
      if (resolved === null) return
      event.preventDefault()
      if (resolved === selectedPathRef.current) return
      guardNavigation(() => {
        updateParams({ path: resolved }, { push: true })
      })
    },
    [activeNote, guardNavigation, updateParams],
  )

  return {
    locale,
    isSplit,
    folder,
    tagFilter,
    query,
    selectedPath,
    mobileNavOpen,
    initialLoading,
    refreshing,
    indexError,
    index,
    totalNoteCount: allNotes.length,
    scopedNoteCount: scopedNotes.length,
    scopedTags,
    filteredNotes,
    globalSearchMatchCount,
    filteredTree,
    collapsedDirs: effectiveCollapsedDirs,
    noteLoading,
    noteError,
    activeNote,
    editing,
    draftContent,
    isDirty,
    saving: mutationActions.pending && mutationActions.pendingKey === 'save',
    saveConflict,
    saveError,
    deleting: mutationActions.pending && mutationActions.pendingKey === 'delete',
    pendingDelete,
    hasPendingNavigation: pendingNavigation !== null,
    setTagFilter,
    setQuery,
    resetFilters,
    rescueSearchInAllNotes,
    toggleMobileNav,
    toggleDir,
    selectAllNotes,
    selectFolder,
    selectNote,
    closeSelectedNote,
    refresh,
    openAssistant,
    startEdit,
    cancelEdit,
    setDraftContent,
    saveEdit,
    reloadActiveNote,
    requestDelete: setPendingDelete,
    confirmDelete,
    confirmPendingNavigation,
    cancelPendingNavigation,
    handleMarkdownLinkClick,
  }
}
