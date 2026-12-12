import type * as React from 'react'
import { useCallback, useMemo } from 'react'
import type { PromptTemplate } from '@helmx/protocol/browser'
import { Badge, Button, EmptyState, HelmxIcon, List, ListRow, MonoId, usePersistedState } from '@helmx/ui'
import { CenterTabSwitch, ToolbarAction } from '../centers/CenterPrimitives.js'
import { notify, useCenterFilters } from '../centers/center-hooks.js'
import { formatTemplateModelBadge, templateActionIcon } from '../conversation/prompt-templates-model.js'
import { parsePromptTemplate } from '../conversation/template-slots-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { summarizeSingleLine } from '../lib/format.js'
import { parseSearchQuery } from '../lib/persisted-view-state.js'
import { useModelDefaults, useProfilesSlice, useStoreActions, useTemplates } from '../lib/store-context.js'
import type { ProfilesCenterTab } from '../lib/types.js'
import { ResourceCenter } from '../ui/ResourceCenter.js'
import { createCategoryTabParser } from '../ui/resource-center-model.js'
import { useCenterDrawerNavigation } from '../ui/use-center-drawer-navigation.js'
import { ProfileCard } from './ProfileCard.js'
import { ProfileDetailDrawer } from './ProfileDetailDrawer.js'
import { TemplateDetailDrawer } from './TemplateDetailDrawer.js'
import {
  buildProfileCategoryCounts,
  filterProfiles,
  type Profile,
  type ProfileCategoryTab,
} from './profile-center-model.js'
import { filterTemplates, templatesAtLimit } from './template-form-model.js'

const PROFILE_TABS: ReadonlyArray<ProfileCategoryTab> = ['all', 'system', 'custom']
const parseProfileCategoryTab = createCategoryTabParser(PROFILE_TABS)

export interface ProfileCenterProps {
  isSplit?: boolean
  inlineDrawer?: boolean
}

export function ProfileCenter({ isSplit = false, inlineDrawer = false }: ProfileCenterProps): React.JSX.Element {
  const { profiles } = useProfilesSlice()
  const templates = useTemplates()
  const modelDefaults = useModelDefaults()
  const { refreshAssets, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const nav = useCenterDrawerNavigation({
    kind: 'profiles',
    isSplit,
    items: profiles,
    createId: 'new',
    readSelectedId: (target) => (target.tab === 'templates' ? undefined : target.profileId),
    buildTarget: (profileId) => (profileId !== undefined ? { kind: 'profiles', profileId } : { kind: 'profiles' }),
  })
  const templateNav = useCenterDrawerNavigation({
    kind: 'profiles',
    isSplit,
    items: templates,
    createId: 'new',
    readSelectedId: (target) => (target.tab === 'templates' ? target.templateId : undefined),
    buildTarget: (templateId) =>
      templateId !== undefined
        ? { kind: 'profiles', tab: 'templates', templateId }
        : { kind: 'profiles', tab: 'templates' },
  })
  const centerTab: ProfilesCenterTab =
    nav.target?.tab === 'templates' || (nav.target?.templateId !== undefined && nav.target.templateId !== '')
      ? 'templates'
      : 'profiles'
  const isTemplatesTab = centerTab === 'templates'

  const categoryCounts = useMemo(() => buildProfileCategoryCounts(profiles), [profiles])
  const getCategoryLabel = useCallback(
    (key: ProfileCategoryTab) =>
      t(key === 'all' ? 'common.all' : key === 'system' ? 'common.builtIn' : 'profiles.tab.custom'),
    [t],
  )
  const filters = useCenterFilters({
    isSplit,
    queryKey: 'profiles-query',
    tabKey: 'profiles-category-tab',
    defaultTab: 'all',
    tabs: PROFILE_TABS,
    parseTab: parseProfileCategoryTab,
    counts: categoryCounts,
    getLabel: getCategoryLabel,
  })
  const [templateQuery, setTemplateQuery] = usePersistedState<string>('profiles-template-query', '', {
    tier: 'session',
    scopeKey: isSplit ? 'split' : 'primary',
    parse: parseSearchQuery,
  })

  const effectiveDefaultModelInfo = useMemo(
    () =>
      modelDefaults.defaultModel === undefined && modelDefaults.defaultThinkingLevel === undefined
        ? null
        : {
            defaultModel: modelDefaults.defaultModel ?? '',
            defaultThinkingLevel: modelDefaults.defaultThinkingLevel ?? '',
          },
    [modelDefaults.defaultModel, modelDefaults.defaultThinkingLevel],
  )

  const filteredProfiles = useMemo(
    () => filterProfiles(profiles, { query: filters.query, categoryTab: filters.activeTab }),
    [profiles, filters.query, filters.activeTab],
  )
  const filteredTemplates = useMemo(() => filterTemplates(templates, templateQuery), [templates, templateQuery])

  const notifyAndRefresh = (title: string, body: string) => {
    void refreshAssets()
    notify(pushNotice, 'info', title, body)
  }

  const templatesBody = isTemplatesTab ? (
    filteredTemplates.length > 0 ? (
      <List label={t('profiles.templates.listAria')}>
        {filteredTemplates.map((tpl) => {
          const parsed = parsePromptTemplate(tpl.prompt)
          const modelBadge = formatTemplateModelBadge(tpl, {
            session: t('composer.model.defaultModeLabel'),
            nextTurn: t('composer.model.nextTurnModeLabel'),
          })
          return (
            <ListRow
              key={tpl.id}
              leading={<HelmxIcon name={templateActionIcon(parsed.hasSlots, tpl.autoSend)} size={14} />}
              title={tpl.label}
              meta={<MonoId value={tpl.id} />}
              description={summarizeSingleLine(tpl.prompt)}
              trailing={
                parsed.hasSlots || tpl.autoSend === true || modelBadge !== undefined ? (
                  <span className="template-list-trailing shrink-0">
                    {!parsed.hasSlots && tpl.autoSend === true && (
                      <Badge tone="neutral">{t('profiles.templates.autoSendBadge')}</Badge>
                    )}
                    {modelBadge !== undefined && <Badge tone="neutral" className="mono">{modelBadge}</Badge>}
                    {parsed.hasSlots && (
                      <Badge tone="neutral">{t('profiles.templates.slotsBadge', { count: parsed.slots.length })}</Badge>
                    )}
                  </span>
                ) : undefined
              }
              selected={templateNav.selectedId === tpl.id}
              onSelect={() => templateNav.select(tpl.id)}
            />
          )
        })}
      </List>
    ) : (
      <EmptyState
        prominent
        icon={templateQuery ? 'search' : 'sliders'}
        title={t(templateQuery ? 'profiles.templates.emptySearchTitle' : 'profiles.templates.emptyTitle')}
        hint={t(templateQuery ? 'profiles.templates.emptySearchHint' : 'profiles.templates.emptyHint')}
        action={
          templateQuery ? (
            <Button size="sm" icon="rotate-ccw" onClick={() => setTemplateQuery('')}>
              {t('profiles.center.resetFilters')}
            </Button>
          ) : (
            <Button
              variant="primary"
              size="sm"
              icon="plus"
              disabled={templatesAtLimit(templates)}
              onClick={templateNav.openCreate}
            >
              {t('profiles.templates.newTemplate')}
            </Button>
          )
        }
      />
    )
  ) : undefined

  return (
    <ResourceCenter
      dataView="profile-center"
      className={isSplit ? 'is-split' : undefined}
      icon="bot"
      title={t('profiles.center.title')}
      toolbarLabel={t('profiles.center.viewsAria')}
      categoriesAriaLabel={t('profiles.center.filterLabel')}
      toolbarLeading={
        <CenterTabSwitch
          ariaLabel={t('profiles.center.viewsAria')}
          value={centerTab}
          onChange={(nextTab) => {
            if (nextTab !== centerTab) {
              nav.navigate(nextTab === 'templates' ? { kind: 'profiles', tab: 'templates' } : { kind: 'profiles' })
            }
          }}
          items={[
            { value: 'profiles', icon: 'bot', label: t('profiles.center.tabProfiles'), count: profiles.length },
            { value: 'templates', icon: 'sliders', label: t('profiles.center.tabTemplates'), count: templates.length },
          ]}
        />
      }
      actions={
        isTemplatesTab ? (
          <ToolbarAction
            variant="primary"
            icon="plus"
            disabled={templatesAtLimit(templates)}
            onClick={templateNav.openCreate}
            label={t('profiles.templates.newTemplate')}
          />
        ) : (
          <ToolbarAction
            variant="primary"
            icon="plus"
            onClick={nav.openCreate}
            label={t('profiles.center.newProfile')}
          />
        )
      }
      searchValue={isTemplatesTab ? templateQuery : filters.query}
      onSearchChange={isTemplatesTab ? setTemplateQuery : filters.setQuery}
      searchPlaceholder={t(
        isTemplatesTab ? 'profiles.templates.searchPlaceholder' : 'profiles.center.searchPlaceholder',
      )}
      searchAriaLabel={t(isTemplatesTab ? 'profiles.templates.searchLabel' : 'profiles.center.searchLabel')}
      clearSearchLabel={t('profiles.center.clearSearch')}
      activeCategory={isTemplatesTab ? undefined : filters.activeTab}
      onCategoryChange={isTemplatesTab ? undefined : filters.setActiveTab}
      categories={isTemplatesTab ? undefined : filters.pills}
      customBody={templatesBody}
      items={filteredProfiles}
      getItemKey={(p) => p.id}
      renderItem={(p) => (
        <ProfileCard
          profile={p}
          selected={nav.selectedId === p.id}
          defaultModelInfo={effectiveDefaultModelInfo}
          onSelect={() => nav.select(p.id)}
        />
      )}
      emptyTitle={t('profiles.center.emptyTitle')}
      emptyHint={t('profiles.center.emptyHint')}
      canResetFilters={filters.canReset}
      resetFiltersLabel={t('profiles.center.resetFilters')}
      onResetFilters={filters.reset}
      overlays={
        <>
          <ProfileDetailDrawer
            profile={nav.selectedItem}
            isNew={nav.isCreating}
            open={!isTemplatesTab && nav.isDrawerOpen}
            onClose={nav.close}
            inline={inlineDrawer}
            onSaved={(saved: Profile) => {
              notifyAndRefresh(
                t('profiles.notice.savedTitle'),
                t('profiles.notice.savedBody', { name: saved.name || saved.id }),
              )
              nav.select(saved.id)
            }}
            onDeleted={(deletedId: string) => {
              notifyAndRefresh(t('profiles.notice.deletedTitle'), t('profiles.notice.deletedBody', { id: deletedId }))
              nav.close()
            }}
          />
          <TemplateDetailDrawer
            template={templateNav.selectedItem}
            isNew={templateNav.isCreating}
            open={isTemplatesTab && templateNav.isDrawerOpen}
            onClose={templateNav.close}
            inline={inlineDrawer}
            onSaved={(saved: PromptTemplate) => {
              notifyAndRefresh(
                t('profiles.templates.notice.savedTitle'),
                t('profiles.templates.notice.savedBody', { label: saved.label }),
              )
              templateNav.select(saved.id)
            }}
            onDeleted={(deletedId: string) => {
              notifyAndRefresh(
                t('profiles.templates.notice.deletedTitle'),
                t('profiles.templates.notice.deletedBody', { id: deletedId }),
              )
              templateNav.close()
            }}
          />
        </>
      }
    />
  )
}
