import { Children, createContext, Fragment, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import Markdown, { defaultUrlTransform, type Components, type Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkBreaks from 'remark-breaks'
import type { CodeLineRange } from './syntax-code-model.js'
import {
  formatNavigationTargetHash,
  parseNavigationTarget,
  type ParsedNavigationTarget,
} from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  CopyButton,
  extractMarkdownFrontmatter,
  HelmxIcon,
  MarkdownFrontmatterCard,
  ModalDialog,
  PaneToolbar,
  ToggleChip,
  useKeepAliveBoundary,
  type HelmxIconName,
} from '@helmx/ui'
import { parseArtifactUrl } from '@helmx/plugin-client'
import type { MarkdownViewProps } from '@helmx/plugin-client'
import {
  useConversationSummary,
  useConversationTreeWorkspaces,
  useOptionalGroupedUi,
  useOptionalPlugins,
  usePluginCatalogReady,
  useStoreActions,
} from '../lib/store-context.js'
import { LazyMount } from '../ui/LazyMount.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { WebMessageKey } from '../i18n/catalog.js'
import { CodeBlockRenderer } from './CodeBlockRenderer.js'
import { resolveScreenTargetMeta } from './context-references.js'
import { ImageLightboxModal } from './ImageLightboxModal.js'
import { StandardCodeBlock } from './StandardCodeBlock.js'
import { extractTableMetrics, type TableMetrics } from './table-export-model.js'
import { useBeforeAnchorJump } from './timeline-reading-jump-context.js'
import { useConversationVisibility } from './conversation-visibility-context.js'
import { useKeepAliveBlobUrl } from './use-keep-alive-blob-url.js'
import { artifactsApi, conversationsApi } from '../lib/api.js'
import {
  isDisallowedFileUrl,
  resolveWorkspaceFileRef,
  type ResolvedWorkspaceFileTarget,
  type WorkspaceFileRef,
} from './workspace-file-url.js'
import { useOpenWorkspaceFile } from './preview-modal/workspace-file-opener.js'
import {
  allocateHeadingSlug,
  encodeHeadingSlugSeed,
  extractBlockHeadingStats,
  isGithubAlertType,
  remarkEmptyLineBreaks,
  remarkGithubAlerts,
  remarkHeadingIndices,
  remarkHeadingSlugs,
  splitStreamingMarkdownBlocks,
  type BlockHeadingStats,
  type GithubAlertType,
} from './markdown-model.js'

const GITHUB_ALERT_META: Record<GithubAlertType, { icon: HelmxIconName; labelKey: WebMessageKey }> = {
  note: { icon: 'info', labelKey: 'conv.markdown.alertNote' },
  tip: { icon: 'sparkles', labelKey: 'conv.markdown.alertTip' },
  important: { icon: 'alert-circle', labelKey: 'conv.markdown.alertImportant' },
  warning: { icon: 'alert-triangle', labelKey: 'conv.markdown.alertWarning' },
  caution: { icon: 'shield-alert', labelKey: 'conv.markdown.alertCaution' },
}

const wholeDocumentRemarkPlugins: Options['remarkPlugins'] = [
  remarkGfm,
  remarkEmptyLineBreaks,
  remarkGithubAlerts,
  remarkHeadingIndices,
  remarkHeadingSlugs,
]
const wholeDocumentBreaksRemarkPlugins: Options['remarkPlugins'] = [
  remarkGfm,
  remarkEmptyLineBreaks,
  remarkGithubAlerts,
  remarkBreaks,
  remarkHeadingIndices,
  remarkHeadingSlugs,
]
const FOOTNOTE_BACKREF_ARROW_RE = /^\u21a9[\ufe0e\ufe0f]?$/
const EXPLICIT_IMAGE_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/
const SAFE_MEDIA_PREFIXES = ['blob:', 'data:image/', 'data:audio/', 'data:video/', 'https://', 'http://'] as const

const DeferWorkspaceMediaContext = createContext(false)
const InsideMarkdownLinkContext = createContext(false)

export type { MarkdownViewProps }

function buildRemarkPlugins(
  breaks: boolean,
  headingOffset?: number,
  slugSeed = '',
): Options['remarkPlugins'] {
  if (headingOffset === undefined && slugSeed === '') {
    return breaks ? wholeDocumentBreaksRemarkPlugins : wholeDocumentRemarkPlugins
  }
  const plugins: NonNullable<Options['remarkPlugins']> = [
    remarkGfm,
    remarkEmptyLineBreaks,
    remarkGithubAlerts,
  ]
  if (breaks) plugins.push(remarkBreaks)
  plugins.push(headingOffset === undefined ? remarkHeadingIndices : [remarkHeadingIndices, { offset: headingOffset }])
  plugins.push(slugSeed === '' ? remarkHeadingSlugs : [remarkHeadingSlugs, { slugSeed }])
  return plugins
}

function renderFootnoteBackrefChildren(children: ReactNode): ReactNode {
  let replaced = false
  const mapped = Children.map(children, (child) => {
    if (!replaced && typeof child === 'string' && FOOTNOTE_BACKREF_ARROW_RE.test(child.trim())) {
      replaced = true
      return <HelmxIcon name="corner-down-left" size={11} aria-hidden="true" />
    }
    return child
  })
  return replaced ? mapped : children
}

function normalizeAnchorId(value: string): string {
  return value.trim().toLowerCase().replace(/-+/g, '-').replace(/^-+|-+$/g, '')
}

function findElementByIdWithin(root: Element | null, id: string): HTMLElement | null {
  if (root === null) return null
  const lowerTarget = id.toLowerCase()
  const normalizedTarget = normalizeAnchorId(id)
  let caseInsensitiveMatch: HTMLElement | null = null
  let looseMatch: HTMLElement | null = null
  for (const el of root.querySelectorAll('[id]')) {
    if (!(el instanceof HTMLElement)) continue
    if (el.id === id) return el
    if (caseInsensitiveMatch === null && el.id.toLowerCase() === lowerTarget) caseInsensitiveMatch = el
    if (looseMatch === null && normalizedTarget !== '' && normalizeAnchorId(el.id) === normalizedTarget) {
      looseMatch = el
    }
  }
  return caseInsensitiveMatch ?? looseMatch
}

function passthroughHandledMarkdownUrl(url: string, key: string, node: { tagName?: string }): string {
  if ((node.tagName === 'a' && key === 'href') || (node.tagName === 'img' && key === 'src')) return url
  return defaultUrlTransform(url)
}

function extractCodeBlock(node: unknown): { language: string; code: string } | null {
  if (node === null || typeof node !== 'object') return null
  const codeEl = (node as { children?: unknown }).children
  if (!Array.isArray(codeEl) || codeEl.length === 0) return null
  const first = codeEl[0] as { tagName?: unknown; properties?: unknown; children?: unknown } | undefined
  if (first === null || typeof first !== 'object' || first.tagName !== 'code') return null
  const className = (first.properties as { className?: unknown } | undefined)?.className
  const langs = Array.isArray(className) ? className.map(String) : typeof className === 'string' ? [className] : []
  const langClass = langs.find((c) => c.startsWith('language-')) ?? ''
  const textEls = Array.isArray(first.children) ? first.children : []
  const code = textEls
    .map((c) => (typeof (c as { value?: unknown }).value === 'string' ? (c as { value: string }).value : ''))
    .join('')
    .replace(/\n$/, '')
  return code === '' ? null : { language: langClass.replace('language-', '').trim(), code }
}

function isCustomResolvableImageSrc(raw: string | undefined): raw is string {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  return (
    trimmed !== '' &&
    !trimmed.startsWith('#') &&
    !trimmed.startsWith('//') &&
    !EXPLICIT_IMAGE_SCHEME_RE.test(trimmed) &&
    !isDisallowedFileUrl(trimmed)
  )
}

function isSafeResolvedMediaUrl(url: string): boolean {
  const lower = url.trim().toLowerCase()
  return lower !== '' && SAFE_MEDIA_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

function decodeUriSegment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

type NonArtifactNavigationTarget = Exclude<ParsedNavigationTarget, { kind: 'artifact' }>

type InlineLinkDescriptor =
  | { kind: 'artifact'; artifactId: string }
  | { kind: 'navTarget'; target: NonArtifactNavigationTarget; rawHref: string }
  | { kind: 'workspaceFile'; fileRef: ResolvedWorkspaceFileTarget }
  | { kind: 'disallowed' }
  | { kind: 'empty' }
  | { kind: 'link'; safeHref: string }

function resolveInlineLinkDescriptor(
  href: string | undefined,
  wsCtx: Parameters<typeof resolveWorkspaceFileRef>[1] | undefined,
): InlineLinkDescriptor {
  const artifactId = parseArtifactUrl(href)
  if (artifactId !== null) return { kind: 'artifact', artifactId }
  const navTarget = parseNavigationTarget(href)
  if (navTarget !== null && navTarget.kind !== 'artifact') {
    return { kind: 'navTarget', target: navTarget, rawHref: href!.trim() }
  }
  if (wsCtx !== undefined) {
    const fileRef = resolveWorkspaceFileRef(href, { ...wsCtx, scope: 'node' })
    if (fileRef !== null) return { kind: 'workspaceFile', fileRef }
  }
  if (isDisallowedFileUrl(href)) return { kind: 'disallowed' }
  const trimmed = typeof href === 'string' ? href.trim() : ''
  const safeHref = trimmed === '' ? '' : defaultUrlTransform(trimmed)
  return safeHref === '' ? { kind: 'empty' } : { kind: 'link', safeHref }
}

export function CodeBlockView({
  code,
  language,
  showLineNumbers,
  highlightLines,
}: {
  code: string
  language: string
  showLineNumbers?: boolean
  highlightLines?: CodeLineRange
}): ReactNode {
  return (
    <StandardCodeBlock
      language={language}
      code={code}
      flush
      showLineNumbers={showLineNumbers}
      highlightLines={highlightLines}
    />
  )
}

function AttachmentChipSpan({ icon = 'file-text', label }: { icon?: HelmxIconName; label: ReactNode }): ReactNode {
  return (
    <span className="attachment-chip">
      <HelmxIcon name={icon} size={11} />
      <span>{label}</span>
    </span>
  )
}

function InlineMediaView({
  media,
  loading,
  label,
  onOpenPreview,
}: {
  media: { url: string; mime: string } | null
  loading: boolean
  label: string
  onOpenPreview: () => void
}): ReactNode {
  const { t } = useWebLocale()
  if (loading) return <AttachmentChipSpan icon="loader" label={label} />
  if (media !== null) {
    if (media.mime.startsWith('image/')) {
      return (
        <button
          type="button"
          className="attachment-image-thumb"
          title={t('conv.attachment.clickToEnlarge', { name: label })}
          onClick={onOpenPreview}
        >
          <img src={media.url} alt={label} loading="lazy" />
        </button>
      )
    }
    if (media.mime.startsWith('audio/')) return <audio controls src={media.url} className="markdown-media-audio" />
    if (media.mime.startsWith('video/')) return <video controls src={media.url} className="markdown-media-video" />
  }
  return (
    <button
      type="button"
      className="attachment-chip"
      title={t('conv.attachment.clickToPreview', { label })}
      onClick={onOpenPreview}
    >
      <HelmxIcon name="file-text" size={11} />
      <span>{label}</span>
    </button>
  )
}

function KeepAliveInlineMedia({
  cacheKey,
  fetchBlob,
  label,
  onOpenPreview,
}: {
  cacheKey: string
  fetchBlob: (signal: AbortSignal) => Promise<Blob>
  label: string
  onOpenPreview: () => void
}): ReactNode {
  const { url, mime, loading } = useKeepAliveBlobUrl(cacheKey, fetchBlob)
  return (
    <InlineMediaView
      media={url !== null ? { url, mime } : null}
      loading={loading}
      label={label}
      onOpenPreview={onOpenPreview}
    />
  )
}

function LightboxableImage({
  src,
  alt,
  title,
  label,
  openExternalUrl,
  onError,
}: {
  src: string
  alt?: string
  title?: string
  label: string
  openExternalUrl?: string
  onError?: () => void
}): ReactNode {
  const { t } = useWebLocale()
  const insideLink = useContext(InsideMarkdownLinkContext)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const img = <img src={src} alt={alt ?? ''} title={title} loading="lazy" onError={onError} />
  if (insideLink) return img
  return (
    <>
      <button
        type="button"
        className="msg-md-img-btn"
        title={t('conv.attachment.clickToEnlarge', { name: label })}
        onClick={() => setLightboxOpen(true)}
      >
        {img}
      </button>
      {lightboxOpen ? (
        <ImageLightboxModal
          src={src}
          alt={label}
          openExternalUrl={openExternalUrl}
          onClose={() => setLightboxOpen(false)}
        />
      ) : null}
    </>
  )
}

function ResolvedMarkdownImage({
  src,
  alt,
  title,
  resolveImageRef,
}: {
  src: string
  alt?: string
  title?: string
  resolveImageRef: RefObject<MarkdownViewProps['resolveImage']>
}): ReactNode {
  const { t } = useWebLocale()
  const defer = useContext(DeferWorkspaceMediaContext)
  const [resolved, setResolved] = useState<{ url: string; mime?: string } | null>(null)
  const [loading, setLoading] = useState(true)
  const [imgError, setImgError] = useState(false)
  const label = alt || title || decodeUriSegment(src.split('/').pop() ?? '') || t('conv.workbench.formatImage')

  useEffect(() => {
    if (defer) {
      setLoading(true)
      setResolved(null)
      setImgError(false)
      return
    }
    const resolver = resolveImageRef.current
    if (resolver === undefined) {
      setResolved(null)
      setLoading(false)
      return
    }

    let cancelled = false
    let activeDispose: (() => void) | undefined
    const controller = new AbortController()
    setLoading(true)
    setResolved(null)
    setImgError(false)

    void Promise.resolve()
      .then(() => resolver(src, controller.signal))
      .then((result) => {
        if (cancelled || controller.signal.aborted) {
          result?.dispose?.()
          return
        }
        if (result === null || !isSafeResolvedMediaUrl(result.url)) {
          result?.dispose?.()
          setResolved(null)
          setLoading(false)
          return
        }
        activeDispose = result.dispose
        setResolved({ url: result.url, ...(result.mime !== undefined ? { mime: result.mime } : {}) })
        setLoading(false)
      })
      .catch(() => {
        if (cancelled || controller.signal.aborted) return
        setResolved(null)
        setLoading(false)
      })

    return () => {
      cancelled = true
      controller.abort()
      activeDispose?.()
      activeDispose = undefined
    }
  }, [src, defer, resolveImageRef])

  if (defer || loading) return <AttachmentChipSpan icon="loader" label={label} />

  if (resolved !== null && !imgError) {
    const mimeBase = resolved.mime?.split(';')[0]?.trim().toLowerCase()
    if (mimeBase !== undefined && mimeBase !== '') {
      if (mimeBase.startsWith('audio/')) return <audio controls src={resolved.url} className="markdown-media-audio" />
      if (mimeBase.startsWith('video/')) return <video controls src={resolved.url} className="markdown-media-video" />
      if (!mimeBase.startsWith('image/')) return <AttachmentChipSpan label={label} />
    }
    return (
      <LightboxableImage
        src={resolved.url}
        alt={alt}
        title={title}
        label={label}
        onError={() => setImgError(true)}
      />
    )
  }

  return <AttachmentChipSpan label={label} />
}

function triggerCsvDownload(filename: string, csv: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return
  }
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function isTableHostHidden(element: HTMLElement): boolean {
  return element.closest('[hidden], [inert], [data-conversation-staged="false"]') !== null
}

function MarkdownTableWrap({ children, conversationId }: { children: ReactNode; conversationId?: number }): ReactNode {
  const { t } = useWebLocale()
  const visibility = useConversationVisibility()
  const boundary = useKeepAliveBoundary()
  const ownerId = visibility?.conversationId ?? conversationId
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const tableRef = useRef<HTMLTableElement | null>(null)
  const [overflow, setOverflow] = useState({ left: false, right: false, wide: false })
  const [expanded, setExpanded] = useState<{ ownerId: number | undefined } | null>(null)
  const [freezeFirstCol, setFreezeFirstCol] = useState(true)
  const [wrapCells, setWrapCells] = useState(false)
  const [metrics, setMetrics] = useState<TableMetrics>({ rows: 0, cols: 0, csv: '' })
  const open = expanded !== null && expanded.ownerId === ownerId && visibility?.staged !== false

  useLayoutEffect(() => {
    if (!open) {
      if (expanded !== null) setExpanded(null)
      return
    }
    const host = scrollRef.current
    if (host === null) return
    const closeIfHidden = (): void => {
      if (boundary?.isHidden() === true || isTableHostHidden(host)) setExpanded(null)
    }
    closeIfHidden()
    const observer = typeof MutationObserver === 'function' ? new MutationObserver(closeIfHidden) : null
    // The split or mobile drawer can make an otherwise staged pane inert.
    for (let node: HTMLElement | null = host; node !== null; node = node.parentElement) {
      observer?.observe(node, { attributes: true, attributeFilter: ['hidden', 'inert'] })
    }
    return () => {
      observer?.disconnect()
      if (boundary?.isHidden() === true) setExpanded(null)
    }
  }, [open, expanded, boundary])

  useLayoutEffect(() => {
    if (open) setMetrics(extractTableMetrics(tableRef.current))
  }, [children, open])

  const syncOverflow = useRef<() => void>(() => {})
  syncOverflow.current = () => {
    const el = scrollRef.current
    if (el === null) return
    const left = el.scrollLeft > 2
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2
    const wide = el.scrollWidth > el.clientWidth + 2
    setOverflow((prev) =>
      prev.left === left && prev.right === right && prev.wide === wide ? prev : { left, right, wide },
    )
  }

  useEffect(() => {
    const el = scrollRef.current
    if (el === null) return
    const handleSync = (): void => syncOverflow.current()
    handleSync()
    el.addEventListener('scroll', handleSync, { passive: true })
    const hasWindow = typeof window !== 'undefined'
    if (hasWindow) window.addEventListener('resize', handleSync)
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(handleSync) : null
    ro?.observe(el)
    if (tableRef.current !== null) ro?.observe(tableRef.current)
    return () => {
      el.removeEventListener('scroll', handleSync)
      if (hasWindow) window.removeEventListener('resize', handleSync)
      ro?.disconnect()
    }
  }, [])

  useEffect(() => {
    syncOverflow.current()
  }, [children])

  const openExpandedTable = (): void => {
    const host = scrollRef.current
    if (host === null || isTableHostHidden(host) || boundary?.isHidden() === true) return
    setExpanded({ ownerId })
  }

  return (
    <div
      className="msg-md-table-wrap"
      data-overflow-left={overflow.left ? 'true' : undefined}
      data-overflow-right={overflow.right ? 'true' : undefined}
      data-wide-table={overflow.wide ? 'true' : undefined}
    >
      {overflow.wide ? (
        <div className="msg-md-table-bar">
          <button
            type="button"
            className="msg-md-table-expand-btn"
            onClick={openExpandedTable}
          >
            <HelmxIcon name="maximize-2" size={11} />
            <span>{t('conv.markdown.expandTable')}</span>
          </button>
        </div>
      ) : null}
      <div ref={scrollRef} tabIndex={0} role="region" className="msg-md-table-scroll">
        <table ref={tableRef}>{children}</table>
      </div>
      {open ? (
        <ModalDialog
          open
          dockable
          size="fullscreen"
          flushBody
          icon="table"
          title={t('conv.markdown.wideTableTitle')}
          onClose={() => setExpanded(null)}
          onCloseAutoFocus={(event) => {
            const host = scrollRef.current
            if (host?.isConnected && !isTableHostHidden(host) && boundary?.isHidden() !== true) return
            const doc = (event.target as HTMLElement | null)?.ownerDocument ?? document
            const active = doc.activeElement
            event.preventDefault()
            if (active instanceof HTMLElement && active !== doc.body && active !== doc.documentElement &&
              !isTableHostHidden(active)) return
            const candidates = doc.querySelectorAll<HTMLElement>(
              '[data-conversation-staged="true"] .timeline-scroll, [data-helmx-panel][tabindex]',
            )
            for (const candidate of candidates) {
              if (isTableHostHidden(candidate) || candidate.closest('[aria-hidden="true"]') !== null) continue
              candidate.focus({ preventScroll: true })
              if (doc.activeElement === candidate) break
            }
          }}
          toolbar={
            <PaneToolbar
              surface="transparent"
              border="none"
              density="compact"
              start={
                <div className="msg-md-table-modal-controls">
                  <ToggleChip
                    size="sm"
                    selected={freezeFirstCol}
                    onClick={() => setFreezeFirstCol((prev) => !prev)}
                  >
                    {t('conv.markdown.freezeFirstCol')}
                  </ToggleChip>
                  <ToggleChip
                    size="sm"
                    selected={wrapCells}
                    onClick={() => setWrapCells((prev) => !prev)}
                  >
                    {t('conv.markdown.wrapCells')}
                  </ToggleChip>
                </div>
              }
              meta={
                metrics.cols > 0 ? (
                  <Badge tone="neutral" className="tabular-nums">
                    {t('conv.markdown.wideTableHint', { cols: metrics.cols, rows: metrics.rows })}
                  </Badge>
                ) : undefined
              }
              actions={
                metrics.csv !== '' ? (
                  <>
                    <CopyButton
                      text={metrics.csv}
                      label={t('conv.markdown.copyCsv')}
                      responsiveLabel
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      icon="download"
                      aria-label={t('conv.markdown.downloadCsv')}
                      title={t('conv.markdown.downloadCsv')}
                      onClick={() => triggerCsvDownload('table.csv', metrics.csv)}
                    >
                      <span className="pane-action-label">{t('conv.markdown.downloadCsv')}</span>
                    </Button>
                  </>
                ) : undefined
              }
            />
          }
        >
          <div className="msg-md-table-modal-body">
            <div
              className="msg-md-table-modal-scroll"
              tabIndex={0}
              role="region"
              aria-label={t('conv.markdown.wideTableTitle')}
              data-freeze-first-col={freezeFirstCol ? 'true' : undefined}
              data-wrap-cells={wrapCells ? 'true' : undefined}
            >
              <table>{children}</table>
            </div>
          </div>
        </ModalDialog>
      ) : null}
    </div>
  )
}

function WorkspaceMediaGate({
  conversationId,
  fileRef,
  alt,
  title,
}: {
  conversationId: number
  fileRef: WorkspaceFileRef
  alt?: string
  title?: string
}): ReactNode {
  const { openFilePreview } = useStoreActions()
  const defer = useContext(DeferWorkspaceMediaContext)
  const { t } = useWebLocale()
  const label = alt || title || fileRef.path.split('/').pop() || t('conv.attachment.workspaceFileFallback')
  const fallback = <AttachmentChipSpan label={label} />

  if (defer) return fallback
  return (
    <LazyMount inline scrollRootSelector=".timeline-scroll" fallback={fallback}>
      <KeepAliveInlineMedia
        cacheKey={`${conversationId}:${fileRef.path}`}
        fetchBlob={(signal) => conversationsApi.fetchWorkspaceFileBlob(conversationId, fileRef.path, true, signal)}
        label={label}
        onOpenPreview={() =>
          openFilePreview({
            conversationId,
            path: fileRef.path,
            ...(fileRef.startLine !== undefined ? { startLine: fileRef.startLine } : {}),
            ...(fileRef.endLine !== undefined ? { endLine: fileRef.endLine } : {}),
          })
        }
      />
    </LazyMount>
  )
}

function HelmxTargetLink({
  target,
  rawHref,
  onLinkClickRef,
  children,
}: {
  target: NonArtifactNavigationTarget
  rawHref: string
  onLinkClickRef: RefObject<MarkdownViewProps['onLinkClick']>
  children: ReactNode
}): ReactNode {
  const { openTarget } = useStoreActions()
  const groupedUi = useOptionalGroupedUi()
  const plugins = useOptionalPlugins()
  const pluginCatalogReady = usePluginCatalogReady()
  const { t } = useWebLocale()

  let iconName = target.kind === 'agent' ? 'bot' : target.kind === 'conversation' ? 'message-square' : 'file-text'
  let availability: ReturnType<typeof resolveScreenTargetMeta>['availability'] = 'available'
  if (target.kind === 'screen') {
    const meta = resolveScreenTargetMeta(target, pluginCatalogReady ? plugins : undefined, groupedUi)
    iconName = meta.iconName
    availability = meta.availability
  }

  if (availability !== 'available') {
    const pending = availability === 'pending'
    return (
      <span
        className="attachment-chip helmx-target-link helmx-target-link--unavailable"
        role="link"
        aria-disabled="true"
        aria-busy={pending || undefined}
        title={t(pending ? 'conv.attachment.targetChecking' : 'conv.attachment.targetUnavailable', { target: rawHref })}
      >
        <HelmxIcon name={iconName} size={11} />
        <span>{children}</span>
      </span>
    )
  }

  const dispatchOpen = (metaOrCtrl: boolean) =>
    openTarget(rawHref, metaOrCtrl ? { tabMode: 'pinned', history: 'push' } : { split: true })
  const title = t('conv.attachment.clickToOpenTarget', { target: rawHref })
  const hashHref = formatNavigationTargetHash(target)

  if (hashHref === null) {
    return (
      <button
        type="button"
        className="attachment-chip helmx-target-link"
        title={title}
        onClick={(event) => dispatchOpen(event.metaKey || event.ctrlKey)}
      >
        <HelmxIcon name={iconName} size={11} />
        <span>{children}</span>
      </button>
    )
  }

  return (
    <a
      href={hashHref}
      className="attachment-chip helmx-target-link"
      title={title}
      onClick={(event) => {
        if (event.button !== 0 || event.shiftKey || event.altKey) return
        const cb = onLinkClickRef.current
        if (cb !== undefined && !event.defaultPrevented) cb(rawHref, event)
        if (event.defaultPrevented) return
        event.preventDefault()
        dispatchOpen(event.metaKey || event.ctrlKey)
      }}
    >
      <HelmxIcon name={iconName} size={11} />
      <span>{children}</span>
    </a>
  )
}

interface StreamingMarkdownBlockProps {
  block: string
  headingOffset: number
  slugSeed: string
  components: Components
  deferMediaFetch: boolean
  breaks: boolean
}

const StreamingMarkdownBlock = memo(function StreamingMarkdownBlock({
  block,
  headingOffset,
  slugSeed,
  components,
  deferMediaFetch,
  breaks,
}: StreamingMarkdownBlockProps): ReactNode {
  const remarkPlugins = buildRemarkPlugins(breaks, headingOffset, slugSeed)
  return (
    <DeferWorkspaceMediaContext.Provider value={deferMediaFetch}>
      <Markdown remarkPlugins={remarkPlugins} urlTransform={passthroughHandledMarkdownUrl} components={components}>
        {block}
      </Markdown>
    </DeferWorkspaceMediaContext.Provider>
  )
})

export const MarkdownView = memo(function MarkdownView({
  text,
  conversationId,
  streaming,
  breaks,
  workspaceBaseDir,
  className,
  onLinkClick,
  resolveImage,
  frontmatterTitle,
  frontmatterVariant,
}: MarkdownViewProps): ReactNode {
  const { openArtifactPreview } = useStoreActions()
  const openFile = useOpenWorkspaceFile()
  const summary = useConversationSummary(conversationId)
  const treeWorkspaces = useConversationTreeWorkspaces(conversationId)
  const { t } = useWebLocale()
  const conversationCwd = summary?.cwd
  const onLinkClickRef = useRef(onLinkClick)
  onLinkClickRef.current = onLinkClick
  const resolveImageRef = useRef(resolveImage)
  resolveImageRef.current = resolveImage
  const beforeAnchorJump = useBeforeAnchorJump()
  const beforeAnchorJumpRef = useRef(beforeAnchorJump)
  beforeAnchorJumpRef.current = beforeAnchorJump
  const streamingTail = useContext(DeferWorkspaceMediaContext)
  const hasResolveImage = resolveImage !== undefined
  const rootClass = className ? `msg-ai-body ${className}` : 'msg-ai-body'

  const components = useMemo<Components>(() => {
    const wsCtx: Parameters<typeof resolveWorkspaceFileRef>[1] | undefined =
      conversationId !== undefined
        ? { conversationId, conversationCwd, workspaceBaseDir, treeWorkspaces }
        : undefined

    const openArtifact = (artifactId: string) =>
      openArtifactPreview({ artifactId, ...(conversationId !== undefined ? { conversationId } : {}) })

    const openWorkspace = (fileRef: ResolvedWorkspaceFileTarget) => {
      void openFile({
        conversationId: fileRef.conversationId,
        path: fileRef.path,
        ...(fileRef.startLine !== undefined ? { startLine: fileRef.startLine } : {}),
        ...(fileRef.endLine !== undefined ? { endLine: fileRef.endLine } : {}),
      })
    }

    return {
      pre: ({ children, node }) => {
        const block = extractCodeBlock(node)
        if (block === null) {
          return <pre tabIndex={0} className="msg-md-pre-fallback code-block-pre selectable">{children}</pre>
        }
        const estimatedHeight = Math.min(420, Math.max(72, block.code.split('\n').length * 20 + 40))
        return (
          <LazyMount
            minHeight={estimatedHeight}
            scrollRootSelector=".timeline-scroll"
            fallback={
              <div className="code-block-wrap">
                <div className="code-block-header">
                  <span>{block.language === '' ? 'text' : block.language}</span>
                </div>
                <pre tabIndex={0} className="code-block-pre selectable">
                  <code>{block.code}</code>
                </pre>
              </div>
            }
          >
            <CodeBlockRenderer
              language={block.language}
              code={block.code}
              conversationId={conversationId}
              disableAutoFold={streamingTail}
            />
          </LazyMount>
        )
      },
      blockquote: ({ children, ...rest }) => {
        const rawAlert = (rest as Record<string, unknown>)['data-alert']
        if (!isGithubAlertType(rawAlert)) return <blockquote>{children}</blockquote>
        const meta = GITHUB_ALERT_META[rawAlert]
        const hasBody = Children.toArray(children).some((child) => typeof child !== 'string' || child.trim() !== '')
        return (
          <div className={`md-alert md-alert--${rawAlert}`} data-alert={rawAlert} role="note">
            <div className="md-alert-title">
              <HelmxIcon name={meta.icon} size={13} />
              <span>{t(meta.labelKey)}</span>
            </div>
            <div className="md-alert-body">{hasBody ? children : null}</div>
          </div>
        )
      },
      table: ({ children }) => <MarkdownTableWrap conversationId={conversationId}>{children}</MarkdownTableWrap>,
      a: ({ href, children, id, className, ...rest }) => {
        const extraProps = rest as Record<string, unknown>

        const desc = resolveInlineLinkDescriptor(href, wsCtx)
        if (desc.kind === 'artifact') {
          return (
            <InsideMarkdownLinkContext.Provider value={true}>
              <button
                type="button"
                className="attachment-chip"
                title={t('conv.attachment.clickToPreviewArtifact')}
                onClick={() => openArtifact(desc.artifactId)}
              >
                <HelmxIcon name="file-text" size={11} />
                <span>{children}</span>
              </button>
            </InsideMarkdownLinkContext.Provider>
          )
        }
        if (desc.kind === 'navTarget') {
          return (
            <InsideMarkdownLinkContext.Provider value={true}>
              <HelmxTargetLink target={desc.target} rawHref={desc.rawHref} onLinkClickRef={onLinkClickRef}>
                {children}
              </HelmxTargetLink>
            </InsideMarkdownLinkContext.Provider>
          )
        }
        if (desc.kind === 'workspaceFile') {
          return (
            <InsideMarkdownLinkContext.Provider value={true}>
              <button
                type="button"
                className="attachment-chip"
                title={t('conv.attachment.clickToPreviewWorkspaceFile', { path: desc.fileRef.path })}
                onClick={() => openWorkspace(desc.fileRef)}
              >
                <HelmxIcon name="file-text" size={11} />
                <span>{children}</span>
              </button>
            </InsideMarkdownLinkContext.Provider>
          )
        }
        if (desc.kind === 'disallowed') return <span className="msg-md-disallowed-file">{children}</span>
        if (desc.kind === 'empty') return <span>{children}</span>

        const { safeHref } = desc
        const isHashOnly = safeHref.startsWith('#')
        const footnoteRef = extraProps['data-footnote-ref']
        const footnoteBackref = extraProps['data-footnote-backref']
        const isFootnoteBackref = footnoteBackref !== undefined
        return (
          <InsideMarkdownLinkContext.Provider value={true}>
            <a
              href={safeHref}
              id={typeof id === 'string' && id !== '' ? id : undefined}
              className={typeof className === 'string' && className !== '' ? className : undefined}
              aria-label={typeof extraProps['aria-label'] === 'string' ? extraProps['aria-label'] : undefined}
              aria-describedby={typeof extraProps['aria-describedby'] === 'string' ? extraProps['aria-describedby'] : undefined}
              {...(footnoteRef !== undefined ? { 'data-footnote-ref': footnoteRef } : {})}
              {...(isFootnoteBackref ? { 'data-footnote-backref': footnoteBackref } : {})}
              target={isHashOnly ? undefined : '_blank'}
              rel={isHashOnly ? undefined : 'noreferrer noopener'}
              onClick={(event) => {
                const cb = onLinkClickRef.current
                if (cb !== undefined && !event.defaultPrevented) cb(safeHref, event)
                if (!isHashOnly || event.defaultPrevented) return
                event.preventDefault()
                const rawId = safeHref.slice(1)
                if (rawId === '') return
                const targetId = decodeUriSegment(rawId)
                const targetEl =
                  findElementByIdWithin(event.currentTarget.closest('.msg-ai-body'), targetId) ??
                  (typeof document !== 'undefined' ? document.getElementById(targetId) : null)
                if (targetEl !== null) {
                  beforeAnchorJumpRef.current?.()
                  if (typeof targetEl.scrollIntoView === 'function') {
                    targetEl.scrollIntoView({ behavior: 'smooth', block: /^H[1-6]$/.test(targetEl.tagName) ? 'start' : 'nearest' })
                  }
                  if (!targetEl.hasAttribute('tabindex')) {
                    targetEl.setAttribute('tabindex', '-1')
                  }
                  targetEl.focus({ preventScroll: true })
                }
              }}
            >
              {isFootnoteBackref ? renderFootnoteBackrefChildren(children) : children}
            </a>
          </InsideMarkdownLinkContext.Provider>
        )
      },
      img: ({ src, alt, title }) => {
        const artifactId = parseArtifactUrl(src)
        if (artifactId !== null) {
          const label = alt || title || t('conv.attachment.fallbackLabel')
          return (
            <LazyMount inline scrollRootSelector=".timeline-scroll" fallback={<AttachmentChipSpan label={label} />}>
              <KeepAliveInlineMedia
                cacheKey={artifactId}
                fetchBlob={(signal) => artifactsApi.fetchBlob(artifactId, true, signal)}
                label={label}
                onOpenPreview={() => openArtifact(artifactId)}
              />
            </LazyMount>
          )
        }
        if (wsCtx !== undefined) {
          const fileRef = resolveWorkspaceFileRef(src, { ...wsCtx, scope: 'workspace' })
          if (fileRef !== null) {
            return <WorkspaceMediaGate conversationId={fileRef.conversationId} fileRef={fileRef} alt={alt} title={title} />
          }
        }
        if (hasResolveImage && isCustomResolvableImageSrc(src)) {
          return <ResolvedMarkdownImage src={src.trim()} alt={alt} title={title} resolveImageRef={resolveImageRef} />
        }
        const trimmedSrc = typeof src === 'string' ? src.trim() : ''
        const safeSrc = isDisallowedFileUrl(src) || trimmedSrc === '' ? '' : defaultUrlTransform(trimmedSrc)
        if (safeSrc === '') {
          return <AttachmentChipSpan label={alt || title || t('conv.attachment.disallowedFileLabel')} />
        }
        return (
          <LightboxableImage
            src={safeSrc}
            alt={alt}
            title={title}
            label={alt || title || t('conv.workbench.formatImage')}
            openExternalUrl={safeSrc}
          />
        )
      },
    }
  }, [conversationId, conversationCwd, workspaceBaseDir, treeWorkspaces, openArtifactPreview, openFile, t, hasResolveImage])

  const wholeDocumentPlugins = breaks === true ? wholeDocumentBreaksRemarkPlugins : wholeDocumentRemarkPlugins

  const lastSplitTextRef = useRef<string | null>(null)
  const headingCacheRef = useRef<Map<string, BlockHeadingStats> | null>(null)
  const lastSplitText = lastSplitTextRef.current
  const useBlocks =
    streaming === true || (lastSplitText !== null && (text.startsWith(lastSplitText) || lastSplitText.startsWith(text)))

  if (!useBlocks) {
    lastSplitTextRef.current = null
    headingCacheRef.current = null
    const frontmatter = extractMarkdownFrontmatter(text)
    const bodyText = frontmatter !== null ? frontmatter.body : text
    return (
      <div className={rootClass}>
        {frontmatter !== null && frontmatter.fields.length > 0 ? (
          <MarkdownFrontmatterCard
            fields={frontmatter.fields}
            title={frontmatterTitle ?? t('conv.preview.metadataHeading')}
            variant={frontmatterVariant}
          />
        ) : null}
        {bodyText !== '' || frontmatter === null ? (
          <Markdown remarkPlugins={wholeDocumentPlugins} urlTransform={passthroughHandledMarkdownUrl} components={components}>
            {bodyText}
          </Markdown>
        ) : null}
      </div>
    )
  }

  const blocks = splitStreamingMarkdownBlocks(text)
  lastSplitTextRef.current = text
  const headingCache = (headingCacheRef.current ??= new Map<string, BlockHeadingStats>())
  const liveSources = new Set<string>()
  const offsets: number[] = []
  const slugSeeds: string[] = []
  const slugOccurrences = new Map<string, number>()
  let headingTotal = 0
  const lastBlockIndex = blocks.length - 1
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]!
    offsets.push(headingTotal)
    if (index === lastBlockIndex) {
      slugSeeds.push(
        slugOccurrences.size === 0 ? '' : encodeHeadingSlugSeed(slugOccurrences, extractBlockHeadingStats(block).baseSlugs),
      )
      continue
    }
    liveSources.add(block)
    let stats = headingCache.get(block)
    if (stats === undefined) {
      stats = extractBlockHeadingStats(block)
      headingCache.set(block, stats)
    }
    slugSeeds.push(encodeHeadingSlugSeed(slugOccurrences, stats.baseSlugs))
    headingTotal += stats.h1ToH3Count
    for (const base of stats.baseSlugs) allocateHeadingSlug(base, slugOccurrences)
  }
  for (const source of headingCache.keys()) {
    if (!liveSources.has(source)) headingCache.delete(source)
  }

  return (
    <div className={rootClass}>
      {blocks.map((block, index) => (
        <Fragment key={index}>
          {index > 0 && '\n'}
          <StreamingMarkdownBlock
            block={block}
            headingOffset={offsets[index] ?? 0}
            slugSeed={slugSeeds[index] ?? ''}
            components={components}
            deferMediaFetch={streaming === true && index === lastBlockIndex}
            breaks={breaks === true}
          />
        </Fragment>
      ))}
    </div>
  )
})
