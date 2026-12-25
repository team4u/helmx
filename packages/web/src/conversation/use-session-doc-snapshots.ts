import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useKeepAliveBoundary, useKeepAliveCleanup } from '@helmx/ui'
import { useStoreActions } from '../lib/store-context.js'
import type { HelmxStoreActions } from '../lib/helmx-store.js'

export type DocState = ReturnType<HelmxStoreActions['getSessionDocState']>
export interface DocTuple { readonly pluginId: string; readonly docName: string }
export const EMPTY_TUPLES: ReadonlyArray<DocTuple> = Object.freeze([])
const EMPTY_VALUES: readonly never[] = Object.freeze([])

/** Retain subscriptions across Activity hides. Trace consumers observe only values,
 * while completers need connection errors and distinguish pending from empty docs. */
export function useSessionDocSnapshots<T>(
  conversationId: number | undefined,
  tuples: readonly DocTuple[],
  select: (state: DocState) => T,
  emptyOnServer = false,
): readonly T[] {
  const boundary = useKeepAliveBoundary()
  const { subscribeSessionDoc, retainSessionDoc, getSessionDocState } = useStoreActions()
  // Unrelated conversation updates can rebuild source descriptors. Keep the subscriptions keyed by document identity.
  const identity = useMemo(() => JSON.stringify(tuples.map(({ pluginId, docName }) => [pluginId, docName])), [tuples])
  const keys = useMemo(
    () => conversationId === undefined ? [] : tuples.map(tuple => ({ ...tuple, conversationId })),
    [identity, conversationId],
  )
  const retained = useRef<{
    keys: typeof keys
    retain: typeof retainSessionDoc
    release: () => void
  } | null>(null)
  const release = useCallback(() => {
    const previous = retained.current
    retained.current = null
    previous?.release()
  }, [])
  useKeepAliveCleanup(release)
  useEffect(() => {
    if (retained.current?.keys === keys && retained.current.retain === retainSessionDoc) return
    release()
    if (boundary === null || keys.length === 0) return
    const releases = keys.map(key => retainSessionDoc(key))
    retained.current = { keys, retain: retainSessionDoc, release: () => releases.forEach(off => off()) }
  }, [boundary, keys, retainSessionDoc, release])

  const subscribe = useCallback((listener: () => void) => {
    const offs = keys.map(key => subscribeSessionDoc(key, listener))
    return () => offs.forEach(off => off())
  }, [keys, subscribeSessionDoc])
  const getSnapshot = useMemo(() => {
    let previous: readonly T[] = EMPTY_VALUES
    return () => {
      if (!keys.length) return EMPTY_VALUES
      const values = keys.map(key => select(getSessionDocState(key)))
      if (values.some((value, i) => !Object.is(value, previous[i])) || values.length !== previous.length) previous = values
      return previous
    }
  }, [keys, getSessionDocState, select])
  return useSyncExternalStore(subscribe, getSnapshot, emptyOnServer ? () => EMPTY_VALUES : getSnapshot)
}
