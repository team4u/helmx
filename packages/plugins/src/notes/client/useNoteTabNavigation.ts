/**
 * Note tab navigation for the notes library (`builtin:notes`): opening a note as a
 * preview / pinned tab, activating and pinning tabs, and resolving in-note markdown link
 * clicks (same-vault note → tab, cross-vault note → URL switch, relative asset → download).
 * Every navigation flushes a dirty active editor first and lands the active path in the URL
 * via `applyTabStateAndSyncUrl`. Dirty-tab close confirmation lives in `useNoteTabClose`.
 */
import { useCallback, type MouseEvent, type RefObject } from 'react'
import { activateTab, openTab, pinTab, type TabStripState } from '@helmx/ui'
import {
  NOTES_DEFAULT_VAULT_ID,
  NOTES_LIST_TAB_KEY,
  getParentFolder,
  makeNoteTabKey,
  parseNoteTabKey,
  parseNotesDeepLinkHref,
  resolveRelativeNotePath,
} from './models.ts'
import { resolveRelativeAssetPath } from './asset-cache.ts'
import type { NoteTabSession } from './note-session.ts'

export interface UseNoteTabNavigationInput {
  applyTabStateAndSyncUrl: (next: TabStripState, options?: { push?: boolean }) => void
  tabStateRef: RefObject<TabStripState>
  sessionsRef: RefObject<Record<string, NoteTabSession>>
  activeVaultIdRef: RefObject<string>
  resolveNoteLabel: (tabKey: string) => string
  expandDirAndAncestors: (dirPath: string) => void
  fetchNote: (
    tabKey: string,
    opts?: { silent?: boolean; forceResetDraft?: boolean },
  ) => Promise<void>
  flushEditingTabIfDirty: (notePath: string, nextKey?: string) => void
  updateTabState: (updater: (prev: TabStripState) => TabStripState) => void
  updateParams: (
    patch: Record<string, string | undefined>,
    options?: { push?: boolean },
  ) => void
  downloadAsset: (assetPath: string, filename?: string, vaultId?: string) => Promise<void>
}

export interface NoteTabNavigationApi {
  openNoteInternal: (
    notePath: string,
    mode: 'preview' | 'pinned',
    options?: { push?: boolean },
  ) => void
  selectNote: (notePath: string) => void
  openNotePinned: (notePath: string) => void
  activateTabByKey: (key: string) => void
  pinTabByKey: (key: string) => void
  openNoteTarget: (vaultId: string, relPath: string) => void
  handleMarkdownLinkClick: (
    tabKey: string,
    href: string,
    event: MouseEvent<HTMLAnchorElement>,
  ) => void
}

export function useNoteTabNavigation(input: UseNoteTabNavigationInput): NoteTabNavigationApi {
  const {
    applyTabStateAndSyncUrl,
    tabStateRef,
    sessionsRef,
    activeVaultIdRef,
    resolveNoteLabel,
    expandDirAndAncestors,
    fetchNote,
    flushEditingTabIfDirty,
    updateTabState,
    updateParams,
    downloadAsset,
  } = input

  const openNoteInternal = useCallback(
    (notePath: string, mode: 'preview' | 'pinned', options?: { push?: boolean }): void => {
      if (notePath === '' || notePath === NOTES_LIST_TAB_KEY) return
      const tabKey = makeNoteTabKey(activeVaultIdRef.current, notePath)
      const prev = tabStateRef.current
      flushEditingTabIfDirty(prev.activeKey, tabKey)
      expandDirAndAncestors(getParentFolder(notePath))
      const shouldPush = options?.push ?? prev.activeKey === NOTES_LIST_TAB_KEY
      const next = openTab(
        prev,
        {
          key: tabKey,
          label: resolveNoteLabel(tabKey),
          icon: 'file-text',
          title: notePath,
        },
        { mode },
      )
      applyTabStateAndSyncUrl(next, shouldPush ? { push: true } : undefined)
      const existing = sessionsRef.current[tabKey]
      if (existing === undefined || (existing.note === undefined && !existing.loading)) {
        void fetchNote(tabKey)
      }
    },
    [
      activeVaultIdRef,
      applyTabStateAndSyncUrl,
      expandDirAndAncestors,
      fetchNote,
      flushEditingTabIfDirty,
      resolveNoteLabel,
      sessionsRef,
      tabStateRef,
    ],
  )

  const selectNote = useCallback(
    (notePath: string): void => {
      openNoteInternal(notePath, 'preview')
    },
    [openNoteInternal],
  )

  const openNotePinned = useCallback(
    (notePath: string): void => {
      openNoteInternal(notePath, 'pinned')
    },
    [openNoteInternal],
  )

  const activateTabByKey = useCallback(
    (key: string): void => {
      const prev = tabStateRef.current
      if (!prev.tabs.some((t) => t.key === key)) return
      flushEditingTabIfDirty(prev.activeKey, key)
      const next = activateTab(prev, key)
      applyTabStateAndSyncUrl(next)
      if (key !== NOTES_LIST_TAB_KEY) {
        const existing = sessionsRef.current[key]
        if (existing === undefined || (existing.note === undefined && !existing.loading)) {
          void fetchNote(key)
        }
      }
    },
    [applyTabStateAndSyncUrl, fetchNote, flushEditingTabIfDirty, sessionsRef, tabStateRef],
  )

  const pinTabByKey = useCallback(
    (key: string): void => {
      updateTabState((prev) => pinTab(prev, key))
    },
    [updateTabState],
  )

  const handleMarkdownLinkClick = useCallback(
    (tabKey: string, href: string, event: MouseEvent<HTMLAnchorElement>): void => {
      const deepLink = parseNotesDeepLinkHref(href)
      if (deepLink !== null) {
        event.preventDefault()
        if (deepLink.vaultId === activeVaultIdRef.current) {
          if (deepLink.relPath === parseNoteTabKey(tabKey).relPath) return
          openNoteInternal(deepLink.relPath, 'preview', { push: true })
        } else {
          flushEditingTabIfDirty(tabStateRef.current.activeKey)
          updateParams(
            {
              vault: deepLink.vaultId === NOTES_DEFAULT_VAULT_ID ? undefined : deepLink.vaultId,
              folder: undefined,
              tag: undefined,
              path: deepLink.relPath,
            },
            { push: true },
          )
        }
        return
      }

      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      const resolvedNote = resolveRelativeNotePath(relPath, href)
      if (resolvedNote !== null) {
        event.preventDefault()
        if (resolvedNote === relPath) return
        openNoteInternal(resolvedNote, 'preview', { push: true })
        return
      }

      const resolvedAsset = resolveRelativeAssetPath(relPath, href, {
        allowAnyVaultFolder: vaultId !== NOTES_DEFAULT_VAULT_ID,
      })
      if (resolvedAsset !== null) {
        event.preventDefault()
        void downloadAsset(resolvedAsset, undefined, vaultId)
      }
    },
    [
      activeVaultIdRef,
      downloadAsset,
      flushEditingTabIfDirty,
      openNoteInternal,
      tabStateRef,
      updateParams,
    ],
  )

  const openNoteTarget = useCallback(
    (targetVaultId: string, targetPath: string): void => {
      if (targetVaultId === activeVaultIdRef.current) {
        openNoteInternal(targetPath, 'preview', { push: true })
        return
      }
      flushEditingTabIfDirty(tabStateRef.current.activeKey)
      updateParams(
        {
          vault: targetVaultId === NOTES_DEFAULT_VAULT_ID ? undefined : targetVaultId,
          folder: undefined,
          tag: undefined,
          path: targetPath,
        },
        { push: true },
      )
    },
    [activeVaultIdRef, flushEditingTabIfDirty, openNoteInternal, tabStateRef, updateParams],
  )

  return {
    openNoteInternal,
    selectNote,
    openNotePinned,
    activateTabByKey,
    pinTabByKey,
    openNoteTarget,
    handleMarkdownLinkClick,
  }
}
