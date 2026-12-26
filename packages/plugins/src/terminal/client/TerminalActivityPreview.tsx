import { useEffect, useState } from 'react'
import type { ScreenActivityPreviewProps } from '@helmx/protocol/browser'
import { EmptyState, LoadingState, StatusLight } from '@helmx/ui'
import { useConversation, usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import { useTerminalList, useWorkbenchSelection } from './live-docs.ts'
import { formatErrorMessage, resolveTerminalStatusPresentation, type TerminalListItem } from './types.ts'
import './terminal.css'

export function TerminalActivityPreview({ surface, params }: ScreenActivityPreviewProps) {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const { terminals, rawSessions } = useTerminalList()
  const conversationId = surface === 'workbench' ? ctx.conversationId : undefined
  const { summary } = useConversation(conversationId, { includeDetail: false, includeLive: false })
  const { activeTerminal } = useWorkbenchSelection(terminals, conversationId, summary?.nodeId ?? 'local', summary?.cwd ?? '', params)
  const terminal = surface === 'workbench' ? activeTerminal : terminals.find(item => item.id === params?.['id'])
  if (!terminal) {
    if (rawSessions === undefined) return <LoadingState iconSize={13} />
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
