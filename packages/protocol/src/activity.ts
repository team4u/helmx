/** Process-private Hub activity heartbeat contract between running Hub and launcher update gate. */
export interface HubActivityCounts {
  activeConversations: number
  activeCompactions: number
  queuedConversations: number
  settlingConversations: number
}

export interface HubActivityFile {
  schema: 1
  launchId: string | null
  pid: number
  ppid: number
  port: number
  startTime: number | null
  updatedAt: number
  counts: HubActivityCounts
}

export const HUB_ACTIVITY_FILENAME = 'hub-activity.json'

export function isHubActivityBusy(counts: HubActivityCounts): boolean {
  return counts.activeConversations > 0 || counts.activeCompactions > 0 || counts.queuedConversations > 0 || counts.settlingConversations > 0
}
