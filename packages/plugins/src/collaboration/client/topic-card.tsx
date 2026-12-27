import { useCallback, useState } from 'react'
import { createPortal } from 'react-dom'
import type { RowSignal } from './topic-order.ts'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { ConversationPreview, PluginQueryState, PluginScope, truncateText, useConversationAttention, usePluginClientHost, usePluginContext, type ConversationPreviewProps } from '@helmx/plugin-client'
import { ActionCard, Badge, Button, EmptyState, HelmxIcon, List, ListRow, ModalDialog, ScreenSection, Stack, StatusLight, ToolDetailText } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { ConversationArtifactPage } from '../artifacts.ts'
import { useSharedQuery } from './dispatch-query.ts'
import { useConclusion } from './use-conclusion.ts'
import { Editor } from './bring-back.tsx'
import { canAcceptWork, canReviewWork, currentReport, phaseStatus } from './work-model.ts'
import { WorkDetail, WorkLookup } from './work-detail.tsx'
import { WorkActions } from './work-actions.tsx'
import { DispatchPager } from './history.tsx'
import { deliveryLabel, sameScope, useConversationLink, useText } from './model.ts'
import { useAttentionTarget } from './use-attention-target.ts'
import { conversationStatus, previewConversation, requestStatus, type Branch, type DiscussionTopic } from './topic-model.ts'

type Preview = { id: number; entryId?: number; view: ConversationPreviewProps['view'] }
type WorkProps = { workReady: boolean; refreshWork: () => void }
type Change = { outlet?: HTMLElement; signal?: RowSignal; shared: boolean; representedAsks?: ReadonlyMap<string, number>; onNavigate?: () => void }
type Props = Branch & WorkProps & { conversation: ConversationSummary; change?: Change; revision: CollaborationRevision; mobile: boolean; ready: boolean; monitorRequests: boolean; refresh: () => void }

export function BranchCard({ project, relation, work, workReady, refreshWork, peer, incoming, conversation, change, revision, mobile, ready, monitorRequests, refresh }: Props) {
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
  const exact = workReady && execution.id === target && item?.phase === 'waiting' ? item.ask : undefined
  const phase = item?.phase
  const facts = useConversationAttention(live && topic ? peer.id : null)
  const attention = useAttentionTarget(live || exact ? execution : undefined, task, exact)
  const action = attention?.action
  const hasAskRow = !!action?.askId && change?.representedAsks?.get(action.askId) === action.conversationId
  const worker = incoming ? conversation : live && attention !== null ? peer : undefined
  const progressStatus = task ? requestStatus(task, worker, t) : conversationStatus(peer, t, facts)
  const status = !work || (!work.requiresUser && task && (task.status === 'failed' || (work.phase === 'active' && (!work.runIds?.length || progressStatus.tone !== 'neutral')))) ? progressStatus : phaseStatus(work, t)
  const name = work?.title || peer.title || `#${peer.id}`
  const delegated = task && !['preparing', 'sending', 'failed'].includes(task.status)
  const local = item?.local
  const kind = local ? t('Local work', '本地工作') : item ? incoming ? t('Received request', '收到委托') : delegated ? t('Delegated', '已委托') : t('Request', '工作委托')
    : incoming ? t('Discussion source', '讨论来源') : t('Discussion', '独立讨论')
  const icon = local ? 'check-square' : item ? incoming ? 'arrow-left' : 'arrow-right' : incoming ? 'corner-up-left' : 'message-square'
  const jump = (route: string) => {
    close()
    change?.onNavigate?.()
    open(route)
  }
  const detailsLabel = item ? t('Work details', '工作详情') : t('Discussion details', '讨论详情')
  const previewLabel = peer.id === conversation.id ? detailsLabel : t('Preview conversation', '预览会话')
  const details = () => setPreview({ id: peer.id, view: 'artifacts' })
  const handleAttention = () => {
    if (!action?.askId) return show(action?.conversationId)
    close()
    change?.onNavigate?.()
    open(action.route, { askId: action.askId })
  }
  const progress = !crossProject && (!work || (phase === 'active' && task)) && progressStatus.progress?.trim()
  const showConclusion = conclusion && !attention && !progress
  const recorded = report && !report.automaticAsk ? report.summary
    : conclusion?.text ?? task?.changes?.findLast(c => c.operation === 'amend')?.text ?? task?.text
  const excerpt = attention?.text || progress || task?.error || work?.summary || recorded
  const handoff = item && item.ownerConversationId !== source
  const owner = handoff && (item.ownerConversationId ? t(`Owner #${item.ownerConversationId}`, `负责人 #${item.ownerConversationId}`) : t('No owner', '暂无负责人'))
  const provenance = [source !== conversation.id && !incoming && t(`From #${source}`, `来源 #${source}`), owner,
    project && t(`Project · ${project}`, `项目 · ${project}`)].filter(Boolean).join(' · ')
  const delivery = report?.automaticAsk && !report.error ? undefined : report?.delivery ?? work?.delivery
  const summary = excerpt && excerpt.trim() !== name.trim() ? truncateText(excerpt, 320) : undefined
  const relationLabel = local ? kind : `${kind} #${incoming ? source : target}`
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
    return { label: detailsLabel, run: details }
  }
  const { label, run } = primaryAction()
  const tone = attention?.failed || status.tone === 'err' ? 'err' : attention ? 'warn' : status.tone
  const background = facts?.hasRunning && (peer.status !== 'working' || peer.quiet)
  const light = tone === 'err' ? 'failed' : tone === 'warn' ? 'blocked' : tone === 'accent' ? background ? 'background' : 'working' : peer.unread || facts?.hasUnread ? 'done' : undefined
  const signal = change ? change.signal : light
  const unread = signal === 'done'
  const state = unread ? !peer.unread && facts?.hasUnread ? t('Unread child result', '子会话未读') : t('Unread completion', '未读完成')
    : attention?.label ?? status.label
  // One card light cannot identify which of several related items is running or unread.
  const phaseHint = work && phase !== 'completed' && (phase !== 'active' || work.requiresUser
    || (task?.turnEnded && !work.runIds?.length) || task?.status === 'sending' || task?.status === 'preparing')
  const reminder = change?.shared && unread ? t('Unread', '未读')
    : !action?.askId && (phaseHint || change?.shared && signal) ? state : undefined
  const warning = delivery === 'stored' && deliveryLabel({ delivery }, t)
  const returned = showConclusion && (conclusion.remembered ? t('Saved as a project decision', '已记为项目约定') : t('Brought back', '已带回'))
  const hint = [warning, incoming && item && !local ? relationLabel : handoff && relationLabel, provenance, returned, !hasAskRow && (change?.signal !== 'working' || !progress) && summary].filter(Boolean).join(' · ')
  const original = incoming && peer.id === source && peer.id !== conversation.id ? relation.sourceEntryId : undefined
  const shortcut = !!action?.askId || !!item?.notification || phase === 'blocked' || phase === 'uncertain' || phase === 'review' || change?.signal === 'blocked' || change?.signal === 'failed' || phase === 'completed' || showConclusion
  return <>
    {change ? change.outlet && createPortal(<PluginScope>
      <div className="collab-change" role="article" aria-label={name} data-signal={change.signal} data-phase={phase}>
        <Button variant="inline" className="collab-change-open" title={relationLabel} aria-label={`${relationLabel} · ${name}`} aria-description={reminder === state ? undefined : state} aria-haspopup="dialog" onClick={previewChat}>
          <HelmxIcon name={icon} size={14} /><span>{name === peer.title ? kind : name}</span>
        </Button>
        {reminder && <span className="collab-state">{reminder}</span>}
        {original && <Button size="sm" variant="inline" aria-haspopup="dialog" onClick={() => setPreview({ id: peer.id, entryId: original, view: 'chat' })}>{t('Original question', '原问题')}</Button>}
        {shortcut && !hasAskRow && <Button size="sm" variant="inline" onClick={run}>{label}</Button>}
        {hint && <span className="collab-change-summary" title={hint}>{hint}</span>}
      </div>
    </PluginScope>, change.outlet) : <article className="collab-node" aria-label={name}>
      <ActionCard compact title={name} icon={icon} detail={{ label: `${previewLabel} · ${relationLabel}`, onOpen: previewChat }}
        description={<>
          <span className={summary && !incoming && !handoff ? 'helmx-sr-only' : 'collab-meta'}>{relationLabel}</span>
          {summary && <span className="truncate">{summary}</span>}
          {warning && <span className="collab-meta">{warning}</span>}
          {showConclusion && <span className="collab-meta">{conclusion.remembered ? t('Saved as a project decision', '已记为项目约定') : t('Brought back', '已带回')}</span>}
          {provenance && <span className="collab-meta tabular-nums">{provenance}</span>}
        </>}
        actions={<Button size="sm" variant="ghost" className="collab-action" aria-haspopup={action?.askId ? undefined : 'dialog'}
          aria-label={`${state} · ${label} · ${name}`} title={state} onClick={run}>{label}</Button>}
        trailing={light && <StatusLight tone={light} size="sm" decorative title={state} />} />
    </article>}
    {editing && editable && <Editor conversation={peer} active={editable} inbound={[editable]} mobile={mobile}
      ready={ready} refresh={refresh} choose={() => {}} close={() => setEditing(false)} />}
    {preview && current && <BranchPreview current={current} work={work} conversationId={conversation.id} workReady={workReady} refreshWork={refreshWork} peer={peer} relation={relation} incoming={incoming} mobile={mobile} revision={revision}
      revise={editable ? () => { close(); setEditing(true) } : undefined} ready={ready} preview={preview} setPreview={setPreview} close={close} onNavigate={change?.onNavigate} jump={jump} attention={attention} topicStatus={progressStatus} />}
  </>
}

function BranchPreview({ revise, ready, work, workReady, refreshWork, conversationId, preview, current, peer, relation, mobile, revision, close, onNavigate, jump, setPreview, attention, topicStatus }: Branch & WorkProps & {
  topicStatus: ReturnType<typeof conversationStatus>
  conversationId: number; revise?: () => void; ready: boolean
  current: ConversationSummary; preview: Preview; mobile: boolean; revision: CollaborationRevision; close: () => void
  onNavigate?: () => void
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
    openLabel={label} actions={view === 'chat' && item && <WorkActions item={item} conversationId={conversationId} ready={workReady} refresh={refreshWork} />} onClose={navigating => { close(); if (navigating) onNavigate?.() }}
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
