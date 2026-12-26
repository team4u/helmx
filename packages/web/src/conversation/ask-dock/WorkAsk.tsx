import { useContext, useState } from 'react'
import { questionLabel, usePluginClientHost } from '@helmx/plugin-client'
import { Button, HelmxIcon, resolveLocalizedText } from '@helmx/ui'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import type { TrackedWork } from '../../overview/tracked-work.js'
import { ConversationActivityContext } from '../../overview/use-conversation-activity.js'
import { ConversationDirtySinkContext } from '../conversation-window-model.js'
import { AskCard } from './AskCard.js'
import { askDraftKey } from './ask-drafts.js'

export function WorkAskCard({ row, compact = false }: { row: Pick<TrackedWork, 'source' | 'ask' | 'isCurrent'>; compact?: boolean }) {
  const host = usePluginClientHost()
  const { ask, source, isCurrent } = row
  if (!ask) return null
  return <ConversationDirtySinkContext.Provider value={null}>
    <AskCard ask={ask} hostConversationId={source.id} isCurrent={isCurrent}
      isPrimaryCard={false} shortcutActive={false} shortcutPanel="primary" hasNextPendingAsk={false} compact={compact}
      source={compact ? undefined : { conversationId: source.id, title: source.title }}
      onOpenSource={id => { if (isCurrent()) host.openTarget(`conversation:${id}`, { askId: ask.id }) }} />
  </ConversationDirtySinkContext.Provider>
}

/** Pin only the request the user expanded. Never substitute another decision under the cursor. */
export function WorkAskPrompt({ conversationId }: { conversationId: number }) {
  const activity = useContext(ConversationActivityContext)
  const { locale, t } = useWebLocale()
  const [expanded, setExpanded] = useState<string>()
  if (!activity || activity.scope && activity.scope.id !== conversationId) return null
  const requests = new Map<string, TrackedWork>()
  for (const row of activity.work) {
    if (!row.ask || row.target.id === conversationId) continue
    const key = askDraftKey(row.ask)
    if (!requests.has(key)) requests.set(key, row)
  }
  const pinned = expanded && requests.get(expanded)
  if (expanded && !pinned) setExpanded(undefined)
  const row = pinned || Array.from(requests.values()).find(r => r.ask?.kind === 'approval') || requests.values().next().value
  if (!row?.ask) return null
  const { ask } = row
  const title = questionLabel(ask, locale) ?? resolveLocalizedText(ask.title, locale)
  return <div className="work-ask">
    <Button className="work-ask-toggle" size="sm" variant="ghost" aria-expanded={!!pinned}
      icon={ask.kind === 'approval' ? 'shield' : 'help-circle'} title={t(pinned ? 'composer.ask.collapseTitle' : 'composer.ask.expandTitle')}
      onClick={() => setExpanded(pinned ? undefined : askDraftKey(ask))}>
      <span className="truncate">{row.title}{!pinned && row.title !== title ? ` · ${title}` : ''}</span>
      <span className="mono">#{ask.conversationId}</span>
      {requests.size > 1 && <span className="tabular-nums">+{requests.size - 1}</span>}
      <HelmxIcon name={pinned ? 'chevron-up' : 'chevron-down'} size={13} />
    </Button>
    {pinned && <WorkAskCard row={row} />}
  </div>
}
