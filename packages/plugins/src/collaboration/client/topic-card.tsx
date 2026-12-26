import { useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { PluginQueryState, PluginSlot, truncateText, usePluginContext } from '@helmx/plugin-client'
import { ActionCard, Badge, Button, EmptyState, HelmxIcon, List, ListRow, ModalDialog, ScreenSection, Stack, ToolDetailText } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { ConversationArtifactPage } from '../artifacts.ts'
import { useSharedQuery } from './dispatch-query.ts'
import { useConclusion } from './use-conclusion.ts'
import { Editor } from './bring-back.tsx'
import { DispatchPager } from './history.tsx'
import { deliveryLabel, reportSummary, useConversationLink, useText } from './model.ts'
import { useAttentionTarget } from './use-attention-target.ts'
import { conversationStatus, requestStatus, type Branch, type DiscussionTopic } from './topic-model.ts'

type Props = Branch & { conversation: ConversationSummary; map: boolean; onBack: () => void; revision: CollaborationRevision; mobile: boolean; ready: boolean; monitorRequests: boolean; refresh: () => void }

export function BranchCard({ relation, peer, incoming, conversation, map, onBack, revision, mobile, ready, monitorRequests, refresh }: Props) {
  const t = useText()
  const open = useConversationLink()
  const ctx = usePluginContext()
  const [editing, setEditing] = useState(false)
  const [details, setDetails] = useState(false)
  const { sourceConversationId: source, targetConversationId: target } = relation
  const task = 'dispatchId' in relation ? relation : undefined
  const topic = 'dispatchId' in relation ? undefined : relation
  const conclusion = topic?.conclusion
  const editable = topic && !incoming && conclusion ? { relation: topic, peer: conversation, incoming: true } : undefined
  const file = conclusion?.artifact
  const report = task?.status === 'pending' ? undefined : task?.reports.at(-1)
  const live = !incoming && (task ? monitorRequests : ready)
  const attention = useAttentionTarget(live ? peer : undefined, task)
  const action = attention?.action
  const status = task ? requestStatus(task, incoming ? conversation : live && attention !== null ? peer : undefined, t) : conversationStatus(peer, t)
  const entry = conclusion?.entryId ?? report?.entryId
  const name = peer.title || `#${peer.id}`
  const delegated = task && !['preparing', 'sending', 'failed'].includes(task.status)
  const kind = task ? incoming ? t('Received request', '收到委托') : delegated ? t('Delegated', '已委托') : t('Request', '工作委托')
    : incoming ? t('Discussion source', '讨论来源') : t('Discussion', '独立讨论')
  const icon = task ? 'arrow-right' : incoming || conclusion ? 'corner-up-left' : 'message-square'
  const jump = (route: string) => {
    setDetails(false)
    if (map && route.startsWith(`conversation:${conversation.id}?`)) onBack()
    open(route)
  }
  const label = task ? t('Open conversation', '打开会话') : incoming ? t('Open source', '打开原会话') : t('Continue discussion', '继续讨论')
  const detailLabel = task ? t('Reports & files', '回报与产物') : t('Details & files', '详情与产物')
  const summary = <>
    {attention?.text && <span className="line-clamp-2">{attention.text}</span>}
    {status.progress && status.progress !== attention?.text && <span className="line-clamp-2">{status.progress}</span>}
    {task && <span className="line-clamp-2">{task.text}</span>}
    {report && <span className="collab-proof">
      <span className="collab-excerpt">{reportSummary(report, t)}</span>
      <span className="text-muted">{deliveryLabel(report, t)}</span>
    </span>}
    {conclusion && <span className="collab-proof">
      <span className="collab-excerpt">{conclusion.text}</span>
      <span className="collab-returned"><HelmxIcon name="check" size={13} /> {conclusion.remembered ? t('Saved as a project decision', '已记为项目约定') : t('Brought back', '已带回')}</span>
    </span>}
  </>
  const actions = <>
    {action && <Button size="xs" variant="inline" onClick={() => open(action.route, action.askId ? { askId: action.askId } : undefined)}>{action.label}</Button>}
    {map && relation.sourceEntryId && <Button size="xs" variant="inline" onClick={() => jump(`conversation:${source}?entry=${relation.sourceEntryId}`)}>{t('Original question', '原问题')}</Button>}
    {editable && <Button size="xs" variant="inline" disabled={!ready} aria-haspopup="dialog" onClick={() => setEditing(true)}>{t('Revise', '修订')}</Button>}
    {file && <Button size="xs" icon="file" variant="inline" title={file.name} onClick={() => ctx.openArtifact(file.id, { conversationId: file.conversationId, mode: 'modal' })}>
      {truncateText(file.name, 28)}
    </Button>}
    {entry && <Button size="xs" variant="inline" onClick={() => jump(`conversation:${target}?entry=${entry}`)}>{t('View source', '查看原文')}</Button>}
    <Button size="xs" variant="inline" aria-haspopup="dialog" onClick={() => setDetails(true)}>{detailLabel}</Button>
  </>
  const route = <span className="mono">#{source} → #{target}</span>
  const tone = attention ? attention.failed ? 'err' : 'warn' : status.tone
  const badge = <Badge tone={tone}>{attention?.label ?? status.label}</Badge>
  return <>
    {map ? <article className="collab-node" data-tone={tone}>
      <button type="button" className="collab-node-main" onClick={() => jump(`conversation:${peer.id}`)}>
        <span className="collab-node-head"><span><HelmxIcon name={icon} size={16} />{kind}</span>{badge}</span>
        <strong>{name}</strong>
        {summary}
        <span className="collab-node-foot">{route}<span>{label}<HelmxIcon name="arrow-up-right" size={13} /></span></span>
      </button>
      <div className="collab-node-links">{actions}</div>
    </article> : <ActionCard className="collab-work" title={name} icon={icon}
      description={<><span className="collab-work-meta">{kind}{route}{badge}</span>{summary}</>}
      actions={<>{actions}<Button size="xs" variant="inline" onClick={() => jump(`conversation:${peer.id}`)}>{label}</Button></>} />}
    {editing && editable && <Editor conversation={peer} active={editable} inbound={[editable]} mobile={mobile}
      ready={ready} refresh={refresh} choose={() => {}} close={() => setEditing(false)} />}
    {details && <ModalDialog open fullscreenOnMobile title={name} meta={route} onClose={() => setDetails(false)}>
      <Stack gap="md">
        {task && <ScreenSection title={t('Request', '委托内容')} rule><ToolDetailText text={task.text} /></ScreenSection>}
        {task?.reports.map(r => <ScreenSection key={r.reportId} title={deliveryLabel(r, t)} rule>
          <ToolDetailText text={reportSummary(r, t)} />
          {r.error && <ToolDetailText text={r.error} />}
          {r.entryId && <Button size="sm" onClick={() => jump(`conversation:${target}?entry=${r.entryId}`)}>{t('View source', '查看原文')}</Button>}
        </ScreenSection>)}
        {report && task?.worktreeId && <PluginSlot name="result-changes" slotProps={{ worktreeId: task.worktreeId, targetConversationId: target, reportedAt: report.createdAt, jump }} />}
        {topic && conclusion && <ScreenSection title={t('Conclusion', '带回的结论')} rule><Conclusion topic={topic} /></ScreenSection>}
        <Artifacts conversationId={target} revision={revision} close={() => setDetails(false)} />
      </Stack>
    </ModalDialog>}
  </>
}

function Conclusion({ topic }: { topic: DiscussionTopic }) {
  const query = useConclusion(topic)
  return query.data ? <ToolDetailText text={query.data.text} /> : <PluginQueryState query={query} />
}

function Artifacts({ conversationId, revision, close }: { conversationId: number; revision: CollaborationRevision; close: () => void }) {
  const ctx = usePluginContext()
  const t = useText()
  const [page, setPage] = useState(0)
  const limit = 10
  const query = useSharedQuery<ConversationArtifactPage>('artifacts', { conversationIds: [conversationId], limit, offset: page * limit }, revision)
  const title = t(`Files from #${conversationId}`, `会话 #${conversationId} 的产物`)
  return <ScreenSection title={title} count={query.data?.total} rule>
    <PluginQueryState query={query} />
    {query.data && <>
      {!query.data.items.length ? <EmptyState compact title={t('No files', '暂无产物')} /> : <List label={title} density="compact">
        {query.data.items.map(({ artifact }) => <ListRow key={artifact.id} title={truncateText(artifact.name, 120)} meta={artifact.mimeType}
          onSelect={() => { close(); ctx.openArtifact(artifact.id, { conversationId: artifact.conversationId, mode: 'modal' }) }} />)}
      </List>}
      <DispatchPager page={page} more={(page + 1) * limit < query.data.total} previous={() => setPage(page - 1)} next={() => setPage(page + 1)} />
    </>}
  </ScreenSection>
}
