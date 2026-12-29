import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { selectionReference, selectionSizeIssue, CONVERSATION_SELECTION_SLOT, type ContextReference, type ConversationSelectionSlotProps, type DraftScope } from '@helmx/protocol/browser'
import { PluginSlot } from '@helmx/plugin-client'
import { SelectionAskBar, type SelectionAskAction, type UseSelectionAskResult } from '@helmx/ui'
import type { RegisterMenuItems } from '../ui/use-conversation-menu-items.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { composerGroupLabels, readComposerGroups, sameComposerGroups, useComposerMembership } from './composer-groups.js'

type Action = Pick<SelectionAskAction, 'id' | 'label' | 'icon' | 'onSelect'>
type Source = { retained?: ConversationSelectionSlotProps['retained']; conversationId: number; text: string; isSplit: boolean; entryId?: number; quotes: readonly ContextReference[] }
type Bar = Pick<UseSelectionAskResult, 'placement' | 'anchorRect' | 'clear'> & {
  onAskSelection?: () => void
  onNavigate?: () => void
}

type SelectionProps = { registerMenuItems?: RegisterMenuItems; source: Source; bar?: Bar; draftGroups?: readonly DraftScope[] }
type Snapshot = { id: number; actionId: string; source: Source; groups: readonly DraftScope[] }

function SelectionHost({ source, bar, draftGroups, registerMenuItems }: SelectionProps) {
  // Keep the selected plugin instance alive while its preview is suspended.
  const [{ next, open }, setSessions] = useState<{ next: number; open: Snapshot[] }>({ next: 0, open: [] })
  const dismiss = (id: number) => setSessions(state => ({ ...state, open: state.open.filter(item => item.id !== id) }))
  const freeze = (actionId: string, groups: readonly DraftScope[]) => setSessions(state => ({
    next: state.next + 1, open: [...state.open, { id: state.next, actionId, source, groups }],
  }))
  const instances = open.map(item => <SelectionInstance key={item.id} source={item.source} bar={bar}
    draftGroups={item.groups} actionId={item.actionId} onDismiss={() => dismiss(item.id)} />)
  if (registerMenuItems || (bar && source.quotes[0]?.quote?.text)) instances.push(<SelectionInstance key={next} registerMenuItems={registerMenuItems} source={source} bar={bar} draftGroups={draftGroups} onSelect={freeze} />)
  return instances
}

function SelectionInstance({ source, bar, draftGroups, registerMenuItems, actionId, onSelect, onDismiss }: SelectionProps & {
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
  const fromSelection = !!bar
  useComposerMembership(conversationId)
  useHelmxSelector(state => state.live.pluginDocs)
  const current = readComposerGroups(store, conversationId)
  const selectionKey = fromSelection && text ? JSON.stringify([conversationId, entryId, text]) : ''
  const [frozen, freeze] = useState<{ key: string; groups: readonly DraftScope[] }>()
  if (selectionKey && current.ready && frozen?.key !== selectionKey) freeze({ key: selectionKey, groups: current.groups })
  const original = draftGroups ?? (selectionKey && frozen?.key === selectionKey ? frozen.groups : current.groups)
  const select = useStableCallback((action: Action) => {
    const live = readComposerGroups(store, conversationId)
    if (!live.ready) return
    onSelect?.(action.id, !bar && !draftGroups ? live.groups : original)
    bar?.clear(true)
    action.onSelect()
  })
  useLayoutEffect(() => {
    if (!registerMenuItems || !actions.length) return
    return registerMenuItems(actions.map(action => ({ ...action, onSelect: () => select(action), disabled: !current.ready })))
  }, [actions, registerMenuItems, select, current.ready])
  const dismiss = useStableCallback((navigate = false) => {
    onDismiss?.()
    if (navigate) bar?.onNavigate?.()
  })
  useEffect(() => {
    if (actionId && !actions.some(action => action.id === actionId)) dismiss()
  }, [actionId, actions, dismiss])
  let sourceIssue: string | undefined
  if (onDismiss) {
    if (!current.ready) sourceIssue = t('shell.scope.loading')
    else if (!sameComposerGroups(original, current.groups)) {
      const label = (groups: readonly DraftScope[]) => composerGroupLabels(store, groups) || t('composer.send.unknownGroup')
      const from = label(original), to = label(current.groups)
      sourceIssue = locale === 'zh-CN' ? `会话归属已从「${from}」变为「${to}」。请返回原会话核对后再操作。`
        : `This conversation moved from “${from}” to “${to}”. Review the source conversation before continuing.`
    } else if (current.groups.length > 1) sourceIssue = locale === 'zh-CN' ? '无法确定唯一的会话归属。' : 'This conversation belongs to multiple groups.'
  }
  const expectedScope = original[0]
  return <>
    {expectedScope && <PluginSlot ownerPluginId="builtin:conversation" name={CONVERSATION_SELECTION_SLOT} className="conversation-header-slot" inline
      conversationId={conversationId} slotProps={{ ...source, surface: bar ? 'selection' : 'draft', expectedScope, sourceIssue, mobile, dismiss, registerActions } satisfies ConversationSelectionSlotProps} />}
    {onSelect && bar && <SelectionAskBar open={!!text} selectionText={text ?? ''} anchorRect={bar.anchorRect}
      issue={source.quotes[0] && selectionSizeIssue(source.quotes[0], locale)} placement={bar.placement} locale={locale} onAskSelection={bar.onAskSelection} onDismiss={() => bar.clear(true)}
      showActionLabels actions={current.ready ? actions.map(action => ({ ...action, onSelect: () => select(action) })) : []} />}
  </>
}

export function ConversationSelection({ conversationId, isSplit, text, references = [], draftGroups, registerMenuItems, hasAttachments, hasModelOverride }: Omit<Source, 'entryId' | 'quotes' | 'retained'> & {
  hasAttachments?: boolean; hasModelOverride?: boolean; references?: readonly ContextReference[]; draftGroups?: readonly DraftScope[]; registerMenuItems?: RegisterMenuItems
}) {
  const quotes = references.filter(ref => ref.quote)
  const retained = { attachments: !!hasAttachments, references: quotes.length !== references.length, model: !!hasModelOverride }
  return <SelectionHost key={conversationId} registerMenuItems={registerMenuItems} draftGroups={draftGroups}
    source={{ conversationId, isSplit, quotes, text, retained }} />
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
