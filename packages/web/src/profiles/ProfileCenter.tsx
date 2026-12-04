import type * as React from 'react'
import { useId, useMemo } from 'react'
import type { PromptTemplate } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  CardGrid,
  EmptyState,
  HelmxIcon,
  List,
  ListRow,
  MonoId,
  Screen,
  ScreenToolbar,
  SearchBox,
  SegmentedControl,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
  usePersistedState,
} from '@helmx/ui'
import { formatTemplateModelBadge } from '../conversation/prompt-templates-model.js'
import { parsePromptTemplate } from '../conversation/template-slots-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { summarizeSingleLine } from '../lib/format.js'
import { useModelDefaults, useProfilesSlice, useStoreActions, useTemplates } from '../lib/store-context.js'
import type { ProfilesCenterTab } from '../lib/types.js'
import { useCenterDrawerNavigation } from '../ui/use-center-drawer-navigation.js'
import { ProfileCard } from './ProfileCard.js'
import { ProfileDetailDrawer } from './ProfileDetailDrawer.js'
import { TemplateDetailDrawer } from './TemplateDetailDrawer.js'
import type { Profile } from './profile-center-model.js'
import {
  buildProfileCategoryCounts,
  buildProfileCategoryTabs,
  filterProfiles,
  type ProfileCategoryTab,
} from './profile-center-model.js'
import { filterTemplates, templatesAtLimit } from './template-form-model.js'

const PROFILE_CATEGORY_TABS: ReadonlySet<ProfileCategoryTab> = new Set(['all', 'system', 'custom'])

function parseProfileCategoryTab(raw: unknown): ProfileCategoryTab | undefined {
  return typeof raw === 'string' && PROFILE_CATEGORY_TABS.has(raw as ProfileCategoryTab)
    ? (raw as ProfileCategoryTab)
    : undefined
}

function parseSearchQuery(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw : undefined
}

export interface ProfileCenterProps {
  isSplit?: boolean
  /** Render the detail drawer inline explicitly (for tests and unified SSR assertions). */
  inlineDrawer?: boolean
}

/**
 * Full-screen agent profile & global prompt template center (primary stage):
 * - top bar, Profiles | Global Templates segmented switch, search + category pills,
 *   responsive profile card grid / global templates list, and 540px right slide-over
 *   drawers synced with URL hash;
 * - reads global default model from store (`useModelDefaults`) with zero redundant HTTP fetch.
 */
export function ProfileCenter({
  isSplit = false,
  inlineDrawer = false,
}: ProfileCenterProps): React.JSX.Element {
  const { profiles } = useProfilesSlice()
  const templates = useTemplates()
  const modelDefaults = useModelDefaults()
  const { refreshAssets, pushNotice } = useStoreActions()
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
  const { t } = useWebLocale()
  const scopeKey = isSplit ? 'split' : 'primary'
  const [query, setQuery] = usePersistedState<string>('profiles-query', '', {
    tier: 'session',
    scopeKey,
    parse: parseSearchQuery,
  })
  const [templateQuery, setTemplateQuery] = usePersistedState<string>('profiles-template-query', '', {
    tier: 'session',
    scopeKey,
    parse: parseSearchQuery,
  })
  const [activeTab, setActiveTab] = usePersistedState<ProfileCategoryTab>('profiles-category-tab', 'all', {
    tier: 'local',
    scopeKey,
    parse: parseProfileCategoryTab,
  })
  const panelId = useId()

  const handleCenterTabChange = (nextTab: string) => {
    if (nextTab === centerTab) return
    nav.navigate(nextTab === 'templates' ? { kind: 'profiles', tab: 'templates' } : { kind: 'profiles' })
  }

  const effectiveDefaultModelInfo = useMemo(() => {
    if (modelDefaults.defaultModel === undefined && modelDefaults.defaultThinkingLevel === undefined) {
      return null
    }
    return {
      defaultModel: modelDefaults.defaultModel ?? '',
      defaultThinkingLevel: modelDefaults.defaultThinkingLevel ?? '',
    }
  }, [modelDefaults.defaultModel, modelDefaults.defaultThinkingLevel])

  const categoryTabs = useMemo(() => buildProfileCategoryTabs(t), [t])
  const effectiveTab: ProfileCategoryTab = categoryTabs.some((tab) => tab.key === activeTab)
    ? activeTab
    : 'all'

  const categoryCounts = useMemo(() => buildProfileCategoryCounts(profiles), [profiles])
  const pills = useMemo(
    () => categoryTabs.map((tab) => ({ key: tab.key, label: tab.label, count: categoryCounts[tab.key] ?? 0 })),
    [categoryTabs, categoryCounts],
  )

  const filteredProfiles = useMemo(
    () => filterProfiles(profiles, { query, categoryTab: effectiveTab }),
    [profiles, query, effectiveTab],
  )

  const filteredTemplates = useMemo(
    () => filterTemplates(templates, templateQuery),
    [templates, templateQuery],
  )

  const handleProfileSaved = (saved: Profile) => {
    void refreshAssets()
    pushNotice({
      type: 'notification',
      level: 'info',
      title: t('profiles.notice.savedTitle'),
      body: t('profiles.notice.savedBody', { name: saved.name || saved.id }),
    })
    nav.select(saved.id)
  }

  const handleProfileDeleted = (deletedId: string) => {
    void refreshAssets()
    pushNotice({
      type: 'notification',
      level: 'info',
      title: t('profiles.notice.deletedTitle'),
      body: t('profiles.notice.deletedBody', { id: deletedId }),
    })
    nav.close()
  }

  const handleTemplateSaved = (saved: PromptTemplate) => {
    void refreshAssets()
    pushNotice({
      type: 'notification',
      level: 'info',
      title: t('profiles.templates.notice.savedTitle'),
      body: t('profiles.templates.notice.savedBody', { label: saved.label }),
    })
    templateNav.select(saved.id)
  }

  const handleTemplateDeleted = (deletedId: string) => {
    void refreshAssets()
    pushNotice({
      type: 'notification',
      level: 'info',
      title: t('profiles.templates.notice.deletedTitle'),
      body: t('profiles.templates.notice.deletedBody', { id: deletedId }),
    })
    templateNav.close()
  }

  return (
    <Screen
      topbar
      dataView="profile-center"
      className={isSplit ? 'is-split' : undefined}
      icon="bot"
      title={t('profiles.center.title')}
      bodyId={centerTab === 'profiles' ? panelId : undefined}
      bodyRole={centerTab === 'profiles' ? 'tabpanel' : undefined}
      actions={
        centerTab === 'templates' ? (
          <Button
            variant="primary"
            size="sm"
            icon="plus"
            disabled={templatesAtLimit(templates)}
            onClick={templateNav.openCreate}
          >
            <span className="pane-action-label">{t('profiles.templates.newTemplate')}</span>
          </Button>
        ) : (
          <Button variant="primary" size="sm" icon="plus" onClick={nav.openCreate}>
            <span className="pane-action-label">{t('profiles.center.newProfile')}</span>
          </Button>
        )
      }
      toolbar={
        <ScreenToolbar
          label={t('profiles.center.viewsAria')}
          actions={
            centerTab === 'templates' ? (
              <SearchBox
                variant="toolbar"
                size="sm"
                value={templateQuery}
                onChange={setTemplateQuery}
                placeholder={t('profiles.templates.searchPlaceholder')}
                ariaLabel={t('profiles.templates.searchLabel')}
                clearLabel={t('profiles.center.clearSearch')}
              />
            ) : (
              <SearchBox
                variant="toolbar"
                size="sm"
                value={query}
                onChange={setQuery}
                placeholder={t('profiles.center.searchPlaceholder')}
                ariaLabel={t('profiles.center.searchLabel')}
                clearLabel={t('profiles.center.clearSearch')}
              />
            )
          }
        >
          <SegmentedControl
            size="sm"
            aria-label={t('profiles.center.viewsAria')}
            value={centerTab}
            onValueChange={handleCenterTabChange}
            items={[
              {
                value: 'profiles',
                icon: <HelmxIcon name="bot" size={13} />,
                label: (
                  <>
                    <span>{t('profiles.center.tabProfiles')}</span>
                    <TabCount>{profiles.length}</TabCount>
                  </>
                ),
              },
              {
                value: 'templates',
                icon: <HelmxIcon name="sliders" size={13} />,
                label: (
                  <>
                    <span>{t('profiles.center.tabTemplates')}</span>
                    <TabCount>{templates.length}</TabCount>
                  </>
                ),
              },
            ]}
          />
          {centerTab === 'profiles' ? (
            <Tabs
              value={effectiveTab}
              onValueChange={(nextValue) => setActiveTab(nextValue as ProfileCategoryTab)}
              variant="pills"
              size="sm"
            >
              <TabsList aria-label={t('profiles.center.filterLabel')}>
                {pills.map((pill) => (
                  <TabsTrigger key={pill.key} value={pill.key} aria-controls={panelId}>
                    <span>{pill.label}</span>
                    <TabCount>{pill.count}</TabCount>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          ) : null}
        </ScreenToolbar>
      }
      overlays={
        <>
          <ProfileDetailDrawer
            profile={nav.selectedItem}
            isNew={nav.isCreating}
            open={centerTab === 'profiles' && nav.isDrawerOpen}
            onClose={nav.close}
            inline={inlineDrawer}
            onSaved={handleProfileSaved}
            onDeleted={handleProfileDeleted}
          />
          <TemplateDetailDrawer
            template={templateNav.selectedItem}
            isNew={templateNav.isCreating}
            open={centerTab === 'templates' && templateNav.isDrawerOpen}
            onClose={templateNav.close}
            inline={inlineDrawer}
            onSaved={handleTemplateSaved}
            onDeleted={handleTemplateDeleted}
          />
        </>
      }
    >
      {centerTab === 'templates' ? (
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
                  leading={
                    <HelmxIcon name={parsed.hasSlots ? 'sliders' : 'corner-down-right'} size={14} />
                  }
                  title={tpl.label}
                  meta={<MonoId value={tpl.id} />}
                  description={summarizeSingleLine(tpl.prompt)}
                  trailing={
                    parsed.hasSlots || modelBadge !== undefined ? (
                      <span className="template-list-trailing">
                        {modelBadge !== undefined ? (
                          <Badge tone="neutral" className="mono">
                            {modelBadge}
                          </Badge>
                        ) : null}
                        {parsed.hasSlots ? (
                          <Badge tone="neutral">
                            {t('profiles.templates.slotsBadge', { count: parsed.slots.length })}
                          </Badge>
                        ) : null}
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
            title={
              templateQuery
                ? t('profiles.templates.emptySearchTitle')
                : t('profiles.templates.emptyTitle')
            }
            hint={
              templateQuery
                ? t('profiles.templates.emptySearchHint')
                : t('profiles.templates.emptyHint')
            }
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
      ) : filteredProfiles.length > 0 ? (
        <CardGrid minWidth="md" gap="md">
          {filteredProfiles.map((p) => (
            <ProfileCard
              key={p.id}
              profile={p}
              selected={nav.selectedId === p.id}
              defaultModelInfo={effectiveDefaultModelInfo}
              onSelect={() => nav.select(p.id)}
            />
          ))}
        </CardGrid>
      ) : (
        <EmptyState
          prominent
          icon="search"
          title={t('profiles.center.emptyTitle')}
          hint={t('profiles.center.emptyHint')}
          action={
            Boolean(query) || effectiveTab !== 'all' ? (
              <Button
                size="sm"
                icon="rotate-ccw"
                onClick={() => {
                  setQuery('')
                  setActiveTab('all')
                }}
              >
                {t('profiles.center.resetFilters')}
              </Button>
            ) : undefined
          }
        />
      )}
    </Screen>
  )
}
