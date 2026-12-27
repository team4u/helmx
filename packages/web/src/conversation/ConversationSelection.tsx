import { useCallback, useEffect, useMemo, useState } from 'react'
import { selectionReference, selectionSizeIssue, CONVERSATION_SELECTION_SLOT, type ContextReference, type ConversationSelectionSlotProps, type DraftScope } from '@helmx/protocol/browser'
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
type Source = { conversationId: number; text: string; isSplit: boolean; entryId?: number; quotes: readonly ContextReference[] }
type Bar = Pick<UseSelectionAskResult, 'placement' | 'anchorRect' | 'clear'> & {
  onAskSelection?: () => void
  onNavigate?: () => void
}

type SelectionProps = { source: Source; bar?: Bar; draftGroups?: readonly DraftScope[] }
type Snapshot = { id: number; actionId: string; source: Source; groups: readonly DraftScope[] }

function SelectionHost({ source, bar, draftGroups }: SelectionProps) {
  // Keep the selected plugin instance alive while its preview is suspended.
  const [{ next, open }, setSessions] = useState<{ next: number; open: Snapshot[] }>({ next: 0, open: [] })
  const dismiss = (id: number) => setSessions(state => ({ ...state, open: state.open.filter(item => item.id !== id) }))
  const freeze = (actionId: string, groups: readonly DraftScope[]) => setSessions(state => ({
    next: state.next + 1, open: [...state.open, { id: state.next, actionId, source, groups }],
  }))
  const instances = open.map(item => <SelectionInstance key={item.id} source={item.source} bar={bar}
    draftGroups={item.groups} actionId={item.actionId} onDismiss={() => dismiss(item.id)} />)
  if (source.text || (bar && source.quotes[0]?.quote?.text)) instances.push(<SelectionInstance key={next} source={source} bar={bar} draftGroups={draftGroups} onSelect={freeze} />)
  return instances
}

function SelectionInstance({ source, bar, draftGroups, actionId, onSelect, onDismiss }: SelectionProps & {
  actionId?: string
  onSelect?: (actionId: string, groups: readonly DraftScope[]) => void
  onDismiss?: () => void
}) {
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
  const { conversationId, entryId } = source
  const text = source.text || source.quotes[0]?.quote?.text
  const original = useMemo(() => draftGroups ?? (text ? readComposerGroups(store, conversationId).groups : []),
    [draftGroups, store, conversationId, text, entryId])
  const select = (action: Action) => {
    onSelect?.(action.id, original)
    bar?.clear(true)
    action.onSelect()
  }
  const dismiss = useStableCallback((navigate = false) => {
    onDismiss?.()
    if (navigate) bar?.onNavigate?.()
  })
  useEffect(() => {
    if (actionId && !actions.some(action => action.id === actionId)) dismiss()
  }, [actionId, actions, dismiss])
  const sourceIssue = useHelmxSelector(() => {
    if (!onDismiss) return
    const current = readComposerGroups(store, conversationId).groups
    if (!sameComposerGroups(original, current)) {
      const label = (groups: readonly DraftScope[]) => composerGroupLabels(store, groups) || t('composer.send.ungrouped')
      const from = label(original), to = label(current)
      return locale === 'zh-CN' ? `会话归属已从「${from}」变为「${to}」。请返回原会话核对后再操作。`
        : `This conversation moved from “${from}” to “${to}”. Review the source conversation before continuing.`
    }
    if (current.length > 1) return locale === 'zh-CN' ? '无法确定唯一的会话归属。' : 'This conversation belongs to multiple groups.'
  }, () => undefined)
  const label = locale === 'zh-CN' ? '草稿操作' : 'Draft actions'
  const expectedScope = original[0] ?? null
  return <>
    <PluginSlot ownerPluginId="builtin:conversation" name={CONVERSATION_SELECTION_SLOT} className="conversation-header-slot" inline
      conversationId={conversationId} slotProps={{ ...source, expectedScope, sourceIssue, mobile, dismiss, registerActions } satisfies ConversationSelectionSlotProps} />
    {!onSelect ? null : bar ? <SelectionAskBar open={!!text} selectionText={text ?? ''} anchorRect={bar.anchorRect}
      issue={source.quotes[0] && selectionSizeIssue(source.quotes[0], locale)} placement={bar.placement} locale={locale} onAskSelection={bar.onAskSelection} onDismiss={() => bar.clear(true)}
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

export function ConversationSelection({ conversationId, isSplit, text, references, draftGroups }: Omit<Source, 'entryId' | 'quotes'> & { references?: readonly ContextReference[]; draftGroups?: readonly DraftScope[] }) {
  const visibility = useConversationVisibility()
  return <SelectionHost key={conversationId} draftGroups={draftGroups} source={{ conversationId, isSplit, quotes: references?.filter(ref => ref.quote) ?? [], text: visibility?.staged === false || !text.trim() ? '' : text }} />
}

export function ConversationSelectionBar({ conversationId, text, isSplit, entryId, author, selection, ...bar }: Omit<Source, 'quotes'> & Bar & {
  selection?: ContextReference
  author?: 'user' | 'assistant'
}) {
  const zh = useWebLocale().locale === 'zh-CN'
  const label = author === 'assistant' ? (zh ? 'AI 回答' : 'AI reply')
    : author === 'user' ? (zh ? '我的消息' : 'My message') : (zh ? '会话' : 'Conversation')
  const target = `conversation:${conversationId}${entryId ? `?entry=${entryId}` : ''}`
  const quote = selection ?? selectionReference(text, { id: target, label: `${label} · #${conversationId}`, target })
  return <SelectionHost key={conversationId} source={{ conversationId, text: '', isSplit, entryId, quotes: [quote] }} bar={bar} />
}
