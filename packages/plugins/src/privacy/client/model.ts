import { isNonNegInt, isPosInt, isRecord } from '@helmx/plugin-client'
import type { PluginClientContext } from '@helmx/protocol/browser'
import type { Action, Config, Hit, Kind, PreviewResult, RecordItem } from './types.js'

const PLUGIN_ID = 'builtin:privacy'
export const ACTIONS = ['mask', 'warn', 'block', 'ignore'] as const satisfies readonly Action[]
export const DEFAULT_ACTION: Record<Kind, Action> = {
  API_KEY: 'mask', TOKEN: 'mask', PASSWORD: 'mask', PRIVATE_KEY: 'mask',
  EMAIL: 'ignore', PHONE: 'ignore', ID_CARD: 'ignore', IP: 'ignore', CUSTOM: 'mask',
}
export const KINDS = Object.keys(DEFAULT_ACTION) as Kind[]
export const RULE_LISTS = ['words', 'prefixes', 'patterns', 'allow'] as const
export const PROVIDER_LISTS = ['skipProviders', 'maskProviders'] as const
export const CONFIG_LISTS = [...RULE_LISTS, ...PROVIDER_LISTS] as const
export type ConfigList = (typeof CONFIG_LISTS)[number]
export type ProviderMode = 'default' | 'skip' | 'mask'

const DEFAULT_SKIP = new Set(['ollama', 'lm-studio', 'lmstudio'])
export const skipsByDefault = (providerId: string): boolean => DEFAULT_SKIP.has(providerId)

export function providerMode(config: Config, providerId: string): ProviderMode {
  if (config.maskProviders.includes(providerId)) return 'mask'
  return config.skipProviders.includes(providerId) ? 'skip' : 'default'
}

export function withProviderMode(config: Config, providerId: string, mode: ProviderMode): Config {
  const skipProviders = config.skipProviders.filter(id => id !== providerId)
  const maskProviders = config.maskProviders.filter(id => id !== providerId)
  if (mode === 'skip') skipProviders.push(providerId)
  if (mode === 'mask') maskProviders.push(providerId)
  return { ...config, skipProviders, maskProviders }
}

export const sameEntries = (a: string[], b: string[]): boolean => a.length === b.length && a.every((value, i) => value === b[i])

export function applySettingsDraft(latest: Config, original: Config, draft: Config): Config {
  let next = { ...latest, actions: { ...latest.actions } }
  for (const kind of KINDS) {
    const action = draft.actions[kind]
    if (action === original.actions[kind]) continue
    if (action === undefined) delete next.actions[kind]
    else next.actions[kind] = action
  }
  for (const key of RULE_LISTS) {
    if (!sameEntries(draft[key], original[key])) next[key] = draft[key]
  }
  const ids = new Set([...original.skipProviders, ...original.maskProviders, ...draft.skipProviders, ...draft.maskProviders])
  for (const id of ids) {
    if (PROVIDER_LISTS.some(key => draft[key].includes(id) !== original[key].includes(id))) {
      next = withProviderMode(next, id, providerMode(draft, id))
    }
  }
  return next
}

export async function callPrivacy(callAction: PluginClientContext['callAction'], id: 'get' | 'save' | 'preview' | 'history', input: unknown, signal?: AbortSignal) {
  return callAction(id, input, { pluginId: PLUGIN_ID, ...(signal && { signal }) })
}

function readConfig(response: unknown): Config {
  const config = isRecord(response) ? response['config'] : undefined
  if (!isRecord(config) || !isRecord(config['actions'])
    || !Object.entries(config['actions']).every(([kind, action]) => Object.hasOwn(DEFAULT_ACTION, kind) && ACTIONS.includes(action as Action))
    || !CONFIG_LISTS.every(key => Array.isArray(config[key]) && config[key].every(value => typeof value === 'string'))) {
    throw new Error('Invalid privacy config response')
  }
  return config as unknown as Config
}

export async function getConfig(callAction: PluginClientContext['callAction'], signal?: AbortSignal): Promise<Config> {
  return readConfig(await callPrivacy(callAction, 'get', {}, signal))
}

export function hasPrivacyConflict(latest: Config, original: Config, draft: Config): boolean {
  const changed = (base: unknown, local: unknown, remote: unknown) => local !== base && remote !== base && local !== remote
  if (KINDS.some(kind => changed(original.actions[kind], draft.actions[kind], latest.actions[kind]))) return true
  if (RULE_LISTS.some(key => !sameEntries(original[key], draft[key]) && !sameEntries(original[key], latest[key]) && !sameEntries(draft[key], latest[key]))) return true
  const ids = new Set([...original.skipProviders, ...original.maskProviders, ...draft.skipProviders, ...draft.maskProviders])
  return [...ids].some(id => changed(providerMode(original, id), providerMode(draft, id), providerMode(latest, id)))
}

export class PrivacyConflict extends Error {
  constructor(readonly latest: Config) { super('Privacy settings changed') }
}

// Both editors share a read/modify/write queue because save replaces the whole config.
let lastSave: Promise<void> = Promise.resolve()
export function saveConfig(callAction: PluginClientContext['callAction'], original: Config, update: (latest: Config) => Config): Promise<Config> {
  const save = lastSave.then(async () => {
    const snapshot = await callPrivacy(callAction, 'get', {})
    if (!isRecord(snapshot) || typeof snapshot['revision'] !== 'string') throw new Error('Invalid privacy revision')
    const latest = readConfig(snapshot)
    const config = update(latest)
    if (hasPrivacyConflict(latest, original, config)) throw new PrivacyConflict(latest)
    return readConfig(await callPrivacy(callAction, 'save', { config, revision: snapshot['revision'] }))
  })
  lastSave = save.then(() => undefined, () => undefined)
  return save
}

const isHit = (value: unknown): value is Hit => isRecord(value)
  && KINDS.includes(value['kind'] as Kind) && ACTIONS.includes(value['action'] as Action) && isNonNegInt(value['count'])
const isHits = (value: unknown): value is Hit[] => Array.isArray(value) && value.every(isHit)

export function readPreview(response: unknown): PreviewResult {
  if (!isRecord(response) || typeof response['text'] !== 'string' || !isHits(response['hits'])) throw new Error('Invalid privacy preview response')
  return { text: response['text'], hits: response['hits'] }
}

const isRecordItem = (value: unknown): value is RecordItem => isRecord(value)
  && isPosInt(value['taskId']) && isNonNegInt(value['attempt']) && typeof value['at'] === 'number' && Number.isFinite(value['at'])
  && typeof value['provider'] === 'string' && isHits(value['hits'])

export function readHistory(response: unknown): RecordItem[] {
  if (!isRecord(response) || !Array.isArray(response['records']) || !response['records'].every(isRecordItem)) {
    throw new Error('Invalid privacy history response')
  }
  return response['records']
}
