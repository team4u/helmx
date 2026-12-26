/** Test stores use the same batched state transitions as live authentication and SSE. */
import { createMemoryStorage, onDomReset } from '@helmx/test-kit/dom'
import {
  UI_STATE_STORAGE_PREFIX,
  UiStateStore,
} from '@helmx/ui'
import { activeRightStageFrame, normalizeRightStageState } from '../../src/lib/right-stage-model.js'
import {
  HelmxExternalStore,
  type CatalogSlice,
  type HelmxStoreActions,
} from '../../src/lib/helmx-store.js'
import { emptyLiveState } from '../../src/lib/live-state.js'
import { deriveNextAuthPatch, deriveNextPrefsPatch } from '../../src/lib/store/zustand-state.js'
import { resetCompletionQueryDebounceMs } from '../../src/conversation/composer-completion-model.js'
import { resetOverviewSearchDebounceMs } from '../../src/overview/overview-timing.js'
import { HelmxExternalStoreContext } from '../../src/lib/store-context.js'
import type { HelmxStoreValue } from '../../src/lib/types.js'

import { resetSharedTimings } from './dom-harness.js'

export { HelmxExternalStoreContext, createMemoryStorage as createMemoryUiStateStorage }

/** Clear all `UiStateStore` keys (`helmx:state:v1:*`) from browser Web Storage when available. */
export function clearWindowUiStateStorage(): void {
  if (typeof window === 'undefined') return
  for (const kind of ['sessionStorage', 'localStorage'] as const) {
    try {
      const storage = window[kind]
      if (storage === undefined || storage === null) continue
      const toRemove: string[] = []
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i)
        if (typeof key === 'string' && key.startsWith(UI_STATE_STORAGE_PREFIX)) {
          toRemove.push(key)
        }
      }
      for (const key of toRemove) {
        storage.removeItem(key)
      }
    } catch {
      // Ignore restricted storage in tests.
    }
  }
}

const activeTestStores = new Set<HelmxExternalStore>()

function resetStores(): void {
  for (const store of [...activeTestStores]) store.dispose()
  activeTestStores.clear()
  clearWindowUiStateStorage()
  resetCompletionQueryDebounceMs()
  resetOverviewSearchDebounceMs()
}

onDomReset(resetStores)

export function disposeTestStores(): void {
  resetStores()
  resetSharedTimings()
}

/** 状态覆写面：沿用历史字段名；groupedUi 由 store 从 uiContributions 派生（与生产同链路），
 * `actionOverrides` 允许按需覆写特定动作桩（亦可经 `stubStoreActions`），避免各测试散落 `as unknown as`。 */
export type TestStoreOverrides = Omit<
  Partial<HelmxStoreValue>,
  'groupedUi' | 'workspaceTabs' | keyof HelmxStoreActions
> & {
  modelDefaults?: CatalogSlice['modelDefaults']
  uiState?: UiStateStore
  actionOverrides?: Partial<HelmxStoreActions>
}

/** 类型安全覆写 `store.actions` 指定键并返回还原函数，消除测试内联 `as unknown as` 强转。 */
export function stubStoreActions(
  store: HelmxExternalStore,
  overrides: Partial<HelmxStoreActions>,
): () => void {
  const actions = store.actions as unknown as Record<string, unknown>
  const previous = new Map<string, unknown>()
  for (const [key, fn] of Object.entries(overrides)) {
    if (fn === undefined) continue
    previous.set(key, actions[key])
    actions[key] = fn
  }
  return () => {
    for (const [key, orig] of previous) {
      actions[key] = orig
    }
  }
}

export function makeTestStore(overrides: TestStoreOverrides = {}): HelmxExternalStore {
  const {
    authReady, authConfigured, authenticated, authError, connectionError, sseConnected,
    ssePhase, sseReconnectAttempt, kernelBootId,
    theme, themePreference, locale, localePreference, quietNotifyEnabled,
    conversations, conversationDetails, conversationLives, pendingAsks,
    plugins, uiContributions, pluginDocs, nodes, nodesLoaded,
    conversationArtifacts, loadErrors,
    profiles, profilesLoaded, assetsLoaded, models, modelDefaults, providers, credentials, skills, actions, pluginConfigCatalog, templates,
    primaryTarget, rightStage, rightCollapsed, rightTarget, rightMaximized, rightLocked, focusedPanel, sidebarCollapsed, pendingEscAbortConversationId,
    workbenchOpen, workbenchTab, activeModal, highlightedEntry, searchFocusAnchor,
    notices,
    uiState,
    actionOverrides,
  } = overrides

  const initialRightStage =
    rightStage !== undefined ? normalizeRightStageState(rightStage) : undefined
  const initialRightFrame =
    initialRightStage !== undefined
      ? (activeRightStageFrame(initialRightStage) ?? null)
      : rightTarget !== undefined && rightTarget !== null
        ? rightTarget
        : workbenchOpen
          ? { kind: 'workbench' as const, tab: workbenchTab ?? 'artifacts' }
          : null

  const storeUiState =
    uiState ??
    new UiStateStore({
      sessionStorage: createMemoryStorage(),
      localStorage: createMemoryStorage(),
      autoBindUnload: false,
    })

  const store = new HelmxExternalStore(
    {
      primaryTarget: primaryTarget ?? { kind: 'conversation', conversationId: 1 },
      rightFrame: initialRightFrame,
      activeModal: activeModal ?? null,
    },
    { uiState: storeUiState },
  )

  store.runInBatch(() => {
    store.commitInternal(deriveNextAuthPatch(store.getState(), {
      authReady: authReady ?? true,
      authConfigured: authConfigured ?? true,
      authenticated: authenticated ?? true,
      authError: authError ?? null,
      connectionError: connectionError ?? null,
      sseConnected: sseConnected ?? true,
      ssePhase: ssePhase ?? ((sseConnected ?? true) ? 'connected' : 'disconnected'),
      sseReconnectAttempt: sseReconnectAttempt ?? 0,
      kernelBootId: kernelBootId ?? null,
    }))
    store.commitInternal(deriveNextPrefsPatch(store.getState(), {
      theme: theme ?? 'dark',
      themePreference: themePreference ?? 'system',
      locale: locale ?? 'en',
      localePreference: localePreference ?? locale ?? 'en',
      quietNotifyEnabled: quietNotifyEnabled ?? false,
    }))
    store.patchCatalog({
      profiles: profiles ?? [],
      profilesLoaded: profilesLoaded ?? true,
      assetsLoaded: assetsLoaded ?? true,
      models: models ?? [],
      ...(modelDefaults !== undefined ? { modelDefaults } : {}),
      providers: providers ?? [],
      credentials: credentials ?? [],
      skills: skills ?? [],
      actions: actions ?? [],
      pluginConfigCatalog: pluginConfigCatalog ?? [],
      templates: templates ?? [],
    })
    store.patchNav({
      ...(initialRightStage !== undefined ? { rightStage: initialRightStage } : {}),
      ...(rightCollapsed !== undefined ? { rightCollapsed } : {}),
      focusedPanel: focusedPanel ?? 'primary',
      sidebarCollapsed: sidebarCollapsed ?? false,
      pendingEscAbortConversationId: pendingEscAbortConversationId ?? null,
      ...(workbenchTab !== undefined ? { workbenchTab } : {}),
      highlightedEntry: highlightedEntry ?? null,
      searchFocusAnchor: searchFocusAnchor ?? null,
    })
    if (rightMaximized === true) {
      store.actions.setRightMaximized(true)
    }
    if (rightLocked === true) {
      store.actions.setRightLocked(true)
    }
    store.updateLive(() => ({
      ...emptyLiveState(),
      conversations: conversations ?? [],
      conversationDetails: conversationDetails ?? {},
      conversationLives: conversationLives ?? {},
      pendingAsks: pendingAsks ?? [],
      plugins: plugins ?? [],
      uiContributions: uiContributions ?? [],
      pluginDocs: pluginDocs ?? {},
      nodes: nodes ?? [],
      nodesLoaded: nodesLoaded ?? true,
    }))
    if (conversationArtifacts !== undefined) store.setConversationArtifacts(conversationArtifacts)
    if (loadErrors !== undefined) store.setLoadErrors(loadErrors)
    if (notices !== undefined) store.setNotices(notices)
  })
  if (actionOverrides !== undefined) {
    stubStoreActions(store, actionOverrides)
  }
  activeTestStores.add(store)
  const origDispose = store.dispose.bind(store)
  store.dispose = () => {
    activeTestStores.delete(store)
    origDispose()
  }
  return store
}
