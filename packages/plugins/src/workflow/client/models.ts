/**
 * Unified pure execution, status, phase, timing, tool-association, live-snippet,
 * active-tray, and args-form domain model for `builtin:workflow` UI surfaces.
 * Zero React/DOM dependencies; confined strictly inside `workflow/client/`.
 */
import {
  DEFAULT_HELMX_LOCALE,
  resolveConversationTiming,
  resolveLocalizedText,
  type HelmxLocale,
} from '@helmx/ui'
import {
  allowsUnsetChoice,
  buildSchemaFormInitialState,
  extractSchemaFormFields,
  hydrateSchemaFormValuesFromJson,
  serializeSchemaFormValuesToJson,
  toSchemaFieldSpec,
  validateAndBuildSchemaFormPayload,
  type HydrateSchemaFormResult,
  type SchemaFieldDraftValue,
  type SchemaFormFieldSpec,
} from '@helmx/plugin-client'
import type { AskSpec, ConversationLive, ConversationSummary, ToolViewProps } from '@helmx/protocol/browser'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../contracts-types.js'
import {
  COPY,
  STATUS_COPY,
  fallbackConversationTitle,
  traceResumeFallbackLabel,
  type ExecutionStatusKey,
} from './copy.js'
import {
  aggregateExecutionNodes,
  buildExecutionTree,
  buildLeafNodesForRun,
  type BuildExecutionTreeInput,
} from './execution-tree.js'
import {
  asPlainRecord,
  extractCleanPreviewLine,
  firstLineOf,
  formatShortModelName,
  inputString,
  inspectString,
  isPlaceholderNodeLabel,
  isPlaceholderRunName,
  isPlaceholderSubagentTitle,
  parseSubagentExecutionInfo,
  summarizeJsonPreview,
} from './parsers.js'

export {
  aggregateExecutionNodes,
  buildExecutionTree,
  buildLeafNodesForRun,
  type BuildExecutionTreeInput,
}

// ---------------------------------------------------------------------------
// 1. Execution status, sorting & title resolution
// ---------------------------------------------------------------------------

export type ExecutionStatus = ExecutionStatusKey
export type ExecutionNodeKind = 'workflow' | 'agent' | 'action'

export interface ExecutionAggregate {
  status: ExecutionStatus
  total: number
  done: number
  running: number
  blocked: number
  error: number
  aborted: number
}

export interface ExecutionNode {
  key: string
  kind: ExecutionNodeKind
  conversationId?: number
  run?: WorkflowRunSummary
  runNode?: WorkflowNodeState
  summary?: ConversationSummary
  label?: string
  status: ExecutionStatus
  children: ExecutionNode[]
  aggregated: ExecutionAggregate
  updatedAt: number
}

export const STATUS_PRIORITY: Record<ExecutionStatus, number> = {
  blocked: 0,
  working: 1,
  error: 2,
  aborted: 3,
  pending: 4,
  done: 5,
}

const LIGHT_STATUS_MAP: Record<ExecutionStatus, string> = {
  blocked: 'blocked',
  working: 'running',
  aborted: 'aborted',
  error: 'failed',
  done: 'completed',
  pending: 'pending',
}

export function isActiveExecutionStatus(status: ExecutionStatus): boolean {
  return status === 'blocked' || status === 'working'
}

export function executionListSortBucket(status: ExecutionStatus): number {
  return status === 'blocked' ? 0 : status === 'working' ? 1 : 2
}

/** First finite positive timestamp; `0` is treated as "unknown" so callers can fall through to later anchors. */
export function firstPositiveTimestamp(...values: Array<number | undefined>): number | undefined {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
  }
  return undefined
}

export interface ExecutionListSortableItem {
  status: ExecutionStatus
  updatedAt: number
  createdAt?: number
  id: string
}

/** Runs-list ordering: active (`blocked` > `working`) by `createdAt` desc; settled by `updatedAt` desc. */
export function compareExecutionListItems(a: ExecutionListSortableItem, b: ExecutionListSortableItem): number {
  const bucketDiff = executionListSortBucket(a.status) - executionListSortBucket(b.status)
  if (bucketDiff !== 0) return bucketDiff
  const aCreated = a.createdAt ?? 0
  const bCreated = b.createdAt ?? 0
  if (isActiveExecutionStatus(a.status)) {
    if (aCreated !== bCreated) return bCreated - aCreated
  } else {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    if (aCreated !== bCreated) return bCreated - aCreated
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export function statusFromRun(run: Pick<WorkflowRunSummary, 'status'>): ExecutionStatus {
  if (run.status === 'running') return 'working'
  if (run.status === 'completed') return 'done'
  if (run.status === 'aborted') return 'aborted'
  return 'error'
}

export function statusFromRunNode(node: Pick<WorkflowNodeState, 'status'>): ExecutionStatus {
  if (node.status === 'running') return 'working'
  if (node.status === 'done') return 'done'
  if (node.status === 'aborted') return 'aborted'
  if (node.status === 'failed') return 'error'
  return 'pending'
}

const EXECUTION_TO_NODE_STATUS: Record<ExecutionStatus, WorkflowNodeState['status']> = {
  working: 'running',
  blocked: 'running',
  done: 'done',
  aborted: 'aborted',
  error: 'failed',
  pending: 'pending',
}

export function toSyntheticWorkflowNode(
  node: ExecutionNode,
  options?: { includeRunError?: boolean },
): WorkflowNodeState {
  if (node.runNode !== undefined) return node.runNode
  return {
    id: node.key,
    kind: node.kind === 'action' ? 'action' : 'agent',
    label: node.label ?? node.run?.name ?? node.key,
    status: EXECUTION_TO_NODE_STATUS[node.status],
    ...(node.conversationId !== undefined ? { conversationId: node.conversationId } : {}),
    ...(options?.includeRunError && node.run?.error !== undefined ? { error: node.run.error } : {}),
  }
}

export function resolveRunDisplayStatus(
  run: Pick<WorkflowRunSummary, 'status' | 'carrierConversationId' | 'nodes'>,
  conversationsById?: ReadonlyMap<number, Pick<ConversationSummary, 'status' | 'pendingAskCount'>>,
): ExecutionStatus {
  if (run.status === 'running' && conversationsById !== undefined) {
    const ids: Array<number | undefined> = [run.carrierConversationId, ...(run.nodes ?? []).map((n) => n.conversationId)]
    for (const id of ids) {
      if (id === undefined) continue
      const conv = conversationsById.get(id)
      if (conv !== undefined && (conv.pendingAskCount > 0 || conv.status === 'blocked')) return 'blocked'
    }
  }
  return statusFromRun(run)
}

export function sortWorkflowRunsForDisplay(
  runs: ReadonlyArray<WorkflowRunSummary>,
  conversationsById?: ReadonlyMap<number, Pick<ConversationSummary, 'status' | 'pendingAskCount'>>,
): WorkflowRunSummary[] {
  return [...runs].sort((a, b) =>
    compareExecutionListItems(
      { status: resolveRunDisplayStatus(a, conversationsById), updatedAt: a.updatedAt, createdAt: a.createdAt, id: a.id },
      { status: resolveRunDisplayStatus(b, conversationsById), updatedAt: b.updatedAt, createdAt: b.createdAt, id: b.id },
    ),
  )
}

export function aggregateStatuses(statuses: ReadonlyArray<ExecutionStatus>): ExecutionStatus {
  let best: ExecutionStatus | undefined = statuses[0]
  if (best === undefined) return 'pending'
  for (let i = 1; i < statuses.length; i++) {
    const s = statuses[i]
    if (s !== undefined && STATUS_PRIORITY[s] < STATUS_PRIORITY[best]) best = s
  }
  return best
}

export function statusFromConversation(
  summary: Pick<ConversationSummary, 'status' | 'pendingAskCount'> | undefined,
  run?: Pick<WorkflowRunSummary, 'status'>,
  toolStatus?: 'running' | 'done' | 'error' | 'unknown',
): ExecutionStatus {
  if (summary !== undefined) {
    if (summary.status === 'blocked' || summary.pendingAskCount > 0) return 'blocked'
    if (summary.status === 'working' || run?.status === 'running') return 'working'
    if (run?.status === 'aborted') return 'aborted'
    if (run?.status === 'failed' || summary.status === 'error') return 'error'
    if (toolStatus === 'running') return 'working'
    if (toolStatus === 'error') return 'error'
    if (summary.status === 'done' || summary.status === 'idle') return 'done'
  }
  if (run !== undefined) return statusFromRun(run)
  if (toolStatus === 'running') return 'working'
  if (toolStatus === 'error') return 'error'
  if (toolStatus === 'done') return 'done'
  return 'pending'
}

export function executionLightStatus(status: ExecutionStatus): string {
  return LIGHT_STATUS_MAP[status] ?? 'pending'
}

export function effectiveRunStatus(run: Pick<WorkflowRunSummary, 'status'>, subtree: ExecutionAggregate): ExecutionStatus {
  if (subtree.blocked > 0) return 'blocked'
  if (run.status === 'running' || subtree.running > 0) return 'working'
  if (run.status === 'aborted') return subtree.error > 0 ? 'error' : 'aborted'
  if (run.status === 'failed' || subtree.error > 0) return 'error'
  if (run.status === 'completed') return 'done'
  return 'pending'
}

export interface ResolvedTitle {
  text: string
  isFallback: boolean
}

export function resolveRunDisplayName(run: Pick<WorkflowRunSummary, 'id' | 'name' | 'description'>): string {
  const name = run.name.trim()
  if (!isPlaceholderRunName(name, run.id)) return name
  if (run.description !== undefined && run.description.trim() !== '') {
    const line = firstLineOf(run.description, 60)
    if (line !== '') return line
  }
  return run.id
}

export function resolveNodeTitle(
  input: {
    kind: ExecutionNodeKind
    conversationId?: number
    summary?: Pick<ConversationSummary, 'title'>
    run?: Pick<WorkflowRunSummary, 'id' | 'name' | 'description' | 'nodes'>
    runNode?: Pick<WorkflowNodeState, 'id' | 'label' | 'prompt'>
    toolLabel?: string
    toolPrompt?: string
  },
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): ResolvedTitle {
  if (input.kind === 'workflow' && input.run !== undefined) {
    const text = resolveRunDisplayName(input.run)
    return { text, isFallback: text === input.run.id }
  }
  if (input.kind === 'action') {
    const lbl = input.runNode?.label?.trim()
    if (lbl && !isPlaceholderNodeLabel(lbl)) return { text: firstLineOf(lbl, 60), isFallback: false }
    return {
      text: input.runNode?.label || input.runNode?.id || resolveLocalizedText(COPY.actionLabel, locale),
      isFallback: true,
    }
  }

  if (input.conversationId !== undefined && input.summary?.title !== undefined) {
    const custom = input.summary.title.trim()
    if (custom !== '' && !isPlaceholderSubagentTitle(custom, input.conversationId)) {
      return { text: firstLineOf(custom, 60), isFallback: false }
    }
  }
  const candidates: Array<string | undefined> = [
    input.run !== undefined && !isPlaceholderRunName(input.run.name, input.run.id) ? input.run.name : undefined,
    input.toolLabel !== undefined && !isPlaceholderNodeLabel(input.toolLabel) ? input.toolLabel : undefined,
    input.runNode?.label !== undefined && !isPlaceholderNodeLabel(input.runNode.label) ? input.runNode.label : undefined,
    input.toolPrompt ?? input.runNode?.prompt ?? input.run?.nodes?.[0]?.prompt,
  ]
  for (const cand of candidates) {
    if (cand !== undefined && cand.trim() !== '') {
      const cleaned = extractCleanPreviewLine(cand, 60)
      if (cleaned !== '') return { text: cleaned, isFallback: false }
    }
  }
  return {
    text:
      input.conversationId !== undefined
        ? fallbackConversationTitle(input.conversationId, locale)
        : resolveLocalizedText(COPY.subagentLabel, locale),
    isFallback: true,
  }
}

export function resolveWorkflowToolFallbackLabel(
  input: unknown,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
  presentationMeta?: unknown,
): string {
  const label = inputString(input, 'label') ?? inputString(input, 'name')
  if (label !== undefined) return firstLineOf(label, 60)
  const meta = asPlainRecord(presentationMeta)
  const metaLabel = typeof meta?.['label'] === 'string' ? meta['label'].trim() : ''
  const metaRunId = typeof meta?.['runId'] === 'string' ? meta['runId'] : ''
  if (metaLabel !== '' && !isPlaceholderRunName(metaLabel, metaRunId)) return firstLineOf(metaLabel, 60)
  const scriptPath = inputString(input, 'scriptPath')
  if (scriptPath !== undefined) return firstLineOf(scriptPath, 60)
  const rawSkill = asPlainRecord(asPlainRecord(input)?.['skill'])
  const skillId = rawSkill !== undefined ? inspectString(rawSkill, 'skillId') : undefined
  const skillPath = rawSkill !== undefined ? inspectString(rawSkill, 'path') : undefined
  if (skillId !== undefined && skillPath !== undefined) return firstLineOf(`${skillId}/${skillPath}`, 60)
  const resumeId = inputString(input, 'resumeFromRunId')
  if (resumeId !== undefined) return traceResumeFallbackLabel(resumeId, locale)
  const script = inputString(input, 'script')
  if (script !== undefined) {
    const m = /name\s*:\s*["']([^"']+)["']/.exec(script)?.[1]
    return m ?? firstLineOf(script, 60)
  }
  return 'SubagentWorkflow'
}

// ---------------------------------------------------------------------------
// 2. Timing extraction
// ---------------------------------------------------------------------------

export interface WorkflowTimingSummary {
  wallElapsedMs?: number
  nodeTotalDurationMs?: number
  measuredNodeCount: number
  startedAt?: number
  settledAt?: number
}

export function resolveRunElapsedMs(run: WorkflowRunSummary, nowMs?: number): number | undefined {
  if (!Number.isFinite(run.createdAt) || run.createdAt <= 0) return undefined
  if (run.status === 'running') {
    return nowMs !== undefined && Number.isFinite(nowMs) && nowMs >= run.createdAt ? nowMs - run.createdAt : undefined
  }
  const endAt = run.settledAt ?? run.updatedAt
  return Number.isFinite(endAt) && endAt >= run.createdAt ? endAt - run.createdAt : undefined
}

export function resolveNodeElapsedMs(node: WorkflowNodeState, nowMs?: number): number | undefined {
  if (node.status === 'running') {
    return node.startedAt !== undefined && nowMs !== undefined && nowMs >= node.startedAt ? nowMs - node.startedAt : undefined
  }
  if (node.durationMs !== undefined && Number.isFinite(node.durationMs) && node.durationMs >= 0) return node.durationMs
  if (node.startedAt !== undefined && node.settledAt !== undefined && node.settledAt >= node.startedAt) {
    return node.settledAt - node.startedAt
  }
  return undefined
}

export function summarizeWorkflowTiming(run: WorkflowRunSummary, nowMs?: number): WorkflowTimingSummary {
  const wallElapsedMs = resolveRunElapsedMs(run, nowMs)
  let nodeTotal = 0
  let measured = 0
  for (const node of run.nodes ?? []) {
    const ms = resolveNodeElapsedMs(node, nowMs)
    if (ms !== undefined) {
      nodeTotal += ms
      measured++
    }
  }
  const settledAt = run.settledAt ?? run.updatedAt
  return {
    ...(wallElapsedMs !== undefined ? { wallElapsedMs } : {}),
    ...(measured > 0 ? { nodeTotalDurationMs: nodeTotal } : {}),
    measuredNodeCount: measured,
    ...(run.createdAt > 0 ? { startedAt: run.createdAt } : {}),
    ...(run.status !== 'running' && settledAt > 0 ? { settledAt } : {}),
  }
}

export function resolveSubagentElapsedMs(input: {
  backgroundRun?: WorkflowRunSummary
  summary?: ConversationSummary
  startedAt?: number
  durationMs?: number
  nowMs?: number
  status: ExecutionStatus
  isBackgroundHandle?: boolean
}): number | undefined {
  if (input.status === 'working' || input.status === 'blocked') {
    const start = input.backgroundRun?.status === 'running' ? input.backgroundRun.createdAt : input.startedAt
    if (start !== undefined && Number.isFinite(start)) {
      return input.nowMs !== undefined && input.nowMs >= start ? input.nowMs - start : undefined
    }
    if (input.backgroundRun === undefined && input.summary !== undefined) {
      const t = resolveConversationTiming(input.summary, input.nowMs)
      return input.status === 'blocked' || t.isBlocked ? (t.currentRunMs ?? t.waitingMs) : t.currentRunMs
    }
    return undefined
  }
  if (input.backgroundRun !== undefined) {
    const nodeDur = input.backgroundRun.nodes?.[0]?.durationMs
    if (input.backgroundRun.status === 'running') return nodeDur !== undefined && nodeDur >= 0 ? nodeDur : undefined
    return nodeDur ?? resolveRunElapsedMs(input.backgroundRun, input.nowMs)
  }
  if (input.isBackgroundHandle === true) return undefined
  return input.durationMs !== undefined && input.durationMs >= 0 ? input.durationMs : undefined
}

// ---------------------------------------------------------------------------
// 3. Tool call <-> Run / Subagent association + WeakMap O(1) index
// ---------------------------------------------------------------------------

export interface SubagentTimelineCallLike {
  callId: string
  toolName: string
  input?: unknown
  status?: 'running' | 'done' | 'error'
  presentationMeta?: unknown
}

export interface SubagentExecutionMeta {
  run?: WorkflowRunSummary
  worktree?: { path: string; branch: string; id?: string; baseCommit?: string }
  agentType?: string
  executionId?: string
  nodeId?: string
  effectiveCwd?: string
}

function parseResumeConversationId(input: unknown): number | undefined {
  const raw = asPlainRecord(input)?.['resume']
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw)
  return undefined
}

export function resolveSubagentConversationId(
  input: { callId: string | undefined; input: unknown; presentationMeta?: unknown },
  parentConversationId: number,
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'parentToolCallId'>>,
): number | undefined {
  const fromMeta = parseSubagentExecutionInfo(input.presentationMeta)?.conversationId
  if (fromMeta !== undefined) return fromMeta
  if (input.callId) {
    const hit = conversations.find(
      (c) => c.parentConversationId === parentConversationId && c.parentToolCallId === input.callId,
    )
    if (hit !== undefined) return hit.id
  }
  const resumeId = parseResumeConversationId(input.input)
  if (resumeId !== undefined && conversations.some((c) => c.id === resumeId && c.parentConversationId === parentConversationId)) {
    return resumeId
  }
  return undefined
}

export function resolveSubagentExecutionMeta(
  input: { callId: string | undefined; presentationMeta?: unknown },
  parentConversationId: number,
  runs: ReadonlyArray<WorkflowRunSummary>,
): SubagentExecutionMeta {
  let run = input.callId
    ? runs.find((r) => r.conversationId === parentConversationId && r.parentToolCallId === input.callId)
    : undefined
  const info = parseSubagentExecutionInfo(input.presentationMeta)
  if (run === undefined && info?.runId?.startsWith('wf_')) {
    run = runs.find((r) => r.conversationId === parentConversationId && r.id === info.runId)
  }
  const runNode = run?.nodes?.[0]
  const worktree = run?.nodes?.find((n) => n.worktree !== undefined)?.worktree ?? info?.worktree
  const agentType = runNode?.agentType
  const executionId = runNode?.executionId ?? info?.executionId
  const nodeId = runNode?.nodeId ?? info?.nodeId
  const effectiveCwd = runNode?.effectiveCwd ?? info?.effectiveCwd
  return {
    ...(run !== undefined ? { run } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(agentType !== undefined ? { agentType } : {}),
    ...(executionId !== undefined ? { executionId } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
    ...(effectiveCwd !== undefined ? { effectiveCwd } : {}),
  }
}

export function resolveWorkflowRunForTool(
  input: { callId: string | undefined; presentationMeta?: unknown },
  parentConversationId: number,
  runs: ReadonlyArray<WorkflowRunSummary>,
): WorkflowRunSummary | undefined {
  if (input.callId) {
    const byCall = runs.find((r) => r.conversationId === parentConversationId && r.parentToolCallId === input.callId)
    if (byCall !== undefined) return byCall
  }
  const meta = asPlainRecord(input.presentationMeta)
  const runId = typeof meta?.['runId'] === 'string' ? meta['runId'] : typeof meta?.['id'] === 'string' ? meta['id'] : undefined
  return runId ? runs.find((r) => r.conversationId === parentConversationId && r.id === runId) : undefined
}

export function isBackgroundWorkflowResultHandle(presentationMeta: unknown): boolean {
  return asPlainRecord(presentationMeta)?.['background'] === true
}

export interface SubagentLatestCallIndex {
  readonly latestByTarget: ReadonlyMap<string, string>
  readonly knownCallIds: ReadonlySet<string>
}

const EMPTY_INDEX: SubagentLatestCallIndex = { latestByTarget: new Map(), knownCallIds: new Set() }

const latestCallCache = new WeakMap<
  ReadonlyArray<SubagentTimelineCallLike>,
  WeakMap<
    ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'parentToolCallId'>>,
    Map<number, SubagentLatestCallIndex>
  >
>()

export function buildSubagentLatestCallIndex(
  calls: ReadonlyArray<SubagentTimelineCallLike>,
  parentConversationId: number,
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'parentToolCallId'>>,
): SubagentLatestCallIndex {
  if (calls.length === 0) return EMPTY_INDEX
  let byConvs = latestCallCache.get(calls)
  if (byConvs === undefined) {
    byConvs = new WeakMap()
    latestCallCache.set(calls, byConvs)
  }
  let byParent = byConvs.get(conversations)
  if (byParent === undefined) {
    byParent = new Map()
    byConvs.set(conversations, byParent)
  }
  const hit = byParent.get(parentConversationId)
  if (hit !== undefined) return hit

  const childByCallId = new Map<string, number>()
  const childIds = new Set<number>()
  for (const c of conversations) {
    if (c.parentConversationId !== parentConversationId) continue
    childIds.add(c.id)
    if (c.parentToolCallId) childByCallId.set(c.parentToolCallId, c.id)
  }

  const latestByTarget = new Map<string, string>()
  const knownCallIds = new Set<string>()
  for (const call of calls) {
    if (call.toolName !== 'subagent') continue
    knownCallIds.add(call.callId)
    const info = parseSubagentExecutionInfo(call.presentationMeta)
    let childId = info?.conversationId ?? (call.callId ? childByCallId.get(call.callId) : undefined)
    if (childId === undefined) {
      const resumeId = parseResumeConversationId(call.input)
      if (resumeId !== undefined && childIds.has(resumeId)) childId = resumeId
    }
    if (childId !== undefined) {
      latestByTarget.set(`conv:${childId}`, call.callId)
      continue
    }
    const execId = info?.executionId ?? inputString(call.input, 'resume')
    if (execId) latestByTarget.set(`ext:${execId}`, call.callId)
  }
  const index: SubagentLatestCallIndex = { latestByTarget, knownCallIds }
  byParent.set(parentConversationId, index)
  return index
}

export function isLatestSubagentCallForTarget(
  props: { callId: string; timelineCalls?: ReadonlyArray<SubagentTimelineCallLike>; conversationId: number },
  childConversationId: number | undefined,
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'parentToolCallId'>>,
  externalExecutionId?: string,
): boolean {
  if (childConversationId === undefined && externalExecutionId === undefined) return true
  const index = buildSubagentLatestCallIndex(props.timelineCalls ?? [], props.conversationId, conversations)
  if (!index.knownCallIds.has(props.callId)) return true
  const key = childConversationId !== undefined ? `conv:${childConversationId}` : `ext:${externalExecutionId ?? ''}`
  const latest = index.latestByTarget.get(key)
  return latest === undefined || latest === props.callId
}

export function extractToolMetaLabel(props: Pick<ToolViewProps, 'input' | 'presentationMeta'>): {
  label?: string
  prompt?: string
} {
  const label = inputString(props.input, 'label')
  const prompt = inputString(props.input, 'prompt') ?? inputString(props.input, 'task')
  return { ...(label !== undefined ? { label } : {}), ...(prompt !== undefined ? { prompt } : {}) }
}

// ---------------------------------------------------------------------------
// 4. Phase sections, logs, model badges & resumability helpers
// ---------------------------------------------------------------------------

export interface WorkflowPhaseSection {
  key: string
  index: number
  title: string
  detail?: string
  status: ExecutionStatus
  nodes: WorkflowNodeState[]
  doneCount: number
  totalCount: number
}

function sectionStatusOf(nodes: WorkflowNodeState[], runStatus: WorkflowRunSummary['status']): ExecutionStatus {
  if (nodes.some((n) => n.status === 'running')) return 'working'
  if (nodes.every((n) => n.status === 'pending')) return 'pending'
  if (nodes.some((n) => n.status === 'failed')) return 'error'
  if (nodes.some((n) => n.status === 'aborted')) return 'aborted'
  if (nodes.every((n) => n.status === 'done')) return 'done'
  return runStatus === 'running' ? 'working' : 'pending'
}

export function buildWorkflowPhaseSections(
  run: WorkflowRunSummary,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): WorkflowPhaseSection[] {
  const nodes = run.nodes ?? []
  const defaultTitle = resolveLocalizedText(COPY.defaultPhaseTitle, locale)
  const declared: Array<{ title: string; detail?: string }> = []
  const seen = new Set<string>()
  const declare = (title: string | undefined, detail?: string): void => {
    const k = title?.trim()
    if (!k || seen.has(k)) return
    seen.add(k)
    declared.push({ title: k, ...(detail !== undefined ? { detail } : {}) })
  }
  for (const p of run.phases ?? []) declare(p.title, p.detail)
  for (const p of run.progress ?? []) {
    if (p.kind === 'phase') declare(p.title)
  }
  for (const n of nodes) declare(n.phaseTitle)

  const makeSection = (key: string, index: number, title: string, group: WorkflowNodeState[], detail?: string): WorkflowPhaseSection => ({
    key,
    index,
    title,
    ...(detail !== undefined ? { detail } : {}),
    status: sectionStatusOf(group, run.status),
    nodes: group,
    doneCount: group.filter((n) => n.status === 'done').length,
    totalCount: group.length,
  })

  if (declared.length === 0) return [makeSection('default', 0, '', [...nodes])]

  const buckets = new Map<string, WorkflowNodeState[]>()
  const leftovers: WorkflowNodeState[] = []
  for (const n of nodes) {
    const k = n.phaseTitle?.trim()
    if (k && seen.has(k)) {
      const list = buckets.get(k)
      if (list) list.push(n)
      else buckets.set(k, [n])
    } else {
      leftovers.push(n)
    }
  }

  const sections = declared.map((p, idx) => makeSection(`phase:${idx}:${p.title}`, idx, p.title, buckets.get(p.title) ?? [], p.detail))
  if (leftovers.length > 0) {
    sections.push(makeSection(`phase:${declared.length}:${defaultTitle}`, declared.length, defaultTitle, leftovers))
  }
  return sections
}

export interface WorkflowLogLine {
  key: string
  at: number
  message: string
}

export function extractWorkflowLogs(run: WorkflowRunSummary): WorkflowLogLine[] {
  return (run.progress ?? [])
    .filter((p): p is Extract<typeof p, { kind: 'log' }> => p.kind === 'log')
    .map((p, i) => ({ key: `log:${i}:${p.at}`, at: p.at, message: p.message }))
}

export interface ExecutionModelSpec {
  model: string
  thinkingLevel?: string
}

function normalizeDisplayThinkingLevel(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  return trimmed && trimmed !== 'off' ? trimmed : undefined
}

export function resolveNodeModelSpec(
  node: Pick<WorkflowNodeState, 'kind' | 'model' | 'thinkingLevel'>,
  summary?: Partial<Pick<ConversationSummary, 'model' | 'thinkingLevel'>>,
): ExecutionModelSpec | undefined {
  if (node.kind === 'action') return undefined
  const model = summary?.model?.trim() || node.model?.trim() || undefined
  if (!model) return undefined
  const rawThinking = summary?.thinkingLevel !== undefined ? summary.thinkingLevel : node.thinkingLevel
  const thinkingLevel = normalizeDisplayThinkingLevel(rawThinking)
  return { model, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) }
}

export function resolveNodeModel(
  node: Pick<WorkflowNodeState, 'kind' | 'model'>,
  summary?: Pick<ConversationSummary, 'model'>,
): string | undefined {
  return resolveNodeModelSpec(node, summary)?.model
}

export function resolveRunModelSpecs(
  run: Pick<WorkflowRunSummary, 'nodes' | 'phases'>,
  conversationsById?: ReadonlyMap<number, Pick<ConversationSummary, 'model' | 'thinkingLevel'>>,
): ExecutionModelSpec[] {
  const seen = new Set<string>()
  const specs: ExecutionModelSpec[] = []
  const push = (spec: ExecutionModelSpec | undefined): void => {
    if (spec === undefined) return
    const trimmed = spec.model.trim()
    if (!trimmed || formatShortModelName(trimmed) === undefined) return
    const thinkingLevel = normalizeDisplayThinkingLevel(spec.thinkingLevel)
    const key = `${trimmed}\0${thinkingLevel ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    specs.push({ model: trimmed, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) })
  }
  for (const node of run.nodes ?? []) {
    const summary = node.conversationId !== undefined ? conversationsById?.get(node.conversationId) : undefined
    push(resolveNodeModelSpec(node, summary))
  }
  if (specs.length === 0) {
    for (const phase of run.phases ?? []) {
      if (phase.model) push({ model: phase.model })
    }
  }
  return specs
}

export function resolveRunModels(
  run: Pick<WorkflowRunSummary, 'nodes' | 'phases'>,
  conversationsById?: ReadonlyMap<number, Pick<ConversationSummary, 'model' | 'thinkingLevel'>>,
): string[] {
  return [...new Set(resolveRunModelSpecs(run, conversationsById).map((s) => s.model))]
}

export function formatNodeStats(node: WorkflowNodeState): string[] {
  if (node.tokens === undefined || node.tokens <= 0) return []
  return [`${node.tokens >= 1000 ? `${(node.tokens / 1000).toFixed(1)}k` : String(node.tokens)} tok`]
}

export function canResumeWorkflowRun(run: WorkflowRunSummary): boolean {
  return run.kind !== 'subagent' && run.resumedByRunId === undefined && (run.status === 'failed' || run.status === 'aborted') && run.resumable === true
}

export function canResumeSubagentRun(run: WorkflowRunSummary | undefined): boolean {
  return run !== undefined && run.kind === 'subagent' && run.resumedByRunId === undefined && (run.status === 'failed' || run.status === 'aborted') && run.resumable === true
}

export function canReplayWorkflowRun(run: WorkflowRunSummary): boolean {
  return run.kind !== 'subagent' && run.status === 'completed'
}

export function listResumableFailedRuns(runs: ReadonlyArray<WorkflowRunSummary>, conversationId: number): WorkflowRunSummary[] {
  return runs.filter(
    (r) => r.conversationId === conversationId && r.status === 'failed' && r.resumable === true && r.resumedByRunId === undefined,
  )
}

export function collectPendingAskConversations(
  run: Pick<WorkflowRunSummary, 'carrierConversationId' | 'nodes'>,
  conversationsById: ReadonlyMap<number, ConversationSummary>,
  descendantNodes?: ReadonlyArray<ExecutionNode>,
): ConversationSummary[] {
  const ids = new Set<number>()
  if (run.carrierConversationId !== undefined) ids.add(run.carrierConversationId)
  for (const n of run.nodes ?? []) {
    if (n.conversationId !== undefined) ids.add(n.conversationId)
  }
  const visit = (nodes: ReadonlyArray<ExecutionNode>): void => {
    for (const node of nodes) {
      if (node.conversationId !== undefined) ids.add(node.conversationId)
      if (node.children.length > 0) visit(node.children)
    }
  }
  if (descendantNodes !== undefined && descendantNodes.length > 0) visit(descendantNodes)
  const blocked: ConversationSummary[] = []
  for (const id of ids) {
    const conv = conversationsById.get(id)
    if (conv !== undefined && conv.pendingAskCount > 0) blocked.push(conv)
  }
  blocked.sort((a, b) => a.id - b.id)
  return blocked
}

// ---------------------------------------------------------------------------
// 5. Live one-line activity snippet
// ---------------------------------------------------------------------------

export interface LiveSnippet {
  tag?: string
  text: string
  isError?: boolean
}

function shortenPathForCwd(pathText: string, cwd: string | undefined): string {
  if (!cwd) return pathText
  const normPath = pathText.replace(/\\/g, '/')
  const normCwd = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  return normCwd !== '' && normPath.startsWith(`${normCwd}/`) ? normPath.slice(normCwd.length + 1) : pathText
}

function formatLiveToolCall(tool: ConversationLive['tools'][number], cwd: string | undefined): string {
  const input = asPlainRecord(tool.input)
  const cmd = input !== undefined ? inputString(input, 'command') : undefined
  if (cmd !== undefined) return `${tool.toolName}: ${firstLineOf(cmd, 80)}`
  const rawPath = input !== undefined ? (inputString(input, 'path') ?? inputString(input, 'file_path') ?? inputString(input, 'Path')) : undefined
  return rawPath !== undefined ? `${tool.toolName}: ${firstLineOf(shortenPathForCwd(rawPath, cwd), 80)}` : tool.toolName
}

export function resolveLiveSnippet(
  input: {
    status: ExecutionStatus
    summary?: ConversationSummary
    live?: ConversationLive
    pendingAsk?: AskSpec
    run?: WorkflowRunSummary
    runNode?: WorkflowNodeState
    loadError?: string
  },
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): LiveSnippet | undefined {
  if (input.loadError) {
    return { tag: resolveLocalizedText(COPY.tagError, locale), text: firstLineOf(input.loadError, 100), isError: true }
  }
  if (input.pendingAsk !== undefined) {
    const title = firstLineOf(resolveLocalizedText(input.pendingAsk.title, locale) || resolveLocalizedText(STATUS_COPY.blocked, locale), 100)
    return { tag: resolveLocalizedText(COPY.tagApproval, locale), text: title }
  }
  if (input.status === 'working' && input.live !== undefined) {
    const runningTools = (input.live.tools ?? []).filter((tool) => tool.status === 'running')
    const firstTool = runningTools[0]
    if (firstTool !== undefined) {
      const extra = runningTools.length > 1 ? ` +${runningTools.length - 1}` : ''
      return { tag: resolveLocalizedText(COPY.tagTool, locale), text: `${formatLiveToolCall(firstTool, input.summary?.cwd)}${extra}` }
    }
    const liveText = input.live.text ? extractCleanPreviewLine(input.live.text, 100) : ''
    if (liveText !== '') return { tag: resolveLocalizedText(COPY.tagOutput, locale), text: liveText }
    if (input.live.thinking && input.live.thinking.trim() !== '') {
      return {
        tag: resolveLocalizedText(COPY.tagThinking, locale),
        text: extractCleanPreviewLine(input.live.thinking, 100) || resolveLocalizedText(COPY.snippetThinking, locale),
      }
    }
  }
  if (input.status === 'working') {
    const doing = input.summary?.doing?.trim()
    if (doing) return { text: firstLineOf(doing, 100) }
    if (input.runNode?.phaseTitle) return { text: input.runNode.phaseTitle }
    return { text: resolveLocalizedText(COPY.snippetStarting, locale) }
  }
  if (input.status === 'aborted') {
    const reason = input.runNode?.error?.trim() || (input.run?.status === 'aborted' ? input.run.error?.trim() : '')
    return { text: reason ? firstLineOf(reason, 100) : resolveLocalizedText(COPY.snippetAborted, locale), isError: false }
  }
  if (input.status === 'error') {
    const err =
      input.runNode?.error?.trim() ||
      input.run?.error?.trim() ||
      (input.runNode?.gate?.ok === false ? input.runNode.gate.output.trim() : '')
    return err
      ? { tag: resolveLocalizedText(COPY.tagError, locale), text: firstLineOf(err, 100), isError: true }
      : { text: resolveLocalizedText(COPY.snippetExecFailed, locale), isError: true }
  }
  if (input.status === 'done') {
    const out = input.runNode?.output ?? input.runNode?.outputPreview ?? input.run?.resultPreview ?? input.run?.result
    const preview = summarizeJsonPreview(out, 100)
    if (preview) return { tag: resolveLocalizedText(COPY.tagOutput, locale), text: preview }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// 6. Active tray projection & worktree badge helpers
// ---------------------------------------------------------------------------

export interface ActiveTrayItem {
  key: string
  kind: ExecutionNodeKind
  title: string
  isFallbackTitle: boolean
  status: ExecutionStatus
  isWorking: boolean
  isBlocked: boolean
  conversationId?: number
  activityConversationId?: number
  runId?: string
  progress?: { done: number; total: number }
  doing?: string
  startedAt?: number
  pendingAskSince?: number
  canAbort: boolean
}

export interface ActiveTraySummary {
  items: ActiveTrayItem[]
  activeCount: number
  runningCount: number
  blockedCount: number
  earliestStartedAt?: number
  earliestPendingAskSince?: number
}

const MANAGED_SPAWN_BRANCH_PREFIX = 'helmx/spawn-'

export function isManagedSpawnBranch(branch: string): boolean {
  return branch.startsWith(MANAGED_SPAWN_BRANCH_PREFIX)
}

export function managedSpawnBranchShortId(branch: string): string | undefined {
  return branch.startsWith(MANAGED_SPAWN_BRANCH_PREFIX) ? branch.slice(MANAGED_SPAWN_BRANCH_PREFIX.length) || undefined : undefined
}

export function isManagedWorktree(worktree: { id?: string; baseCommit?: string; branch: string }): boolean {
  return Boolean(worktree.id || worktree.baseCommit) || isManagedSpawnBranch(worktree.branch)
}

function isActiveNode(node: ExecutionNode): boolean {
  return (
    node.status === 'working' ||
    node.status === 'blocked' ||
    node.aggregated.running > 0 ||
    node.aggregated.blocked > 0 ||
    node.run?.status === 'running'
  )
}

function earliestPendingAskOf(node: ExecutionNode): number | undefined {
  let min: number | undefined
  const walk = (n: ExecutionNode): void => {
    const blocked = n.status === 'blocked' || n.summary?.status === 'blocked' || (n.summary?.pendingAskCount ?? 0) > 0
    const ts = blocked ? n.summary?.pendingAskSince : undefined
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0 && (min === undefined || ts < min)) min = ts
    for (const c of n.children) walk(c)
  }
  walk(node)
  return min
}

function deepestBlockedConvId(node: ExecutionNode): number | undefined {
  for (const child of node.children) {
    const deeper = deepestBlockedConvId(child)
    if (deeper !== undefined) return deeper
    if (child.status === 'blocked' && child.conversationId !== undefined) return child.conversationId
  }
  return node.status === 'blocked' && node.conversationId !== undefined ? node.conversationId : undefined
}

function deepestActiveConvId(node: ExecutionNode): number | undefined {
  for (const child of node.children) {
    const deeper = deepestActiveConvId(child)
    if (deeper !== undefined) return deeper
    if (isActiveNode(child) && child.conversationId !== undefined) return child.conversationId
  }
  return undefined
}

function earliestStartedAtOf(node: ExecutionNode): number | undefined {
  const direct = firstPositiveTimestamp(node.run?.createdAt, node.runNode?.startedAt, node.summary?.runStartedAt, node.summary?.createdAt)
  if (direct !== undefined) return direct
  let min: number | undefined
  for (const child of node.children) {
    const ts = earliestStartedAtOf(child)
    if (ts !== undefined && (min === undefined || ts < min)) min = ts
  }
  return min
}

function compareTrayNodes(a: ExecutionNode, b: ExecutionNode): number {
  if (a.conversationId !== undefined && b.conversationId !== undefined) {
    if (a.conversationId !== b.conversationId) return a.conversationId - b.conversationId
  } else {
    const aCreated = firstPositiveTimestamp(a.summary?.createdAt, a.run?.createdAt, a.runNode?.startedAt) ?? 0
    const bCreated = firstPositiveTimestamp(b.summary?.createdAt, b.run?.createdAt, b.runNode?.startedAt) ?? 0
    if (aCreated !== bCreated) return aCreated - bCreated
  }
  const aId = a.run?.id ?? a.key
  const bId = b.run?.id ?? b.key
  if (aId !== bId) return aId < bId ? -1 : 1
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

export function buildActiveTraySummary(
  input: BuildExecutionTreeInput,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): ActiveTraySummary {
  const activeNodes = buildExecutionTree(input).filter(isActiveNode).sort(compareTrayNodes)
  if (activeNodes.length === 0) return { items: [], activeCount: 0, runningCount: 0, blockedCount: 0 }

  let runningCount = 0
  let blockedCount = 0
  let earliestStartedAt: number | undefined
  let earliestPendingAskSince: number | undefined

  const items: ActiveTrayItem[] = activeNodes.map((node) => {
    const isBlocked = node.status === 'blocked' || node.aggregated.blocked > 0
    const isWorking = node.status === 'working' || node.aggregated.running > 0 || node.run?.status === 'running'
    if (isBlocked) blockedCount++
    if (isWorking) runningCount++

    const startedAt = earliestStartedAtOf(node)
    if (startedAt !== undefined && (earliestStartedAt === undefined || startedAt < earliestStartedAt)) earliestStartedAt = startedAt
    const pendingAskSince = isBlocked ? earliestPendingAskOf(node) : undefined
    if (pendingAskSince !== undefined && (earliestPendingAskSince === undefined || pendingAskSince < earliestPendingAskSince)) {
      earliestPendingAskSince = pendingAskSince
    }

    const resolvedTitle = resolveNodeTitle(
      { kind: node.kind, conversationId: node.conversationId, summary: node.summary, run: node.run, runNode: node.runNode },
      locale,
    )
    const title = resolvedTitle.isFallback && node.kind === 'agent' ? resolveLocalizedText(COPY.subagentLabel, locale) : resolvedTitle.text

    const runNodes = node.kind === 'workflow' ? node.run?.nodes : undefined
    const progress =
      runNodes !== undefined && runNodes.length > 0
        ? { done: runNodes.filter((n) => n.status === 'done').length, total: runNodes.length }
        : node.children.length > 1
          ? {
              done: node.children.filter((c) => c.status === 'done' || c.status === 'error' || c.status === 'aborted').length,
              total: node.children.length,
            }
          : undefined

    const selfActive = node.status === 'working' || node.status === 'blocked'
    const activityConversationId = isBlocked
      ? deepestBlockedConvId(node) ?? deepestActiveConvId(node) ?? node.conversationId
      : node.conversationId !== undefined && selfActive
        ? node.conversationId
        : deepestActiveConvId(node) ?? node.conversationId

    const doing = selfActive ? node.summary?.doing?.trim() || undefined : undefined
    return {
      key: node.key,
      kind: node.kind,
      title,
      isFallbackTitle: resolvedTitle.isFallback,
      status: isBlocked ? 'blocked' : isWorking ? 'working' : node.aggregated.status,
      isWorking,
      isBlocked,
      ...(node.conversationId !== undefined ? { conversationId: node.conversationId } : {}),
      ...(activityConversationId !== undefined ? { activityConversationId } : {}),
      ...(node.run !== undefined ? { runId: node.run.id } : {}),
      ...(progress !== undefined ? { progress } : {}),
      ...(doing !== undefined ? { doing } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(pendingAskSince !== undefined ? { pendingAskSince } : {}),
      canAbort: node.run?.status === 'running',
    }
  })

  return {
    items,
    activeCount: items.length,
    runningCount,
    blockedCount,
    ...(earliestStartedAt !== undefined ? { earliestStartedAt } : {}),
    ...(earliestPendingAskSince !== undefined ? { earliestPendingAskSince } : {}),
  }
}

// ---------------------------------------------------------------------------
// 7. JSON Schema args form adapter (thin delegation to @helmx/plugin-client)
// ---------------------------------------------------------------------------

export type ArgsFormValue = SchemaFieldDraftValue
export type ArgsFormFieldSpec = SchemaFormFieldSpec
export type HydrateFormArgsResult = HydrateSchemaFormResult
export type CompileFormArgsResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; fieldErrors: Record<string, string>; summary: string }

export { allowsUnsetChoice, extractSchemaFormFields, toSchemaFieldSpec }

export function buildInitialFormState(fields: ReadonlyArray<ArgsFormFieldSpec>): {
  values: Record<string, ArgsFormValue>
  touched: Record<string, boolean>
} {
  return buildSchemaFormInitialState(fields)
}

export function compileFormValuesToArgs(
  fields: ReadonlyArray<ArgsFormFieldSpec>,
  values: Readonly<Record<string, ArgsFormValue>>,
  touched: Readonly<Record<string, boolean>>,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): CompileFormArgsResult {
  const result = validateAndBuildSchemaFormPayload(fields, values, locale, { touched })
  return result.ok ? { ok: true, args: result.payload } : result
}

export function serializeFormValuesToJson(
  fields: ReadonlyArray<ArgsFormFieldSpec>,
  values: Readonly<Record<string, ArgsFormValue>>,
  touched: Readonly<Record<string, boolean>>,
): string {
  return serializeSchemaFormValuesToJson(fields, values, touched)
}

export function hydrateFormValuesFromJson(
  fields: ReadonlyArray<ArgsFormFieldSpec>,
  jsonText: string,
): HydrateFormArgsResult {
  return hydrateSchemaFormValuesFromJson(fields, jsonText)
}
