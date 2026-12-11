/**
 * SDK 宿主端口桥：把真实 HelmxExternalStore 适配为 @helmx/plugin-client 稳定宿主句柄，
 * 并通过独立的 `<MarkdownEditorHostBridge>` 子组件向后代 `<MarkdownEditor />` 注入
 * 嵌入式代码块扩展能力（仅订阅 `pluginsUi` 的 `uiContributions`，不订阅流式帧）。
 *
 * - 零 store 顶层订阅：`PluginClientHostBridge` 仅按 `[store]` 构造一次引用恒定的
 *   `PluginClientHostPort` 并注入 `PluginClientHostContext`；
 * - 流式 `conversationLives` token 帧及其他域更新绝不触发桥本身重渲染，所有响应式
 *   读取由 SDK hooks 通过按域/按 key 的 `useSyncExternalStore` 订阅精确收敛；
 * - 独立成模块以保持「无 react-dom/client 依赖」的静态导入图——测试 helper
 *   （helpers/host-store.tsx）静态引入本模块不会在 happy-dom 注册前加载
 *   react-dom/client；生产 HelmxStoreProvider 与测试共用同一实现。
 */
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { PluginClientHostPort } from '@helmx/plugin-client'
import { PluginClientHostContext } from '@helmx/plugin-client'
import {
  MarkdownEditorHostProvider,
  UiLocaleProvider,
  type MarkdownEditorCodeBlockPreviewProps,
} from '@helmx/ui'
import { CodeBlockRenderer } from '../conversation/CodeBlockRenderer.js'
import { matchMarkdownCodeBlock } from '../conversation/codeblock-registry-model.js'
import type { HelmxExternalStore } from './helmx-store.js'
import { createPluginClientHostPort } from './plugin-client-host.js'

function MarkdownEditorHostBridge({ store, children }: { store: HelmxExternalStore; children: React.ReactNode }) {
  const subscribeUiContributions = useCallback(
    (listener: () => void) => store.zustand.subscribe((s) => s.live.uiContributions, () => listener()),
    [store],
  )
  const getUiContributions = useCallback(() => store.zustand.getState().live.uiContributions, [store])
  const uiContributions = useSyncExternalStore(subscribeUiContributions, getUiContributions, getUiContributions)

  const hasCodeBlockPreview = useCallback(
    (language: string) => {
      const match = matchMarkdownCodeBlock(uiContributions, language)
      return match !== null && match.spec.client !== undefined
    },
    [uiContributions],
  )

  const renderCodeBlockPreview = useCallback(
    ({ language, code }: MarkdownEditorCodeBlockPreviewProps) => (
      <CodeBlockRenderer language={language} code={code} chrome="embedded" readOnlyPreview />
    ),
    [],
  )

  return (
    <MarkdownEditorHostProvider
      hasCodeBlockPreview={hasCodeBlockPreview}
      renderCodeBlockPreview={renderCodeBlockPreview}
    >
      {children}
    </MarkdownEditorHostProvider>
  )
}

export function PluginClientHostBridge({ store, children }: { store: HelmxExternalStore; children: React.ReactNode }) {
  const port = useMemo<PluginClientHostPort>(() => createPluginClientHostPort(store), [store])
  const subscribeLocale = useCallback(
    (listener: () => void) => store.zustand.subscribe((s) => s.prefs.locale, () => listener()),
    [store],
  )
  const getLocale = useCallback(() => store.getLocale(), [store])
  return (
    <UiLocaleProvider subscribe={subscribeLocale} getLocale={getLocale}>
      <PluginClientHostContext.Provider value={port}>
        <MarkdownEditorHostBridge store={store}>{children}</MarkdownEditorHostBridge>
      </PluginClientHostContext.Provider>
    </UiLocaleProvider>
  )
}
