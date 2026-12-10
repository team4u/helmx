/**
 * Dynamic Omnibox `helmx.search` provider for `builtin:workflow`.
 *
 * Zero disk I/O at query time:
 * - Indexes saved Quick Presets (including pinned priority & non-sensitive `args` tokens),
 *   saved Workflow Definitions (including `phases[].detail` & `inputSchema` field names/descriptions),
 *   and recent in-memory workflow `RunHeader` records (`kind !== 'subagent'`, excluding subagents
 *   whose child conversations are already indexed by kernel FTS5);
 * - Applies strict SecretStash redaction, layered ranking (presets > definitions > active/failed runs
 *   > completed history), per-group collapse for settled historical runs so presets/definitions are
 *   never crowded out, and declarative in-place `secondaryAction` (`actionId: 'run'`) for one-step
 *   notification-mode execution without opening drawers or leaving the current view.
 */
import type {
  PluginSearchItem,
  PluginSearchItemActionConfirm,
  PluginSearchProvider,
  PluginSearchQuery,
  PluginSearchSuggestQuery,
} from '@helmx/protocol'
import { WORKFLOW_PLUGIN_ID, type SavedWorkflowSummary, type WorkflowPresetView, type WorkflowRunSummary } from '../contracts.js'
import {
  compactOneLine,
  descendingSuggestScore,
  normalizeSearchLimit,
  scoreSearchFields,
  type SearchableTextFields,
} from '../search-utils.js'
import { REDACTED_VALUE_MARKER } from './runs/index.js'

const MAX_SEARCHED_RUNS = 200
const MAX_SETTLED_RUNS_PER_GROUP = 2
const MAX_SUGGEST_ACTIVE_RUNS_ON_DEFS = 2
const MAX_SCHEMA_SEARCH_TOKENS = 24
const MAX_ARG_SEARCH_TOKENS = 24
const MAX_RUN_NODES_INDEXED = 16
const MAX_RUN_PROGRESS_INDEXED = 12
const MAX_TOKEN_CHARS = 80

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function canQuickRunFromSchema(inputSchema: Record<string, unknown> | undefined): boolean {
  if (inputSchema === undefined) return true
  const rawRequired = inputSchema['required']
  if (!Array.isArray(rawRequired) || rawRequired.length === 0) return true
  const properties = isPlainRecord(inputSchema['properties']) ? inputSchema['properties'] : undefined
  for (const fieldName of rawRequired) {
    if (typeof fieldName !== 'string') return false
    const prop = properties !== undefined && isPlainRecord(properties[fieldName]) ? properties[fieldName] : undefined
    if (prop === undefined || prop['default'] === undefined) return false
  }
  return true
}

function extractSchemaSearchTokens(
  inputSchema: Record<string, unknown> | undefined,
  redact: (text: string) => string,
): string[] {
  if (!isPlainRecord(inputSchema)) return []
  const properties = inputSchema['properties']
  if (!isPlainRecord(properties)) return []
  const tokens: string[] = []
  for (const [key, rawProp] of Object.entries(properties)) {
    if (tokens.length >= MAX_SCHEMA_SEARCH_TOKENS) break
    const cleanKey = compactOneLine(redact(key), MAX_TOKEN_CHARS)
    if (cleanKey !== undefined) tokens.push(cleanKey)
    if (isPlainRecord(rawProp)) {
      if (typeof rawProp['title'] === 'string' && tokens.length < MAX_SCHEMA_SEARCH_TOKENS) {
        const cleanTitle = compactOneLine(redact(rawProp['title']), MAX_TOKEN_CHARS)
        if (cleanTitle !== undefined && cleanTitle !== cleanKey) tokens.push(cleanTitle)
      }
      if (typeof rawProp['description'] === 'string' && tokens.length < MAX_SCHEMA_SEARCH_TOKENS) {
        const cleanDesc = compactOneLine(redact(rawProp['description']), MAX_TOKEN_CHARS)
        if (cleanDesc !== undefined) tokens.push(cleanDesc)
      }
    }
  }
  return tokens
}

function extractArgSearchTokens(
  args: Record<string, unknown> | undefined,
  redact: (text: string) => string,
): string[] {
  if (!isPlainRecord(args)) return []
  const tokens: string[] = []
  const visit = (value: unknown, depth: number): void => {
    if (tokens.length >= MAX_ARG_SEARCH_TOKENS || depth > 2 || value === null || value === undefined) return
    if (typeof value === 'string') {
      const safe = compactOneLine(redact(value), MAX_TOKEN_CHARS)
      if (safe !== undefined && !safe.includes(REDACTED_VALUE_MARKER)) tokens.push(safe)
      return
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      tokens.push(String(value))
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (tokens.length >= MAX_ARG_SEARCH_TOKENS) break
        visit(item, depth + 1)
      }
      return
    }
    if (isPlainRecord(value)) {
      for (const [key, entry] of Object.entries(value)) {
        if (tokens.length >= MAX_ARG_SEARCH_TOKENS) break
        const cleanKey = compactOneLine(redact(key), MAX_TOKEN_CHARS)
        if (cleanKey !== undefined && !cleanKey.includes(REDACTED_VALUE_MARKER)) tokens.push(cleanKey)
        visit(entry, depth + 1)
      }
    }
  }
  visit(args, 0)
  return tokens
}

function runGroupKey(run: WorkflowRunSummary): string {
  if (run.presetId !== undefined) return `preset:${run.presetId}`
  if (run.savedName !== undefined) return `wf:${run.savedName}`
  return `name:${run.name}`
}

function isAttentionRun(run: WorkflowRunSummary): boolean {
  return run.status === 'running' || (run.status === 'failed' && run.resumedByRunId === undefined)
}

function buildPresetConfirm(
  preset: WorkflowPresetView,
  redact: (text: string) => string,
): PluginSearchItemActionConfirm {
  const safeName = redact(preset.name)
  const target = [preset.nodeId ?? 'local', preset.cwd !== undefined ? redact(preset.cwd) : undefined]
    .filter((v): v is string => v !== undefined && v !== '')
    .join(' · ')
  return {
    title: { en: 'Confirm preset run', 'zh-CN': '确认运行预设' },
    description: {
      en: `Launch preset "${safeName}" (${preset.workflowName} on ${target})?`,
      'zh-CN': `确定运行快捷预设“${safeName}”（${preset.workflowName}，目标：${target}）吗？`,
    },
    confirmText: { en: 'Run preset', 'zh-CN': '确认运行' },
  }
}

function toPresetSearchItem(
  preset: WorkflowPresetView,
  score: number,
  redact: (text: string) => string,
): PluginSearchItem {
  const targetParts = [preset.workflowName]
  if (preset.nodeId !== undefined) targetParts.push(preset.nodeId)
  if (preset.cwd !== undefined) targetParts.push(preset.cwd)
  const subtitle =
    preset.description !== undefined
      ? compactOneLine(redact(preset.description))
      : compactOneLine(redact(targetParts.join(' · ')))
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
  const encodedId = encodeURIComponent(preset.id)
  return {
    id: `preset:${preset.id}`,
    kind: 'resource',
    title: redact(preset.name),
    ...(subtitle !== undefined ? { subtitle } : {}),
    breadcrumb: [
      { en: 'Workflow Library', 'zh-CN': '工作流库' },
      { en: 'Quick Presets', 'zh-CN': '快捷预设' },
    ],
    icon: 'zap',
    badge,
    target: `screen:${WORKFLOW_PLUGIN_ID}/library?preset=${encodedId}`,
    ...(preset.health.status === 'ok'
      ? {
          secondaryAction: {
            label: { en: 'Run', 'zh-CN': '运行' },
            icon: 'play',
            actionId: 'run',
            input: { preset: preset.id },
            ...(preset.confirmBeforeRun === true ? { confirm: buildPresetConfirm(preset, redact) } : {}),
          },
        }
      : {}),
    score,
  }
}

function toWorkflowSearchItem(
  wf: SavedWorkflowSummary,
  score: number,
  redact: (text: string) => string,
): PluginSearchItem {
  const description = wf.description !== undefined ? compactOneLine(redact(wf.description)) : undefined
  const whenToUse = wf.whenToUse !== undefined ? compactOneLine(redact(wf.whenToUse)) : undefined
  const phaseTitles = wf.phases?.map((phase) => redact(phase.title)) ?? []
  const subtitle =
    description ??
    whenToUse ??
    (phaseTitles.length > 0 ? compactOneLine(phaseTitles.join(' -> ')) : undefined)
  const badge =
    wf.metadataError !== undefined
      ? { en: 'Metadata issue', 'zh-CN': '元数据异常' }
      : wf.runtime === 'node'
        ? { en: 'Node script', 'zh-CN': 'Node 脚本' }
        : wf.phases !== undefined && wf.phases.length > 0
          ? { en: `${wf.phases.length} phases`, 'zh-CN': `${wf.phases.length} 阶段` }
          : undefined
  const encodedName = encodeURIComponent(wf.name)
  const quickRunnable = wf.metadataError === undefined && canQuickRunFromSchema(wf.inputSchema)
  return {
    id: `workflow:${wf.name}`,
    kind: 'resource',
    title: wf.name,
    ...(subtitle !== undefined ? { subtitle } : {}),
    breadcrumb: [{ en: 'Workflow Library', 'zh-CN': '工作流库' }],
    icon: wf.runtime === 'node' ? 'terminal' : 'workflow',
    ...(badge !== undefined ? { badge } : {}),
    target: `screen:${WORKFLOW_PLUGIN_ID}/library?wf=${encodedName}`,
    ...(quickRunnable
      ? {
          secondaryAction: {
            label: { en: 'Run', 'zh-CN': '运行' },
            icon: 'play',
            actionId: 'run',
            input: { name: wf.name },
          },
        }
      : {}),
    score,
  }
}

function toRunSearchItem(
  run: WorkflowRunSummary,
  score: number,
  redact: (text: string) => string,
): PluginSearchItem {
  const title = compactOneLine(redact(run.presetName ?? run.savedName ?? run.name), 120) ?? run.id
  const detailSnippet =
    run.error !== undefined && run.error.trim() !== ''
      ? compactOneLine(redact(run.error), 100)
      : run.resultPreview !== undefined && run.resultPreview.trim() !== ''
        ? compactOneLine(redact(run.resultPreview), 100)
        : run.cwd !== undefined
          ? compactOneLine(redact(run.cwd), 100)
          : undefined
  const subtitleParts = [run.id]
  if (run.nodeId !== undefined && run.nodeId !== 'local') subtitleParts.push(run.nodeId)
  if (detailSnippet !== undefined) subtitleParts.push(detailSnippet)
  const subtitle = compactOneLine(subtitleParts.join(' · '), 140)
  const badge =
    run.status === 'running'
      ? { en: 'Running', 'zh-CN': '运行中' }
      : run.status === 'failed'
        ? { en: 'Failed', 'zh-CN': '失败' }
        : run.status === 'aborted'
          ? { en: 'Aborted', 'zh-CN': '已中止' }
          : { en: 'Completed', 'zh-CN': '已完成' }
  return {
    id: `run:${run.id}`,
    kind: 'resource',
    title,
    ...(subtitle !== undefined ? { subtitle } : {}),
    breadcrumb: [
      { en: 'Workflow Library', 'zh-CN': '工作流库' },
      { en: 'Runs', 'zh-CN': '运行记录' },
    ],
    icon: run.runtime === 'node' ? 'terminal' : 'git-branch',
    badge,
    target: `screen:${WORKFLOW_PLUGIN_ID}/library?tab=runs&run=${encodeURIComponent(run.id)}`,
    score,
  }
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
      keywords: [
        'preset',
        'quick',
        'shortcut',
        'workflow',
        'workflows',
        'script',
        '预设',
        '快捷',
        '快捷预设',
        '工作流',
        '脚本',
        ...(p.pinned === true ? ['pinned', 'pin', '置顶'] : []),
      ],
    }
  }
  if (item.kind === 'workflow') {
    const wf = item.wf
    const description = wf.description !== undefined ? compactOneLine(redact(wf.description)) : undefined
    const whenToUse = wf.whenToUse !== undefined ? compactOneLine(redact(wf.whenToUse)) : undefined
    const phaseTitles = wf.phases?.map((phase) => redact(phase.title)) ?? []
    const phaseDetails =
      wf.phases
        ?.map((phase) => (phase.detail !== undefined ? compactOneLine(redact(phase.detail), 120) : undefined))
        .filter((v): v is string => v !== undefined) ?? []
    return {
      primary: [wf.name],
      secondary: [
        description,
        whenToUse,
        ...phaseTitles,
        ...phaseDetails,
        ...extractSchemaSearchTokens(wf.inputSchema, redact),
      ],
      keywords: [
        'workflow',
        'workflows',
        'library',
        'template',
        'subagent',
        'script',
        '工作流',
        '工作流库',
        '模板',
        '脚本',
        ...(wf.runtime === 'node' ? ['node', 'nodejs'] : []),
      ],
    }
  }
  const run = item.run
  const nodeTexts: string[] = []
  if (run.nodes !== undefined) {
    const limit = Math.min(run.nodes.length, MAX_RUN_NODES_INDEXED)
    for (let i = 0; i < limit; i += 1) {
      const node = run.nodes[i]!
      if (node.label !== undefined) nodeTexts.push(redact(node.label))
      if (node.phaseTitle !== undefined) nodeTexts.push(redact(node.phaseTitle))
      if (node.outputPreview !== undefined) nodeTexts.push(redact(node.outputPreview))
      if (node.error !== undefined) nodeTexts.push(redact(node.error))
      if (node.prompt !== undefined) nodeTexts.push(redact(node.prompt))
    }
  }
  const progressTexts: string[] = []
  if (run.progress !== undefined) {
    const start = Math.max(0, run.progress.length - MAX_RUN_PROGRESS_INDEXED)
    for (let i = start; i < run.progress.length; i += 1) {
      const entry = run.progress[i]!
      progressTexts.push(redact(entry.kind === 'phase' ? entry.title : entry.message))
    }
  }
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
    keywords: [
      'run',
      'runs',
      'workflow',
      'execution',
      'history',
      run.status,
      '运行',
      '运行记录',
      '执行',
      '明细',
      ...(run.runtime === 'node' ? ['node', 'script', '脚本'] : []),
    ],
  }
}

function candidateTieBreaker(item: SearchCandidate): string {
  if (item.kind === 'preset') return `0:${item.preset.pinned ? '0' : '1'}:${item.preset.name}:${item.preset.id}`
  if (item.kind === 'workflow') return `1:${item.wf.name}`
  // Newer runs sort earlier within equal score.
  const invertedTs = String(Math.max(0, 9_999_999_999_999 - item.run.createdAt)).padStart(13, '0')
  return `2:${invertedTs}:${item.run.id}`
}

function collectWorkflowRuns(listRuns: () => WorkflowRunSummary[]): WorkflowRunSummary[] {
  const out: WorkflowRunSummary[] = []
  for (const run of listRuns()) {
    if (run.kind === 'subagent') continue
    out.push(run)
    if (out.length >= MAX_SEARCHED_RUNS) break
  }
  return out
}

export function createWorkflowSearchProvider(deps: WorkflowSearchDeps): PluginSearchProvider {
  return {
    meta: {
      label: { en: 'Workflow Library', 'zh-CN': '工作流库' },
      icon: 'git-branch',
    },
    search(input: PluginSearchQuery, signal: AbortSignal): PluginSearchItem[] {
      if (signal.aborted) return []
      const maxResults = normalizeSearchLimit(input.limit)
      if (maxResults === 0) return []
      const normalizedQuery = input.query.replace(/\s+/g, ' ').trim().toLowerCase()
      if (normalizedQuery === '') return []

      const workflowRuns = collectWorkflowRuns(() => deps.listRuns())
      if (signal.aborted) return []

      const candidates: SearchCandidate[] = [
        ...deps.listPresets().map((preset) => ({ kind: 'preset' as const, preset })),
        ...deps.listDefinitions().map((wf) => ({ kind: 'workflow' as const, wf })),
        ...workflowRuns.map((run) => ({ kind: 'run' as const, run })),
      ]

      interface ScoredEntry {
        item: SearchCandidate
        score: number
        key: string
        matchedByRunId: boolean
      }

      const matched: ScoredEntry[] = []
      let hasStaticHit = false

      for (const item of candidates) {
        if (signal.aborted) return []
        const fields = buildCandidateFields(item, deps.redact)
        const baseScore = scoreSearchFields(normalizedQuery, fields)
        if (baseScore === undefined) continue

        let boost = 0
        let matchedByRunId = false
        if (item.kind === 'preset') {
          hasStaticHit = true
          boost = (item.preset.pinned === true ? 4 : 0) + 2
        } else if (item.kind === 'workflow') {
          hasStaticHit = true
        } else {
          const runIdLower = item.run.id.toLowerCase()
          matchedByRunId = runIdLower.includes(normalizedQuery)
          if (!matchedByRunId) {
            if (item.run.status === 'running') boost = 6
            else if (item.run.status === 'failed' && item.run.resumedByRunId === undefined) boost = 2
            else boost = -10
          }
        }

        const score = Math.min(100, Math.max(1, baseScore + boost))
        matched.push({
          item,
          score,
          key: candidateTieBreaker(item),
          matchedByRunId,
        })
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

        if (entry.item.kind === 'preset') {
          results.push(toPresetSearchItem(entry.item.preset, entry.score, deps.redact))
        } else if (entry.item.kind === 'workflow') {
          results.push(toWorkflowSearchItem(entry.item.wf, entry.score, deps.redact))
        } else {
          results.push(toRunSearchItem(entry.item.run, entry.score, deps.redact))
        }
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
      const onRunsTab = input.surface.params?.['tab'] === 'runs'

      const results: PluginSearchItem[] = []
      const pushRun = (run: WorkflowRunSummary): boolean => {
        if (results.length >= maxResults) return false
        results.push(toRunSearchItem(run, descendingSuggestScore(results.length), deps.redact))
        return true
      }
      const pushPresets = (): void => {
        for (const preset of presets) {
          if (signal.aborted || results.length >= maxResults) return
          results.push(toPresetSearchItem(preset, descendingSuggestScore(results.length), deps.redact))
        }
      }
      const pushSaved = (): void => {
        for (const wf of saved) {
          if (signal.aborted || results.length >= maxResults) return
          results.push(toWorkflowSearchItem(wf, descendingSuggestScore(results.length), deps.redact))
        }
      }
      const pushCollapsedSettledRuns = (): void => {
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

      if (onRunsTab) {
        for (const run of attentionRuns) {
          if (signal.aborted || !pushRun(run)) break
        }
        pushCollapsedSettledRuns()
        pushPresets()
        pushSaved()
      } else {
        for (let i = 0; i < Math.min(attentionRuns.length, MAX_SUGGEST_ACTIVE_RUNS_ON_DEFS); i += 1) {
          if (signal.aborted || !pushRun(attentionRuns[i]!)) break
        }
        pushPresets()
        pushSaved()
        pushCollapsedSettledRuns()
      }

      return results
    },
  }
}
