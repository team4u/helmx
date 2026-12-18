import { usePersistedState, type UiStateStore } from '@helmx/ui'

const address = { owner: 'host', key: 'last-created-profile' } as const
const options = {
  tier: 'local',
  parse: (value: unknown) => typeof value === 'string' && value.trim() !== '' ? value : undefined,
} as const

export function getLastCreatedProfileId(store: UiStateStore): string | undefined {
  return store.get(address, undefined, options)
}

export function useLastCreatedProfileId(): string | undefined {
  const [profileId] = usePersistedState<string | undefined>(address.key, undefined, { ...options, owner: address.owner, scopeKey: '' })
  return profileId
}

export function recordLastCreatedProfile(store: UiStateStore, profileId: string): void {
  store.set(address, profileId, options)
}
