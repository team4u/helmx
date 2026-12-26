import { useCallback, useEffect, useState } from 'react'
import { useAsyncOps } from '../centers/center-hooks.js'
import { isAbortError } from '../lib/request-manager.js'
import { errorText } from '../lib/error-text.js'

type Snapshot<T> = { key: string; data: T | null; loading: boolean; error: string | null }

/** Identity gates rendering immediately. Refreshing the same key can keep its last successful value. */
export function useResourceRead<T>(
  key: string | null, load: (signal: AbortSignal) => Promise<T>,
  { keepOnError = false, ignoreAbort = false, initialLoading = true } = {},
) {
  const [snapshot, setSnapshot] = useState<Snapshot<T>>()
  const ops = useAsyncOps(key, load)
  const reload = useCallback(async () => {
    if (!ops.mounted || key === null) return
    const signal = ops.start('default')
    setSnapshot((prev) => ({ key, data: prev?.key === key ? prev.data : null, loading: true, error: null }))
    try {
      const data = await load(signal)
      if (!signal.aborted) setSnapshot({ key, data, loading: false, error: null })
    } catch (err) {
      if (!signal.aborted && !(ignoreAbort && isAbortError(err))) setSnapshot((prev) => ({
        key, data: keepOnError && prev?.key === key ? prev.data : null, loading: false, error: errorText(err),
      }))
    }
  }, [key, load, keepOnError, ignoreAbort, ops])
  useEffect(() => {
    if (key === null) setSnapshot(undefined)
    else void reload()
  }, [key, reload])
  const state = snapshot?.key === key ? snapshot : { data: null, loading: key !== null && initialLoading, error: null }
  return { ...state, reload }
}
