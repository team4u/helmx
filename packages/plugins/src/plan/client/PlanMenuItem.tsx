/**
 * Unified composer `+` menu item for builtin:plan (`COMPOSER_MENU_SLOT`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import type { ReactNode } from 'react'
import type { ComposerMenuSlotProps } from '@helmx/protocol/browser'
import { DropdownMenuItem, HelmxIcon, Kbd, formatShortcutDisplay, resolveLocalizedText } from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import { PLAN_COPY } from './copy.ts'
import { isPlanEligibleConversation, isStandbyPlanArmed } from './models.ts'
import { PLAN_PLUGIN_ID, type PlanMode } from './types.ts'
import { usePlanConversationToggle } from './use-plan-toggle.ts'

function PlanMenuItemView({ mode, awaiting, pending, disabled, onSelect }: {
  mode: PlanMode; awaiting: boolean; pending?: boolean; disabled: boolean; onSelect: () => void
}): ReactNode {
  const locale = usePluginLocale()
  const active = mode === 'planning'
  return (
    <DropdownMenuItem
      className={`plan-menu-item${active ? ' plan-menu-item--active' : ''}`}
      icon={pending ? <HelmxIcon name="loader" size={14} className="spin-slow" /> : 'list-tree'}
      shortcut={<Kbd size="sm" desktopOnly>{formatShortcutDisplay('Ctrl+.')}</Kbd>}
      checked={active} disabled={disabled || pending}
      data-plan-mode={mode} data-plan-awaiting={awaiting ? 'true' : 'false'} onSelect={onSelect}
    >
      {resolveLocalizedText(PLAN_COPY.menuLabel, locale)}
    </DropdownMenuItem>
  )
}

function PlanMenuItemConversation({ conversationId, disabled, onCloseMenu }: { conversationId: number; disabled: boolean; onCloseMenu?: () => void }): ReactNode {
  const { effectiveView, pending, toggle } = usePlanConversationToggle(conversationId)
  return (
    <PlanMenuItemView
      mode={effectiveView.mode} awaiting={effectiveView.awaitingApproval} pending={pending} disabled={disabled}
      onSelect={() => { toggle(); onCloseMenu?.() }}
    />
  )
}

function PlanMenuItemStandby({ draftMeta, setDraftMeta, disabled, onCloseMenu }: {
  draftMeta?: Readonly<Record<string, unknown>>; setDraftMeta: (key: string, value: unknown) => void; disabled: boolean; onCloseMenu?: () => void
}): ReactNode {
  const armed = isStandbyPlanArmed(draftMeta)
  return (
    <PlanMenuItemView
      mode={armed ? 'planning' : 'normal'} awaiting={false} disabled={disabled}
      onSelect={() => { setDraftMeta(PLAN_PLUGIN_ID, armed ? undefined : { mode: 'planning' }); onCloseMenu?.() }}
    />
  )
}

export function PlanMenuItem(props: ComposerMenuSlotProps): ReactNode {
  if (props.conversation !== undefined) {
    return isPlanEligibleConversation(props.conversation) ? (
      <PlanMenuItemConversation conversationId={props.conversation.id} disabled={props.disabled === true} onCloseMenu={props.onCloseMenu} />
    ) : null
  }
  if (props.profileId === undefined || props.setDraftMeta === undefined) return null
  return <PlanMenuItemStandby draftMeta={props.draftMeta} setDraftMeta={props.setDraftMeta} disabled={props.disabled === true} onCloseMenu={props.onCloseMenu} />
}
