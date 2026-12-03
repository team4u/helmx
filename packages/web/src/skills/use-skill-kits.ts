/**
 * Non-blocking companion skill kits status hook (Fast Refresh safe; no component exports).
 *
 * Kit status is a `builtin:skill-kits` plugin capability: when the plugin is not active the hook stays in
 * its empty state without touching the network, so kit badges and diagnostics vanish with the plugin.
 * While active it fetches `builtin:skill-kits.status` with generation-based race protection and
 * AbortController cleanup. Failures degrade non-blockingly so the skill catalog remains fully browsable
 * while exposing a restrained error.
 */
import { useEffect, useRef, useState } from 'react'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { usePlugins } from '../lib/store-context.js'
import {
  fetchSkillKits,
  isSkillKitsPluginActive,
  type SkillKitsTransport,
  type SkillKitStatusSummary,
} from './skill-kits-api.js'
import { indexSkillKitsBySkillId } from './skill-center-model.js'
import type { SkillScope } from './skill-scope-model.js'

export interface SkillKitsState {
  loading: boolean
  kitsBySkillId: ReadonlyMap<string, SkillKitStatusSummary>
  error: string | null
}

const EMPTY_KITS_MAP: ReadonlyMap<string, SkillKitStatusSummary> = new Map()
const INITIAL_STATE: SkillKitsState = {
  loading: false,
  kitsBySkillId: EMPTY_KITS_MAP,
  error: null,
}

export function useSkillKits(
  scope: SkillScope | undefined,
  t: WebMessageTranslator,
  reloadSeq: number = 0,
  transport?: SkillKitsTransport,
): SkillKitsState {
  const [state, setState] = useState<SkillKitsState>(INITIAL_STATE)
  const generationRef = useRef(0)
  const prevScopeKeyRef = useRef<string | undefined>(undefined)
  const plugins = usePlugins()
  const pluginActive = isSkillKitsPluginActive(plugins)
  const scopeNodeId = scope?.nodeId
  const scopeCwd = scope?.cwd
  const scopeKey = `${scopeNodeId ?? ''}\0${scopeCwd ?? ''}`

  useEffect(() => {
    const generation = ++generationRef.current
    const scopeChanged = prevScopeKeyRef.current !== undefined && prevScopeKeyRef.current !== scopeKey
    prevScopeKeyRef.current = scopeKey
    // The plugin owns the capability: no plugin -> no request, no diagnostics, no badges (never a fallback route).
    if (!pluginActive) {
      setState(INITIAL_STATE)
      return
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined
    const nextScope =
      scopeNodeId !== undefined || (scopeCwd !== undefined && scopeCwd !== '')
        ? {
            ...(scopeNodeId !== undefined ? { nodeId: scopeNodeId } : {}),
            ...(scopeCwd !== undefined && scopeCwd !== '' ? { cwd: scopeCwd } : {}),
          }
        : undefined

    setState((prev) => {
      const nextKits = scopeChanged ? EMPTY_KITS_MAP : prev.kitsBySkillId
      if (prev.loading && prev.error === null && prev.kitsBySkillId === nextKits) return prev
      return { loading: true, kitsBySkillId: nextKits, error: null }
    })

    fetchSkillKits(nextScope, t, transport, controller ? { signal: controller.signal } : undefined)
      .then((res) => {
        if (generationRef.current !== generation) return
        setState({
          loading: false,
          kitsBySkillId: indexSkillKitsBySkillId(res.kits),
          error: null,
        })
      })
      .catch((err: unknown) => {
        if (generationRef.current !== generation) return
        if (controller?.signal.aborted) return
        setState({
          loading: false,
          kitsBySkillId: EMPTY_KITS_MAP,
          error: err instanceof Error ? err.message : String(err),
        })
      })

    return () => {
      controller?.abort()
    }
  }, [scopeKey, scopeNodeId, scopeCwd, t, reloadSeq, transport, pluginActive])

  return state
}
