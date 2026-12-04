import type * as React from 'react'
import { useEffect, useId, useMemo, useState } from 'react'
import {
  Button,
  Callout,
  CardGrid,
  EmptyState,
  LoadingState,
  Screen,
  ScreenToolbar,
  SearchBox,
  Select,
  Stack,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
  usePersistedState,
  type SelectOption,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useNodes, useSkills, useStoreActions } from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'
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
import { readScopedSkillFile } from './skill-scope-api.js'
import type { SkillKitsTransport } from './skill-kits-api.js'
import {
  HUB_SKILL_NODE_ID,
  buildSkillNodeOptions,
  isNodeSourceSkill,
  parseSkillCenterNodeId,
  skillCenterTarget,
} from './skill-scope-model.js'
import { useScopedSkillCatalog } from './use-scoped-skills.js'
import { useSkillKits } from './use-skill-kits.js'

export interface SkillCenterProps {
  isSplit?: boolean
  /** Render the detail drawer inline explicitly (for tests and unified SSR assertions). */
  inlineDrawer?: boolean
  /** Injectable kits transport (defaults to GET /api/skills/kits; mainly for tests). */
  kitsTransport?: SkillKitsTransport
}

const CATEGORY_TABS: SkillCategoryTab[] = ['all', 'core', 'builtin', 'plugins', 'agents', 'node', 'workspace']
const CATEGORY_TAB_SET: ReadonlySet<SkillCategoryTab> = new Set(CATEGORY_TABS)

function parseSkillCategoryTab(raw: unknown): SkillCategoryTab | undefined {
  return typeof raw === 'string' && CATEGORY_TAB_SET.has(raw as SkillCategoryTab)
    ? (raw as SkillCategoryTab)
    : undefined
}

function parseSearchQuery(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw : undefined
}

/**
 * Full-screen skill center (primary stage) container.
 */
export function SkillCenter({
  isSplit = false,
  inlineDrawer = false,
  kitsTransport,
}: SkillCenterProps): React.JSX.Element {
  const hubSkills = useSkills() ?? []
  const nodes = useNodes()
  const { refreshAssets } = useStoreActions()
  const { t } = useWebLocale()
  const scopeKey = isSplit ? 'split' : 'primary'
  const [query, setQuery] = usePersistedState<string>('skills-query', '', {
    tier: 'session',
    scopeKey,
    parse: parseSearchQuery,
  })
  const [activeTab, setActiveTab] = usePersistedState<SkillCategoryTab>('skills-category-tab', 'all', {
    tier: 'local',
    scopeKey,
    parse: parseSkillCategoryTab,
  })
  const [reloadSeq, setReloadSeq] = useState(0)
  const [kitsReloadSeq, setKitsReloadSeq] = useState(0)
  const panelId = useId()

  // The node scope is part of the location and decides which catalog loads,
  // so the center target is read before the list-backed drawer navigation.
  const scopeTarget = useCenterTarget('skills', isSplit)
  const { nodeId, shouldNormalize } = useMemo(() => parseSkillCenterNodeId(scopeTarget?.nodeId), [scopeTarget])
  const scope = useMemo(() => (nodeId === undefined ? undefined : { nodeId }), [nodeId])

  const scopedCatalog = useScopedSkillCatalog(scope, t, reloadSeq)
  const skillKits = useSkillKits(scope, t, reloadSeq + kitsReloadSeq, kitsTransport)

  const skills = useMemo(
    () => (scope === undefined ? hubSkills : scopedCatalog.catalog?.skills ?? []),
    [scope, hubSkills, scopedCatalog.catalog],
  )

  const categoryCounts = useMemo(() => buildSkillCategoryCounts(skills), [skills])
  const pills = useMemo(
    () =>
      CATEGORY_TABS.map((tabKey) => ({
        key: tabKey,
        label: skillCategoryTabLabel(tabKey, t),
        count: categoryCounts[tabKey] ?? 0,
      })),
    [categoryCounts, t],
  )

  const filteredSkills = useMemo(
    () => filterSkills(skills, { query, categoryTab: activeTab }),
    [skills, query, activeTab],
  )

  const nav = useCenterDrawerNavigation({
    kind: 'skills',
    isSplit,
    items: skills,
    readSelectedId: (target) => target.skillId,
    buildTarget: (skillId) => skillCenterTarget(nodeId, { skillId }),
  })
  const { selectedId: selectedSkillId, navigate } = nav

  useEffect(() => {
    if (!shouldNormalize) return
    navigate(skillCenterTarget(nodeId, { skillId: selectedSkillId }), { history: 'replace' })
  }, [shouldNormalize, nodeId, navigate, selectedSkillId])

  const handleOpenOwner = (target: Extract<ResolvedTarget, { kind: 'plugins' }>) => {
    navigate(target)
  }

  const scopeOptions: Array<SelectOption<string>> = useMemo(
    () => buildSkillNodeOptions(nodes, nodeId, t),
    [nodes, nodeId, t],
  )

  const handleScopeChange = (nextValue: string) => {
    const nextNodeId = nextValue === HUB_SKILL_NODE_ID ? undefined : nextValue
    navigate(skillCenterTarget(nextNodeId))
  }

  const handleRefresh = () => {
    setReloadSeq((seq) => seq + 1)
    if (scope === undefined) {
      void refreshAssets?.()
    }
  }

  const drawerReader = useMemo(() => {
    if (scope === undefined) return undefined
    return (skillId: string, path?: string) => {
      const summary = skills.find((s) => s.id === skillId)
      if (summary !== undefined && isNodeSourceSkill(summary)) {
        return readScopedSkillFile(scope, skillId, path, t)
      }
      return skillsApi.read(skillId, path)
    }
  }, [scope, skills, t])

  const selectedNodeRecord = useMemo(
    () => (nodeId === undefined ? undefined : nodes.find((n) => n.id === nodeId)),
    [nodes, nodeId],
  )
  const shadowedNodeSkillIds = scopedCatalog.catalog?.shadowedNodeSkillIds ?? []
  const nodeUnavailable = scopedCatalog.catalog?.nodeUnavailable
  const scopeLoadError = scopedCatalog.error
  const scopeLoading = scope !== undefined && scopedCatalog.loading
  const disconnectedNotice =
    scope !== undefined &&
    scopeLoadError === null &&
    nodeUnavailable === undefined &&
    selectedNodeRecord !== undefined &&
    !selectedNodeRecord.online

  const hasScopeDiagnostics =
    scope !== undefined &&
    (scopeLoadError !== null ||
      nodeUnavailable !== undefined ||
      disconnectedNotice ||
      shadowedNodeSkillIds.length > 0 ||
      scopeLoading)
  const kitsError = skillKits.error
  const hasKitsDiagnostics = kitsError !== null
  const hasDiagnostics = hasScopeDiagnostics || hasKitsDiagnostics

  return (
    <Screen
      topbar
      dataView="skill-center"
      className={isSplit ? 'skill-center is-split' : 'skill-center'}
      icon="sparkles"
      title={t('skills.center.title')}
      bodyId={panelId}
      bodyRole="tabpanel"
      actions={
        <Button
          variant="secondary"
          size="sm"
          icon="refresh-cw"
          onClick={handleRefresh}
          title={scope === undefined ? t('skills.center.refreshTitle') : t('skills.scope.reloadTitle')}
        >
          <span className="pane-action-label">{t('common.refresh')}</span>
        </Button>
      }
      toolbar={
        <ScreenToolbar
          label={t('skills.center.filterLabel')}
          actions={
            <SearchBox
              variant="toolbar"
              size="sm"
              value={query}
              onChange={setQuery}
              placeholder={t('skills.center.searchPlaceholder')}
              ariaLabel={t('skills.center.searchLabel')}
              clearLabel={t('skills.center.clearSearch')}
            />
          }
        >
          <div className="skill-scope-picker">
            <Select
              className="skill-scope-select"
              size="sm"
              inline={inlineDrawer}
              value={nodeId ?? HUB_SKILL_NODE_ID}
              options={scopeOptions}
              onChange={(ev) => handleScopeChange(ev.target.value)}
              aria-label={t('skills.scope.label')}
              prefixIcon="server"
            />
          </div>
          <Tabs
            value={activeTab}
            onValueChange={(nextValue) => setActiveTab(nextValue as SkillCategoryTab)}
            variant="pills"
            size="sm"
          >
            <TabsList aria-label={t('skills.center.filterLabel')}>
              {pills.map((pill) => (
                <TabsTrigger key={pill.key} value={pill.key} aria-controls={panelId}>
                  <span>{pill.label}</span>
                  <TabCount>{pill.count}</TabCount>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </ScreenToolbar>
      }
      banner={
        hasDiagnostics ? (
          <>
            {hasScopeDiagnostics && (
              <div className="skill-scope-diagnostics">
                {scopeLoadError !== null && (
                  <Callout tone="err">
                    <Stack direction="horizontal" gap="sm" align="center" wrap>
                      <span className="callout-text" role="alert">
                        {t('skills.scope.loadFailed', { error: scopeLoadError })}
                      </span>
                      <Button size="sm" icon="rotate-ccw" onClick={() => setReloadSeq((seq) => seq + 1)}>
                        {t('skills.scope.retry')}
                      </Button>
                    </Stack>
                  </Callout>
                )}
                {scopeLoadError === null && nodeUnavailable !== undefined && (
                  <Callout tone="warn">
                    <span className="callout-text" role="alert">
                      {t('skills.scope.nodeUnavailable', { reason: nodeUnavailable })}
                    </span>
                  </Callout>
                )}
                {disconnectedNotice && (
                  <Callout tone="warn">
                    <span className="callout-text" role="alert">
                      {t('skills.scope.nodeOfflineWarning', { node: selectedNodeRecord.id })}
                    </span>
                  </Callout>
                )}
                {scopeLoadError === null && shadowedNodeSkillIds.length > 0 && (
                  <Callout tone="info">
                    <span className="callout-text" role="status">
                      {t('skills.scope.shadowed', { ids: shadowedNodeSkillIds.join(', ') })}
                    </span>
                  </Callout>
                )}
                {scopeLoading && scopeLoadError === null && (
                  <LoadingState className="skill-scope-loading" label={t('skills.scope.loading')} />
                )}
              </div>
            )}
            {hasKitsDiagnostics && (
              <div className="skill-kits-diagnostics">
                <Callout tone="warn">
                  <Stack direction="horizontal" gap="sm" align="center" wrap>
                    <span className="callout-text" role="status">
                      {t('skills.kit.loadFailed', { error: kitsError })}
                    </span>
                    <Button size="sm" icon="rotate-ccw" onClick={() => setKitsReloadSeq((seq) => seq + 1)}>
                      {t('skills.scope.retry')}
                    </Button>
                  </Stack>
                </Callout>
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
          onOpenOwner={handleOpenOwner}
          kitStatus={nav.selectedItem ? skillKits.kitsBySkillId.get(nav.selectedItem.id) : undefined}
          inline={inlineDrawer}
          readSkill={drawerReader}
          nodeScope={scope}
        />
      }
    >
      {filteredSkills.length > 0 ? (
        <CardGrid minWidth="md" gap="md">
          {filteredSkills.map((skill) => (
            <SkillCard
              key={skill.id}
              skill={skill}
              kitStatus={skillKits.kitsBySkillId.get(skill.id)}
              selected={selectedSkillId === skill.id}
              onSelect={() => nav.select(skill.id)}
            />
          ))}
        </CardGrid>
      ) : (
        <EmptyState
          prominent
          icon="search"
          title={t('skills.center.emptyTitle')}
          hint={t('skills.center.emptyHint')}
          action={
            Boolean(query) || activeTab !== 'all' ? (
              <Button
                size="sm"
                icon="rotate-ccw"
                onClick={() => {
                  setQuery('')
                  setActiveTab('all')
                }}
              >
                {t('skills.center.resetFilters')}
              </Button>
            ) : undefined
          }
        />
      )}
    </Screen>
  )
}
