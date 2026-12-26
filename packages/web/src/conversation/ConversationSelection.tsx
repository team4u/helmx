import { useCallback, useMemo, useState } from 'react'
import { CONVERSATION_SELECTION_SLOT, type ConversationSelectionSlotProps, type DraftScope } from '@helmx/protocol/browser'
import { PluginSlot } from '@helmx/plugin-client'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuTrigger,
  IconButton, SelectionAskBar, type SelectionAskAction, type UseSelectionAskResult,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { composerGroupLabels, readComposerGroups, sameComposerGroups } from './composer-groups.js'
import { useConversationVisibility } from './conversation-visibility-context.js'

type Action = Pick<SelectionAskAction, 'id' | 'label' | 'icon' | 'onSelect'>
type Source = { conversationId: number; text: string; isSplit: boolean; entryId?: number }
type Bar = Pick<UseSelectionAskResult, 'placement' | 'anchorRect' | 'clear'> & {
  onAskSelection?: () => void
  onNavigate?: () => void
}

function SelectionHost({ source, bar, draftGroups }: { source: Source; bar?: Bar; draftGroups?: readonly DraftScope[] }) {
  const { locale, t } = useWebLocale()
  const store = useHelmxExternalStore()
  const mobile = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const [groups, setGroups] = useState<readonly (readonly Action[])[]>([])
  const registerActions = useCallback((actions: readonly Action[]) => {
    setGroups(current => [...current, actions])
    return () => setGroups(current => current.filter(group => group !== actions))
  }, [])
  // Client modules can finish loading in any order. Preserve the order within each contribution.
  const actions = useMemo(() => groups.toSorted((a, b) => (a[0]?.id ?? '').localeCompare(b[0]?.id ?? '')).flat(), [groups])
  // The range may disappear or move when a dialog takes focus. A draft already has an earlier snapshot.
  const { conversationId, text, entryId } = source
  const original = useMemo(() => draftGroups ?? (text ? readComposerGroups(store, conversationId).groups : []),
    [draftGroups, store, conversationId, text, entryId])
  const [selected, setSelected] = useState<{ source: Source; groups: readonly DraftScope[] }>()
  const select = (action: Action) => {
    setSelected({ source, groups: original })
    bar?.clear(true)
    action.onSelect()
  }
  const dismiss = useStableCallback((navigate = false) => {
    setSelected(undefined)
    if (navigate) bar?.onNavigate?.()
  })
  const sourceIssue = useHelmxSelector(() => {
    if (!selected) return
    const current = readComposerGroups(store, conversationId).groups
    if (!sameComposerGroups(selected.groups, current)) {
      const label = (groups: readonly DraftScope[]) => composerGroupLabels(store, groups) || t('composer.send.ungrouped')
      const from = label(selected.groups), to = label(current)
      return locale === 'zh-CN' ? `会话归属已从「${from}」变为「${to}」。请返回原会话核对后再操作。`
        : `This conversation moved from “${from}” to “${to}”. Review the source conversation before continuing.`
    }
    if (current.length > 1) return locale === 'zh-CN' ? '无法确定唯一的会话归属。' : 'This conversation belongs to multiple groups.'
  }, () => undefined)
  const label = locale === 'zh-CN' ? '草稿操作' : 'Draft actions'
  const current = selected?.source ?? source
  if (!current.text) return null
  const expectedScope = (selected?.groups ?? original)[0] ?? null
  return <>
    <PluginSlot ownerPluginId="builtin:conversation" name={CONVERSATION_SELECTION_SLOT} className="conversation-header-slot" inline
      conversationId={current.conversationId} slotProps={{ ...current, expectedScope, sourceIssue, mobile, dismiss, registerActions } satisfies ConversationSelectionSlotProps} />
    {bar ? <SelectionAskBar open={!!source.text} selectionText={source.text} anchorRect={bar.anchorRect}
      placement={bar.placement} locale={locale} onAskSelection={bar.onAskSelection} onDismiss={() => bar.clear(true)}
      showActionLabels actions={actions.map(action => ({ ...action, onSelect: () => select(action) }))} /> : actions.length > 0 && <DropdownMenu>
      <DropdownMenuTrigger asChild><IconButton size="sm" icon="git-branch" label={label} /></DropdownMenuTrigger>
      <DropdownMenuPortal>
        <DropdownMenuContent side="top" align="start" aria-label={label}>
          {actions.map(action => <DropdownMenuItem key={action.id} icon={action.icon} onSelect={() => select(action)}>{action.label}</DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenu>}
  </>
}

export function ConversationSelection({ conversationId, isSplit, text, draftGroups }: Omit<Source, 'entryId'> & { draftGroups?: readonly DraftScope[] }) {
  const visibility = useConversationVisibility()
  if (!text.trim() || visibility?.staged === false) return null
  return <SelectionHost key={conversationId} draftGroups={draftGroups} source={{ conversationId, isSplit, text: text.trim() }} />
}

export function ConversationSelectionBar({ conversationId, text, isSplit, entryId, ...bar }: Source & Bar) {
  return <SelectionHost key={conversationId} source={{ conversationId, text, isSplit, entryId }} bar={bar} />
}
