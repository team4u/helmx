/**
 * Artifact preview controller hook (pure .ts, Fast Refresh safe).
 *
 * Shared by `ArtifactPreviewModal` and `ArtifactPreviewSurface`:
 * - Blob loading with generation-race guard, ObjectURL lifecycle cleanup and silent revalidation
 *   (`useRefreshablePreviewBlobLoad`);
 * - Artifact metadata lookup + on-demand `loadConversationArtifacts` via stable ref;
 * - Reactive MIME fallback so deep-link metadata arrival decodes text without re-fetching;
 * - Preview kind derivation, Markdown Rich/Source view & outline sync, and browser download.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { ArtifactMetadata } from '@helmx/protocol/browser'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { artifactsApi } from '../../lib/api.js'
import { useConversationArtifacts, useStoreActions } from '../../lib/store-context.js'
import type { OutlineHeadingNode } from '../outline-model.js'
import {
  useFilePreviewText,
  useMarkdownOutlineSync,
  type FilePreviewLoadState,
  type FilePreviewTextState,
} from '../use-file-preview.js'
import { deriveFilePreviewKind } from './preview-kind-model.js'
import { useRefreshablePreviewBlobLoad } from './use-preview-blob-load.js'

export interface UseArtifactPreviewOptions {
  artifactId: string
  conversationId?: number
}

export interface UseArtifactPreviewResult {
  readonly state: FilePreviewLoadState
  readonly refreshing: boolean
  readonly retry: () => void
  readonly meta: ArtifactMetadata | undefined
  readonly name: string
  readonly mime: string
  readonly view: 'rich' | 'source'
  readonly setView: (view: 'rich' | 'source') => void
  readonly text: string | null
  readonly textState: FilePreviewTextState
  readonly isTextLike: boolean
  readonly markdown: boolean
  readonly language: string
  readonly markdownOutline: OutlineHeadingNode[]
  readonly activeMarkdownHeading: number | undefined
  readonly jumpToMarkdownHeading: (headingIndex: number) => void
  readonly modalBodyRef: RefObject<HTMLDivElement | null>
  readonly markdownPreviewRef: RefObject<HTMLDivElement | null>
  readonly download: () => void
}

export function useArtifactPreview({
  artifactId,
  conversationId,
}: UseArtifactPreviewOptions): UseArtifactPreviewResult {
  const convArtifacts = useConversationArtifacts(conversationId)
  const { loadConversationArtifacts, pushNotice } = useStoreActions()
  const { t } = useWebLocale()

  const { state, refreshing, revalidate } = useRefreshablePreviewBlobLoad(
    artifactId,
    (signal) => artifactsApi.fetchBlob(artifactId, true, signal),
  )
  const [view, setView] = useState<'rich' | 'source'>('rich')
  const modalBodyRef = useRef<HTMLDivElement | null>(null)
  const markdownPreviewRef = useRef<HTMLDivElement | null>(null)
  const artifactsLoaded = conversationId !== undefined && convArtifacts !== undefined

  useEffect(() => {
    setView('rich')
  }, [artifactId])

  // Call via ref so shallow store updates (or test re-renders) never re-trigger metadata loading.
  const loadArtifactsRef = useRef(loadConversationArtifacts)
  loadArtifactsRef.current = loadConversationArtifacts

  useEffect(() => {
    if (conversationId !== undefined && !artifactsLoaded) {
      void loadArtifactsRef.current(conversationId)
    }
  }, [conversationId, artifactsLoaded])

  const meta = useMemo(() => {
    if (conversationId === undefined) return undefined
    return (convArtifacts ?? []).find((a) => a.id === artifactId)
  }, [convArtifacts, conversationId, artifactId])

  const mime =
    state.phase === 'loaded' ? state.blob.type || meta?.mimeType || '' : (meta?.mimeType ?? '')
  const loadedBlob = state.phase === 'loaded' ? state.blob : undefined
  const { text, textState } = useFilePreviewText(loadedBlob, meta, mime)

  const name = meta?.name ?? artifactId
  const { isTextLike, markdown, language } = deriveFilePreviewKind(meta?.name, mime)

  const { markdownOutline, activeMarkdownHeading, jumpToMarkdownHeading } = useMarkdownOutlineSync({
    markdown,
    view,
    text,
    modalBodyRef,
    markdownPreviewRef,
    resetKey: artifactId,
  })

  const download = useCallback((): void => {
    void artifactsApi.downloadToBrowser(artifactId, name).catch((error: unknown) =>
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('conv.artifact.downloadFailed'),
        body: error instanceof Error ? error.message : String(error),
      }),
    )
  }, [artifactId, name, pushNotice, t])

  const retry = useCallback((): void => {
    void revalidate()
  }, [revalidate])

  return {
    state,
    refreshing,
    retry,
    meta,
    name,
    mime,
    view,
    setView,
    text,
    textState,
    isTextLike,
    markdown,
    language,
    markdownOutline,
    activeMarkdownHeading,
    jumpToMarkdownHeading,
    modalBodyRef,
    markdownPreviewRef,
    download,
  }
}
