/**
 * Provider and lexical scope components for universal client UI state persistence.
 *
 * - `<UiStateProvider store={store}>`: host-only root mounting a `UiStateStore`;
 * - `<UiStateScope owner? scopeKey? lockOwner?>`: establishes owner/scopeKey
 *   defaults for nested `usePersistedState` hooks with one-way owner locking
 *   (once an ancestor locks `owner`, descendants cannot override `owner` or
 *   unlock it, while still being free to narrow `scopeKey`).
 *
 * Exports components and TS types only (Fast Refresh friendly).
 */
import { useMemo, type ReactNode } from 'react'
import {
  UiStateScopeContext,
  UiStateStoreContext,
  useUiStateScope,
  type UiStateScopeValue,
} from './ui-state-context.js'
import type { UiStateStore } from './ui-state-model.js'

export interface UiStateProviderProps {
  store: UiStateStore
  children?: ReactNode
}

export function UiStateProvider({ store, children }: UiStateProviderProps): ReactNode {
  return <UiStateStoreContext.Provider value={store}>{children}</UiStateStoreContext.Provider>
}

export interface UiStateScopeProps {
  /** Namespace owner (e.g. `'host'` or `'plugin:<id>'`); ignored when an ancestor locked the owner. */
  owner?: string
  /** Optional scope partition key (e.g. `'conv:42'`); inherits enclosing scopeKey when omitted. */
  scopeKey?: string
  /** One-way lock preventing descendant scopes or hooks from spoofing `owner`. */
  lockOwner?: boolean
  children?: ReactNode
}

export function UiStateScope({
  owner,
  scopeKey,
  lockOwner,
  children,
}: UiStateScopeProps): ReactNode {
  const parent = useUiStateScope()
  const resolvedOwner = parent.ownerLocked
    ? parent.owner
    : (owner !== undefined && owner.length > 0 ? owner : parent.owner)
  const resolvedOwnerLocked = parent.ownerLocked || lockOwner === true
  const resolvedScopeKey =
    scopeKey !== undefined
      ? (scopeKey.length > 0 ? scopeKey : undefined)
      : parent.scopeKey

  const value = useMemo<UiStateScopeValue>(
    () => ({
      owner: resolvedOwner,
      ...(resolvedScopeKey !== undefined ? { scopeKey: resolvedScopeKey } : {}),
      ownerLocked: resolvedOwnerLocked,
    }),
    [resolvedOwner, resolvedScopeKey, resolvedOwnerLocked],
  )

  return <UiStateScopeContext.Provider value={value}>{children}</UiStateScopeContext.Provider>
}
