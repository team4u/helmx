import type { DispatchList as Ledger } from './dispatch-actions.js'

export type WorkPhase = 'active' | 'waiting' | 'blocked' | 'review' | 'paused' | 'completed' | 'cancelled' | 'uncertain'
export type WorkView = {
  workId: string; revision: number; sourceConversationId: number; targetConversationId: number
  ownerConversationId?: number; local?: true; parentWorkId?: string; title: string; summary: string; phase: WorkPhase
  next: 'worker' | 'owner' | 'user' | 'event' | 'none'; updatedAt: number; scope?: { pluginId: string; id: string }
  ask?: { conversationId: number; askId: string }; runIds?: string[]; reportId?: string; delivery?: 'pending' | 'delivered' | 'stored'
}

type Row = Ledger['dispatches'][number]
type Report = Row['reports'][number] & {
  revision: number; evidence?: { conversationId: number; entryId?: number; artifactId?: string; runId?: string }[]
}
export type DispatchList = { total: number; dispatches: (Omit<Row, 'reports'> & {
  revision: number; phase?: WorkPhase; ownerConversationId?: number; local?: true; parentWorkId?: string
  changes?: { revision: number; actor?: number; text: string; createdAt: number }[]
  decision?: { actor: number; reportId: string; revision: number; at: number; reason: string }
  reports: Report[]
})[] }
