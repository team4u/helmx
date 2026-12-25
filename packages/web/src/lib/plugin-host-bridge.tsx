import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { PluginClientHostContext, type PluginClientHostPort } from '@helmx/plugin-client'
import { formatModelDisplay, type HostModelEntry } from '@helmx/protocol/browser'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { MarkdownEditorHostProvider, ModelDisplayContext, UiLocaleProvider, type MarkdownEditorCodeBlockPreviewProps } from '@helmx/ui'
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
      <LazyMount minHeight={80} rootMargin="0px" scrollMargin="400px 0px">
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

function modelLabels(models: readonly HostModelEntry[] | undefined) {
  const labels = new Map<string, string>()
  for (const model of models ?? []) if (model.label) labels.set(model.id, model.label)
  return labels
}

export function PluginClientHostBridge({ store, children }: { store: HelmxExternalStore; children: React.ReactNode }) {
  const models = useStore(store.zustand, (s) => s.hostModelsSlice?.models)
  // A refresh that only changes availability or levels should not invalidate every timeline row.
  const labels = useShallow(modelLabels)(models)
  const displayModel = useCallback((ref: string | undefined) => formatModelDisplay(ref, ref ? labels.get(ref) : undefined), [labels])
  const port = useMemo<PluginClientHostPort>(() => createPluginClientHostPort(store), [store])
  const subscribeLocale = useCallback((fn: () => void) => store.zustand.subscribe((s) => s.prefs.locale, () => fn()), [store])
  const getLocale = useCallback(() => store.getLocale(), [store])
  return (
    <UiLocaleProvider subscribe={subscribeLocale} getLocale={getLocale}>
      <PluginClientHostContext.Provider value={port}>
        <ModelDisplayContext.Provider value={displayModel}>
          <MarkdownEditorHostBridge store={store}>{children}</MarkdownEditorHostBridge>
        </ModelDisplayContext.Provider>
      </PluginClientHostContext.Provider>
    </UiLocaleProvider>
  )
}
