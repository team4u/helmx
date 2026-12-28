/**
 * Host context for plugin client.tsx components (`usePluginContext`) and factory (`createPluginClientContext`).
 * No component exports (Fast Refresh friendly).
 */
import { createContext, useContext, useMemo } from 'react'
import {
  DEFAULT_HELMX_LOCALE, createLocaleTranslator,
  type ComposerController, type HelmxLocale, type OpenWorkspaceFileOptions,
  type PluginClientContext as PluginClientContextType,
} from '@helmx/protocol/browser'
import type {
  PluginClientActionPort, PluginClientDocsPort, PluginClientNavigationPort, PluginClientPrefsPort,
} from './host-port.js'
import { useHostSubscription } from './internal/hooks.js'

export const PluginClientContext = createContext<PluginClientContextType | null>(null)

const contextHostPorts = new WeakMap<PluginClientContextType, PluginClientPrefsPort>()
const BUILTIN_WORKBENCH_TABS = new Set(['artifacts'])
const CTRL_CHAR_RE = /[\u0000-\u001f\u007f]/
const MISSING_CONTEXT_ERR = 'usePluginContext must be called inside a plugin component rendered by <PluginUiView>'

export const getContextBoundHostPort = (ctx: PluginClientContextType | null): PluginClientPrefsPort | undefined =>
  ctx !== null ? contextHostPorts.get(ctx) : undefined

export function useRequiredPluginContextBase(): PluginClientContextType {
  const ctx = useContext(PluginClientContext)
  if (ctx === null) throw new Error(MISSING_CONTEXT_ERR)
  return ctx
}

export function usePluginContext(): PluginClientContextType {
  const ctx = useContext(PluginClientContext)
  const boundPort = getContextBoundHostPort(ctx)
  const theme = useHostSubscription(boundPort, boundPort?.subscribePrefs, boundPort?.getTheme, ctx?.theme ?? 'dark')
  const localeFallback: HelmxLocale = boundPort !== undefined ? DEFAULT_HELMX_LOCALE : (ctx?.locale ?? DEFAULT_HELMX_LOCALE)
  const locale = useHostSubscription(boundPort, boundPort?.subscribePrefs, boundPort?.getLocale, localeFallback) ?? DEFAULT_HELMX_LOCALE

  const resolved = useMemo<PluginClientContextType | null>(() => {
    if (ctx === null) return null
    if (boundPort === undefined || (ctx.theme === theme && ctx.locale === locale)) return ctx
    return { ...ctx, theme, locale, translate: boundPort.getTranslate?.() ?? createLocaleTranslator(locale) }
  }, [ctx, boundPort, theme, locale])

  if (resolved === null) throw new Error(MISSING_CONTEXT_ERR)
  return resolved
}

function assertConversationId(id: number, label: string): void {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`${label} must be a positive integer (received ${String(id)})`)
}

function requireTargetConversation(target: number | undefined, method: string): number {
  if (target === undefined) {
    throw new Error(`${method} has no target conversation: the current slot has no conversation context and options.conversationId was not given`)
  }
  assertConversationId(target, 'conversationId')
  return target
}

export function assertValidPluginRoutePath(path: string): void {
  if (typeof path !== 'string' || path.length === 0) throw new Error('fetchRoute path must be a non-empty string starting with "/"')
  if (!path.startsWith('/')) throw new Error(`fetchRoute path must start with "/": ${path}`)
  if (path.startsWith('//')) throw new Error(`fetchRoute path must not start with "//": ${path}`)
  if (path.includes('#')) throw new Error(`fetchRoute path must not contain a "#" fragment: ${path}`)
  if (path.includes('\\')) throw new Error(`fetchRoute path must not contain "\\": ${path}`)
  if (CTRL_CHAR_RE.test(path)) throw new Error('fetchRoute path must not contain control characters')
  const queryIndex = path.indexOf('?')
  const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex)
  if (pathname === '/') throw new Error(`fetchRoute path must have at least one non-empty path segment: ${path}`)
  for (const seg of pathname.slice(1).split('/')) {
    if (seg.length === 0) throw new Error(`fetchRoute path must not contain empty path segments ("//" or trailing "/"): ${path}`)
    let decoded = seg
    if (seg.includes('%')) {
      try { decoded = decodeURIComponent(seg) }
      catch { throw new Error(`fetchRoute path contains invalid percent-encoding in segment "${seg}": ${path}`) }
    }
    if (CTRL_CHAR_RE.test(decoded)) throw new Error(`fetchRoute path must not contain encoded control characters in segment "${seg}": ${path}`)
    if (decoded.includes('\\')) throw new Error(`fetchRoute path must not contain an encoded backslash in segment "${seg}": ${path}`)
    if (seg === '.' || seg === '..' || decoded === '.' || decoded === '..' || decoded.split('/').some((p) => p === '.' || p === '..')) {
      throw new Error(`fetchRoute path must not contain dot segments ("." or ".."): ${path}`)
    }
  }
}

export function resolveWorkbenchPanelTabId(pluginId: string, panelId?: string): string | undefined {
  const trimmed = panelId?.trim() ?? ''
  if (trimmed === '') return undefined
  return BUILTIN_WORKBENCH_TABS.has(trimmed) || trimmed.startsWith('plugin:') ? trimmed : `plugin:${pluginId}/${trimmed}`
}

export function createPluginClientContext(
  port: PluginClientPrefsPort & PluginClientActionPort & PluginClientNavigationPort & PluginClientDocsPort,
  pluginId: string,
  conversationId: number | undefined,
  composer?: ComposerController,
  previewMode?: 'preview' | 'pinned',
): PluginClientContextType {
  const locale = port.getLocale?.() ?? DEFAULT_HELMX_LOCALE
  const resolvePreviewMode = (mode?: 'modal' | 'preview' | 'pinned') => mode === 'modal' ? undefined : mode ?? previewMode
  const ctx: PluginClientContextType = {
    pluginId,
    callAction: (actionId, input, options) => {
      if (options?.conversationId !== undefined) assertConversationId(options.conversationId, 'options.conversationId')
      const { intent, files, signal } = options ?? {}
      const request = intent || files?.length || signal ? { ...(intent && { intent }), ...(files?.length && { files }), ...(signal && { signal }) } : undefined
      return port.invokePluginAction(options?.pluginId ?? pluginId, actionId, input, options?.conversationId ?? conversationId, request)
    },
    fetchRoute: async (path, init) => {
      assertValidPluginRoutePath(path)
      if (port.fetchPluginRoute === undefined) throw new Error(`fetchRoute is unavailable: host port does not implement fetchPluginRoute (plugin ${pluginId})`)
      return await port.fetchPluginRoute(pluginId, path, init)
    },
    ...(port.requestPluginChannelTicket !== undefined
      ? {
          requestChannelTicket: async (channelId, scope) => {
            const trimmed = typeof channelId === 'string' ? channelId.trim() : ''
            if (trimmed === '' || !/^[A-Za-z0-9._-]+$/.test(trimmed)) throw new Error(`requestChannelTicket requires a valid channelId (got "${channelId}")`)
            return await port.requestPluginChannelTicket!(pluginId, trimmed, scope)
          },
        }
      : {}),
    submitInput: async (text, options) => {
      const target = requireTargetConversation(options?.conversationId ?? conversationId, 'submitInput')
      await port.submitConversationInput(target, { text, ...(options?.whenBusy !== undefined ? { whenBusy: options.whenBusy } : {}) })
    },
    openScreen: (target, options) => port.openTarget(target, options),
    ...(port.closeTarget !== undefined ? { closeScreen: (target, options) => port.closeTarget!(target, options) } : {}),
    openSplitScreen: (target, options) => port.openTarget(target, { ...options, split: true }),
    openAgentStandby: (profileId, options) => {
      const trimmed = typeof profileId === 'string' ? profileId.trim() : undefined
      return port.openAgentStandby(trimmed || undefined, options)
    },
    openConversationInSplit: (targetConversationId) => port.openConversationInSplit(targetConversationId),
    openArtifact: (artifactId, options) => {
      if (options?.conversationId !== undefined) assertConversationId(options.conversationId, 'options.conversationId')
      port.openArtifactPreview(artifactId, options?.conversationId ?? conversationId, resolvePreviewMode(options?.mode))
    },
    ...(port.openWorkspaceFile !== undefined
      ? {
          openWorkspaceFile: (options: OpenWorkspaceFileOptions) => {
            let target: number
            try { target = requireTargetConversation(options.conversationId ?? conversationId, 'openWorkspaceFile') }
            catch (err) { return Promise.reject(err) }
            const trimmedPath = typeof options.path === 'string' ? options.path.trim() : ''
            if (trimmedPath === '') return Promise.reject(new Error('openWorkspaceFile requires a non-empty path'))
            const mode = resolvePreviewMode(options.mode)
            return port.openWorkspaceFile!({
              conversationId: target, path: trimmedPath, ...(mode ? { mode } : {}),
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
      let target: number
      try { target = requireTargetConversation(options?.conversationId ?? conversationId, 'getPluginSessionDoc') }
      catch (err) { return Promise.reject(err) }
      return port.getPluginSessionDoc(options?.pluginId ?? pluginId, docName, target)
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
