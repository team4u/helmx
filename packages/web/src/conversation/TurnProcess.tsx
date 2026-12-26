import { useId, useMemo, useState, type ReactNode } from 'react'
import { TimelineRow } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { ProcessShortcutCommand } from './timeline-model.js'
import type { TurnProcessState, TurnRenderBlock } from './tool-execution-model.js'
import { useProcessDisclosure } from './use-process-disclosure.js'
import { recentConversationActivity } from './conversation-activity-model.js'
import { ConversationActivityFeed } from './ConversationActivityLine.js'

const PROCESS_TITLES = {
  running: 'conv.turn.processRunning', waiting: 'conv.turn.waitingForReport', blocked: 'status.awaitingApproval',
  interrupted: 'conv.turn.stopped', settled: 'conv.turn.process',
} as const
const PREVIEW_LINES = 4

interface TurnProcessProps {
  records: readonly TurnRenderBlock[]
  state: TurnProcessState
  elapsed?: string
  shortcut?: ProcessShortcutCommand
  onInspect?: () => void
  children: (open: boolean) => ReactNode
}

export function TurnProcess({ records, state, elapsed, shortcut, onInspect, children }: TurnProcessProps) {
  const { t } = useWebLocale()
  const bodyId = useId()
  const { open, toggle } = useProcessDisclosure(false, shortcut)
  // Keep the height the reader has seen. Reopening history starts with a single disclosure.
  const live = state === 'running' || state === 'blocked' || state === 'waiting'
  const [reserved, reserve] = useState(0)
  const show = live || reserved > 0
  const activity = useMemo(() => show ? recentConversationActivity(records, PREVIEW_LINES) : undefined, [records, show])
  if (live && activity && reserved < activity.rows.length) reserve(activity.rows.length)
  if (records.length === 0) return null
  const count = activity?.count ?? 0
  const summary = state === 'running' ? activity?.phase : undefined
  return (
    <div className="msg-ai-process">
      <TimelineRow
        data-process-toggle="shell"
        title={t(PROCESS_TITLES[state])}
        summary={!open ? summary : undefined}
        trailing={show ? elapsed : undefined}
        status={!open && count ? <span className="conv-activity-count tabular-nums">{t('conv.turn.toolCount', { count })}</span> : undefined}
        preview={activity && reserved > 0 ? <ConversationActivityFeed rows={activity.rows} reserved={reserved} /> : undefined}
        disclosure={{
          open, controls: bodyId, label: t(open ? 'conv.turn.processCollapse' : 'conv.turn.processExpand'),
          onToggle: () => {
            if (!open) onInspect?.()
            toggle()
          },
        }}
      />
      <div id={bodyId} hidden={!open} className="msg-ai-process-body">{children(open)}</div>
    </div>
  )
}
