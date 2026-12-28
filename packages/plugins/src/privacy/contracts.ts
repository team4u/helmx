import { s, type Infer } from '@helmx/protocol'
import type { PrivacyConfig, PrivacyKind } from './engine.js'

export const PRIVACY_PLUGIN_ID = 'builtin:privacy'
export const KINDS = ['API_KEY', 'TOKEN', 'PASSWORD', 'PRIVATE_KEY', 'EMAIL', 'PHONE', 'ID_CARD', 'IP', 'CUSTOM'] as const satisfies readonly PrivacyKind[]
const action = s.enum(['mask', 'warn', 'block', 'ignore'] as const)
const setting = s.optional(action)
const list = (maxItems: number, maxLength: number) => s.array(s.string({ minLength: 1, maxLength }), { maxItems, uniqueItems: true })
const providers = s.array(s.string({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]*$' }), { maxItems: 256, uniqueItems: true })
export const configSchema = s.object({
  actions: s.object({
    API_KEY: setting, TOKEN: setting, PASSWORD: setting, PRIVATE_KEY: setting,
    EMAIL: setting, PHONE: setting, ID_CARD: setting, IP: setting, CUSTOM: setting,
  }),
  words: list(256, 4096), prefixes: list(128, 128), patterns: list(16, 512), allow: list(256, 4096), skipProviders: providers, maskProviders: providers,
})
export const settingsSchema = s.object({ config: configSchema, revision: s.string({ minLength: 1 }) })
export const savedSchema = s.object({ config: configSchema, pins: s.record(s.string({ pattern: '^[a-f0-9]{64}$' })) })
export const defaults = (): PrivacyConfig => ({ actions: {}, words: [], prefixes: [], patterns: [], allow: [], skipProviders: [], maskProviders: [] })
const hitSchema = s.object({ kind: s.enum(KINDS), action, count: s.integer({ minimum: 1 }) })
export const previewSchema = s.object({ text: s.string(), hits: s.array(hitSchema) })
const recordSchema = s.object({
  taskId: s.integer({ minimum: 1 }), attempt: s.integer({ minimum: 1 }), at: s.number(), provider: s.string(), hits: s.array(hitSchema),
})
export const historySchema = s.object({ records: s.array(recordSchema) })
export type PrivacyHit = Infer<typeof hitSchema>
export type PrivacyRecord = Infer<typeof recordSchema>
export type PrivacyPreview = Infer<typeof previewSchema>
