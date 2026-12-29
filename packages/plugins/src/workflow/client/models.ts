/**
 * Unified pure execution, status, phase, timing, tool-association, live-snippet,
 * active-tray, and args-form domain model for `builtin:workflow` UI surfaces.
 * Zero React/DOM dependencies; confined strictly inside `workflow/client/`.
 */
import { DEFAULT_HELMX_LOCALE, resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'
import {
  allowsUnsetChoice, buildSchemaFormInitialState, extractSchemaFormFields, hydrateSchemaFormValuesFromJson, readString,
  serializeSchemaFormValuesToJson, toSchemaFieldSpec, validateAndBuildSchemaFormPayload,
  type HydrateSchemaFormResult, type SchemaFormDraftValue, type SchemaFormFieldSpec,
} from '@helmx/plugin-client'
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../contracts-types.js'
import { COPY, STATUS_COPY, fallbackConversationTitle, traceResumeFallbackLabel } from './copy.js'
import { type ExecutionStatus, type ExecutionNodeKind, type ExecutionNode, isActiveExecutionStatus, firstPositiveTimestamp, executionTurn } from '../execution-status.js'
import { aggregateExecutionNodes, buildExecutionTree, buildLeafNodesForRun, type BuildExecutionTreeInput } from '../execution-tree.js'
import {
  asPlainRecord, extractCleanPreviewLine, firstLineOf, formatShortModelName, inputString, inspectString,
  isPlaceholderNodeLabel, isPlaceholderRunName, isPlaceholderSubagentTitle, parseSubagentExecutionInfo, summarizeJsonPreview,
} from './parsers.js'

export * from '../execution-status.js'
export { aggregateExecutionNodes, buildExecutionTree, buildLeafNodesForRun, type BuildExecutionTreeInput }

export interface ResolvedTitle { text: string; isFallback: boolean }
export function resolveRunDisplayName(run: Pick<WorkflowRunSummary, 'id' | 'name' | 'description'>): string {
  const name = run.name.trim()
  if (!isPlaceholderRunName(name, run.id)) return name
  return (run.description?.trim() ? firstLineOf(run.description, 60) : '') || run.id
}

export function resolveNodeTitle(
  input: { kind: ExecutionNodeKind; conversationId?: number; summary?: Pick<ConversationSummary, 'title'>; run?: Pick<WorkflowRunSummary, 'id' | 'name' | 'description' | 'nodes'>; runNode?: Pick<WorkflowNodeState, 'id' | 'label' | 'prompt'>; toolPrompt?: string },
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

// 3. Tool call <-> Run / Subagent association
export interface SubagentExecutionMeta { run?: WorkflowRunSummary; worktree?: { path: string; branch: string; id?: string; baseCommit?: string }; agentType?: string; executionId?: string; nodeId?: string; effectiveCwd?: string }

export const parseResumeConvId = (input: unknown): number | undefined => {
  const raw = asPlainRecord(input)?.['resume']
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : undefined
}

export function resolveSubagentConversationId(
  input: { callId: string | undefined; input?: unknown; presentationMeta?: unknown },
  parentConvId: number,
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'parentToolCallId'>>,
): number | undefined {
  const info = parseSubagentExecutionInfo(input.presentationMeta)
  if (info?.conversationId !== undefined || info?.executionId !== undefined) return info.conversationId
  if (asPlainRecord(input.presentationMeta)?.ok === false) return undefined
  const resumeId = parseResumeConvId(input.input)
  if (resumeId !== undefined) return conversations.some((c) => c.id === resumeId && c.parentConversationId === parentConvId) ? resumeId : undefined
  if (!input.callId) return undefined
  const hits = conversations.filter(c => c.parentConversationId === parentConvId && c.parentToolCallId === input.callId)
  return hits.length === 1 ? hits[0]!.id : undefined
}

export function resolveSubagentExecutionMeta(input: { callId: string | undefined; presentationMeta?: unknown }, parentConvId: number, runs: ReadonlyArray<WorkflowRunSummary>): SubagentExecutionMeta {
  const info = parseSubagentExecutionInfo(input.presentationMeta)
  const run = resolveWorkflowRunForTool(input, parentConvId, runs)
  const n = run?.nodes?.[0]
  const worktree = run?.nodes?.find((x) => x.worktree !== undefined)?.worktree ?? info?.worktree
  const executionId = n?.executionId ?? info?.executionId, nodeId = n?.nodeId ?? info?.nodeId, effectiveCwd = n?.effectiveCwd ?? info?.effectiveCwd
  return { ...(run ? { run } : {}), ...(worktree ? { worktree } : {}), ...(n?.agentType ? { agentType: n.agentType } : {}), ...(executionId ? { executionId } : {}), ...(nodeId ? { nodeId } : {}), ...(effectiveCwd ? { effectiveCwd } : {}) }
}

export function resolveWorkflowRunForTool(input: { callId: string | undefined; presentationMeta?: unknown }, parentConvId: number, runs: ReadonlyArray<WorkflowRunSummary>): WorkflowRunSummary | undefined {
  const meta = asPlainRecord(input.presentationMeta)
  const runId = meta && (inspectString(meta, 'runId') ?? inspectString(meta, 'id'))
  // A provider may reuse call IDs. An explicit receipt must never bind to a different run.
  if (runId) return runs.find(r => r.conversationId === parentConvId && r.id === runId)
  if (!input.callId || meta?.ok === false) return undefined
  const hits = runs.filter(r => r.conversationId === parentConvId && r.parentToolCallId === input.callId)
  return hits.length === 1 ? hits[0] : undefined
}

export const isBackgroundWorkflowResultHandle = (presentationMeta: unknown): boolean => asPlainRecord(presentationMeta)?.['background'] === true

export function extractToolMetaLabel(input: unknown): { label?: string; prompt?: string } {
  const record = asPlainRecord(input)
  if (!record) return {}
  const label = inspectString(record, 'label')
  const prompt = readString(record, 'prompt') ?? readString(record, 'task')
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

type ModelSummary = Partial<Pick<ConversationSummary, 'model' | 'thinkingLevel' | 'runStartedAt' | 'pendingAskSince'>>
export function resolveNodeModelSpec(node: Pick<WorkflowNodeState, 'kind' | 'model' | 'thinkingLevel' | 'settledAt'>, current?: ModelSummary, run?: Pick<WorkflowRunSummary, 'status' | 'settledAt'>): ExecutionModelSpec | undefined {
  if (node.kind === 'action') return undefined
  const recorded = node.settledAt !== undefined || run && run.status !== 'running'
  const summary = recorded && node.model ? undefined : executionTurn(current, node, run)
  const model = summary?.model?.trim() || node.model?.trim()
  if (!model) return undefined
  const thinkingLevel = normThinking(summary?.thinkingLevel !== undefined ? summary.thinkingLevel : node.thinkingLevel)
  return { model, ...(thinkingLevel ? { thinkingLevel } : {}) }
}
export const resolveNodeModel = (node: Pick<WorkflowNodeState, 'kind' | 'model'>, summary?: Pick<ConversationSummary, 'model'>): string | undefined => resolveNodeModelSpec(node, summary)?.model

export function resolveRunModelSpecs(run: Pick<WorkflowRunSummary, 'nodes' | 'phases' | 'status' | 'settledAt'>, byId?: ReadonlyMap<number, ModelSummary>): ExecutionModelSpec[] {
  const seen = new Set<string>(), specs: ExecutionModelSpec[] = []
  const push = (spec: ExecutionModelSpec | undefined) => {
    const trimmed = spec?.model.trim()
    if (!trimmed || formatShortModelName(trimmed) === undefined) return
    const thinkingLevel = normThinking(spec?.thinkingLevel), key = `${trimmed}\0${thinkingLevel ?? ''}`
    if (!seen.has(key)) { seen.add(key); specs.push({ model: trimmed, ...(thinkingLevel ? { thinkingLevel } : {}) }) }
  }
  for (const n of run.nodes ?? []) push(resolveNodeModelSpec(n, n.conversationId !== undefined ? byId?.get(n.conversationId) : undefined, run))
  if (specs.length === 0) for (const p of run.phases ?? []) if (p.model) push({ model: p.model })
  return specs
}
export const resolveRunModels = (run: Pick<WorkflowRunSummary, 'nodes' | 'phases' | 'status' | 'settledAt'>, byId?: ReadonlyMap<number, ModelSummary>): string[] =>
  [...new Set(resolveRunModelSpecs(run, byId).map((s) => s.model))]

export const formatNodeStats = (n: WorkflowNodeState): string[] => (n.tokens !== undefined && n.tokens > 0 ? [`${n.tokens >= 1000 ? `${(n.tokens / 1000).toFixed(1)}k` : String(n.tokens)} tok`] : [])
const isResumableStopped = (r: WorkflowRunSummary): boolean => r.resumedByRunId === undefined && (r.status === 'failed' || r.status === 'aborted') && r.resumable === true
export const canResumeWorkflowRun = (r: WorkflowRunSummary): boolean => r.kind !== 'subagent' && isResumableStopped(r)
export const canResumeSubagentRun = (r: WorkflowRunSummary | undefined): boolean => r !== undefined && r.kind === 'subagent' && isResumableStopped(r)
export const canReplayWorkflowRun = (r: WorkflowRunSummary): boolean => r.kind !== 'subagent' && r.status === 'completed'
export function canAttachSubagentByCall(run: WorkflowRunSummary): boolean {
  return run.kind === 'subagent' && !!run.parentToolCallId
    && (run.nodes ?? []).every(node => node.conversationId === undefined && node.executionId === undefined)
}

export function runConversationIds(run: Pick<WorkflowRunSummary, 'carrierConversationId' | 'nodes'>): number[] {
  return [run.carrierConversationId, ...(run.nodes ?? []).map(node => node.conversationId)].filter(id => id !== undefined)
}

export function executionConversationIds(nodes: readonly ExecutionNode[]): number[] {
  return nodes.flatMap(node => [...(node.conversationId === undefined ? [] : [node.conversationId]), ...executionConversationIds(node.children)])
}

export function collectPendingAskConversations(run: WorkflowRunSummary, byId: ReadonlyMap<number, ConversationSummary>, descendants?: ReadonlyArray<ExecutionNode>): ConversationSummary[] {
  const pending = new Map<number, ConversationSummary>()
  function include(id: number | undefined, node?: WorkflowNodeState, owner = run) {
    const c = id !== undefined && executionTurn(byId.get(id), node, owner)
    if (c && c.pendingAskCount > 0) pending.set(c.id, c)
  }
  function visit(nodes: readonly ExecutionNode[]) {
    for (const node of nodes) {
      include(node.conversationId, node.runNode, node.run)
      visit(node.children)
    }
  }
  include(run.carrierConversationId)
  for (const node of run.nodes ?? []) include(node.conversationId, node)
  if (descendants) visit(descendants)
  return [...pending.values()].sort((a, b) => a.id - b.id)
}

// 5. Workflow node status and output
export interface NodeStatusSnippet { tag?: string; text: string; isError?: boolean }
export function resolveNodeStatusSnippet(
  input: { status: ExecutionStatus; run?: WorkflowRunSummary; runNode?: WorkflowNodeState; loadError?: string },
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): NodeStatusSnippet | undefined {
  const t = (text: LocalizedText) => resolveLocalizedText(text, locale)
  if (input.loadError) return { tag: t(COPY.tagError), text: firstLineOf(input.loadError, 100), isError: true }
  if (input.status === 'working') return { text: input.runNode?.phaseTitle || t(STATUS_COPY.working) }
  if (input.status === 'blocked') return { text: t(STATUS_COPY.blocked) }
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
  startedAt?: number; pendingAskSince?: number; canAbort: boolean
}
export interface ActiveTraySummary { items: ActiveTrayItem[]; activeCount: number; runningCount: number; blockedCount: number; earliestStartedAt?: number; earliestPendingAskSince?: number }

const SPAWN_PREFIX = 'helmx/spawn-'
export const managedSpawnBranchShortId = (branch: string): string | undefined => (branch.startsWith(SPAWN_PREFIX) ? branch.slice(SPAWN_PREFIX.length) || undefined : undefined)

export const isActiveNode = (n: ExecutionNode): boolean => isActiveExecutionStatus(n.status) || n.aggregated.running > 0 || n.aggregated.blocked > 0 || n.run?.status === 'running'
const minDefined = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined ? b : b === undefined ? a : Math.min(a, b))

function earliestPendingAskOf(node: ExecutionNode): number | undefined {
  let min = node.status === 'blocked' ? firstPositiveTimestamp(node.summary?.pendingAskSince) : undefined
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
    return {
      // Binding a child conversation changes the tree key while the run stays the same.
      key: node.run ? `run:${node.run.id}` : node.key,
      kind: node.kind, title, isFallbackTitle: resolvedTitle.isFallback,
      status: isBlocked ? 'blocked' : isWorking ? 'working' : node.aggregated.status, isWorking, isBlocked,
      ...(node.conversationId !== undefined ? { conversationId: node.conversationId } : {}),
      ...(activityConversationId !== undefined ? { activityConversationId } : {}),
      ...(node.run ? { runId: node.run.id } : {}), ...(progress ? { progress } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}), ...(pendingAskSince !== undefined ? { pendingAskSince } : {}),
      canAbort: node.run?.status === 'running',
    }
  })
  return { items, activeCount: items.length, runningCount, blockedCount, ...(earliestStartedAt !== undefined ? { earliestStartedAt } : {}), ...(earliestPendingAskSince !== undefined ? { earliestPendingAskSince } : {}) }
}

// 7. JSON Schema args form adapter (thin delegation to @helmx/plugin-client)
export type ArgsFormValue = SchemaFormDraftValue
export type ArgsFormFieldSpec = SchemaFormFieldSpec
export type HydrateFormArgsResult = HydrateSchemaFormResult
export type CompileFormArgsResult = { ok: true; args: Record<string, unknown> } | { ok: false; fieldErrors: Record<string, string>; summary: string }
export { allowsUnsetChoice, extractSchemaFormFields, toSchemaFieldSpec }
export const buildInitialFormState = buildSchemaFormInitialState
export const serializeFormValuesToJson = serializeSchemaFormValuesToJson
export const hydrateFormValuesFromJson = hydrateSchemaFormValuesFromJson
export function compileFormValuesToArgs(fields: ReadonlyArray<ArgsFormFieldSpec>, values: Readonly<Record<string, ArgsFormValue>>, touched: Readonly<Record<string, boolean>>, locale: HelmxLocale = DEFAULT_HELMX_LOCALE, partial = false, omitPaths?: readonly string[]): CompileFormArgsResult {
  const result = validateAndBuildSchemaFormPayload(fields, values, locale, { touched, partial, omitDefaults: true, omitPaths })
  return result.ok ? { ok: true, args: result.payload } : result
}
