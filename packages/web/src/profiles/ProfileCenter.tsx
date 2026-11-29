import type * as React from 'react'
import { useId, useMemo, useState } from 'react'
import {
  Button,
  CardGrid,
  EmptyState,
  Screen,
  ScreenToolbar,
  SearchBox,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useModelDefaults, useProfilesSlice, useStoreActions } from '../lib/store-context.js'
import { CloseSplitButton, SplitToggleButton } from '../ui/SplitControls.js'
import { useCenterDrawerNavigation } from '../ui/use-center-drawer-navigation.js'
import { ProfileCard } from './ProfileCard.js'
import { ProfileDetailDrawer } from './ProfileDetailDrawer.js'
import type { Profile } from './profile-center-model.js'
import {
  buildProfileCategoryCounts,
  buildProfileCategoryTabs,
  filterProfiles,
  type ProfileCategoryTab,
} from './profile-center-model.js'

export interface ProfileCenterProps {
  isSplit?: boolean
  onCloseSplit?: () => void
  /** Render the detail drawer inline explicitly (for tests and unified SSR assertions). */
  inlineDrawer?: boolean
}

/**
 * Full-screen agent profile center (primary stage):
 * - top bar, search + category pills, responsive card grid, and 540px right
 *   slide-over ProfileDetailDrawer synced with URL hash;
 * - reads global default model from store (`useModelDefaults`) with zero redundant HTTP fetch.
 */
export function ProfileCenter({
  isSplit = false,
  onCloseSplit,
  inlineDrawer = false,
}: ProfileCenterProps): React.JSX.Element {
  const { profiles } = useProfilesSlice()
  const modelDefaults = useModelDefaults()
  const { refreshAssets, pushNotice } = useStoreActions()
  const nav = useCenterDrawerNavigation({
    kind: 'profiles',
    isSplit,
    onCloseSplit,
    items: profiles,
    createId: 'new',
    readSelectedId: (target) => target.profileId,
    buildTarget: (profileId) => (profileId !== undefined ? { kind: 'profiles', profileId } : { kind: 'profiles' }),
  })
  const { t } = useWebLocale()
  const [query, setQuery] = useState('')
  const [activeTab, setActiveTab] = useState<ProfileCategoryTab>('all')
  const panelId = useId()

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

  return (
    <Screen
      topbar
      dataView="profile-center"
      className={isSplit ? 'is-split' : undefined}
      icon="bot"
      title={t('profiles.center.title')}
      bodyId={panelId}
      bodyRole="tabpanel"
      actions={
        <Button variant="primary" size="sm" icon="plus" onClick={nav.openCreate}>
          <span className="pane-action-label">{t('profiles.center.newProfile')}</span>
        </Button>
      }
      topbarEnd={
        isSplit ? (
          <CloseSplitButton onCloseSplit={onCloseSplit} />
        ) : (
          <SplitToggleButton isSplitActive={nav.isSplitActive} onToggleSplit={nav.toggleSplit} />
        )
      }
      toolbar={
        <ScreenToolbar
          label={t('profiles.center.filterLabel')}
          actions={
            <SearchBox
              variant="toolbar"
              size="sm"
              value={query}
              onChange={setQuery}
              placeholder={t('profiles.center.searchPlaceholder')}
              ariaLabel={t('profiles.center.searchLabel')}
              clearLabel={t('profiles.center.clearSearch')}
            />
          }
        >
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
        </ScreenToolbar>
      }
      overlays={
        <ProfileDetailDrawer
          profile={nav.selectedItem}
          isNew={nav.isCreating}
          open={nav.isDrawerOpen}
          onClose={nav.close}
          inline={inlineDrawer}
          onSaved={handleProfileSaved}
          onDeleted={handleProfileDeleted}
        />
      }
    >
      {filteredProfiles.length > 0 ? (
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
