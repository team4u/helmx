/**
 * Pure data models, doc parsers, draft helpers, and validation for `builtin:acp` client UI.
 * Zero component exports (Fast Refresh friendly); zero runtime `@helmx/protocol` imports.
 */
import type { HelmxLocale, HostNodesSlice, LocalizedText } from '@helmx/protocol/browser'
import type { SelectOption, StatusLightTone } from '@helmx/ui'

export const ACP_PLUGIN_ID = 'builtin:acp'
export const ACP_SCREEN_ID = 'acp'
export const ACP_AGENTS_DOC = 'agents'
export const ACP_STATUS_DOC = 'status'

export type AcpApprovalMode = 'auto' | 'ask'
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

export function findAcpAgentPreset(presetId: string | undefined): AcpAgentPreset | undefined {
  if (!presetId) return undefined
  return ACP_AGENT_PRESETS.find((p) => p.presetId === presetId)
}

export function allocateUniqueAgentId(baseId: string, existingIds: ReadonlyArray<string>): string {
  const taken = new Set(existingIds)
  if (!taken.has(baseId)) return baseId
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${baseId}-${suffix}`
    if (!taken.has(candidate)) return candidate
  }
  return baseId
}

export interface AcpModelOption {
  id: string
  displayName?: string
  thinkingOptionId?: string
  supportedThinkingValues?: string[]
  effortModelIds?: Record<string, string>
  defaultEffort?: string
  contextWindow?: number
}

export interface AcpProbeSnapshot {
  at: number
  nodeId: string
  ok: boolean
  agentVersion?: string
  resumable?: boolean
  loadable?: boolean
  supportsImages?: boolean
  supportsMcpHttp?: boolean
  availableModels?: AcpModelOption[]
  error?: string
}

export interface AcpAgentConfig {
  id: string
  name: string
  enabled: boolean
  defaultNodeId: string
  defaultCwd?: string
  command: string
  args: string[]
  env: Record<string, string>
  secretEnvKeys: string[]
  approvalMode: AcpApprovalMode
  idleTimeoutSec: number
  maxConcurrentSessions: number
  selectedModels: AcpModelOption[]
  defaultModelId?: string
  defaultThinkingLevel?: string
  lastProbe?: AcpProbeSnapshot
}

export interface AcpStatusCounts {
  active: number
  idle: number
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
  /** Write-only new/updated secret env inputs (never populated with existing secret values). */
  secretWriteRows: EnvRowDraft[]
  /** Existing stored secret key names marked for deletion (`null` on save). */
  secretDeleteKeys: string[]
  approvalMode: AcpApprovalMode
  idleTimeoutSec: string
  maxConcurrentSessions: string
  /** Union of probed models and currently selected models available for checkbox toggling. */
  candidateModels: AcpModelOption[]
  selectedModelIds: string[]
  defaultModelId: string
  defaultThinkingLevel: string
}

export interface AcpProbeResultDto {
  ok: boolean
  nodeId: string
  agentVersion?: string
  resumable: boolean
  loadable: boolean
  supportsImages: boolean
  supportsMcpHttp?: boolean
  availableModels: AcpModelOption[]
  diagnostics: string[]
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const asStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const asNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined

export const AGENT_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,31}$/

export function isAbsolutePathInput(value: string): boolean {
  if (value.startsWith('/')) return true
  if (/^[A-Za-z]:[\\/]/.test(value)) return true
  if (/^\\\\[^\\]+\\[^\\]+/.test(value)) return true
  return false
}

export function parseArgsText(text: string): string[] {
  return text
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

const INLINE_MODEL_EFFORT_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i

export function hasInlineModelEffort(modelId: string): boolean {
  const trimmed = modelId.trim()
  if (trimmed === '') return false
  const match = INLINE_MODEL_EFFORT_RE.exec(trimmed)
  if (!match) return false
  return match[1]!.trim() !== ''
}

export function isLockedInlineModelOption(
  model: Pick<AcpModelOption, 'id' | 'effortModelIds'>,
): boolean {
  if (!hasInlineModelEffort(model.id)) return false
  if (!model.effortModelIds) return true
  return !Object.entries(model.effortModelIds).some(
    ([k, v]) => k.trim() !== '' && typeof v === 'string' && v.trim() !== '',
  )
}

export function parseModelOptions(raw: unknown): AcpModelOption[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: AcpModelOption[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const id = asStr(item['id'])?.trim() ?? ''
    if (id === '' || seen.has(id)) continue
    seen.add(id)

    const rawDisplayName = asStr(item['displayName'])?.trim()
    const displayName = rawDisplayName && rawDisplayName !== '' ? rawDisplayName : undefined

    let effortModelIds: Record<string, string> | undefined
    if (isRecord(item['effortModelIds'])) {
      const sanitizedMap: Record<string, string> = {}
      for (const [k, v] of Object.entries(item['effortModelIds'])) {
        const key = k.trim().toLowerCase()
        const val = typeof v === 'string' ? v.trim() : ''
        if (key !== '' && val !== '') {
          sanitizedMap[key] = val
        }
      }
      if (Object.keys(sanitizedMap).length > 0) {
        effortModelIds = sanitizedMap
      }
    }

    const lockedInline = hasInlineModelEffort(id) && effortModelIds === undefined

    const rawThinkingOptionId = asStr(item['thinkingOptionId'])?.trim()
    const thinkingOptionId =
      !lockedInline && rawThinkingOptionId && rawThinkingOptionId !== '' ? rawThinkingOptionId : undefined

    const supportedThinkingValues =
      !lockedInline && Array.isArray(item['supportedThinkingValues'])
        ? [
            ...new Set(
              item['supportedThinkingValues']
                .filter((v): v is string => typeof v === 'string')
                .map((v) => v.trim())
                .filter((v) => v.length > 0),
            ),
          ]
        : undefined

    const rawDefaultEffort = asStr(item['defaultEffort'])?.trim()
    const defaultEffort =
      !lockedInline && rawDefaultEffort && rawDefaultEffort !== '' ? rawDefaultEffort.toLowerCase() : undefined

    const contextWindow = asNum(item['contextWindow'])
    out.push({
      id,
      ...(displayName ? { displayName } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(supportedThinkingValues && supportedThinkingValues.length > 0 ? { supportedThinkingValues } : {}),
      ...(effortModelIds ? { effortModelIds } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(contextWindow !== undefined && contextWindow > 0 ? { contextWindow } : {}),
    })
  }
  return out
}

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
      for (const [k, v] of Object.entries(item['env'])) {
        if (typeof v === 'string') env[k] = v
      }
    }
    const secretEnvKeys = Array.isArray(item['secretEnvKeys'])
      ? item['secretEnvKeys'].filter((k): k is string => typeof k === 'string')
      : []
    const lastProbeRaw = isRecord(item['lastProbe']) ? item['lastProbe'] : undefined
    const lastProbe: AcpProbeSnapshot | undefined =
      lastProbeRaw &&
      typeof lastProbeRaw['at'] === 'number' &&
      typeof lastProbeRaw['nodeId'] === 'string' &&
      typeof lastProbeRaw['ok'] === 'boolean'
        ? {
            at: lastProbeRaw['at'],
            nodeId: lastProbeRaw['nodeId'],
            ok: lastProbeRaw['ok'],
            ...(asStr(lastProbeRaw['agentVersion']) ? { agentVersion: asStr(lastProbeRaw['agentVersion']) } : {}),
            ...(typeof lastProbeRaw['resumable'] === 'boolean' ? { resumable: lastProbeRaw['resumable'] } : {}),
            ...(typeof lastProbeRaw['loadable'] === 'boolean' ? { loadable: lastProbeRaw['loadable'] } : {}),
            ...(typeof lastProbeRaw['supportsImages'] === 'boolean'
              ? { supportsImages: lastProbeRaw['supportsImages'] }
              : {}),
            ...(typeof lastProbeRaw['supportsMcpHttp'] === 'boolean'
              ? { supportsMcpHttp: lastProbeRaw['supportsMcpHttp'] }
              : {}),
            availableModels: parseModelOptions(lastProbeRaw['availableModels']),
            ...(asStr(lastProbeRaw['error']) ? { error: asStr(lastProbeRaw['error']) } : {}),
          }
        : undefined

    out.push({
      id,
      name,
      enabled: item['enabled'] === true,
      defaultNodeId: asStr(item['defaultNodeId']) ?? 'local',
      ...(asStr(item['defaultCwd'])?.trim() ? { defaultCwd: asStr(item['defaultCwd'])!.trim() } : {}),
      command,
      args: Array.isArray(item['args'])
        ? item['args'].filter((a): a is string => typeof a === 'string')
        : [],
      env,
      secretEnvKeys,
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
    if (!isRecord(entry)) continue
    out[id] = {
      active: asNum(entry['active']) ?? 0,
      idle: asNum(entry['idle']) ?? 0,
    }
  }
  return out
}

export function synthesizeAgentRows(
  agents: readonly AcpAgentConfig[],
  statusByAgent: Record<string, AcpStatusCounts>,
): AcpAgentRow[] {
  return agents.map((agent) => {
    const counts = statusByAgent[agent.id] ?? { active: 0, idle: 0 }
    const statusTone: StatusLightTone = !agent.enabled
      ? 'idle'
      : counts.active > 0
        ? 'working'
        : agent.selectedModels.length === 0
          ? 'blocked'
          : 'done'
    return {
      ...agent,
      activeExecutions: counts.active,
      warmIdleProcesses: counts.idle,
      statusTone,
    }
  })
}

export function mergeCandidateModels(
  existing: readonly AcpModelOption[],
  incoming: readonly AcpModelOption[],
): AcpModelOption[] {
  const byId = new Map<string, AcpModelOption>()
  for (const m of existing) byId.set(m.id, m)
  for (const m of incoming) byId.set(m.id, m)
  return [...byId.values()]
}

export function createEmptyDraft(): AcpAgentDraft {
  return {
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
  }
}

export function applyPresetToDraft(
  base: AcpAgentDraft,
  preset: AcpAgentPreset,
  existingIds: ReadonlyArray<string>,
): AcpAgentDraft {
  return {
    ...base,
    id: allocateUniqueAgentId(preset.defaultId, existingIds),
    name: preset.defaultName,
    command: preset.command,
    argsText: preset.argsText,
    envRows: preset.envRows.map((row) => ({ ...row })),
    secretWriteRows: [],
    secretDeleteKeys: [],
    candidateModels: [],
    selectedModelIds: [],
    defaultModelId: '',
    defaultThinkingLevel: '',
  }
}

export function createDraftFromPreset(
  presetId: string | undefined,
  existingIds: ReadonlyArray<string>,
): AcpAgentDraft {
  const preset = findAcpAgentPreset(presetId)
  if (!preset) return createEmptyDraft()
  return applyPresetToDraft(createEmptyDraft(), preset, existingIds)
}

export function agentToDraft(agent: AcpAgentConfig): AcpAgentDraft {
  const sanitizedProbed = parseModelOptions(agent.lastProbe?.availableModels ?? [])
  const sanitizedSelected = parseModelOptions(agent.selectedModels)
  const candidates = mergeCandidateModels(sanitizedProbed, sanitizedSelected)
  const defaultModelId = agent.defaultModelId ?? sanitizedSelected[0]?.id ?? ''
  const activeDefaultModel =
    sanitizedSelected.find((m) => m.id === defaultModelId) ?? sanitizedSelected[0]
  const hasSupportedThinking =
    activeDefaultModel?.supportedThinkingValues !== undefined &&
    activeDefaultModel.supportedThinkingValues.length > 0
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
    selectedModelIds: sanitizedSelected.map((m) => m.id),
    defaultModelId,
    defaultThinkingLevel: hasSupportedThinking ? (agent.defaultThinkingLevel ?? '') : '',
  }
}

export function buildNodeOptions(
  nodes: HostNodesSlice | undefined,
  currentNodeId: string,
  locale: HelmxLocale,
): SelectOption[] {
  const seen = new Set<string>()
  const options: SelectOption[] = []
  const list = nodes ?? []
  for (const n of list) {
    seen.add(n.id)
    const statusText = n.online
      ? (locale === 'zh-CN' ? '在线' : 'online')
      : (locale === 'zh-CN' ? '离线' : 'offline')
    options.push({
      value: n.id,
      label: n.id === 'local' ? `local (${statusText})` : `${n.id} (${statusText})`,
    })
  }
  if (!seen.has('local')) {
    options.unshift({ value: 'local', label: 'local' })
    seen.add('local')
  }
  if (currentNodeId !== '' && !seen.has(currentNodeId)) {
    options.push({ value: currentNodeId, label: currentNodeId })
  }
  return options
}

export function buildSavePayloadFromDraft(draft: AcpAgentDraft): {
  ok: true
  payload: Record<string, unknown>
} | {
  ok: false
  error: string
} {
  const id = draft.id.trim()
  if (!AGENT_ID_REGEX.test(id)) {
    return { ok: false, error: 'Invalid agent ID (use lowercase a-z, 0-9, -, _ starting with a-z/0-9).' }
  }
  const name = draft.name.trim()
  if (name === '') {
    return { ok: false, error: 'Display name is required.' }
  }
  const command = draft.command.trim()
  if (command === '') {
    return { ok: false, error: 'CLI command is required.' }
  }
  const defaultCwd = draft.defaultCwd.trim()
  if (defaultCwd !== '' && !isAbsolutePathInput(defaultCwd)) {
    return { ok: false, error: 'Default working directory must be an absolute path (or leave empty).' }
  }
  const idleTimeoutSec = Number.parseInt(draft.idleTimeoutSec, 10)
  if (!Number.isSafeInteger(idleTimeoutSec) || idleTimeoutSec < 30 || idleTimeoutSec > 7200) {
    return { ok: false, error: 'Idle timeout must be an integer between 30 and 7200 seconds.' }
  }
  const maxConcurrentSessions = Number.parseInt(draft.maxConcurrentSessions, 10)
  if (!Number.isSafeInteger(maxConcurrentSessions) || maxConcurrentSessions < 1 || maxConcurrentSessions > 16) {
    return { ok: false, error: 'Max concurrent sessions must be an integer between 1 and 16.' }
  }

  const env: Record<string, string> = {}
  for (const row of draft.envRows) {
    const k = row.key.trim()
    if (k !== '') env[k] = row.value
  }

  const secretEnv: Record<string, string | null> = {}
  for (const delKey of draft.secretDeleteKeys) {
    secretEnv[delKey] = null
  }
  for (const row of draft.secretWriteRows) {
    const k = row.key.trim()
    if (k !== '' && row.value !== '') {
      secretEnv[k] = row.value
    }
  }

  const candidateById = new Map(parseModelOptions(draft.candidateModels).map((m) => [m.id, m]))
  const selectedModels: AcpModelOption[] = []
  for (const modelId of draft.selectedModelIds) {
    const found = candidateById.get(modelId)
    if (found) selectedModels.push(found)
    else if (modelId.trim() !== '') selectedModels.push({ id: modelId.trim() })
  }

  const defaultModelId =
    draft.defaultModelId !== '' && selectedModels.some((m) => m.id === draft.defaultModelId)
      ? draft.defaultModelId
      : selectedModels[0]?.id

  const activeDefaultModel = defaultModelId
    ? selectedModels.find((m) => m.id === defaultModelId)
    : undefined
  const activeSupportsThinking =
    activeDefaultModel?.supportedThinkingValues !== undefined &&
    activeDefaultModel.supportedThinkingValues.length > 0
  const defaultThinkingLevel = activeSupportsThinking ? draft.defaultThinkingLevel.trim() : ''

  return {
    ok: true,
    payload: {
      id,
      name,
      enabled: draft.enabled,
      defaultNodeId: draft.defaultNodeId || 'local',
      ...(defaultCwd !== '' ? { defaultCwd } : {}),
      command,
      args: parseArgsText(draft.argsText),
      env,
      ...(Object.keys(secretEnv).length > 0 ? { secretEnv } : {}),
      approvalMode: draft.approvalMode,
      idleTimeoutSec,
      maxConcurrentSessions,
      selectedModels,
      ...(defaultModelId ? { defaultModelId } : {}),
      ...(defaultThinkingLevel !== '' ? { defaultThinkingLevel } : {}),
    },
  }
}

export function buildScreenTarget(params?: { create?: boolean; edit?: string }): string {
  const base = `screen:${ACP_PLUGIN_ID}/${ACP_SCREEN_ID}`
  if (params?.create) return `${base}?create=1`
  if (params?.edit) return `${base}?edit=${encodeURIComponent(params.edit)}`
  return base
}
