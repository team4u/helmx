/**
 * Host context for plugin client.tsx components (return value of
 * usePluginContext) and the context factory.
 *
 * - PluginClientContext / usePluginContext: current plugin identity and
 *   conversation capabilities inside plugin components;
 * - createPluginClientContext: the host PluginUiView builds the plugin-ID-bound
 *   context implementation from the host port (callAction addresses across
 *   plugins, submitInput explicitly rejects without a conversation, navigation
 *   and notifications forward to the real host port, no mocks).
 *
 * No component exports in this file (Fast Refresh friendly).
 */
import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from 'react'
import {
  DEFAULT_HELMX_LOCALE,
  createLocaleTranslator,
  type ComposerController,
  type HelmxLocale,
  type OpenWorkspaceFileOptions,
  type PluginClientContext as PluginClientContextType,
} from '@helmx/protocol/browser'
import type {
  PluginClientActionPort,
  PluginClientDocsPort,
  PluginClientNavigationPort,
  PluginClientPrefsPort,
} from './host-port.js'

export const PluginClientContext = createContext<PluginClientContextType | null>(null)

const NOOP_UNSUBSCRIBE = (): void => {}
const contextHostPorts = new WeakMap<PluginClientContextType, PluginClientPrefsPort>()

/** Internal SDK helper: returns the bound host prefs port when `ctx` was built via `createPluginClientContext`. */
export function getContextBoundHostPort(ctx: PluginClientContextType | null): PluginClientPrefsPort | undefined {
  return ctx !== null ? contextHostPorts.get(ctx) : undefined
}

/**
 * Internal SDK helper: reads the raw PluginClientContext identity/action surface
 * without subscribing to theme/locale prefs (used by data-only hooks like
 * `usePluginDoc`, `usePluginSessionDoc`, and `usePluginConfig` that only need
 * `ctx.pluginId` / `ctx.conversationId`).
 */
export function useRequiredPluginContextBase(): PluginClientContextType {
  const ctx = useContext(PluginClientContext)
  if (ctx === null) {
    throw new Error('usePluginContext must be called inside a plugin component rendered by <PluginUiView>')
  }
  return ctx
}

export function usePluginContext(): PluginClientContextType {
  const ctx = useContext(PluginClientContext)
  const boundPort = getContextBoundHostPort(ctx)
  const subscribePrefs = useCallback(
    (listener: () => void): (() => void) => (boundPort !== undefined ? boundPort.subscribePrefs(listener) : NOOP_UNSUBSCRIBE),
    [boundPort],
  )
  const getTheme = useCallback(
    (): 'light' | 'dark' => (boundPort !== undefined ? boundPort.getTheme() : (ctx?.theme ?? 'dark')),
    [boundPort, ctx],
  )
  const getLocale = useCallback(
    (): HelmxLocale =>
      boundPort !== undefined
        ? (boundPort.getLocale?.() ?? DEFAULT_HELMX_LOCALE)
        : (ctx?.locale ?? DEFAULT_HELMX_LOCALE),
    [boundPort, ctx],
  )
  const theme = useSyncExternalStore(subscribePrefs, getTheme, getTheme)
  const locale = useSyncExternalStore(subscribePrefs, getLocale, getLocale)

  const resolved = useMemo<PluginClientContextType | null>(() => {
    if (ctx === null) return null
    if (boundPort === undefined || (ctx.theme === theme && ctx.locale === locale)) return ctx
    return {
      ...ctx,
      theme,
      locale,
      translate: boundPort.getTranslate?.() ?? createLocaleTranslator(locale),
    }
  }, [ctx, boundPort, theme, locale])

  if (resolved === null) {
    throw new Error('usePluginContext must be called inside a plugin component rendered by <PluginUiView>')
  }
  return resolved
}

/** Validates a conversation ID as a positive safe integer (aligned with the kernel boundary); throws an explicit error otherwise. */
function assertConversationId(id: number, label: string): void {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`${label} must be a positive integer (received ${String(id)})`)
  }
}

/**
 * Strictly validates a plugin-relative route path for `ctx.fetchRoute(path, init?)`:
 * - must be a non-empty string starting with `/` (never relative or a full URL);
 * - must not start with `//`, contain `\`, contain `#` fragments, or contain ASCII control characters;
 * - pathname (before `?`) must have at least one non-empty segment (`/` alone, `//`, and trailing `/`
 *   are rejected to match kernel `ctx.route` rules);
 * - every pathname segment must have valid percent-encoding and must not resolve to `.` or `..` (or `\`).
 */
export function assertValidPluginRoutePath(path: string): void {
  if (typeof path !== 'string' || path.length === 0) {
    throw new Error('fetchRoute path must be a non-empty string starting with "/"')
  }
  if (!path.startsWith('/')) {
    throw new Error(`fetchRoute path must start with "/": ${path}`)
  }
  if (path.startsWith('//')) {
    throw new Error(`fetchRoute path must not start with "//": ${path}`)
  }
  if (path.includes('#')) {
    throw new Error(`fetchRoute path must not contain a "#" fragment: ${path}`)
  }
  if (path.includes('\\')) {
    throw new Error(`fetchRoute path must not contain "\\": ${path}`)
  }
  if (/[\u0000-\u001f\u007f]/.test(path)) {
    throw new Error('fetchRoute path must not contain control characters')
  }
  const queryIndex = path.indexOf('?')
  const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex)
  if (pathname === '/') {
    throw new Error(`fetchRoute path must have at least one non-empty path segment: ${path}`)
  }
  for (const seg of pathname.slice(1).split('/')) {
    if (seg.length === 0) {
      throw new Error(`fetchRoute path must not contain empty path segments ("//" or trailing "/"): ${path}`)
    }
    let decoded = seg
    if (seg.includes('%')) {
      try {
        decoded = decodeURIComponent(seg)
      } catch {
        throw new Error(`fetchRoute path contains invalid percent-encoding in segment "${seg}": ${path}`)
      }
    }
    if (/[\u0000-\u001f\u007f]/.test(decoded)) {
      throw new Error(`fetchRoute path must not contain encoded control characters in segment "${seg}": ${path}`)
    }
    if (decoded.includes('\\')) {
      throw new Error(`fetchRoute path must not contain an encoded backslash in segment "${seg}": ${path}`)
    }
    if (
      seg === '.'
      || seg === '..'
      || decoded === '.'
      || decoded === '..'
      || decoded.split('/').some((part) => part === '.' || part === '..')
    ) {
      throw new Error(`fetchRoute path must not contain dot segments ("." or ".."): ${path}`)
    }
  }
}

const BUILTIN_WORKBENCH_TABS = new Set(['artifacts'])

/**
 * Resolves a plugin-facing workbench panel argument into the host workbench tab key:
 * - empty / undefined -> undefined (open drawer without forcing a tab switch);
 * - built-in host tab (`'artifacts'`) or explicit `'plugin:...'` -> unchanged;
 * - short local panel ID (e.g. `'tasks'`, `'groups'`) -> `plugin:${pluginId}/${panelId}`.
 */
export function resolveWorkbenchPanelTabId(pluginId: string, panelId?: string): string | undefined {
  if (panelId === undefined) return undefined
  const trimmed = panelId.trim()
  if (trimmed === '') return undefined
  if (BUILTIN_WORKBENCH_TABS.has(trimmed) || trimmed.startsWith('plugin:')) return trimmed
  return `plugin:${pluginId}/${trimmed}`
}

/**
 * Build the plugin-ID-bound context implementation from the host port (used
 * internally by the host PluginUiView); declares only the capability slices it
 * reads (Prefs / Action / Navigation / Docs), never the full host port.
 * - callAction's third argument supports cross-plugin addressing (pluginId)
 *   and conversation association (conversationId);
 * - submitInput submits input to the real conversation through the host port
 *   and explicitly rejects when there is no conversation;
 * - getPluginDoc's second argument reads other plugins' public docs;
 * - locale/translate bind the host port locale (falling back to
 *   DEFAULT_HELMX_LOCALE / a derived translator when the host has not wired
 *   them yet) so plugin components can resolve LocalizedText display copy;
 * - composer is passed through only when the host provides it (composer slots).
 */
export function createPluginClientContext(
  port: PluginClientPrefsPort & PluginClientActionPort & PluginClientNavigationPort & PluginClientDocsPort,
  pluginId: string,
  conversationId: number | undefined,
  composer?: ComposerController,
): PluginClientContextType {
  const locale = port.getLocale?.() ?? DEFAULT_HELMX_LOCALE
  const ctx: PluginClientContextType = {
    pluginId,
    callAction: (actionId, input, options) => {
      const targetPlugin = options?.pluginId ?? pluginId
      if (options?.conversationId !== undefined) assertConversationId(options.conversationId, 'options.conversationId')
      return port.invokePluginAction(
        targetPlugin,
        actionId,
        input,
        options?.conversationId ?? conversationId,
      )
    },
    fetchRoute: async (path, init) => {
      assertValidPluginRoutePath(path)
      if (port.fetchPluginRoute === undefined) {
        throw new Error(`fetchRoute is unavailable: host port does not implement fetchPluginRoute (plugin ${pluginId})`)
      }
      return await port.fetchPluginRoute(pluginId, path, init)
    },
    ...(port.requestPluginChannelTicket !== undefined
      ? {
          requestChannelTicket: async (channelId, scope) => {
            const trimmed = typeof channelId === 'string' ? channelId.trim() : ''
            if (trimmed === '' || !/^[A-Za-z0-9._-]+$/.test(trimmed)) {
              throw new Error(`requestChannelTicket requires a valid channelId (got "${channelId}")`)
            }
            return await port.requestPluginChannelTicket!(pluginId, trimmed, scope)
          },
        }
      : {}),
    submitInput: async (text, options) => {
      const target = options?.conversationId ?? conversationId
      if (target === undefined) {
        throw new Error('submitInput has no target conversation: the current slot has no conversation context and options.conversationId was not given')
      }
      assertConversationId(target, 'conversationId')
      await port.submitConversationInput(target, {
        text,
        origin: 'agent',
        ...(options?.whenBusy !== undefined ? { whenBusy: options.whenBusy } : {}),
      })
    },
    openScreen: (target, options) => port.openTarget(target, options),
    ...(port.closeTarget !== undefined
      ? { closeScreen: (target, options) => port.closeTarget!(target, options) }
      : {}),
    openSplitScreen: (target) => port.openTarget(target, { split: true }),
    openAgentStandby: (profileId, options) => {
      const trimmed = typeof profileId === 'string' ? profileId.trim() : ''
      if (trimmed === '') {
        throw new Error('openAgentStandby requires a non-empty profileId')
      }
      port.openAgentStandby(trimmed, options)
    },
    openConversationDrawer: (targetConversationId) => port.openConversationDrawer(targetConversationId),
    openArtifact: (artifactId) => port.openArtifactPreview(artifactId, conversationId),
    ...(port.openWorkspaceFile !== undefined
      ? {
          openWorkspaceFile: (options: OpenWorkspaceFileOptions) => {
            const target = options.conversationId ?? conversationId
            if (target === undefined) {
              return Promise.reject(
                new Error(
                  'openWorkspaceFile has no target conversation: the current slot has no conversation context and options.conversationId was not given',
                ),
              )
            }
            assertConversationId(target, 'conversationId')
            const trimmedPath = typeof options.path === 'string' ? options.path.trim() : ''
            if (trimmedPath === '') {
              return Promise.reject(new Error('openWorkspaceFile requires a non-empty path'))
            }
            return port.openWorkspaceFile!({
              conversationId: target,
              path: trimmedPath,
              ...(options.startLine !== undefined ? { startLine: options.startLine } : {}),
              ...(options.endLine !== undefined ? { endLine: options.endLine } : {}),
            })
          },
        }
      : {}),
    openWorkbench: (panelId, params) => {
      const resolvedTab = resolveWorkbenchPanelTabId(pluginId, panelId)
      if (port.openWorkbench !== undefined) {
        port.openWorkbench({
          ...(resolvedTab !== undefined ? { tab: resolvedTab } : {}),
          ...(conversationId !== undefined ? { conversationId } : {}),
          ...(params !== undefined ? { params } : {}),
        })
        return
      }
      port.setWorkbenchOpen(true)
      if (resolvedTab !== undefined) port.setWorkbenchTab(resolvedTab)
    },
    closeWorkbench: () => port.setWorkbenchOpen(false),
    notify: (message, tone = 'info', options) => port.notify(message, tone, conversationId, options),
    getPluginDoc: (docName, pluginId2) => port.ensurePluginDoc(pluginId2 ?? pluginId, docName),
    getPluginSessionDoc: (docName, options) => {
      const targetPlugin = options?.pluginId ?? pluginId
      const target = options?.conversationId ?? conversationId
      if (target === undefined) {
        return Promise.reject(new Error('getPluginSessionDoc has no target conversation: the current slot has no conversation context and options.conversationId was not given'))
      }
      assertConversationId(target, 'conversationId')
      return port.getPluginSessionDoc(targetPlugin, docName, target)
    },
    ...(composer !== undefined ? { composer } : {}),
    ...(conversationId !== undefined ? { conversationId } : {}),
    theme: port.getTheme(),
    locale,
    translate: port.getTranslate?.() ?? createLocaleTranslator(locale),
  }
  contextHostPorts.set(ctx, port)
  return ctx
}
