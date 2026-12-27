import { useCallback, useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { ConversationPreview, PluginQueryState, truncateText, useConversationAttention, usePluginClientHost, usePluginContext, type ConversationPreviewProps } from '@helmx/plugin-client'
import { ActionCard, Badge, Button, EmptyState, HelmxIcon, IconButton, List, ListRow, ModalDialog, ScreenSection, Stack, ToolDetailText } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { ConversationArtifactPage } from '../artifacts.ts'
import { useSharedQuery } from './dispatch-query.ts'
import { useConclusion } from './use-conclusion.ts'
import { Editor } from './bring-back.tsx'
import { canAcceptWork, canReviewWork, currentReport, phaseStatus } from './work-model.ts'
import { WorkDetail, WorkLookup } from './work-detail.tsx'
import { WorkActions } from './work-actions.tsx'
import { DispatchPager } from './history.tsx'
import { deliveryLabel, reportSummary, sameScope, useConversationLink, useText } from './model.ts'
import { useAttentionTarget } from './use-attention-target.ts'
import { conversationStatus, previewConversation, requestStatus, topicState, type Branch, type DiscussionTopic } from './topic-model.ts'

type Preview = { id: number; entryId?: number; view: ConversationPreviewProps['view'] }
type WorkProps = { workReady: boolean; refreshWork: () => void }
type Props = Branch & WorkProps & { conversation: ConversationSummary; map: boolean; onBack: () => void; revision: CollaborationRevision; mobile: boolean; ready: boolean; monitorRequests: boolean; refresh: () => void }

export function BranchCard({ project, relation, work, workReady, refreshWork, peer, incoming, conversation, map, onBack, revision, mobile, ready, monitorRequests, refresh }: Props) {
  const t = useText()
  const open = useConversationLink()
  const [editing, setEditing] = useState(false)
  const [preview, setPreview] = useState<Preview>()
  const host = usePluginClientHost()
  const current = preview && previewConversation(preview.id, peer, host.getConversationSummary)
  if (preview && !current) setPreview(undefined)
  const close = useCallback(() => setPreview(undefined), [])
  const show = (id = peer.id) => setPreview({ id, view: 'chat' })
  const { sourceConversationId: source, targetConversationId: target } = relation
  const task = 'dispatchId' in relation ? relation : undefined
  const topic = 'dispatchId' in relation || 'workId' in relation ? undefined : relation
  const conclusion = topic?.conclusion
  const editable = topic && !incoming && conclusion ? { relation: topic, peer: conversation, incoming: true } : undefined
  const report = task && currentReport(task, work)
  const item = work ?? task
  const crossProject = topic?.targetScope && !sameScope(topic.scope, topic.targetScope)
  const live = !incoming && (task ? monitorRequests : !!topic && ready && !crossProject)
  const execution = incoming ? conversation : peer
  const exact = workReady && execution.id === target && work?.phase === 'waiting' ? work.ask : undefined
  const facts = useConversationAttention(live && topic ? peer.id : null)
  const attention = useAttentionTarget(live || exact ? execution : undefined, task, exact)
  const action = attention?.action
  const worker = incoming ? conversation : live && attention !== null ? peer : undefined
  const progressStatus = task ? requestStatus(task, worker, t) : conversationStatus(peer, t, facts)
  const status = !work || (task && work.phase === 'active' && !work.runIds?.length) ? progressStatus : phaseStatus(work, t)
  const name = work?.title || peer.title || `#${peer.id}`
  const delegated = task && !['preparing', 'sending', 'failed'].includes(task.status)
  const local = work?.local || task?.local
  const kind = local ? t('Local work', '本地工作') : task || work ? incoming ? t('Received request', '收到委托') : delegated ? t('Delegated', '已委托') : t('Request', '工作委托')
    : incoming ? t('Discussion source', '讨论来源') : t('Discussion', '独立讨论')
  const icon = local ? 'check-square' : task || work ? 'arrow-right' : incoming || conclusion ? 'corner-up-left' : 'message-square'
  const jump = (route: string) => {
    close()
    if (map && route.startsWith(`conversation:${conversation.id}?`)) onBack()
    open(route)
  }
  const detailsLabel = item ? t('Work details', '工作详情') : t('Discussion details', '讨论详情')
  const previewLabel = peer.id === conversation.id ? detailsLabel : t('Preview conversation', '预览会话')
  const details = () => setPreview({ id: peer.id, view: 'artifacts' })
  const handleAttention = () => {
    if (!action?.askId) return show(action?.conversationId)
    close()
    if (map && action.conversationId === conversation.id) onBack()
    open(action.route, { askId: action.askId })
  }
  const phase = item?.phase
  const progress = !crossProject && (!work || (phase === 'active' && task)) && progressStatus.progress?.trim()
  const showConclusion = conclusion && !attention && !progress
  const recorded = report ? reportSummary(report, t) : conclusion?.text ?? task?.changes?.findLast(c => c.operation === 'amend')?.text ?? task?.text
  const excerpt = attention ? attention.text : progress || work?.summary || task?.error || recorded
  const route = local && target === conversation.id ? '' : item ? t(`From #${source} → Worker #${target}`, `来源 #${source} → 执行 #${target}`)
    : t(`From #${source} → Discussion #${target}`, `来源 #${source} → 讨论 #${target}`)
  const owner = item && (item.ownerConversationId ? t(`Owner #${item.ownerConversationId}`, `负责人 #${item.ownerConversationId}`) : t('No owner', '暂无负责人'))
  const provenance = [map && route, map && owner, project && t(`Project · ${project}`, `项目 · ${project}`)].filter(Boolean).join(' · ')
  const summary = <>
    {excerpt && excerpt.trim() !== name.trim() && <span className="line-clamp-2">{truncateText(excerpt, 320)}</span>}
    {!report && work?.delivery && <span className="collab-delivery">{deliveryLabel({ delivery: work.delivery }, t)}</span>}
    {report && !report.automaticAsk && (!attention || report.delivery !== 'delivered') && <span className="collab-delivery" data-error={report.error ? true : undefined}>
      {report.error ? t('Report not delivered', '回报未送达') : deliveryLabel(report, t)}
    </span>}
    {showConclusion && <span className="collab-returned"><HelmxIcon name="check" size={13} />
      {conclusion.remembered ? t('Saved as a project decision', '已记为项目约定') : t('Brought back', '已带回')}
    </span>}
    {provenance && <span className="collab-work-meta tabular-nums">{provenance}</span>}
  </>
  const previewChat = () => show()
  const primaryAction = () => {
    if (action?.askId) return { label: action.label, run: handleAttention }
    const reason = t('View reason', '查看原因')
    if (attention) return { label: reason, run: handleAttention }
    if (phase === 'blocked' || phase === 'uncertain' || task?.status === 'failed' || (task?.status === 'blocked' && !report?.automaticAsk)) {
      return { label: reason, run: details }
    }
    if ((task && progressStatus.tone === 'err') || (topic && (peer.status === 'blocked' || peer.status === 'error'))) return { label: reason, run: previewChat }
    if (phase === 'review' || phase === 'completed' || (!phase && report?.kind === 'result') || showConclusion) {
      const review = workReady && (task ? canAcceptWork(work ?? task, conversation.id, report) : work && canReviewWork(work, conversation.id))
      return { label: review ? t('Review result', '查看结果并验收') : t('View result', '查看结果'), run: details }
    }
    if (phase === 'paused' || phase === 'cancelled' || task?.status === 'closed') return { label: detailsLabel, run: details }
    if (item || topicState(peer, facts) === 'working') return { label: t('View progress', '查看进展'), run: (item && incoming) || peer.id === conversation.id ? details : previewChat }
    return { label: t('View conversation', '查看会话'), run: previewChat }
  }
  const { label, run } = primaryAction()
  const actions = <>
    {run !== details && <Button size="sm" variant="ghost" aria-haspopup="dialog" onClick={details}>{detailsLabel}</Button>}
    {action?.askId ? <Button size="sm" variant="primary" onClick={run}>{label}</Button>
      : <Button size="sm" className="collab-open" variant="inline" aria-haspopup="dialog" onClick={run}>{label}</Button>}
  </>
  const tone = attention ? attention.failed ? 'err' : 'warn' : status.tone
  const badge = <Badge tone={tone}>{attention?.label ?? status.label}</Badge>
  return <>
    {map ? <article className="collab-node" data-tone={tone}>
      <button type="button" className="collab-node-main" aria-haspopup="dialog" title={previewLabel} onClick={previewChat}>
        <span className="collab-node-head"><span><HelmxIcon name={icon} size={16} />{kind}</span>{badge}</span>
        <strong>{name}</strong>
        {summary}
      </button>
      <div className="collab-node-links">{actions}</div>
    </article> : <ActionCard className="collab-work" title={name} icon={icon} detail={{ label: previewLabel, onOpen: previewChat }}
      description={<><span className="collab-work-meta">{kind}{badge}</span>{summary}</>}
      actions={actions} />}
    {editing && editable && <Editor conversation={peer} active={editable} inbound={[editable]} mobile={mobile}
      ready={ready} refresh={refresh} choose={() => {}} close={() => setEditing(false)} />}
    {preview && current && <BranchPreview current={current} work={work} conversationId={conversation.id} workReady={workReady} refreshWork={refreshWork} peer={peer} relation={relation} incoming={incoming} mobile={mobile} revision={revision}
      revise={editable ? () => { close(); setEditing(true) } : undefined} ready={ready} preview={preview} setPreview={setPreview} close={close} jump={jump} attention={attention} topicStatus={progressStatus} />}
  </>
}

function BranchPreview({ revise, ready, work, workReady, refreshWork, conversationId, preview, current, peer, relation, mobile, revision, close, jump, setPreview, attention, topicStatus }: Branch & WorkProps & {
  topicStatus: ReturnType<typeof conversationStatus>
  conversationId: number; revise?: () => void; ready: boolean
  current: ConversationSummary; preview: Preview; mobile: boolean; revision: CollaborationRevision; close: () => void
  jump: (route: string) => void; setPreview: (value: Preview) => void; attention: ReturnType<typeof useAttentionTarget>
}) {
  const t = useText()
  const { sourceConversationId: source, targetConversationId: target } = relation
  const task = 'dispatchId' in relation ? relation : undefined
  const topic = 'dispatchId' in relation || 'workId' in relation ? undefined : relation
  const ctx = usePluginContext()
  const conclusion = topic?.conclusion
  const file = conclusion?.artifact
  const { id, entryId, view } = preview
  const status = work ? phaseStatus(work, t) : task ? requestStatus(task, undefined, t) : current.id === peer.id ? topicStatus : conversationStatus(current, t)
  const item = work ?? task
  const pending = id === peer.id && (!item || id === target) ? attention : undefined
  const label = id === source ? t('Open source', '打开原会话') : t('Open conversation', '打开会话')
  const open = () => jump(`conversation:${id}${entryId ? `?entry=${entryId}` : ''}`)
  const viewEntry = (id: number, entryId: number) => {
    if (id === conversationId) jump(`conversation:${id}?entry=${entryId}`)
    else setPreview({ id, entryId, view: 'chat' })
  }
  const detail = { work, conversationId, jump, close, ready: workReady, refresh: refreshWork,
    showEntry: (entry: number) => viewEntry(target, entry),
    showQuestion: source === peer.id || source === conversationId ? (entry: number) => viewEntry(source, entry) : undefined }
  const history = task ? <WorkDetail task={task} {...detail} /> : work && <WorkLookup {...detail} work={work} revision={`${revision.generation}/${revision.revision}`} />
  if (id === conversationId) return <ModalDialog open allowFullscreen mobilePreview sheet={mobile} title={work?.title || t('Work details', '工作详情')} onClose={close}>
    <Stack gap="md">
      {history}
      {id === target && <Artifacts conversationId={id} revision={revision} close={close} />}
    </Stack>
  </ModalDialog>
  return <ConversationPreview conversationId={id} entryId={entryId} mobile={mobile} title={current.title || `#${id}`}
    status={(!item || view === 'chat') && <Badge tone={pending ? pending.failed ? 'err' : 'warn' : status.tone}>{pending?.label ?? status.label}</Badge>}
    actions={<>
      {view === 'chat' && item && <WorkActions item={item} conversationId={conversationId} ready={workReady} refresh={refreshWork} />}
      <IconButton size="sm" icon="arrow-up-right" label={label} onClick={open} />
    </>} onClose={close}
    view={view} onViewChange={view => setPreview({ ...preview, view })}
    artifacts={<Stack gap="md">
      <span className="text-muted">{current.title} · <span className="mono">#{source} → #{target}</span></span>
      {(topic?.sourceEntryId || conclusion) && <Stack direction="horizontal" wrap gap="sm">
        {topic?.sourceEntryId && <Button size="sm" variant="inline" onClick={() => viewEntry(source, topic.sourceEntryId!)}>{t('Original question', '原问题')}</Button>}
        {conclusion?.entryId && <Button size="sm" variant="inline" onClick={() => viewEntry(target, conclusion.entryId!)}>{t('View source', '查看原文')}</Button>}
        {file && <Button size="sm" icon="file" variant="inline" title={file.name} onClick={() => {
          close(); ctx.openArtifact(file.id, { conversationId: file.conversationId, mode: 'modal' })
        }}>{truncateText(file.name, 28)}</Button>}
        {revise && <Button size="sm" disabled={!ready} aria-haspopup="dialog" onClick={revise}>{t('Revise', '修订')}</Button>}
      </Stack>}
      {history}
      {topic?.conclusion && <ScreenSection title={topic.conclusion.remembered ? t('Conclusion · Saved as a project decision', '带回的结论 · 已记为项目约定') : t('Conclusion', '带回的结论')} rule><Conclusion topic={topic} /></ScreenSection>}
      <Artifacts key={id} conversationId={current.parentConversationId === undefined ? id : peer.id} revision={revision} close={close} />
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
