/**
 * Collapsed message-level ACP tool trace trigger (`CONVERSATION_TURN_AUX_SLOT` /
 * `builtin:conversation/turn-aux`) for `builtin:acp`.
 * Matches settled assistant replies against archived `acp_turns` records and opens
 * `<AcpExecutionDrawer>` on click to inspect tool args, sanitized previews, and usage.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './styles.css'
import { useMemo, useState, type ReactNode } from 'react'
import type { ConversationTurnAuxSlotProps } from '@helmx/protocol/browser'
import { HelmxIcon } from '@helmx/ui'
import { usePluginContext, usePluginLocale, usePluginSessionDoc } from '@helmx/plugin-client'
import { acpInspectExecutionTitle, acpTurnTraceTriggerLabel } from './copy.ts'
import { AcpExecutionDrawer } from './execution-drawer.tsx'
import {
  ACP_TURNS_SESSION_DOC,
  matchAcpTurnForAssistant,
  parseAcpTurnsDoc,
} from './turn-models.ts'

export interface AcpTurnTraceSlotProps extends Partial<ConversationTurnAuxSlotProps> {
  conversationId?: number
  taskId?: number
  assistantTimestamp?: number
  live?: boolean
  /** Render drawer inline without portal (for isolated DOM tests). */
  inlineDrawer?: boolean
}

export function AcpTurnTraceSlot(props: AcpTurnTraceSlotProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const conversationId = props.conversation?.id ?? props.conversationId ?? ctx.conversationId
  const rawTurns = usePluginSessionDoc<unknown>(ACP_TURNS_SESSION_DOC, { conversationId })
  const doc = useMemo(() => parseAcpTurnsDoc(rawTurns), [rawTurns])

  const [open, setOpen] = useState(false)
  const [everOpened, setEverOpened] = useState(false)

  const isLive = props.isLive === true || props.live === true
  const timestamp = props.timestamp ?? props.assistantTimestamp

  const matchedTurn = useMemo(() => {
    if (isLive || doc === null || doc.turns.length === 0) return undefined
    return matchAcpTurnForAssistant(doc.turns, {
      responseId: props.responseId,
      taskId: props.taskId,
      assistantTimestamp: timestamp,
    })
  }, [isLive, doc, props.responseId, props.taskId, timestamp])

  if (matchedTurn === undefined) return null

  const label = acpTurnTraceTriggerLabel(matchedTurn.toolCalls.length, locale)
  const title = acpInspectExecutionTitle(matchedTurn.agentName, locale)

  return (
    <div className="acp-turn-trace-wrap">
      <button
        type="button"
        className="acp-turn-trace-trigger"
        title={title}
        aria-label={`${label} — ${title}`}
        onClick={() => {
          setEverOpened(true)
          setOpen(true)
        }}
      >
        <HelmxIcon name="cpu" size={11} className="acp-turn-trace-icon" />
        <span className="tabular-nums">{label}</span>
        <HelmxIcon name="chevron-right" size={11} className="acp-turn-trace-chevron" />
      </button>
      {everOpened ? (
        <AcpExecutionDrawer
          open={open}
          turn={matchedTurn}
          inline={props.inlineDrawer}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  )
}
