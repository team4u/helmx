/**
 * builtin:workflow run 投影与会话分片文档（真增量 O(depth) 重投影）。
 *
 * - `runs`（ctx.sessionDoc，durable: false）：按会话子树分片，单分片上限 MAX_PROJECTED_RUNS_PER_CONVERSATION，
 *   始终保留全部 running，剩余槽位按 createdAt 倒序取最新终态，剥离原始 result 仅保留 hasResult + resultPreview；
 * - `run-badges`（ctx.doc，durable: false）：全局紧凑角标，仅统计本会话直接发起的 run（一级口径），
 *   带 `{ en, 'zh-CN' }` 本地化 `footerText` 与全局容量上限保护；
 * - `runs-signal`（ctx.doc，durable: false）：全局轻量信号 `{ rev, runningCount, standaloneRunningCount, tone, updatedAt }`，
 *   驱动工作流库实时刷新；`tone` 是工作流库入口的语义色（等待审批 warn > 运行中 accent > 静息 neutral），
 *   由 `sidebar.item` badge 的 `toneField` 读取（宿主对无语义色的计数徽标缺省按 warn 解释）；
 * - `upsertRun(run)` 增量 O(depth) 更新：仅重算 `run.conversationId` 及其祖先链的 runs 分片与单条角标，
 *   零全局排序与全站 JSON 重序列化，值相等跳过不发多余 SSE 事件。
 */
import { createHash } from 'node:crypto'
import { HelmxError, type ConversationSummary, type LocalizedText, type PluginDocHandle, type PluginSessionDocHandle, type ScreenActivityItem } from '@helmx/protocol'
import {
  type WorkflowRunSessionDocState,
  type WorkflowRunSummary,
  type WorkflowRunsSignalDocState,
} from '../contracts.js'
import {
  formatResultPreview,
  MAX_HEADER_NODES,
  slimNodeForHeader,
  slimProgressForHeader,
} from './runs/run-repository.js'

/** 单会话 runs 分片滑窗上限：始终保留全部 running，剩余槽位填充最新终态。 */
export const MAX_PROJECTED_RUNS_PER_CONVERSATION = 100
/** 单会话 runs sessionDoc 字节预算上限（严守宿主 2 MiB 硬顶之下，留出充裕余量）。 */
export const MAX_RUNS_SHARD_BYTES = 1_536 * 1024
/** 全局 run-badges 条目上限：优先保留 running/failed 活跃会话，超限按时间淘汰最早已完成会话条目。 */
export const MAX_RUN_BADGE_ENTRIES = 200
/** 全局 runs-signal 活跃进度心跳节流间隔（ms）。 */
const RUNS_SIGNAL_THROTTLE_MS = 1_000
/** 独立运行未读终态滑窗上限（超限淘汰最早未读条目）。 */
const MAX_UNREAD_STANDALONE_RUNS = 50
/** runs-signal 投影至全局活动总览的独立运行条目上限。 */
const MAX_WORKFLOW_ACTIVITY_ITEMS = 50
/** 宿主生命周期已终结（PluginHost 销毁 / 插件上下文过期或停用）：延迟回调晚于 dispose 触发时视为停机而非故障。 */
const isLifecycleTeardownError = (err: unknown): boolean =>
  err instanceof HelmxError &&
  (err.code === 'plugin_disabled' || err.code === 'plugin_context_expired' || err.code === 'plugin_host_disposed')
const ACTIVITY_SUBTITLE_MAX_CHARS = 120

const ERROR_PREVIEW_MAX_CHARS = 1024
const DESCRIPTION_PREVIEW_MAX_CHARS = 512

const WORKFLOW_ACTIVITY_LABELS = {
  blocked: { en: 'Awaiting approval', 'zh-CN': '等待审批' },
  working: { en: 'Running', 'zh-CN': '运行中' },
  failed: { en: 'Failed', 'zh-CN': '执行失败' },
  done: { en: 'Completed', 'zh-CN': '已完成' },
} as const satisfies Record<'blocked' | 'working' | 'failed' | 'done', LocalizedText>

export interface WorkflowLocalizedBadgeEntry {
  count: number
  tone: 'accent' | 'warn' | 'neutral'
  footerText?: LocalizedText
}

export interface WorkflowLocalizedBadgesDocState {
  byConversation: Record<string, WorkflowLocalizedBadgeEntry>
}

export interface RunsProjection {
  sync(): void
  upsertRun(run: WorkflowRunSummary): void
  beginStopping(): void
  isStopping(): boolean
  /** AskDoc 创建/结算后按语义键幂等刷新 runs-signal（计数不变、仅等待审批状态变化时同样推进 rev）。 */
  refreshRunsSignal(): void
  /** 将单条未读终态独立运行标记为已读，返回实际清除条数（0 或 1）。 */
  markStandaloneRunRead(runId: string): number
  /** 将全部未读终态独立运行标记为已读，返回实际清除条数。 */
  markAllStandaloneRunsRead(): number
  reprojectOnConversationTreeChange(): void
  reprojectOnConversationDeleted(deletedConversationId?: number, purgedRunIds?: readonly string[]): void
}

function truncateSingleLine(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`
}

function firstLinePreview(raw: string | undefined, maxChars = ACTIVITY_SUBTITLE_MAX_CHARS): string | undefined {
  if (raw === undefined) return undefined
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (firstLine === undefined) return undefined
  return truncateSingleLine(firstLine, maxChars)
}

export function slimProjectedRun(run: WorkflowRunSummary): WorkflowRunSummary {
  const { result, nodes, progress, ...rest } = run
  const hasResult = result !== undefined || run.hasResult === true
  const preview =
    result !== undefined ? formatResultPreview(result) : run.resultPreview
  const slimNodes =
    nodes !== undefined ? nodes.slice(0, MAX_HEADER_NODES).map((n) => slimNodeForHeader(n)) : undefined
  const slimProgress = slimProgressForHeader(progress)
  return {
    ...rest,
    ...(rest.description !== undefined
      ? { description: truncateSingleLine(rest.description, DESCRIPTION_PREVIEW_MAX_CHARS) }
      : {}),
    ...(rest.error !== undefined ? { error: truncateSingleLine(rest.error, ERROR_PREVIEW_MAX_CHARS) } : {}),
    hasResult,
    ...(hasResult && preview !== undefined && preview !== '' ? { resultPreview: preview } : {}),
    ...(slimNodes !== undefined ? { nodes: slimNodes } : {}),
    ...(slimProgress !== undefined && slimProgress.length > 0 ? { progress: slimProgress } : {}),
  }
}

/** `{"runs":[]}` plus one comma between adjacent elements: the only bytes outside the per-run JSON. */
const RUNS_SHARD_WRAPPER_BYTES = Buffer.byteLength('{"runs":[]}', 'utf8')
const RUNS_SHARD_SEPARATOR_BYTES = 1

export function enforceRunsShardByteBudget(
  runs: WorkflowRunSummary[],
  maxBytes = MAX_RUNS_SHARD_BYTES,
): { runs: WorkflowRunSummary[]; json: string } {
  const items = runs.map((run) => {
    const json = JSON.stringify(run) ?? 'null'
    return { run, json, bytes: Buffer.byteLength(json, 'utf8') }
  })
  let sum = 0
  for (const item of items) sum += item.bytes
  const totalBytes = () =>
    RUNS_SHARD_WRAPPER_BYTES + sum + Math.max(0, items.length - 1) * RUNS_SHARD_SEPARATOR_BYTES
  const resync = (item: (typeof items)[number]): void => {
    item.json = JSON.stringify(item.run)
    const next = Buffer.byteLength(item.json, 'utf8')
    sum += next - item.bytes
    item.bytes = next
  }
  const assemble = (): { runs: WorkflowRunSummary[]; json: string } => ({
    runs: items.map((item) => item.run),
    json: `{"runs":[${items.map((item) => item.json).join(',')}]}`,
  })

  if (totalBytes() <= maxBytes) return assemble()

  // Phase 1: drop oldest terminal runs first while keeping running runs intact.
  for (let i = items.length - 1; i >= 0 && totalBytes() > maxBytes; i--) {
    const item = items[i]
    if (item !== undefined && item.run.status !== 'running') {
      sum -= item.bytes
      items.splice(i, 1)
    }
  }
  if (totalBytes() <= maxBytes) return assemble()

  // Phase 2: strip progress and cap nodes on remaining runs from oldest to newest.
  for (const item of items) item.run = { ...item.run }
  for (let i = items.length - 1; i >= 0 && totalBytes() > maxBytes; i--) {
    const item = items[i]
    if (item === undefined) continue
    const r = item.run
    delete r.progress
    if (r.nodes !== undefined && r.nodes.length > 16) {
      r.nodes = r.nodes.slice(-16)
    }
    resync(item)
  }
  for (let i = items.length - 1; i >= 0 && totalBytes() > maxBytes; i--) {
    const item = items[i]
    if (item === undefined) continue
    delete item.run.nodes
    resync(item)
  }
  while (items.length > 0 && totalBytes() > maxBytes) {
    const popped = items.pop()
    if (popped !== undefined) sum -= popped.bytes
  }
  return assemble()
}

function digestOfJson(json: string): string {
  return createHash('sha256').update(json, 'utf8').digest('hex')
}

function selectProjectedRuns(convRuns: WorkflowRunSummary[]): WorkflowRunSummary[] {
  if (convRuns.length <= MAX_PROJECTED_RUNS_PER_CONVERSATION) return convRuns
  const running = convRuns.filter((r) => r.status === 'running')
  if (running.length >= MAX_PROJECTED_RUNS_PER_CONVERSATION) {
    return running.slice(0, MAX_PROJECTED_RUNS_PER_CONVERSATION)
  }
  const remaining = MAX_PROJECTED_RUNS_PER_CONVERSATION - running.length
  const terminals = convRuns.filter((r) => r.status !== 'running').slice(0, remaining)
  return [...running, ...terminals].sort((a, b) => b.createdAt - a.createdAt)
}

function computeBadge(directRuns: WorkflowRunSummary[]): WorkflowLocalizedBadgeEntry | undefined {
  if (directRuns.length === 0) return undefined
  let running = 0
  let failed = 0
  for (const r of directRuns) {
    if (r.status === 'running') running++
    else if (r.status === 'failed') failed++
  }
  const tone: WorkflowLocalizedBadgeEntry['tone'] =
    running > 0 ? 'accent' : failed > 0 ? 'warn' : 'neutral'
  if (running === 0 && failed === 0) {
    return { count: directRuns.length, tone }
  }
  const en = [running > 0 ? `${running} running` : '', failed > 0 ? `${failed} failed` : '']
    .filter((s) => s !== '')
    .join(' · ')
  const zh = [running > 0 ? `${running} 运行中` : '', failed > 0 ? `${failed} 失败` : '']
    .filter((s) => s !== '')
    .join(' · ')
  return {
    count: directRuns.length,
    tone,
    footerText: { en, 'zh-CN': zh },
  }
}

/** runs-signal 等待审批判定读取的会话字段（内核中 `status === 'blocked'` 当且仅当 `pendingAskCount > 0`）。 */
type RunsSignalConversationSource = Pick<
  ConversationSummary,
  'id' | 'parentConversationId' | 'status' | 'pendingAskCount'
>

interface RunsSignalCounts {
  runningCount: number
  standaloneRunningCount: number
  /** 载体会话或节点会话挂起 AskDoc（等待人工审批）的独立运行数。 */
  standaloneBlockedCount: number
}

interface RunsSignalState {
  counts: RunsSignalCounts
  activityItems: ScreenActivityItem[]
}

/** 独立运行归属的会话 ID：载体会话 + 节点会话（与运行列表 `resolveRunDisplayStatus` 同判据）。 */
function standaloneRunConversationIds(
  run: Pick<WorkflowRunSummary, 'carrierConversationId' | 'nodes'>,
): number[] {
  const ids: number[] = []
  if (run.carrierConversationId !== undefined) ids.push(run.carrierConversationId)
  for (const node of run.nodes ?? []) {
    if (node.conversationId !== undefined) ids.push(node.conversationId)
  }
  return ids
}

function runsSignalKey(state: RunsSignalState): string {
  return `${state.counts.runningCount}:${state.counts.standaloneRunningCount}:${state.counts.standaloneBlockedCount}:${JSON.stringify(state.activityItems)}`
}

/** 工作流库入口语义色：等待审批 > 运行中 > 静息（宿主 SidebarBadgeTone 子集）。 */
function runsSignalTone(counts: RunsSignalCounts): WorkflowRunsSignalDocState['tone'] {
  if (counts.standaloneBlockedCount > 0) return 'warn'
  if (counts.standaloneRunningCount > 0) return 'accent'
  return 'neutral'
}

function compareRunsDesc(a: WorkflowRunSummary, b: WorkflowRunSummary): number {
  return b.createdAt - a.createdAt || a.id.localeCompare(b.id)
}

function standaloneActivityTitle(run: WorkflowRunSummary): string {
  const presetName = run.presetName?.trim()
  if (presetName !== undefined && presetName !== '') return presetName
  const name = run.name.trim()
  return name !== '' ? name : run.id
}

function standaloneRemoteNodeSubtitle(run: WorkflowRunSummary): string | undefined {
  const nodeId = run.nodeId?.trim()
  return nodeId !== undefined && nodeId !== '' && nodeId !== 'local' ? nodeId : undefined
}

function buildStandaloneActivityItem(
  run: WorkflowRunSummary,
  tone: 'blocked' | 'working' | 'failed' | 'done',
): ScreenActivityItem {
  let subtitle: string | undefined
  if (tone === 'blocked' || tone === 'working') {
    subtitle = standaloneRemoteNodeSubtitle(run)
  } else if (tone === 'failed') {
    subtitle = firstLinePreview(run.error)
  } else {
    const rawPreview =
      run.resultPreview ?? (run.result !== undefined ? formatResultPreview(run.result) : undefined)
    subtitle = firstLinePreview(rawPreview)
  }
  return {
    id: run.id,
    title: standaloneActivityTitle(run),
    ...(subtitle !== undefined ? { subtitle } : {}),
    statusTone: tone,
    statusLabel: WORKFLOW_ACTIVITY_LABELS[tone],
  }
}

export function createRunsProjection(deps: {
  runsDoc: PluginSessionDocHandle<WorkflowRunSessionDocState>
  badgesDoc: PluginDocHandle<WorkflowLocalizedBadgesDocState>
  runsSignalDoc?: PluginDocHandle<WorkflowRunsSignalDocState>
  listRuns: () => WorkflowRunSummary[]
  listConversations: () => RunsSignalConversationSource[]
}): RunsProjection {
  const { runsDoc, badgesDoc, runsSignalDoc } = deps

  let stopping = false
  let hydrated = false
  const runsById = new Map<string, WorkflowRunSummary>()
  const directRunsByConv = new Map<number, Set<string>>()

  // 会话树快照（由 sync / conversation 事件维护，增量 upsert 直接查表）。
  const parentByConv = new Map<number, number | undefined>()
  const childrenByConv = new Map<number, Set<number>>()
  let conversationTreeFingerprint = ''

  // 轻量全局信号文档状态（驱动工作流库实时刷新、入口语义色与全局活动总览）。
  let signalRev = 0
  let lastSignalCountsKey = ''
  let lastSignalAt = 0
  let signalTimer: ReturnType<typeof setTimeout> | undefined
  // 内存瞬态未读独立运行集合（不持久化，避免重启后历史终态刷屏）。
  const unreadStandaloneRunIds = new Set<string>()

  function clearSignalTimer(): void {
    if (signalTimer !== undefined) {
      clearTimeout(signalTimer)
      signalTimer = undefined
    }
  }

  function trackUnreadStandaloneRun(runId: string): void {
    unreadStandaloneRunIds.delete(runId)
    unreadStandaloneRunIds.add(runId)
    while (unreadStandaloneRunIds.size > MAX_UNREAD_STANDALONE_RUNS) {
      const oldest = unreadStandaloneRunIds.values().next().value
      if (oldest === undefined) break
      unreadStandaloneRunIds.delete(oldest)
    }
  }

  function isEligibleUnreadStandaloneRun(run: WorkflowRunSummary | undefined): run is WorkflowRunSummary {
    return (
      run !== undefined &&
      run.conversationId === undefined &&
      run.resumedByRunId === undefined &&
      (run.status === 'completed' || run.status === 'failed')
    )
  }

  function updateUnreadStandaloneRun(prev: WorkflowRunSummary | undefined, run: WorkflowRunSummary): boolean {
    if (run.conversationId !== undefined) {
      return unreadStandaloneRunIds.delete(run.id)
    }
    if (run.resumedByRunId !== undefined || run.status === 'running' || run.status === 'aborted') {
      return unreadStandaloneRunIds.delete(run.id)
    }
    if (prev?.status === 'running' && (run.status === 'completed' || run.status === 'failed')) {
      const had = unreadStandaloneRunIds.has(run.id)
      trackUnreadStandaloneRun(run.id)
      return !had
    }
    return false
  }

  function currentRunsSignalState(): RunsSignalState {
    const counts: RunsSignalCounts = { runningCount: 0, standaloneRunningCount: 0, standaloneBlockedCount: 0 }
    const standaloneRuns: WorkflowRunSummary[] = []
    for (const run of runsById.values()) {
      if (run.status !== 'running') continue
      counts.runningCount++
      if (run.conversationId === undefined) standaloneRuns.push(run)
    }
    counts.standaloneRunningCount = standaloneRuns.length

    const blockedStandalone: WorkflowRunSummary[] = []
    const workingStandalone: WorkflowRunSummary[] = []
    if (standaloneRuns.length > 0) {
      // 仅在存在独立运行时读取一次会话快照：归属会话有待处理 AskDoc 即等待审批。
      const ownerIds = new Set(standaloneRuns.flatMap(standaloneRunConversationIds))
      const awaitingConversationIds = new Set<number>()
      for (const conversation of deps.listConversations()) {
        if (ownerIds.has(conversation.id) && (conversation.pendingAskCount > 0 || conversation.status === 'blocked')) {
          awaitingConversationIds.add(conversation.id)
        }
      }
      for (const run of standaloneRuns) {
        if (standaloneRunConversationIds(run).some((id) => awaitingConversationIds.has(id))) {
          counts.standaloneBlockedCount++
          blockedStandalone.push(run)
        } else {
          workingStandalone.push(run)
        }
      }
    }

    const unreadFailed: WorkflowRunSummary[] = []
    const unreadCompleted: WorkflowRunSummary[] = []
    for (const runId of unreadStandaloneRunIds) {
      const run = runsById.get(runId)
      if (!isEligibleUnreadStandaloneRun(run)) continue
      if (run.status === 'failed') unreadFailed.push(run)
      else unreadCompleted.push(run)
    }

    blockedStandalone.sort(compareRunsDesc)
    workingStandalone.sort(compareRunsDesc)
    unreadFailed.sort(compareRunsDesc)
    unreadCompleted.sort(compareRunsDesc)

    const activityItems: ScreenActivityItem[] = [
      ...blockedStandalone.map((run) => buildStandaloneActivityItem(run, 'blocked')),
      ...workingStandalone.map((run) => buildStandaloneActivityItem(run, 'working')),
      ...unreadFailed.map((run) => buildStandaloneActivityItem(run, 'failed')),
      ...unreadCompleted.map((run) => buildStandaloneActivityItem(run, 'done')),
    ].slice(0, MAX_WORKFLOW_ACTIVITY_ITEMS)

    return { counts, activityItems }
  }

  function writeSignalDoc(state: RunsSignalState): void {
    clearSignalTimer()
    if (stopping || runsSignalDoc === undefined) return
    const now = Date.now()
    signalRev += 1
    lastSignalCountsKey = runsSignalKey(state)
    lastSignalAt = now
    runsSignalDoc.set({
      rev: signalRev,
      runningCount: state.counts.runningCount,
      standaloneRunningCount: state.counts.standaloneRunningCount,
      tone: runsSignalTone(state.counts),
      activityItems: state.activityItems,
      updatedAt: now,
    })
  }

  function publishRunsSignal(immediate: boolean): void {
    if (stopping || runsSignalDoc === undefined) return
    const state = currentRunsSignalState()
    if (immediate || runsSignalKey(state) !== lastSignalCountsKey) {
      writeSignalDoc(state)
      return
    }
    if (state.counts.runningCount === 0) return
    const elapsed = Date.now() - lastSignalAt
    if (elapsed >= RUNS_SIGNAL_THROTTLE_MS) {
      writeSignalDoc(state)
      return
    }
    if (signalTimer === undefined) {
      signalTimer = setTimeout(() => {
        signalTimer = undefined
        if (stopping) return
        try {
          writeSignalDoc(currentRunsSignalState())
        } catch (error) {
          // Why: `PluginHost.dispose()` 先置 `disposed` 再异步排到服务 `stop()`（`beginStopping` 尚未执行），
          // 该 unref 定时器可能在中间的 await 窗口到期；此时宿主已不可写，视为停机而非未处理异常冒泡。
          if (isLifecycleTeardownError(error)) {
            stopping = true
            return
          }
          throw error
        }
      }, RUNS_SIGNAL_THROTTLE_MS - elapsed)
      signalTimer.unref?.()
    }
  }

  function refreshRunsSignal(): void {
    if (stopping || runsSignalDoc === undefined) return
    const state = currentRunsSignalState()
    if (runsSignalKey(state) !== lastSignalCountsKey) writeSignalDoc(state)
  }

  function markStandaloneRunRead(runId: string): number {
    if (stopping) return 0
    if (!unreadStandaloneRunIds.delete(runId)) return 0
    refreshRunsSignal()
    return 1
  }

  function markAllStandaloneRunsRead(): number {
    if (stopping) return 0
    const cleared = unreadStandaloneRunIds.size
    if (cleared === 0) return 0
    unreadStandaloneRunIds.clear()
    refreshRunsSignal()
    return cleared
  }

  // 幂等写缓存：每会话 runs SHA-256 摘要、每会话 badge 与最近活跃时间戳。
  const writtenRunsDigestByConv = new Map<number, string>()
  const badgesByConv: WorkflowLocalizedBadgesDocState['byConversation'] = {}
  const writtenBadgeJsonByConv = new Map<number, string>()
  const badgeUpdatedAtByConv = new Map<number, number>()
  let badgesInitialized = false

  function evictRunFromIndex(runId: string): void {
    unreadStandaloneRunIds.delete(runId)
    const existing = runsById.get(runId)
    if (existing === undefined) return
    runsById.delete(runId)
    if (existing.conversationId !== undefined) {
      const set = directRunsByConv.get(existing.conversationId)
      if (set !== undefined) {
        set.delete(runId)
        if (set.size === 0) directRunsByConv.delete(existing.conversationId)
      }
    }
  }

  function deleteRunsDocShardSafe(convId: number): void {
    try {
      runsDoc.delete?.(convId)
    } catch {
      // Ignore 404/not_found when session doc shard was already evicted by kernel.
    }
  }

  function indexRun(run: WorkflowRunSummary): number | undefined {
    const prev = runsById.get(run.id)
    const prevConvId = prev !== undefined && prev.conversationId !== run.conversationId ? prev.conversationId : undefined
    if (prevConvId !== undefined) {
      const oldSet = directRunsByConv.get(prevConvId)
      if (oldSet !== undefined) {
        oldSet.delete(run.id)
        if (oldSet.size === 0) directRunsByConv.delete(prevConvId)
      }
    }
    runsById.set(run.id, run)
    if (run.conversationId !== undefined) {
      let set = directRunsByConv.get(run.conversationId)
      if (set === undefined) {
        set = new Set<string>()
        directRunsByConv.set(run.conversationId, set)
      }
      set.add(run.id)
    }
    return prevConvId
  }

  function hydrateFromListRuns(): void {
    runsById.clear()
    directRunsByConv.clear()
    for (const run of deps.listRuns()) indexRun(run)
    // 启动/全量对齐绝不把历史终态补标为未读；同时剔除已删除、被接管或不再合格的瞬态未读 ID。
    for (const runId of [...unreadStandaloneRunIds]) {
      if (!isEligibleUnreadStandaloneRun(runsById.get(runId))) {
        unreadStandaloneRunIds.delete(runId)
      }
    }
    hydrated = true
  }

  function computeConversationTreeFingerprint(
    conversations: ReadonlyArray<{ id: number; parentConversationId?: number }>,
  ): string {
    return JSON.stringify(
      conversations.map((c) => [c.id, c.parentConversationId ?? null] as const).sort((a, b) => a[0] - b[0]),
    )
  }

  function clearBadgeEntry(convId: number, key = String(convId)): void {
    delete badgesByConv[key]
    writtenBadgeJsonByConv.delete(convId)
    badgeUpdatedAtByConv.delete(convId)
  }

  function refreshConversationTree(): void {
    parentByConv.clear()
    childrenByConv.clear()
    const conversations = deps.listConversations()
    for (const c of conversations) {
      parentByConv.set(c.id, c.parentConversationId)
    }
    for (const c of conversations) {
      const parent = c.parentConversationId
      if (parent !== undefined && parent !== c.id && parentByConv.has(parent)) {
        let children = childrenByConv.get(parent)
        if (children === undefined) {
          children = new Set<number>()
          childrenByConv.set(parent, children)
        }
        children.add(c.id)
      }
    }
    conversationTreeFingerprint = computeConversationTreeFingerprint(conversations)
  }

  function ancestorsOf(convId: number): number[] {
    const chain: number[] = []
    const visited = new Set<number>([convId])
    let current = parentByConv.get(convId)
    while (current !== undefined && !visited.has(current) && parentByConv.has(current)) {
      visited.add(current)
      chain.push(current)
      current = parentByConv.get(current)
    }
    return chain
  }

  function collectSubtreeRuns(rootConvId: number): WorkflowRunSummary[] {
    const collected: WorkflowRunSummary[] = []
    const seenConvs = new Set<number>([rootConvId])
    const queue: number[] = [rootConvId]
    for (let head = 0; head < queue.length; head++) {
      const id = queue[head]
      if (id === undefined) continue
      const direct = directRunsByConv.get(id)
      if (direct !== undefined) {
        for (const runId of direct) {
          const run = runsById.get(runId)
          if (run !== undefined) collected.push(run)
        }
      }
      const children = childrenByConv.get(id)
      if (children !== undefined) {
        for (const childId of children) {
          if (!seenConvs.has(childId)) {
            seenConvs.add(childId)
            queue.push(childId)
          }
        }
      }
    }
    collected.sort((a, b) => b.createdAt - a.createdAt)
    return collected
  }

  function writeRunsShard(convId: number): void {
    const slimmed = selectProjectedRuns(collectSubtreeRuns(convId)).map(slimProjectedRun)
    const { runs: projectedRuns, json } = enforceRunsShardByteBudget(slimmed)
    const digest = `${json.length}:${digestOfJson(json)}`
    if (writtenRunsDigestByConv.get(convId) === digest) return
    runsDoc.set(convId, { runs: projectedRuns })
    writtenRunsDigestByConv.set(convId, digest)
  }

  function updateBadgeForConversation(convId: number): boolean {
    const key = String(convId)
    if (!parentByConv.has(convId)) {
      if (key in badgesByConv) {
        clearBadgeEntry(convId, key)
        return true
      }
      return false
    }
    const directIds = directRunsByConv.get(convId)
    const directRuns: WorkflowRunSummary[] = []
    let latestMs = 0
    if (directIds !== undefined) {
      for (const runId of directIds) {
        const r = runsById.get(runId)
        if (r !== undefined) {
          directRuns.push(r)
          latestMs = Math.max(latestMs, r.updatedAt, r.createdAt)
        }
      }
    }
    const next = computeBadge(directRuns)
    const nextJson = next === undefined ? '' : JSON.stringify(next)
    if (next !== undefined) badgeUpdatedAtByConv.set(convId, latestMs)
    if (writtenBadgeJsonByConv.get(convId) === nextJson) return false
    if (next === undefined) {
      clearBadgeEntry(convId, key)
    } else {
      badgesByConv[key] = next
      writtenBadgeJsonByConv.set(convId, nextJson)
    }
    return true
  }

  function pruneExcessTerminalBadges(): boolean {
    const keys = Object.keys(badgesByConv)
    if (keys.length <= MAX_RUN_BADGE_ENTRIES) return false
    const terminalKeys = keys.filter((key) => badgesByConv[key]?.tone === 'neutral')
    if (terminalKeys.length === 0) return false
    terminalKeys.sort(
      (a, b) => (badgeUpdatedAtByConv.get(Number(a)) ?? 0) - (badgeUpdatedAtByConv.get(Number(b)) ?? 0),
    )
    const excess = keys.length - MAX_RUN_BADGE_ENTRIES
    let evicted = false
    for (let i = 0; i < terminalKeys.length && i < excess; i += 1) {
      const key = terminalKeys[i]
      if (key === undefined) continue
      clearBadgeEntry(Number(key), key)
      evicted = true
    }
    return evicted
  }

  function flushBadges(dirty: boolean): void {
    const pruned = pruneExcessTerminalBadges()
    if (!dirty && !pruned && badgesInitialized) return
    badgesInitialized = true
    badgesDoc.set({ byConversation: { ...badgesByConv } })
  }

  function projectAll(): void {
    refreshConversationTree()

    const targetConvs = new Set<number>()
    for (const convId of directRunsByConv.keys()) {
      if (!parentByConv.has(convId)) continue
      targetConvs.add(convId)
      for (const anc of ancestorsOf(convId)) targetConvs.add(anc)
    }
    for (const convId of [...writtenRunsDigestByConv.keys()]) {
      if (!parentByConv.has(convId)) {
        writtenRunsDigestByConv.delete(convId)
        deleteRunsDocShardSafe(convId)
      } else {
        targetConvs.add(convId)
      }
    }
    for (const convId of targetConvs) {
      writeRunsShard(convId)
    }

    let badgeDirty = false
    const badgeCandidates = new Set<number>([...directRunsByConv.keys(), ...writtenBadgeJsonByConv.keys()])
    for (const convId of badgeCandidates) {
      if (updateBadgeForConversation(convId)) badgeDirty = true
    }
    flushBadges(badgeDirty)
  }

  function sync(): void {
    if (stopping) return
    hydrateFromListRuns()
    projectAll()
    publishRunsSignal(true)
  }

  function upsertRun(run: WorkflowRunSummary): void {
    if (stopping) return
    if (!hydrated) {
      hydrateFromListRuns()
      const prev = runsById.get(run.id)
      indexRun(run)
      updateUnreadStandaloneRun(prev, run)
      projectAll()
      publishRunsSignal(true)
      return
    }
    const prev = runsById.get(run.id)
    const prevConvId = indexRun(run)
    const unreadChanged = updateUnreadStandaloneRun(prev, run)
    if (run.conversationId !== undefined && !parentByConv.has(run.conversationId)) {
      refreshConversationTree()
    }
    const changedConvs = [run.conversationId, prevConvId].filter((id): id is number => id !== undefined)
    if (changedConvs.length > 0) {
      const affectedShards = new Set<number>()
      for (const convId of changedConvs) {
        if (parentByConv.has(convId)) {
          affectedShards.add(convId)
          for (const anc of ancestorsOf(convId)) affectedShards.add(anc)
        }
      }
      for (const convId of affectedShards) writeRunsShard(convId)
      let badgeDirty = false
      for (const convId of changedConvs) {
        if (updateBadgeForConversation(convId)) badgeDirty = true
      }
      flushBadges(badgeDirty)
    }
    const immediateSignal =
      prev === undefined ||
      prev.status !== run.status ||
      prev.carrierConversationId !== run.carrierConversationId ||
      prevConvId !== undefined ||
      unreadChanged
    publishRunsSignal(immediateSignal)
  }

  function reprojectOnConversationTreeChange(): void {
    if (stopping) return
    try {
      const fingerprint = computeConversationTreeFingerprint(deps.listConversations())
      if (fingerprint === conversationTreeFingerprint) return
      if (!hydrated) hydrateFromListRuns()
      projectAll()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`builtin:workflow: 会话树变化后的 runs 投影失败: ${message}\n`)
    }
  }

  function reprojectOnConversationDeleted(
    deletedConversationId?: number,
    purgedRunIds?: readonly string[],
  ): void {
    if (stopping) return
    try {
      if (!hydrated) hydrateFromListRuns()
      if (purgedRunIds !== undefined) {
        for (const runId of purgedRunIds) evictRunFromIndex(runId)
      }
      if (deletedConversationId !== undefined) {
        const direct = directRunsByConv.get(deletedConversationId)
        if (direct !== undefined) {
          for (const runId of [...direct]) {
            const run = runsById.get(runId)
            if (run === undefined || run.status !== 'running') {
              evictRunFromIndex(runId)
            }
          }
        }
        writtenRunsDigestByConv.delete(deletedConversationId)
        deleteRunsDocShardSafe(deletedConversationId)
      }
      projectAll()
      publishRunsSignal(true)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`builtin:workflow: 会话删除后的 runs 投影失败: ${message}\n`)
    }
  }

  return {
    sync,
    upsertRun,
    beginStopping: () => {
      stopping = true
      clearSignalTimer()
    },
    isStopping: () => stopping,
    refreshRunsSignal,
    markStandaloneRunRead,
    markAllStandaloneRunsRead,
    reprojectOnConversationTreeChange,
    reprojectOnConversationDeleted,
  }
}
