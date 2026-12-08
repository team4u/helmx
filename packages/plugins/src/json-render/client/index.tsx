/**
 * builtin:json-render client component: safe JSON card rendering for ```ui chat code blocks.
 * Invalid/incomplete streamed JSON falls back honestly to source code; actions run through host `usePluginContext`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import './styles.css'
import { ViewBoundary, Callout, CopyButton } from '@helmx/ui'
import { usePluginContext, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import type { MarkdownCodeBlockProps } from '@helmx/protocol/browser'
import { isDegradedNode, normalizeSpec, type NormalizedSpecNode } from './spec-normalize.ts'
import { resolveSpecAction } from './spec-action.ts'
import {
  JSON_RENDER_INVALID_SPEC_TITLE,
  JSON_RENDER_PREVIEW_READONLY_NOTIFY,
  JSON_RENDER_UNKNOWN_REASON,
  JSON_RENDER_VIEW_LABEL,
  jsonRenderActionFailedNotify,
  jsonRenderActionSubmittedNotify,
  jsonRenderInvalidActionNotify,
  jsonRenderOpenFailedNotify,
  jsonRenderSendFailedNotify,
  jsonRenderSentCommandNotify,
  jsonRenderSentToNotify,
} from './copy.ts'
import type { EvalScope } from './evaluator.ts'
import { SpecNodeList, type SpecRenderContext } from './spec-primitives.tsx'

const SUCCEED_CONFIRM_MS = 1_500

function deleteKey(prev: ReadonlySet<string>, key: string): ReadonlySet<string> {
  if (!prev.has(key)) return prev
  const next = new Set(prev)
  next.delete(key)
  return next
}

function StandardCodeBlock({ language, code }: { language: string; code: string }): ReactNode {
  return (
    <div className="code-block-wrap jr-fallback-wrap">
      <div className="code-block-header">
        <span>{language || 'text'}</span>
        <CopyButton text={code} />
      </div>
      <pre className="code-block-pre code-block-pre-flush selectable">
        <code>{code}</code>
      </pre>
    </div>
  )
}

export function JsonRenderCodeBlock({
  language,
  code,
  conversationId,
  chrome = 'standalone',
  readOnlyPreview = false,
}: MarkdownCodeBlockProps): ReactNode {
  const t = usePluginTranslator()
  const parsed = useMemo<{ ok: true; spec: Record<string, unknown> } | { ok: false }>(() => {
    try {
      const value = JSON.parse(code) as unknown
      return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? { ok: true, spec: value as Record<string, unknown> }
        : { ok: false }
    } catch {
      return { ok: false }
    }
  }, [code])

  if (!parsed.ok) {
    return chrome === 'embedded' ? (
      <pre className="code-block-pre code-block-pre-flush selectable jr-embedded-fallback-pre">
        <code>{code}</code>
      </pre>
    ) : (
      <StandardCodeBlock language={language} code={code} />
    )
  }

  return (
    <ViewBoundary label={t(JSON_RENDER_VIEW_LABEL)}>
      <JsonCardView spec={parsed.spec} conversationId={conversationId} chrome={chrome} readOnlyPreview={readOnlyPreview} />
    </ViewBoundary>
  )
}

function JsonCardView({
  spec,
  conversationId,
  chrome,
  readOnlyPreview,
}: {
  spec: Record<string, unknown>
  conversationId?: number
  chrome: 'standalone' | 'embedded'
  readOnlyPreview: boolean
}): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(new Set())
  const [succeededKeys, setSucceededKeys] = useState<ReadonlySet<string>>(new Set())
  const inflightRef = useRef<Set<string>>(new Set())
  const succeedTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const mountedRef = useRef(true)

  const clearSucceedTimer = useCallback((key: string): void => {
    const timer = succeedTimersRef.current.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      succeedTimersRef.current.delete(key)
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    const timers = succeedTimersRef.current
    return () => {
      mountedRef.current = false
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  }, [])

  const runAction = useCallback(
    (rawAction: unknown, scope: EvalScope, pendingKey: string) => {
      if (readOnlyPreview) {
        ctx.notify(t(JSON_RENDER_PREVIEW_READONLY_NOTIFY), 'info')
        return
      }
      if (inflightRef.current.has(pendingKey)) return
      inflightRef.current.add(pendingKey)
      clearSucceedTimer(pendingKey)
      setSucceededKeys((prev) => deleteKey(prev, pendingKey))

      const markSucceeded = (): void => {
        if (!mountedRef.current) return
        setSucceededKeys((prev) => new Set(prev).add(pendingKey))
        succeedTimersRef.current.set(
          pendingKey,
          setTimeout(() => {
            succeedTimersRef.current.delete(pendingKey)
            if (mountedRef.current) setSucceededKeys((prev) => deleteKey(prev, pendingKey))
          }, SUCCEED_CONFIRM_MS),
        )
      }

      let resolved: ReturnType<typeof resolveSpecAction>
      try {
        resolved = resolveSpecAction(rawAction, scope, conversationId, locale)
      } catch (error) {
        inflightRef.current.delete(pendingKey)
        ctx.notify(jsonRenderInvalidActionNotify(error instanceof Error ? error.message : String(error), locale), 'warning')
        return
      }
      if (resolved.kind === 'invalid') {
        inflightRef.current.delete(pendingKey)
        ctx.notify(jsonRenderInvalidActionNotify(resolved.message, locale), 'warning')
        return
      }

      void (async () => {
        try {
          setPendingKeys((prev) => new Set(prev).add(pendingKey))
          if (resolved.kind === 'action') {
            await ctx.callAction(resolved.actionId, resolved.input, {
              pluginId: resolved.pluginId,
              ...(conversationId !== undefined ? { conversationId } : {}),
            })
            if (mountedRef.current) {
              markSucceeded()
              if (conversationId !== undefined) ctx.notify(jsonRenderActionSubmittedNotify(resolved.actionId, locale))
            }
          } else if (resolved.kind === 'open') {
            if (resolved.target.startsWith('artifact:')) ctx.openArtifact(resolved.target.slice('artifact:'.length))
            else if (resolved.split) ctx.openSplitScreen(resolved.target)
            else ctx.openScreen(resolved.target)
            markSucceeded()
          } else {
            await ctx.submitInput(resolved.text, {
              conversationId: resolved.conversationId,
              ...(resolved.whenBusy !== undefined ? { whenBusy: resolved.whenBusy } : {}),
            })
            if (mountedRef.current) {
              markSucceeded()
              ctx.notify(
                resolved.conversationId === conversationId
                  ? jsonRenderSentCommandNotify(resolved.text, locale)
                  : jsonRenderSentToNotify(resolved.conversationId, locale),
              )
            }
          }
        } catch (error) {
          if (mountedRef.current) {
            const msg = error instanceof Error ? error.message : String(error)
            ctx.notify(
              resolved.kind === 'action'
                ? jsonRenderActionFailedNotify(resolved.actionId, msg, locale)
                : resolved.kind === 'send'
                  ? jsonRenderSendFailedNotify(resolved.conversationId, msg, locale)
                  : jsonRenderOpenFailedNotify(msg, locale),
              'error',
            )
          }
        } finally {
          inflightRef.current.delete(pendingKey)
          if (mountedRef.current) setPendingKeys((prev) => deleteKey(prev, pendingKey))
        }
      })()
    },
    [ctx, conversationId, locale, clearSucceedTimer, readOnlyPreview, t],
  )

  const normalized = useMemo(() => normalizeSpec(spec, locale), [spec, locale])
  const isPending = useCallback((key: string) => pendingKeys.has(key), [pendingKeys])
  const isSucceeded = useCallback((key: string) => succeededKeys.has(key), [succeededKeys])

  if (normalized.root === null) return null
  if (isDegradedNode(normalized.root)) {
    const reason =
      typeof normalized.root.props['reason'] === 'string' ? normalized.root.props['reason'] : t(JSON_RENDER_UNKNOWN_REASON)
    return (
      <Callout tone="warn" title={t(JSON_RENDER_INVALID_SPEC_TITLE)}>
        <span>{reason}</span>
      </Callout>
    )
  }

  const renderCtx: SpecRenderContext = {
    scope: { $data: {} },
    locale,
    conversationId,
    pluginId: undefined,
    renderChildren: (children: NormalizedSpecNode[]) => <SpecNodeList nodes={children} ctx={renderCtx} />,
    runAction,
    isPending,
    isSucceeded,
    notify: (message, tone) => ctx.notify(message, tone),
  }

  return (
    <div className={chrome === 'embedded' ? 'jr-card-wrap jr-card-wrap--embedded' : 'jr-card-wrap'}>
      <SpecNodeList nodes={[normalized.root]} ctx={renderCtx} />
    </div>
  )
}
