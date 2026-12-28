/**
 * Magpie gateway model catalog (`GET /v1/models`) -> pi-ai `Model` conversion.
 */
import type { Model, Provider } from '@earendil-works/pi-ai'
import { parseQuotaProviderPaths } from './quota.js'

export interface MagpieModelEntry {
  id: string
  display_name?: string
  context_length?: number
  context_window?: number
  max_input_tokens?: number
  max_output_tokens?: number
  modalities?: { input?: string[] }
  reasoning?: boolean
  supported_reasoning_levels?: Array<{ effort?: string }>
  native_endpoints?: string[]
  owned_by?: string
  magpie_cards?: string[]
}

const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const CLAUDE_VERSION = /claude-(?:opus|sonnet|haiku)-(\d+)(?:[-.](\d{1,2}))?(?:[^0-9]|$)/
type MagpieApi = 'openai-completions' | 'openai-responses' | 'anthropic-messages'

export const DEFAULT_CONTEXT_WINDOW = 128_000
const DEFAULT_MAX_TOKENS = 16_384

export type PiMagpieModel = Model<MagpieApi> & {
  magpieOwnedBy?: string
  magpieQuotaProviders?: string[]
  helmxContextWindowKnown?: boolean
}

export function magpieApi(nativeEndpoints: readonly string[] | undefined): { api: MagpieApi; endpoint: 'root' | 'v1' } {
  const native = nativeEndpoints ?? []
  if (native.includes('/v1/responses')) return { api: 'openai-responses', endpoint: 'v1' }
  if (native.includes('/v1/messages')) return { api: 'anthropic-messages', endpoint: 'root' }
  return { api: 'openai-completions', endpoint: 'v1' }
}

export const baseUrlFor = (root: string, endpoint: 'root' | 'v1'): string => (endpoint === 'root' ? root : `${root}/v1`)

export function thinkingLevelMap(efforts: readonly string[], anthropic: boolean): Record<string, string | null> | undefined {
  if (efforts.length === 0) return undefined
  const map: Record<string, string | null> = {}
  for (const level of PI_THINKING_LEVELS) {
    const effort = level === 'off' ? 'none' : level
    map[level] = efforts.includes(effort) ? effort : null
  }
  // On Anthropic Messages, keep `off` unmapped when absent so the SDK can send disable-thinking.
  if (anthropic && map.off === null) delete map.off
  return map
}

/** Claude 4.6+ rejects `thinking.type=enabled` + budget and requires adaptive thinking. */
export function adaptiveThinking(modelId: string): boolean {
  const match = CLAUDE_VERSION.exec(modelId.toLowerCase())
  if (!match?.[1]) return false
  const major = Number(match[1])
  const minor = Number(match[2] ?? 0)
  return major > 4 || (major === 4 && minor >= 6)
}

const positive = (value: number | undefined): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined

export function toPiModel(entry: MagpieModelEntry, root: string): PiMagpieModel {
  const { api, endpoint } = magpieApi(entry.native_endpoints)
  const efforts = (entry.supported_reasoning_levels ?? [])
    .map((l) => l?.effort)
    .filter((e): e is string => typeof e === 'string' && e.length > 0)
  const input = (entry.modalities?.input ?? []).filter((m): m is 'text' | 'image' => m === 'text' || m === 'image')
  const upstreamWindow = positive(entry.context_length ?? entry.context_window ?? entry.max_input_tokens)
  const model: PiMagpieModel = {
    id: entry.id,
    name: entry.display_name?.trim() || entry.id,
    api,
    provider: 'magpie',
    baseUrl: baseUrlFor(root, endpoint),
    input: input.length > 0 ? input : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: entry.reasoning === true || efforts.length > 0,
    contextWindow: upstreamWindow ?? DEFAULT_CONTEXT_WINDOW,
    helmxContextWindowKnown: upstreamWindow !== undefined,
    maxTokens: positive(entry.max_output_tokens) ?? DEFAULT_MAX_TOKENS,
  }
  if (entry.owned_by) model.magpieOwnedBy = entry.owned_by
  const quotaProviders = parseQuotaProviderPaths(entry.magpie_cards)
  if (quotaProviders !== undefined) model.magpieQuotaProviders = quotaProviders
  const levels = thinkingLevelMap(efforts, api === 'anthropic-messages')
  if (levels) model.thinkingLevelMap = levels
  if (api === 'anthropic-messages' && adaptiveThinking(entry.id)) model.compat = { forceAdaptiveThinking: true }
  return model
}

export const toPiModels = (entries: readonly MagpieModelEntry[], root: string): PiMagpieModel[] =>
  entries.filter((e) => typeof e?.id === 'string' && e.id.length > 0).map((e) => toPiModel(e, root))

export const servedByRoot = (model: PiMagpieModel, root: string): boolean =>
  model.baseUrl === root || model.baseUrl === baseUrlFor(root, 'v1')

export type { Provider }
