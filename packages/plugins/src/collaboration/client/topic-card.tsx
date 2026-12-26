import { useCallback, useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { ConversationPreview, PluginQueryState, PluginSlot, truncateText, usePluginClientHost, usePluginContext, type ConversationPreviewProps } from '@helmx/plugin-client'
import { ActionCard, Badge, Button, EmptyState, HelmxIcon, IconButton, List, ListRow, ScreenSection, Stack, ToolDetailText } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { ConversationArtifactPage } from '../artifacts.ts'
import { useSharedQuery } from './dispatch-query.ts'
import { useConclusion } from './use-conclusion.ts'
import { Editor } from './bring-back.tsx'
import { DispatchPager } from './history.tsx'
import { deliveryLabel, reportSummary, useConversationLink, useText } from './model.ts'
import { useAttentionTarget } from './use-attention-target.ts'
import { conversationStatus, previewConversation, requestStatus, type Branch, type DiscussionTopic } from './topic-model.ts'

type Preview = { id: number; entryId?: number; view: ConversationPreviewProps['view'] }
type Props = Branch & { conversation: ConversationSummary; map: boolean; onBack: () => void; revision: CollaborationRevision; mobile: boolean; ready: boolean; monitorRequests: boolean; refresh: () => void }

export function BranchCard({ relation, peer, incoming, conversation, map, onBack, revision, mobile, ready, monitorRequests, refresh }: Props) {
  const t = useText()
  const open = useConversationLink()
  const ctx = usePluginContext()
  const [editing, setEditing] = useState(false)
  const [preview, setPreview] = useState<Preview>()
  const host = usePluginClientHost()
  const current = preview && previewConversation(preview.id, peer, host.getConversationSummary)
  if (preview && !current) setPreview(undefined)
  const close = useCallback(() => setPreview(undefined), [])
  const show = (id = peer.id, entryId?: number) => {
    if (id === conversation.id && entryId) jump(`conversation:${id}?entry=${entryId}`)
    else setPreview({ id, entryId, view: 'chat' })
  }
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
    close()
    if (map && route.startsWith(`conversation:${conversation.id}?`)) onBack()
    open(route)
  }
  const previewLabel = t('Preview', '预览')
  const handleAttention = () => {
    if (!action) return
    if (!action.askId) return show(action.conversationId)
    close()
    open(action.route, { askId: action.askId })
  }
  const progress = status.progress?.trim()
  const showConclusion = conclusion && !attention && !progress
  const excerpt = attention ? attention.text : progress || (report ? reportSummary(report, t) : conclusion?.text ?? task?.text)
  const summary = <>
    {excerpt && <span className="line-clamp-2">{truncateText(excerpt, 320)}</span>}
    {report && (!attention || report.delivery !== 'delivered') && <span className="collab-delivery" data-error={report.error ? true : undefined}>
      {report.error ? t('Report not delivered', '回报未送达') : deliveryLabel(report, t)}
    </span>}
    {showConclusion && <span className="collab-returned"><HelmxIcon name="check" size={13} />
      {conclusion.remembered ? t('Saved as a project decision', '已记为项目约定') : t('Brought back', '已带回')}
    </span>}
  </>
  const actions = <>
    {action && <Button size="xs" variant="inline" onClick={handleAttention}>{action.label}</Button>}
    {map && relation.sourceEntryId && <Button size="xs" variant="inline" aria-haspopup={incoming ? 'dialog' : undefined} onClick={() => show(source, relation.sourceEntryId)}>{t('Original question', '原问题')}</Button>}
    {editable && <Button size="xs" variant="inline" disabled={!ready} aria-haspopup="dialog" onClick={() => setEditing(true)}>{t('Revise', '修订')}</Button>}
    {file && <Button size="xs" icon="file" variant="inline" title={file.name} onClick={() => ctx.openArtifact(file.id, { conversationId: file.conversationId, mode: 'modal' })}>
      {truncateText(file.name, 28)}
    </Button>}
    {entry && <Button size="xs" variant="inline" aria-haspopup={incoming ? undefined : 'dialog'} onClick={() => show(target, entry)}>{t('View source', '查看原文')}</Button>}
    <Button size="xs" variant="inline" aria-haspopup="dialog" onClick={() => setPreview({ id: peer.id, view: 'artifacts' })}>{t('Artifacts', '产物')}</Button>
    <Button size="xs" variant="inline" aria-haspopup="dialog" icon="eye" onClick={() => show()}>{previewLabel}</Button>
  </>
  const tone = attention ? attention.failed ? 'err' : 'warn' : status.tone
  const badge = <Badge tone={tone}>{attention?.label ?? status.label}</Badge>
  return <>
    {map ? <article className="collab-node" data-tone={tone}>
      <button type="button" className="collab-node-main" aria-haspopup="dialog" title={previewLabel} onClick={() => show()}>
        <span className="collab-node-head"><span><HelmxIcon name={icon} size={16} />{kind}</span>{badge}</span>
        <strong>{name}</strong>
        {summary}
      </button>
      <div className="collab-node-links">{actions}</div>
    </article> : <ActionCard className="collab-work" title={name} icon={icon} detail={{ label: previewLabel, onOpen: () => show() }}
      description={<><span className="collab-work-meta">{kind}{badge}</span>{summary}</>}
      actions={actions} />}
    {editing && editable && <Editor conversation={peer} active={editable} inbound={[editable]} mobile={mobile}
      ready={ready} refresh={refresh} choose={() => {}} close={() => setEditing(false)} />}
    {preview && current && <BranchPreview current={current} peer={peer} relation={relation} incoming={incoming} mobile={mobile} revision={revision}
      preview={preview} setPreview={setPreview} close={close} jump={jump} attention={attention} />}
  </>
}

function BranchPreview({ preview, current, peer, relation, incoming, mobile, revision, close, jump, setPreview, attention }: Branch & {
  current: ConversationSummary; preview: Preview; mobile: boolean; revision: CollaborationRevision; close: () => void
  jump: (route: string) => void; setPreview: (value: Preview) => void; attention: ReturnType<typeof useAttentionTarget>
}) {
  const t = useText()
  const { sourceConversationId: source, targetConversationId: target } = relation
  const task = 'dispatchId' in relation ? relation : undefined
  const topic = 'dispatchId' in relation ? undefined : relation
  const report = task?.status === 'pending' ? undefined : task?.reports.at(-1)
  const { id, entryId, view } = preview
  const status = conversationStatus(current, t)
  const pending = id === peer.id ? attention : undefined
  const label = id === source ? t('Open source', '打开原会话') : t('Open conversation', '打开会话')
  const open = () => jump(`conversation:${id}${entryId ? `?entry=${entryId}` : ''}`)
  const viewReport = (entryId: number) => {
    if (incoming) jump(`conversation:${target}?entry=${entryId}`)
    else setPreview({ id: target, entryId, view: 'chat' })
  }
  return <ConversationPreview conversationId={id} entryId={entryId} mobile={mobile} title={current.title || `#${id}`}
    status={<Badge tone={pending ? pending.failed ? 'err' : 'warn' : status.tone}>{pending?.label ?? status.label}</Badge>}
    actions={<IconButton size="sm" icon="arrow-up-right" label={label} onClick={open} />} onClose={close}
    view={view} onViewChange={view => setPreview({ ...preview, view })}
    artifacts={<Stack gap="md">
      <span className="text-muted">{current.title} · <span className="mono">#{source} → #{target}</span></span>
      <Artifacts key={id} conversationId={current.parentConversationId === undefined ? id : peer.id} revision={revision} close={close} />
      {topic?.conclusion && <ScreenSection title={topic.conclusion.remembered ? t('Conclusion · Saved as a project decision', '带回的结论 · 已记为项目约定') : t('Conclusion', '带回的结论')} rule><Conclusion topic={topic} /></ScreenSection>}
      {task && <ScreenSection title={t('Request', '委托内容')} rule><ToolDetailText text={task.text} /></ScreenSection>}
      {task?.reports.map(r => <ScreenSection key={r.reportId} title={deliveryLabel(r, t)} rule>
        <ToolDetailText text={reportSummary(r, t)} />
        {r.error && <ToolDetailText text={r.error} />}
        {r.entryId && <Button size="sm" onClick={() => viewReport(r.entryId!)}>{t('View source', '查看原文')}</Button>}
      </ScreenSection>)}
      {report && task?.worktreeId && <PluginSlot name="result-changes" slotProps={{ worktreeId: task.worktreeId, targetConversationId: target, reportedAt: report.createdAt, jump }} />}
    </Stack>} />
}

function Conclusion({ topic }: { topic: DiscussionTopic }) {
  const query = useConclusion(topic)
  return query.data ? <ToolDetailText text={query.data.text} /> : <PluginQueryState query={query} />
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
      <DispatchPager page={page} more={(page + 1) * limit < query.data.total} previous={() => setPage(page - 1)} next={() => setPage(page + 1)} />
    </>}
  </ScreenSection>
}
