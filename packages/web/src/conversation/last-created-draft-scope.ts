import type { DraftScope } from '@helmx/protocol/browser'
import { usePersistedState, type UiStateStore } from '@helmx/ui'
import { isDraftScope } from '../lib/target-path-model.js'

const address = { owner: 'host', key: 'last-created-draft-scope' } as const
const options = {
  tier: 'local',
  parse: (value: unknown) => isDraftScope(value) ? value : undefined,
} as const

export function getLastCreatedDraftScope(store: UiStateStore): DraftScope | undefined {
  return store.get(address, undefined, options)
}

export function useLastCreatedDraftScope(): DraftScope | undefined {
  const [scope] = usePersistedState<DraftScope | undefined>(address.key, undefined, { ...options, owner: address.owner, scopeKey: '' })
  return scope
}

export function recordLastCreatedDraftScope(store: UiStateStore, scope?: DraftScope): void {
  if (scope) store.set(address, scope, options)
  else store.clear(address, options)
}
