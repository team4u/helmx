import { useSharedNowMs } from '@helmx/plugin-client'
import { formatDurationMs, formatStopwatchMs } from '../lib/format.js'
import type { ToolTrace } from './timeline-model.js'

export function ToolElapsed({ tool }: { tool: ToolTrace }) {
  const running = tool.status === 'running' && !tool.isError
  const now = useSharedNowMs(running && tool.startedAt !== undefined)
  if (!running) return formatDurationMs(tool.durationMs)
  if (now === undefined || tool.startedAt === undefined) return null
  return <span className="tabular-nums">{formatStopwatchMs(Math.max(0, now - tool.startedAt))}</span>
}
