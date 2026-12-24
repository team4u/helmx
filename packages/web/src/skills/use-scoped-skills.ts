import { isPluginSummaryActive } from '@helmx/protocol/browser'
import { useEffect, useRef, useState } from 'react'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { errorText } from '../lib/error-text.js'
import { usePlugins } from '../lib/store-context.js'
import { indexSkillKitsBySkillId } from './skill-center-model.js'
import { fetchSkillKits, isSkillKitsPluginActive, type SkillKitsTransport, type SkillKitStatusSummary } from './skill-kits-api.js'
import { fetchScopedSkillCatalog, skillScopeTarget, type ScopedSkillCatalog, type ScopedSkillTransport } from './skill-scope-api.js'
import type { SkillScope } from './skill-scope-model.js'

export interface ScopedSkillCatalogState { loading: boolean; catalog: ScopedSkillCatalog | null; error: string | null }
const useActiveSkillOwners = (): string => JSON.stringify(usePlugins().filter(isPluginSummaryActive).map(({ id }) => id).sort())
const IDLE_CATALOG: ScopedSkillCatalogState = { loading: false, catalog: null, error: null }

export function useScopedSkillCatalog(
  scope: SkillScope | undefined, t: WebMessageTranslator, reloadSeq: number = 0,
  transport?: Pick<ScopedSkillTransport, 'listCatalog'>,
): ScopedSkillCatalogState {
  const [snapshot, setSnapshot] = useState<{ key: string; state: ScopedSkillCatalogState }>()
  const genRef = useRef(0)
  const nodeId = scope?.nodeId
  const cwd = scope?.cwd
  const conversationId = scope?.conversationId
  const activeOwners = useActiveSkillOwners()
  const key = JSON.stringify([nodeId, cwd, conversationId, reloadSeq, activeOwners])

  useEffect(() => {
    const gen = ++genRef.current
    if (nodeId === undefined) return
    setSnapshot(undefined)
    fetchScopedSkillCatalog({ nodeId, ...(cwd ? { cwd } : {}), ...(conversationId !== undefined ? { conversationId } : {}) }, t, transport)
      .then((catalog) => { if (genRef.current === gen) setSnapshot({ key, state: { loading: false, catalog, error: null } }) })
      .catch((err: unknown) => { if (genRef.current === gen) setSnapshot({ key, state: { loading: false, catalog: null, error: errorText(err) } }) })
  }, [nodeId, cwd, conversationId, t, key, transport])

  return scope === undefined ? IDLE_CATALOG : snapshot?.key === key ? snapshot.state : { ...IDLE_CATALOG, loading: true }
}

export interface SkillKitsState { loading: boolean; kitsBySkillId: ReadonlyMap<string, SkillKitStatusSummary>; error: string | null }
const EMPTY_KITS_MAP: ReadonlyMap<string, SkillKitStatusSummary> = new Map()
const IDLE_KITS: SkillKitsState = { loading: false, kitsBySkillId: EMPTY_KITS_MAP, error: null }

export function useSkillKits(
  scope: SkillScope | undefined, t: WebMessageTranslator, reloadSeq: number = 0, transport?: SkillKitsTransport,
): SkillKitsState {
  const [state, setState] = useState<SkillKitsState>(IDLE_KITS)
  const genRef = useRef(0)
  const prevScopeKeyRef = useRef<string | undefined>(undefined)
  const pluginActive = isSkillKitsPluginActive(usePlugins())
  const nodeId = scope?.nodeId
  const cwd = scope?.cwd
  const conversationId = scope?.conversationId
  const activeOwners = useActiveSkillOwners()
  const scopeKey = JSON.stringify([nodeId, cwd, conversationId, activeOwners])

  useEffect(() => {
    const gen = ++genRef.current
    const scopeChanged = prevScopeKeyRef.current !== undefined && prevScopeKeyRef.current !== scopeKey
    prevScopeKeyRef.current = scopeKey
    if (!pluginActive) { setState(IDLE_KITS); return }
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined
    const nextScope = nodeId === undefined ? undefined : skillScopeTarget({ nodeId, ...(cwd ? { cwd } : {}), ...(conversationId !== undefined ? { conversationId } : {}) })
    setState((p) => {
      const nextKits = scopeChanged ? EMPTY_KITS_MAP : p.kitsBySkillId
      return p.loading && p.error === null && p.kitsBySkillId === nextKits ? p : { loading: true, kitsBySkillId: nextKits, error: null }
    })
    fetchSkillKits(nextScope, t, transport, controller ? { signal: controller.signal } : undefined)
      .then((res) => { if (genRef.current === gen) setState({ loading: false, kitsBySkillId: indexSkillKitsBySkillId(res.kits), error: null }) })
      .catch((err: unknown) => { if (genRef.current === gen && !controller?.signal.aborted) setState({ loading: false, kitsBySkillId: EMPTY_KITS_MAP, error: errorText(err) }) })
    return () => { controller?.abort() }
  }, [scopeKey, nodeId, cwd, conversationId, t, reloadSeq, transport, pluginActive])

  return state
}
