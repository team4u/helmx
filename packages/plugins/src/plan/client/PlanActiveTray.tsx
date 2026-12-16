/**
 * Composer-dock plan tray (`COMPOSER_DOCK_SLOT`) for builtin:plan.
 * Returns null (0px height) in normal mode and on non-eligible conversations.
 * Single quiet line (mode · draft title · open plan) plus an on-demand markdown preview: the enabled-mode
 * indicator and exit live in the composer toolbar pill, so the tray carries no second exit or duplicated row.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { ComposerScopeProps } from '@helmx/protocol/browser'
import { Button, DockTray } from '@helmx/ui'
import { MarkdownView, usePluginContext } from '@helmx/plugin-client'
import { PLAN_COPY } from './copy.ts'
import { isPlanEligibleConversation } from './models.ts'
import { PLAN_PANEL_ID } from './types.ts'
import { usePlanSessionView } from './use-plan-toggle.ts'

const DESKTOP_AUTO_OPEN_MIN_WIDTH = 900

function PlanActiveTrayInner({ conversationId }: { conversationId: number }): ReactNode {
  const ctx = usePluginContext()
  const { t, docState, docView, effectiveView } = usePlanSessionView(conversationId)

  const [expanded, setExpanded] = useState(false)
  const prevConversationIdRef = useRef(conversationId)
  useEffect(() => {
    if (prevConversationIdRef.current === conversationId) return
    prevConversationIdRef.current = conversationId
    setExpanded(false)
  }, [conversationId])

  const settledApprovalRef = useRef<{ conversationId: number; awaitingApproval: boolean } | null>(null)
  useEffect(() => {
    if (docState.status === 'loading' && docView === undefined) return
    const currentAwaiting = effectiveView.awaitingApproval === true
    const prev = settledApprovalRef.current
    settledApprovalRef.current = { conversationId, awaitingApproval: currentAwaiting }
    if (
      prev && prev.conversationId === conversationId && !prev.awaitingApproval && currentAwaiting &&
      typeof window !== 'undefined' && window.innerWidth > DESKTOP_AUTO_OPEN_MIN_WIDTH
    ) {
      ctx.openWorkbench(PLAN_PANEL_ID)
    }
  }, [conversationId, docState.status, docView, effectiveView.awaitingApproval, ctx])

  if (effectiveView.mode !== 'planning' || (!effectiveView.draft && !effectiveView.awaitingApproval)) return null

  const { awaitingApproval, draft } = effectiveView
  const statusTone = awaitingApproval ? 'blocked' : 'working'
  const statusText = t(awaitingApproval ? PLAN_COPY.trayAwaitingStatus : PLAN_COPY.trayPlanningStatus)
  const draftTitle = draft?.title ?? t(PLAN_COPY.trayNoDraftHint)
  const toggleVerb = t(expanded ? PLAN_COPY.trayCollapse : PLAN_COPY.trayExpand)
  // The summary line rides on `count` (always visible) rather than `frontline` (hidden once the tray expands),
  // so the draft title stays readable next to the on-demand preview.
  const summary = `${statusText} · ${draftTitle}`

  return (
    <DockTray
      classPrefix="plan-tray" warn={awaitingApproval} regionLabel={t(PLAN_COPY.trayRegionAria)} expanded={expanded}
      onToggle={() => setExpanded((v) => !v)} toggleLabel={`${statusText} — ${toggleVerb}`} toggleTitle={toggleVerb}
      status={statusTone} statusLabel={statusText} count={summary}
      barAction={
        <Button variant="ghost" size="xs" icon="file-text" className="dock-tray-workbench dock-tray-workbench-btn" title={t(PLAN_COPY.trayOpenPlan)} aria-label={t(PLAN_COPY.trayOpenPlan)} onClick={() => ctx.openWorkbench(PLAN_PANEL_ID)}>
          <span className="dock-tray-action-label">{t(PLAN_COPY.trayOpenPlan)}</span>
        </Button>
      }
    >
      {draft && draft.markdown.trim() !== '' ? <MarkdownView className="plan-tray-preview selectable" text={draft.markdown} conversationId={conversationId} /> : null}
    </DockTray>
  )
}

export function PlanActiveTray(props: Partial<ComposerScopeProps>): ReactNode {
  const ctx = usePluginContext()
  const conversationId = props.conversation?.id ?? ctx.conversationId
  if (conversationId === undefined) return null
  if (props.conversation && !isPlanEligibleConversation(props.conversation)) return null
  return <PlanActiveTrayInner conversationId={conversationId} />
}
