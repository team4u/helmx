import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Badge, IconButton, SegmentedControl, type ModalWindowMode } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { useConversationSummary, useStoreActions } from '../lib/store-context.js'
import { FilePreviewBody } from './FilePreviewBody.js'
import { MarkdownOutlinePopover } from './MarkdownOutlinePopover.js'
import { PreviewModalShell } from './PreviewModalShell.js'
import { deriveFilePreviewKind } from './preview-modal/preview-kind-model.js'
import { useRefreshablePreviewBlobLoad } from './preview-modal/use-preview-blob-load.js'
import {
  hasWorkspaceConversationSettled,
  shouldTriggerFocusRevalidate,
  type WorkspaceConversationWatchSnapshot,
} from './preview-modal/workspace-refresh-model.js'
import { useFilePreviewText, useMarkdownOutlineSync } from './use-file-preview.js'

export interface WorkspaceFilePreviewModalProps {
  conversationId: number
  path: string
  startLine?: number
  endLine?: number
  windowId?: string
  onWindowModeChange?: (mode: ModalWindowMode) => void
  onClose: () => void
  /** Force inline rendering (skips body portal in node test environments). */
  inline?: boolean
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

/**
 * Workspace file preview modal: loads `/api/conversations/:id/files/content`
 * and renders media, rich Markdown (with recursive `workspaceBaseDir`), or
 * syntax-highlighted source with optional `#L<start>(-L<end>)` line highlight.
 * Supports silent stale-while-revalidate refresh on focus, restore from
 * minimize, conversation turn settlement, and explicit manual refresh.
 */
export function WorkspaceFilePreviewModal({
  conversationId,
  path,
  startLine,
  endLine,
  windowId,
  onWindowModeChange,
  onClose,
  inline,
}: WorkspaceFilePreviewModalProps): ReactNode {
  const { pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const resetKey = `${conversationId}:${path}`
  const { state, refreshing, refreshError, revalidate } = useRefreshablePreviewBlobLoad(
    resetKey,
    (signal) => conversationsApi.fetchWorkspaceFileBlob(conversationId, path, true, signal),
  )
  const [view, setView] = useState<'rich' | 'source'>(() => (startLine !== undefined ? 'source' : 'rich'))
  const modalBodyRef = useRef<HTMLDivElement | null>(null)
  const markdownPreviewRef = useRef<HTMLDivElement | null>(null)

  const windowModeRef = useRef<ModalWindowMode>('modal')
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
    if (windowModeRef.current === 'minimized') return
    void revalidate()
  }, [revalidate])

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
      if (document.visibilityState === 'hidden' || windowModeRef.current === 'minimized') return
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

  const handleWindowModeChange = (mode: ModalWindowMode): void => {
    const prevMode = windowModeRef.current
    windowModeRef.current = mode
    onWindowModeChange?.(mode)
    if (prevMode === 'minimized' && mode !== 'minimized') {
      lastFocusAttemptAtRef.current = Date.now()
      void revalidate()
    }
  }

  const handleManualRefresh = (): void => {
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
  }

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

  const highlightLines = useMemo(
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

  const download = (): void => {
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
  }

  return (
    <PreviewModalShell
      title={path}
      ariaLabel={t('conv.workspaceFile.previewAria', { path })}
      windowId={windowId}
      onWindowModeChange={handleWindowModeChange}
      inline={inline}
      onClose={onClose}
      onDownload={download}
      onRetry={handleManualRefresh}
      retrying={refreshing}
      state={state}
      loadingLabel={t('conv.workspaceFile.loading')}
      errorLabel={state.phase === 'error' ? t('conv.workspaceFile.loadFailed', { message: state.message }) : ''}
      copyText={text}
      preferToolbar={isTextLike}
      modalBodyRef={modalBodyRef}
      headerBadges={
        lineBadge !== null || staleVisible ? (
          <>
            {lineBadge !== null ? (
              <Badge tone="neutral" mono className="tabular-nums">{lineBadge}</Badge>
            ) : null}
            {staleVisible ? (
              <Badge tone="warn" title={refreshError}>
                {t('conv.workspaceFile.staleBadge')}
              </Badge>
            ) : null}
          </>
        ) : undefined
      }
      toolbarStart={
        markdown ? (
          <>
            <SegmentedControl<'rich' | 'source'>
              size="sm"
              value={view}
              onValueChange={(v) => setView(v)}
              aria-label={t('conv.artifact.viewModeAria')}
              items={[
                { value: 'rich', label: t('conv.artifact.viewRich') },
                { value: 'source', label: t('conv.artifact.viewSource') },
              ]}
            />
            {markdownOutline.length > 0 ? (
              <MarkdownOutlinePopover
                text={text ?? ''}
                activeHeadingIndex={activeMarkdownHeading}
                onSelectHeading={jumpToMarkdownHeading}
              />
            ) : null}
          </>
        ) : undefined
      }
      toolbarActions={
        <IconButton
          variant="secondary"
          size="sm"
          icon="rotate-cw"
          pending={refreshing}
          label={t('conv.workspaceFile.refresh')}
          onClick={handleManualRefresh}
        />
      }
    >
      {state.phase === 'loaded' ? (
        <FilePreviewBody
          name={fileName}
          mime={mime}
          blobUrl={state.blobUrl}
          text={text}
          textState={textState}
          isTextLike={isTextLike}
          markdown={markdown}
          view={view}
          language={language}
          conversationId={conversationId}
          workspaceBaseDir={workspaceBaseDir}
          markdownPreviewRef={markdownPreviewRef}
          showLineNumbers={text !== null}
          highlightLines={highlightLines}
        />
      ) : null}
    </PreviewModalShell>
  )
}
