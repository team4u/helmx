/** Resolve the target node's home directory when switching execution environments. */
import { useCallback, useRef, useState } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { nodesApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { envDraftOnNodeChange, type EnvDraft } from './composer-model.js'

export function useEnvNodeHome(onDraftChange: (next: EnvDraft) => void) {
  const { t } = useWebLocale()
  const [resolving, setResolving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const seqRef = useRef(0)

  const resolveHome = useCallback((nodeId: string, apply: (cwd: string) => void) => {
    const seq = ++seqRef.current
    setError(null)
    setResolving(true)
    void (async () => {
      try {
        const listing = await nodesApi.listDirs(nodeId, { path: '~' })
        if (seq !== seqRef.current) return
        const home = listing.home ?? listing.path
        if (!home) {
          setError(t('composer.env.homeUnavailable', { node: nodeId }))
          return
        }
        apply(home)
      } catch (err) {
        if (seq !== seqRef.current) return
        setError(errorText(err))
      } finally {
        if (seq === seqRef.current) setResolving(false)
      }
    })()
  }, [t])

  const onNodeChange = useCallback((current: EnvDraft, nextNodeId: string) => {
    if (nextNodeId === current.nodeId) return
    onDraftChange(envDraftOnNodeChange(current, nextNodeId))
    resolveHome(nextNodeId, (cwd) => onDraftChange({ nodeId: nextNodeId, cwd }))
  }, [onDraftChange, resolveHome])

  const clearError = useCallback(() => setError(null), [])
  const cancelPending = useCallback(() => {
    seqRef.current += 1
    setResolving(false)
    setError(null)
  }, [])
  return { resolving, error, onNodeChange, resolveHome, clearError, cancelPending }
}
