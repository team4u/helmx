import { useEffect, useRef, useState } from 'react'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { errorText } from '../lib/error-text.js'
import { usePlugins } from '../lib/store-context.js'
import { indexSkillKitsBySkillId } from './skill-center-model.js'
import {
  fetchSkillKits,
  isSkillKitsPluginActive,
  type SkillKitsTransport,
  type SkillKitStatusSummary,
} from './skill-kits-api.js'
import {
  fetchScopedSkillCatalog,
  type ScopedSkillCatalog,
  type ScopedSkillTransport,
} from './skill-scope-api.js'
import type { SkillScope } from './skill-scope-model.js'

export interface ScopedSkillCatalogState {
  loading: boolean
  catalog: ScopedSkillCatalog | null
  error: string | null
}

const IDLE_CATALOG: ScopedSkillCatalogState = { loading: false, catalog: null, error: null }

export function useScopedSkillCatalog(
  scope: SkillScope | undefined,
  t: WebMessageTranslator,
  reloadSeq: number = 0,
  transport?: Pick<ScopedSkillTransport, 'listCatalog'>,
): ScopedSkillCatalogState {
  const [state, setState] = useState<ScopedSkillCatalogState>(IDLE_CATALOG)
  const genRef = useRef(0)
  const nodeId = scope?.nodeId
  const cwd = scope?.cwd

  useEffect(() => {
    const gen = ++genRef.current
    if (nodeId === undefined) { setState(IDLE_CATALOG); return }
    setState((prev) =>
      prev.loading && prev.catalog === null && prev.error === null ? prev : { loading: true, catalog: null, error: null },
    )
    fetchScopedSkillCatalog(cwd ? { nodeId, cwd } : { nodeId }, t, transport)
      .then((catalog) => {
        if (genRef.current === gen) setState({ loading: false, catalog, error: null })
      })
      .catch((err: unknown) => {
        if (genRef.current === gen) setState({ loading: false, catalog: null, error: errorText(err) })
      })
  }, [nodeId, cwd, t, reloadSeq, transport])

  return state
}

export interface SkillKitsState {
  loading: boolean
  kitsBySkillId: ReadonlyMap<string, SkillKitStatusSummary>
  error: string | null
}

const EMPTY_KITS_MAP: ReadonlyMap<string, SkillKitStatusSummary> = new Map()
const IDLE_KITS: SkillKitsState = { loading: false, kitsBySkillId: EMPTY_KITS_MAP, error: null }

export function useSkillKits(
  scope: SkillScope | undefined,
  t: WebMessageTranslator,
  reloadSeq: number = 0,
  transport?: SkillKitsTransport,
): SkillKitsState {
  const [state, setState] = useState<SkillKitsState>(IDLE_KITS)
  const genRef = useRef(0)
  const prevScopeKeyRef = useRef<string | undefined>(undefined)
  const pluginActive = isSkillKitsPluginActive(usePlugins())
  const nodeId = scope?.nodeId
  const cwd = scope?.cwd
  const scopeKey = `${nodeId ?? ''}\0${cwd ?? ''}`

  useEffect(() => {
    const gen = ++genRef.current
    const scopeChanged = prevScopeKeyRef.current !== undefined && prevScopeKeyRef.current !== scopeKey
    prevScopeKeyRef.current = scopeKey
    // The plugin owns the capability: no active plugin -> no request, no diagnostics, no badges (never a fallback route).
    if (!pluginActive) {
      setState(IDLE_KITS)
      return
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined
    const nextScope = nodeId || cwd ? { ...(nodeId ? { nodeId } : {}), ...(cwd ? { cwd } : {}) } : undefined
    setState((prev) => {
      const nextKits = scopeChanged ? EMPTY_KITS_MAP : prev.kitsBySkillId
      return prev.loading && prev.error === null && prev.kitsBySkillId === nextKits
        ? prev
        : { loading: true, kitsBySkillId: nextKits, error: null }
    })
    fetchSkillKits(nextScope, t, transport, controller ? { signal: controller.signal } : undefined)
      .then((res) => {
        if (genRef.current === gen) {
          setState({ loading: false, kitsBySkillId: indexSkillKitsBySkillId(res.kits), error: null })
        }
      })
      .catch((err: unknown) => {
        if (genRef.current !== gen || controller?.signal.aborted) return
        setState({ loading: false, kitsBySkillId: EMPTY_KITS_MAP, error: errorText(err) })
      })
    return () => { controller?.abort() }
  }, [scopeKey, nodeId, cwd, t, reloadSeq, transport, pluginActive])

  return state
}
