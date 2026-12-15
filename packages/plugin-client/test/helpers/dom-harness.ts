/**
 * Shared happy-dom test harness for @helmx/plugin-client:
 * binds the workspace React runtime into `@helmx/test-kit/dom` and builds stub host/plugin ports
 * via `createProxyMock` while keeping optional capability probes honest (`undefined` unless provided).
 */
import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { createProxyMock } from '@helmx/test-kit'
import {
  createReactDomHarness,
  typeIntoControl,
  type MountDomOptions,
  type MountedDomRoot as SharedMountedDomRoot,
} from '@helmx/test-kit/dom'

const harness = createReactDomHarness<Root, React.ReactElement>({
  react: React,
  act,
  loadCreateRoot: async () => (await import('react-dom/client')).createRoot,
})

export type MountedDomRoot = SharedMountedDomRoot<Root, React.ReactElement>
export type { MountDomOptions }
export { typeIntoControl }
export const {
  ensureHappyDom,
  resetHappyDom,
  mountDomRoot,
  withMountedRoot,
  actRender,
  actClick,
  actEvent,
  actKey,
  actType,
  flushMicrotasks,
  flushMacrotask,
  waitForCondition,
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

export function makeStubHostPort(
  overrides: Record<string, unknown> = {},
): import('../../src/host-port.js').PluginClientHostPort {
  return createProxyMock(
    {
      getAuthenticated: () => true,
      getTheme: () => 'dark',
      getLocale: () => 'en',
      getConversations: () => EMPTY_ARR,
      getConversationPendingAsks: () => EMPTY_ARR,
      getPluginsSnapshot: () => EMPTY_PLUGINS,
      getNodes: () => EMPTY_ARR,
      getSessionDocState: () => ({ hasValue: false, deleted: false, connected: false }),
      slots: { collectItems: () => [], renderItem: () => null },
      markdown: {
        view: ({ text }: { text: string }) => React.createElement('div', null, text),
        codeBlock: ({ code }: { code: string }) => React.createElement('pre', null, code),
      },
      ...overrides,
    },
    (prop) => {
      if (OPTIONAL_HOST_CAPS.has(prop)) return undefined
      if (prop.startsWith('subscribe')) return NOOP_UNSUB
      if (prop.startsWith('ensure') || prop.startsWith('invoke') || prop.startsWith('submit') || prop === 'getPluginSessionDoc') {
        return ASYNC_NOOP
      }
      return NOOP
    },
  ) as unknown as import('../../src/host-port.js').PluginClientHostPort
}

export function makeStubPluginCtx(
  pluginId: string,
  overrides: Record<string, unknown> = {},
): import('@helmx/protocol').PluginClientContext {
  return createProxyMock(
    {
      pluginId,
      callAction: async () => ({}),
      fetchRoute: async () => { throw new Error('fetchRoute not implemented in test stub') },
      theme: 'dark' as const,
      locale: 'en' as const,
      translate: (text: unknown) => (typeof text === 'string' ? text : ''),
      ...overrides,
    },
    (prop) => (prop.startsWith('get') || prop.startsWith('submit') ? ASYNC_NOOP : NOOP),
  ) as unknown as import('@helmx/protocol').PluginClientContext
}
