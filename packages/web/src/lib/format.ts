export {
  formatBytes,
  formatDurationMs,
  formatOffsetMs,
  formatStopwatchMs,
  resolveConversationTiming,
} from '@helmx/ui'
export type { ConversationTimingInput, ConversationTimingSnapshot } from '@helmx/ui'

const pad2 = (n: number) => String(n).padStart(2, '0')
const validDate = (ms: number | undefined): Date | null => {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return null
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? null : d
}

export function formatTokens(count: number): string {
  if (count < 1000) return String(count)
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  return `${Math.round(count / 1_000_000)}M`
}

export function formatMessageTime(ms: number | undefined, nowOrOptions?: number | { now?: number }): string {
  const d = validDate(ms)
  if (!d) return ''
  const now = new Date(typeof nowOrOptions === 'number' ? nowOrOptions : (nowOrOptions?.now ?? Date.now()))
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
    ? hm
    : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`
}

export function formatFullTimestamp(ms: number | undefined, options?: { placeholder?: string }): string {
  const d = validDate(ms)
  if (!d) return options?.placeholder ?? ''
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

export function summarizeSingleLine(text: string | undefined | null, maxChars = 120): string {
  const line = (text ?? '').replace(/\s+/g, ' ').trim()
  if (!line) return ''
  const chars = Array.from(line)
  return chars.length <= maxChars ? line : `${chars.slice(0, Math.max(0, maxChars - 1)).join('').trimEnd()}…`
}
