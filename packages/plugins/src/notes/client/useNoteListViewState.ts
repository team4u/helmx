/**
 * Sidebar list-view state for the notes library (`builtin:notes`): persisted expanded
 * directories + session search query, and the folder / tag / "all notes" / list-canvas
 * navigation callbacks that always land on the list view (`activeKey: ''`) while preserving
 * open note tabs (flushing a dirty editor first).
 * The stale-directory pruning effect stays in `useNotesLibraryModel` because it must run
 * after the URL `path` sync effect has expanded the new note's ancestors.
 */
import { useCallback, useEffect, useMemo, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type { PluginClientContext } from '@helmx/protocol/browser'
import { usePersistedState, type TabStripState } from '@helmx/ui'
import {
  buildClientNotesListTarget,
  collectAncestorDirPaths,
  getParentFolder,
  isNoteInFolder,
  normalizeFolderParam,
  parsePersistedExpandedNoteDirs,
  parsePersistedNoteSearchQuery,
  sanitizeExpandedNoteDirs,
  stringArraysEqual,
  type NoteSummary,
} from './models.ts'
import type { NoteTabSession } from './note-session.ts'

export interface UseNoteListViewStateInput {
  ctx: PluginClientContext
  multiDocHosted: boolean
  isSplit: boolean
  activeVaultIdRef: RefObject<string>
  folder: string
  selectedPath: string
  tagFilter: string
  allNotes: NoteSummary[]
  updateParams: (
    patch: Record<string, string | undefined>,
    options?: { push?: boolean },
  ) => void
  tabStateRef: RefObject<TabStripState>
  setTabState: Dispatch<SetStateAction<TabStripState>>
  lastSyncedPathRef: RefObject<string>
  flushEditingTabIfDirty: (notePath: string, nextKey?: string) => void
  sessionsRef: RefObject<Record<string, NoteTabSession>>
  applyTabStateAndSyncUrl: (next: TabStripState, options?: { push?: boolean }) => void
}

export interface NoteListViewStateApi {
  query: string
  expandedDirs: ReadonlySet<string>
  persistedExpandedDirsRef: RefObject<string[]>
  writeExpandedDirs: (nextDirs: readonly string[]) => void
  expandDirAndAncestors: (dirPath: string) => void
  toggleDir: (dirPath: string) => void
  setTagFilter: (nextTag: string) => void
  selectTagFromNote: (tag: string) => void
  setQuery: (nextQuery: string) => void
  resetFilters: () => void
  selectAllNotes: () => void
  showListView: () => void
  selectFolder: (dirPath: string) => void
}

export function useNoteListViewState(input: UseNoteListViewStateInput): NoteListViewStateApi {
  const {
    ctx,
    multiDocHosted,
    isSplit,
    activeVaultIdRef,
    folder,
    selectedPath,
    tagFilter,
    allNotes,
    updateParams,
    tabStateRef,
    setTabState,
    lastSyncedPathRef,
    flushEditingTabIfDirty,
    sessionsRef,
    applyTabStateAndSyncUrl,
  } = input

  const isMultiDocNoteTab = multiDocHosted && selectedPath !== ''

  const [persistedExpandedDirs, setPersistedExpandedDirs, clearPersistedExpandedDirs] =
    usePersistedState<string[]>(
      'expanded-dirs',
      () =>
        sanitizeExpandedNoteDirs([
          ...collectAncestorDirPaths(folder),
          ...collectAncestorDirPaths(getParentFolder(selectedPath)),
        ]),
      {
        tier: 'local',
        enabled: !isSplit,
        parse: parsePersistedExpandedNoteDirs,
      },
    )
  const [query, setQueryPersisted, clearQueryPersisted] = usePersistedState<string>(
    'search-query',
    '',
    {
      tier: 'session',
      enabled: !isSplit,
      parse: parsePersistedNoteSearchQuery,
    },
  )

  const persistedExpandedDirsRef = useRef(persistedExpandedDirs)
  persistedExpandedDirsRef.current = persistedExpandedDirs

  const expandedDirs = useMemo<ReadonlySet<string>>(
    () => new Set(persistedExpandedDirs),
    [persistedExpandedDirs],
  )

  const writeExpandedDirs = useCallback(
    (nextDirs: readonly string[]): void => {
      const clean = sanitizeExpandedNoteDirs(nextDirs)
      if (stringArraysEqual(clean, persistedExpandedDirsRef.current)) return
      persistedExpandedDirsRef.current = clean
      if (clean.length === 0) {
        clearPersistedExpandedDirs()
      } else {
        setPersistedExpandedDirs(clean)
      }
    },
    [setPersistedExpandedDirs, clearPersistedExpandedDirs],
  )

  const expandDirAndAncestors = useCallback(
    (dirPath: string): void => {
      const ancestors = collectAncestorDirPaths(dirPath)
      if (ancestors.length === 0) return
      const current = persistedExpandedDirsRef.current
      const existing = new Set(current)
      let changed = false
      const next = [...current]
      for (const ancestor of ancestors) {
        if (!existing.has(ancestor)) {
          existing.add(ancestor)
          next.push(ancestor)
          changed = true
        }
      }
      if (changed) {
        writeExpandedDirs(next)
      }
    },
    [writeExpandedDirs],
  )

  // Ensure initial/navigated URL folder ancestors are expanded even when persisted dirs existed.
  useEffect(() => {
    if (folder !== '') expandDirAndAncestors(folder)
  }, [folder, expandDirAndAncestors])

  const initialPathExpandedRef = useRef(false)
  useEffect(() => {
    if (initialPathExpandedRef.current) return
    initialPathExpandedRef.current = true
    const parent = getParentFolder(selectedPath)
    if (parent !== '') expandDirAndAncestors(parent)
  }, [selectedPath, expandDirAndAncestors])

  const setTagFilter = useCallback(
    (nextTag: string): void => {
      updateParams({ tag: nextTag === '' ? undefined : nextTag })
    },
    [updateParams],
  )

  const selectTagFromNote = useCallback(
    (tag: string): void => {
      flushEditingTabIfDirty(tabStateRef.current.activeKey, '')
      const nextTag = tag.trim()
      if (isMultiDocNoteTab) {
        ctx.openScreen(
          buildClientNotesListTarget(activeVaultIdRef.current, {
            ...(nextTag !== '' ? { tag: nextTag } : {}),
          }),
          { tabMode: 'pinned', history: 'push' },
        )
        return
      }
      const nextTabs: TabStripState =
        tabStateRef.current.activeKey === ''
          ? tabStateRef.current
          : { ...tabStateRef.current, activeKey: '' }
      tabStateRef.current = nextTabs
      setTabState(nextTabs)
      lastSyncedPathRef.current = ''
      const keepFolder =
        folder === '' ||
        nextTag === '' ||
        allNotes.length === 0 ||
        allNotes.some((n) => isNoteInFolder(n, folder) && n.tags.includes(nextTag))
      updateParams({
        ...(keepFolder ? {} : { folder: undefined }),
        tag: nextTag === '' ? undefined : nextTag,
        path: undefined,
      })
    },
    [
      activeVaultIdRef,
      allNotes,
      ctx,
      flushEditingTabIfDirty,
      folder,
      isMultiDocNoteTab,
      lastSyncedPathRef,
      setTabState,
      tabStateRef,
      updateParams,
    ],
  )

  const setQuery = useCallback(
    (nextQuery: string): void => {
      if (nextQuery === '') {
        clearQueryPersisted()
      } else {
        setQueryPersisted(nextQuery)
      }
      if (multiDocHosted) return
      const activeKey = tabStateRef.current.activeKey
      const activeSess = activeKey !== '' ? sessionsRef.current[activeKey] : undefined
      if (nextQuery.trim() !== '' && activeKey !== '' && activeSess?.editing !== true) {
        const nextTabs: TabStripState = { ...tabStateRef.current, activeKey: '' }
        applyTabStateAndSyncUrl(nextTabs)
      }
    },
    [
      applyTabStateAndSyncUrl,
      clearQueryPersisted,
      multiDocHosted,
      sessionsRef,
      setQueryPersisted,
      tabStateRef,
    ],
  )

  const resetFilters = useCallback((): void => {
    clearQueryPersisted()
    if (tagFilter !== '') {
      updateParams({ tag: undefined })
    }
  }, [clearQueryPersisted, tagFilter, updateParams])

  const toggleDir = useCallback(
    (dirPath: string): void => {
      const normalized = normalizeFolderParam(dirPath)
      if (normalized === '') return
      const current = persistedExpandedDirsRef.current
      if (current.includes(normalized)) {
        writeExpandedDirs(current.filter((d) => d !== normalized))
      } else {
        writeExpandedDirs([...current, normalized])
      }
    },
    [writeExpandedDirs],
  )

  const showListView = useCallback((): void => {
    flushEditingTabIfDirty(tabStateRef.current.activeKey, '')
    if (isMultiDocNoteTab) {
      ctx.openScreen(buildClientNotesListTarget(activeVaultIdRef.current), {
        tabMode: 'pinned',
        history: 'push',
      })
      return
    }
    if (tabStateRef.current.activeKey === '') return
    const nextTabs: TabStripState = { ...tabStateRef.current, activeKey: '' }
    applyTabStateAndSyncUrl(nextTabs)
  }, [activeVaultIdRef, applyTabStateAndSyncUrl, ctx, flushEditingTabIfDirty, isMultiDocNoteTab, tabStateRef])

  const selectAllNotes = useCallback((): void => {
    flushEditingTabIfDirty(tabStateRef.current.activeKey, '')
    if (isMultiDocNoteTab) {
      ctx.openScreen(buildClientNotesListTarget(activeVaultIdRef.current), {
        tabMode: 'pinned',
        history: 'push',
      })
      return
    }
    const nextTabs: TabStripState =
      tabStateRef.current.activeKey === ''
        ? tabStateRef.current
        : { ...tabStateRef.current, activeKey: '' }
    tabStateRef.current = nextTabs
    setTabState(nextTabs)
    lastSyncedPathRef.current = ''
    if (folder === '' && selectedPath === '') return
    updateParams({
      folder: undefined,
      path: undefined,
    })
  }, [
    activeVaultIdRef,
    ctx,
    flushEditingTabIfDirty,
    folder,
    isMultiDocNoteTab,
    lastSyncedPathRef,
    selectedPath,
    setTabState,
    tabStateRef,
    updateParams,
  ])

  const selectFolder = useCallback(
    (dirPath: string): void => {
      const normalized = normalizeFolderParam(dirPath)
      if (normalized === '') {
        selectAllNotes()
        return
      }
      flushEditingTabIfDirty(tabStateRef.current.activeKey, '')
      expandDirAndAncestors(normalized)
      if (isMultiDocNoteTab) {
        ctx.openScreen(
          buildClientNotesListTarget(activeVaultIdRef.current, { folder: normalized }),
          { tabMode: 'pinned', history: 'push' },
        )
        return
      }
      const nextTabs: TabStripState =
        tabStateRef.current.activeKey === ''
          ? tabStateRef.current
          : { ...tabStateRef.current, activeKey: '' }
      tabStateRef.current = nextTabs
      setTabState(nextTabs)
      lastSyncedPathRef.current = ''
      if (normalized === folder && selectedPath === '') {
        return
      }
      const keepTag =
        tagFilter !== '' &&
        allNotes.some((n) => isNoteInFolder(n, normalized) && n.tags.includes(tagFilter))
      updateParams({
        folder: normalized,
        tag: keepTag ? tagFilter : undefined,
        path: undefined,
      })
    },
    [
      activeVaultIdRef,
      folder,
      selectedPath,
      tagFilter,
      allNotes,
      ctx,
      isMultiDocNoteTab,
      selectAllNotes,
      expandDirAndAncestors,
      flushEditingTabIfDirty,
      lastSyncedPathRef,
      setTabState,
      tabStateRef,
      updateParams,
    ],
  )

  return {
    query,
    expandedDirs,
    persistedExpandedDirsRef,
    writeExpandedDirs,
    expandDirAndAncestors,
    toggleDir,
    setTagFilter,
    selectTagFromNote,
    setQuery,
    resetFilters,
    selectAllNotes,
    showListView,
    selectFolder,
  }
}
