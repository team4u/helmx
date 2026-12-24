import { useEffect, useState } from 'react'
import type { ScreenActivityPreviewProps } from '@helmx/protocol/browser'
import { EmptyState, LoadingState, StatusLight } from '@helmx/ui'
import { useConversation, useHostNodes, usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import { resolveTerminalWorkbenchSelection, useTerminalLiveDocs, useTerminalList, useWorkbenchSelectedTerminal } from './live-docs.ts'
import { formatErrorMessage, resolveTerminalStatusPresentation, type TerminalListItem, type TerminalRuntimeDetail } from './types.ts'
import './terminal.css'

const EMPTY_RUNTIME: ReadonlyMap<string, TerminalRuntimeDetail> = new Map()

export function TerminalActivityPreview({ surface, params }: ScreenActivityPreviewProps) {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const nodes = useHostNodes()
  const docs = useTerminalLiveDocs()
  const terminals = useTerminalList(docs, nodes, EMPTY_RUNTIME)
  const conversationId = surface === 'workbench' ? ctx.conversationId : undefined
  const { summary } = useConversation(conversationId, { includeDetail: false, includeLive: false })
  const [selectedId] = useWorkbenchSelectedTerminal(conversationId)
  const terminal = surface === 'workbench'
    ? resolveTerminalWorkbenchSelection(terminals, conversationId, summary?.nodeId ?? 'local', summary?.cwd ?? '', selectedId, params).activeTerminal
    : terminals.find((item) => item.id === params?.['id'])
  if (!terminal) {
    if (docs.rawSessions === undefined) return <LoadingState iconSize={13} />
    return <EmptyState compact title={locale === 'zh-CN' ? '终端不可用' : 'Terminal unavailable'} />
  }
  return <TerminalTail key={`${terminal.id}:${terminal.generation}`} terminal={terminal} />
}

function TerminalTail({ terminal }: { terminal: TerminalListItem }) {
  const { fetchRoute } = usePluginContext()
  const locale = usePluginLocale()
  const status = resolveTerminalStatusPresentation(terminal, locale)
  const [text, setText] = useState<string>()
  const [error, setError] = useState<string>()
  const { id, processState } = terminal
  useEffect(() => {
    const controller = new AbortController()
    setError(undefined)
    void (async () => {
      const response = await fetchRoute(`/terminals/${encodeURIComponent(id)}/preview`, { signal: controller.signal })
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
      let buffer = ''
      try {
        while (!controller.signal.aborted) {
          const chunk = await reader.read()
          if (controller.signal.aborted) return
          if (chunk.done) throw new Error(locale === 'zh-CN' ? '预览连接已关闭' : 'Preview stream closed')
          buffer += chunk.value
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          const last = lines.at(-1)
          if (last) {
            const frame = JSON.parse(last) as { text?: unknown }
            if (typeof frame.text !== 'string') throw new Error(locale === 'zh-CN' ? '预览输出无效' : 'Invalid preview output')
            setText(frame.text)
          }
        }
      } finally {
        void reader.cancel().catch(() => undefined)
        reader.releaseLock()
      }
    })().catch((reason: unknown) => { if (!controller.signal.aborted) setError(formatErrorMessage(reason)) })
    return () => controller.abort()
  }, [fetchRoute, id, locale, processState])
  return <div className="term-activity-preview">
    <div className="term-activity-preview-status">
      <span className="truncate" title={status.tooltip}>{status.badgeLabel}</span>
      {status.tone && <StatusLight tone={status.tone} size="sm" decorative />}
    </div>
    {text ? <pre aria-label={locale === 'zh-CN' ? '最近终端输出' : 'Latest terminal output'}>{text}</pre> : null}
    {error ? <p>{error}</p> : text === undefined ? <LoadingState iconSize={13} /> : !text && <p>{locale === 'zh-CN' ? '暂无输出' : 'No output yet'}</p>}
  </div>
}
