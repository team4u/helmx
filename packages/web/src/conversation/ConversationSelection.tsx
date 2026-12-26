import { useCallback, useMemo, useState } from 'react'
import { CONVERSATION_SELECTION_SLOT, type ConversationSelectionSlotProps } from '@helmx/protocol/browser'
import { PluginSlot } from '@helmx/plugin-client'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuTrigger,
  IconButton, SelectionAskBar, type SelectionAskAction, type UseSelectionAskResult,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { useConversationVisibility } from './conversation-visibility-context.js'

type Action = Pick<SelectionAskAction, 'id' | 'label' | 'icon' | 'onSelect'>
type Source = { conversationId: number; text: string; isSplit: boolean; entryId?: number }
type Bar = Pick<UseSelectionAskResult, 'placement' | 'anchorRect' | 'clear'> & {
  onAskSelection?: () => void
  onNavigate?: () => void
}

function SelectionHost({ source, bar }: { source: Source; bar?: Bar }) {
  const { locale } = useWebLocale()
  const mobile = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const [groups, setGroups] = useState<readonly (readonly Action[])[]>([])
  const registerActions = useCallback((actions: readonly Action[]) => {
    setGroups(current => [...current, actions])
    return () => setGroups(current => current.filter(group => group !== actions))
  }, [])
  // Client modules can finish loading in any order. Preserve the order within each contribution.
  const actions = useMemo(() => groups.toSorted((a, b) => (a[0]?.id ?? '').localeCompare(b[0]?.id ?? '')).flat(), [groups])
  const [selected, setSelected] = useState<Source>()
  const dismiss = useStableCallback(() => {
    setSelected(undefined)
    bar?.onNavigate?.()
  })
  const label = locale === 'zh-CN' ? '草稿操作' : 'Draft actions'
  // Keep the contributing component alive when focus moves to its dialog and the native range collapses.
  const current = source.text ? source : selected
  if (!current) return null
  return <>
    <PluginSlot ownerPluginId="builtin:conversation" name={CONVERSATION_SELECTION_SLOT} className="conversation-header-slot" inline
      conversationId={current.conversationId} slotProps={{ ...current, mobile, dismiss, registerActions } satisfies ConversationSelectionSlotProps} />
    {bar ? <SelectionAskBar open={!!source.text} selectionText={source.text} anchorRect={bar.anchorRect}
      placement={bar.placement} locale={locale} onAskSelection={bar.onAskSelection} onDismiss={() => bar.clear(true)}
      showActionLabels actions={actions.map(action => ({ ...action, onSelect: () => {
        setSelected(source)
        bar.clear(true)
        action.onSelect()
      } }))} /> : actions.length > 0 && <DropdownMenu>
      <DropdownMenuTrigger asChild><IconButton size="sm" icon="git-branch" label={label} /></DropdownMenuTrigger>
      <DropdownMenuPortal>
        <DropdownMenuContent side="top" align="start" aria-label={label}>
          {actions.map(action => <DropdownMenuItem key={action.id} icon={action.icon} onSelect={action.onSelect}>{action.label}</DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenu>}
  </>
}

export function ConversationSelection({ conversationId, isSplit, text }: Omit<Source, 'entryId'>) {
  const visibility = useConversationVisibility()
  if (!text.trim() || visibility?.staged === false) return null
  return <SelectionHost key={conversationId} source={{ conversationId, isSplit, text: text.trim() }} />
}

export function ConversationSelectionBar({ conversationId, text, isSplit, entryId, ...bar }: Source & Bar) {
  return <SelectionHost key={conversationId} source={{ conversationId, text, isSplit, entryId }} bar={bar} />
}
