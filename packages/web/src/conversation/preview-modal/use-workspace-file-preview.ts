/**
 * Workspace file preview controller hook (pure .ts, Fast Refresh safe).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useKeepAliveBoundary, type ModalWindowMode } from '@helmx/ui'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { conversationsApi } from '../../lib/api.js'
import { errorText } from '../../lib/error-text.js'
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
import { consumeWorkspaceFilePrefetch } from './workspace-file-prefetch.js'
import { isOutsideCwdPath } from '../workspace-file-url.js'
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
  readonly resolvedPath: string | undefined
  readonly insideCwd: boolean
  readonly nodeId: string | undefined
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
  const [fileMetaState, setFileMetaState] = useState<{
    key: string
    resolvedPath?: string
    insideCwd?: boolean
  }>({ key: resetKey })
  const loadWorkspaceFile = useCallback(
    async (signal: AbortSignal): Promise<Blob> => {
      const prefetched = consumeWorkspaceFilePrefetch(conversationId, path)
      const result =
        prefetched ??
        (await conversationsApi.fetchWorkspaceFile(conversationId, path, {
          inline: true,
          scope: 'node',
          signal,
        }))
      setFileMetaState({
        key: resetKey,
        ...(result.resolvedPath !== undefined ? { resolvedPath: result.resolvedPath } : {}),
        ...(result.insideCwd !== undefined ? { insideCwd: result.insideCwd } : {}),
      })
      return result.blob
    },
    [conversationId, path, resetKey],
  )
  const { state, refreshing, refreshError, revalidate } = useRefreshablePreviewBlobLoad(
    resetKey,
    loadWorkspaceFile,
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
  const prevViewIdentityRef = useRef<{ conversationId: number; path: string; startLine: number | undefined }>({
    conversationId,
    path,
    startLine,
  })
  const prevConvIdRef = useRef(conversationId)
  const watchedSummary = useConversationSummary(conversationId)
  const onWindowModeChangeRef = useRef(onWindowModeChange)
  onWindowModeChangeRef.current = onWindowModeChange

  useEffect(() => {
    const prev = prevViewIdentityRef.current
    if (prev.conversationId === conversationId && prev.path === path && prev.startLine === startLine) return
    prevViewIdentityRef.current = { conversationId, path, startLine }
    setView(startLine !== undefined ? 'source' : 'rich')
  }, [conversationId, path, startLine])

  useEffect(() => {
    lastFocusAttemptAtRef.current = 0
  }, [resetKey])

  useEffect(() => {
    if (prevConvIdRef.current === conversationId) return
    prevConvIdRef.current = conversationId
    prevConvSnapshotRef.current = {}
  }, [conversationId])

  const triggerBackgroundRevalidate = useCallback((): void => {
    if (isActiveRef.current && windowModeRef.current !== 'minimized') void revalidate()
  }, [revalidate])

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
      if (keepAliveBoundary?.isHidden() === true) prevActiveRef.current = false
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
    if (settled) triggerBackgroundRevalidate()
  }, [conversationId, watchedSummary, triggerBackgroundRevalidate])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const onFocusOrVisible = (): void => {
      if (document.visibilityState === 'hidden' || !isActiveRef.current || windowModeRef.current === 'minimized') return
      const now = Date.now()
      if (!shouldTriggerFocusRevalidate(lastFocusAttemptAtRef.current, now)) return
      lastFocusAttemptAtRef.current = now
      triggerBackgroundRevalidate()
    }
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'visible') onFocusOrVisible()
    }
    window.addEventListener('focus', onFocusOrVisible)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('focus', onFocusOrVisible)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [triggerBackgroundRevalidate])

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
        pushNotice({ type: 'notification', level: 'error', title: t('conv.workspaceFile.refreshFailed'), body: res.error })
      }
    })
  }, [revalidate, pushNotice, t])

  const activeMeta = fileMetaState.key === resetKey ? fileMetaState : undefined
  const insideCwd = activeMeta?.insideCwd ?? !isOutsideCwdPath(path)
  const resolvedPath = activeMeta?.resolvedPath
  const nodeId = watchedSummary?.nodeId
  const basePath = !insideCwd && resolvedPath !== undefined ? resolvedPath : path
  const sepIdx = Math.max(basePath.lastIndexOf('/'), basePath.lastIndexOf('\\'))
  const fileName = sepIdx === -1 ? basePath : basePath.slice(sepIdx + 1)
  const workspaceBaseDir = sepIdx > 0 ? basePath.slice(0, sepIdx) : sepIdx === 0 ? basePath[0] : undefined
  const fileMeta = useMemo(() => ({ name: fileName }), [fileName])
  const mime = state.phase === 'loaded' ? state.blob.type : ''
  const { text, textState } = useFilePreviewText(state.phase === 'loaded' ? state.blob : undefined, fileMeta, mime, resetKey)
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

  const download = useCallback((): void => {
    void conversationsApi.downloadWorkspaceFileToBrowser(conversationId, path, fileName).catch((error: unknown) =>
      pushNotice({ type: 'notification', level: 'error', title: t('conv.artifact.downloadFailed'), body: errorText(error) }),
    )
  }, [conversationId, path, fileName, pushNotice, t])

  return {
    state,
    refreshing,
    refreshError,
    staleVisible: refreshError !== null && state.phase === 'loaded',
    view,
    setView,
    fileName,
    workspaceBaseDir,
    resolvedPath,
    insideCwd,
    nodeId,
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
