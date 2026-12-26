/** Browser-safe UI preference contracts and validators. */
import { HelmxError } from './error.js'
import { FORBIDDEN_JSON_KEY_SET } from './json-safe.js'
import { isPlainObject } from './utils.js'

export const SIDEBAR_VIEW_SCREEN_KEY_PATTERN = '^[^\\s/][^\\s]{0,127}/[^\\s/]{1,128}$'
export const SIDEBAR_VIEW_SCREEN_KEY_REGEX = new RegExp(SIDEBAR_VIEW_SCREEN_KEY_PATTERN)
export const MAX_SIDEBAR_VIEW_PREF_ENTRIES = 128

export interface SidebarViewsPreference {
  pinnedOverrides: Record<string, boolean>
  pinnedOrder: string[]
}

export interface UiPreferences {
  /** Navigation only. Omit to open the most recently updated personal conversation. */
  assistantHomeConversationId?: number
  sidebarViews: SidebarViewsPreference
}

export function isValidSidebarViewScreenKey(key: unknown): key is string {
  if (typeof key !== 'string' || !SIDEBAR_VIEW_SCREEN_KEY_REGEX.test(key) || /[\x00-\x1f\x7f]/.test(key)) return false
  if (FORBIDDEN_JSON_KEY_SET.has(key)) return false
  const lastSlash = key.lastIndexOf('/')
  if (lastSlash <= 0 || lastSlash >= key.length - 1) return false
  const pluginId = key.slice(0, lastSlash)
  const screenId = key.slice(lastSlash + 1)
  if (pluginId.length > 128 || screenId.length > 128 || FORBIDDEN_JSON_KEY_SET.has(pluginId) || FORBIDDEN_JSON_KEY_SET.has(screenId)) {
    return false
  }
  return !key.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
}

export const createDefaultUiPreferences = (): UiPreferences => ({ sidebarViews: { pinnedOverrides: {}, pinnedOrder: [] } })

export function cloneUiPreferences(prefs: UiPreferences): UiPreferences {
  return {
    ...(prefs.assistantHomeConversationId !== undefined && { assistantHomeConversationId: prefs.assistantHomeConversationId }),
    sidebarViews: {
      pinnedOverrides: { ...prefs.sidebarViews.pinnedOverrides },
      pinnedOrder: [...prefs.sidebarViews.pinnedOrder],
    },
  }
}

export function parseUiPreferencesStrict(raw: unknown): UiPreferences {
  function fail(msg: string): never {
    throw new HelmxError('validation_error', msg, 400)
  }
  if (!isPlainObject(raw)) fail('uiPreferences must be a plain object')
  for (const key of Object.keys(raw)) if (key !== 'sidebarViews' && key !== 'assistantHomeConversationId') fail(`unknown uiPreferences field "${key}"`)
  const id = raw['assistantHomeConversationId']
  if (id !== undefined && (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0)) fail('assistantHomeConversationId must be a positive integer')
  const sidebarRaw = raw['sidebarViews']
  if (!isPlainObject(sidebarRaw)) fail('uiPreferences.sidebarViews must be a plain object')
  for (const key of Object.keys(sidebarRaw)) {
    if (key !== 'pinnedOverrides' && key !== 'pinnedOrder') fail(`unknown uiPreferences.sidebarViews field "${key}"`)
  }
  const overridesRaw = sidebarRaw['pinnedOverrides']
  if (!isPlainObject(overridesRaw)) fail('uiPreferences.sidebarViews.pinnedOverrides must be an object')
  const overrideEntries = Object.entries(overridesRaw)
  if (overrideEntries.length > MAX_SIDEBAR_VIEW_PREF_ENTRIES) {
    fail(`uiPreferences.sidebarViews.pinnedOverrides exceeds max ${MAX_SIDEBAR_VIEW_PREF_ENTRIES} entries`)
  }
  const pinnedOverrides: Record<string, boolean> = {}
  for (const [key, value] of overrideEntries) {
    if (!isValidSidebarViewScreenKey(key)) fail(`invalid sidebar view screen key "${key}"`)
    if (typeof value !== 'boolean') fail(`pinnedOverrides["${key}"] must be a boolean`)
    pinnedOverrides[key] = value
  }
  const orderRaw = sidebarRaw['pinnedOrder']
  if (!Array.isArray(orderRaw)) fail('uiPreferences.sidebarViews.pinnedOrder must be an array')
  if (orderRaw.length > MAX_SIDEBAR_VIEW_PREF_ENTRIES) {
    fail(`uiPreferences.sidebarViews.pinnedOrder exceeds max ${MAX_SIDEBAR_VIEW_PREF_ENTRIES} entries`)
  }
  const pinnedOrder: string[] = []
  const seenOrder = new Set<string>()
  for (const entry of orderRaw) {
    if (!isValidSidebarViewScreenKey(entry)) fail(`invalid pinnedOrder screen key "${String(entry)}"`)
    if (seenOrder.has(entry)) fail(`duplicate pinnedOrder screen key "${entry}"`)
    seenOrder.add(entry)
    pinnedOrder.push(entry)
  }
  return { ...(id !== undefined && { assistantHomeConversationId: id }), sidebarViews: { pinnedOverrides, pinnedOrder } }
}

export function parseUiPreferencesUpdate(input: unknown) {
  if (!isPlainObject(input) || !Object.hasOwn(input, 'expected')) return parseUiPreferencesStrict(input)
  const { expected, ...preferences } = input
  return { ...parseUiPreferencesStrict(preferences), expected: parseUiPreferencesStrict(expected) }
}

export function parseUiPreferencesOrNull(raw: unknown): UiPreferences | null {
  try { return parseUiPreferencesStrict(raw) } catch { return null }
}

export function areUiPreferencesEqual(a: UiPreferences, b: UiPreferences): boolean {
  if (a.assistantHomeConversationId !== b.assistantHomeConversationId) return false
  const [ao, bo] = [a.sidebarViews.pinnedOverrides, b.sidebarViews.pinnedOverrides]
  const aKeys = Object.keys(ao)
  if (aKeys.length !== Object.keys(bo).length) return false
  if (aKeys.some((k) => !Object.hasOwn(bo, k) || ao[k] !== bo[k])) return false
  const [ap, bp] = [a.sidebarViews.pinnedOrder, b.sidebarViews.pinnedOrder]
  return ap.length === bp.length && ap.every((v, i) => v === bp[i])
}

export const isSidebarViewsPreferenceCustomized = (pref: SidebarViewsPreference): boolean =>
  Object.keys(pref.pinnedOverrides).length > 0 || pref.pinnedOrder.length > 0
