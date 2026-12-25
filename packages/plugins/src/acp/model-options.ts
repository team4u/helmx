/** Browser-safe parsing shared by the durable ACP catalog and its UI projection. */
import type { AcpModelOption, AcpProbeSnapshot } from './contracts.js'

export const ACP_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/
const INLINE_MODEL_EFFORT_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i

export function extractInlineModelEffort(modelId: string): { baseId: string; effort: string } | undefined {
  const match = INLINE_MODEL_EFFORT_RE.exec(modelId.trim())
  const baseId = match?.[1]?.trim()
  return baseId ? { baseId, effort: match![2]!.toLowerCase() } : undefined
}

export const hasEffortModelIds = (model: Pick<AcpModelOption, 'effortModelIds'>): boolean =>
  Boolean(model.effortModelIds && Object.entries(model.effortModelIds).some(([k, v]) => k.trim() !== '' && typeof v === 'string' && v.trim() !== ''))

export const isLockedInlineEffortModel = (model: Pick<AcpModelOption, 'id' | 'effortModelIds'>): boolean =>
  extractInlineModelEffort(model.id) !== undefined && !hasEffortModelIds(model)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export function normalizeEffortMap(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {}
  if (isRecord(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      const key = k.trim().toLowerCase()
      const val = typeof v === 'string' ? v.trim() : ''
      if (key && val) result[key] = val
    }
  }
  return result
}

// The UI tolerates malformed array members and fractional positive sizes. The server
// consumes schema-validated values and only persists safe integer context windows.
export function normalizeModels(models: readonly AcpModelOption[], source: 'catalog' | 'client'): AcpModelOption[] {
  const seen = new Set<string>()
  const out: AcpModelOption[] = []
  for (const m of models) {
    const id = m.id.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const option: AcpModelOption = { id }
    if (typeof m.displayName === 'string' && m.displayName.trim() !== '') option.displayName = m.displayName.trim()
    const efforts = normalizeEffortMap(m.effortModelIds)
    if (Object.keys(efforts).length > 0) option.effortModelIds = efforts
    if (!isLockedInlineEffortModel(option)) {
      if (typeof m.thinkingOptionId === 'string' && m.thinkingOptionId.trim() !== '') option.thinkingOptionId = m.thinkingOptionId.trim()
      if (Array.isArray(m.supportedThinkingValues)) {
        const values = source === 'client' ? m.supportedThinkingValues.filter((v) => typeof v === 'string') : m.supportedThinkingValues
        const vals = [...new Set(values.map((v) => v.trim()).filter(Boolean))]
        if (vals.length > 0) option.supportedThinkingValues = vals
      }
      if (typeof m.defaultEffort === 'string' && m.defaultEffort.trim() !== '') {
        const norm = m.defaultEffort.trim().toLowerCase()
        const valid = option.supportedThinkingValues ?? (option.effortModelIds ? Object.keys(option.effortModelIds) : undefined)
        if (valid?.some((v) => v.toLowerCase() === norm)) option.defaultEffort = norm
      }
    }
    if (typeof m.contextWindow === 'number' && (source === 'client' ? Number.isFinite(m.contextWindow) : Number.isSafeInteger(m.contextWindow)) && m.contextWindow > 0) {
      option.contextWindow = m.contextWindow
    }
    out.push(option)
  }
  return out
}

export function readModels(raw: unknown, source: 'catalog' | 'client'): AcpModelOption[] {
  if (!Array.isArray(raw)) return []
  const models = raw.filter((m): m is AcpModelOption =>
    typeof m === 'object' && m !== null && (source === 'catalog' || !Array.isArray(m)) && typeof m.id === 'string')
  return normalizeModels(models, source)
}

export function readProbeSnapshot(raw: unknown, source: 'catalog' | 'client'): AcpProbeSnapshot | undefined {
  if (!isRecord(raw)) return undefined
  const rec = raw
  const client = source === 'client'
  if (typeof rec['at'] !== 'number' || typeof rec['nodeId'] !== 'string' || typeof rec['ok'] !== 'boolean') return undefined
  return {
    at: rec['at'],
    nodeId: rec['nodeId'],
    ok: rec['ok'],
    ...(typeof rec['agentVersion'] === 'string' && (!client || rec['agentVersion']) ? { agentVersion: rec['agentVersion'] } : {}),
    ...(typeof rec['resumable'] === 'boolean' ? { resumable: rec['resumable'] } : {}),
    ...(typeof rec['loadable'] === 'boolean' ? { loadable: rec['loadable'] } : {}),
    ...(typeof rec['supportsImages'] === 'boolean' ? { supportsImages: rec['supportsImages'] } : {}),
    ...(typeof rec['supportsMcpHttp'] === 'boolean' ? { supportsMcpHttp: rec['supportsMcpHttp'] } : {}),
    ...(client || Array.isArray(rec['availableModels']) ? { availableModels: readModels(rec['availableModels'], source) } : {}),
    ...(typeof rec['error'] === 'string' && (!client || rec['error']) ? { error: rec['error'] } : {}),
  }
}
