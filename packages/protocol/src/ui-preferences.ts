/**
 * Browser-safe UI preference contracts and validators shared across `@helmx/protocol`,
 * `@helmx/kernel`, `@helmx/hub-http`, `@helmx/cli`, and `@helmx/web`.
 */
import { HelmxError } from './error.js'

/** Canonical `${pluginId}/${screenId}` screen key pattern (supports scoped plugin IDs like `@acme/pkg/main`). */
export const SIDEBAR_VIEW_SCREEN_KEY_PATTERN = '^[^\\s/][^\\s]{0,127}/[^\\s/]{1,128}$'
export const SIDEBAR_VIEW_SCREEN_KEY_REGEX = new RegExp(SIDEBAR_VIEW_SCREEN_KEY_PATTERN)
export const MAX_SIDEBAR_VIEW_PREF_ENTRIES = 128

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface SidebarViewsPreference {
  /**
   * Sparse rail-pinning override map keyed by `${pluginId}/${screenId}`:
   * - `true`: explicitly pinned to the top-level Activity Rail;
   * - `false`: explicitly kept inside the Views space (overrides plugin `quickEntry: true`);
   * - omitted: inherits the plugin's declared `SidebarItemSpec.quickEntry` default.
   */
  pinnedOverrides: Record<string, boolean>
  /**
   * Explicit user-defined display order for pinned Activity Rail views (`${pluginId}/${screenId}`).
   * Pinned views listed here appear first in this exact order; other pinned views follow by plugin `order`.
   */
  pinnedOrder: string[]
}

export interface UiPreferences {
  sidebarViews: SidebarViewsPreference
}

export const EMPTY_SIDEBAR_VIEWS_PREFERENCE: Readonly<{
  readonly pinnedOverrides: Readonly<Record<string, boolean>>
  readonly pinnedOrder: readonly string[]
}> = Object.freeze({
  pinnedOverrides: Object.freeze({}),
  pinnedOrder: Object.freeze([]),
})

export const DEFAULT_UI_PREFERENCES: Readonly<{
  readonly sidebarViews: typeof EMPTY_SIDEBAR_VIEWS_PREFERENCE
}> = Object.freeze({
  sidebarViews: EMPTY_SIDEBAR_VIEWS_PREFERENCE,
})

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/** Whether `key` is a valid `${pluginId}/${screenId}` screen key without traversal or prototype keys. */
export function isValidSidebarViewScreenKey(key: unknown): key is string {
  if (typeof key !== 'string' || !SIDEBAR_VIEW_SCREEN_KEY_REGEX.test(key) || hasControlChar(key)) {
    return false
  }
  if (FORBIDDEN_OBJECT_KEYS.has(key)) return false
  const lastSlash = key.lastIndexOf('/')
  if (lastSlash <= 0 || lastSlash >= key.length - 1) return false
  const pluginId = key.slice(0, lastSlash)
  const screenId = key.slice(lastSlash + 1)
  if (pluginId.length > 128 || screenId.length > 128) return false
  if (FORBIDDEN_OBJECT_KEYS.has(pluginId) || FORBIDDEN_OBJECT_KEYS.has(screenId)) return false
  const segments = key.split('/')
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) return false
  return true
}

/** Create a fresh mutable copy of the default UI preferences. */
export function createDefaultUiPreferences(): UiPreferences {
  return {
    sidebarViews: {
      pinnedOverrides: {},
      pinnedOrder: [],
    },
  }
}

/** Deep-clone a validated `UiPreferences` value. */
export function cloneUiPreferences(prefs: UiPreferences): UiPreferences {
  const pinnedOverrides: Record<string, boolean> = {}
  for (const [key, value] of Object.entries(prefs.sidebarViews.pinnedOverrides)) {
    pinnedOverrides[key] = value
  }
  return {
    sidebarViews: {
      pinnedOverrides,
      pinnedOrder: [...prefs.sidebarViews.pinnedOrder],
    },
  }
}

/**
 * Strictly validate an inbound `UiPreferences` payload (API/CLI/config write boundary).
 * Throws `HelmxError('validation_error', ..., 400)` on any invalid structure, unknown key,
 * malformed screen key, duplicate order item, or entry cap overflow.
 */
export function parseUiPreferencesStrict(raw: unknown): UiPreferences {
  if (!isPlainRecord(raw)) {
    throw new HelmxError('validation_error', 'uiPreferences must be a plain object', 400)
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'sidebarViews') {
      throw new HelmxError('validation_error', `unknown uiPreferences field "${key}"`, 400)
    }
  }
  const sidebarRaw = raw.sidebarViews
  if (!isPlainRecord(sidebarRaw)) {
    throw new HelmxError('validation_error', 'uiPreferences.sidebarViews must be a plain object', 400)
  }
  for (const key of Object.keys(sidebarRaw)) {
    if (key !== 'pinnedOverrides' && key !== 'pinnedOrder') {
      throw new HelmxError('validation_error', `unknown uiPreferences.sidebarViews field "${key}"`, 400)
    }
  }
  const overridesRaw = sidebarRaw.pinnedOverrides
  if (!isPlainRecord(overridesRaw)) {
    throw new HelmxError('validation_error', 'uiPreferences.sidebarViews.pinnedOverrides must be an object', 400)
  }
  const overrideEntries = Object.entries(overridesRaw)
  if (overrideEntries.length > MAX_SIDEBAR_VIEW_PREF_ENTRIES) {
    throw new HelmxError(
      'validation_error',
      `uiPreferences.sidebarViews.pinnedOverrides exceeds max ${MAX_SIDEBAR_VIEW_PREF_ENTRIES} entries`,
      400,
    )
  }
  const pinnedOverrides: Record<string, boolean> = {}
  for (const [key, value] of overrideEntries) {
    if (!isValidSidebarViewScreenKey(key)) {
      throw new HelmxError('validation_error', `invalid sidebar view screen key "${key}"`, 400)
    }
    if (typeof value !== 'boolean') {
      throw new HelmxError('validation_error', `pinnedOverrides["${key}"] must be a boolean`, 400)
    }
    pinnedOverrides[key] = value
  }

  const orderRaw = sidebarRaw.pinnedOrder
  if (!Array.isArray(orderRaw)) {
    throw new HelmxError('validation_error', 'uiPreferences.sidebarViews.pinnedOrder must be an array', 400)
  }
  if (orderRaw.length > MAX_SIDEBAR_VIEW_PREF_ENTRIES) {
    throw new HelmxError(
      'validation_error',
      `uiPreferences.sidebarViews.pinnedOrder exceeds max ${MAX_SIDEBAR_VIEW_PREF_ENTRIES} entries`,
      400,
    )
  }
  const pinnedOrder: string[] = []
  const seenOrder = new Set<string>()
  for (const entry of orderRaw) {
    if (!isValidSidebarViewScreenKey(entry)) {
      throw new HelmxError('validation_error', `invalid pinnedOrder screen key "${String(entry)}"`, 400)
    }
    if (seenOrder.has(entry)) {
      throw new HelmxError('validation_error', `duplicate pinnedOrder screen key "${entry}"`, 400)
    }
    seenOrder.add(entry)
    pinnedOrder.push(entry)
  }

  return {
    sidebarViews: {
      pinnedOverrides,
      pinnedOrder,
    },
  }
}

/**
 * Non-throwing parser for browser caches and snapshots: returns a normalized copy
 * when valid or `null` when malformed.
 */
export function parseUiPreferencesOrNull(raw: unknown): UiPreferences | null {
  try {
    return parseUiPreferencesStrict(raw)
  } catch {
    return null
  }
}

/** Deterministic deep equality for `UiPreferences` (order-insensitive on `pinnedOverrides` keys, order-sensitive on `pinnedOrder`). */
export function areUiPreferencesEqual(a: UiPreferences, b: UiPreferences): boolean {
  const aOverrides = a.sidebarViews.pinnedOverrides
  const bOverrides = b.sidebarViews.pinnedOverrides
  const aKeys = Object.keys(aOverrides)
  const bKeys = Object.keys(bOverrides)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!Object.hasOwn(bOverrides, key) || aOverrides[key] !== bOverrides[key]) return false
  }
  const aOrder = a.sidebarViews.pinnedOrder
  const bOrder = b.sidebarViews.pinnedOrder
  if (aOrder.length !== bOrder.length) return false
  for (let i = 0; i < aOrder.length; i += 1) {
    if (aOrder[i] !== bOrder[i]) return false
  }
  return true
}

/** Whether the user has any non-default sidebar views customization. */
export function isSidebarViewsPreferenceCustomized(pref: SidebarViewsPreference): boolean {
  return Object.keys(pref.pinnedOverrides).length > 0 || pref.pinnedOrder.length > 0
}
