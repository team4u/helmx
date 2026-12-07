/**
 * Note tab navigation for the notes library (`builtin:notes`): opening a note as a
 * preview / pinned tab, activating and pinning tabs, and resolving in-note markdown link
 * clicks (same-vault note → tab, cross-vault note → URL switch, relative asset → download).
 * Every navigation flushes a dirty active editor first and lands the active path in the URL
 * via `applyTabStateAndSyncUrl`. Dirty-tab close confirmation lives in `useNoteTabClose`.
 */
import { useCallback, type MouseEvent, type RefObject } from 'react'
import type { PluginClientContext } from '@helmx/protocol/browser'
import { activateTab, openTab, pinTab, reorderTab, type TabStripState } from '@helmx/ui'
import {
  NOTES_DEFAULT_VAULT_ID,
  buildClientNoteDeepLinkTarget,
  getParentFolder,
  makeNoteTabKey,
  parseNoteTabKey,
  parseNotesDeepLinkHref,
  resolveRelativeNotePath,
} from './models.ts'
import { resolveRelativeAssetPath } from './asset-cache.ts'
import type { NoteTabSession } from './note-session.ts'

export interface UseNoteTabNavigationInput {
  ctx: PluginClientContext
  multiDocHosted: boolean
  pinHostTab?: () => void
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
  reorderTabByKey: (fromKey: string, toIndex: number) => void
  openNoteTarget: (vaultId: string, relPath: string) => void
  handleMarkdownLinkClick: (
    tabKey: string,
    href: string,
    event: MouseEvent<HTMLAnchorElement>,
  ) => void
}

export function useNoteTabNavigation(input: UseNoteTabNavigationInput): NoteTabNavigationApi {
  const {
    ctx,
    multiDocHosted,
    pinHostTab,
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
      if (notePath === '') return
      const targetVaultId = activeVaultIdRef.current
      const tabKey = makeNoteTabKey(targetVaultId, notePath)
      const prev = tabStateRef.current
      flushEditingTabIfDirty(prev.activeKey, tabKey)
      expandDirAndAncestors(getParentFolder(notePath))
      if (multiDocHosted) {
        if (tabKey === prev.activeKey) {
          if (mode === 'pinned') {
            pinHostTab?.()
          }
          return
        }
        ctx.openScreen(buildClientNoteDeepLinkTarget(notePath, targetVaultId), {
          tabMode: mode,
          history: 'push',
        })
        return
      }
      const shouldPush = options?.push ?? prev.activeKey === ''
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
      ctx,
      expandDirAndAncestors,
      fetchNote,
      flushEditingTabIfDirty,
      multiDocHosted,
      pinHostTab,
      resolveNoteLabel,
      sessionsRef,
      tabStateRef,
    ],
  )

  const selectNote = useCallback(
    (notePath: string): void => {
      openNoteInternal(notePath, 'pinned')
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
      if (key !== '') {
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

  const reorderTabByKey = useCallback(
    (fromKey: string, toIndex: number): void => {
      updateTabState((prev) => reorderTab(prev, fromKey, toIndex))
    },
    [updateTabState],
  )

  const handleMarkdownLinkClick = useCallback(
    (tabKey: string, href: string, event: MouseEvent<HTMLAnchorElement>): void => {
      const deepLink = parseNotesDeepLinkHref(href)
      if (deepLink !== null) {
        event.preventDefault()
        if (multiDocHosted) {
          const cur = parseNoteTabKey(tabKey)
          if (deepLink.vaultId === cur.vaultId && deepLink.relPath === cur.relPath) return
          flushEditingTabIfDirty(tabStateRef.current.activeKey)
          ctx.openScreen(buildClientNoteDeepLinkTarget(deepLink.relPath, deepLink.vaultId), {
            tabMode: 'pinned',
            history: 'push',
          })
          return
        }
        if (deepLink.vaultId === activeVaultIdRef.current) {
          if (deepLink.relPath === parseNoteTabKey(tabKey).relPath) return
          openNoteInternal(deepLink.relPath, 'pinned', { push: true })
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
        if (multiDocHosted) {
          flushEditingTabIfDirty(tabStateRef.current.activeKey)
          ctx.openScreen(buildClientNoteDeepLinkTarget(resolvedNote, vaultId), {
            tabMode: 'pinned',
            history: 'push',
          })
          return
        }
        openNoteInternal(resolvedNote, 'pinned', { push: true })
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
      ctx,
      downloadAsset,
      flushEditingTabIfDirty,
      multiDocHosted,
      openNoteInternal,
      pinHostTab,
      tabStateRef,
      updateParams,
    ],
  )

  const openNoteTarget = useCallback(
    (targetVaultId: string, targetPath: string): void => {
      if (multiDocHosted) {
        const nextTabKey = makeNoteTabKey(targetVaultId, targetPath)
        flushEditingTabIfDirty(tabStateRef.current.activeKey, nextTabKey)
        if (nextTabKey === tabStateRef.current.activeKey) {
          pinHostTab?.()
          return
        }
        ctx.openScreen(buildClientNoteDeepLinkTarget(targetPath, targetVaultId), {
          tabMode: 'pinned',
          history: 'push',
        })
        return
      }
      if (targetVaultId === activeVaultIdRef.current) {
        openNoteInternal(targetPath, 'pinned', { push: true })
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
    [
      activeVaultIdRef,
      ctx,
      flushEditingTabIfDirty,
      multiDocHosted,
      openNoteInternal,
      pinHostTab,
      tabStateRef,
      updateParams,
    ],
  )

  return {
    openNoteInternal,
    selectNote,
    openNotePinned,
    activateTabByKey,
    pinTabByKey,
    reorderTabByKey,
    openNoteTarget,
    handleMarkdownLinkClick,
  }
}
