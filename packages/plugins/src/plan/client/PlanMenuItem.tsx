/**
 * Unified composer `+` menu item for builtin:plan (`COMPOSER_MENU_SLOT`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import type { ReactNode } from 'react'
import type { ComposerMenuSlotProps } from '@helmx/protocol/browser'
import { DropdownMenuItem, HelmxIcon, Kbd, formatShortcutDisplay, resolveLocalizedText } from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import { PLAN_COPY } from './copy.ts'
import { isPlanEligibleConversation } from './models.ts'
import { PLAN_PLUGIN_ID, hasPlanModeInputMeta, type PlanSessionView } from './types.ts'
import { usePlanConversationToggle, type PlanConversationToggleState } from './use-plan-toggle.ts'

function PlanMenuItemView({ effectiveView, pending, toggle, disabled, onCloseMenu }:
  Pick<ComposerMenuSlotProps, 'disabled' | 'onCloseMenu'> & Omit<PlanConversationToggleState, 'docError'>
): ReactNode {
  const locale = usePluginLocale()
  const { mode, awaitingApproval } = effectiveView
  const active = mode === 'planning'
  return (
    <DropdownMenuItem
      className={`plan-menu-item${active ? ' plan-menu-item--active' : ''}`}
      icon={pending ? <HelmxIcon name="loader" size={14} className="spin-slow" /> : 'list-tree'}
      shortcut={<Kbd size="sm" desktopOnly>{formatShortcutDisplay('Ctrl+.')}</Kbd>}
      checked={active} disabled={disabled === true || pending}
      data-plan-mode={mode} data-plan-awaiting={awaitingApproval ? 'true' : 'false'}
      onSelect={() => { toggle(); onCloseMenu?.() }}
    >
      {resolveLocalizedText(PLAN_COPY.menuLabel, locale)}
    </DropdownMenuItem>
  )
}

function PlanMenuItemConversation({ id, ...menu }: Pick<ComposerMenuSlotProps, 'disabled' | 'onCloseMenu'> & { id: number }) {
  const state = usePlanConversationToggle(id)
  return <PlanMenuItemView {...menu} {...state} disabled={menu.disabled || !state.canToggle} />
}

export function PlanMenuItem({ conversation, profileId, setDraftMeta, draftMeta, disabled, onCloseMenu }: ComposerMenuSlotProps): ReactNode {
  if (conversation) return isPlanEligibleConversation(conversation)
    ? <PlanMenuItemConversation key={conversation.id} id={conversation.id} disabled={disabled} onCloseMenu={onCloseMenu} /> : null
  if (profileId === undefined || !setDraftMeta) return null
  const armed = hasPlanModeInputMeta(draftMeta)
  const effectiveView: PlanSessionView = { mode: armed ? 'planning' : 'normal', awaitingApproval: false }
  return <PlanMenuItemView effectiveView={effectiveView} pending={false} disabled={disabled} onCloseMenu={onCloseMenu}
    toggle={() => setDraftMeta(PLAN_PLUGIN_ID, armed ? undefined : { mode: 'planning' })} />
}
