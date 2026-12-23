import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { PluginClientHostContext, type PluginClientHostPort } from '@helmx/plugin-client'
import { MarkdownEditorHostProvider, UiLocaleProvider, type MarkdownEditorCodeBlockPreviewProps } from '@helmx/ui'
import { CodeBlockRenderer } from '../conversation/CodeBlockRenderer.js'
import { matchMarkdownCodeBlock } from '../conversation/codeblock-registry-model.js'
import { LazyMount } from '../ui/LazyMount.js'
import type { HelmxExternalStore } from './helmx-store.js'
import { createPluginClientHostPort } from './plugin-client-host.js'

function MarkdownEditorHostBridge({ store, children }: { store: HelmxExternalStore; children: React.ReactNode }) {
  const subscribeUi = useCallback((fn: () => void) => store.zustand.subscribe((s) => s.live.uiContributions, () => fn()), [store])
  const getUi = useCallback(() => store.zustand.getState().live.uiContributions, [store])
  const uiContributions = useSyncExternalStore(subscribeUi, getUi, getUi)
  const hasCodeBlockPreview = useCallback(
    (language: string) => matchMarkdownCodeBlock(uiContributions, language)?.spec.client !== undefined,
    [uiContributions],
  )
  const renderCodeBlockPreview = useCallback(
    ({ language, code }: MarkdownEditorCodeBlockPreviewProps) => (
      <LazyMount minHeight={80} rootMargin="0px" scrollMargin="160px 0px">
        <CodeBlockRenderer language={language} code={code} chrome="embedded" readOnlyPreview />
      </LazyMount>
    ),
    [],
  )
  return (
    <MarkdownEditorHostProvider hasCodeBlockPreview={hasCodeBlockPreview} renderCodeBlockPreview={renderCodeBlockPreview}>
      {children}
    </MarkdownEditorHostProvider>
  )
}

export function PluginClientHostBridge({ store, children }: { store: HelmxExternalStore; children: React.ReactNode }) {
  const port = useMemo<PluginClientHostPort>(() => createPluginClientHostPort(store), [store])
  const subscribeLocale = useCallback((fn: () => void) => store.zustand.subscribe((s) => s.prefs.locale, () => fn()), [store])
  const getLocale = useCallback(() => store.getLocale(), [store])
  return (
    <UiLocaleProvider subscribe={subscribeLocale} getLocale={getLocale}>
      <PluginClientHostContext.Provider value={port}>
        <MarkdownEditorHostBridge store={store}>{children}</MarkdownEditorHostBridge>
      </PluginClientHostContext.Provider>
    </UiLocaleProvider>
  )
}
