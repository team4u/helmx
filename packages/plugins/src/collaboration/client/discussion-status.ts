import type { ConversationAttention } from '@helmx/plugin-client'
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { useText } from './model.ts'

// The host owns the tree state. The summary only supplies text for the visible root run.
export function discussionStatus(facts: ConversationAttention | undefined | null, peer: ConversationSummary, t: ReturnType<typeof useText>) {
  if (facts?.hasError) return { label: t('Error', '出错'), tone: 'err', light: 'failed', progress: peer.status === 'error' ? peer.lastError : undefined } as const
  if (facts?.hasWaiting) return { label: t('Waiting for input', '等待处理'), tone: 'warn', light: 'blocked' } as const
  if (facts?.hasRunning) {
    const root = peer.status === 'working'
    return { label: t('Working', '进行中'), tone: 'accent', light: root ? 'working' : 'background',
      progress: root && !peer.quiet && peer.doing !== 'thinking...' ? peer.doing : undefined } as const
  }
  if (facts?.hasUnread) return { label: peer.unread ? t('Unread completion', '未读完成') : t('Unread child result', '子会话未读'), tone: 'ok', light: 'done' } as const
}
