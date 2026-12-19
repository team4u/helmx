/**
 * 流式渐进占位（builtin:json-render）：围栏未闭合期间零交互地展示已完整的标题/指标/子树/表格行，
 * 保留源码可查看；未完成与中断可区分。不挂载真实卡片，闭合前不存在任何真实或本地交互。
 */
import { useDeferredValue, useId, useMemo, useState, type ReactNode } from 'react'
import { Badge, Button, Callout, CopyButton, HelmxIcon, ViewBoundary } from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import type { MarkdownCodeBlockProps } from '@helmx/protocol/browser'
import { jrTr } from './copy.ts'
import { isFlatSpec, isDegradedNode, normalizeSpec, type NormalizedSpecNode } from './spec-normalize.ts'
import type { SpecRenderContext } from './primitive-context.ts'
import { SpecNodeList } from './spec-primitives.tsx'
import { asPlainObject, evalIn, str } from './primitive-context.ts'
import { createIncrementalPartialJson, PARTIAL_ELLIPSIS, type PartialJsonResult } from './stream-json.ts'
import './stream.css'

export interface JsonStreamBlockProps {
  code: string
  language: string
  chrome?: 'standalone' | 'embedded'
  /** 仍在生成；与 `interrupted` 互斥（宿主保证 streaming 优先）。两者皆缺省按生成中处理。 */
  streaming?: boolean
  /** 所属输出已停止但围栏从未闭合：展示「输出已中断」而非「正在生成」。 */
  interrupted?: boolean
  /** 传入后「查看源码」改为调用宿主统一源码弹窗；缺省在占位内原地展开源码。 */
  onViewSource?: (code: string) => void
}

/** 与宿主 CodeBlockRenderer 同一优先级：streaming 优先；仅 interrupted===true 视为中断，其余按生成中。 */
const resolveStreamStatus = (streaming: boolean | undefined, interrupted: boolean | undefined): { streaming: boolean; interrupted: boolean } =>
  interrupted === true && streaming !== true ? { streaming: false, interrupted: true } : { streaming: true, interrupted: false }

const STREAM_COPY = {
  viewLabel: { en: 'JSON card (in progress)', 'zh-CN': 'JSON 卡片（生成中）' },
  generating: { en: 'Generating card...', 'zh-CN': '正在生成卡片...' },
  interrupted: { en: 'Output interrupted; card incomplete. Source kept.', 'zh-CN': '输出已中断，卡片未完成，源码已保留' },
  readyItems: { en: '{count} ready', 'zh-CN': '{count} 项已就绪' },
  waiting: { en: 'Waiting for content', 'zh-CN': '等待内容' },
  controlsLocked: { en: 'Controls unlock after the block closes', 'zh-CN': '围栏闭合后控件才可用' },
  viewSource: { en: 'View source', 'zh-CN': '查看源码' },
  hideSource: { en: 'Hide source', 'zh-CN': '收起源码' },
  invalidJson: { en: 'Block is not valid JSON; source kept as-is', 'zh-CN': '代码块不是合法 JSON，源码按原样保留' },
  incompleteTitle: { en: 'Partial preview (read-only)', 'zh-CN': '局部预览（只读）' },
} as const

const tr = jrTr
const STREAM_PREVIEW_LOCKED = 'json-render stream preview: controls are locked until the fence closes'

type StreamPreview =
  | { kind: 'spec'; root: NormalizedSpecNode }
  | { kind: 'arriving' }
  | { kind: 'degraded'; reason: string }
  | { kind: 'invalid'; reason: string }

function buildPreview(result: PartialJsonResult, streaming: boolean): StreamPreview {
  if (result.kind === 'invalid') return { kind: 'invalid', reason: result.reason }
  const value = result.value
  const record = asPlainObject(value)
  if (record === null) return { kind: 'arriving' }
  const componentName = typeof record['component'] === 'string' ? record['component'] : typeof record['type'] === 'string' ? record['type'] : ''
  const flatRoot = typeof record['root'] === 'string' ? record['root'] : ''
  if ((componentName === '' && flatRoot === '') || componentName.endsWith(PARTIAL_ELLIPSIS) || flatRoot.endsWith(PARTIAL_ELLIPSIS)) return { kind: 'arriving' }
  if (isFlatSpec(record) && asPlainObject(record['elements']) === null) return { kind: 'arriving' }
  const normalized = normalizeSpec(record)
  if (normalized.root === null) return { kind: 'arriving' }
  if (isDegradedNode(normalized.root)) {
    const reason = typeof normalized.root.props['reason'] === 'string' ? normalized.root.props['reason'] : ''
    // 仍在到达时结构可能尚未成形：先不打扰；中断或已无新内容时诚实给出诊断。
    if (streaming && result.kind === 'partial' && result.pendingText !== null) return { kind: 'arriving' }
    return { kind: 'degraded', reason }
  }
  return { kind: 'spec', root: normalized.root }
}

/** Tabs 在只读预览中平铺所有标签页（inert 下无法切换，但子树需要可见）。 */
function StreamTabs({ node, ctx }: { node: NormalizedSpecNode; ctx: SpecRenderContext }): ReactNode {
  const rawTabs = typeof node.props['tabs'] === 'string' ? evalIn<unknown>(node.props['tabs'], ctx.scope) : node.props['tabs']
  const tabs = Array.isArray(rawTabs)
    ? rawTabs.flatMap((entry, i) => {
        const t = asPlainObject(entry)
        return t ? [{ label: str(evalIn(t['label'] ?? t['title'], ctx.scope), jrTr(ctx.locale, `Tab ${i + 1}`, `标签页 ${i + 1}`)), children: t['children'] }] : []
      })
    : []
  return (
    <StackGap>
      {tabs.map((tab, i) => (
        <div key={i} className="jr-stream-tab">
          <div className="jr-stream-tab-label">{tab.label}</div>
          <StreamPreviewNodes nodes={normalizeChildren(tab.children, ctx)} ctx={ctx} />
        </div>
      ))}
    </StackGap>
  )
}

const normalizeChildren = (childrenRaw: unknown, ctx: SpecRenderContext): NormalizedSpecNode[] => {
  if (!Array.isArray(childrenRaw)) return []
  const normalized = normalizeSpec({ component: 'Stack', children: childrenRaw }, ctx.locale)
  return normalized.root && !isDegradedNode(normalized.root) ? normalized.root.children : []
}

const StackGap = ({ children }: { children: ReactNode }): ReactNode => <div className="jr-stream-stack">{children}</div>

function StreamPreviewNode({ node, ctx }: { node: NormalizedSpecNode; ctx: SpecRenderContext }): ReactNode {
  if (node.component.endsWith(PARTIAL_ELLIPSIS)) return null
  if (node.component === 'Tabs') return <StreamTabs node={node} ctx={ctx} />
  if (node.component === 'Slot') return node.children.length > 0 ? <>{ctx.renderChildren(node.children)}</> : null
  return <SpecNodeList nodes={[node]} ctx={ctx} />
}

function StreamPreviewNodes({ nodes, ctx }: { nodes: NormalizedSpecNode[]; ctx: SpecRenderContext }): ReactNode {
  return <>{nodes.map((child, i) => <StreamPreviewNode key={i} node={child} ctx={ctx} />)}</>
}

/** 只读渲染上下文：零动作、零状态写入；`readOnly` 让识别该标志的原语禁用控件，预览容器再整体 inert 兜底。 */
function useStreamRenderContext(): SpecRenderContext {
  const locale = usePluginLocale()
  return useMemo(() => {
    const renderCtx: SpecRenderContext = {
      scope: { $data: {}, $state: {}, $result: {} },
      locale,
      readOnly: true,
      renderChildren: (children: NormalizedSpecNode[]) => <StreamPreviewNodes nodes={children} ctx={renderCtx} />,
      runAction: () => {},
      runActionAsync: async () => ({ ok: false, error: STREAM_PREVIEW_LOCKED }),
      isPending: () => false,
      isSucceeded: () => false,
      notify: () => {},
    }
    return renderCtx
  }, [locale])
}

function StreamSkeleton(): ReactNode {
  return (
    <div className="jr-stream-skeleton" aria-hidden="true">
      <div className="jr-stream-skeleton-bar" />
      <div className="jr-stream-skeleton-bar" />
    </div>
  )
}

export function JsonStreamBlock({ code, language, chrome = 'standalone', streaming: streamingProp, interrupted: interruptedProp, onViewSource }: JsonStreamBlockProps): ReactNode {
  const locale = usePluginLocale()
  const { streaming, interrupted } = resolveStreamStatus(streamingProp, interruptedProp)
  const [showSource, setShowSource] = useState(false)
  const sourceId = useId()
  const parser = useMemo(() => createIncrementalPartialJson(), [])
  // 预览用延迟值：流式高频帧下让占位状态行即时更新，而结构化预览可被 React 调度中断。
  const deferredCode = useDeferredValue(code)
  const result = useMemo<PartialJsonResult>(() => parser.parse(deferredCode), [parser, deferredCode])
  const preview = useMemo(() => buildPreview(result, streaming), [result, streaming])
  const renderCtx = useStreamRenderContext()

  const statusText = streaming
    ? tr(locale, STREAM_COPY.generating.en, STREAM_COPY.generating['zh-CN']) +
      (result.kind === 'partial' && result.completedValues > 0
        ? ` · ${tr(locale, STREAM_COPY.readyItems.en, STREAM_COPY.readyItems['zh-CN']).replace('{count}', String(result.completedValues))}`
        : '')
    : tr(locale, STREAM_COPY.interrupted.en, STREAM_COPY.interrupted['zh-CN'])

  return (
    <ViewBoundary label={tr(locale, STREAM_COPY.viewLabel.en, STREAM_COPY.viewLabel['zh-CN'])}>
      <div
        className={chrome === 'embedded' ? 'jr-stream jr-stream--embedded' : 'jr-stream'}
        data-streaming={streaming ? 'true' : undefined}
        data-interrupted={interrupted ? 'true' : undefined}
      >
        <div className="jr-stream-bar">
          <span className="jr-stream-lang">{language || 'ui'}</span>
          <span className={interrupted ? 'jr-stream-status jr-stream-status--interrupted' : 'jr-stream-status'} role="status">
            {streaming
              ? <HelmxIcon name="loader" size={12} className="spin-slow" />
              : <HelmxIcon name="alert-triangle" size={12} />}
            <span className="truncate">{statusText}</span>
          </span>
          <span className="jr-stream-actions">
            {onViewSource === undefined ? (
              <Button
                variant="ghost" size="xs" icon="code" aria-expanded={showSource} aria-controls={sourceId}
                onClick={() => setShowSource((v) => !v)}
              >
                {tr(locale, showSource ? STREAM_COPY.hideSource.en : STREAM_COPY.viewSource.en, showSource ? STREAM_COPY.hideSource['zh-CN'] : STREAM_COPY.viewSource['zh-CN'])}
              </Button>
            ) : (
              <Button variant="ghost" size="xs" icon="code" onClick={() => onViewSource(code)}>
                {tr(locale, STREAM_COPY.viewSource.en, STREAM_COPY.viewSource['zh-CN'])}
              </Button>
            )}
            <CopyButton text={code} className="btn btn-ghost btn-icon-xs" />
          </span>
        </div>
        <div className="jr-stream-body">
          {preview.kind === 'spec' ? (
            <>
              <div className="jr-stream-preview-meta">
                <Badge tone="neutral">{tr(locale, STREAM_COPY.incompleteTitle.en, STREAM_COPY.incompleteTitle['zh-CN'])}</Badge>
                <span className="jr-stream-hint">{tr(locale, STREAM_COPY.controlsLocked.en, STREAM_COPY.controlsLocked['zh-CN'])}</span>
              </div>
              <div className="jr-stream-preview" inert aria-busy={streaming ? 'true' : undefined}>
                <StreamPreviewNodes nodes={[preview.root]} ctx={renderCtx} />
              </div>
            </>
          ) : preview.kind === 'degraded' ? (
            <Callout tone="warn" title={tr(locale, STREAM_COPY.incompleteTitle.en, STREAM_COPY.incompleteTitle['zh-CN'])}><span>{preview.reason}</span></Callout>
          ) : preview.kind === 'invalid' ? (
            <Callout tone="err"><span>{tr(locale, STREAM_COPY.invalidJson.en, STREAM_COPY.invalidJson['zh-CN'])}</span></Callout>
          ) : (
            <>
              <span className="jr-stream-hint">{tr(locale, STREAM_COPY.waiting.en, STREAM_COPY.waiting['zh-CN'])}</span>
              <StreamSkeleton />
            </>
          )}
        </div>
        {showSource && onViewSource === undefined ? (
          <pre id={sourceId} tabIndex={0} className="jr-stream-source code-block-pre code-block-pre-flush selectable"><code>{code}</code></pre>
        ) : null}
      </div>
    </ViewBoundary>
  )
}

/**
 * 宿主 markdown.codeBlock 协议适配：围栏未闭合（streaming 或 interrupted）期间接管渲染；
 * 调用方在两者皆缺省（已闭合）时走完整卡片路径。
 */
export function JsonRenderStreamCodeBlock({ code, language, chrome, streaming, interrupted }: MarkdownCodeBlockProps): ReactNode {
  return <JsonStreamBlock code={code} language={language} chrome={chrome} streaming={streaming} interrupted={interrupted} />
}
