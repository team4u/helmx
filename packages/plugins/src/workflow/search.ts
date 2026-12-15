/**
 * Dynamic Omnibox `helmx.search` provider for `builtin:workflow` (zero disk I/O at query time).
 */
import {
  isPlainObject,
  type PluginSearchItem,
  type PluginSearchItemActionConfirm,
  type PluginSearchProvider,
  type PluginSearchQuery,
  type PluginSearchSuggestQuery,
} from '@helmx/protocol'
import { WORKFLOW_PLUGIN_ID, type SavedWorkflowSummary, type WorkflowPresetView, type WorkflowRunSummary } from '../contracts.js'
import { compactOneLine, descendingSuggestScore, normalizeSearchLimit, scoreSearchFields, type SearchableTextFields } from '../search-utils.js'
import { REDACTED_VALUE_MARKER } from './runs/index.js'
import { compactObj } from './runs/run-repository.js'

const MAX_SEARCHED_RUNS = 200
const MAX_SETTLED_RUNS_PER_GROUP = 2
const MAX_SUGGEST_ACTIVE_RUNS_ON_DEFS = 2
const MAX_SCHEMA_SEARCH_TOKENS = 24
const MAX_ARG_SEARCH_TOKENS = 24
const MAX_RUN_NODES_INDEXED = 16
const MAX_RUN_PROGRESS_INDEXED = 12
const MAX_TOKEN_CHARS = 80
const LIB_BREADCRUMB = { en: 'Workflow Library', 'zh-CN': '工作流库' } as const

export interface WorkflowSearchDeps {
  listPresets(): WorkflowPresetView[]
  listDefinitions(): SavedWorkflowSummary[]
  listRuns(): WorkflowRunSummary[]
  redact(text: string): string
}

type SearchCandidate =
  | { kind: 'preset'; preset: WorkflowPresetView }
  | { kind: 'workflow'; wf: SavedWorkflowSummary }
  | { kind: 'run'; run: WorkflowRunSummary }

function canQuickRunFromSchema(inputSchema: Record<string, unknown> | undefined): boolean {
  const rawRequired = inputSchema?.['required']
  if (!Array.isArray(rawRequired) || rawRequired.length === 0) return true
  const properties = isPlainObject(inputSchema?.['properties']) ? inputSchema!['properties'] : undefined
  return rawRequired.every(
    (f) => typeof f === 'string' && properties !== undefined && isPlainObject(properties[f]) && properties[f]['default'] !== undefined,
  )
}

function extractSchemaSearchTokens(inputSchema: Record<string, unknown> | undefined, redact: (text: string) => string): string[] {
  if (!isPlainObject(inputSchema) || !isPlainObject(inputSchema['properties'])) return []
  const tokens: string[] = []
  for (const [key, rawProp] of Object.entries(inputSchema['properties'])) {
    if (tokens.length >= MAX_SCHEMA_SEARCH_TOKENS) break
    const cleanKey = compactOneLine(redact(key), MAX_TOKEN_CHARS)
    if (cleanKey !== undefined) tokens.push(cleanKey)
    if (!isPlainObject(rawProp)) continue
    for (const field of ['title', 'description'] as const) {
      if (typeof rawProp[field] === 'string' && tokens.length < MAX_SCHEMA_SEARCH_TOKENS) {
        const clean = compactOneLine(redact(rawProp[field]), MAX_TOKEN_CHARS)
        if (clean !== undefined && (field !== 'title' || clean !== cleanKey)) tokens.push(clean)
      }
    }
  }
  return tokens
}

function extractArgSearchTokens(args: Record<string, unknown> | undefined, redact: (text: string) => string): string[] {
  if (!isPlainObject(args)) return []
  const tokens: string[] = []
  const pushSafe = (raw: string): void => {
    const safe = compactOneLine(redact(raw), MAX_TOKEN_CHARS)
    if (safe !== undefined && !safe.includes(REDACTED_VALUE_MARKER)) tokens.push(safe)
  }
  const visit = (value: unknown, depth: number): void => {
    if (tokens.length >= MAX_ARG_SEARCH_TOKENS || depth > 2 || value == null) return
    if (typeof value === 'string') return pushSafe(value)
    if (typeof value === 'number' && Number.isFinite(value)) return void tokens.push(String(value))
    if (Array.isArray(value)) {
      for (const item of value) {
        if (tokens.length >= MAX_ARG_SEARCH_TOKENS) break
        visit(item, depth + 1)
      }
    } else if (isPlainObject(value)) {
      for (const [key, entry] of Object.entries(value)) {
        if (tokens.length >= MAX_ARG_SEARCH_TOKENS) break
        pushSafe(key)
        visit(entry, depth + 1)
      }
    }
  }
  visit(args, 0)
  return tokens
}

const runGroupKey = (run: WorkflowRunSummary): string =>
  run.presetId !== undefined ? `preset:${run.presetId}` : run.savedName !== undefined ? `wf:${run.savedName}` : `name:${run.name}`

const isAttentionRun = (run: WorkflowRunSummary): boolean =>
  run.status === 'running' || (run.status === 'failed' && run.resumedByRunId === undefined)

function buildPresetConfirm(preset: WorkflowPresetView, redact: (text: string) => string): PluginSearchItemActionConfirm {
  const safeName = redact(preset.name)
  const target = [preset.nodeId ?? 'local', preset.cwd !== undefined ? redact(preset.cwd) : undefined].filter(Boolean).join(' · ')
  return {
    title: { en: 'Confirm preset run', 'zh-CN': '确认运行预设' },
    description: {
      en: `Launch preset "${safeName}" (${preset.workflowName} on ${target})?`,
      'zh-CN': `确定运行快捷预设“${safeName}”（${preset.workflowName}，目标：${target}）吗？`,
    },
    confirmText: { en: 'Run preset', 'zh-CN': '确认运行' },
  }
}

function toPresetSearchItem(preset: WorkflowPresetView, score: number, redact: (text: string) => string): PluginSearchItem {
  const subtitle = compactOneLine(redact(preset.description ?? [preset.workflowName, preset.nodeId, preset.cwd].filter(Boolean).join(' · ')))
  const badge =
    preset.health.status !== 'ok'
      ? { en: 'Needs attention', 'zh-CN': '配置异常' }
      : preset.lastRun?.status === 'running'
        ? { en: 'Running', 'zh-CN': '运行中' }
        : preset.lastRun?.status === 'failed'
          ? { en: 'Last failed', 'zh-CN': '上次失败' }
          : preset.pinned === true
            ? { en: 'Pinned', 'zh-CN': '已置顶' }
            : { en: 'Preset', 'zh-CN': '快捷预设' }
  return compactObj({
    id: `preset:${preset.id}`,
    kind: 'resource' as const,
    title: redact(preset.name),
    subtitle,
    breadcrumb: [LIB_BREADCRUMB, { en: 'Quick Presets', 'zh-CN': '快捷预设' }],
    icon: 'zap',
    badge,
    target: `screen:${WORKFLOW_PLUGIN_ID}/library?preset=${encodeURIComponent(preset.id)}`,
    secondaryAction:
      preset.health.status === 'ok'
        ? compactObj({
            label: { en: 'Run', 'zh-CN': '运行' },
            icon: 'play',
            actionId: 'run',
            input: { preset: preset.id },
            confirm: preset.confirmBeforeRun === true ? buildPresetConfirm(preset, redact) : undefined,
          })
        : undefined,
    score,
  })
}

function toWorkflowSearchItem(wf: SavedWorkflowSummary, score: number, redact: (text: string) => string): PluginSearchItem {
  const phaseTitles = wf.phases?.map((p) => redact(p.title)) ?? []
  const subtitle =
    (wf.description !== undefined ? compactOneLine(redact(wf.description)) : undefined) ??
    (wf.whenToUse !== undefined ? compactOneLine(redact(wf.whenToUse)) : undefined) ??
    (phaseTitles.length > 0 ? compactOneLine(phaseTitles.join(' -> ')) : undefined)
  const badge =
    wf.metadataError !== undefined
      ? { en: 'Metadata issue', 'zh-CN': '元数据异常' }
      : wf.runtime === 'node'
        ? { en: 'Node script', 'zh-CN': 'Node 脚本' }
        : wf.phases !== undefined && wf.phases.length > 0
          ? { en: `${wf.phases.length} phases`, 'zh-CN': `${wf.phases.length} 阶段` }
          : undefined
  return compactObj({
    id: `workflow:${wf.name}`,
    kind: 'resource' as const,
    title: wf.name,
    subtitle,
    breadcrumb: [LIB_BREADCRUMB],
    icon: wf.runtime === 'node' ? 'terminal' : 'workflow',
    badge,
    target: `screen:${WORKFLOW_PLUGIN_ID}/library?wf=${encodeURIComponent(wf.name)}`,
    secondaryAction:
      wf.metadataError === undefined && canQuickRunFromSchema(wf.inputSchema)
        ? { label: { en: 'Run', 'zh-CN': '运行' }, icon: 'play', actionId: 'run', input: { name: wf.name } }
        : undefined,
    score,
  })
}

const RUN_STATUS_BADGE = {
  running: { en: 'Running', 'zh-CN': '运行中' },
  failed: { en: 'Failed', 'zh-CN': '失败' },
  aborted: { en: 'Aborted', 'zh-CN': '已中止' },
  completed: { en: 'Completed', 'zh-CN': '已完成' },
} as const

function toRunSearchItem(run: WorkflowRunSummary, score: number, redact: (text: string) => string): PluginSearchItem {
  const detailSource = run.error?.trim() ? run.error : run.resultPreview?.trim() ? run.resultPreview : run.cwd
  const subtitleParts = [
    run.id,
    run.nodeId !== undefined && run.nodeId !== 'local' ? run.nodeId : undefined,
    detailSource !== undefined ? compactOneLine(redact(detailSource), 100) : undefined,
  ].filter(Boolean)
  return compactObj({
    id: `run:${run.id}`,
    kind: 'resource' as const,
    title: compactOneLine(redact(run.presetName ?? run.savedName ?? run.name), 120) ?? run.id,
    subtitle: compactOneLine(subtitleParts.join(' · '), 140),
    breadcrumb: [LIB_BREADCRUMB, { en: 'Runs', 'zh-CN': '运行记录' }],
    icon: run.runtime === 'node' ? 'terminal' : 'git-branch',
    badge: RUN_STATUS_BADGE[run.status],
    target: `screen:${WORKFLOW_PLUGIN_ID}/library?tab=runs&run=${encodeURIComponent(run.id)}`,
    score,
  })
}

function buildCandidateFields(item: SearchCandidate, redact: (text: string) => string): SearchableTextFields {
  if (item.kind === 'preset') {
    const p = item.preset
    return {
      primary: [redact(p.name), p.id],
      secondary: [
        p.workflowName,
        p.description !== undefined ? compactOneLine(redact(p.description)) : undefined,
        p.nodeId,
        p.cwd !== undefined ? redact(p.cwd) : undefined,
        p.profileId,
        ...extractArgSearchTokens(p.args, redact),
      ],
      keywords: ['preset', 'quick', 'shortcut', 'workflow', 'workflows', 'script', '预设', '快捷', '快捷预设', '工作流', '脚本', ...(p.pinned === true ? ['pinned', 'pin', '置顶'] : [])],
    }
  }
  if (item.kind === 'workflow') {
    const wf = item.wf
    return {
      primary: [wf.name],
      secondary: [
        wf.description !== undefined ? compactOneLine(redact(wf.description)) : undefined,
        wf.whenToUse !== undefined ? compactOneLine(redact(wf.whenToUse)) : undefined,
        ...(wf.phases?.map((p) => redact(p.title)) ?? []),
        ...(wf.phases?.map((p) => (p.detail !== undefined ? compactOneLine(redact(p.detail), 120) : undefined)).filter((v): v is string => v !== undefined) ?? []),
        ...extractSchemaSearchTokens(wf.inputSchema, redact),
      ],
      keywords: ['workflow', 'workflows', 'library', 'template', 'subagent', 'script', '工作流', '工作流库', '模板', '脚本', ...(wf.runtime === 'node' ? ['node', 'nodejs'] : [])],
    }
  }
  const run = item.run
  const nodeTexts = (run.nodes ?? []).slice(0, MAX_RUN_NODES_INDEXED).flatMap((n) =>
    [n.label, n.phaseTitle, n.outputPreview, n.error, n.prompt].filter((v): v is string => v !== undefined).map(redact),
  )
  const progressTexts = (run.progress ?? [])
    .slice(-MAX_RUN_PROGRESS_INDEXED)
    .map((e) => redact(e.kind === 'phase' ? e.title : e.message))
  return {
    primary: [run.id],
    secondary: [
      run.presetName !== undefined ? redact(run.presetName) : undefined,
      run.savedName,
      redact(run.name),
      run.presetId,
      run.description !== undefined ? compactOneLine(redact(run.description)) : undefined,
      run.skillSource !== undefined ? `${run.skillSource.skillId}/${run.skillSource.path}` : undefined,
      run.nodeId,
      run.cwd !== undefined ? redact(run.cwd) : undefined,
      run.profileId,
      run.errorCode,
      run.error !== undefined ? compactOneLine(redact(run.error), 160) : undefined,
      run.resultPreview !== undefined ? compactOneLine(redact(run.resultPreview), 160) : undefined,
      ...nodeTexts,
      ...progressTexts,
    ],
    keywords: ['run', 'runs', 'workflow', 'execution', 'history', run.status, '运行', '运行记录', '执行', '明细', ...(run.runtime === 'node' ? ['node', 'script', '脚本'] : [])],
  }
}

function candidateTieBreaker(item: SearchCandidate): string {
  if (item.kind === 'preset') return `0:${item.preset.pinned ? '0' : '1'}:${item.preset.name}:${item.preset.id}`
  if (item.kind === 'workflow') return `1:${item.wf.name}`
  return `2:${String(Math.max(0, 9_999_999_999_999 - item.run.createdAt)).padStart(13, '0')}:${item.run.id}`
}

const collectWorkflowRuns = (listRuns: () => WorkflowRunSummary[]): WorkflowRunSummary[] =>
  listRuns().filter((r) => r.kind !== 'subagent').slice(0, MAX_SEARCHED_RUNS)

export function createWorkflowSearchProvider(deps: WorkflowSearchDeps): PluginSearchProvider {
  return {
    meta: { label: LIB_BREADCRUMB, icon: 'git-branch' },
    search(input: PluginSearchQuery, signal: AbortSignal): PluginSearchItem[] {
      if (signal.aborted) return []
      const maxResults = normalizeSearchLimit(input.limit)
      const normalizedQuery = input.query.replace(/\s+/g, ' ').trim().toLowerCase()
      if (maxResults === 0 || normalizedQuery === '') return []

      const workflowRuns = collectWorkflowRuns(() => deps.listRuns())
      if (signal.aborted) return []

      const candidates: SearchCandidate[] = [
        ...deps.listPresets().map((preset) => ({ kind: 'preset' as const, preset })),
        ...deps.listDefinitions().map((wf) => ({ kind: 'workflow' as const, wf })),
        ...workflowRuns.map((run) => ({ kind: 'run' as const, run })),
      ]

      const matched: Array<{ item: SearchCandidate; score: number; key: string; matchedByRunId: boolean }> = []
      let hasStaticHit = false
      for (const item of candidates) {
        if (signal.aborted) return []
        const baseScore = scoreSearchFields(normalizedQuery, buildCandidateFields(item, deps.redact))
        if (baseScore === undefined) continue
        let boost = 0
        let matchedByRunId = false
        if (item.kind === 'preset') {
          hasStaticHit = true
          boost = (item.preset.pinned === true ? 4 : 0) + 2
        } else if (item.kind === 'workflow') {
          hasStaticHit = true
        } else {
          matchedByRunId = item.run.id.toLowerCase().includes(normalizedQuery)
          if (!matchedByRunId) {
            boost = item.run.status === 'running' ? 6 : item.run.status === 'failed' && item.run.resumedByRunId === undefined ? 2 : -10
          }
        }
        matched.push({ item, score: Math.min(100, Math.max(1, baseScore + boost)), key: candidateTieBreaker(item), matchedByRunId })
      }
      matched.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))

      const results: PluginSearchItem[] = []
      const settledPerGroup = new Map<string, number>()
      let settledHistoryTotal = 0
      const settledHistoryCap = hasStaticHit ? Math.max(2, Math.floor(maxResults / 2)) : maxResults
      for (const entry of matched) {
        if (signal.aborted) return []
        if (results.length >= maxResults) break
        if (entry.item.kind === 'run' && !entry.matchedByRunId && entry.item.run.status !== 'running') {
          const group = runGroupKey(entry.item.run)
          const groupCount = settledPerGroup.get(group) ?? 0
          if (groupCount >= MAX_SETTLED_RUNS_PER_GROUP) continue
          if (entry.item.run.status !== 'failed' || entry.item.run.resumedByRunId !== undefined) {
            if (settledHistoryTotal >= settledHistoryCap) continue
            settledHistoryTotal += 1
          }
          settledPerGroup.set(group, groupCount + 1)
        }
        results.push(
          entry.item.kind === 'preset'
            ? toPresetSearchItem(entry.item.preset, entry.score, deps.redact)
            : entry.item.kind === 'workflow'
              ? toWorkflowSearchItem(entry.item.wf, entry.score, deps.redact)
              : toRunSearchItem(entry.item.run, entry.score, deps.redact),
        )
      }
      return results
    },
    suggest(input: PluginSearchSuggestQuery, signal: AbortSignal): PluginSearchItem[] {
      if (signal.aborted) return []
      const maxResults = normalizeSearchLimit(input.limit)
      if (maxResults === 0) return []
      const presets = deps.listPresets()
      const saved = [...deps.listDefinitions()].sort((a, b) => a.name.localeCompare(b.name))
      const runs = collectWorkflowRuns(() => deps.listRuns())
      if (signal.aborted) return []

      const attentionRuns = runs.filter(isAttentionRun)
      const settledRuns = runs.filter((r) => !isAttentionRun(r))
      const results: PluginSearchItem[] = []
      const pushRun = (run: WorkflowRunSummary): boolean => {
        if (results.length >= maxResults) return false
        results.push(toRunSearchItem(run, descendingSuggestScore(results.length), deps.redact))
        return true
      }
      const pushList = <T>(items: readonly T[], map: (item: T, score: number) => PluginSearchItem): void => {
        for (const item of items) {
          if (signal.aborted || results.length >= maxResults) return
          results.push(map(item, descendingSuggestScore(results.length)))
        }
      }
      const pushCollapsedSettled = (): void => {
        const perGroup = new Map<string, number>()
        for (const run of settledRuns) {
          if (signal.aborted || results.length >= maxResults) return
          const group = runGroupKey(run)
          const count = perGroup.get(group) ?? 0
          if (count >= MAX_SETTLED_RUNS_PER_GROUP) continue
          perGroup.set(group, count + 1)
          pushRun(run)
        }
      }

      if (input.surface.params?.['tab'] === 'runs') {
        for (const run of attentionRuns) if (signal.aborted || !pushRun(run)) break
        pushCollapsedSettled()
        pushList(presets, (p, s) => toPresetSearchItem(p, s, deps.redact))
        pushList(saved, (w, s) => toWorkflowSearchItem(w, s, deps.redact))
      } else {
        for (const run of attentionRuns.slice(0, MAX_SUGGEST_ACTIVE_RUNS_ON_DEFS)) if (signal.aborted || !pushRun(run)) break
        pushList(presets, (p, s) => toPresetSearchItem(p, s, deps.redact))
        pushList(saved, (w, s) => toWorkflowSearchItem(w, s, deps.redact))
        pushCollapsedSettled()
      }
      return results
    },
  }
}
