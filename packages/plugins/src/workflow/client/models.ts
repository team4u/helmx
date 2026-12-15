/**
 * Unified pure execution, status, phase, timing, tool-association, live-snippet,
 * active-tray, and args-form domain model for `builtin:workflow` UI surfaces.
 * Zero React/DOM dependencies; confined strictly inside `workflow/client/`.
 */
import { DEFAULT_HELMX_LOCALE, resolveConversationTiming, resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'
import {
  allowsUnsetChoice, buildSchemaFormInitialState, extractSchemaFormFields, hydrateSchemaFormValuesFromJson,
  serializeSchemaFormValuesToJson, toSchemaFieldSpec, validateAndBuildSchemaFormPayload,
  type HydrateSchemaFormResult, type SchemaFieldDraftValue, type SchemaFormFieldSpec,
} from '@helmx/plugin-client'
import type { AskSpec, ConversationLive, ConversationSummary, ToolViewProps } from '@helmx/protocol/browser'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../contracts-types.js'
import { COPY, STATUS_COPY, fallbackConversationTitle, traceResumeFallbackLabel, type ExecutionStatusKey } from './copy.js'
import { aggregateExecutionNodes, buildExecutionTree, buildLeafNodesForRun, type BuildExecutionTreeInput } from './execution-tree.js'
import {
  asPlainRecord, extractCleanPreviewLine, firstLineOf, formatShortModelName, inputString, inspectString,
  isPlaceholderNodeLabel, isPlaceholderRunName, isPlaceholderSubagentTitle, parseSubagentExecutionInfo, summarizeJsonPreview,
} from './parsers.js'

export { aggregateExecutionNodes, buildExecutionTree, buildLeafNodesForRun, type BuildExecutionTreeInput }

// 1. Canonical execution status descriptor, sorting & title resolution
export type ExecutionStatus = ExecutionStatusKey
export type ExecutionNodeKind = 'workflow' | 'agent' | 'action'
export interface ExecutionAggregate { status: ExecutionStatus; total: number; done: number; running: number; blocked: number; error: number; aborted: number }
export interface ExecutionNode {
  key: string; kind: ExecutionNodeKind; conversationId?: number; run?: WorkflowRunSummary; runNode?: WorkflowNodeState
  summary?: ConversationSummary; label?: string; status: ExecutionStatus; children: ExecutionNode[]; aggregated: ExecutionAggregate; updatedAt: number
}

const STATUS_META: Record<ExecutionStatus, { priority: number; bucket: number; light: string; node: WorkflowNodeState['status']; active: boolean }> = {
  blocked: { priority: 0, bucket: 0, light: 'blocked', node: 'running', active: true },
  working: { priority: 1, bucket: 1, light: 'running', node: 'running', active: true },
  error: { priority: 2, bucket: 2, light: 'failed', node: 'failed', active: false },
  aborted: { priority: 3, bucket: 2, light: 'aborted', node: 'aborted', active: false },
  pending: { priority: 4, bucket: 2, light: 'pending', node: 'pending', active: false },
  done: { priority: 5, bucket: 2, light: 'completed', node: 'done', active: false },
}
const RUN_STATUS_MAP: Record<WorkflowRunSummary['status'], ExecutionStatus> = { running: 'working', completed: 'done', aborted: 'aborted', failed: 'error' }
const NODE_STATUS_MAP: Record<WorkflowNodeState['status'], ExecutionStatus> = { running: 'working', done: 'done', aborted: 'aborted', failed: 'error', pending: 'pending' }
export const NODE_TO_TOOL_STATUS: Record<WorkflowNodeState['status'], 'running' | 'done' | 'error' | 'unknown'> = { running: 'running', done: 'done', failed: 'error', aborted: 'unknown', pending: 'unknown' }
const TOOL_STATUS_MAP: Record<'running' | 'done' | 'error' | 'unknown', ExecutionStatus> = { running: 'working', done: 'done', error: 'error', unknown: 'pending' }
export const STATUS_PRIORITY: Record<ExecutionStatus, number> = { blocked: 0, working: 1, error: 2, aborted: 3, pending: 4, done: 5 }

export const isActiveExecutionStatus = (s: ExecutionStatus): boolean => STATUS_META[s].active
export const executionListSortBucket = (s: ExecutionStatus): number => STATUS_META[s].bucket
export const executionLightStatus = (s: ExecutionStatus): string => STATUS_META[s]?.light ?? 'pending'
export const statusFromRun = (run: Pick<WorkflowRunSummary, 'status'>): ExecutionStatus => RUN_STATUS_MAP[run.status] ?? 'error'
export const statusFromRunNode = (node: Pick<WorkflowNodeState, 'status'>): ExecutionStatus => NODE_STATUS_MAP[node.status] ?? 'pending'
export const firstPositiveTimestamp = (...values: Array<number | undefined>): number | undefined => values.find((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0)

export interface ExecutionListSortableItem { status: ExecutionStatus; updatedAt: number; createdAt?: number; id: string }

export function compareExecutionListItems(a: ExecutionListSortableItem, b: ExecutionListSortableItem): number {
  const bucketDiff = executionListSortBucket(a.status) - executionListSortBucket(b.status)
  if (bucketDiff !== 0) return bucketDiff
  const aC = a.createdAt ?? 0, bC = b.createdAt ?? 0
  if (isActiveExecutionStatus(a.status)) {
    if (aC !== bC) return bC - aC
  } else {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    if (aC !== bC) return bC - aC
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export function toSyntheticWorkflowNode(node: ExecutionNode, options?: { includeRunError?: boolean }): WorkflowNodeState {
  if (node.runNode !== undefined) return node.runNode
  return {
    id: node.key, kind: node.kind === 'action' ? 'action' : 'agent', label: node.label ?? node.run?.name ?? node.key, status: STATUS_META[node.status].node,
    ...(node.conversationId !== undefined ? { conversationId: node.conversationId } : {}),
    ...(options?.includeRunError && node.run?.error !== undefined ? { error: node.run.error } : {}),
  }
}

export function resolveRunDisplayStatus(run: Pick<WorkflowRunSummary, 'status' | 'carrierConversationId' | 'nodes'>, byId?: ReadonlyMap<number, Pick<ConversationSummary, 'status' | 'pendingAskCount'>>): ExecutionStatus {
  if (run.status === 'running' && byId) {
    for (const id of [run.carrierConversationId, ...(run.nodes ?? []).map((n) => n.conversationId)]) {
      const conv = id !== undefined ? byId.get(id) : undefined
      if (conv && (conv.pendingAskCount > 0 || conv.status === 'blocked')) return 'blocked'
    }
  }
  return statusFromRun(run)
}

export const sortWorkflowRunsForDisplay = (runs: ReadonlyArray<WorkflowRunSummary>, byId?: ReadonlyMap<number, Pick<ConversationSummary, 'status' | 'pendingAskCount'>>): WorkflowRunSummary[] =>
  [...runs].sort((a, b) => compareExecutionListItems({ status: resolveRunDisplayStatus(a, byId), updatedAt: a.updatedAt, createdAt: a.createdAt, id: a.id }, { status: resolveRunDisplayStatus(b, byId), updatedAt: b.updatedAt, createdAt: b.createdAt, id: b.id }))

export const aggregateStatuses = (statuses: ReadonlyArray<ExecutionStatus>): ExecutionStatus =>
  statuses.reduce<ExecutionStatus | undefined>((best, s) => (!best || STATUS_PRIORITY[s] < STATUS_PRIORITY[best] ? s : best), undefined) ?? 'pending'

export function statusFromConversation(summary: Pick<ConversationSummary, 'status' | 'pendingAskCount'> | undefined, run?: Pick<WorkflowRunSummary, 'status'>, toolStatus?: 'running' | 'done' | 'error' | 'unknown'): ExecutionStatus {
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
  return toolStatus !== undefined ? TOOL_STATUS_MAP[toolStatus] : 'pending'
}

export function effectiveRunStatus(run: Pick<WorkflowRunSummary, 'status'>, subtree: ExecutionAggregate): ExecutionStatus {
  if (subtree.blocked > 0) return 'blocked'
  if (run.status === 'running' || subtree.running > 0) return 'working'
  if (run.status === 'aborted') return subtree.error > 0 ? 'error' : 'aborted'
  if (run.status === 'failed' || subtree.error > 0) return 'error'
  return run.status === 'completed' ? 'done' : 'pending'
}

export interface ResolvedTitle { text: string; isFallback: boolean }
export function resolveRunDisplayName(run: Pick<WorkflowRunSummary, 'id' | 'name' | 'description'>): string {
  const name = run.name.trim()
  if (!isPlaceholderRunName(name, run.id)) return name
  return (run.description?.trim() ? firstLineOf(run.description, 60) : '') || run.id
}

export function resolveNodeTitle(
  input: { kind: ExecutionNodeKind; conversationId?: number; summary?: Pick<ConversationSummary, 'title'>; run?: Pick<WorkflowRunSummary, 'id' | 'name' | 'description' | 'nodes'>; runNode?: Pick<WorkflowNodeState, 'id' | 'label' | 'prompt'>; toolLabel?: string; toolPrompt?: string },
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): ResolvedTitle {
  if (input.kind === 'workflow' && input.run) { const text = resolveRunDisplayName(input.run); return { text, isFallback: text === input.run.id } }
  if (input.kind === 'action') {
    const lbl = input.runNode?.label?.trim()
    return lbl && !isPlaceholderNodeLabel(lbl) ? { text: firstLineOf(lbl, 60), isFallback: false } : { text: input.runNode?.label || input.runNode?.id || resolveLocalizedText(COPY.actionLabel, locale), isFallback: true }
  }
  if (input.conversationId !== undefined && input.summary?.title) {
    const custom = input.summary.title.trim()
    if (custom && !isPlaceholderSubagentTitle(custom, input.conversationId)) return { text: firstLineOf(custom, 60), isFallback: false }
  }
  const cands = [
    input.run && !isPlaceholderRunName(input.run.name, input.run.id) ? input.run.name : undefined,
    input.toolLabel && !isPlaceholderNodeLabel(input.toolLabel) ? input.toolLabel : undefined,
    input.runNode?.label && !isPlaceholderNodeLabel(input.runNode.label) ? input.runNode.label : undefined,
    input.toolPrompt ?? input.runNode?.prompt ?? input.run?.nodes?.[0]?.prompt,
  ]
  for (const c of cands) { const cleaned = c?.trim() ? extractCleanPreviewLine(c, 60) : ''; if (cleaned) return { text: cleaned, isFallback: false } }
  return { text: input.conversationId !== undefined ? fallbackConversationTitle(input.conversationId, locale) : resolveLocalizedText(COPY.subagentLabel, locale), isFallback: true }
}

export function resolveWorkflowToolFallbackLabel(input: unknown, locale: HelmxLocale = DEFAULT_HELMX_LOCALE, presentationMeta?: unknown): string {
  const label = inputString(input, 'label') ?? inputString(input, 'name')
  if (label) return firstLineOf(label, 60)
  const meta = asPlainRecord(presentationMeta), metaLabel = meta ? inspectString(meta, 'label') : undefined
  if (metaLabel && !isPlaceholderRunName(metaLabel, typeof meta?.['runId'] === 'string' ? meta['runId'] : '')) return firstLineOf(metaLabel, 60)
  const scriptPath = inputString(input, 'scriptPath')
  if (scriptPath) return firstLineOf(scriptPath, 60)
  const rawSkill = asPlainRecord(asPlainRecord(input)?.['skill'])
  const skillId = rawSkill ? inspectString(rawSkill, 'skillId') : undefined, skillPath = rawSkill ? inspectString(rawSkill, 'path') : undefined
  if (skillId && skillPath) return firstLineOf(`${skillId}/${skillPath}`, 60)
  const resumeId = inputString(input, 'resumeFromRunId')
  if (resumeId) return traceResumeFallbackLabel(resumeId, locale)
  const script = inputString(input, 'script')
  return script ? (/name\s*:\s*["']([^"']+)["']/.exec(script)?.[1] ?? firstLineOf(script, 60)) : 'SubagentWorkflow'
}

// 2. Timing extraction
export interface WorkflowTimingSummary { wallElapsedMs?: number; nodeTotalDurationMs?: number; measuredNodeCount: number; startedAt?: number; settledAt?: number }

export function resolveRunElapsedMs(run: WorkflowRunSummary, nowMs?: number): number | undefined {
  if (!Number.isFinite(run.createdAt) || run.createdAt <= 0) return undefined
  const endAt = run.status === 'running' ? nowMs : (run.settledAt ?? run.updatedAt)
  return endAt !== undefined && Number.isFinite(endAt) && endAt >= run.createdAt ? endAt - run.createdAt : undefined
}
export function resolveNodeElapsedMs(node: WorkflowNodeState, nowMs?: number): number | undefined {
  if (node.status === 'running') return node.startedAt !== undefined && nowMs !== undefined && nowMs >= node.startedAt ? nowMs - node.startedAt : undefined
  if (node.durationMs !== undefined && Number.isFinite(node.durationMs) && node.durationMs >= 0) return node.durationMs
  return node.startedAt !== undefined && node.settledAt !== undefined && node.settledAt >= node.startedAt ? node.settledAt - node.startedAt : undefined
}
export function summarizeWorkflowTiming(run: WorkflowRunSummary, nowMs?: number): WorkflowTimingSummary {
  const wallElapsedMs = resolveRunElapsedMs(run, nowMs), settledAt = run.settledAt ?? run.updatedAt
  let nodeTotal = 0, measured = 0
  for (const node of run.nodes ?? []) { const ms = resolveNodeElapsedMs(node, nowMs); if (ms !== undefined) { nodeTotal += ms; measured++ } }
  return {
    ...(wallElapsedMs !== undefined ? { wallElapsedMs } : {}), ...(measured > 0 ? { nodeTotalDurationMs: nodeTotal } : {}),
    measuredNodeCount: measured, ...(run.createdAt > 0 ? { startedAt: run.createdAt } : {}), ...(run.status !== 'running' && settledAt > 0 ? { settledAt } : {}),
  }
}
export function resolveSubagentElapsedMs(input: { backgroundRun?: WorkflowRunSummary; summary?: ConversationSummary; startedAt?: number; durationMs?: number; nowMs?: number; status: ExecutionStatus; isBackgroundHandle?: boolean }): number | undefined {
  if (isActiveExecutionStatus(input.status)) {
    const start = input.backgroundRun?.status === 'running' ? input.backgroundRun.createdAt : input.startedAt
    if (start !== undefined && Number.isFinite(start)) return input.nowMs !== undefined && input.nowMs >= start ? input.nowMs - start : undefined
    if (!input.backgroundRun && input.summary) {
      const t = resolveConversationTiming(input.summary, input.nowMs)
      return input.status === 'blocked' || t.isBlocked ? (t.currentRunMs ?? t.waitingMs) : t.currentRunMs
    }
    return undefined
  }
  if (input.backgroundRun) {
    const nodeDur = input.backgroundRun.nodes?.[0]?.durationMs
    return input.backgroundRun.status === 'running' ? (nodeDur !== undefined && nodeDur >= 0 ? nodeDur : undefined) : (nodeDur ?? resolveRunElapsedMs(input.backgroundRun, input.nowMs))
  }
  return input.isBackgroundHandle ? undefined : input.durationMs !== undefined && input.durationMs >= 0 ? input.durationMs : undefined
}

// 3. Tool call <-> Run / Subagent association + WeakMap O(1) index
export interface SubagentTimelineCallLike { callId: string; toolName: string; input?: unknown; status?: 'running' | 'done' | 'error'; presentationMeta?: unknown }
export interface SubagentExecutionMeta { run?: WorkflowRunSummary; worktree?: { path: string; branch: string; id?: string; baseCommit?: string }; agentType?: string; executionId?: string; nodeId?: string; effectiveCwd?: string }

const parseResumeConvId = (input: unknown): number | undefined => {
  const raw = asPlainRecord(input)?.['resume']
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : undefined
}

export function resolveSubagentConversationId(
  input: { callId: string | undefined; input: unknown; presentationMeta?: unknown },
  parentConvId: number,
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'parentToolCallId'>>,
): number | undefined {
  const fromMeta = parseSubagentExecutionInfo(input.presentationMeta)?.conversationId
  if (fromMeta !== undefined) return fromMeta
  if (input.callId) { const hit = conversations.find((c) => c.parentConversationId === parentConvId && c.parentToolCallId === input.callId); if (hit) return hit.id }
  const resumeId = parseResumeConvId(input.input)
  return resumeId !== undefined && conversations.some((c) => c.id === resumeId && c.parentConversationId === parentConvId) ? resumeId : undefined
}

export function resolveSubagentExecutionMeta(input: { callId: string | undefined; presentationMeta?: unknown }, parentConvId: number, runs: ReadonlyArray<WorkflowRunSummary>): SubagentExecutionMeta {
  const info = parseSubagentExecutionInfo(input.presentationMeta)
  const run = (input.callId ? runs.find((r) => r.conversationId === parentConvId && r.parentToolCallId === input.callId) : undefined)
    ?? (info?.runId?.startsWith('wf_') ? runs.find((r) => r.conversationId === parentConvId && r.id === info.runId) : undefined)
  const n = run?.nodes?.[0]
  const worktree = run?.nodes?.find((x) => x.worktree !== undefined)?.worktree ?? info?.worktree
  const executionId = n?.executionId ?? info?.executionId, nodeId = n?.nodeId ?? info?.nodeId, effectiveCwd = n?.effectiveCwd ?? info?.effectiveCwd
  return { ...(run ? { run } : {}), ...(worktree ? { worktree } : {}), ...(n?.agentType ? { agentType: n.agentType } : {}), ...(executionId ? { executionId } : {}), ...(nodeId ? { nodeId } : {}), ...(effectiveCwd ? { effectiveCwd } : {}) }
}

export function resolveWorkflowRunForTool(input: { callId: string | undefined; presentationMeta?: unknown }, parentConvId: number, runs: ReadonlyArray<WorkflowRunSummary>): WorkflowRunSummary | undefined {
  if (input.callId) { const byCall = runs.find((r) => r.conversationId === parentConvId && r.parentToolCallId === input.callId); if (byCall) return byCall }
  const meta = asPlainRecord(input.presentationMeta)
  const runId = typeof meta?.['runId'] === 'string' ? meta['runId'] : typeof meta?.['id'] === 'string' ? meta['id'] : undefined
  return runId ? runs.find((r) => r.conversationId === parentConvId && r.id === runId) : undefined
}

export const isBackgroundWorkflowResultHandle = (presentationMeta: unknown): boolean => asPlainRecord(presentationMeta)?.['background'] === true
export interface SubagentLatestCallIndex { readonly latestByTarget: ReadonlyMap<string, string>; readonly knownCallIds: ReadonlySet<string> }

const EMPTY_INDEX: SubagentLatestCallIndex = { latestByTarget: new Map(), knownCallIds: new Set() }
const latestCallCache = new WeakMap<ReadonlyArray<SubagentTimelineCallLike>, WeakMap<ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'parentToolCallId'>>, Map<number, SubagentLatestCallIndex>>>()

export function buildSubagentLatestCallIndex(
  calls: ReadonlyArray<SubagentTimelineCallLike>,
  parentConvId: number,
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'parentToolCallId'>>,
): SubagentLatestCallIndex {
  if (calls.length === 0) return EMPTY_INDEX
  let byConvs = latestCallCache.get(calls); if (!byConvs) latestCallCache.set(calls, (byConvs = new WeakMap()))
  let byParent = byConvs.get(conversations); if (!byParent) byConvs.set(conversations, (byParent = new Map()))
  const hit = byParent.get(parentConvId); if (hit) return hit

  const childByCallId = new Map<string, number>(), childIds = new Set<number>()
  for (const c of conversations) {
    if (c.parentConversationId !== parentConvId) continue
    childIds.add(c.id); if (c.parentToolCallId) childByCallId.set(c.parentToolCallId, c.id)
  }
  const latestByTarget = new Map<string, string>(), knownCallIds = new Set<string>()
  for (const call of calls) {
    if (call.toolName !== 'subagent') continue
    knownCallIds.add(call.callId)
    const info = parseSubagentExecutionInfo(call.presentationMeta)
    let childId = info?.conversationId ?? (call.callId ? childByCallId.get(call.callId) : undefined)
    if (childId === undefined) { const rid = parseResumeConvId(call.input); if (rid !== undefined && childIds.has(rid)) childId = rid }
    if (childId !== undefined) { latestByTarget.set(`conv:${childId}`, call.callId); continue }
    const execId = info?.executionId ?? inputString(call.input, 'resume')
    if (execId) latestByTarget.set(`ext:${execId}`, call.callId)
  }
  const index: SubagentLatestCallIndex = { latestByTarget, knownCallIds }
  byParent.set(parentConvId, index)
  return index
}

export function isLatestSubagentCallForTarget(
  props: { callId: string; timelineCalls?: ReadonlyArray<SubagentTimelineCallLike>; conversationId: number },
  childConvId: number | undefined,
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'parentToolCallId'>>,
  externalExecutionId?: string,
): boolean {
  if (childConvId === undefined && externalExecutionId === undefined) return true
  const index = buildSubagentLatestCallIndex(props.timelineCalls ?? [], props.conversationId, conversations)
  if (!index.knownCallIds.has(props.callId)) return true
  const latest = index.latestByTarget.get(childConvId !== undefined ? `conv:${childConvId}` : `ext:${externalExecutionId ?? ''}`)
  return latest === undefined || latest === props.callId
}

export function extractToolMetaLabel(props: Pick<ToolViewProps, 'input' | 'presentationMeta'>): { label?: string; prompt?: string } {
  const label = inputString(props.input, 'label'), prompt = inputString(props.input, 'prompt') ?? inputString(props.input, 'task')
  return { ...(label !== undefined ? { label } : {}), ...(prompt !== undefined ? { prompt } : {}) }
}

// 4. Phase sections, logs, model badges & resumability helpers
export interface WorkflowPhaseSection { key: string; index: number; title: string; detail?: string; status: ExecutionStatus; nodes: WorkflowNodeState[]; doneCount: number; totalCount: number }

function sectionStatusOf(nodes: WorkflowNodeState[], runStatus: WorkflowRunSummary['status']): ExecutionStatus {
  if (nodes.some((n) => n.status === 'running')) return 'working'
  if (nodes.every((n) => n.status === 'pending')) return 'pending'
  if (nodes.some((n) => n.status === 'failed')) return 'error'
  if (nodes.some((n) => n.status === 'aborted')) return 'aborted'
  return nodes.every((n) => n.status === 'done') ? 'done' : runStatus === 'running' ? 'working' : 'pending'
}

export function buildWorkflowPhaseSections(run: WorkflowRunSummary, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): WorkflowPhaseSection[] {
  const nodes = run.nodes ?? [], declared: Array<{ title: string; detail?: string }> = [], seen = new Set<string>()
  const declare = (title: string | undefined, detail?: string) => { const k = title?.trim(); if (k && !seen.has(k)) { seen.add(k); declared.push({ title: k, ...(detail !== undefined ? { detail } : {}) }) } }
  for (const p of run.phases ?? []) declare(p.title, p.detail)
  for (const p of run.progress ?? []) if (p.kind === 'phase') declare(p.title)
  for (const n of nodes) declare(n.phaseTitle)

  const make = (key: string, index: number, title: string, group: WorkflowNodeState[], detail?: string): WorkflowPhaseSection => ({
    key, index, title, ...(detail !== undefined ? { detail } : {}), status: sectionStatusOf(group, run.status),
    nodes: group, doneCount: group.filter((n) => n.status === 'done').length, totalCount: group.length,
  })
  if (declared.length === 0) return [make('default', 0, '', [...nodes])]

  const buckets = new Map<string, WorkflowNodeState[]>(), leftovers: WorkflowNodeState[] = []
  for (const n of nodes) {
    const k = n.phaseTitle?.trim()
    if (k && seen.has(k)) { const l = buckets.get(k); if (l) l.push(n); else buckets.set(k, [n]) } else leftovers.push(n)
  }
  const sections = declared.map((p, i) => make(`phase:${i}:${p.title}`, i, p.title, buckets.get(p.title) ?? [], p.detail))
  if (leftovers.length > 0) { const title = resolveLocalizedText(COPY.defaultPhaseTitle, locale); sections.push(make(`phase:${declared.length}:${title}`, declared.length, title, leftovers)) }
  return sections
}

export interface WorkflowLogLine { key: string; at: number; message: string }
export const extractWorkflowLogs = (run: WorkflowRunSummary): WorkflowLogLine[] =>
  (run.progress ?? []).filter((p): p is Extract<typeof p, { kind: 'log' }> => p.kind === 'log').map((p, i) => ({ key: `log:${i}:${p.at}`, at: p.at, message: p.message }))

export interface ExecutionModelSpec { model: string; thinkingLevel?: string }
const normThinking = (raw: string | undefined): string | undefined => { const t = raw?.trim(); return t && t !== 'off' ? t : undefined }

export function resolveNodeModelSpec(node: Pick<WorkflowNodeState, 'kind' | 'model' | 'thinkingLevel'>, summary?: Partial<Pick<ConversationSummary, 'model' | 'thinkingLevel'>>): ExecutionModelSpec | undefined {
  if (node.kind === 'action') return undefined
  const model = summary?.model?.trim() || node.model?.trim()
  if (!model) return undefined
  const thinkingLevel = normThinking(summary?.thinkingLevel !== undefined ? summary.thinkingLevel : node.thinkingLevel)
  return { model, ...(thinkingLevel ? { thinkingLevel } : {}) }
}
export const resolveNodeModel = (node: Pick<WorkflowNodeState, 'kind' | 'model'>, summary?: Pick<ConversationSummary, 'model'>): string | undefined => resolveNodeModelSpec(node, summary)?.model

export function resolveRunModelSpecs(run: Pick<WorkflowRunSummary, 'nodes' | 'phases'>, byId?: ReadonlyMap<number, Pick<ConversationSummary, 'model' | 'thinkingLevel'>>): ExecutionModelSpec[] {
  const seen = new Set<string>(), specs: ExecutionModelSpec[] = []
  const push = (spec: ExecutionModelSpec | undefined) => {
    const trimmed = spec?.model.trim()
    if (!trimmed || formatShortModelName(trimmed) === undefined) return
    const thinkingLevel = normThinking(spec?.thinkingLevel), key = `${trimmed}\0${thinkingLevel ?? ''}`
    if (!seen.has(key)) { seen.add(key); specs.push({ model: trimmed, ...(thinkingLevel ? { thinkingLevel } : {}) }) }
  }
  for (const n of run.nodes ?? []) push(resolveNodeModelSpec(n, n.conversationId !== undefined ? byId?.get(n.conversationId) : undefined))
  if (specs.length === 0) for (const p of run.phases ?? []) if (p.model) push({ model: p.model })
  return specs
}
export const resolveRunModels = (run: Pick<WorkflowRunSummary, 'nodes' | 'phases'>, byId?: ReadonlyMap<number, Pick<ConversationSummary, 'model' | 'thinkingLevel'>>): string[] =>
  [...new Set(resolveRunModelSpecs(run, byId).map((s) => s.model))]

export const formatNodeStats = (n: WorkflowNodeState): string[] => (n.tokens !== undefined && n.tokens > 0 ? [`${n.tokens >= 1000 ? `${(n.tokens / 1000).toFixed(1)}k` : String(n.tokens)} tok`] : [])
const isResumableStopped = (r: WorkflowRunSummary): boolean => r.resumedByRunId === undefined && (r.status === 'failed' || r.status === 'aborted') && r.resumable === true
export const canResumeWorkflowRun = (r: WorkflowRunSummary): boolean => r.kind !== 'subagent' && isResumableStopped(r)
export const canResumeSubagentRun = (r: WorkflowRunSummary | undefined): boolean => r !== undefined && r.kind === 'subagent' && isResumableStopped(r)
export const canReplayWorkflowRun = (r: WorkflowRunSummary): boolean => r.kind !== 'subagent' && r.status === 'completed'
export const listResumableFailedRuns = (runs: ReadonlyArray<WorkflowRunSummary>, convId: number): WorkflowRunSummary[] =>
  runs.filter((r) => r.conversationId === convId && r.status === 'failed' && r.resumable === true && r.resumedByRunId === undefined)

export function collectPendingAskConversations(run: Pick<WorkflowRunSummary, 'carrierConversationId' | 'nodes'>, byId: ReadonlyMap<number, ConversationSummary>, descendants?: ReadonlyArray<ExecutionNode>): ConversationSummary[] {
  const ids = new Set<number>()
  if (run.carrierConversationId !== undefined) ids.add(run.carrierConversationId)
  for (const n of run.nodes ?? []) if (n.conversationId !== undefined) ids.add(n.conversationId)
  const visit = (nodes: ReadonlyArray<ExecutionNode>) => { for (const n of nodes) { if (n.conversationId !== undefined) ids.add(n.conversationId); if (n.children.length) visit(n.children) } }
  if (descendants?.length) visit(descendants)
  return [...ids].map((id) => byId.get(id)).filter((c): c is ConversationSummary => c !== undefined && c.pendingAskCount > 0).sort((a, b) => a.id - b.id)
}

// 5. Live one-line activity snippet
export interface LiveSnippet { tag?: string; text: string; isError?: boolean }
function formatLiveToolCall(tool: ConversationLive['tools'][number], cwd: string | undefined): string {
  const input = asPlainRecord(tool.input), cmd = input ? inputString(input, 'command') : undefined
  if (cmd) return `${tool.toolName}: ${firstLineOf(cmd, 80)}`
  const rawPath = input ? (inputString(input, 'path') ?? inputString(input, 'file_path') ?? inputString(input, 'Path')) : undefined
  if (!rawPath) return tool.toolName
  const normCwd = cwd?.replace(/\\/g, '/').replace(/\/+$/, '') ?? '', normPath = rawPath.replace(/\\/g, '/')
  return `${tool.toolName}: ${firstLineOf(normCwd && normPath.startsWith(`${normCwd}/`) ? normPath.slice(normCwd.length + 1) : rawPath, 80)}`
}

export function resolveLiveSnippet(
  input: { status: ExecutionStatus; summary?: ConversationSummary; live?: ConversationLive; pendingAsk?: AskSpec; run?: WorkflowRunSummary; runNode?: WorkflowNodeState; loadError?: string },
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): LiveSnippet | undefined {
  const t = (text: LocalizedText) => resolveLocalizedText(text, locale)
  if (input.loadError) return { tag: t(COPY.tagError), text: firstLineOf(input.loadError, 100), isError: true }
  if (input.pendingAsk) return { tag: t(COPY.tagApproval), text: firstLineOf(resolveLocalizedText(input.pendingAsk.title, locale) || t(STATUS_COPY.blocked), 100) }
  if (input.status === 'working') {
    if (input.live) {
      const running = (input.live.tools ?? []).filter((x) => x.status === 'running')
      if (running[0]) return { tag: t(COPY.tagTool), text: `${formatLiveToolCall(running[0], input.summary?.cwd)}${running.length > 1 ? ` +${running.length - 1}` : ''}` }
      const liveText = input.live.text ? extractCleanPreviewLine(input.live.text, 100) : ''
      if (liveText) return { tag: t(COPY.tagOutput), text: liveText }
      if (input.live.thinking?.trim()) return { tag: t(COPY.tagThinking), text: extractCleanPreviewLine(input.live.thinking, 100) || t(COPY.snippetThinking) }
    }
    const doing = input.summary?.doing?.trim()
    return { text: doing ? firstLineOf(doing, 100) : (input.runNode?.phaseTitle || t(COPY.snippetStarting)) }
  }
  if (input.status === 'aborted') {
    const reason = input.runNode?.error?.trim() || (input.run?.status === 'aborted' ? input.run.error?.trim() : '')
    return { text: reason ? firstLineOf(reason, 100) : t(COPY.snippetAborted), isError: false }
  }
  if (input.status === 'error') {
    const err = input.runNode?.error?.trim() || input.run?.error?.trim() || (input.runNode?.gate?.ok === false ? input.runNode.gate.output.trim() : '')
    return err ? { tag: t(COPY.tagError), text: firstLineOf(err, 100), isError: true } : { text: t(COPY.snippetExecFailed), isError: true }
  }
  if (input.status === 'done') {
    const preview = summarizeJsonPreview(input.runNode?.output ?? input.runNode?.outputPreview ?? input.run?.resultPreview ?? input.run?.result, 100)
    if (preview) return { tag: t(COPY.tagOutput), text: preview }
  }
  return undefined
}

// 6. Active tray projection & worktree badge helpers
export interface ActiveTrayItem {
  key: string; kind: ExecutionNodeKind; title: string; isFallbackTitle: boolean; status: ExecutionStatus; isWorking: boolean; isBlocked: boolean
  conversationId?: number; activityConversationId?: number; runId?: string; progress?: { done: number; total: number }
  doing?: string; startedAt?: number; pendingAskSince?: number; canAbort: boolean
}
export interface ActiveTraySummary { items: ActiveTrayItem[]; activeCount: number; runningCount: number; blockedCount: number; earliestStartedAt?: number; earliestPendingAskSince?: number }

const SPAWN_PREFIX = 'helmx/spawn-'
export const isManagedSpawnBranch = (branch: string): boolean => branch.startsWith(SPAWN_PREFIX)
export const managedSpawnBranchShortId = (branch: string): string | undefined => (branch.startsWith(SPAWN_PREFIX) ? branch.slice(SPAWN_PREFIX.length) || undefined : undefined)
export const isManagedWorktree = (wt: { id?: string; baseCommit?: string; branch: string }): boolean => Boolean(wt.id || wt.baseCommit) || isManagedSpawnBranch(wt.branch)

const isActiveNode = (n: ExecutionNode): boolean => isActiveExecutionStatus(n.status) || n.aggregated.running > 0 || n.aggregated.blocked > 0 || n.run?.status === 'running'
const minDefined = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined ? b : b === undefined ? a : Math.min(a, b))

function earliestPendingAskOf(node: ExecutionNode): number | undefined {
  const blocked = node.status === 'blocked' || node.summary?.status === 'blocked' || (node.summary?.pendingAskCount ?? 0) > 0
  let min = blocked ? firstPositiveTimestamp(node.summary?.pendingAskSince) : undefined
  for (const c of node.children) min = minDefined(min, earliestPendingAskOf(c))
  return min
}
function deepestMatchingConvId(node: ExecutionNode, match: (n: ExecutionNode) => boolean, includeSelf: boolean): number | undefined {
  for (const c of node.children) { const d = deepestMatchingConvId(c, match, true); if (d !== undefined) return d }
  return includeSelf && match(node) && node.conversationId !== undefined ? node.conversationId : undefined
}
function earliestStartedAtOf(node: ExecutionNode): number | undefined {
  const direct = firstPositiveTimestamp(node.run?.createdAt, node.runNode?.startedAt, node.summary?.runStartedAt, node.summary?.createdAt)
  if (direct !== undefined) return direct
  let min: number | undefined
  for (const c of node.children) min = minDefined(min, earliestStartedAtOf(c))
  return min
}

function compareTrayNodes(a: ExecutionNode, b: ExecutionNode): number {
  if (a.conversationId !== undefined && b.conversationId !== undefined) { if (a.conversationId !== b.conversationId) return a.conversationId - b.conversationId }
  else {
    const diff = (firstPositiveTimestamp(a.summary?.createdAt, a.run?.createdAt, a.runNode?.startedAt) ?? 0) - (firstPositiveTimestamp(b.summary?.createdAt, b.run?.createdAt, b.runNode?.startedAt) ?? 0)
    if (diff !== 0) return diff
  }
  const aId = a.run?.id ?? a.key, bId = b.run?.id ?? b.key
  return aId !== bId ? (aId < bId ? -1 : 1) : a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

export function buildActiveTraySummary(input: BuildExecutionTreeInput, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): ActiveTraySummary {
  const activeNodes = buildExecutionTree(input).filter(isActiveNode).sort(compareTrayNodes)
  if (activeNodes.length === 0) return { items: [], activeCount: 0, runningCount: 0, blockedCount: 0 }
  let runningCount = 0, blockedCount = 0, earliestStartedAt: number | undefined, earliestPendingAskSince: number | undefined

  const items: ActiveTrayItem[] = activeNodes.map((node) => {
    const isBlocked = node.status === 'blocked' || node.aggregated.blocked > 0
    const isWorking = node.status === 'working' || node.aggregated.running > 0 || node.run?.status === 'running'
    if (isBlocked) blockedCount++
    if (isWorking) runningCount++
    const startedAt = earliestStartedAtOf(node), pendingAskSince = isBlocked ? earliestPendingAskOf(node) : undefined
    earliestStartedAt = minDefined(earliestStartedAt, startedAt)
    earliestPendingAskSince = minDefined(earliestPendingAskSince, pendingAskSince)

    const resolvedTitle = resolveNodeTitle({ kind: node.kind, conversationId: node.conversationId, summary: node.summary, run: node.run, runNode: node.runNode }, locale)
    const title = resolvedTitle.isFallback && node.kind === 'agent' ? resolveLocalizedText(COPY.subagentLabel, locale) : resolvedTitle.text
    const runNodes = node.kind === 'workflow' ? node.run?.nodes : undefined
    const progress = runNodes?.length
      ? { done: runNodes.filter((n) => n.status === 'done').length, total: runNodes.length }
      : node.children.length > 1
        ? { done: node.children.filter((c) => !isActiveExecutionStatus(c.status) && c.status !== 'pending').length, total: node.children.length }
        : undefined
    const selfActive = isActiveExecutionStatus(node.status), deepestActive = deepestMatchingConvId(node, isActiveNode, false)
    const activityConversationId = isBlocked
      ? deepestMatchingConvId(node, (n) => n.status === 'blocked', true) ?? deepestActive ?? node.conversationId
      : node.conversationId !== undefined && selfActive ? node.conversationId : deepestActive ?? node.conversationId
    const doing = selfActive ? node.summary?.doing?.trim() || undefined : undefined
    return {
      key: node.key, kind: node.kind, title, isFallbackTitle: resolvedTitle.isFallback,
      status: isBlocked ? 'blocked' : isWorking ? 'working' : node.aggregated.status, isWorking, isBlocked,
      ...(node.conversationId !== undefined ? { conversationId: node.conversationId } : {}),
      ...(activityConversationId !== undefined ? { activityConversationId } : {}),
      ...(node.run ? { runId: node.run.id } : {}), ...(progress ? { progress } : {}), ...(doing ? { doing } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}), ...(pendingAskSince !== undefined ? { pendingAskSince } : {}),
      canAbort: node.run?.status === 'running',
    }
  })
  return { items, activeCount: items.length, runningCount, blockedCount, ...(earliestStartedAt !== undefined ? { earliestStartedAt } : {}), ...(earliestPendingAskSince !== undefined ? { earliestPendingAskSince } : {}) }
}

// 7. JSON Schema args form adapter (thin delegation to @helmx/plugin-client)
export type ArgsFormValue = SchemaFieldDraftValue
export type ArgsFormFieldSpec = SchemaFormFieldSpec
export type HydrateFormArgsResult = HydrateSchemaFormResult
export type CompileFormArgsResult = { ok: true; args: Record<string, unknown> } | { ok: false; fieldErrors: Record<string, string>; summary: string }
export { allowsUnsetChoice, extractSchemaFormFields, toSchemaFieldSpec }
export const buildInitialFormState = buildSchemaFormInitialState
export const serializeFormValuesToJson = serializeSchemaFormValuesToJson
export const hydrateFormValuesFromJson = hydrateSchemaFormValuesFromJson
export function compileFormValuesToArgs(fields: ReadonlyArray<ArgsFormFieldSpec>, values: Readonly<Record<string, ArgsFormValue>>, touched: Readonly<Record<string, boolean>>, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): CompileFormArgsResult {
  const result = validateAndBuildSchemaFormPayload(fields, values, locale, { touched })
  return result.ok ? { ok: true, args: result.payload } : result
}
