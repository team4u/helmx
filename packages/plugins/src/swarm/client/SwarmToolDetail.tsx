import type { ReactNode } from 'react'
import type { ToolDetailProps } from '@helmx/protocol/browser'
import { Button, CopyButton, EmptyState, KvGrid, Stack, ToolDetailSection, ToolDetailText, resolveLocalizedText, useModelDisplay } from '@helmx/ui'
import { PluginSlot, readEnumValue, usePluginContext, usePluginDoc, usePluginLocale } from '@helmx/plugin-client'
import { MEMBER_LIVE_STATES } from '../contracts-types.js'
import { isNonNegInt, isPlainObject, isPosInt, resolveConversationBoardLink } from './board-model.ts'
import type { SwarmIndexDoc } from './models.ts'
import { boardNavigation, extractSwarmPresentationMeta, resolveSwarmToolFacts, resolveSwarmToolNavigation, SWARM_POST_KINDS } from './model-tool-view.ts'
import * as C from './copy.ts'

type RecordValue = Readonly<Record<string, unknown>>
type Translate = (en: string, zh: string) => string
type Field = { key: string; value: ReactNode }

const MEMBER_STATES = new Set(MEMBER_LIVE_STATES)
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value : undefined
const count = (value: unknown): number | undefined => isNonNegInt(value) ? value : undefined
const names = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((item): item is string => text(item) !== undefined) ? value : undefined
const role = (name: string): string => name === 'all' || name === 'coordinator' || name === 'system' || name.startsWith('@') ? name : `@${name}`
const actor = (value: unknown): string | undefined => typeof value === 'string' && value ? role(value) : undefined
const ref = (value: unknown): string | undefined => isNonNegInt(value) ? `#${value}` : undefined
const code = (value: string | undefined): ReactNode => value !== undefined ? <code>{value}</code> : undefined

function Fields({ items }: { items: Field[] }) {
  const visible = items.filter(({ value }) => value !== undefined)
  return visible.length ? <KvGrid items={visible} /> : null
}

function CapacityFields({ meta, t }: { meta: RecordValue; t: Translate }) {
  const active = count(meta.activeWorkerCount), max = count(meta.maxWorkersPerGroup)
  return <Fields items={[
    { key: t('Active members', '活跃成员'), value: active !== undefined && max !== undefined ? `${active} / ${max}` : active },
    { key: t('Worker limit', '成员上限'), value: active === undefined ? max : undefined },
    { key: t('Available slots', '剩余名额'), value: count(meta.remainingWorkerSlots) },
  ]} />
}

function BoardReadDetails({ meta, t, locale, jump }: {
  meta: RecordValue; t: Translate; locale: ReturnType<typeof usePluginLocale>; jump: (seq: number) => ReactNode
}) {
  if (isPosInt(meta.chunkSeq)) {
    return <ToolDetailSection title={t('Message fragment', '消息分片')} actions={jump(meta.chunkSeq)}>
      <Fields items={[
        { key: t('Message', '消息'), value: code(ref(meta.chunkSeq)) },
        { key: t('Next byte offset', '下一字节偏移'), value: count(meta.nextOffset) },
      ]} />
    </ToolDetailSection>
  }
  if (!Array.isArray(meta.boardPosts)) return null
  if (meta.boardPosts.length === 0) return <EmptyState compact title={t('No messages returned', '本次读取没有返回消息')} />
  const posts = meta.boardPosts.flatMap((post: unknown) => {
    if (!isPlainObject(post) || !isPosInt(post.seq) || typeof post.body !== 'string') return []
    return [{ seq: post.seq, body: post.body, kind: readEnumValue(post.kind, SWARM_POST_KINDS), from: text(post.from),
      to: names(post.to), audienceCount: count(post.audienceCount), truncated: post.bodyTruncated === true }]
  })
  return <>
    {isNonNegInt(meta.postCount) && meta.postCount > posts.length && <p>
      {t(`Showing ${posts.length} of ${meta.postCount} returned messages`, `显示本次返回的 ${meta.postCount} 条消息中的 ${posts.length} 条`)}
    </p>}
    {posts.map((post) => <ToolDetailSection key={post.seq} title={<>
      {code(ref(post.seq))}{post.kind && ` · ${C.postKindLabel(post.kind, locale)}`}
    </>} actions={<>{jump(post.seq)}<CopyButton text={post.body} className="btn btn-ghost btn-icon-xs" /></>}>
      <Fields items={[
        { key: t('From', '发件人'), value: actor(post.from) },
        { key: t('Addressed to', '指定受众'), value: post.to?.map(role).join(', ') || undefined },
        { key: t('Total recipients', '受众总数'), value: post.audienceCount !== undefined && post.audienceCount > (post.to?.length ?? 0) ? post.audienceCount : undefined },
      ]} />
      <ToolDetailText text={post.body} />
      {post.truncated && <p>{t('Message excerpt', '消息摘要')}</p>}
    </ToolDetailSection>)}
  </>
}

function WorktreeField({ id, mode, onClose }: { id: string; mode: 'member' | 'retained'; onClose: () => void }) {
  return <>{code(id)}<span onClickCapture={onClose}>
    <PluginSlot name="worktree-actions" inline slotProps={{ worktreeId: id, mode }} />
  </span></>
}

function WorktreeDetails({ worktrees, total, title, t, onClose }: { worktrees: unknown; total: unknown; title: string; t: Translate; onClose: () => void }) {
  if (!Array.isArray(worktrees) || !worktrees.length) return null
  return <ToolDetailSection title={title}>
    <Stack gap="sm">
      {worktrees.filter(isPlainObject).map((tree) => <Fields key={String(tree.worktreeId)} items={[
        { key: t('Member', '成员'), value: actor(tree.memberName) },
        { key: t('Worktree', '工作树'), value: typeof tree.worktreeId === 'string' && tree.worktreeId ? <WorktreeField id={tree.worktreeId} mode="retained" onClose={onClose} /> : undefined },
        { key: t('Node', '节点'), value: code(text(tree.nodeId)) },
        { key: t('Branch', '分支'), value: code(text(tree.branch)) },
        { key: t('Path', '路径'), value: code(text(tree.path)) },
        { key: t('Unmerged commits', '未合入提交'), value: count(tree.commitsAhead) },
      ]} />)}
      {isNonNegInt(total) && total > worktrees.length && <p>
        {t(`Showing ${worktrees.length} of ${total} worktrees`, `显示 ${total} 个工作树中的 ${worktrees.length} 个`)}
      </p>}
    </Stack>
  </ToolDetailSection>
}

export function SwarmToolDetail(props: ToolDetailProps): ReactNode {
  const displayModel = useModelDisplay()
  const ctx = usePluginContext(), locale = usePluginLocale()
  const t: Translate = (en, zh) => resolveLocalizedText({ en, 'zh-CN': zh }, locale)
  const args = isPlainObject(props.input) ? props.input : {}
  const index = usePluginDoc<SwarmIndexDoc>('index')
  const name = props.toolName.replace(/^mcp__helmx__/, '')
  const wrapped = name === 'run_action' || name === 'helmx_action'
  const input = wrapped ? isPlainObject(args.input) ? args.input : {} : args
  const toolName = wrapped && typeof args.actionId === 'string' ? args.actionId.replace(/^builtin:swarm\./, 'swarm_') : name
  const succeeded = props.status === 'done' && !props.isError
  const meta = succeeded ? extractSwarmPresentationMeta(props) ?? {} : {}
  const facts = resolveSwarmToolFacts(toolName, input, meta)
  // A historical call without a group must never target a newer group of the same coordinator.
  if (facts.groupId === undefined) {
    const worker = facts.memberConversationId && Array.isArray(index?.workers) ? index.workers.find(w => w.conversationId === facts.memberConversationId) : undefined
    facts.groupId = worker?.groupId ?? (props.status === 'running' ? resolveConversationBoardLink(props.conversationId ?? ctx.conversationId, index)?.groupId : undefined)
  }
  const navigation = resolveSwarmToolNavigation(facts, ctx, index)
  const jump = (seq: number) => {
    const target = facts.groupId && boardNavigation(ctx, facts.groupId, seq)
    return target && <Button size="xs" variant="inline" aria-label={t(`Open message #${seq} on the board`, `在黑板打开消息 #${seq}`)} onClick={() => { props.onClose(); target.open() }}>
      {t('Open on board', '在黑板打开')}
    </Button>
  }
  const actions = navigation && <Button size="xs" variant="inline" onClick={() => { props.onClose(); navigation.open() }}>
    {navigation.kind === 'member' ? t('Open member conversation', '打开成员会话') : resolveLocalizedText(C.SW_OPEN_BOARD, locale)}
  </Button>
  const member = [facts.memberName ? role(facts.memberName) : undefined, ref(facts.memberConversationId)].filter(Boolean).join(' ')
  const identity: Field[] = [
    { key: t('Group', '编组'), value: facts.groupTitle ?? code(facts.groupId) },
    { key: t('Member', '成员'), value: member || undefined },
  ]
  const renderSection = (title: string, fields: Field[], children?: ReactNode) => {
    if (!actions && !children && !fields.some(({ value }) => value !== undefined)) return null
    return <ToolDetailSection title={title} actions={actions}><Fields items={fields} />{children}</ToolDetailSection>
  }
  const textSection = (title: string, value: unknown) => typeof value === 'string' && value.trim()
    ? <ToolDetailSection title={title} actions={<CopyButton text={value} className="btn btn-ghost btn-icon-xs" />}><ToolDetailText text={value} /></ToolDetailSection> : null
  const worktreeField = { key: t('Worktree', '工作树'), value: typeof meta.worktreeId === 'string' && meta.worktreeId ? <WorktreeField id={meta.worktreeId} mode="member" onClose={props.onClose} /> : undefined }
  const messageField = { key: t('Message', '消息'), value: code(ref(facts.seq)) }
  const wake = facts.wake === undefined ? undefined : facts.wake ? t('Wake on dispatch', '派工时唤醒') : t('Standby', '待命')
  const capacity = meta.maxWorkersPerGroup !== undefined || meta.activeWorkerCount !== undefined ? <CapacityFields meta={meta} t={t} /> : undefined
  const removalDetails = <WorktreeDetails onClose={props.onClose} worktrees={meta.uncleanedWorktrees} total={meta.uncleanedCount}
    title={t('Worktrees pending cleanup', '待清理的工作树')} t={t} />

  switch (facts.toolName) {
    case 'swarm_create_group':
    case 'swarm_update_group':
      return <>
        {renderSection(t('Collaboration group', '协同编组'), identity, capacity)}
        {textSection(t('Objective', '目标'), facts.toolName === 'swarm_update_group' && succeeded && input.objective === '' ? t('Cleared', '已清除') : input.objective)}
      </>
    case 'swarm_dispatch_worker': {
      const access = input.access === 'readonly' || input.access === 'readwrite' ? C.memberAccessLabel(input.access, locale) : undefined
      return <>
        {renderSection(t('Assignment', '派工'), [
          ...identity,
          { key: t('Profile', '角色配置'), value: code(text(input.profileId)) },
          { key: meta.model ? t('Dispatch model', '派工模型') : t('Requested model', '指定模型'), value: code(displayModel(facts.model).title || undefined) },
          { key: t('Reasoning effort', '思考等级'), value: code(facts.thinkingLevel) },
          { key: t('Access', '访问约定'), value: access },
          { key: t('Isolation', '隔离方式'), value: input.isolation === 'worktree' ? t('Worktree', '工作树') : input.isolation === 'inherit' ? t('Inherited', '继承') : undefined },
          worktreeField,
          { key: t('Requested node', '指定节点'), value: code(text(input.nodeId)) },
          { key: t('Requested directory', '指定目录'), value: code(text(input.cwd)) },
          { key: t('Fork source', '分叉来源'), value: text(input.forkFrom) },
          { key: t('Fork entry', '分叉条目'), value: code(ref(input.forkEntryId)) },
          messageField,
          { key: t('Start mode', '启动方式'), value: wake },
        ], <>{capacity}{facts.seq !== undefined && jump(facts.seq)}</>)}
        {textSection(t('Task brief', '任务全文'), facts.taskText)}
      </>
    }
    case 'swarm_board_post': {
      const audience = names(meta.postAudience)
      const requested = facts.postTargets?.map(role).join(', ')
      const resolved = audience?.map(role).join(', ')
      return <>
        {renderSection(t('Board message', '黑板消息'), [
          ...identity, messageField,
          { key: t('Kind', '类型'), value: facts.postKind && C.postKindLabel(facts.postKind, locale) },
          { key: t('From', '发件人'), value: actor(meta.postFrom) },
          { key: t('Addressed to', '指定受众'), value: requested !== resolved ? requested : undefined },
          { key: t('Audience', '实际受众'), value: audience !== undefined ? resolved || t('None', '无') : undefined },
          { key: t('Wake recipients', '唤醒受众'), value: facts.wake === undefined ? undefined : facts.wake ? t('Yes', '是') : t('No', '否') },
        ])}
        {textSection(t('Message body', '消息原文'), facts.taskText)}
      </>
    }
    case 'swarm_board_read':
      return <>
        {renderSection(t('Read board', '读取黑板'), [
          ...identity,
          { key: t('Returned messages', '返回消息数'), value: isNonNegInt(input.postOffset) || isPosInt(meta.chunkSeq) ? undefined : facts.postCount },
          { key: t('Board head', '黑板最新序号'), value: code(ref(meta.seq)) },
          { key: t('Next forward cursor', '向后续读游标'), value: code(ref(meta.nextSinceSeq)) },
          { key: t('Next backward cursor', '向前续读游标'), value: code(ref(meta.nextBeforeSeq)) },
          { key: t('Search', '搜索词'), value: text(input.q) },
        ])}
        <BoardReadDetails meta={meta} t={t} locale={locale} jump={jump} />
      </>
    case 'swarm_board_status': {
      const working = names(meta.activeWorkingMembers)
      return renderSection(t('Board status', '协同态势'), [
        ...identity,
        { key: t('State', '状态'), value: meta.groupStatus === 'active' ? t('Active', '活跃') : meta.groupStatus === 'closed' ? t('Closed', '已结单') : undefined },
        { key: t('Headline', '态势摘要'), value: text(meta.headline) },
        { key: t('Working members', '执行中成员'), value: working?.map(role).join(', ') || undefined },
        { key: t('Board head', '黑板最新序号'), value: code(ref(meta.seq)) },
        { key: t('Next archived member cursor', '归档成员续读游标'), value: code(ref(meta.nextArchivedBefore)) },
      ], capacity)
    }
    case 'swarm_abort_worker': {
      const settled = typeof meta.settled === 'boolean' ? meta.settled : undefined
      const result = facts.aborted === undefined ? undefined : facts.aborted
        ? settled === false ? t('Abort requested, worker still settling or blocked', '已请求中止，成员正在收尾或仍受阻') : settled ? t('Aborted and idle', '已中止，成员空闲') : t('Abort requested', '已请求中止')
        : settled ? t('Not running', '未在运行') : t('No turn was aborted', '未中止回合')
      return renderSection(t('Abort member', '中止成员'), [
        ...identity,
        { key: t('Outcome', '结果'), value: result },
        { key: t('Paused wakeups', '暂停的唤醒消息数'), value: count(meta.pausedWakeupCount) },
      ])
    }
    case 'swarm_switch_worker_model': {
      const modes = { live: t('Applies on the next model request', '从下次模型请求开始生效'), restarted: t('Turn restarted', '已重启回合'), idle: t('Updated while idle', '已在空闲时切换') }
      return <>
        {renderSection(t('Member model', '成员模型'), [
          ...identity,
          { key: facts.appliedMode ? t('Model', '模型') : t('Requested model', '指定模型'), value: code(displayModel(facts.model).title || undefined) },
          { key: t('Reasoning effort', '思考等级'), value: code(facts.thinkingLevel) },
          { key: t('Switch mode', '切换方式'), value: facts.appliedMode && modes[facts.appliedMode] },
          messageField,
        ], facts.seq !== undefined && jump(facts.seq))}
        {textSection(t('Resume instructions', '恢复指令'), input.prompt)}
      </>
    }
    case 'swarm_inspect_worker': {
      const state = readEnumValue(meta.memberStatus, MEMBER_STATES)
      return <>
        {renderSection(t('Member snapshot', '成员快照'), [
          ...identity,
          { key: t('Conversation title', '会话标题'), value: text(meta.memberTitle) },
          { key: t('Profile', '角色配置'), value: code(text(meta.profileId)) },
          { key: t('State', '状态'), value: state ? C.memberLiveStateLabel(state, locale) : text(meta.memberStatus) },
          worktreeField,
        ])}
        {textSection(t('Activity at inspection', '检视时的活动'), meta.doing)}
      </>
    }
    case 'swarm_archive_worker':
      return <>
        {renderSection(t('Archive member', '归档成员'), [
          ...identity,
          { key: t('Outcome', '结果'), value: facts.archived === true ? t('Archived', '已归档') : undefined },
        ], capacity)}
        {removalDetails}
      </>
    case 'swarm_close_group':
      return <>
        {renderSection(t('Close group', '协同结单'), [
          ...identity,
          { key: t('Outcome', '结果'), value: meta.closed === true ? t('Closed', '已结单') : undefined },
          { key: t('Branches kept for merge', '保留待合入的分支'), value: facts.retainedCount },
          { key: t('Worktrees pending cleanup', '待清理的工作树'), value: count(meta.uncleanedCount) },
        ])}
        {textSection(t('Closing summary', '结单摘要'), input.summary)}
        <WorktreeDetails onClose={props.onClose} worktrees={meta.retainedWorktrees} total={facts.retainedCount} title={t('Retained worktrees', '保留的工作树')} t={t} />
        {removalDetails}
      </>
    default:
      return null
  }
}
