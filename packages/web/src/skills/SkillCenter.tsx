import type * as React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, LoadingState, Select } from '@helmx/ui'
import { StatusCallout, ToolbarAction } from '../centers/CenterPrimitives.js'
import { useCenterFilters } from '../centers/center-hooks.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useNodes, useSkills, useStoreActions } from '../lib/store-context.js'
import { ResourceCenter } from '../ui/ResourceCenter.js'
import { createCategoryTabParser } from '../ui/resource-center-model.js'
import { useCenterDrawerNavigation, useCenterTarget } from '../ui/use-center-drawer-navigation.js'
import { SkillCard } from './SkillCard.js'
import { SkillDetailDrawer } from './SkillDetailDrawer.js'
import {
  buildSkillCategoryCounts,
  filterSkills,
  skillCategoryTabLabel,
  skillsApi,
  type SkillCategoryTab,
} from './skill-center-model.js'
import type { SkillKitsTransport } from './skill-kits-api.js'
import { readScopedSkillFile } from './skill-scope-api.js'
import {
  HUB_SKILL_NODE_ID,
  buildSkillNodeOptions,
  isNodeSourceSkill,
  parseSkillCenterNodeId,
  skillCenterTarget,
} from './skill-scope-model.js'
import { useScopedSkillCatalog, useSkillKits } from './use-scoped-skills.js'

export interface SkillCenterProps { isSplit?: boolean; inlineDrawer?: boolean; kitsTransport?: SkillKitsTransport }

const CATEGORY_TABS: ReadonlyArray<SkillCategoryTab> = ['all', 'core', 'builtin', 'plugins', 'agents', 'node', 'workspace']
const parseSkillCategoryTab = createCategoryTabParser(CATEGORY_TABS)

export function SkillCenter({
  isSplit = false, inlineDrawer = false, kitsTransport,
}: SkillCenterProps): React.JSX.Element {
  const hubSkills = useSkills() ?? []
  const nodes = useNodes()
  const { refreshAssets } = useStoreActions()
  const { t } = useWebLocale()
  const [reloadSeq, setReloadSeq] = useState(0)
  const [kitsReloadSeq, setKitsReloadSeq] = useState(0)

  const scopeTarget = useCenterTarget('skills', isSplit)
  const { nodeId, shouldNormalize } = useMemo(() => parseSkillCenterNodeId(scopeTarget?.nodeId), [scopeTarget])
  const scope = useMemo(() => (nodeId === undefined ? undefined : { nodeId }), [nodeId])

  const scopedCatalog = useScopedSkillCatalog(scope, t, reloadSeq)
  const skillKits = useSkillKits(scope, t, reloadSeq + kitsReloadSeq, kitsTransport)
  const skills = useMemo(
    () => (scope === undefined ? hubSkills : (scopedCatalog.catalog?.skills ?? [])),
    [scope, hubSkills, scopedCatalog.catalog],
  )
  const counts = useMemo(() => buildSkillCategoryCounts(skills), [skills])
  const getLabel = useCallback((key: SkillCategoryTab) => skillCategoryTabLabel(key, t), [t])
  const filters = useCenterFilters({
    isSplit,
    queryKey: 'skills-query',
    tabKey: 'skills-category-tab',
    defaultTab: 'all',
    tabs: CATEGORY_TABS,
    parseTab: parseSkillCategoryTab,
    counts,
    getLabel,
  })
  const filteredSkills = useMemo(
    () => filterSkills(skills, { query: filters.query, categoryTab: filters.activeTab }),
    [skills, filters.query, filters.activeTab],
  )

  const nav = useCenterDrawerNavigation({
    kind: 'skills',
    isSplit,
    items: skills,
    readSelectedId: (target) => target.skillId,
    buildTarget: (skillId) => skillCenterTarget(nodeId, { skillId }),
  })

  useEffect(() => {
    if (shouldNormalize) {
      nav.navigate(skillCenterTarget(nodeId, { skillId: nav.selectedId }), { history: 'replace' })
    }
  }, [shouldNormalize, nodeId, nav.navigate, nav.selectedId])

  const scopeOptions = useMemo(() => buildSkillNodeOptions(nodes, nodeId, t), [nodes, nodeId, t])
  const drawerReader = useMemo(() => {
    if (!scope) return undefined
    return (skillId: string, path?: string) => {
      const summary = skills.find((s) => s.id === skillId)
      return summary && isNodeSourceSkill(summary)
        ? readScopedSkillFile(scope, skillId, path, t)
        : skillsApi.read(skillId, path)
    }
  }, [scope, skills, t])

  const selectedNodeRecord = useMemo(() => (nodeId ? nodes.find((n) => n.id === nodeId) : undefined), [nodes, nodeId])
  const shadowedIds = scopedCatalog.catalog?.shadowedNodeSkillIds ?? []
  const nodeUnavailable = scopedCatalog.catalog?.nodeUnavailable
  const scopeLoadError = scopedCatalog.error
  const scopeLoading = scope !== undefined && scopedCatalog.loading
  const disconnectedNotice =
    scope !== undefined &&
    scopeLoadError === null &&
    nodeUnavailable === undefined &&
    selectedNodeRecord !== undefined &&
    !selectedNodeRecord.online
  const hasScopeDiag =
    scope !== undefined &&
    (scopeLoadError !== null ||
      nodeUnavailable !== undefined ||
      disconnectedNotice ||
      shadowedIds.length > 0 ||
      scopeLoading)

  return (
    <ResourceCenter
      dataView="skill-center"
      className={isSplit ? 'skill-center is-split' : 'skill-center'}
      icon="sparkles"
      title={t('skills.center.title')}
      toolbarLabel={t('skills.center.filterLabel')}
      toolbarLeading={
        <div className="skill-scope-picker flex-row-sm shrink-0">
          <Select
            className="skill-scope-select"
            size="sm"
            inline={inlineDrawer}
            value={nodeId ?? HUB_SKILL_NODE_ID}
            options={scopeOptions}
            aria-label={t('skills.scope.label')}
            prefixIcon="server"
            onChange={(ev) =>
              nav.navigate(skillCenterTarget(ev.target.value === HUB_SKILL_NODE_ID ? undefined : ev.target.value))
            }
          />
        </div>
      }
      {...filters.resourceProps}
      searchPlaceholder={t('skills.center.searchPlaceholder')}
      searchAriaLabel={t('skills.center.searchLabel')}
      clearSearchLabel={t('skills.center.clearSearch')}
      resetFiltersLabel={t('skills.center.resetFilters')}
      emptyTitle={t('skills.center.emptyTitle')}
      emptyHint={t('skills.center.emptyHint')}
      actions={
        <ToolbarAction
          icon="refresh-cw"
          onClick={() => {
            setReloadSeq((s) => s + 1)
            if (scope === undefined) void refreshAssets?.()
          }}
          title={t(scope === undefined ? 'skills.center.refreshTitle' : 'skills.scope.reloadTitle')}
          label={t('common.refresh')}
        />
      }
      banner={
        hasScopeDiag || skillKits.error !== null ? (
          <>
            {hasScopeDiag && (
              <div className="skill-scope-diagnostics flex-col gap-2 shrink-0">
                {scopeLoadError !== null && (
                  <StatusCallout
                    tone="err"
                    action={
                      <Button size="sm" icon="rotate-ccw" onClick={() => setReloadSeq((s) => s + 1)}>
                        {t('skills.scope.retry')}
                      </Button>
                    }
                  >
                    {t('skills.scope.loadFailed', { error: scopeLoadError })}
                  </StatusCallout>
                )}
                {scopeLoadError === null && nodeUnavailable !== undefined && (
                  <StatusCallout tone="warn" role="alert">
                    {t('skills.scope.nodeUnavailable', { reason: nodeUnavailable })}
                  </StatusCallout>
                )}
                {disconnectedNotice && (
                  <StatusCallout tone="warn" role="alert">
                    {t('skills.scope.nodeOfflineWarning', { node: selectedNodeRecord.id })}
                  </StatusCallout>
                )}
                {scopeLoadError === null && shadowedIds.length > 0 && (
                  <StatusCallout tone="info" role="status">
                    {t('skills.scope.shadowed', { ids: shadowedIds.join(', ') })}
                  </StatusCallout>
                )}
                {scopeLoading && scopeLoadError === null && (
                  <LoadingState className="skill-scope-loading" label={t('skills.scope.loading')} />
                )}
              </div>
            )}
            {skillKits.error !== null && (
              <div className="skill-kits-diagnostics flex-col gap-2 shrink-0">
                <StatusCallout
                  tone="warn"
                  role="status"
                  action={
                    <Button size="sm" icon="rotate-ccw" onClick={() => setKitsReloadSeq((s) => s + 1)}>
                      {t('skills.scope.retry')}
                    </Button>
                  }
                >
                  {t('skills.kit.loadFailed', { error: skillKits.error })}
                </StatusCallout>
              </div>
            )}
          </>
        ) : undefined
      }
      overlays={
        <SkillDetailDrawer
          skill={nav.selectedItem}
          open={nav.isDrawerOpen}
          onClose={nav.close}
          isSplit={isSplit}
          onOpenOwner={nav.navigate}
          kitStatus={nav.selectedItem ? skillKits.kitsBySkillId.get(nav.selectedItem.id) : undefined}
          inline={inlineDrawer}
          readSkill={drawerReader}
          nodeScope={scope}
        />
      }
      items={filteredSkills}
      getItemKey={(skill) => skill.id}
      renderItem={(skill) => (
        <SkillCard
          skill={skill}
          kitStatus={skillKits.kitsBySkillId.get(skill.id)}
          selected={nav.selectedId === skill.id}
          onSelect={() => nav.select(skill.id)}
        />
      )}
    />
  )
}
