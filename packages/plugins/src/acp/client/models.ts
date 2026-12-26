/**
 * Pure data models, doc parsers, draft helpers, and validation for `builtin:acp` client UI.
 * Zero component exports (Fast Refresh friendly); zero runtime `@helmx/protocol` imports.
 */
import { isRecord } from '@helmx/plugin-client'
import type { HelmxLocale, HostNodesSlice, LocalizedText } from '@helmx/protocol/browser'
import type { SelectOption, StatusLightTone } from '@helmx/ui'
import type {
  AcpAgentConfig,
  AcpAgentStatusCounts,
  AcpApprovalMode,
  AcpModelOption,
  AcpProbeResult,
  AcpProbeSnapshot,
  AcpSaveInput,
} from '../contracts.js'

import { ACP_AGENT_ID_PATTERN as AGENT_ID_REGEX, extractInlineModelEffort, readModels, readProbeSnapshot } from '../model-options.js'
export { AGENT_ID_REGEX }
export { isLockedInlineEffortModel as isLockedInlineModelOption } from '../model-options.js'
export type { AcpAgentConfig, AcpApprovalMode, AcpModelOption, AcpProbeSnapshot }
export type AcpStatusCounts = AcpAgentStatusCounts
export type AcpProbeResultDto = AcpProbeResult

export const ACP_PLUGIN_ID = 'builtin:acp'
export const ACP_SCREEN_ID = 'acp'
export const ACP_AGENTS_DOC = 'agents'
export const ACP_STATUS_DOC = 'status'

export type AcpFilter = 'all' | 'enabled' | 'disabled'
export type AcpAgentPresetId = 'claude' | 'codex' | 'agy' | 'grok'

export interface AcpAgentPreset {
  readonly presetId: AcpAgentPresetId
  readonly defaultId: string
  readonly label: string
  readonly defaultName: string
  readonly command: string
  readonly argsText: string
  readonly envRows: ReadonlyArray<EnvRowDraft>
  readonly installCommand?: string
  readonly hint: LocalizedText
  readonly featured?: boolean
}

export const ACP_AGENT_PRESETS: ReadonlyArray<AcpAgentPreset> = [
  {
    presetId: 'claude',
    defaultId: 'claude',
    label: 'Claude Code',
    defaultName: 'Claude Code',
    command: 'claude-agent-acp',
    argsText: '',
    envRows: [],
    installCommand: 'npm i -g @agentclientprotocol/claude-agent-acp',
    hint: {
      en: 'Reuses local Claude login automatically; add ANTHROPIC_API_KEY below only if using an API key.',
      'zh-CN': '自动复用本机 Claude 登录态；仅 API Key 模式需在下方添加 ANTHROPIC_API_KEY。',
    },
    featured: true,
  },
  {
    presetId: 'codex',
    defaultId: 'codex',
    label: 'Codex',
    defaultName: 'Codex',
    command: 'codex-acp',
    argsText: '',
    envRows: [{ key: 'NO_BROWSER', value: '1' }],
    installCommand: 'npm i -g @agentclientprotocol/codex-acp',
    hint: {
      en: 'Reuses local Codex login (~/.codex/auth.json) automatically; add OPENAI_API_KEY below only if using an API key.',
      'zh-CN': '自动复用本机 Codex 登录态（~/.codex/auth.json）；仅 API Key 模式需在下方添加 OPENAI_API_KEY。',
    },
    featured: true,
  },
  {
    presetId: 'agy',
    defaultId: 'agy',
    label: 'Antigravity',
    defaultName: 'Antigravity CLI',
    command: 'agy',
    argsText: 'acp',
    envRows: [{ key: 'AGY_CLI_DISABLE_AUTO_UPDATE', value: 'true' }],
    hint: {
      en: 'Antigravity CLI over standard ACP stdio (reuses local login and disables startup self-update).',
      'zh-CN': 'Antigravity CLI 标准 ACP 协议（自动复用本机登录态并关闭启动期自更新）。',
    },
  },
  {
    presetId: 'grok',
    defaultId: 'grok',
    label: 'Grok',
    defaultName: 'Grok CLI',
    command: 'grok',
    argsText: 'agent stdio',
    envRows: [],
    hint: {
      en: 'Grok CLI over ACP stdio; reuses local environment or add XAI_API_KEY below if needed.',
      'zh-CN': 'Grok CLI 标准 ACP 协议；复用节点环境配置，或按需在下方添加 XAI_API_KEY。',
    },
  },
]

export const findAcpAgentPreset = (presetId: string | undefined): AcpAgentPreset | undefined =>
  presetId ? ACP_AGENT_PRESETS.find((p) => p.presetId === presetId) : undefined

export function allocateUniqueAgentId(baseId: string, existingIds: ReadonlyArray<string>): string {
  const taken = new Set(existingIds)
  if (!taken.has(baseId)) return baseId
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${baseId}-${suffix}`
    if (!taken.has(candidate)) return candidate
  }
  return baseId
}

export interface AcpAgentRow extends AcpAgentConfig {
  activeExecutions: number
  warmIdleProcesses: number
  statusTone: StatusLightTone
}

export interface EnvRowDraft {
  key: string
  value: string
}

export interface AcpAgentDraft {
  id: string
  name: string
  enabled: boolean
  defaultNodeId: string
  defaultCwd: string
  command: string
  argsText: string
  envRows: EnvRowDraft[]
  secretWriteRows: EnvRowDraft[]
  secretDeleteKeys: string[]
  approvalMode: AcpApprovalMode
  idleTimeoutSec: string
  maxConcurrentSessions: string
  candidateModels: AcpModelOption[]
  selectedModelIds: string[]
  defaultModelId: string
  defaultThinkingLevel: string
}

const asStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const asTrim = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
const asNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export const isAbsolutePathInput = (value: string): boolean =>
  value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value)

export const parseArgsText = (text: string): string[] => text.split(/\s+/).map((s) => s.trim()).filter(Boolean)

export const hasInlineModelEffort = (modelId: string): boolean => extractInlineModelEffort(modelId) !== undefined
export const parseModelOptions = (raw: unknown): AcpModelOption[] => readModels(raw, 'client')

export function parseAgentsDoc(raw: unknown): AcpAgentConfig[] {
  if (!isRecord(raw) || !Array.isArray(raw['agents'])) return []
  const out: AcpAgentConfig[] = []
  for (const item of raw['agents']) {
    if (!isRecord(item)) continue
    const id = asStr(item['id'])
    const name = asStr(item['name'])
    const command = asStr(item['command'])
    if (!id || !name || !command) continue
    const env: Record<string, string> = {}
    if (isRecord(item['env'])) {
      for (const [k, v] of Object.entries(item['env'])) if (typeof v === 'string') env[k] = v
    }
    const lastProbe = readProbeSnapshot(item['lastProbe'], 'client')

    out.push({
      id,
      name,
      enabled: item['enabled'] === true,
      defaultNodeId: asStr(item['defaultNodeId']) ?? 'local',
      ...(asTrim(item['defaultCwd']) ? { defaultCwd: asTrim(item['defaultCwd']) } : {}),
      command,
      args: Array.isArray(item['args']) ? item['args'].filter((a): a is string => typeof a === 'string') : [],
      env,
      secretEnvKeys: Array.isArray(item['secretEnvKeys']) ? item['secretEnvKeys'].filter((k): k is string => typeof k === 'string') : [],
      approvalMode: item['approvalMode'] === 'ask' ? 'ask' : 'auto',
      idleTimeoutSec: asNum(item['idleTimeoutSec']) ?? 600,
      maxConcurrentSessions: asNum(item['maxConcurrentSessions']) ?? 4,
      selectedModels: parseModelOptions(item['selectedModels']),
      ...(asStr(item['defaultModelId']) ? { defaultModelId: asStr(item['defaultModelId']) } : {}),
      ...(asStr(item['defaultThinkingLevel']) ? { defaultThinkingLevel: asStr(item['defaultThinkingLevel']) } : {}),
      ...(lastProbe ? { lastProbe } : {}),
    })
  }
  return out
}

export function parseStatusDoc(raw: unknown): Record<string, AcpStatusCounts> {
  if (!isRecord(raw) || !isRecord(raw['byAgent'])) return {}
  const out: Record<string, AcpStatusCounts> = {}
  for (const [id, entry] of Object.entries(raw['byAgent'])) {
    if (isRecord(entry)) out[id] = { active: asNum(entry['active']) ?? 0, idle: asNum(entry['idle']) ?? 0 }
  }
  return out
}

export function synthesizeAgentRows(agents: readonly AcpAgentConfig[], statusByAgent: Record<string, AcpStatusCounts>): AcpAgentRow[] {
  return agents.map((agent) => {
    const counts = statusByAgent[agent.id] ?? { active: 0, idle: 0 }
    const statusTone: StatusLightTone = !agent.enabled ? 'idle' : counts.active > 0 ? 'working' : agent.selectedModels.length === 0 ? 'blocked' : 'done'
    return { ...agent, activeExecutions: counts.active, warmIdleProcesses: counts.idle, statusTone }
  })
}

export function mergeCandidateModels(existing: readonly AcpModelOption[], incoming: readonly AcpModelOption[]): AcpModelOption[] {
  const byId = new Map<string, AcpModelOption>()
  for (const m of existing) byId.set(m.id, m)
  for (const m of incoming) byId.set(m.id, m)
  return [...byId.values()]
}

export const createEmptyDraft = (): AcpAgentDraft => ({
  id: '',
  name: '',
  enabled: true,
  defaultNodeId: 'local',
  defaultCwd: '',
  command: '',
  argsText: '',
  envRows: [],
  secretWriteRows: [],
  secretDeleteKeys: [],
  approvalMode: 'auto',
  idleTimeoutSec: '600',
  maxConcurrentSessions: '4',
  candidateModels: [],
  selectedModelIds: [],
  defaultModelId: '',
  defaultThinkingLevel: '',
})

export const applyPresetToDraft = (base: AcpAgentDraft, preset: AcpAgentPreset, existingIds: ReadonlyArray<string>): AcpAgentDraft => ({
  ...base,
  id: allocateUniqueAgentId(preset.defaultId, existingIds),
  name: preset.defaultName,
  command: preset.command,
  argsText: preset.argsText,
  envRows: preset.envRows.map((r) => ({ ...r })),
  secretWriteRows: [],
  secretDeleteKeys: [],
  candidateModels: [],
  selectedModelIds: [],
  defaultModelId: '',
  defaultThinkingLevel: '',
})

export function createDraftFromPreset(presetId: string | undefined, existingIds: ReadonlyArray<string>): AcpAgentDraft {
  const preset = findAcpAgentPreset(presetId)
  return preset ? applyPresetToDraft(createEmptyDraft(), preset, existingIds) : createEmptyDraft()
}

export function selectedDraftModels({ candidateModels, selectedModelIds, defaultModelId }: Pick<AcpAgentDraft, 'candidateModels' | 'selectedModelIds' | 'defaultModelId'>) {
  const selected = new Set(selectedModelIds)
  const models = candidateModels.filter(m => selected.has(m.id))
  return { models, active: models.find(m => m.id === defaultModelId) ?? models[0] }
}

export function agentToDraft(agent: AcpAgentConfig): AcpAgentDraft {
  const sanitizedProbed = parseModelOptions(agent.lastProbe?.availableModels ?? [])
  const sanitizedSelected = parseModelOptions(agent.selectedModels)
  const probedIds = new Set(sanitizedProbed.map((m) => m.id))
  const candidates = [...sanitizedProbed, ...sanitizedSelected.filter((m) => !probedIds.has(m.id))]
  const selectedModelIds = sanitizedSelected.map(m => m.id)
  const defaultModelId = agent.defaultModelId ?? sanitizedSelected[0]?.id ?? ''
  const { active: activeDefault } = selectedDraftModels({ candidateModels: candidates, selectedModelIds, defaultModelId })
  const supported = activeDefault?.supportedThinkingValues ?? []
  const nextThinking =
    supported.length > 0 && agent.defaultThinkingLevel && supported.some((v) => v.toLowerCase() === agent.defaultThinkingLevel!.toLowerCase())
      ? agent.defaultThinkingLevel
      : ''
  return {
    id: agent.id,
    name: agent.name,
    enabled: agent.enabled,
    defaultNodeId: agent.defaultNodeId,
    defaultCwd: agent.defaultCwd ?? '',
    command: agent.command,
    argsText: agent.args.join(' '),
    envRows: Object.entries(agent.env).map(([key, value]) => ({ key, value })),
    secretWriteRows: [],
    secretDeleteKeys: [],
    approvalMode: agent.approvalMode,
    idleTimeoutSec: String(agent.idleTimeoutSec),
    maxConcurrentSessions: String(agent.maxConcurrentSessions),
    candidateModels: candidates,
    selectedModelIds,
    defaultModelId,
    defaultThinkingLevel: nextThinking,
  }
}

export function buildNodeOptions(nodes: HostNodesSlice | undefined, currentNodeId: string, locale: HelmxLocale): SelectOption[] {
  const seen = new Set<string>()
  const options: SelectOption[] = []
  for (const n of nodes ?? []) {
    seen.add(n.id)
    const statusText = n.online ? (locale === 'zh-CN' ? '在线' : 'online') : locale === 'zh-CN' ? '离线' : 'offline'
    options.push({ value: n.id, label: `${n.id} (${statusText})` })
  }
  if (!seen.has('local')) {
    options.unshift({ value: 'local', label: 'local' })
    seen.add('local')
  }
  if (currentNodeId && !seen.has(currentNodeId)) options.push({ value: currentNodeId, label: currentNodeId })
  return options
}

// Only save can delete secrets. A new non-empty value overrides a deletion in the same edit.
export function draftLaunchFields(draft: AcpAgentDraft, forSave = false) {
  const env: Record<string, string> = {}
  for (const row of draft.envRows) if (row.key.trim()) env[row.key.trim()] = row.value
  const secretEnv: Record<string, string | null> = {}
  if (forSave) for (const key of draft.secretDeleteKeys) secretEnv[key] = null
  for (const row of draft.secretWriteRows) if (row.key.trim() && row.value !== '') secretEnv[row.key.trim()] = row.value
  return {
    command: draft.command.trim(), args: parseArgsText(draft.argsText), env,
    ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
  }
}

/** Project both edits and enable toggles through the same whitelist. Never echo probe or runtime facts. */
export function saveFields(config: AcpSaveInput) {
  const { id, name, enabled, defaultNodeId, defaultCwd, command, args, env, secretEnv, approvalMode,
    idleTimeoutSec, maxConcurrentSessions, selectedModels, defaultModelId, defaultThinkingLevel } = config
  const active = selectedModels.find(m => m.id === defaultModelId) ?? selectedModels[0]
  return {
    id, name, enabled, defaultNodeId, ...(defaultCwd ? { defaultCwd } : {}), command, args, env,
    ...(secretEnv ? { secretEnv } : {}), approvalMode, idleTimeoutSec, maxConcurrentSessions, selectedModels,
    ...(defaultModelId ? { defaultModelId } : {}),
    ...(active?.supportedThinkingValues?.length && defaultThinkingLevel ? { defaultThinkingLevel } : {}),
  }
}

export function buildSavePayloadFromDraft(draft: AcpAgentDraft): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string } {
  const id = draft.id.trim()
  if (!AGENT_ID_REGEX.test(id)) return { ok: false, error: 'Invalid agent ID (use lowercase a-z, 0-9, -, _ starting with a-z/0-9).' }
  const name = draft.name.trim()
  if (!name) return { ok: false, error: 'Display name is required.' }
  const command = draft.command.trim()
  if (!command) return { ok: false, error: 'CLI command is required.' }
  const defaultCwd = draft.defaultCwd.trim()
  if (defaultCwd && !isAbsolutePathInput(defaultCwd)) return { ok: false, error: 'Default working directory must be an absolute path (or leave empty).' }
  const idleTimeoutSec = Number.parseInt(draft.idleTimeoutSec, 10)
  if (!Number.isSafeInteger(idleTimeoutSec) || idleTimeoutSec < 30 || idleTimeoutSec > 7200) {
    return { ok: false, error: 'Idle timeout must be an integer between 30 and 7200 seconds.' }
  }
  const maxConcurrentSessions = Number.parseInt(draft.maxConcurrentSessions, 10)
  if (!Number.isSafeInteger(maxConcurrentSessions) || maxConcurrentSessions < 1 || maxConcurrentSessions > 16) {
    return { ok: false, error: 'Max concurrent sessions must be an integer between 1 and 16.' }
  }

  const candidateById = new Map(parseModelOptions(draft.candidateModels).map((m) => [m.id, m]))
  const selectedModels: AcpModelOption[] = []
  for (const modelId of draft.selectedModelIds) {
    const found = candidateById.get(modelId)
    if (found) selectedModels.push(found)
    else if (modelId.trim()) selectedModels.push({ id: modelId.trim() })
  }

  const defaultModelId = draft.defaultModelId && selectedModels.some((m) => m.id === draft.defaultModelId) ? draft.defaultModelId : selectedModels[0]?.id
  return {
    ok: true,
    payload: saveFields({
      id, name, enabled: draft.enabled, defaultNodeId: draft.defaultNodeId || 'local', defaultCwd,
      ...draftLaunchFields(draft, true), approvalMode: draft.approvalMode, idleTimeoutSec, maxConcurrentSessions,
      selectedModels, defaultModelId, defaultThinkingLevel: draft.defaultThinkingLevel.trim(),
    }),
  }
}

export function buildScreenTarget(params?: { create?: boolean; edit?: string }): string {
  const base = `screen:${ACP_PLUGIN_ID}/${ACP_SCREEN_ID}`
  if (params?.create) return `${base}?create=1`
  if (params?.edit) return `${base}?edit=${encodeURIComponent(params.edit)}`
  return base
}
