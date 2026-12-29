import { useCallback, useLayoutEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { ConversationPreview, PluginQueryState, PluginScope, truncateText, useConversationAttention, usePluginContext, type ConversationPreviewProps } from '@helmx/plugin-client'
import { ActionCard, Badge, Button, EmptyState, HelmxIcon, IconButton, List, ListRow, ModalDialog, ScreenSection, Stack, StatusLight, ToolDetailText } from '@helmx/ui'
import type { CollaborationRevision } from '../../collaboration.ts'
import type { ConversationArtifactPage } from '../artifacts.ts'
import { useSharedQuery } from './work-query.ts'
import { useConclusion } from './use-conclusion.ts'
import { Editor } from './bring-back.tsx'
import { canReviewWork, phaseStatus, type WorkSummary } from './work-model.ts'
import { WorkLookup } from './work-detail.tsx'
import { WorkActions } from './work-actions.tsx'
import { WorkPager } from './history.tsx'
import { deliveryLabel, useConversationLink, useConversationPaths, useText } from './model.ts'
import { discussionStatus } from './discussion-status.ts'
import { shortWorkTitle, workRowStatus, workRowSummary, workTarget } from './related-work.ts'
import { useAttentionTarget } from './use-attention-target.ts'
import { previewConversation, type Branch, type DiscussionTopic } from './topic-model.ts'

type Preview = { id: number; entryId?: number; view: ConversationPreviewProps['view'] }
type WorkProps = { workReady: boolean; refreshWork: () => void }
type Change = { resolved?: boolean; outlet?: HTMLElement; cardAction?: HTMLElement; live?: ConversationSummary; ask?: WorkSummary['ask']; completionSeq?: number; total?: number; transfers?: number; urgent?: number; transferUrgent?: number; showAll?: (transfers: boolean) => void; setPreview?: (id?: string) => void; representedAsks?: ReadonlyMap<string, number>; onNavigate?: () => void }
type Props = Branch & WorkProps & { conversation: ConversationSummary; change?: Change; revision: CollaborationRevision; mobile: boolean; ready: boolean; refresh: () => void }

export function BranchCard({ project, relation, work, workReady, refreshWork, peer, incoming, conversation, change, revision, mobile, ready, restricted, refresh }: Props) {
  const t = useText()
  const open = useConversationLink()
  const [editing, setEditing] = useState(false)
  const [preview, setPreview] = useState<Preview>()
  const selected = preview && work?.workId
  const pin = change?.setPreview
  useLayoutEffect(() => {
    if (!selected || !pin) return
    pin(selected)
    return () => pin(undefined)
  }, [pin, selected])
  const path = useConversationPaths(preview && preview.id !== conversation.id ? [{ id: preview.id, root: peer.id }] : [])
  const current = preview && (preview.id === conversation.id ? conversation : previewConversation(preview.id, peer, id => path.byId.get(id)?.summary))
  const awaitingPreview = [...path.ids].some(id => !path.byId.get(id)?.summary && !path.byId.get(id)?.missing)
  const previewError = [...path.byId.values()].find(state => state.loadError)?.loadError
  if (preview && !current && !awaitingPreview) setPreview(undefined)
  const close = useCallback(() => setPreview(undefined), [])
  const show = (id = peer.id) => setPreview({ id, view: 'chat' })
  const { sourceConversationId: source, targetConversationId: target } = relation
  const topic = 'workId' in relation ? undefined : relation
  const conclusion = topic?.conclusion
  const editable = topic && !incoming && conclusion ? { relation: topic, peer: conversation, incoming: true } : undefined
  const phase = work?.phase
  const execution = incoming ? conversation : peer
  const discussion = !!topic && !restricted && ready && (!change || !!preview)
  const facts = useConversationAttention(discussion ? peer.id : change?.live?.id ?? null)
  const live = facts === null ? undefined : change?.live
  const targetFact = change?.ask ?? (live && !incoming ? workTarget(facts, live) : !change ? facts?.targets[0] : undefined)
  const attention = useAttentionTarget(execution, targetFact, !!work)
  const action = attention?.action
  const hasAskRow = !!action?.askId && change?.representedAsks?.get(action.askId) === action.conversationId
  const topicStatus = discussion ? discussionStatus(facts, peer, t) : undefined
  const workStatus = work && workRowStatus(work, live, attention, change?.completionSeq, t)
  const signal = workReady ? workStatus?.signal : undefined
  const light = topicStatus?.light
  const name = work?.title || peer.title || `#${peer.id}`
  const local = work?.local
  const kind = local ? t('Local work', '本地工作') : work ? incoming ? t('Received request', '收到委托') : t('Delegated', '已委托')
    : incoming ? t('Discussion source', '讨论来源') : t('Discussion', '独立讨论')
  const icon = local ? 'check-square' : work ? incoming ? 'arrow-left' : 'arrow-right' : incoming ? 'corner-up-left' : 'message-square'
  const jump = (route: string) => {
    close()
    change?.onNavigate?.()
    open(route)
  }
  const detailsLabel = work ? t('Work details', '工作详情') : t('Discussion details', '讨论详情')
  const previewLabel = peer.id === conversation.id ? detailsLabel : t('Preview conversation', '预览会话')
  const details = () => setPreview({ id: peer.id, view: 'artifacts' })
  const handleAttention = () => {
    if (!action?.askId) return show(action?.conversationId)
    close()
    change?.onNavigate?.()
    open(action.route, { askId: action.askId })
  }
  const progress = !change && topicStatus?.progress?.trim()
  const showConclusion = conclusion && !attention && !progress
  const hideResult = change?.resolved && work?.phase === 'completed' && !peer.unread && !change.completionSeq && !attention
    && !work.requiresUser && !work.executionFailed && !work.notification && work.delivery !== 'stored' && work.delivery !== 'pending'
  const excerpt = !hideResult && (work ? workRowSummary(work, attention, !!restricted || peer.status !== 'working' || !!change?.completionSeq) : attention?.text || progress || conclusion?.text)
  const handoff = work && work.ownerConversationId !== source
  const owner = handoff && (work.ownerConversationId ? t(`Owner #${work.ownerConversationId}`, `负责人 #${work.ownerConversationId}`) : t('No owner', '暂无负责人'))
  const provenance = [source !== conversation.id && !incoming && t(`From #${source}`, `来源 #${source}`), owner,
    project && t(`Project · ${project}`, `项目 · ${project}`)].filter(Boolean).join(' · ')
  const delivery = work?.delivery
  const summary = excerpt && excerpt.trim() !== name.trim() ? truncateText(excerpt, 320) : undefined
  const relationLabel = local ? kind : `${kind} #${incoming ? source : target}`
  const previewChat = () => show()
  const primaryAction = () => {
    if (action?.askId) return { label: action.label, run: handleAttention }
    const reason = t('View reason', '查看原因')
    if (attention) return { label: reason, run: handleAttention }
    if (phase === 'blocked' || phase === 'uncertain') {
      return { label: reason, run: details }
    }
    if (signal === 'failed' || (!change && (light === 'failed' || light === 'blocked'))) return { label: reason, run: incoming ? details : previewChat }
    if (phase === 'review' || phase === 'completed' || showConclusion) {
      const review = workReady && work && canReviewWork(work, conversation.id)
      return { label: review ? t('Review result', '查看结果并验收') : t('View result', '查看结果'), run: details, viewResult: !review }
    }
    return { label: detailsLabel, run: details }
  }
  const { label, run, viewResult } = primaryAction()
  const short = work ? shortWorkTitle(name) || kind : name
  const state = workStatus?.label ?? (!change ? attention?.label ?? topicStatus?.label : undefined)
  const mixed = !!change?.transfers && !!change.total
  const multiple = (change?.total ?? 0) + (change?.transfers ?? 0) > 1
  const reminder = !multiple && !action?.askId && work && phase !== 'completed' && phase !== 'active' && !signal ? state : undefined
  const warning = (phase === 'review' || phase === 'completed' || phase === 'blocked') && delivery === 'stored' && deliveryLabel({ delivery }, t)
  const returned = showConclusion && (conclusion.remembered ? t('Saved as a project decision', '已记为项目约定') : t('Brought back', '已带回'))
  const hint = [warning, provenance, returned, !hasAskRow && summary].filter(Boolean).join(' · ')
  const original = incoming && peer.id === source && peer.id !== conversation.id ? relation.sourceEntryId : undefined
  const shortcut = !!action?.askId || !!work?.notification || phase === 'blocked' || phase === 'uncertain' || phase === 'review' || signal === 'blocked' || signal === 'failed' || phase === 'completed' && !hideResult || showConclusion
  const showShortcut = shortcut && !hasAskRow && (!multiple || action?.askId || phase === 'review' || signal === 'failed')
  const sameTitle = name.trim() === peer.title.trim() || short === peer.title.trim()
  const sameActivity = live?.id === peer.id && live.status === 'working' && !live.quiet && name.trim() === live.doing?.trim()
  const duplicate = work && (sameActivity || !multiple && sameTitle)
  const compact = !multiple && (duplicate || hideResult) && !hint && !original && !reminder && !showShortcut
  const outlet = compact ? change?.cardAction ?? change?.outlet : change?.outlet
  const openRow = duplicate || multiple && !action?.askId ? details : previewChat
  const shortcutOpensDetails = duplicate && showShortcut && run === details
  const resultLink = viewResult && !!summary && !hasAskRow
  const subject = duplicate ? detailsLabel : work ? short : kind
  const rowLabel = `${duplicate ? detailsLabel : relationLabel} · ${short}`
  return <>
    {change ? outlet && createPortal(<PluginScope>
      {compact ? <IconButton size="xs" tabIndex={change.cardAction ? -1 : undefined} icon="info" label={detailsLabel} title={`${detailsLabel} · ${short}`} aria-haspopup="dialog" onClick={details} />
      : <div className="collab-change" role="article" aria-label={short} data-signal={signal} data-phase={phase}>
        {!shortcutOpensDetails && <Button size="sm" variant="inline" className="collab-change-open" title={rowLabel} aria-label={rowLabel} aria-description={reminder === state ? undefined : state} aria-haspopup="dialog" onClick={openRow}>
          <HelmxIcon name={icon} size={14} /><span className="truncate">{subject}</span>
        </Button>}
        {reminder && <span className="collab-state">{reminder}</span>}
        {original && <Button size="sm" variant="inline" aria-haspopup="dialog" onClick={() => setPreview({ id: peer.id, entryId: original, view: 'chat' })}>{t('Original question', '原问题')}</Button>}
        {multiple && !!change.total && <Button className="collab-all" size="sm" variant="inline" aria-haspopup="dialog" onClick={() => change.showAll?.(false)}>
          {change.urgent && change.urgent > 1 ? t(`${change.urgent} need attention · `, `${change.urgent} 项需处理 · `) : null}
          {mixed ? t(`${change.total} direct`, `双方 ${change.total} 项`) : t(`All ${change.total} items`, `全部 ${change.total} 项`)}<HelmxIcon name="chevron-right" size={13} />
        </Button>}
        {multiple && !!change.transfers && <Button className="collab-all" size="sm" variant="inline" aria-haspopup="dialog" onClick={() => change.showAll?.(true)}>
          {change.transferUrgent && change.transferUrgent > 1 ? t(`${change.transferUrgent} need attention · `, `${change.transferUrgent} 项需处理 · `) : null}
          {t(`${change.transfers} taken over`, `接手 ${change.transfers} 项`)}<HelmxIcon name="chevron-right" size={13} />
        </Button>}
        {resultLink ? (
          <Button className="collab-result" size="sm" variant="inline" aria-haspopup="dialog" aria-label={`${label} · ${hint}`} title={hint} onClick={run}>
            <span className="truncate">{hint}</span><HelmxIcon name="arrow-up-right" size={14} />
          </Button>
        ) : <>
          {showShortcut && <Button size="sm" variant="inline" onClick={run}>{label}</Button>}
          {hint && <span className="collab-change-summary" title={hint}>{hint}</span>}
        </>}
      </div>}
    </PluginScope>, outlet) : <article className="collab-node" aria-label={name}>
      <ActionCard compact title={name} icon={icon} detail={{ label: `${previewLabel} · ${relationLabel}`, onOpen: previewChat }}
        description={<>
          <span className={summary && !incoming && !handoff ? 'helmx-sr-only' : 'collab-meta'}>{relationLabel}</span>
          {summary && <span className="truncate">{summary}</span>}
          {warning && <span className="collab-meta">{warning}</span>}
          {showConclusion && <span className="collab-meta">{conclusion.remembered ? t('Saved as a project decision', '已记为项目约定') : t('Brought back', '已带回')}</span>}
          {provenance && <span className="collab-meta tabular-nums">{provenance}</span>}
        </>}
        actions={<Button size="sm" variant="ghost" className="collab-action" aria-haspopup={action?.askId ? undefined : 'dialog'}
          aria-label={[state, label, name].filter(Boolean).join(' · ')} title={state} onClick={run}>{label}</Button>}
        trailing={light && <StatusLight tone={light} size="sm" decorative title={state} />} />
    </article>}
    {editing && editable && <Editor conversation={peer} active={editable} inbound={[editable]} mobile={mobile}
      ready={ready} refresh={refresh} choose={() => {}} close={() => setEditing(false)} />}
    {preview && !current && awaitingPreview && <ModalDialog open sheet={mobile} title={`#${preview.id}`} onClose={close}>
      <PluginQueryState query={{ error: previewError, retry: path.reload }} />
    </ModalDialog>}
    {preview && current && <BranchPreview current={current} work={work} conversationId={conversation.id} workReady={workReady} refreshWork={refreshWork} peer={peer} relation={relation} incoming={incoming} mobile={mobile} revision={revision}
      revise={editable ? () => { close(); setEditing(true) } : undefined} ready={ready} preview={preview} setPreview={setPreview} close={close} onNavigate={change?.onNavigate} jump={jump} attention={attention} topicStatus={topicStatus} />}
  </>
}

function BranchPreview({ revise, ready, work, workReady, refreshWork, conversationId, preview, current, peer, relation, mobile, revision, close, onNavigate, jump, setPreview, attention, topicStatus }: Branch & WorkProps & {
  topicStatus: ReturnType<typeof discussionStatus>
  conversationId: number; revise?: () => void; ready: boolean
  current: ConversationSummary; preview: Preview; mobile: boolean; revision: CollaborationRevision; close: () => void
  onNavigate?: () => void
  jump: (route: string) => void; setPreview: (value: Preview) => void; attention: ReturnType<typeof useAttentionTarget>
}) {
  const t = useText()
  const { sourceConversationId: source, targetConversationId: target } = relation
  const topic = 'workId' in relation ? undefined : relation
  const ctx = usePluginContext()
  const conclusion = topic?.conclusion
  const file = conclusion?.artifact
  const { id, entryId, view } = preview
  const status = work ? phaseStatus(work, t) : current.id === peer.id ? topicStatus : undefined
  const pending = id === peer.id && (!work || id === target) ? attention : undefined
  const label = id === source ? t('Open source', '打开原会话') : t('Open conversation', '打开会话')
  const viewEntry = (id: number, entryId: number) => {
    if (id === conversationId) jump(`conversation:${id}?entry=${entryId}`)
    else setPreview({ id, entryId, view: 'chat' })
  }
  const detail = { conversationId, jump, close, ready: workReady, refresh: refreshWork,
    showEntry: (entry: number) => viewEntry(target, entry),
    showQuestion: source === peer.id || source === conversationId ? (entry: number) => viewEntry(source, entry) : undefined }
  const history = work && <WorkLookup {...detail} workId={work.workId} revision={`${revision.generation}/${revision.revision}`} />
  if (id === conversationId) return <ModalDialog open allowFullscreen mobilePreview sheet={mobile} title={work?.title || t('Work details', '工作详情')} onClose={close}>
    <Stack gap="md">
      {history}
      {id === target && <Artifacts conversationId={id} revision={revision} close={close} />}
    </Stack>
  </ModalDialog>
  return <ConversationPreview conversationId={id} entryId={entryId} mobile={mobile} title={current.title || `#${id}`}
    status={status && (!work || view === 'chat') && <Badge tone={pending ? pending.failed ? 'err' : 'warn' : status.tone}>{pending?.label ?? status.label}</Badge>}
    openLabel={label} actions={view === 'chat' && work && <WorkActions item={work} conversationId={conversationId} ready={workReady} refresh={refreshWork} />} onClose={navigating => { close(); if (navigating) onNavigate?.() }}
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
      <WorkPager page={page} more={(page + 1) * limit < query.data.total} previous={() => setPage(page - 1)} next={() => setPage(page + 1)} />
    </>}
  </ScreenSection>
}
