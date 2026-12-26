import { isPluginSummaryActive, type SkillCatalogSlotProps, type SkillFilePresentation, type SkillFilePresentations } from '@helmx/protocol/browser'
import { useCallback, useMemo, useState } from 'react'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useResourceRead } from '../ui/use-resource-read.js'
import { usePlugins } from '../lib/store-context.js'
import { fetchScopedSkillCatalog, type ScopedSkillCatalog, type ScopedSkillTransport } from './skill-scope-api.js'
import type { SkillScope } from './skill-scope-model.js'

export interface ScopedSkillCatalogState { revision: string; loading: boolean; catalog: ScopedSkillCatalog | null; error: string | null }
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
  const revision = `${key}:${reloadSeq}`
  const { data, loading, error } = useResourceRead(scope ? revision : null, load)
  return { revision, catalog: data, loading, error }
}

export function useSkillFiles() {
  const [contributions, setContributions] = useState<SkillFilePresentations[]>([])
  const registerFiles = useCallback<SkillCatalogSlotProps['registerFiles']>(files => {
    setContributions(current => [...current, files])
    return () => setContributions(current => current.filter(entry => entry !== files))
  }, [])
  const files = useMemo(() => {
    const merged = new Map<string, Map<string, SkillFilePresentation>>()
    for (const contribution of contributions) for (const [id, entries] of contribution) {
      const paths = merged.get(id) ?? new Map<string, SkillFilePresentation>()
      for (const [path, presentation] of entries) if (!paths.has(path)) paths.set(path, presentation)
      merged.set(id, paths)
    }
    return merged
  }, [contributions])
  return { registerFiles, files }
}
