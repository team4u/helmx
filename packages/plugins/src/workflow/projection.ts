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
import type {
  ConversationSummary,
  LocalizedText,
  PluginDocHandle,
  PluginSessionDocHandle,
} from '@helmx/protocol'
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

const ERROR_PREVIEW_MAX_CHARS = 1024
const DESCRIPTION_PREVIEW_MAX_CHARS = 512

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
  reprojectOnConversationTreeChange(): void
  reprojectOnConversationDeleted(deletedConversationId?: number, purgedRunIds?: readonly string[]): void
}

function truncateSingleLine(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`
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

function runsSignalKey(counts: RunsSignalCounts): string {
  return `${counts.runningCount}:${counts.standaloneRunningCount}:${counts.standaloneBlockedCount}`
}

/** 工作流库入口语义色：等待审批 > 运行中 > 静息（宿主 SidebarBadgeTone 子集）。 */
function runsSignalTone(counts: RunsSignalCounts): WorkflowRunsSignalDocState['tone'] {
  if (counts.standaloneBlockedCount > 0) return 'warn'
  if (counts.standaloneRunningCount > 0) return 'accent'
  return 'neutral'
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

  // 轻量全局信号文档状态（恒定 < 120 字节，驱动工作流库实时刷新与入口语义色）。
  let signalRev = 0
  let lastSignalCountsKey = ''
  let lastSignalAt = 0
  let signalTimer: ReturnType<typeof setTimeout> | undefined

  function clearSignalTimer(): void {
    if (signalTimer !== undefined) {
      clearTimeout(signalTimer)
      signalTimer = undefined
    }
  }

  function currentRunningCounts(): RunsSignalCounts {
    const counts: RunsSignalCounts = { runningCount: 0, standaloneRunningCount: 0, standaloneBlockedCount: 0 }
    const standaloneRuns: WorkflowRunSummary[] = []
    for (const run of runsById.values()) {
      if (run.status !== 'running') continue
      counts.runningCount++
      if (run.conversationId === undefined) standaloneRuns.push(run)
    }
    counts.standaloneRunningCount = standaloneRuns.length
    if (standaloneRuns.length === 0) return counts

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
      }
    }
    return counts
  }

  function writeSignalDoc(counts: RunsSignalCounts): void {
    clearSignalTimer()
    if (stopping || runsSignalDoc === undefined) return
    const now = Date.now()
    signalRev += 1
    lastSignalCountsKey = runsSignalKey(counts)
    lastSignalAt = now
    runsSignalDoc.set({
      rev: signalRev,
      runningCount: counts.runningCount,
      standaloneRunningCount: counts.standaloneRunningCount,
      tone: runsSignalTone(counts),
      updatedAt: now,
    })
  }

  function publishRunsSignal(immediate: boolean): void {
    if (stopping || runsSignalDoc === undefined) return
    const counts = currentRunningCounts()
    if (immediate || runsSignalKey(counts) !== lastSignalCountsKey) {
      writeSignalDoc(counts)
      return
    }
    if (counts.runningCount === 0) return
    const elapsed = Date.now() - lastSignalAt
    if (elapsed >= RUNS_SIGNAL_THROTTLE_MS) {
      writeSignalDoc(counts)
      return
    }
    if (signalTimer === undefined) {
      signalTimer = setTimeout(() => {
        signalTimer = undefined
        if (stopping) return
        writeSignalDoc(currentRunningCounts())
      }, RUNS_SIGNAL_THROTTLE_MS - elapsed)
      signalTimer.unref?.()
    }
  }

  function refreshRunsSignal(): void {
    if (stopping || runsSignalDoc === undefined) return
    const counts = currentRunningCounts()
    if (runsSignalKey(counts) !== lastSignalCountsKey) writeSignalDoc(counts)
  }

  // 幂等写缓存：每会话 runs SHA-256 摘要、每会话 badge 与最近活跃时间戳。
  const writtenRunsDigestByConv = new Map<number, string>()
  const badgesByConv: WorkflowLocalizedBadgesDocState['byConversation'] = {}
  const writtenBadgeJsonByConv = new Map<number, string>()
  const badgeUpdatedAtByConv = new Map<number, number>()
  let badgesInitialized = false

  function evictRunFromIndex(runId: string): void {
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
    hydrated = true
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
    conversationTreeFingerprint = JSON.stringify(
      conversations
        .map((c) => [c.id, c.parentConversationId ?? null] as const)
        .sort((a, b) => a[0] - b[0]),
    )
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
        delete badgesByConv[key]
        writtenBadgeJsonByConv.delete(convId)
        badgeUpdatedAtByConv.delete(convId)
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
      delete badgesByConv[key]
      writtenBadgeJsonByConv.delete(convId)
      badgeUpdatedAtByConv.delete(convId)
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
      const convId = Number(key)
      delete badgesByConv[key]
      writtenBadgeJsonByConv.delete(convId)
      badgeUpdatedAtByConv.delete(convId)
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
      indexRun(run)
      projectAll()
      publishRunsSignal(true)
      return
    }
    const prev = runsById.get(run.id)
    const prevConvId = indexRun(run)
    if (run.conversationId !== undefined) {
      if (!parentByConv.has(run.conversationId)) {
        refreshConversationTree()
      }
      const affectedShards = new Set<number>()
      if (parentByConv.has(run.conversationId)) {
        affectedShards.add(run.conversationId)
        for (const anc of ancestorsOf(run.conversationId)) affectedShards.add(anc)
      }
      if (prevConvId !== undefined && parentByConv.has(prevConvId)) {
        affectedShards.add(prevConvId)
        for (const anc of ancestorsOf(prevConvId)) affectedShards.add(anc)
      }
      for (const convId of affectedShards) {
        writeRunsShard(convId)
      }
      let badgeDirty = updateBadgeForConversation(run.conversationId)
      if (prevConvId !== undefined && updateBadgeForConversation(prevConvId)) badgeDirty = true
      flushBadges(badgeDirty)
    } else if (prevConvId !== undefined) {
      const affectedShards = new Set<number>()
      if (parentByConv.has(prevConvId)) {
        affectedShards.add(prevConvId)
        for (const anc of ancestorsOf(prevConvId)) affectedShards.add(anc)
      }
      for (const convId of affectedShards) {
        writeRunsShard(convId)
      }
      flushBadges(updateBadgeForConversation(prevConvId))
    }
    const immediateSignal =
      prev === undefined ||
      prev.status !== run.status ||
      prev.carrierConversationId !== run.carrierConversationId ||
      prevConvId !== undefined
    publishRunsSignal(immediateSignal)
  }

  function reprojectOnConversationTreeChange(): void {
    if (stopping) return
    try {
      const fingerprint = JSON.stringify(
        deps
          .listConversations()
          .map((c) => [c.id, c.parentConversationId ?? null] as const)
          .sort((a, b) => a[0] - b[0]),
      )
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
    reprojectOnConversationTreeChange,
    reprojectOnConversationDeleted,
  }
}
