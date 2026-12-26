import { isPluginSummaryActive } from '@helmx/protocol/browser'
import { useCallback } from 'react'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useResourceRead } from '../ui/use-resource-read.js'
import { usePlugins } from '../lib/store-context.js'
import { indexSkillKitsBySkillId } from './skill-center-model.js'
import { fetchSkillKits, isSkillKitsPluginActive, type SkillKitsTransport, type SkillKitStatusSummary } from './skill-kits-api.js'
import { fetchScopedSkillCatalog, skillScopeTarget, type ScopedSkillCatalog, type ScopedSkillTransport } from './skill-scope-api.js'
import type { SkillScope } from './skill-scope-model.js'

export interface ScopedSkillCatalogState { loading: boolean; catalog: ScopedSkillCatalog | null; error: string | null }
function useSkillScopeKey(scope?: SkillScope) {
  const owners = usePlugins().filter(isPluginSummaryActive).map(({ id }) => id).sort()
  return JSON.stringify([scope?.nodeId, scope?.cwd, scope?.conversationId, owners])
}

export function useScopedSkillCatalog(
  scope: SkillScope | undefined, t: WebMessageTranslator, reloadSeq: number = 0,
  transport?: Pick<ScopedSkillTransport, 'listCatalog'>,
): ScopedSkillCatalogState {
  const key = useSkillScopeKey(scope)
  const load = useCallback(() => fetchScopedSkillCatalog(scope!, t, transport), [key, t, transport])
  const { data, loading, error } = useResourceRead(scope ? `${key}:${reloadSeq}` : null, load)
  return { catalog: data, loading, error }
}

export interface SkillKitsState { loading: boolean; kitsBySkillId: ReadonlyMap<string, SkillKitStatusSummary>; error: string | null }
const EMPTY_KITS_MAP: ReadonlyMap<string, SkillKitStatusSummary> = new Map()

export function useSkillKits(
  scope: SkillScope | undefined, t: WebMessageTranslator, reloadSeq: number = 0, transport?: SkillKitsTransport,
): SkillKitsState {
  const key = useSkillScopeKey(scope)
  const enabled = isSkillKitsPluginActive(usePlugins())
  const load = useCallback(async (signal: AbortSignal) => {
    const result = await fetchSkillKits(scope && skillScopeTarget(scope), t, transport, { signal })
    return indexSkillKitsBySkillId(result.kits)
  }, [key, t, transport, reloadSeq])
  const { data, loading, error } = useResourceRead(enabled ? key : null, load)
  return { kitsBySkillId: data ?? EMPTY_KITS_MAP, loading, error }
}
