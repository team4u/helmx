import { downloadText } from './code-block-model.js'
import { previewIntent, PreviewModeContext } from '../lib/preview-model.js'
import { Children, createContext, Fragment, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef, type MouseEvent, type ReactNode, type RefObject } from 'react'
import Markdown, { defaultUrlTransform, type Components, type ExtraProps, type Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkBreaks from 'remark-breaks'
import { formatNavigationTargetHash, parseNavigationTarget, type ParsedNavigationTarget } from '@helmx/protocol/browser'
import {
  Badge, Button, CopyButton, extractMarkdownFrontmatter, GITHUB_ALERT_ICONS, HelmxIcon, isGitHubAlertKind,
  MarkdownFrontmatterCard, ModalDialog, PaneToolbar, ToggleChip, useKeepAliveBoundary,
  type GitHubAlertKind, type HelmxIconName,
} from '@helmx/ui'
import { parseArtifactUrl, type MarkdownViewProps } from '@helmx/plugin-client'
import { MarkdownNoticeContext } from './markdown-notice-context.js'
import type { WebMessageKey } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { artifactsApi, conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import {
  useConversationSummary, useConversationTreeWorkspaces, useOptionalGroupedUi,
  useHelmxExternalStore, useOptionalPlugins, usePluginCatalogReady, useStoreActions,
} from '../lib/store-context.js'
import { LazyMount } from '../ui/LazyMount.js'
import { CodeBlockRenderer } from './CodeBlockRenderer.js'
import { resolveScreenTargetMeta } from './context-references.js'
import { useConversationReference } from './use-conversation-reference.js'
import { useConversationVisibility } from './conversation-visibility-context.js'
import { HtmlArtifactCard, type HtmlArtifactItem } from './HtmlArtifactCard.js'
import { ImageLightboxModal } from './ImageLightboxModal.js'
import {
  extractTableMarkdownSource, isFencedCodeBlockClosed,
  rehypeMarkdownSourcePositions, remarkEmptyLineBreaks, remarkGithubAlerts, remarkHeadingIndices,
  streamingBlocks, type StreamingBlock, type MarkdownNodePosition,
} from './markdown-model.js'
import { openWorkspaceFileVerified, useKeepAliveBlobUrl } from './preview-blob-hooks.js'
import { StandardCodeBlock } from './StandardCodeBlock.js'
import type { CodeLineRange } from './syntax-code-model.js'
import { extractTableMetrics, type TableMetrics } from './table-export-model.js'
import { isDisallowedFileUrl, resolveWorkspaceFileRef, type ResolvedWorkspaceFileTarget, type WorkspaceFileRef } from './workspace-file-url.js'

export type { MarkdownViewProps }

const GITHUB_ALERT_META: Record<GitHubAlertKind, { icon: HelmxIconName; labelKey: WebMessageKey }> = {
  note: { icon: GITHUB_ALERT_ICONS.note, labelKey: 'conv.markdown.alertNote' },
  tip: { icon: GITHUB_ALERT_ICONS.tip, labelKey: 'conv.markdown.alertTip' },
  important: { icon: GITHUB_ALERT_ICONS.important, labelKey: 'conv.markdown.alertImportant' },
  warning: { icon: GITHUB_ALERT_ICONS.warning, labelKey: 'conv.markdown.alertWarning' },
  caution: { icon: GITHUB_ALERT_ICONS.caution, labelKey: 'conv.markdown.alertCaution' },
}
const wholeDocPlugins = buildRemarkPlugins(false)
const wholeDocBreaksPlugins = buildRemarkPlugins(true)
const FOOTNOTE_BACKREF_ARROW_RE = /^\u21a9[\ufe0e\ufe0f]?$/
const EXPLICIT_URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/
const SAFE_MEDIA_PREFIXES = ['blob:', 'data:image/', 'data:audio/', 'data:video/', 'https://', 'http://'] as const

const DeferWorkspaceMediaContext = createContext(false)
/** 当前 `<Markdown>` 实例渲染的源文本：流式分块路径为块原文，整篇路径为去 frontmatter 后的正文；`pre` 据此判定围栏闭合，`table` 据此切出源码供复制。 */
const MarkdownSourceContext = createContext('')
const InsideMarkdownLinkContext = createContext(false)
const MarkdownBlockAccessoryContext = createContext<MarkdownViewProps['blockAccessory']>(undefined)

function markdownHeadingWithAccessory(Tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6') {
  return function MarkdownHeadingWithAccessory({ node: _node, children, ...props }: ComponentPropsWithoutRef<typeof Tag> & ExtraProps): ReactNode {
    const accessory = useContext(MarkdownBlockAccessoryContext)
    return <Tag {...props}>{children}{props.id ? accessory : null}</Tag>
  }
}

function MarkdownListItemWithAccessory({ node, children, ...props }: ComponentPropsWithoutRef<'li'> & ExtraProps): ReactNode {
  const accessory = useContext(MarkdownBlockAccessoryContext)
  const hasSublist = node?.children.some((child) => child.type === 'element' && (child.tagName === 'ul' || child.tagName === 'ol'))
  return <li {...props}>{children}{hasSublist ? accessory : null}</li>
}

const blockAccessoryComponents = {
  h1: markdownHeadingWithAccessory('h1'),
  h2: markdownHeadingWithAccessory('h2'),
  h3: markdownHeadingWithAccessory('h3'),
  h4: markdownHeadingWithAccessory('h4'),
  h5: markdownHeadingWithAccessory('h5'),
  h6: markdownHeadingWithAccessory('h6'),
  li: MarkdownListItemWithAccessory,
} satisfies Components

function markdownSourceLineProps(props: object) {
  const values = props as Record<string, unknown>
  return {
    'data-md-start-line': values['data-md-start-line'] as string | number | undefined,
    'data-md-end-line': values['data-md-end-line'] as string | number | undefined,
  }
}

function buildRemarkPlugins(breaks: boolean, block?: StreamingBlock): Options['remarkPlugins'] {
  const plugins: NonNullable<Options['remarkPlugins']> = [remarkGfm, remarkEmptyLineBreaks, remarkGithubAlerts]
  if (breaks) plugins.push(remarkBreaks)
  plugins.push(block ? [remarkHeadingIndices, { offset: block.offset, ids: block.ids }] : remarkHeadingIndices)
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

const normalizeAnchorId = (v: string): string => v.trim().toLowerCase().replace(/-+/g, '-').replace(/^-+|-+$/g, '')
const decodeUriSegment = (raw: string): string => { try { return decodeURIComponent(raw) } catch { return raw } }

function findElementByIdWithin(root: Element | null, id: string): HTMLElement | null {
  if (root === null) return null
  const lower = id.toLowerCase(), norm = normalizeAnchorId(id)
  let ciMatch: HTMLElement | null = null, looseMatch: HTMLElement | null = null
  for (const el of root.querySelectorAll('[id]')) {
    if (!(el instanceof HTMLElement)) continue
    if (el.id === id) return el
    if (ciMatch === null && el.id.toLowerCase() === lower) ciMatch = el
    if (looseMatch === null && norm !== '' && normalizeAnchorId(el.id) === norm) looseMatch = el
  }
  return ciMatch ?? looseMatch
}

const passthroughMarkdownUrl = (url: string, key: string, node: { tagName?: string }): string =>
  (node.tagName === 'a' && key === 'href') || (node.tagName === 'img' && key === 'src') ? url : defaultUrlTransform(url)

function extractCodeBlock(node: unknown): { language: string; code: string } | null {
  if (node === null || typeof node !== 'object') return null
  const children = (node as { children?: unknown }).children
  if (!Array.isArray(children) || children.length === 0) return null
  const first = children[0] as { tagName?: unknown; properties?: { className?: unknown }; children?: unknown } | undefined
  if (!first || typeof first !== 'object' || first.tagName !== 'code') return null
  const cn = first.properties?.className
  const langs = Array.isArray(cn) ? cn.map(String) : typeof cn === 'string' ? [cn] : []
  const langClass = langs.find((c) => c.startsWith('language-')) ?? ''
  const code = (Array.isArray(first.children) ? first.children : [])
    .map((c) => (typeof (c as { value?: unknown }).value === 'string' ? (c as { value: string }).value : ''))
    .join('')
    .replace(/\n$/, '')
  return code === '' ? null : { language: langClass.replace('language-', '').trim(), code }
}

const isCustomResolvableImageSrc = (raw: string | undefined): raw is string => {
  if (typeof raw !== 'string') return false
  const t = raw.trim()
  return t !== '' && !t.startsWith('#') && !t.startsWith('//') && !EXPLICIT_URL_SCHEME_RE.test(t) && !isDisallowedFileUrl(t)
}

const isSafeResolvedMediaUrl = (url: string): boolean => {
  const lower = url.trim().toLowerCase()
  return lower !== '' && SAFE_MEDIA_PREFIXES.some((p) => lower.startsWith(p))
}

type NonArtifactNavTarget = Exclude<ParsedNavigationTarget, { kind: 'artifact' }>
type InlineLinkDescriptor =
  | { kind: 'artifact'; artifactId: string }
  | { kind: 'navTarget'; target: NonArtifactNavTarget; rawHref: string }
  | { kind: 'workspaceFile'; fileRef: ResolvedWorkspaceFileTarget }
  | { kind: 'disallowed' }
  | { kind: 'empty' }
  | { kind: 'link'; safeHref: string }

function resolveInlineLinkDescriptor(href: string | undefined, wsCtx: Parameters<typeof resolveWorkspaceFileRef>[1] | undefined): InlineLinkDescriptor {
  const artifactId = parseArtifactUrl(href)
  if (artifactId !== null) return { kind: 'artifact', artifactId }
  const navTarget = parseNavigationTarget(href)
  if (navTarget !== null && navTarget.kind !== 'artifact') return { kind: 'navTarget', target: navTarget, rawHref: href!.trim() }
  if (wsCtx !== undefined) {
    const fileRef = resolveWorkspaceFileRef(href, { ...wsCtx, scope: 'node' })
    if (fileRef !== null) return { kind: 'workspaceFile', fileRef }
  }
  if (isDisallowedFileUrl(href)) return { kind: 'disallowed' }
  const trimmed = typeof href === 'string' ? href.trim() : ''
  const safeHref = trimmed === '' ? '' : defaultUrlTransform(trimmed)
  return safeHref === '' ? { kind: 'empty' } : { kind: 'link', safeHref }
}

interface MarkdownCodeBlockPreProps {
  node?: unknown
  children?: ReactNode
  conversationId?: number
}

/** 懒挂载的围栏代码块：流式末块按围栏闭合状态把 streaming / interrupted 交给扩展渲染器。 */
function MarkdownCodeBlockPre({ node, children, conversationId }: MarkdownCodeBlockPreProps): ReactNode {
  const streamingTail = useContext(DeferWorkspaceMediaContext)
  const blockSource = useContext(MarkdownSourceContext)
  const block = extractCodeBlock(node)
  if (block === null) return <pre tabIndex={0} className="msg-md-pre-fallback code-block-pre selectable">{children}</pre>
  const position = (node as { position?: MarkdownNodePosition } | null)?.position
  const codeLines = block.code.split(/\r\n?|\n/).length
  const closed = isFencedCodeBlockClosed(blockSource, position, codeLines)
  const estimatedHeight = Math.min(420, Math.max(72, codeLines * 20 + 40))
  return (
    <LazyMount
      minHeight={estimatedHeight}
      scrollRootSelector=".timeline-scroll"
      fallback={
        <div className="code-block-wrap">
          <div className="code-block-header"><span>{block.language || 'text'}</span></div>
          <pre tabIndex={0} className="code-block-pre selectable"><code>{block.code}</code></pre>
        </div>
      }
    >
      <CodeBlockRenderer
        language={block.language} code={block.code} conversationId={conversationId} disableAutoFold={streamingTail}
        streaming={!closed && streamingTail} interrupted={!closed && !streamingTail}
      />
    </LazyMount>
  )
}

export function CodeBlockView({ code, language, showLineNumbers, highlightLines, hideHeader, wrap }: {
  code: string; language: string; showLineNumbers?: boolean; highlightLines?: CodeLineRange; hideHeader?: boolean; wrap?: boolean
}): ReactNode {
  return <StandardCodeBlock language={language} code={code} flush showLineNumbers={showLineNumbers} highlightLines={highlightLines} hideHeader={hideHeader} wrap={wrap} />
}

// Only a whole paragraph of explicitly marked links can replace its <p> with a card.
function htmlArtifactItems(node: ExtraProps['node']): HtmlArtifactItem[] | undefined {
  if (node?.children[0]?.type !== 'element' || node.children[0].properties.title !== 'html-preview') return
  const items = new Map<string, HtmlArtifactItem>()
  for (const child of node.children) {
    if (child.type === 'text' && !child.value.trim()) continue
    if (child.type !== 'element') return
    if (child.tagName === 'br') continue
    if (child.tagName !== 'a' || child.properties.title !== 'html-preview' || typeof child.properties.href !== 'string') return
    const id = parseArtifactUrl(child.properties.href)
    if (!id) return
    let label = ''
    for (const part of child.children) {
      if (part.type !== 'text') return
      label += part.value
    }
    if (!items.has(id)) items.set(id, { id, label: label.trim() })
  }
  if (items.size) return [...items.values()]
}

function AnswerParagraph({ node, conversationId, ...props }: ComponentPropsWithoutRef<'p'> & ExtraProps & { conversationId: number }) {
  const streaming = useContext(DeferWorkspaceMediaContext)
  const source = useContext(MarkdownSourceContext)
  // Link definitions can keep the entire streaming answer in one Markdown block.
  const end = node?.position?.end.offset
  const complete = !streaming || (end !== undefined && /^\r?\n[ \t]*\r?\n/.test(source.slice(end)))
  const items = complete && htmlArtifactItems(node)
  if (!items) return <p {...props} />
  return <HtmlArtifactCard key={`${conversationId}/${items.map(item => item.id).join('/')}`} conversationId={conversationId} items={items} />
}

// Use the current block’s offsets so streamed and whole-document links follow the same rules.
function InlineChipSpacing({ node, children }: ExtraProps & { children: ReactNode }) {
  const source = useContext(MarkdownSourceContext)
  const start = node?.position?.start.offset, end = node?.position?.end.offset
  const before = start !== undefined && start > 0 && !/[\s\p{Ps}\p{Pi}，。！？、：；…]/u.test(source[start - 1]!)
  const after = end !== undefined && end < source.length && !/[\s\p{Pe}\p{Pf}，。！？、：；…,.!?:;]/u.test(source[end]!)
  return <span className="msg-md-chip-wrap" data-space-before={before || undefined} data-space-after={after || undefined}>{children}</span>
}

function AttachmentChipSpan({ icon = 'file-text', label }: { icon?: HelmxIconName; label: ReactNode }): ReactNode {
  return <span className="attachment-chip"><HelmxIcon name={icon} size={11} /><span>{label}</span></span>
}

function KeepAliveInlineMedia({ cacheKey, fetchBlob, label, onOpenPreview }: {
  cacheKey: string; fetchBlob: (signal: AbortSignal) => Promise<Blob>; label: string; onOpenPreview: (event: MouseEvent<HTMLButtonElement>) => void
}): ReactNode {
  const { t } = useWebLocale()
  const { url, mime, loading } = useKeepAliveBlobUrl(cacheKey, fetchBlob)
  if (loading) return <AttachmentChipSpan icon="loader" label={label} />
  if (url !== null) {
    if (mime.startsWith('image/')) {
      return (
        <button type="button" className="attachment-image-thumb" title={t('conv.attachment.clickToEnlarge', { name: label })} onClick={onOpenPreview}>
          <img src={url} alt={label} loading="lazy" />
        </button>
      )
    }
    if (mime.startsWith('audio/')) return <audio controls src={url} className="markdown-media-audio" />
    if (mime.startsWith('video/')) return <video controls src={url} className="markdown-media-video" />
  }
  return (
    <button type="button" className="attachment-chip" title={t('conv.attachment.clickToPreview', { label })} onClick={onOpenPreview}>
      <HelmxIcon name="file-text" size={11} />
      <span>{label}</span>
    </button>
  )
}

function LightboxableImage({ src, alt, title, label, openExternalUrl, onError }: {
  src: string; alt?: string; title?: string; label: string; openExternalUrl?: string; onError?: () => void
}): ReactNode {
  const { t } = useWebLocale()
  const insideLink = useContext(InsideMarkdownLinkContext)
  const [open, setOpen] = useState(false)
  const img = <img src={src} alt={alt ?? ''} title={title} loading="lazy" onError={onError} />
  if (insideLink) return img
  return (
    <>
      <button type="button" className="msg-md-img-btn" title={t('conv.attachment.clickToEnlarge', { name: label })} onClick={() => setOpen(true)}>{img}</button>
      {open ? <ImageLightboxModal src={src} alt={label} openExternalUrl={openExternalUrl} onClose={() => setOpen(false)} /> : null}
    </>
  )
}

function ResolvedMarkdownImage({ src, alt, title, resolveImageRef }: {
  src: string; alt?: string; title?: string; resolveImageRef: RefObject<MarkdownViewProps['resolveImage']>
}): ReactNode {
  const { t } = useWebLocale()
  const defer = useContext(DeferWorkspaceMediaContext)
  const [resolved, setResolved] = useState<{ url: string; mime?: string } | null>(null)
  const [loading, setLoading] = useState(true)
  const [imgError, setImgError] = useState(false)
  const label = alt || title || decodeUriSegment(src.split('/').pop() ?? '') || t('conv.workbench.formatImage')

  useEffect(() => {
    if (defer) { setLoading(true); setResolved(null); setImgError(false); return }
    const resolver = resolveImageRef.current
    if (resolver === undefined) { setResolved(null); setLoading(false); return }
    let cancelled = false, activeDispose: (() => void) | undefined
    const controller = new AbortController()
    setLoading(true); setResolved(null); setImgError(false)
    void Promise.resolve()
      .then(() => resolver(src, controller.signal))
      .then((res) => {
        if (cancelled || controller.signal.aborted || res === null || !isSafeResolvedMediaUrl(res.url)) {
          res?.dispose?.()
          if (!cancelled && !controller.signal.aborted) { setResolved(null); setLoading(false) }
          return
        }
        activeDispose = res.dispose
        setResolved({ url: res.url, ...(res.mime !== undefined ? { mime: res.mime } : {}) })
        setLoading(false)
      })
      .catch(() => { if (!cancelled && !controller.signal.aborted) { setResolved(null); setLoading(false) } })
    return () => { cancelled = true; controller.abort(); activeDispose?.(); activeDispose = undefined }
  }, [src, defer, resolveImageRef])

  if (defer || loading) return <AttachmentChipSpan icon="loader" label={label} />
  if (resolved !== null && !imgError) {
    const mimeBase = resolved.mime?.split(';')[0]?.trim().toLowerCase()
    if (mimeBase) {
      if (mimeBase.startsWith('audio/')) return <audio controls src={resolved.url} className="markdown-media-audio" />
      if (mimeBase.startsWith('video/')) return <video controls src={resolved.url} className="markdown-media-video" />
      if (!mimeBase.startsWith('image/')) return <AttachmentChipSpan label={label} />
    }
    return <LightboxableImage src={resolved.url} alt={alt} title={title} label={label} onError={() => setImgError(true)} />
  }
  return <AttachmentChipSpan label={label} />
}

const isMarkdownHostHidden = (el: HTMLElement): boolean => el.closest('[hidden], [inert], [data-conversation-staged="false"]') !== null

function MarkdownTableWrap({ node, children, conversationId }: { node?: unknown; children: ReactNode; conversationId?: number }): ReactNode {
  const { t } = useWebLocale()
  const visibility = useConversationVisibility()
  const boundary = useKeepAliveBoundary()
  const ownerId = visibility?.conversationId ?? conversationId
  const streamingTail = useContext(DeferWorkspaceMediaContext)
  const source = useContext(MarkdownSourceContext)
  // 流式末块的表格仍在生成，此时复制只会得到半截源码，先不提供入口。
  const markdownSource = streamingTail ? null : extractTableMarkdownSource(source, (node as { position?: MarkdownNodePosition } | null)?.position)
  const copySourceLabel = t('conv.markdown.copySource')
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const tableRef = useRef<HTMLTableElement | null>(null)
  const [overflow, setOverflow] = useState({ left: false, right: false, wide: false })
  const [expanded, setExpanded] = useState<{ ownerId: number | undefined } | null>(null)
  const [freezeFirstCol, setFreezeFirstCol] = useState(true)
  const [wrapCells, setWrapCells] = useState(false)
  const [metrics, setMetrics] = useState<TableMetrics>({ rows: 0, cols: 0, csv: '' })
  const open = expanded !== null && expanded.ownerId === ownerId && visibility?.staged !== false

  useLayoutEffect(() => {
    if (!open) { if (expanded !== null) setExpanded(null); return }
    const host = scrollRef.current
    if (host === null) return
    const closeIfHidden = (): void => { if (boundary?.isHidden() === true || isMarkdownHostHidden(host)) setExpanded(null) }
    closeIfHidden()
    const observer = typeof MutationObserver === 'function' ? new MutationObserver(closeIfHidden) : null
    for (let n: HTMLElement | null = host; n !== null; n = n.parentElement) observer?.observe(n, { attributes: true, attributeFilter: ['hidden', 'inert'] })
    return () => { observer?.disconnect(); if (boundary?.isHidden() === true) setExpanded(null) }
  }, [open, expanded, boundary])

  useLayoutEffect(() => { if (open) setMetrics(extractTableMetrics(tableRef.current)) }, [children, open])

  const syncOverflow = useRef<() => void>(() => {})
  syncOverflow.current = () => {
    const el = scrollRef.current
    if (el === null) return
    const left = el.scrollLeft > 2, right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2, wide = el.scrollWidth > el.clientWidth + 2
    setOverflow((p) => (p.left === left && p.right === right && p.wide === wide ? p : { left, right, wide }))
  }

  useEffect(() => {
    const el = scrollRef.current
    if (el === null) return
    const onSync = (): void => syncOverflow.current()
    onSync()
    el.addEventListener('scroll', onSync, { passive: true })
    if (typeof window !== 'undefined') window.addEventListener('resize', onSync)
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(onSync) : null
    ro?.observe(el)
    if (tableRef.current !== null) ro?.observe(tableRef.current)
    return () => {
      el.removeEventListener('scroll', onSync)
      if (typeof window !== 'undefined') window.removeEventListener('resize', onSync)
      ro?.disconnect()
    }
  }, [])
  useEffect(() => { syncOverflow.current() }, [children])

  return (
    <div className="msg-md-table-wrap" data-overflow-left={overflow.left ? 'true' : undefined} data-overflow-right={overflow.right ? 'true' : undefined} data-wide-table={overflow.wide ? 'true' : undefined} data-table-copy={markdownSource !== null ? 'true' : undefined}>
      {overflow.wide ? (
        <div className="msg-md-table-bar">
          {markdownSource !== null ? <CopyButton text={markdownSource} label={copySourceLabel} title={copySourceLabel} className="btn btn-ghost btn-xs" /> : null}
          <Button variant="ghost" size="xs" icon="maximize-2" className="msg-md-table-expand-btn" onClick={() => {
            const host = scrollRef.current
            if (host !== null && !isMarkdownHostHidden(host) && boundary?.isHidden() !== true) setExpanded({ ownerId })
          }}>
            {t('conv.markdown.expandTable')}
          </Button>
        </div>
      ) : markdownSource !== null ? (
        <div className="msg-md-table-actions"><CopyButton text={markdownSource} ariaLabel={copySourceLabel} title={copySourceLabel} className="btn btn-ghost btn-icon-xs" /></div>
      ) : null}
      <div ref={scrollRef} tabIndex={0} role="region" className="msg-md-table-scroll">
        <table ref={tableRef}>{children}</table>
      </div>
      {open ? (
        <ModalDialog
          open mobilePreview size="fullscreen" flushBody icon="table"
          title={t('conv.markdown.wideTableTitle')}
          onClose={() => setExpanded(null)}
          onCloseAutoFocus={(event) => {
            const host = scrollRef.current
            if (host?.isConnected && !isMarkdownHostHidden(host) && boundary?.isHidden() !== true) return
            const doc = (event.target as HTMLElement | null)?.ownerDocument ?? document
            const active = doc.activeElement
            event.preventDefault()
            if (active instanceof HTMLElement && active !== doc.body && active !== doc.documentElement && !isMarkdownHostHidden(active)) return
            for (const c of doc.querySelectorAll<HTMLElement>('[data-conversation-staged="true"] .timeline-scroll, [data-helmx-panel][tabindex]')) {
              if (isMarkdownHostHidden(c) || c.closest('[aria-hidden="true"]') !== null) continue
              c.focus({ preventScroll: true })
              if (doc.activeElement === c) break
            }
          }}
          toolbar={
            <PaneToolbar
              surface="transparent" border="none" density="compact"
              start={
                <div className="msg-md-table-modal-controls">
                  <ToggleChip size="sm" selected={freezeFirstCol} onClick={() => setFreezeFirstCol((p) => !p)}>{t('conv.markdown.freezeFirstCol')}</ToggleChip>
                  <ToggleChip size="sm" selected={wrapCells} onClick={() => setWrapCells((p) => !p)}>{t('conv.markdown.wrapCells')}</ToggleChip>
                </div>
              }
              meta={metrics.cols > 0 ? <Badge tone="neutral" className="tabular-nums">{t('conv.markdown.wideTableHint', { cols: metrics.cols, rows: metrics.rows })}</Badge> : undefined}
              actions={metrics.csv !== '' || markdownSource !== null ? (
                <>
                  <CopyButton
                    label={t('common.copy')} responsiveLabel
                    options={[
                      ...(markdownSource !== null ? [{ id: 'source', icon: 'file-text' as const, label: copySourceLabel, text: markdownSource }] : []),
                      ...(metrics.csv !== '' ? [{ id: 'csv', icon: 'table' as const, label: t('conv.markdown.copyCsv'), text: metrics.csv }] : []),
                    ]}
                  />
                  {metrics.csv !== '' ? (
                    <Button variant="secondary" size="sm" icon="download" aria-label={t('conv.markdown.downloadCsv')} title={t('conv.markdown.downloadCsv')} onClick={() => downloadText('table.csv', metrics.csv, 'text/csv')}>
                      <span className="pane-action-label">{t('conv.markdown.downloadCsv')}</span>
                    </Button>
                  ) : null}
                </>
              ) : undefined}
            />
          }
        >
          <div className="msg-md-table-modal-body">
            <div className="msg-md-table-modal-scroll" tabIndex={0} role="region" aria-label={t('conv.markdown.wideTableTitle')} data-freeze-first-col={freezeFirstCol ? 'true' : undefined} data-wrap-cells={wrapCells ? 'true' : undefined}>
              <table>{children}</table>
            </div>
          </div>
        </ModalDialog>
      ) : null}
    </div>
  )
}

function WorkspaceMediaGate({ conversationId, fileRef, alt, title }: {
  conversationId: number; fileRef: WorkspaceFileRef; alt?: string; title?: string
}): ReactNode {
  const { openFilePreview } = useStoreActions()
  const mode = useContext(PreviewModeContext)
  const defer = useContext(DeferWorkspaceMediaContext)
  const { t } = useWebLocale()
  const label = alt || title || fileRef.path.split('/').pop() || t('common.file')
  const fallback = <AttachmentChipSpan label={label} />
  if (defer) return fallback
  return (
    <LazyMount inline scrollRootSelector=".timeline-scroll" fallback={fallback}>
      <KeepAliveInlineMedia
        cacheKey={`${conversationId}:${fileRef.path}`}
        fetchBlob={(signal) => conversationsApi.fetchWorkspaceFileBlob(conversationId, fileRef.path, true, signal)}
        label={label}
        onOpenPreview={(event) => openFilePreview({ ...previewIntent(event, mode),
          conversationId, path: fileRef.path,
          ...(fileRef.startLine !== undefined ? { startLine: fileRef.startLine } : {}),
          ...(fileRef.endLine !== undefined ? { endLine: fileRef.endLine } : {}),
        })}
      />
    </LazyMount>
  )
}

const pendingWorkspaceLinks = new WeakMap<ReturnType<typeof useStoreActions>['openFilePreview'], AbortController>()

function WorkspaceMarkdownLink({ fileRef, children }: { fileRef: ResolvedWorkspaceFileTarget; children: ReactNode }): ReactNode {
  const { openFilePreview, pushNotice: globalNotice } = useStoreActions()
  const pushNotice = useContext(MarkdownNoticeContext) ?? globalNotice
  const store = useHelmxExternalStore()
  const { t } = useWebLocale()
  const boundary = useKeepAliveBoundary()
  const request = useRef<AbortController | null>(null)
  const [pending, setPending] = useState(false)
  useLayoutEffect(() => () => request.current?.abort(), [fileRef.conversationId, fileRef.path])

  const mode = useContext(PreviewModeContext)
  const open = async (source: HTMLButtonElement, event: MouseEvent<HTMLButtonElement>): Promise<void> => {
    pendingWorkspaceLinks.get(openFilePreview)?.abort()
    const controller = new AbortController()
    request.current = controller
    pendingWorkspaceLinks.set(openFilePreview, controller)
    const origin = store?.getNavSlice()
    const isCurrent = (): boolean => {
      const nav = store?.getNavSlice()
      return source.isConnected && !isMarkdownHostHidden(source) && boundary?.isHidden() !== true &&
        nav?.activeModal === origin?.activeModal && nav?.primaryTarget === origin?.primaryTarget && nav?.rightTarget === origin?.rightTarget && nav?.rightCollapsed === origin?.rightCollapsed
    }
    setPending(true)
    try {
      await openWorkspaceFileVerified({ ...fileRef, ...previewIntent(event, mode) }, { openFilePreview, pushNotice, t, isCurrent, getConversationSummary: store?.getConversationSummary }, controller.signal)
    } finally {
      if (request.current === controller) {
        request.current = null
        setPending(false)
      }
      if (pendingWorkspaceLinks.get(openFilePreview) === controller) pendingWorkspaceLinks.delete(openFilePreview)
    }
  }

  return (
    <button type="button" className="attachment-chip" aria-busy={pending || undefined}
      title={t('conv.attachment.clickToPreviewWorkspaceFile', { path: fileRef.path })} onClick={(event) => { void open(event.currentTarget, event) }}>
      <HelmxIcon name={pending ? 'loader' : 'file-text'} size={11} className={pending ? 'spin-slow' : undefined} /><span>{children}</span>
    </button>
  )
}

function MarkdownAnchor({ localHref, onActivate, children, ...props }: Omit<ComponentPropsWithoutRef<'a'>, 'onClick'> & {
  localHref?: string
  onActivate: (event: MouseEvent<HTMLAnchorElement>) => void | Promise<void>
}): ReactNode {
  const { pushNotice: globalNotice } = useStoreActions()
  const pushNotice = useContext(MarkdownNoticeContext) ?? globalNotice
  const { t } = useWebLocale()
  const request = useRef<Promise<void> | null>(null)
  const [pending, setPending] = useState(false)
  return (
    <a {...props}
      {...(localHref !== undefined ? { role: 'link', tabIndex: 0, 'data-helmx-link-target': localHref } : {})}
      aria-busy={pending || undefined}
      onKeyDown={localHref === undefined ? undefined : (event) => {
        if (event.key !== 'Enter') return
        event.preventDefault()
        event.currentTarget.click()
      }}
      onClick={(event) => {
        const task = onActivate(event)
        if (task === undefined) return
        request.current = task
        setPending(true)
        void task.catch((error: unknown) => {
          if (request.current === task) pushNotice({ type: 'notification', level: 'error', title: t('conv.workspaceFile.openFailed'), body: errorText(error) })
        }).finally(() => {
          if (request.current === task) { request.current = null; setPending(false) }
        })
      }}
    >
      {children}{pending ? <HelmxIcon name="loader" size={11} className="spin-slow" /> : null}
    </a>
  )
}

function HelmxTargetLink({ target, rawHref, inline, onLinkClickRef, children }: {
  target: NonArtifactNavTarget; rawHref: string; inline: boolean; onLinkClickRef: RefObject<MarkdownViewProps['onLinkClick']>; children: ReactNode
}): ReactNode {
  const { openTarget, setActiveModal } = useStoreActions()
  const conversation = useConversationReference()
  const groupedUi = useOptionalGroupedUi()
  const plugins = useOptionalPlugins()
  const pluginCatalogReady = usePluginCatalogReady()
  const { t } = useWebLocale()

  let iconName = target.kind === 'agent' ? 'bot' : target.kind === 'conversation' ? 'message-square' : 'file-text'
  let availability: ReturnType<typeof resolveScreenTargetMeta>['availability'] = 'available'
  if (target.kind === 'screen') {
    const meta = resolveScreenTargetMeta(target, pluginCatalogReady ? plugins : undefined, groupedUi)
    iconName = meta.iconName; availability = meta.availability
  }
  const label = inline ? children : <><HelmxIcon name={iconName} size={11} /><span>{children}</span></>
  if (availability !== 'available') {
    const pending = availability === 'pending'
    const unavailableClass = inline ? 'helmx-target-link--unavailable' : 'attachment-chip helmx-target-link--unavailable'
    return (
      <span className={`helmx-target-link ${unavailableClass}`} role="link" aria-disabled="true" aria-busy={pending || undefined} title={t(pending ? 'conv.attachment.targetChecking' : 'conv.attachment.targetUnavailable', { target: rawHref })}>
        {label}
      </span>
    )
  }
  const linkClass = inline ? 'helmx-prose-link helmx-target-link' : 'attachment-chip helmx-target-link'
  const dispatchOpen = (event: MouseEvent<HTMLElement>) => {
    const direct = event.metaKey || event.ctrlKey
    if (!direct && conversation.inspect(rawHref, event.currentTarget)) return
    conversation.dismiss?.()
    if (event.currentTarget.closest('.preview-key-scope, .preview-modal')) {
      setActiveModal(null)
    }
    openTarget(rawHref, direct ? { tabMode: 'pinned', history: 'push' } : { split: true })
  }
  const title = t('conv.attachment.clickToOpenTarget', { target: rawHref })
  const hashHref = formatNavigationTargetHash(target)
  if (hashHref === null) {
    return (
      <button type="button" className={linkClass} title={title} onClick={dispatchOpen}>
        {label}
      </button>
    )
  }
  return (
    <MarkdownAnchor
      href={hashHref}
      data-helmx-link-target={rawHref}
      className={linkClass}
      title={title}
      onActivate={(event) => {
        if (event.button !== 0 || event.shiftKey || event.altKey || event.defaultPrevented) return
        const task = onLinkClickRef.current?.(rawHref, event)
        if (event.defaultPrevented) return task
        event.preventDefault()
        dispatchOpen(event)
      }}
    >
      {label}
    </MarkdownAnchor>
  )
}

const StreamingMarkdownBlock = memo(function StreamingMarkdownBlock({
  block, components, deferMediaFetch, breaks,
}: {
  block: StreamingBlock; components: Components; deferMediaFetch: boolean; breaks: boolean
}): ReactNode {
  return (
    <DeferWorkspaceMediaContext.Provider value={deferMediaFetch}>
      <MarkdownSourceContext.Provider value={block.source}>
        <Markdown remarkPlugins={buildRemarkPlugins(breaks, block)} urlTransform={passthroughMarkdownUrl} components={components}>
          {block.source}
        </Markdown>
      </MarkdownSourceContext.Provider>
    </DeferWorkspaceMediaContext.Provider>
  )
})

export const MarkdownView = memo(function MarkdownView({
  text, conversationId, streaming, interrupted, breaks, workspaceBaseDir, className, answerBlock, sourcePositions, blockAccessory, isInlineNavigationLink, onLinkClick, resolveImage, frontmatterTitle, frontmatterVariant,
}: MarkdownViewProps & { answerBlock?: string }): ReactNode {
  const mode = useContext(PreviewModeContext)
  const { openArtifactPreview, openFilePreview, pushNotice: globalNotice } = useStoreActions()
  const pushNotice = useContext(MarkdownNoticeContext) ?? globalNotice
  const summary = useConversationSummary(conversationId)
  const treeWorkspaces = useConversationTreeWorkspaces(conversationId)
  const { t } = useWebLocale()
  const conversationCwd = summary?.cwd
  const onLinkClickRef = useRef(onLinkClick); onLinkClickRef.current = onLinkClick
  const resolveImageRef = useRef(resolveImage); resolveImageRef.current = resolveImage
  const hasResolveImage = resolveImage !== undefined
  const hasBlockAccessory = blockAccessory !== undefined
  // Keep paragraph identity stable when sibling conversations change workspace link resolution.
  const answerId = answerBlock === undefined ? undefined : conversationId
  const paragraph = useMemo<Components>(() => answerId === undefined ? {} : {
    p: props => <AnswerParagraph {...props} conversationId={answerId} />,
  }, [answerId])
  const rootClass = className ? `msg-ai-body ${className}` : 'msg-ai-body'

  const components = useMemo<Components>(() => {
    const wsCtx = conversationId !== undefined ? { conversationId, conversationCwd, workspaceBaseDir, treeWorkspaces } : undefined
    const openArtifact = (artifactId: string, event: MouseEvent<HTMLButtonElement>) => {
      const body = event.currentTarget.closest('.msg-ai-body')
      const links = body?.querySelectorAll<HTMLElement>('[data-preview-artifact]')
      const siblings = links && links.length > 1 ? [...new Set(Array.from(links, link => link.dataset.previewArtifact!))] : undefined
      openArtifactPreview({ artifactId, ...previewIntent(event, mode), ...(conversationId !== undefined ? { conversationId } : {}),
        ...(siblings?.includes(artifactId) && siblings.length > 1 ? { siblings } : {}) })
    }

    return {
      ...(hasBlockAccessory ? blockAccessoryComponents : {}),
      ...paragraph,
      pre: (props) => {
        const code = <MarkdownCodeBlockPre {...props} conversationId={conversationId} />
        return sourcePositions ? <div {...markdownSourceLineProps(props)}>{code}</div> : code
      },
      blockquote: ({ children, ...rest }) => {
        const rawAlert = (rest as Record<string, unknown>)['data-alert']
        const positions = markdownSourceLineProps(rest)
        if (!isGitHubAlertKind(rawAlert)) return <blockquote {...positions}>{children}</blockquote>
        const meta = GITHUB_ALERT_META[rawAlert]
        const hasBody = Children.toArray(children).some((c) => typeof c !== 'string' || c.trim() !== '')
        return (
          <div className={`md-alert md-alert--${rawAlert}`} data-alert={rawAlert} role="note" {...positions}>
            <div className="md-alert-title"><HelmxIcon name={meta.icon} size={16} /><span>{t(meta.labelKey)}</span></div>
            <div className="md-alert-body">{hasBody ? children : null}</div>
          </div>
        )
      },
      table: ({ node, children, ...rest }) => {
        const table = <MarkdownTableWrap node={node} conversationId={conversationId}>{children}</MarkdownTableWrap>
        return sourcePositions ? <div {...markdownSourceLineProps(rest)}>{table}</div> : table
      },
      a: ({ node, href, children, id, className: cls, ...rest }) => {
        const extra = rest as Record<string, unknown>
        const desc = resolveInlineLinkDescriptor(href, wsCtx)
        const renderLink = (content: ReactNode, inline = false) => (
          <InsideMarkdownLinkContext.Provider value={true}>
            {inline ? content : <InlineChipSpacing node={node}>{content}</InlineChipSpacing>}
          </InsideMarkdownLinkContext.Provider>
        )
        if (desc.kind === 'artifact') {
          return renderLink(
            <button type="button" className="attachment-chip" data-preview-artifact={desc.artifactId} title={t('conv.attachment.clickToPreviewArtifact')} onClick={(event) => openArtifact(desc.artifactId, event)}>
              <HelmxIcon name="file-text" size={11} /><span>{children}</span>
            </button>
          )
        }
        if (desc.kind === 'navTarget') {
          const inline = isInlineNavigationLink?.(desc.rawHref) === true
          const link = <HelmxTargetLink target={desc.target} rawHref={desc.rawHref} inline={inline} onLinkClickRef={onLinkClickRef}>{children}</HelmxTargetLink>
          return renderLink(link, inline)
        }
        if (desc.kind === 'workspaceFile') return renderLink(<WorkspaceMarkdownLink fileRef={desc.fileRef}>{children}</WorkspaceMarkdownLink>)
        if (desc.kind === 'disallowed') return <span className="msg-md-disallowed-file">{children}</span>
        if (desc.kind === 'empty') return <span>{children}</span>

        const { safeHref } = desc
        const isHashOnly = safeHref.startsWith('#')
        const isLocal = !isHashOnly && !safeHref.startsWith('//') && !EXPLICIT_URL_SCHEME_RE.test(safeHref)
        const footnoteRef = extra['data-footnote-ref'], footnoteBackref = extra['data-footnote-backref']
        const linkClass = footnoteRef === undefined && footnoteBackref === undefined
          ? ['helmx-prose-link', cls].filter(Boolean).join(' ') : cls
        return (
          <InsideMarkdownLinkContext.Provider value={true}>
            <MarkdownAnchor
              href={isLocal ? undefined : safeHref}
              localHref={isLocal ? safeHref : undefined}
              id={typeof id === 'string' && id !== '' ? id : undefined}
              className={linkClass}
              aria-label={typeof extra['aria-label'] === 'string' ? extra['aria-label'] : undefined}
              aria-describedby={typeof extra['aria-describedby'] === 'string' ? extra['aria-describedby'] : undefined}
              {...(footnoteRef !== undefined ? { 'data-footnote-ref': footnoteRef } : {})}
              {...(footnoteBackref !== undefined ? { 'data-footnote-backref': footnoteBackref } : {})}
              target={isHashOnly || isLocal ? undefined : '_blank'}
              rel={isHashOnly || isLocal ? undefined : 'noreferrer noopener'}
              onActivate={(event) => {
                if (event.defaultPrevented) return
                pendingWorkspaceLinks.get(openFilePreview)?.abort()
                const task = onLinkClickRef.current?.(safeHref, event)
                if (event.defaultPrevented) return task
                if (isLocal) {
                  event.preventDefault()
                  pushNotice({ type: 'notification', level: 'error', title: t('conv.workspaceFile.unresolvedLink'), body: safeHref })
                  return
                }
                if (!isHashOnly) return
                event.preventDefault()
                const rawId = safeHref.slice(1)
                if (rawId === '') return
                const targetId = decodeUriSegment(rawId)
                const targetEl = findElementByIdWithin(event.currentTarget.closest('.msg-ai-body'), targetId) ??
                  (typeof document !== 'undefined' ? document.getElementById(targetId) : null)
                if (targetEl !== null) {
                  targetEl.scrollIntoView?.({ behavior: 'smooth', block: /^H[1-6]$/.test(targetEl.tagName) ? 'start' : 'nearest' })
                  if (!targetEl.hasAttribute('tabindex')) targetEl.setAttribute('tabindex', '-1')
                  targetEl.focus({ preventScroll: true })
                }
              }}
            >
              {footnoteBackref !== undefined ? renderFootnoteBackrefChildren(children) : children}
            </MarkdownAnchor>
          </InsideMarkdownLinkContext.Provider>
        )
      },
      img: ({ node, src, alt, title }) => {
        const media = (content: ReactNode) => <InlineChipSpacing node={node}>{content}</InlineChipSpacing>
        const artifactId = parseArtifactUrl(src)
        if (artifactId !== null) {
          const label = alt || title || t('conv.workbench.artifactsTab')
          return media(
            <LazyMount inline scrollRootSelector=".timeline-scroll" fallback={<AttachmentChipSpan label={label} />}>
              <KeepAliveInlineMedia cacheKey={artifactId} fetchBlob={(s) => artifactsApi.fetchBlob(artifactId, true, s)} label={label} onOpenPreview={(event) => openArtifact(artifactId, event)} />
            </LazyMount>
          )
        }
        if (wsCtx !== undefined) {
          const fileRef = resolveWorkspaceFileRef(src, { ...wsCtx, scope: 'workspace' })
          if (fileRef !== null) return media(<WorkspaceMediaGate conversationId={fileRef.conversationId} fileRef={fileRef} alt={alt} title={title} />)
        }
        if (hasResolveImage && isCustomResolvableImageSrc(src)) {
          return media(<ResolvedMarkdownImage src={src.trim()} alt={alt} title={title} resolveImageRef={resolveImageRef} />)
        }
        const trimmedSrc = typeof src === 'string' ? src.trim() : ''
        const safeSrc = isDisallowedFileUrl(src) || trimmedSrc === '' ? '' : defaultUrlTransform(trimmedSrc)
        if (safeSrc === '') return media(<AttachmentChipSpan label={alt || title || t('conv.attachment.disallowedFileLabel')} />)
        return <LightboxableImage src={safeSrc} alt={alt} title={title} label={alt || title || t('conv.workbench.formatImage')} openExternalUrl={safeSrc} />
      },
    }
  }, [conversationId, conversationCwd, workspaceBaseDir, treeWorkspaces, mode, openArtifactPreview, openFilePreview, pushNotice, t, hasResolveImage, hasBlockAccessory, sourcePositions, isInlineNavigationLink, paragraph])

  const stream = useRef<{ text: string; blocks: StreamingBlock[] } | null>(null)
  const previous = stream.current
  const useBlocks = streaming || interrupted || (previous && (text.startsWith(previous.text) || previous.text.startsWith(text)))

  if (!useBlocks) {
    stream.current = null
    const frontmatter = extractMarkdownFrontmatter(text)
    const bodyText = frontmatter !== null ? frontmatter.body : text
    return (
      <MarkdownBlockAccessoryContext.Provider value={blockAccessory}>
      <div className={rootClass} data-answer-block={answerBlock}>
        {frontmatter !== null && frontmatter.fields.length > 0 ? (
          <MarkdownFrontmatterCard fields={frontmatter.fields} title={frontmatterTitle ?? t('conv.preview.metadataHeading')} variant={frontmatterVariant} />
        ) : null}
        {bodyText !== '' || frontmatter === null ? (
          <MarkdownSourceContext.Provider value={bodyText}>
            <Markdown
              remarkPlugins={breaks === true ? wholeDocBreaksPlugins : wholeDocPlugins}
              rehypePlugins={sourcePositions ? [[rehypeMarkdownSourcePositions, { lineOffset: frontmatter?.bodyLineOffset ?? 0 }]] : undefined}
              urlTransform={passthroughMarkdownUrl} components={components}>
              {bodyText}
            </Markdown>
          </MarkdownSourceContext.Provider>
        ) : null}
      </div>
      </MarkdownBlockAccessoryContext.Provider>
    )
  }

  const blocks = previous?.text === text ? previous.blocks : streamingBlocks(text, previous?.blocks ?? [])
  stream.current = { text, blocks }
  return (
    <MarkdownBlockAccessoryContext.Provider value={blockAccessory}>
    <div className={rootClass} data-answer-block={answerBlock}>
      {blocks.map((block, index) => (
        <Fragment key={index}>
          {index > 0 && '\n'}
          <StreamingMarkdownBlock
            block={block}
            components={components}
            deferMediaFetch={streaming === true && index === blocks.length - 1}
            breaks={breaks === true}
          />
        </Fragment>
      ))}
    </div>
    </MarkdownBlockAccessoryContext.Provider>
  )
})
