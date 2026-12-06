/**
 * Workspace file preview controller hook (pure .ts, Fast Refresh safe).
 *
 * Shared by `WorkspaceFilePreviewModal` and `WorkspaceFileSurface`:
 * - Stale-while-revalidate blob loading (`useRefreshablePreviewBlobLoad`);
 * - `view` (`rich` | `source`, auto-switching when `startLine` is present);
 * - Background revalidation on window focus, visibility restore, conversation turn
 *   settlement, `windowMode` restore from `'minimized'`, and `active` `false -> true`
 *   (suppressed whenever `active === false` or `windowMode === 'minimized'`);
 * - Manual refresh with toast notification on failure, text decoding, preview kind
 *   derivation, Markdown outline sync, line badge label, and browser download.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useKeepAliveBoundary, type ModalWindowMode } from '@helmx/ui'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { conversationsApi } from '../../lib/api.js'
import { useConversationSummary, useStoreActions } from '../../lib/store-context.js'
import type { OutlineHeadingNode } from '../outline-model.js'
import type { CodeLineRange } from '../syntax-code-model.js'
import {
  useFilePreviewText,
  useMarkdownOutlineSync,
  type FilePreviewLoadState,
  type FilePreviewTextState,
} from '../use-file-preview.js'
import { deriveFilePreviewKind } from './preview-kind-model.js'
import { useRefreshablePreviewBlobLoad } from './use-preview-blob-load.js'
import {
  hasWorkspaceConversationSettled,
  shouldTriggerFocusRevalidate,
  type WorkspaceConversationWatchSnapshot,
} from './workspace-refresh-model.js'

export interface UseWorkspaceFilePreviewOptions {
  conversationId: number
  path: string
  startLine?: number
  endLine?: number
  active?: boolean
  onWindowModeChange?: (mode: ModalWindowMode) => void
}

export interface UseWorkspaceFilePreviewResult {
  readonly state: FilePreviewLoadState
  readonly refreshing: boolean
  readonly refreshError: string | null
  readonly staleVisible: boolean
  readonly view: 'rich' | 'source'
  readonly setView: (view: 'rich' | 'source') => void
  readonly fileName: string
  readonly workspaceBaseDir: string | undefined
  readonly mime: string
  readonly text: string | null
  readonly textState: FilePreviewTextState
  readonly isTextLike: boolean
  readonly markdown: boolean
  readonly language: string
  readonly markdownOutline: OutlineHeadingNode[]
  readonly activeMarkdownHeading: number | undefined
  readonly jumpToMarkdownHeading: (headingIndex: number) => void
  readonly highlightLines: CodeLineRange | undefined
  readonly lineBadge: string | null
  readonly modalBodyRef: RefObject<HTMLDivElement | null>
  readonly markdownPreviewRef: RefObject<HTMLDivElement | null>
  readonly handleWindowModeChange: (mode: ModalWindowMode) => void
  readonly handleManualRefresh: () => void
  readonly download: () => void
}

function posixDirname(filePath: string): string | undefined {
  const slashIdx = filePath.lastIndexOf('/')
  if (slashIdx <= 0) return undefined
  return filePath.slice(0, slashIdx)
}

function posixBasename(filePath: string): string {
  const slashIdx = filePath.lastIndexOf('/')
  return slashIdx === -1 ? filePath : filePath.slice(slashIdx + 1)
}

export function useWorkspaceFilePreview({
  conversationId,
  path,
  startLine,
  endLine,
  active,
  onWindowModeChange,
}: UseWorkspaceFilePreviewOptions): UseWorkspaceFilePreviewResult {
  const { pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const isActive = active !== false
  const resetKey = `${conversationId}:${path}`
  const { state, refreshing, refreshError, revalidate } = useRefreshablePreviewBlobLoad(
    resetKey,
    (signal) => conversationsApi.fetchWorkspaceFileBlob(conversationId, path, true, signal),
  )
  const [view, setView] = useState<'rich' | 'source'>(() => (startLine !== undefined ? 'source' : 'rich'))
  const modalBodyRef = useRef<HTMLDivElement | null>(null)
  const markdownPreviewRef = useRef<HTMLDivElement | null>(null)

  const keepAliveBoundary = useKeepAliveBoundary()
  const windowModeRef = useRef<ModalWindowMode>('modal')
  const isActiveRef = useRef(isActive)
  isActiveRef.current = isActive
  const prevActiveRef = useRef(isActive)
  const prevResetKeyRef = useRef(resetKey)
  const lastFocusAttemptAtRef = useRef(0)
  const prevConvSnapshotRef = useRef<WorkspaceConversationWatchSnapshot>({})
  const watchedSummary = useConversationSummary(conversationId)

  useEffect(() => {
    setView(startLine !== undefined ? 'source' : 'rich')
  }, [conversationId, path, startLine])

  useEffect(() => {
    lastFocusAttemptAtRef.current = 0
  }, [resetKey])

  useEffect(() => {
    prevConvSnapshotRef.current = {}
  }, [conversationId])

  const triggerBackgroundRevalidate = useCallback((): void => {
    if (!isActiveRef.current || windowModeRef.current === 'minimized') return
    void revalidate()
  }, [revalidate])

  // Revalidate cleanly when an embedded surface returns to foreground (`active: false -> true`)
  // unless the target (`resetKey`) itself just changed and launched a fresh initial load.
  // When hidden inside `<KeepAliveBoundary>`, `<Activity mode="hidden">` cleans up effects
  // without running the `active=false` effect body, so mark `prevActiveRef` false on hide.
  useEffect(() => {
    const wasActive = prevActiveRef.current
    const resetKeyChanged = prevResetKeyRef.current !== resetKey
    prevActiveRef.current = isActive
    prevResetKeyRef.current = resetKey
    if (!wasActive && isActive && !resetKeyChanged && windowModeRef.current !== 'minimized') {
      lastFocusAttemptAtRef.current = Date.now()
      void revalidate()
    }
    return () => {
      if (keepAliveBoundary?.isHidden() === true) {
        prevActiveRef.current = false
      }
    }
  }, [isActive, resetKey, revalidate, keepAliveBoundary])

  useEffect(() => {
    if (watchedSummary === undefined) return
    const nextSnapshot: WorkspaceConversationWatchSnapshot = {
      id: conversationId,
      status: watchedSummary.status,
      completionSeq: watchedSummary.completionSeq,
    }
    const settled = hasWorkspaceConversationSettled(prevConvSnapshotRef.current, nextSnapshot)
    prevConvSnapshotRef.current = nextSnapshot
    if (settled) {
      triggerBackgroundRevalidate()
    }
  }, [conversationId, watchedSummary, triggerBackgroundRevalidate])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const onFocusOrVisible = (): void => {
      if (
        document.visibilityState === 'hidden' ||
        !isActiveRef.current ||
        windowModeRef.current === 'minimized'
      ) {
        return
      }
      const now = Date.now()
      if (!shouldTriggerFocusRevalidate(lastFocusAttemptAtRef.current, now)) return
      lastFocusAttemptAtRef.current = now
      triggerBackgroundRevalidate()
    }
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') {
        onFocusOrVisible()
      }
    }
    window.addEventListener('focus', onFocusOrVisible)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('focus', onFocusOrVisible)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [triggerBackgroundRevalidate])

  const onWindowModeChangeRef = useRef(onWindowModeChange)
  onWindowModeChangeRef.current = onWindowModeChange

  const handleWindowModeChange = useCallback(
    (mode: ModalWindowMode): void => {
      const prevMode = windowModeRef.current
      windowModeRef.current = mode
      onWindowModeChangeRef.current?.(mode)
      if (prevMode === 'minimized' && mode !== 'minimized' && isActiveRef.current) {
        lastFocusAttemptAtRef.current = Date.now()
        void revalidate()
      }
    },
    [revalidate],
  )

  const handleManualRefresh = useCallback((): void => {
    void revalidate().then((res) => {
      if (!res.ok && res.aborted !== true && res.error !== undefined) {
        pushNotice({
          type: 'notification',
          level: 'error',
          title: t('conv.workspaceFile.refreshFailed'),
          body: res.error,
        })
      }
    })
  }, [revalidate, pushNotice, t])

  const fileName = posixBasename(path)
  const workspaceBaseDir = posixDirname(path)
  const fileMeta = useMemo(() => ({ name: fileName }), [fileName])
  const mime = state.phase === 'loaded' ? state.blob.type : ''
  const loadedBlob = state.phase === 'loaded' ? state.blob : undefined
  const { text, textState } = useFilePreviewText(loadedBlob, fileMeta, mime, resetKey)
  const { isTextLike, markdown, language } = deriveFilePreviewKind(fileName, mime)

  const { markdownOutline, activeMarkdownHeading, jumpToMarkdownHeading } = useMarkdownOutlineSync({
    markdown,
    view,
    text,
    modalBodyRef,
    markdownPreviewRef,
    resetKey,
  })

  const highlightLines = useMemo<CodeLineRange | undefined>(
    () => (startLine !== undefined ? { start: startLine, ...(endLine !== undefined ? { end: endLine } : {}) } : undefined),
    [startLine, endLine],
  )

  const lineBadge =
    startLine !== undefined
      ? endLine !== undefined && endLine > startLine
        ? t('conv.workspaceFile.lineRange', { start: startLine, end: endLine })
        : t('conv.workspaceFile.lineSingle', { line: startLine })
      : null

  const staleVisible = refreshError !== null && state.phase === 'loaded'

  const download = useCallback((): void => {
    void conversationsApi
      .downloadWorkspaceFileToBrowser(conversationId, path, fileName)
      .catch((error: unknown) =>
        pushNotice({
          type: 'notification',
          level: 'error',
          title: t('conv.artifact.downloadFailed'),
          body: error instanceof Error ? error.message : String(error),
        }),
      )
  }, [conversationId, path, fileName, pushNotice, t])

  return {
    state,
    refreshing,
    refreshError,
    staleVisible,
    view,
    setView,
    fileName,
    workspaceBaseDir,
    mime,
    text,
    textState,
    isTextLike,
    markdown,
    language,
    markdownOutline,
    activeMarkdownHeading,
    jumpToMarkdownHeading,
    highlightLines,
    lineBadge,
    modalBodyRef,
    markdownPreviewRef,
    handleWindowModeChange,
    handleManualRefresh,
    download,
  }
}
