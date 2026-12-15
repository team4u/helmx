/**
 * 与生产 HelmxStoreProvider 同构的测试 Provider 栈：真实 external store + SDK 宿主端口
 * （直接复用生产 PluginClientHostBridge，无第二套端口实现；TestStoreProvider 再叠加插件上下文）。
 *
 * 本模块静态引入 @helmx/plugin-client（携带 Radix 依赖图）与生产 Provider 模块：
 * happy-dom 环境下需要交互式展开 Radix 浮层的测试必须遵循「GlobalRegistrator.register()
 * 之后再动态加载」约定（与组件动态加载同一约定）导入本模块，否则浮层无法展开。
 */
import * as React from 'react'
import { PluginClientContext, PluginClientHostContext, createPluginClientContext } from '@helmx/plugin-client'
import { TooltipProvider, UiStateProvider } from '@helmx/ui'
import { PluginClientHostBridge } from '../../src/lib/plugin-host-bridge.js'
import type { HelmxExternalStore } from '../../src/lib/helmx-store.js'
import { mountDomRoot, type MountedDomRoot } from './dom-harness.js'
import { HelmxExternalStoreContext } from './store.js'

/** 真实 external store + SDK 宿主端口（与生产 HelmxStoreProvider 同一桥实现）。 */
export function HostStoreProviders({ value: store, children }: { value: HelmxExternalStore; children?: React.ReactNode }): React.ReactNode {
  return (
    <HelmxExternalStoreContext.Provider value={store}>
      <UiStateProvider store={store.uiState}>
        <PluginClientHostBridge store={store}>{children ?? null}</PluginClientHostBridge>
      </UiStateProvider>
    </HelmxExternalStoreContext.Provider>
  )
}

/** 在宿主端口桥内叠加插件 SDK 上下文（不替换 hooks 或组件事件）。 */
function TestPluginClientContext({ children }: { children?: React.ReactNode }): React.ReactNode {
  const port = React.useContext(PluginClientHostContext)
  if (port === null) {
    throw new Error('TestStoreProvider: PluginClientHostContext missing inside PluginClientHostBridge')
  }
  const value = React.useMemo(() => createPluginClientContext(port, 'builtin:workflow', 1), [port])
  return <PluginClientContext.Provider value={value}>{children}</PluginClientContext.Provider>
}

/** 同时注入真实宿主 store、SDK 宿主端口与插件上下文，不替换 hooks 或组件事件。 */
export function TestStoreProvider({ value: store, children }: { value: HelmxExternalStore; children?: React.ReactNode }): React.ReactNode {
  return (
    <HelmxExternalStoreContext.Provider value={store}>
      <UiStateProvider store={store.uiState}>
        <PluginClientHostBridge store={store}>
          <TestPluginClientContext>{children ?? null}</TestPluginClientContext>
        </PluginClientHostBridge>
      </UiStateProvider>
    </HelmxExternalStoreContext.Provider>
  )
}

export interface MountStoreRootOptions {
  /** 是否同时注入插件 SDK 上下文（使用 `TestStoreProvider`）。 */
  pluginContext?: boolean
  /** 是否外包 `TooltipProvider`。 */
  tooltip?: boolean
}

function wrapWithStore(
  store: HelmxExternalStore,
  element: React.ReactElement,
  options?: MountStoreRootOptions,
): React.ReactElement {
  const Provider = options?.pluginContext ? TestStoreProvider : HostStoreProviders
  const inner = options?.tooltip ? <TooltipProvider>{element}</TooltipProvider> : element
  return <Provider value={store}>{inner}</Provider>
}

/** 挂载由 `HostStoreProviders` / `TestStoreProvider` 包裹的 React 元素，rerender 自动保持同套 Provider。 */
export async function mountStoreRoot(
  store: HelmxExternalStore,
  element: React.ReactElement,
  options?: MountStoreRootOptions,
): Promise<MountedDomRoot> {
  const mounted = await mountDomRoot(wrapWithStore(store, element, options))
  return {
    ...mounted,
    rerender: (next: React.ReactElement) => mounted.rerender(wrapWithStore(store, next, options)),
  }
}

/** 作用域化挂载 store-wrapped 组件，在 `finally` 自动卸载清理容器。 */
export async function withStoreRoot<T>(
  store: HelmxExternalStore,
  element: React.ReactElement,
  fn: (mounted: MountedDomRoot) => T | Promise<T>,
  options?: MountStoreRootOptions,
): Promise<T> {
  const mounted = await mountStoreRoot(store, element, options)
  try {
    return await fn(mounted)
  } finally {
    mounted.unmount()
  }
}
