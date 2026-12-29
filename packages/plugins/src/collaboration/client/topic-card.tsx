import { useState } from 'react'
import { createPortal } from 'react-dom'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { useConversationPreview, PluginQueryState, PluginScope, truncateText, useConversationAttention, usePluginContext } from '@helmx/plugin-client'
import { ActionCard, Button, EmptyState, List, ListRow, ScreenSection, StatusLight } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { ConversationArtifactPage } from '../artifacts.ts'
import { useSharedQuery } from './shared-query.ts'
import { Editor } from './bring-back.tsx'
import { Pager } from './pager.tsx'
import { useText } from './model.ts'
import { discussionStatus } from './discussion-status.ts'
import { useAttentionTarget } from './use-attention-target.ts'
import type { Branch } from './topic-model.ts'

type Props = Branch & { conversation: ConversationSummary; outlet?: HTMLElement; inline?: boolean; revision: CollaborationRevision; mobile: boolean; ready: boolean; refresh: () => void }

export function BranchCard({ project, relation, peer, incoming, conversation, outlet, inline = true, mobile, ready, restricted, refresh }: Props) {
  const t = useText()
  const preview = useConversationPreview()
  const [editing, setEditing] = useState(false)
  const facts = useConversationAttention(inline && ready && !restricted ? peer.id : null)
  const status = discussionStatus(facts, peer, t)
  const attention = useAttentionTarget(peer, facts?.targets[0])
  const conclusion = relation.conclusion
  const name = peer.title || `#${peer.id}`
  const editable = { relation, peer: conversation, incoming: true }
  const target = attention?.action
  const view = () => preview(target?.conversationId ?? peer.id, undefined, undefined, { askId: target?.askId })
  const links = <>
    {incoming && relation.sourceEntryId && <Button size="sm" variant="inline" onClick={() => preview(peer.id, relation.sourceEntryId)}>{t('Original question', '原问题')}</Button>}
    {conclusion && <Button size="sm" variant="inline" onClick={() => preview(relation.targetConversationId, conclusion.entryId)}>{t('View conclusion', '查看结论')}</Button>}
    {!incoming && conclusion && <Button size="sm" variant="inline" disabled={!ready} onClick={() => setEditing(true)}>{t('Revise', '修订')}</Button>}
  </>
  return <>
    {inline ? <article className="collab-node" aria-label={name}>
      <ActionCard compact title={name} icon="message-square" detail={{ label: t('Preview conversation', '预览会话'), onOpen: () => preview(peer.id) }}
        description={[project, attention?.text || status?.progress || conclusion?.text].filter(Boolean).join(' · ')}
        actions={<>{links}<Button size="sm" variant="ghost" onClick={view}>{target?.label ?? t('Preview', '预览')}</Button></>}
        trailing={status && <StatusLight tone={status.light} size="sm" decorative title={status.label} />} />
    </article> : outlet && createPortal(<PluginScope><div className="collab-change">{links}
      {conclusion && <span className="collab-change-summary truncate">{conclusion.text}</span>}
    </div></PluginScope>, outlet)}
    {editing && <Editor conversation={peer} active={editable} inbound={[editable]} mobile={mobile} ready={ready} refresh={refresh} choose={() => {}} close={() => setEditing(false)} />}
  </>
}

export function Artifacts({ conversationId, revision, close }: { conversationId: number; revision: CollaborationRevision; close: () => void }) {
  const ctx = usePluginContext()
  const t = useText()
  const [page, setPage] = useState(0)
  const limit = 10
  const query = useSharedQuery<ConversationArtifactPage>('artifacts', { conversationIds: [conversationId], limit, offset: page * limit }, revision)
  const title = t(`Files from #${conversationId}`, `会话 #${conversationId} 的文件`)
  return <ScreenSection title={title} count={query.data?.total} rule>
    <PluginQueryState query={query} />
    {query.data && <>
      {!query.data.items.length ? <EmptyState compact title={t('No files', '暂无文件')} /> : <List label={title} density="compact">
        {query.data.items.map(({ artifact }) => <ListRow key={artifact.id} title={truncateText(artifact.name, 120)} meta={artifact.mimeType}
          onSelect={() => { close(); ctx.openArtifact(artifact.id, { conversationId: artifact.conversationId, mode: 'modal' }) }} />)}
      </List>}
      <Pager page={page} more={(page + 1) * limit < query.data.total} previous={() => setPage(page - 1)} next={() => setPage(page + 1)} />
    </>}
  </ScreenSection>
}
