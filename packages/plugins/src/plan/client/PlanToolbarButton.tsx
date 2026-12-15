/**
 * Composer toolbar active-only Plan mode pill (`COMPOSER_TOOLBAR_SLOT`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useRef, type ReactNode } from 'react'
import type { ComposerToolbarSlotProps } from '@helmx/protocol/browser'
import { HelmxIcon, StatusLight, resolveLocalizedText } from '@helmx/ui'
import { useComposerCommand, usePluginContext, usePluginLocale, type ComposerCommandInvokeMeta } from '@helmx/plugin-client'
import { PLAN_COPY } from './copy.ts'
import { extractHandoffConversationId, isPlanEligibleConversation, isStandbyPlanArmed, resolvePlanVisualState } from './models.ts'
import { PLAN_ACTION_HANDOFF, PLAN_COMMAND_ID, PLAN_HANDOFF_COMMAND_ID, PLAN_PLUGIN_ID, type PlanMode } from './types.ts'
import { usePlanConversationToggle } from './use-plan-toggle.ts'

function PlanToolbarPill({
  mode, awaiting, label, title, pending, disabled, onClick,
}: {
  mode: PlanMode; awaiting: boolean; label: string; title: string; pending?: boolean; disabled?: boolean; onClick: () => void
}): ReactNode {
  return (
    <button
      type="button"
      className={`helmx-toolbar-pill ${awaiting ? 'helmx-toolbar-pill--warn' : 'helmx-toolbar-pill--accent'} plan-toolbar-btn ${awaiting ? 'plan-toolbar-btn--awaiting' : 'plan-toolbar-btn--planning'}`}
      aria-pressed="true" aria-busy={pending || undefined} aria-label={title} title={title}
      disabled={disabled || pending} data-plan-mode={mode} data-plan-awaiting={awaiting ? 'true' : 'false'} onClick={onClick}
    >
      {pending ? <HelmxIcon name="loader" size={11} className="spin-slow" /> : <HelmxIcon name="list-tree" size={11.5} />}
      <span className="plan-toolbar-btn-label">{label}</span>
      {awaiting ? <StatusLight tone="blocked" size="sm" decorative /> : null}
      <HelmxIcon name="x" size={11} className="plan-toolbar-btn-close" />
    </button>
  )
}

function PlanToolbarButtonConversation({ conversationId }: { conversationId: number }): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const { effectiveView, docError, pending, toggle } = usePlanConversationToggle(conversationId)
  const handoffPendingRef = useRef(false)

  const handleHandoff = useCallback(
    (meta?: ComposerCommandInvokeMeta): boolean | Promise<void> | void => {
      const args = meta?.args?.trim() ?? ''
      if (args === '') return false
      if (handoffPendingRef.current) return
      handoffPendingRef.current = true
      return ctx
        .callAction(PLAN_ACTION_HANDOFF, { conversationId, args }, { conversationId })
        .then((res) => {
          const nextId = extractHandoffConversationId(res)
          if (nextId !== undefined) ctx.openScreen(`conversation:${nextId}`)
        })
        .finally(() => { handoffPendingRef.current = false })
    },
    [conversationId, ctx],
  )

  useComposerCommand(PLAN_COMMAND_ID, () => { if (!pending) toggle() })
  useComposerCommand(PLAN_HANDOFF_COMMAND_ID, handleHandoff)

  const visual = resolvePlanVisualState(effectiveView)
  if (visual === 'normal') return null

  const awaiting = visual === 'awaiting'
  const baseTitle = t(awaiting ? PLAN_COPY.toolbarTitleAwaiting : PLAN_COPY.toolbarTitlePlanning)
  return (
    <PlanToolbarPill
      mode={effectiveView.mode} awaiting={effectiveView.awaitingApproval}
      label={t(awaiting ? PLAN_COPY.toolbarAwaiting : PLAN_COPY.toolbarPlanning)}
      title={docError ? `${baseTitle} (${docError})` : baseTitle} pending={pending} onClick={toggle}
    />
  )
}

function PlanToolbarButtonStandby({ draftMeta, setDraftMeta, disabled }: {
  draftMeta?: Readonly<Record<string, unknown>>; setDraftMeta: (key: string, value: unknown) => void; disabled: boolean
}): ReactNode {
  const locale = usePluginLocale()
  const armed = isStandbyPlanArmed(draftMeta)
  useComposerCommand(PLAN_COMMAND_ID, () => { if (!disabled) setDraftMeta(PLAN_PLUGIN_ID, armed ? undefined : { mode: 'planning' }) })
  if (!armed) return null
  return (
    <PlanToolbarPill
      mode="planning" awaiting={false}
      label={resolveLocalizedText(PLAN_COPY.toolbarPlanning, locale)}
      title={resolveLocalizedText(PLAN_COPY.toolbarTitleStandbyArmed, locale)}
      disabled={disabled} onClick={() => setDraftMeta(PLAN_PLUGIN_ID, undefined)}
    />
  )
}

export function PlanToolbarButton(props: ComposerToolbarSlotProps): ReactNode {
  if (props.conversation !== undefined) {
    return isPlanEligibleConversation(props.conversation) ? <PlanToolbarButtonConversation conversationId={props.conversation.id} /> : null
  }
  if (props.profileId === undefined || props.setDraftMeta === undefined) return null
  return <PlanToolbarButtonStandby draftMeta={props.draftMeta} setDraftMeta={props.setDraftMeta} disabled={props.disabled === true} />
}
