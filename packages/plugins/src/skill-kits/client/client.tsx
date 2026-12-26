import { useMemo, useSyncExternalStore } from 'react'
import type { SkillBadgeSlotProps, SkillCatalogSlotProps, SkillCenterScope, SkillDetailSlotProps } from '@helmx/protocol/browser'
import { formatErrorMessage, usePluginContext, usePluginLocale, usePluginQuery } from '@helmx/plugin-client'
import { Badge, Button, Callout, HelmxIcon, Stack, useIsomorphicLayoutEffect } from '@helmx/ui'
import { kitTranslator } from './copy.ts'
import { buildSkillKitSyncDraft, formatSkillKitAssetSummary, getSkillKitBadge, hasManifest, isSkillKitPendingSync, kitFiles } from './model.ts'
import { parseSkillKitsResponse, type SkillKitStatusSummary } from './status.ts'
import './styles.css'

// A center can be open in both panes. Only its banner queries status, even when every card is filtered out.
function createStatusStore() {
  const listeners = new Set<() => void>()
  let current: ReadonlyMap<string, SkillKitStatusSummary> | undefined
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    publish(next: typeof current) {
      current = next
      for (const listener of listeners) listener()
    },
    get: (id: string) => current?.get(id),
  }
}
const stores = new WeakMap<SkillCenterScope, ReturnType<typeof createStatusStore>>()
function statusStore(scope: SkillCenterScope) {
  let store = stores.get(scope)
  if (!store) { store = createStatusStore(); stores.set(scope, store) }
  return store
}

function useStatus({ scope, skill }: SkillDetailSlotProps) {
  const store = statusStore(scope)
  const read = () => store.get(skill.id)
  return useSyncExternalStore(store.subscribe, read, read)
}

export function SkillKitsCatalog(props: SkillCatalogSlotProps) {
  const { skills, registerFiles } = props
  useIsomorphicLayoutEffect(() => registerFiles(kitFiles(skills)), [registerFiles, skills])
  return props.mode === 'center' ? <StatusBanner scope={props.scope} revision={props.revision} /> : null
}

function StatusBanner({ scope, revision }: { scope: SkillCenterScope; revision: string }) {
  const locale = usePluginLocale()
  const query = usePluginQuery('status', scope.target, { revision, retainData: true })
  const result = useMemo(() => {
    if (!query.ready) return { error: query.error }
    try {
      const { kits } = parseSkillKitsResponse(query.data, kitTranslator(locale))
      return { statuses: new Map(kits.map(kit => [kit.skillId, kit])) }
    } catch (error) { return { error: formatErrorMessage(error) } }
  }, [query.ready, query.error, query.data, locale])
  useIsomorphicLayoutEffect(() => {
    const store = statusStore(scope)
    store.publish(result.statuses)
    return () => store.publish(undefined)
  }, [scope, result.statuses])

  if (result.error === undefined) return null
  const t = kitTranslator(locale)
  return (
    <div className="skill-kits-diagnostics shrink-0" role="status">
      <Callout tone="warn">
        <Stack direction="horizontal" gap="sm" align="center" wrap>
          <span>{t('loadFailed', { error: result.error })}</span>
          <Button size="sm" icon="rotate-ccw" onClick={query.retry}>{t('retry')}</Button>
        </Stack>
      </Callout>
    </div>
  )
}

export function SkillKitBadge(props: SkillBadgeSlotProps) {
  const status = useStatus(props)
  const badge = getSkillKitBadge(hasManifest(props.skill), status, kitTranslator(usePluginLocale()))
  return badge && <Badge tone={badge.tone} icon={badge.icon} title={badge.title} data-kit-status={status?.status ?? 'manifest'}>{badge.label}</Badge>
}

export function SkillKitDetails(props: SkillDetailSlotProps) {
  const status = useStatus(props)
  const ctx = usePluginContext()
  const t = kitTranslator(ctx.locale)
  if (!status) return null
  if (status.status === 'invalid_manifest') return (
    <div className="skill-dialog-kit-warning break-word" role="alert">
      <HelmxIcon name="alert-triangle" size={12} />
      <span>{status.error ? t('invalidManifestDetail', { error: status.error }) : t('badgeInvalidTitle')}</span>
    </div>
  )
  if (!isSkillKitPendingSync(status)) return null
  const assets = formatSkillKitAssetSummary(status, t)
  const sync = () => {
    const target = props.scope.target
    const scope = target.nodeId || target.conversationId ? target : { nodeId: 'local' }
    ctx.openAgentStandby('assistant', { appendText: buildSkillKitSyncDraft(props.skill.id, t, scope), onlyIfEmpty: true })
  }
  return (
    <Stack direction="horizontal" gap="xs" align="center" wrap className="skill-dialog-kit-bar">
      {assets && <span className="text-subtle">{assets}</span>}
      <Button variant="secondary" size="xs" icon="bot" className="skill-dialog-kit-sync-btn"
        title={t('syncWithAssistantTitle', { id: props.skill.id })} onClick={sync}>
        {t('syncWithAssistant')}
      </Button>
    </Stack>
  )
}
