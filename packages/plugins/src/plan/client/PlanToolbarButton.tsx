/**
 * Composer toolbar active-only Plan mode pill (`COMPOSER_TOOLBAR_SLOT`).
 * Renders null in normal/unarmed state while registering its local toggle command
 * via `useComposerCommand` so host command/shortcut dispatch works at all times.
 * When active (planning / armed / awaiting), renders a compact pill with quick exit affordance.
 * Returns null on non-eligible conversations (subagents / `helmx`-owned) without subscribing.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useCallback, useRef, type ReactNode } from 'react'
import type { ComposerToolbarSlotProps } from '@helmx/protocol/browser'
import { HelmxIcon, StatusLight, resolveLocalizedText } from '@helmx/ui'
import {
  useComposerCommand,
  usePluginContext,
  usePluginLocale,
  type ComposerCommandInvokeMeta,
} from '@helmx/plugin-client'
import { PLAN_COPY } from './copy.ts'
import {
  extractHandoffConversationId,
  isPlanEligibleConversation,
  isStandbyPlanArmed,
  resolvePlanVisualState,
} from './models.ts'
import {
  PLAN_ACTION_HANDOFF,
  PLAN_COMMAND_ID,
  PLAN_HANDOFF_COMMAND_ID,
  PLAN_PLUGIN_ID,
} from './types.ts'
import { usePlanConversationToggle } from './use-plan-toggle.ts'

function PlanToolbarButtonConversation({ conversationId }: { conversationId: number }): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const { effectiveView, docError, pending, toggle } = usePlanConversationToggle(conversationId)
  const handoffPendingRef = useRef(false)

  const handleToggle = (): void => {
    if (!pending) {
      toggle()
    }
  }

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
          if (nextId !== undefined) {
            ctx.openScreen(`conversation:${nextId}`)
          }
        })
        .finally(() => {
          handoffPendingRef.current = false
        })
    },
    [conversationId, ctx],
  )

  useComposerCommand(PLAN_COMMAND_ID, handleToggle)
  useComposerCommand(PLAN_HANDOFF_COMMAND_ID, handleHandoff)

  const visual = resolvePlanVisualState(effectiveView)
  if (visual === 'normal') {
    return null
  }

  const label = visual === 'awaiting' ? t(PLAN_COPY.toolbarAwaiting) : t(PLAN_COPY.toolbarPlanning)
  const baseTitle =
    visual === 'awaiting' ? t(PLAN_COPY.toolbarTitleAwaiting) : t(PLAN_COPY.toolbarTitlePlanning)
  const title = docError ? `${baseTitle} (${docError})` : baseTitle
  const toneClass = visual === 'awaiting' ? 'helmx-toolbar-pill--warn' : 'helmx-toolbar-pill--accent'
  const stateClass = visual === 'awaiting' ? 'plan-toolbar-btn--awaiting' : 'plan-toolbar-btn--planning'

  return (
    <button
      type="button"
      className={`helmx-toolbar-pill ${toneClass} plan-toolbar-btn ${stateClass}`}
      aria-pressed="true"
      aria-busy={pending || undefined}
      aria-label={title}
      title={title}
      disabled={pending}
      data-plan-mode={effectiveView.mode}
      data-plan-awaiting={effectiveView.awaitingApproval ? 'true' : 'false'}
      onClick={toggle}
    >
      {pending ? (
        <HelmxIcon name="loader" size={11} className="spin-slow" />
      ) : (
        <HelmxIcon name="list-tree" size={11.5} />
      )}
      <span className="plan-toolbar-btn-label">{label}</span>
      {visual === 'awaiting' ? (
        <StatusLight tone="blocked" size="sm" decorative />
      ) : null}
      <HelmxIcon name="x" size={11} className="plan-toolbar-btn-close" />
    </button>
  )
}

function PlanToolbarButtonStandby({
  draftMeta,
  setDraftMeta,
  disabled,
}: {
  draftMeta?: Readonly<Record<string, unknown>>
  setDraftMeta: (key: string, value: unknown) => void
  disabled: boolean
}): ReactNode {
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const armed = isStandbyPlanArmed(draftMeta)

  const handleToggle = (): void => {
    if (!disabled) {
      setDraftMeta(PLAN_PLUGIN_ID, armed ? undefined : { mode: 'planning' })
    }
  }

  useComposerCommand(PLAN_COMMAND_ID, handleToggle)

  if (!armed) {
    return null
  }

  const label = t(PLAN_COPY.toolbarPlanning)
  const title = t(PLAN_COPY.toolbarTitleStandbyArmed)

  return (
    <button
      type="button"
      className="helmx-toolbar-pill helmx-toolbar-pill--accent plan-toolbar-btn plan-toolbar-btn--planning"
      aria-pressed="true"
      aria-label={title}
      title={title}
      disabled={disabled}
      data-plan-mode="planning"
      data-plan-awaiting="false"
      onClick={() => setDraftMeta(PLAN_PLUGIN_ID, undefined)}
    >
      <HelmxIcon name="list-tree" size={11.5} />
      <span className="plan-toolbar-btn-label">{label}</span>
      <HelmxIcon name="x" size={11} className="plan-toolbar-btn-close" />
    </button>
  )
}

export function PlanToolbarButton(props: ComposerToolbarSlotProps): ReactNode {
  if (props.conversation !== undefined) {
    if (!isPlanEligibleConversation(props.conversation)) {
      return null
    }
    return <PlanToolbarButtonConversation conversationId={props.conversation.id} />
  }
  if (props.profileId === undefined || props.setDraftMeta === undefined) {
    return null
  }
  return (
    <PlanToolbarButtonStandby
      draftMeta={props.draftMeta}
      setDraftMeta={props.setDraftMeta}
      disabled={props.disabled === true}
    />
  )
}
