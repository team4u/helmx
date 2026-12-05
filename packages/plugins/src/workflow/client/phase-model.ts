/**
 * Phase sections, timeline logs, node stat chips, and resumability helpers.
 */
import { DEFAULT_HELMX_LOCALE, resolveLocalizedText, type HelmxLocale } from '@helmx/ui'
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../contracts-types.js'
import { COPY } from './copy.js'
import { formatShortModelName } from './parsers.js'
import type { ExecutionNode, ExecutionStatus } from './status-model.js'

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

  if (declared.length === 0) {
    return [
      {
        key: 'default',
        index: 0,
        title: '',
        status: sectionStatusOf(nodes, run.status),
        nodes: [...nodes],
        doneCount: nodes.filter((n) => n.status === 'done').length,
        totalCount: nodes.length,
      },
    ]
  }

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

  const sections: WorkflowPhaseSection[] = declared.map((p, idx) => {
    const group = buckets.get(p.title) ?? []
    return {
      key: `phase:${idx}:${p.title}`,
      index: idx,
      title: p.title,
      ...(p.detail !== undefined ? { detail: p.detail } : {}),
      status: sectionStatusOf(group, run.status),
      nodes: group,
      doneCount: group.filter((n) => n.status === 'done').length,
      totalCount: group.length,
    }
  })
  if (leftovers.length > 0) {
    sections.push({
      key: `phase:${declared.length}:${defaultTitle}`,
      index: declared.length,
      title: defaultTitle,
      status: sectionStatusOf(leftovers, run.status),
      nodes: leftovers,
      doneCount: leftovers.filter((n) => n.status === 'done').length,
      totalCount: leftovers.length,
    })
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
  if (!trimmed || trimmed === 'off') return undefined
  return trimmed
}

export function resolveNodeModelSpec(
  node: Pick<WorkflowNodeState, 'kind' | 'model' | 'thinkingLevel'>,
  summary?: Partial<Pick<ConversationSummary, 'model' | 'thinkingLevel'>>,
): ExecutionModelSpec | undefined {
  if (node.kind === 'action') return undefined
  const model = summary?.model?.trim() || node.model?.trim() || undefined
  if (!model) return undefined
  const rawThinking =
    summary !== undefined && summary.thinkingLevel !== undefined ? summary.thinkingLevel : node.thinkingLevel
  const thinkingLevel = normalizeDisplayThinkingLevel(rawThinking)
  return {
    model,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
  }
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
    specs.push({
      model: trimmed,
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    })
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
  const seen = new Set<string>()
  const models: string[] = []
  for (const spec of resolveRunModelSpecs(run, conversationsById)) {
    if (!seen.has(spec.model)) {
      seen.add(spec.model)
      models.push(spec.model)
    }
  }
  return models
}

export function formatNodeStats(node: WorkflowNodeState): string[] {
  const parts: string[] = []
  if (node.tokens !== undefined && node.tokens > 0) {
    parts.push(`${node.tokens >= 1000 ? `${(node.tokens / 1000).toFixed(1)}k` : String(node.tokens)} tok`)
  }
  return parts
}

/** Trust backend authoritative `run.resumable` on failed/aborted runs; zero client guessing. */
export function canResumeWorkflowRun(run: WorkflowRunSummary): boolean {
  if (run.kind === 'subagent' || run.resumedByRunId !== undefined) return false
  return (run.status === 'failed' || run.status === 'aborted') && run.resumable === true
}

export function canResumeSubagentRun(run: WorkflowRunSummary | undefined): boolean {
  if (run === undefined || run.kind !== 'subagent' || run.resumedByRunId !== undefined) return false
  return (run.status === 'failed' || run.status === 'aborted') && run.resumable === true
}

export function canReplayWorkflowRun(run: WorkflowRunSummary): boolean {
  return run.kind !== 'subagent' && run.status === 'completed'
}

export function listResumableFailedRuns(
  runs: ReadonlyArray<WorkflowRunSummary>,
  conversationId: number,
): WorkflowRunSummary[] {
  return runs.filter(
    (r) =>
      r.conversationId === conversationId &&
      r.status === 'failed' &&
      r.resumable === true &&
      r.resumedByRunId === undefined,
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
  if (descendantNodes !== undefined && descendantNodes.length > 0) {
    visit(descendantNodes)
  }
  const blocked: ConversationSummary[] = []
  for (const id of ids) {
    const conv = conversationsById.get(id)
    if (conv !== undefined && conv.pendingAskCount > 0) blocked.push(conv)
  }
  blocked.sort((a, b) => a.id - b.id)
  return blocked
}
