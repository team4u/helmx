import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import type { HostNodesSlice, NodeDirectoryEntry, NodeDirectoryListing, PluginClientContext as PluginClientCtx } from '@helmx/protocol'
import { createProxyMock } from '@helmx/test-kit'
import {
  buttonByText, createReactDomHarness, mustQuery, queryByText, typeIntoControl,
  type MountDomOptions, type MountedDomRoot as SharedMountedDomRoot,
} from '@helmx/test-kit/dom'
import { PluginClientHostContext, type PluginClientHostPort } from '../../src/host-port.js'
import { PluginClientContext } from '../../src/plugin-context.js'

const harness = createReactDomHarness<Root, React.ReactElement>({
  react: React, act, loadCreateRoot: async () => (await import('react-dom/client')).createRoot,
})

export const e = React.createElement
export type MountedDomRoot = SharedMountedDomRoot<Root, React.ReactElement>
export type { MountDomOptions }
export { buttonByText, mustQuery, queryByText, typeIntoControl }
export const {
  ensureHappyDom, resetHappyDom, mountDomRoot, withMountedRoot,
  actRender, actClick, actEvent, actKey, actType, actChange,
  flushMicrotasks, flushMacrotask, settle, waitForCondition,
} = harness

const NOOP = () => undefined
const ASYNC_NOOP = async () => undefined
const NOOP_UNSUB = () => () => {}
const EMPTY_ARR: [] = []
const EMPTY_PLUGINS = { plugins: [], screens: [] }
const OPTIONAL_HOST_CAPS = new Set([
  'getTranslate', 'getServerNow', 'getModels', 'subscribeModels', 'refreshModels',
  'listNodeDirs', 'getProfiles', 'subscribeProfiles', 'hasPluginDoc', 'retryPluginDoc',
  'retainSessionDoc', 'retrySessionDoc', 'fetchPluginRoute', 'requestPluginChannelTicket',
  'closeTarget', 'openWorkspaceFile', 'openWorkbench',
])

export const STABLE_NODES: HostNodesSlice = [
  { id: 'local', kind: 'local', online: true },
  { id: 'gpu-1', kind: 'byom', online: true },
]

export const withHost = (port: PluginClientHostPort, ...children: React.ReactNode[]) =>
  e(PluginClientHostContext.Provider, { value: port }, ...children)

export const withPluginCtx = (ctx: PluginClientCtx, ...children: React.ReactNode[]) =>
  e(PluginClientContext.Provider, { value: ctx }, ...children)

export const makeDirListing = (
  path: string, entries: NodeDirectoryEntry[], opts: Partial<NodeDirectoryListing> = {},
): NodeDirectoryListing => ({
  nodeId: 'local', platform: 'posix', home: '/srv', parent: '/srv', truncated: false, ...opts, path, entries,
})

export function makeStubHostPort(overrides: Partial<PluginClientHostPort> = {}): PluginClientHostPort {
  return createProxyMock(
    {
      getAuthenticated: () => true, getTheme: () => 'dark', getLocale: () => 'en',
      getConversations: () => EMPTY_ARR, getConversationPendingAsks: () => EMPTY_ARR,
      getPluginsSnapshot: () => EMPTY_PLUGINS, getNodes: () => EMPTY_ARR,
      getSessionDocState: () => ({ hasValue: false, deleted: false, connected: false }),
      slots: { collectItems: () => [], renderItem: () => null },
      markdown: {
        view: ({ text }: { text: string }) => e('div', null, text),
        codeBlock: ({ code }: { code: string }) => e('pre', null, code),
      },
      ...overrides,
    },
    (prop) => {
      if (OPTIONAL_HOST_CAPS.has(prop)) return undefined
      if (prop.startsWith('subscribe')) return NOOP_UNSUB
      if (prop.startsWith('ensure') || prop.startsWith('invoke') || prop.startsWith('submit') || prop === 'getPluginSessionDoc') return ASYNC_NOOP
      return NOOP
    },
  ) as unknown as PluginClientHostPort
}

export function makeStubPluginCtx(pluginId: string, overrides: Record<string, unknown> = {}): PluginClientCtx {
  return createProxyMock(
    {
      pluginId, callAction: async () => ({}),
      fetchRoute: async () => { throw new Error('fetchRoute not implemented in test stub') },
      theme: 'dark' as const, locale: 'en' as const,
      translate: (text: unknown) => (typeof text === 'string' ? text : ''),
      ...overrides,
    },
    (prop) => (prop.startsWith('get') || prop.startsWith('submit') ? ASYNC_NOOP : NOOP),
  ) as unknown as PluginClientCtx
}
