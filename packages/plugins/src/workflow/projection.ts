/**
 * builtin:workflow run 投影与会话分片文档（真增量 O(depth) 重投影）。
 */
import { createHash } from 'node:crypto'
import {
  HelmxError,
  type ConversationSummary,
  type LocalizedText,
  type PluginDocHandle,
  type PluginSessionDocHandle,
  type ScreenActivityItem,
} from '@helmx/protocol'
import type { WorkflowRunSessionDocState, WorkflowRunSummary, WorkflowRunsSignalDocState } from '../contracts.js'
import {
  compactObj,
  formatResultPreview,
  slimNodesForHeader,
  slimPhases,
  slimProgressForHeader,
  truncateText,
} from './runs/run-repository.js'

export const MAX_PROJECTED_RUNS_PER_CONVERSATION = 100
export const MAX_RUNS_SHARD_BYTES = 1_536 * 1024
export const MAX_RUN_BADGE_ENTRIES = 200

const RUNS_SIGNAL_THROTTLE_MS = 1_000
const MAX_UNREAD_STANDALONE_RUNS = 50
const MAX_WORKFLOW_ACTIVITY_ITEMS = 50
const ACTIVITY_SUBTITLE_MAX_CHARS = 120
const ERROR_PREVIEW_MAX_CHARS = 1024
const DESCRIPTION_PREVIEW_MAX_CHARS = 512
const RUNS_SHARD_WRAPPER_BYTES = Buffer.byteLength('{"runs":[]}', 'utf8')

const isLifecycleTeardownError = (err: unknown): boolean =>
  err instanceof HelmxError &&
  (err.code === 'plugin_disabled' || err.code === 'plugin_context_expired' || err.code === 'plugin_host_disposed')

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
  refreshRunsSignal(): void
  markStandaloneRunRead(runId: string): number
  markAllStandaloneRunsRead(): number
  reprojectOnConversationTreeChange(): void
  reprojectOnConversationDeleted(deletedConversationId?: number, purgedRunIds?: readonly string[]): void
}

function firstLinePreview(raw: string | undefined, maxChars = ACTIVITY_SUBTITLE_MAX_CHARS): string | undefined {
  if (raw === undefined) return undefined
  const first = raw.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0)
  return first === undefined ? undefined : truncateText(first, maxChars)
}

export function slimProjectedRun(run: WorkflowRunSummary): WorkflowRunSummary {
  const { result, nodes, progress, liveOutput: _output, args: _args, argsRedacted: _argsRedacted, ...rest } = run
  const hasResult = result !== undefined || run.hasResult === true
  const preview = run.resultPreview ?? (result !== undefined ? formatResultPreview(result) : undefined)
  const slimProgress = slimProgressForHeader(progress)
  return compactObj({
    ...rest,
    name: truncateText(rest.name, DESCRIPTION_PREVIEW_MAX_CHARS),
    presetName: rest.presetName === undefined ? undefined : truncateText(rest.presetName, DESCRIPTION_PREVIEW_MAX_CHARS),
    journalIoErrors: rest.journalIoErrors?.slice(-8).map((error) => truncateText(error, ERROR_PREVIEW_MAX_CHARS)),
    phases: slimPhases(rest.phases),
    description: rest.description !== undefined ? truncateText(rest.description, DESCRIPTION_PREVIEW_MAX_CHARS) : undefined,
    error: rest.error !== undefined ? truncateText(rest.error, ERROR_PREVIEW_MAX_CHARS) : undefined,
    hasResult,
    resultPreview: hasResult && preview !== undefined && preview !== '' ? truncateText(preview, DESCRIPTION_PREVIEW_MAX_CHARS) : undefined,
    nodes: slimNodesForHeader(nodes),
    progress: slimProgress !== undefined && slimProgress.length > 0 ? slimProgress : undefined,
  })
}

export function enforceRunsShardByteBudget(
  runs: WorkflowRunSummary[],
  maxBytes = MAX_RUNS_SHARD_BYTES,
): { runs: WorkflowRunSummary[]; json: string } {
  const items = runs.map((run) => {
    const json = JSON.stringify(run) ?? 'null'
    return { run, json, bytes: Buffer.byteLength(json, 'utf8') }
  })
  let sum = items.reduce((acc, item) => acc + item.bytes, 0)
  const totalBytes = () => RUNS_SHARD_WRAPPER_BYTES + sum + Math.max(0, items.length - 1)
  const resync = (item: (typeof items)[number]): void => {
    item.json = JSON.stringify(item.run)
    const next = Buffer.byteLength(item.json, 'utf8')
    sum += next - item.bytes
    item.bytes = next
  }
  const assemble = () => ({ runs: items.map((i) => i.run), json: `{"runs":[${items.map((i) => i.json).join(',')}]}` })

  if (totalBytes() <= maxBytes) return assemble()
  for (let i = items.length - 1; i >= 0 && totalBytes() > maxBytes; i--) {
    if (items[i]!.run.status !== 'running') {
      sum -= items[i]!.bytes
      items.splice(i, 1)
    }
  }
  if (totalBytes() <= maxBytes) return assemble()
  for (const item of items) item.run = { ...item.run }
  for (let i = items.length - 1; i >= 0 && totalBytes() > maxBytes; i--) {
    const r = items[i]!.run
    delete r.progress
    if (r.nodes !== undefined && r.nodes.length > 16) r.nodes = r.nodes.slice(-16)
    resync(items[i]!)
  }
  for (let i = items.length - 1; i >= 0 && totalBytes() > maxBytes; i--) {
    delete items[i]!.run.nodes
    resync(items[i]!)
  }
  while (items.length > 0 && totalBytes() > maxBytes) sum -= items.pop()!.bytes
  return assemble()
}

function selectProjectedRuns(convRuns: WorkflowRunSummary[]): WorkflowRunSummary[] {
  if (convRuns.length <= MAX_PROJECTED_RUNS_PER_CONVERSATION) return convRuns
  const running = convRuns.filter((r) => r.status === 'running')
  if (running.length >= MAX_PROJECTED_RUNS_PER_CONVERSATION) return running.slice(0, MAX_PROJECTED_RUNS_PER_CONVERSATION)
  const terminals = convRuns.filter((r) => r.status !== 'running').slice(0, MAX_PROJECTED_RUNS_PER_CONVERSATION - running.length)
  return [...running, ...terminals].sort((a, b) => b.createdAt - a.createdAt)
}

function computeBadge(directRuns: WorkflowRunSummary[]): WorkflowLocalizedBadgeEntry | undefined {
  if (directRuns.length === 0) return undefined
  let running = 0
  let failed = 0
  for (const r of directRuns) {
    if (r.status === 'running') running++
    else if (r.status === 'failed' && r.resumedByRunId === undefined) failed++
  }
  const tone: WorkflowLocalizedBadgeEntry['tone'] = running > 0 ? 'accent' : failed > 0 ? 'warn' : 'neutral'
  if (running === 0 && failed === 0) return { count: directRuns.length, tone }
  return {
    count: directRuns.length,
    tone,
    footerText: {
      en: [running > 0 ? `${running} running` : '', failed > 0 ? `${failed} failed` : ''].filter(Boolean).join(' · '),
      'zh-CN': [running > 0 ? `${running} 运行中` : '', failed > 0 ? `${failed} 失败` : ''].filter(Boolean).join(' · '),
    },
  }
}

type RunsSignalConversationSource = Pick<ConversationSummary, 'id' | 'parentConversationId' | 'status' | 'pendingAskCount'>

interface RunsSignalState {
  counts: { runningCount: number; standaloneRunningCount: number; standaloneBlockedCount: number }
  activityItems: ScreenActivityItem[]
}

function standaloneRunConversationIds(run: Pick<WorkflowRunSummary, 'carrierConversationId' | 'nodes'>): number[] {
  const ids: number[] = []
  if (run.carrierConversationId !== undefined) ids.push(run.carrierConversationId)
  for (const node of run.nodes ?? []) {
    if (node.conversationId !== undefined) ids.push(node.conversationId)
  }
  return ids
}

const compareRunsDesc = (a: WorkflowRunSummary, b: WorkflowRunSummary): number => b.createdAt - a.createdAt || a.id.localeCompare(b.id)

function buildStandaloneActivityItem(run: WorkflowRunSummary, tone: 'blocked' | 'working' | 'failed' | 'done'): ScreenActivityItem {
  const nodeId = run.nodeId?.trim()
  const subtitle =
    tone === 'blocked' || tone === 'working'
      ? nodeId && nodeId !== 'local'
        ? nodeId
        : undefined
      : tone === 'failed'
        ? firstLinePreview(run.error)
        : firstLinePreview(run.resultPreview ?? (run.result !== undefined ? formatResultPreview(run.result) : undefined))
  const title = run.presetName?.trim() || run.name.trim() || run.id
  return compactObj({ id: run.id, title, subtitle, statusTone: tone, statusLabel: WORKFLOW_ACTIVITY_LABELS[tone] })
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
  const standaloneChildren = new Map<string, number[]>()
  const runsById = new Map<string, WorkflowRunSummary>()
  const directRunsByConv = new Map<number, Set<string>>()
  const parentByConv = new Map<number, number | undefined>()
  const childrenByConv = new Map<number, Set<number>>()
  let conversationTreeFingerprint = ''

  let signalRev = 0
  let lastSignalCountsKey = ''
  let lastSignalAt = 0
  let signalTimer: ReturnType<typeof setTimeout> | undefined
  const unreadStandaloneRunIds = new Set<string>()

  const writtenRunsDigestByConv = new Map<number, string>()
  const badgesByConv: WorkflowLocalizedBadgesDocState['byConversation'] = {}
  const writtenBadgeJsonByConv = new Map<number, string>()
  const badgeUpdatedAtByConv = new Map<number, number>()
  let badgesInitialized = false

  const clearSignalTimer = (): void => {
    if (signalTimer !== undefined) {
      clearTimeout(signalTimer)
      signalTimer = undefined
    }
  }

  const isEligibleUnreadStandaloneRun = (run: WorkflowRunSummary | undefined): run is WorkflowRunSummary =>
    run !== undefined && run.conversationId === undefined && run.resumedByRunId === undefined && (run.status === 'completed' || run.status === 'failed')

  function updateUnreadStandaloneRun(prev: WorkflowRunSummary | undefined, run: WorkflowRunSummary): boolean {
    if (run.conversationId !== undefined || run.resumedByRunId !== undefined || run.status === 'running' || run.status === 'aborted') {
      return unreadStandaloneRunIds.delete(run.id)
    }
    if (prev?.status === 'running' && (run.status === 'completed' || run.status === 'failed')) {
      const had = unreadStandaloneRunIds.has(run.id)
      unreadStandaloneRunIds.delete(run.id)
      unreadStandaloneRunIds.add(run.id)
      while (unreadStandaloneRunIds.size > MAX_UNREAD_STANDALONE_RUNS) {
        const oldest = unreadStandaloneRunIds.values().next().value
        if (oldest === undefined) break
        unreadStandaloneRunIds.delete(oldest)
      }
      return !had
    }
    return false
  }

  const signalKeyOf = (state: RunsSignalState): string =>
    `${state.counts.runningCount}:${state.counts.standaloneRunningCount}:${state.counts.standaloneBlockedCount}:${JSON.stringify(state.activityItems)}`

  function currentRunsSignalState(): RunsSignalState {
    const counts = { runningCount: 0, standaloneRunningCount: 0, standaloneBlockedCount: 0 }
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
      const ownerIds = new Set(standaloneRuns.flatMap((run) => standaloneChildren.get(run.id) ?? []))
      const awaitingIds = new Set<number>()
      for (const c of deps.listConversations()) {
        if (ownerIds.has(c.id) && (c.pendingAskCount > 0 || c.status === 'blocked')) awaitingIds.add(c.id)
      }
      for (const run of standaloneRuns) {
        if ((standaloneChildren.get(run.id) ?? []).some((id) => awaitingIds.has(id))) {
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
      ;(run.status === 'failed' ? unreadFailed : unreadCompleted).push(run)
    }

    const activityItems = [
      ...blockedStandalone.sort(compareRunsDesc).map((r) => buildStandaloneActivityItem(r, 'blocked')),
      ...workingStandalone.sort(compareRunsDesc).map((r) => buildStandaloneActivityItem(r, 'working')),
      ...unreadFailed.sort(compareRunsDesc).map((r) => buildStandaloneActivityItem(r, 'failed')),
      ...unreadCompleted.sort(compareRunsDesc).map((r) => buildStandaloneActivityItem(r, 'done')),
    ].slice(0, MAX_WORKFLOW_ACTIVITY_ITEMS)

    return { counts, activityItems }
  }

  function writeSignalDoc(state: RunsSignalState): void {
    clearSignalTimer()
    if (stopping || runsSignalDoc === undefined) return
    const now = Date.now()
    signalRev += 1
    lastSignalCountsKey = signalKeyOf(state)
    lastSignalAt = now
    runsSignalDoc.set({
      rev: signalRev,
      runningCount: state.counts.runningCount,
      standaloneRunningCount: state.counts.standaloneRunningCount,
      tone: state.counts.standaloneBlockedCount > 0 ? 'warn' : state.counts.standaloneRunningCount > 0 ? 'accent' : 'neutral',
      activityItems: state.activityItems,
      updatedAt: now,
    })
  }

  function publishRunsSignal(immediate: boolean): void {
    if (stopping || runsSignalDoc === undefined) return
    const state = currentRunsSignalState()
    if (immediate || signalKeyOf(state) !== lastSignalCountsKey) {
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
    if (signalKeyOf(state) !== lastSignalCountsKey) writeSignalDoc(state)
  }

  function removeDirectRun(convId: number, runId: string): void {
    const set = directRunsByConv.get(convId)
    if (set !== undefined) {
      set.delete(runId)
      if (set.size === 0) directRunsByConv.delete(convId)
    }
  }

  function evictRunFromIndex(runId: string): void {
    unreadStandaloneRunIds.delete(runId)
    const existing = runsById.get(runId)
    if (existing === undefined) return
    runsById.delete(runId)
    standaloneChildren.delete(runId)
    if (existing.conversationId !== undefined) removeDirectRun(existing.conversationId, runId)
  }

  function indexRun(run: WorkflowRunSummary): number | undefined {
    const prev = runsById.get(run.id)
    const prevConvId = prev !== undefined && prev.conversationId !== run.conversationId ? prev.conversationId : undefined
    if (prevConvId !== undefined) removeDirectRun(prevConvId, run.id)
    runsById.set(run.id, slimProjectedRun(run))
    if (run.status === 'running' && run.conversationId === undefined) standaloneChildren.set(run.id, standaloneRunConversationIds(run))
    else standaloneChildren.delete(run.id)
    if (run.conversationId !== undefined) {
      let set = directRunsByConv.get(run.conversationId)
      if (set === undefined) directRunsByConv.set(run.conversationId, (set = new Set()))
      set.add(run.id)
    }
    return prevConvId
  }

  function hydrateFromListRuns(): void {
    runsById.clear()
    standaloneChildren.clear()
    directRunsByConv.clear()
    for (const run of deps.listRuns()) indexRun(run)
    for (const runId of [...unreadStandaloneRunIds]) {
      if (!isEligibleUnreadStandaloneRun(runsById.get(runId))) unreadStandaloneRunIds.delete(runId)
    }
    hydrated = true
  }

  const treeFingerprint = (convs: ReadonlyArray<{ id: number; parentConversationId?: number }>): string =>
    JSON.stringify(convs.map((c) => [c.id, c.parentConversationId ?? null] as const).sort((a, b) => a[0] - b[0]))

  function refreshConversationTree(): void {
    parentByConv.clear()
    childrenByConv.clear()
    const convs = deps.listConversations()
    for (const c of convs) parentByConv.set(c.id, c.parentConversationId)
    for (const c of convs) {
      const p = c.parentConversationId
      if (p !== undefined && p !== c.id && parentByConv.has(p)) {
        let children = childrenByConv.get(p)
        if (children === undefined) childrenByConv.set(p, (children = new Set()))
        children.add(c.id)
      }
    }
    conversationTreeFingerprint = treeFingerprint(convs)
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
      const id = queue[head]!
      for (const runId of directRunsByConv.get(id) ?? []) {
        const run = runsById.get(runId)
        if (run !== undefined) collected.push(run)
      }
      for (const childId of childrenByConv.get(id) ?? []) {
        if (!seenConvs.has(childId)) {
          seenConvs.add(childId)
          queue.push(childId)
        }
      }
    }
    return collected.sort((a, b) => b.createdAt - a.createdAt)
  }

  function writeRunsShard(convId: number): void {
    const slimmed = selectProjectedRuns(collectSubtreeRuns(convId))
    const { runs: projectedRuns, json } = enforceRunsShardByteBudget(slimmed)
    const digest = `${json.length}:${createHash('sha256').update(json, 'utf8').digest('hex')}`
    if (writtenRunsDigestByConv.get(convId) === digest) return
    runsDoc.set(convId, { runs: projectedRuns })
    writtenRunsDigestByConv.set(convId, digest)
  }

  const clearBadgeEntry = (convId: number, key = String(convId)): void => {
    delete badgesByConv[key]
    writtenBadgeJsonByConv.delete(convId)
    badgeUpdatedAtByConv.delete(convId)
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
    const directRuns: WorkflowRunSummary[] = []
    let latestMs = 0
    for (const runId of directRunsByConv.get(convId) ?? []) {
      const r = runsById.get(runId)
      if (r !== undefined) {
        directRuns.push(r)
        latestMs = Math.max(latestMs, r.updatedAt, r.createdAt)
      }
    }
    const next = computeBadge(directRuns)
    const nextJson = next === undefined ? '' : JSON.stringify(next)
    if (next !== undefined) badgeUpdatedAtByConv.set(convId, latestMs)
    if (writtenBadgeJsonByConv.get(convId) === nextJson) return false
    if (next === undefined) clearBadgeEntry(convId, key)
    else {
      badgesByConv[key] = next
      writtenBadgeJsonByConv.set(convId, nextJson)
    }
    return true
  }

  function flushBadges(dirty: boolean): void {
    const keys = Object.keys(badgesByConv)
    let pruned = false
    if (keys.length > MAX_RUN_BADGE_ENTRIES) {
      const terminalKeys = keys
        .filter((k) => badgesByConv[k]?.tone === 'neutral')
        .sort((a, b) => (badgeUpdatedAtByConv.get(Number(a)) ?? 0) - (badgeUpdatedAtByConv.get(Number(b)) ?? 0))
      const excess = keys.length - MAX_RUN_BADGE_ENTRIES
      for (let i = 0; i < terminalKeys.length && i < excess; i++) {
        clearBadgeEntry(Number(terminalKeys[i]!), terminalKeys[i]!)
        pruned = true
      }
    }
    if (!dirty && !pruned && badgesInitialized) return
    badgesInitialized = true
    badgesDoc.set({ byConversation: { ...badgesByConv } })
  }

  function deleteRunsDocShardSafe(convId: number): void {
    try { runsDoc.delete?.(convId) } catch { /* already evicted */ }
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
    for (const convId of targetConvs) writeRunsShard(convId)

    let badgeDirty = false
    for (const convId of new Set<number>([...directRunsByConv.keys(), ...writtenBadgeJsonByConv.keys()])) {
      if (updateBadgeForConversation(convId)) badgeDirty = true
    }
    flushBadges(badgeDirty)
  }

  return {
    sync() {
      if (stopping) return
      hydrateFromListRuns()
      projectAll()
      publishRunsSignal(true)
    },
    upsertRun(run) {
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
      if (run.conversationId !== undefined && !parentByConv.has(run.conversationId)) refreshConversationTree()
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
      publishRunsSignal(
        prev === undefined || prev.status !== run.status || prev.carrierConversationId !== run.carrierConversationId || prevConvId !== undefined || unreadChanged,
      )
    },
    beginStopping() {
      stopping = true
      clearSignalTimer()
    },
    isStopping: () => stopping,
    refreshRunsSignal,
    markStandaloneRunRead(runId) {
      if (stopping || !unreadStandaloneRunIds.delete(runId)) return 0
      refreshRunsSignal()
      return 1
    },
    markAllStandaloneRunsRead() {
      if (stopping || unreadStandaloneRunIds.size === 0) return 0
      const cleared = unreadStandaloneRunIds.size
      unreadStandaloneRunIds.clear()
      refreshRunsSignal()
      return cleared
    },
    reprojectOnConversationTreeChange() {
      if (stopping) return
      try {
        if (treeFingerprint(deps.listConversations()) === conversationTreeFingerprint) return
        if (!hydrated) hydrateFromListRuns()
        projectAll()
      } catch (error) {
        process.stderr.write(`builtin:workflow: 会话树变化后的 runs 投影失败: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    },
    reprojectOnConversationDeleted(deletedConversationId, purgedRunIds) {
      if (stopping) return
      try {
        if (!hydrated) hydrateFromListRuns()
        for (const runId of purgedRunIds ?? []) evictRunFromIndex(runId)
        if (deletedConversationId !== undefined) {
          for (const runId of [...(directRunsByConv.get(deletedConversationId) ?? [])]) {
            const run = runsById.get(runId)
            if (run === undefined || run.status !== 'running') evictRunFromIndex(runId)
          }
          writtenRunsDigestByConv.delete(deletedConversationId)
          deleteRunsDocShardSafe(deletedConversationId)
        }
        projectAll()
        publishRunsSignal(true)
      } catch (error) {
        process.stderr.write(`builtin:workflow: 会话删除后的 runs 投影失败: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    },
  }
}
