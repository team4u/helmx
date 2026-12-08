import { Children, createContext, Fragment, memo, useContext, useEffect, useMemo, useRef, useState } from 'react'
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
import { HelmxIcon, type HelmxIconName } from '@helmx/ui'
import { parseArtifactUrl } from '@helmx/plugin-client'
import type { MarkdownInlineToken, MarkdownInlineTokenPlugin, MarkdownViewProps } from '@helmx/plugin-client'
import {
  useConversationSummary,
  useConversationTreeWorkspaces,
  useOptionalGroupedUi,
  useOptionalPlugins,
  useStoreActions,
} from '../lib/store-context.js'
import { LazyMount } from '../ui/LazyMount.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { WebMessageKey } from '../i18n/catalog.js'
import { CodeBlockRenderer } from './CodeBlockRenderer.js'
import { ImageLightboxModal } from './ImageLightboxModal.js'
import { StandardCodeBlock } from './StandardCodeBlock.js'
import { useKeepAliveBlobUrl } from './use-keep-alive-blob-url.js'
import { artifactsApi, conversationsApi } from '../lib/api.js'
import {
  isDisallowedFileUrl,
  resolveWorkspaceFileRef,
  type WorkspaceFileRef,
} from './workspace-file-url.js'
import {
  allocateHeadingSlug,
  encodeHeadingSlugSeed,
  extractBlockHeadingStats,
  isGithubAlertType,
  markInlineToken,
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

/** 整篇渲染（非流式与 gate 回退路径）复用同一无状态插件组；breaks 路径追加 remark-breaks（用户手输正文单换行即换行）。 */
const wholeDocumentRemarkPlugins = [remarkGfm, remarkGithubAlerts, remarkHeadingIndices, remarkHeadingSlugs]
const wholeDocumentBreaksRemarkPlugins = [
  remarkGfm,
  remarkGithubAlerts,
  remarkBreaks,
  remarkHeadingIndices,
  remarkHeadingSlugs,
]
/** 无适配器 token 插件时的共享空数组：保持分块路径的 remarkPlugins 与现状逐项一致且 memo 零抖动。 */
const NO_INLINE_TOKEN_PLUGINS: readonly MarkdownInlineTokenPlugin[] = []

/**
 * 通用 inline display token 识别：带 data-helmx-inline-kind / data-helmx-inline-id 标记的链接交给适配器
 * renderer；无 renderer 则按普通链接处理。宿主不认识任何协议名（技能查询与弹窗都在适配器里）。
 */
function renderMarkdownInlineToken(
  props: Record<string, unknown>,
  href: string | undefined,
  renderInlineToken: ((token: MarkdownInlineToken) => ReactNode) | undefined,
): ReactNode | undefined {
  if (renderInlineToken === undefined) return undefined
  const token = markInlineToken(props, href)
  return token === null ? undefined : renderInlineToken(token)
}

const FOOTNOTE_BACKREF_ARROW_RE = /^\u21a9[\ufe0e\ufe0f]?$/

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

/**
 * 透传 `<a href>` 与 `<img src>` 至 `components.a` / `components.img` 出口，
 * 使 `CHANGELOG.md:3`、`file://` 与 Windows 盘符等工作区引用先经过单一真源解析，
 * 再对回退到原生标签的 URL 用 `defaultUrlTransform` 严格消毒；其余属性保持默认过滤。
 */
function findElementByIdWithin(root: Element | null, id: string): HTMLElement | null {
  if (root === null) return null
  const lowerTarget = id.toLowerCase()
  const normalizedTarget = normalizeAnchorId(id)
  let caseInsensitiveMatch: HTMLElement | null = null
  let looseMatch: HTMLElement | null = null
  for (const el of root.querySelectorAll('[id]')) {
    if (!(el instanceof HTMLElement)) continue
    if (el.id === id) return el
    if (caseInsensitiveMatch === null && el.id.toLowerCase() === lowerTarget) {
      caseInsensitiveMatch = el
    }
    if (looseMatch === null && normalizedTarget !== '' && normalizeAnchorId(el.id) === normalizedTarget) {
      looseMatch = el
    }
  }
  return caseInsensitiveMatch ?? looseMatch
}

function passthroughHandledMarkdownUrl(
  url: string,
  key: string,
  node: { tagName?: string },
): string {
  if ((node.tagName === 'a' && key === 'href') || (node.tagName === 'img' && key === 'src')) {
    return url
  }
  return defaultUrlTransform(url)
}

/**
 * 流式尾部块媒体抑制上下文：流式输出期间，仅尾部仍在增长的块设为 true，
 * 避免未闭合或正在拼接的图片 URL 在流式过程中反复发网络请求。
 * 使用轻量 Context 传递，保持 Markdown `components` 对象引用恒定，确保前缀块不重挂载。
 */
const DeferWorkspaceMediaContext = createContext(false)

/** Marks links/buttons wrapping Markdown content so external `<img>` never nests a `<button>` inside another interactive control. */
const InsideMarkdownLinkContext = createContext(false)

/** 宿主标准 Markdown 渲染的 props 契约唯一真源在 @helmx/plugin-client（本组件经宿主端口注入 SDK）。 */
export type { MarkdownViewProps }

/**
 * 独立语法高亮代码块（产物/工作区预览等非 Markdown 场景消费）：
 * 语言为空串时优雅回退普通等宽代码样式，不猜造语言。
 */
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

function extractCodeBlock(node: unknown): { language: string; code: string } | null {
  // react-markdown hast node：pre > code(.language-x)[text]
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
  if (code === '') return null
  return { language: langClass.replace('language-', '').trim(), code }
}

interface InlineMediaViewProps {
  media: { url: string; mime: string } | null
  loading: boolean
  label: string
  onOpenPreview: () => void
}

function InlineMediaView({ media, loading, label, onOpenPreview }: InlineMediaViewProps): ReactNode {
  const { t } = useWebLocale()

  if (loading) {
    return (
      <span className="attachment-chip">
        <HelmxIcon name="loader" size={11} />
        <span>{label}</span>
      </span>
    )
  }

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
    if (media.mime.startsWith('audio/')) {
      return <audio controls src={media.url} className="markdown-media-audio" />
    }
    if (media.mime.startsWith('video/')) {
      return (
        <video
          controls
          src={media.url}
          className="markdown-media-video"
        />
      )
    }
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

interface ArtifactInlineMediaProps {
  artifactId: string
  conversationId?: number
  alt?: string
  title?: string
}

function ArtifactInlineMedia({ artifactId, conversationId, alt, title }: ArtifactInlineMediaProps): ReactNode {
  const { openArtifactPreview } = useStoreActions()
  const { t } = useWebLocale()
  const { url, mime, loading } = useKeepAliveBlobUrl(artifactId, (signal) =>
    artifactsApi.fetchBlob(artifactId, true, signal),
  )
  const media = url !== null ? { url, mime } : null
  const label = alt || title || t('conv.attachment.fallbackLabel')

  const openPreview = () => {
    openArtifactPreview({
      artifactId,
      ...(conversationId !== undefined ? { conversationId } : {}),
    })
  }

  return (
    <InlineMediaView
      media={media}
      loading={loading}
      label={label}
      onOpenPreview={openPreview}
    />
  )
}

interface WorkspaceInlineMediaProps {
  conversationId: number
  fileRef: WorkspaceFileRef
  alt?: string
  title?: string
}

function WorkspaceInlineMedia({ conversationId, fileRef, alt, title }: WorkspaceInlineMediaProps): ReactNode {
  const { openFilePreview } = useStoreActions()
  const { t } = useWebLocale()
  const { url, mime, loading } = useKeepAliveBlobUrl(`${conversationId}:${fileRef.path}`, (signal) =>
    conversationsApi.fetchWorkspaceFileBlob(conversationId, fileRef.path, true, signal),
  )
  const media = url !== null ? { url, mime } : null
  const label = alt || title || fileRef.path.split('/').pop() || t('conv.attachment.workspaceFileFallback')

  const openPreview = () => {
    openFilePreview({
      conversationId,
      path: fileRef.path,
      ...(fileRef.startLine !== undefined ? { startLine: fileRef.startLine } : {}),
      ...(fileRef.endLine !== undefined ? { endLine: fileRef.endLine } : {}),
    })
  }

  return (
    <InlineMediaView
      media={media}
      loading={loading}
      label={label}
      onOpenPreview={openPreview}
    />
  )
}

const EXPLICIT_IMAGE_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/

function isCustomResolvableImageSrc(raw: string | undefined): raw is string {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (trimmed === '') return false
  if (trimmed.startsWith('#') || trimmed.startsWith('//')) return false
  if (EXPLICIT_IMAGE_SCHEME_RE.test(trimmed)) return false
  if (isDisallowedFileUrl(trimmed)) return false
  return true
}

function isSafeResolvedMediaUrl(url: string): boolean {
  const trimmed = url.trim()
  if (trimmed === '') return false
  const lower = trimmed.toLowerCase()
  return (
    lower.startsWith('blob:') ||
    lower.startsWith('data:image/') ||
    lower.startsWith('data:audio/') ||
    lower.startsWith('data:video/') ||
    lower.startsWith('https://') ||
    lower.startsWith('http://')
  )
}

interface ResolvedMarkdownImageProps {
  src: string
  alt?: string
  title?: string
  resolveImageRef: RefObject<MarkdownViewProps['resolveImage']>
}

function ResolvedMarkdownImage({
  src,
  alt,
  title,
  resolveImageRef,
}: ResolvedMarkdownImageProps): ReactNode {
  const { t } = useWebLocale()
  const defer = useContext(DeferWorkspaceMediaContext)
  const insideLink = useContext(InsideMarkdownLinkContext)
  const [resolved, setResolved] = useState<{ url: string; mime?: string } | null>(null)
  const [loading, setLoading] = useState(true)
  const [imgError, setImgError] = useState(false)
  const [lightboxOpen, setLightboxOpen] = useState(false)

  const rawBase = src.split('/').pop() ?? ''
  let decodedBase = rawBase
  try {
    decodedBase = decodeURIComponent(rawBase)
  } catch {
    decodedBase = rawBase
  }
  const label = alt || title || decodedBase || t('conv.workbench.formatImage')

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
    setLightboxOpen(false)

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
      const dispose = activeDispose
      activeDispose = undefined
      dispose?.()
    }
  }, [src, defer, resolveImageRef])

  if (defer || loading) {
    return (
      <span className="attachment-chip">
        <HelmxIcon name="loader" size={11} />
        <span>{label}</span>
      </span>
    )
  }

  if (resolved !== null && !imgError) {
    const mimeBase = resolved.mime?.split(';')[0]?.trim().toLowerCase()
    if (mimeBase !== undefined && mimeBase !== '') {
      if (mimeBase.startsWith('audio/')) {
        return <audio controls src={resolved.url} className="markdown-media-audio" />
      }
      if (mimeBase.startsWith('video/')) {
        return <video controls src={resolved.url} className="markdown-media-video" />
      }
      if (!mimeBase.startsWith('image/')) {
        return (
          <span className="attachment-chip">
            <HelmxIcon name="file-text" size={11} />
            <span>{label}</span>
          </span>
        )
      }
    }

    if (insideLink) {
      return (
        <img
          src={resolved.url}
          alt={alt ?? ''}
          title={title}
          loading="lazy"
          onError={() => setImgError(true)}
        />
      )
    }

    return (
      <>
        <button
          type="button"
          className="msg-md-img-btn"
          title={t('conv.attachment.clickToEnlarge', { name: label })}
          onClick={() => setLightboxOpen(true)}
        >
          <img
            src={resolved.url}
            alt={alt ?? ''}
            title={title}
            loading="lazy"
            onError={() => setImgError(true)}
          />
        </button>
        {lightboxOpen ? (
          <ImageLightboxModal
            src={resolved.url}
            alt={label}
            onClose={() => setLightboxOpen(false)}
          />
        ) : null}
      </>
    )
  }

  return (
    <span className="attachment-chip">
      <HelmxIcon name="file-text" size={11} />
      <span>{label}</span>
    </span>
  )
}

function ExternalMarkdownImage({ src, alt, title }: { src: string; alt?: string; title?: string }): ReactNode {
  const { t } = useWebLocale()
  const insideLink = useContext(InsideMarkdownLinkContext)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const label = alt || title || t('conv.workbench.formatImage')

  if (insideLink) {
    return <img src={src} alt={alt ?? ''} title={title} loading="lazy" />
  }

  return (
    <>
      <button
        type="button"
        className="msg-md-img-btn"
        title={t('conv.attachment.clickToEnlarge', { name: label })}
        onClick={() => setLightboxOpen(true)}
      >
        <img src={src} alt={alt ?? ''} title={title} loading="lazy" />
      </button>
      {lightboxOpen ? (
        <ImageLightboxModal
          src={src}
          alt={label}
          openExternalUrl={src}
          onClose={() => setLightboxOpen(false)}
        />
      ) : null}
    </>
  )
}

function MarkdownTableWrap({ children }: { children: ReactNode }): ReactNode {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const tableRef = useRef<HTMLTableElement | null>(null)
  const [overflow, setOverflow] = useState<{ left: boolean; right: boolean }>({ left: false, right: false })

  const syncOverflow = useRef<() => void>(() => {})
  syncOverflow.current = () => {
    const el = scrollRef.current
    if (el === null) return
    const left = el.scrollLeft > 2
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2
    setOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }))
  }

  useEffect(() => {
    const el = scrollRef.current
    if (el === null) return

    const handleSync = (): void => {
      syncOverflow.current()
    }

    handleSync()
    el.addEventListener('scroll', handleSync, { passive: true })
    const hasWindow = typeof window !== 'undefined'
    if (hasWindow) {
      window.addEventListener('resize', handleSync)
    }
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(handleSync) : null
    ro?.observe(el)
    if (tableRef.current !== null) {
      ro?.observe(tableRef.current)
    }

    return () => {
      el.removeEventListener('scroll', handleSync)
      if (hasWindow) {
        window.removeEventListener('resize', handleSync)
      }
      ro?.disconnect()
    }
  }, [])

  // 流式逐行追加或单元格内容变化可能在不改变外层宽度的前提下撑宽内层 <table>，同步刷新溢出指示。
  useEffect(() => {
    syncOverflow.current()
  }, [children])

  return (
    <div
      className="msg-md-table-wrap"
      data-overflow-left={overflow.left ? 'true' : undefined}
      data-overflow-right={overflow.right ? 'true' : undefined}
    >
      <div ref={scrollRef} className="msg-md-table-scroll">
        <table ref={tableRef}>{children}</table>
      </div>
    </div>
  )
}

function WorkspaceMediaGate({
  conversationId,
  fileRef,
  alt,
  title,
}: WorkspaceInlineMediaProps): ReactNode {
  const defer = useContext(DeferWorkspaceMediaContext)
  const { t } = useWebLocale()
  const label = alt || title || fileRef.path.split('/').pop() || t('conv.attachment.workspaceFileFallback')

  if (defer) {
    return (
      <span className="attachment-chip">
        <HelmxIcon name="file-text" size={11} />
        <span>{label}</span>
      </span>
    )
  }

  return (
    <LazyMount
      inline
      scrollRootSelector=".timeline-scroll"
      fallback={
        <span className="attachment-chip">
          <HelmxIcon name="file-text" size={11} />
          <span>{label}</span>
        </span>
      }
    >
      <WorkspaceInlineMedia
        conversationId={conversationId}
        fileRef={fileRef}
        alt={alt}
        title={title}
      />
    </LazyMount>
  )
}

/**
 * 单块独立解析渲染。默认 memo 浅比较：block / headingOffset / components / deferMediaFetch 均不变
 * 即整块复用（零重解析、零重挂载）；全部比较都是不可变 prop 值，无共享可变状态。
 */
interface StreamingMarkdownBlockProps {
  block: string
  /** 本块之前文档已出现的 H1~H3 数量（父组件从纯计数前缀和预算）。 */
  headingOffset: number
  /** 本块之前与本块标题冲突的 slug 出现次数编码（空串表示无前序冲突，保证 memo 零抖动）。 */
  slugSeed: string
  components: Components
  deferMediaFetch: boolean
  /** 单换行渲染为硬换行（用户手输正文）；与整篇路径的 breaks 语义一致。 */
  breaks: boolean
  /** 适配器的 inline token 标记插件（空数组 = 与现状逐项一致）；引用稳定，前缀块 memo 不受影响。 */
  inlineTokenPlugins: readonly MarkdownInlineTokenPlugin[]
}

type NonArtifactNavigationTarget = Exclude<ParsedNavigationTarget, { kind: 'artifact' }>

/**
 * Isolated leaf renderer for declarative Helmx navigation targets (`screen:`,
 * `conversation:`, `agent:`) inside Markdown. Subscribes to plugin UI metadata
 * locally so `MarkdownView`'s memoized `components` map stays stable across
 * streaming renders and plugin catalog updates.
 */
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
  const { t } = useWebLocale()

  let iconName = 'file-text'
  let unavailable = false

  if (target.kind === 'screen') {
    const catalogReady =
      (plugins !== undefined && plugins.length > 0) ||
      (groupedUi !== undefined && groupedUi.screens.length > 0)
    const matchedScreen = groupedUi?.screens.find(
      (entry) => entry.pluginId === target.pluginId && entry.spec.id === target.screenId,
    )
    if (catalogReady && matchedScreen === undefined) {
      unavailable = true
    } else if (matchedScreen !== undefined) {
      const wsTabs = matchedScreen.spec.workspaceTabs
      const requiredKeys = wsTabs?.requiredKeyParams ?? wsTabs?.keyParams
      const hasDocParams =
        target.params !== undefined &&
        (requiredKeys !== undefined && requiredKeys.length > 0
          ? requiredKeys.every((key) => {
              const value = target.params?.[key]
              return typeof value === 'string' && value !== ''
            })
          : Object.keys(target.params).length > 0)
      const baseScreenTarget = `screen:${target.pluginId}/${target.screenId}`
      const matchingSidebar = groupedUi?.sidebarItems.find(
        (item) => item.pluginId === target.pluginId && item.spec.target === baseScreenTarget,
      )
      iconName =
        (hasDocParams ? wsTabs?.itemIcon : undefined) ??
        matchedScreen.spec.icon ??
        matchingSidebar?.spec.icon ??
        'file-text'
    }
  } else if (target.kind === 'agent') {
    iconName = 'bot'
  } else {
    iconName = 'message-square'
  }

  if (unavailable) {
    return (
      <span
        className="attachment-chip helmx-target-link helmx-target-link--unavailable"
        role="link"
        aria-disabled="true"
        title={t('conv.attachment.targetUnavailable', { target: rawHref })}
      >
        <HelmxIcon name={iconName} size={11} />
        <span>{children}</span>
      </span>
    )
  }

  const hashHref = formatNavigationTargetHash(target)
  if (hashHref === null) {
    return (
      <button
        type="button"
        className="attachment-chip helmx-target-link"
        title={t('conv.attachment.clickToOpenTarget', { target: rawHref })}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey) {
            openTarget(rawHref, { tabMode: 'pinned', history: 'push' })
          } else {
            openTarget(rawHref, { split: true })
          }
        }}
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
      title={t('conv.attachment.clickToOpenTarget', { target: rawHref })}
      onClick={(event) => {
        if (event.button !== 0 || event.shiftKey || event.altKey) return
        const cb = onLinkClickRef.current
        if (cb !== undefined && !event.defaultPrevented) {
          cb(rawHref, event)
        }
        if (event.defaultPrevented) return
        event.preventDefault()
        if (event.metaKey || event.ctrlKey) {
          openTarget(rawHref, { tabMode: 'pinned', history: 'push' })
        } else {
          openTarget(rawHref, { split: true })
        }
      }}
    >
      <HelmxIcon name={iconName} size={11} />
      <span>{children}</span>
    </a>
  )
}

const StreamingMarkdownBlock = memo(function StreamingMarkdownBlock({
  block,
  headingOffset,
  slugSeed,
  components,
  deferMediaFetch,
  breaks,
  inlineTokenPlugins,
}: StreamingMarkdownBlockProps): ReactNode {
  // token 标记插件紧跟 alerts、先于 remark-breaks：token 间的换行仍在同一 text 节点内可被识别。
  const remarkPlugins: Options['remarkPlugins'] = breaks
    ? slugSeed === ''
      ? [remarkGfm, remarkGithubAlerts, ...inlineTokenPlugins, remarkBreaks, [remarkHeadingIndices, { offset: headingOffset }], remarkHeadingSlugs]
      : [remarkGfm, remarkGithubAlerts, ...inlineTokenPlugins, remarkBreaks, [remarkHeadingIndices, { offset: headingOffset }], [remarkHeadingSlugs, { slugSeed }]]
    : slugSeed === ''
      ? [remarkGfm, remarkGithubAlerts, ...inlineTokenPlugins, [remarkHeadingIndices, { offset: headingOffset }], remarkHeadingSlugs]
      : [remarkGfm, remarkGithubAlerts, ...inlineTokenPlugins, [remarkHeadingIndices, { offset: headingOffset }], [remarkHeadingSlugs, { slugSeed }]]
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
  inlineTokenPlugins = NO_INLINE_TOKEN_PLUGINS,
  renderInlineToken,
}: MarkdownViewProps): ReactNode {
  const { openArtifactPreview, openFilePreview } = useStoreActions()
  const summary = useConversationSummary(conversationId)
  const treeWorkspaces = useConversationTreeWorkspaces(conversationId)
  const { t } = useWebLocale()
  const conversationCwd = summary?.cwd
  const onLinkClickRef = useRef(onLinkClick)
  onLinkClickRef.current = onLinkClick
  const resolveImageRef = useRef(resolveImage)
  resolveImageRef.current = resolveImage
  const hasResolveImage = resolveImage !== undefined
  // 与 onLinkClick 同理经 ref 读取：适配器即便传内联箭头也不会让 components 身份漂移导致代码块重挂载。
  const renderInlineTokenRef = useRef(renderInlineToken)
  renderInlineTokenRef.current = renderInlineToken
  const rootClass = className ? `msg-ai-body ${className}` : 'msg-ai-body'

  // 渲染器函数身份必须稳定，否则每次流式文本更新都会重挂载既有代码块。
  const components = useMemo<Components>(() => ({
    pre: ({ children, node }) => {
      const block = extractCodeBlock(node)
      if (block !== null) {
        const lineCount = block.code.split('\n').length
        const estimatedHeight = Math.min(420, Math.max(72, lineCount * 20 + 40))
        return (
          <LazyMount
            minHeight={estimatedHeight}
            scrollRootSelector=".timeline-scroll"
            fallback={
              <div className="code-block-wrap">
                <div className="code-block-header">
                  <span>{block.language === '' ? 'text' : block.language}</span>
                </div>
                <pre className="code-block-pre selectable">
                  <code>{block.code}</code>
                </pre>
              </div>
            }
          >
            <CodeBlockRenderer language={block.language} code={block.code} conversationId={conversationId} />
          </LazyMount>
        )
      }
      return <pre className="msg-md-pre-fallback code-block-pre selectable">{children}</pre>
    },
    code: ({ className, children }) => <code className={className}>{children}</code>,
    blockquote: ({ children, ...rest }) => {
      const rawAlert = (rest as Record<string, unknown>)['data-alert']
      if (isGithubAlertType(rawAlert)) {
        const meta = GITHUB_ALERT_META[rawAlert]
        const hasBodyContent = Children.toArray(children).some(
          (child) => typeof child !== 'string' || child.trim() !== '',
        )
        return (
          <div className={`md-alert md-alert--${rawAlert}`} data-alert={rawAlert} role="note">
            <div className="md-alert-title">
              <HelmxIcon name={meta.icon} size={13} />
              <span>{t(meta.labelKey)}</span>
            </div>
            <div className="md-alert-body">{hasBodyContent ? children : null}</div>
          </div>
        )
      }
      return <blockquote>{children}</blockquote>
    },
    table: ({ children }) => <MarkdownTableWrap>{children}</MarkdownTableWrap>,
    a: ({ href, children, id, className, ...rest }) => {
      const inlineTokenNode = renderMarkdownInlineToken(rest as Record<string, unknown>, href, renderInlineTokenRef.current)
      if (inlineTokenNode !== undefined) return inlineTokenNode
      const artifactId = parseArtifactUrl(href)
      if (artifactId !== null) {
        return (
          <InsideMarkdownLinkContext.Provider value={true}>
            <button
              type="button"
              className="attachment-chip"
              title={t('conv.attachment.clickToPreviewArtifact')}
              onClick={() =>
                openArtifactPreview({
                  artifactId,
                  ...(conversationId !== undefined ? { conversationId } : {}),
                })
              }
            >
              <HelmxIcon name="file-text" size={11} />
              <span>{children}</span>
            </button>
          </InsideMarkdownLinkContext.Provider>
        )
      }
      const navTarget = parseNavigationTarget(href)
      if (navTarget !== null && navTarget.kind !== 'artifact') {
        return (
          <InsideMarkdownLinkContext.Provider value={true}>
            <HelmxTargetLink
              target={navTarget}
              rawHref={href!.trim()}
              onLinkClickRef={onLinkClickRef}
            >
              {children}
            </HelmxTargetLink>
          </InsideMarkdownLinkContext.Provider>
        )
      }
      if (conversationId !== undefined) {
        const fileRef = resolveWorkspaceFileRef(href, {
          conversationId,
          conversationCwd,
          workspaceBaseDir,
          treeWorkspaces,
        })
        if (fileRef !== null) {
          return (
            <InsideMarkdownLinkContext.Provider value={true}>
              <button
                type="button"
                className="attachment-chip"
                title={t('conv.attachment.clickToPreviewWorkspaceFile', { path: fileRef.path })}
                onClick={() =>
                  openFilePreview({
                    conversationId: fileRef.conversationId,
                    path: fileRef.path,
                    ...(fileRef.startLine !== undefined ? { startLine: fileRef.startLine } : {}),
                    ...(fileRef.endLine !== undefined ? { endLine: fileRef.endLine } : {}),
                  })
                }
              >
                <HelmxIcon name="file-text" size={11} />
                <span>{children}</span>
              </button>
            </InsideMarkdownLinkContext.Provider>
          )
        }
      }
      if (isDisallowedFileUrl(href)) {
        return <span className="msg-md-disallowed-file">{children}</span>
      }
      const trimmedHref = typeof href === 'string' ? href.trim() : ''
      const safeHref = trimmedHref === '' ? '' : defaultUrlTransform(trimmedHref)
      if (safeHref === '') {
        return <span>{children}</span>
      }
      const isHashOnly = safeHref.startsWith('#')
      const extraProps = rest as Record<string, unknown>
      const footnoteRef = extraProps['data-footnote-ref']
      const footnoteBackref = extraProps['data-footnote-backref']
      const ariaLabel = typeof extraProps['aria-label'] === 'string' ? extraProps['aria-label'] : undefined
      const ariaDescribedBy =
        typeof extraProps['aria-describedby'] === 'string' ? extraProps['aria-describedby'] : undefined
      const safeId = typeof id === 'string' && id !== '' ? id : undefined
      const safeClassName = typeof className === 'string' && className !== '' ? className : undefined
      const isFootnoteBackref = footnoteBackref !== undefined
      const renderedChildren = isFootnoteBackref ? renderFootnoteBackrefChildren(children) : children

      return (
        <InsideMarkdownLinkContext.Provider value={true}>
          <a
            href={safeHref}
            id={safeId}
            className={safeClassName}
            aria-label={ariaLabel}
            aria-describedby={ariaDescribedBy}
            {...(footnoteRef !== undefined ? { 'data-footnote-ref': footnoteRef } : {})}
            {...(isFootnoteBackref ? { 'data-footnote-backref': footnoteBackref } : {})}
            target={isHashOnly ? undefined : '_blank'}
            rel={isHashOnly ? undefined : 'noreferrer noopener'}
            onClick={(event) => {
              const cb = onLinkClickRef.current
              if (cb !== undefined && !event.defaultPrevented) {
                cb(safeHref, event)
              }
              if (isHashOnly && !event.defaultPrevented) {
                // Prevent native hash jumps from clobbering Helmx's SPA hash router
                // (e.g. GFM footnotes `#user-content-fn-1` or heading anchors `#section`).
                // Scope lookup to the enclosing `.msg-ai-body` so duplicate footnote/heading IDs across turns
                // scroll to the matching turn rather than an earlier message.
                event.preventDefault()
                const rawId = safeHref.slice(1)
                if (rawId !== '') {
                  let targetId = rawId
                  try {
                    targetId = decodeURIComponent(rawId)
                  } catch {
                    targetId = rawId
                  }
                  const localTarget = findElementByIdWithin(
                    event.currentTarget.closest('.msg-ai-body'),
                    targetId,
                  )
                  const fallbackTarget =
                    localTarget ?? (typeof document !== 'undefined' ? document.getElementById(targetId) : null)
                  if (fallbackTarget !== null && typeof fallbackTarget.scrollIntoView === 'function') {
                    const isHeading = /^H[1-6]$/.test(fallbackTarget.tagName)
                    fallbackTarget.scrollIntoView({
                      behavior: 'smooth',
                      block: isHeading ? 'start' : 'nearest',
                    })
                  }
                }
              }
            }}
          >
            {renderedChildren}
          </a>
        </InsideMarkdownLinkContext.Provider>
      )
    },
    img: ({ src, alt, title }) => {
      const artifactId = parseArtifactUrl(src)
      if (artifactId !== null) {
        const label = alt || title || t('conv.attachment.fallbackLabel')
        return (
          <LazyMount
            inline
            scrollRootSelector=".timeline-scroll"
            fallback={
              <span className="attachment-chip">
                <HelmxIcon name="file-text" size={11} />
                <span>{label}</span>
              </span>
            }
          >
            <ArtifactInlineMedia
              artifactId={artifactId}
              conversationId={conversationId}
              alt={alt}
              title={title}
            />
          </LazyMount>
        )
      }
      if (conversationId !== undefined) {
        const fileRef = resolveWorkspaceFileRef(src, {
          conversationId,
          conversationCwd,
          workspaceBaseDir,
          treeWorkspaces,
        })
        if (fileRef !== null) {
          return (
            <WorkspaceMediaGate
              conversationId={fileRef.conversationId}
              fileRef={fileRef}
              alt={alt}
              title={title}
            />
          )
        }
      }
      if (hasResolveImage && isCustomResolvableImageSrc(src)) {
        return (
          <ResolvedMarkdownImage
            src={src.trim()}
            alt={alt}
            title={title}
            resolveImageRef={resolveImageRef}
          />
        )
      }
      if (isDisallowedFileUrl(src)) {
        const label = alt || title || t('conv.attachment.disallowedFileLabel')
        return (
          <span className="attachment-chip">
            <HelmxIcon name="file-text" size={11} />
            <span>{label}</span>
          </span>
        )
      }
      const trimmedSrc = typeof src === 'string' ? src.trim() : ''
      const safeSrc = trimmedSrc === '' ? '' : defaultUrlTransform(trimmedSrc)
      if (safeSrc === '') {
        const label = alt || title || t('conv.attachment.disallowedFileLabel')
        return (
          <span className="attachment-chip">
            <HelmxIcon name="file-text" size={11} />
            <span>{label}</span>
          </span>
        )
      }
      return <ExternalMarkdownImage src={safeSrc} alt={alt} title={title} />
    },
  }), [conversationId, conversationCwd, workspaceBaseDir, treeWorkspaces, openArtifactPreview, openFilePreview, t, hasResolveImage])

  // 整篇路径：无 token 插件时沿用模块级常量数组（身份恒定）；有则按分块路径同一顺序追加。
  const wholeDocumentPlugins = useMemo<Options['remarkPlugins']>(() => {
    if (inlineTokenPlugins.length === 0) {
      return breaks === true ? wholeDocumentBreaksRemarkPlugins : wholeDocumentRemarkPlugins
    }
    return breaks === true
      ? [remarkGfm, remarkGithubAlerts, ...inlineTokenPlugins, remarkBreaks, remarkHeadingIndices, remarkHeadingSlugs]
      : [remarkGfm, remarkGithubAlerts, ...inlineTokenPlugins, remarkHeadingIndices, remarkHeadingSlugs]
  }, [breaks, inlineTokenPlugins])

  const lastSplitTextRef = useRef<string | null>(null)
  const headingCacheRef = useRef<Map<string, BlockHeadingStats> | null>(null)

  const lastSplitText = lastSplitTextRef.current
  // 完成/续流帧沿用分块路径的条件：正文仍是已分块正文的 append（或纯尾部收缩，如收尾
  // trim），前缀块 memo 命中、代码块与插件组件保持身份不重挂载；正文被整体替换时回退
  // 整篇渲染并清空会话缓存。
  const continueBlocks =
    lastSplitText !== null && (text.startsWith(lastSplitText) || lastSplitText.startsWith(text))
  const useBlocks = streaming === true || continueBlocks

  if (!useBlocks) {
    lastSplitTextRef.current = null
    headingCacheRef.current = null
    return (
      <div className={rootClass}>
        <Markdown
          remarkPlugins={wholeDocumentPlugins}
          urlTransform={passthroughHandledMarkdownUrl}
          components={components}
        >
          {text}
        </Markdown>
      </div>
    )
  }

  const blocks = splitStreamingMarkdownBlocks(text)
  lastSplitTextRef.current = text
  // 纯标题元数据缓存：块源串 → { H1~H3 数量, H1~H6 基础 slug 列表 }（纯函数，同源恒同值）。
  // 每帧把缓存界收敛到当前冻结块集合：逐帧增长的旧 tail 源即时清除，缓存有界且随组件
  // 实例卸载释放；前序块累计偏移与冲突 slug 种子作为不可变原始类型 prop 传给 memo 块组件。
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
      if (slugOccurrences.size === 0) {
        slugSeeds.push('')
      } else {
        const tailStats = extractBlockHeadingStats(block)
        slugSeeds.push(encodeHeadingSlugSeed(slugOccurrences, tailStats.baseSlugs))
      }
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
    for (const base of stats.baseSlugs) {
      allocateHeadingSlug(base, slugOccurrences)
    }
  }
  for (const source of headingCache.keys()) {
    if (!liveSources.has(source)) headingCache.delete(source)
  }
  // 整篇解析在顶层兄弟元素之间恰好生成一个 '\n' 文本节点（分隔空白折叠而来）；片段
  // 解析会丢弃自身首尾空白，故在块间显式补回，保证分块 DOM 与整篇逐字节等价。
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
            deferMediaFetch={streaming === true && index === blocks.length - 1}
            breaks={breaks === true}
            inlineTokenPlugins={inlineTokenPlugins}
          />
        </Fragment>
      ))}
    </div>
  )
})
