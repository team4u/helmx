import type * as React from 'react'
import { useMemo } from 'react'
import { parsePromptTemplate } from '@helmx/protocol/browser'
import { Badge, Button, CopyButton, EmptyState, HelmxIcon, List, ListRow, MonoId, useModelDisplay } from '@helmx/ui'
import { CenterTabSwitch, ToolbarAction } from '../centers/CenterPrimitives.js'
import { notify, useCenterFilters, useCenterSearch } from '../centers/center-hooks.js'
import { formatTemplateModelBadge, templateActionIcon } from '../conversation/prompt-templates-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { summarizeSingleLine } from '../lib/format.js'
import { useModelDefaults, useProfilesSlice, useStoreActions, useTemplates } from '../lib/store-context.js'
import type { ProfilesCenterTab } from '../lib/types.js'
import { ResourceCenter } from '../ui/ResourceCenter.js'
import { useCenterDialogNavigation } from '../ui/use-center-dialog-navigation.js'
import { ProfileCard } from './ProfileCard.js'
import { ProfileDetailDialog } from './ProfileDetailDialog.js'
import { TemplateDetailDialog } from './TemplateDetailDialog.js'
import { buildProfileCategoryCounts, filterProfiles } from './profile-center-model.js'
import { filterTemplates, templatesAtLimit } from './template-form-model.js'


export interface ProfileCenterProps { isSplit?: boolean; inlineDialog?: boolean }

export function ProfileCenter({ isSplit = false, inlineDialog = false }: ProfileCenterProps): React.JSX.Element {
  const { profiles } = useProfilesSlice()
  const templates = useTemplates()
  const displayModel = useModelDisplay()
  const modelDefaults = useModelDefaults()
  const { refreshAssets, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const nav = useCenterDialogNavigation({
    kind: 'profiles', isSplit, items: profiles, createId: 'new',
    readSelectedId: (target) => (target.tab === 'templates' ? undefined : target.profileId),
    buildTarget: (profileId) => (profileId !== undefined ? { kind: 'profiles', profileId } : { kind: 'profiles' }),
  })
  const templateNav = useCenterDialogNavigation({
    kind: 'profiles', isSplit, items: templates, createId: 'new',
    readSelectedId: (target) => (target.tab === 'templates' ? target.templateId : undefined),
    buildTarget: (templateId) => templateId !== undefined ? { kind: 'profiles', tab: 'templates', templateId } : { kind: 'profiles', tab: 'templates' },
  })
  const centerTab: ProfilesCenterTab = nav.target?.tab === 'templates' || Boolean(nav.target?.templateId) ? 'templates' : 'profiles'
  const isTemplatesTab = centerTab === 'templates'

  const categoryCounts = useMemo(() => buildProfileCategoryCounts(profiles), [profiles])
  const filters = useCenterFilters(isSplit, 'profiles', 'category-tab', categoryCounts,
    (key) => t(key === 'all' ? 'common.all' : key === 'system' ? 'common.builtIn' : 'profiles.tab.custom'))
  const templateSearch = useCenterSearch('profiles-template', isSplit)
  const { searchValue: templateQuery } = templateSearch

  const effectiveDefaultModelInfo = useMemo(
    () => modelDefaults.defaultModel === undefined && modelDefaults.defaultThinkingLevel === undefined ? null
      : { defaultModel: modelDefaults.defaultModel ?? '', defaultThinkingLevel: modelDefaults.defaultThinkingLevel ?? '' },
    [modelDefaults.defaultModel, modelDefaults.defaultThinkingLevel],
  )
  const filteredProfiles = useMemo(() => filterProfiles(profiles, {
    ...filters, displayModel, defaultModel: modelDefaults.defaultModel,
  }), [profiles, filters.query, filters.categoryTab, displayModel, modelDefaults.defaultModel])
  const filteredTemplates = useMemo(() => filterTemplates(templates, templateQuery, displayModel), [templates, templateQuery, displayModel])
  const editorEvents = (navigation: Pick<typeof nav, 'close' | 'select'>, message: 'profiles.notice.deleted' | 'profiles.templates.notice.deleted') => ({
    onSaved: ({ id }: { id: string }) => { void refreshAssets?.(); navigation.select(id) },
    onDeleted: (id: string) => {
      void refreshAssets()
      notify(pushNotice, 'success', t(message, { id }))
      navigation.close()
    },
  })

  const templatesBody = isTemplatesTab ? (
    filteredTemplates.length > 0 ? (
      <List label={t('profiles.templates.listAria')}>
        {filteredTemplates.map((tpl) => {
          const parsed = parsePromptTemplate(tpl.prompt)
          const modelBadge = formatTemplateModelBadge(tpl, { session: t('composer.model.defaultModeLabel'), nextTurn: t('composer.model.nextTurnModeLabel') }, displayModel)
          return (
            <ListRow
              key={tpl.id} leading={<HelmxIcon name={templateActionIcon(parsed.hasSlots, tpl.autoSend)} size={14} />}
              title={tpl.label} meta={<MonoId value={tpl.id} copyable={false} />} description={summarizeSingleLine(tpl.prompt)}
              actions={<CopyButton text={tpl.id} className="btn btn-ghost btn-icon-xs" />}
              trailing={parsed.hasSlots || tpl.autoSend === true || modelBadge !== undefined ? (
                <span className="template-list-trailing shrink-0">
                  {!parsed.hasSlots && tpl.autoSend === true && <Badge tone="neutral">{t('profiles.templates.autoSendBadge')}</Badge>}
                  {modelBadge !== undefined && <Badge tone="neutral" className="mono" title={displayModel(tpl.model).title || undefined}>{modelBadge}</Badge>}
                  {parsed.hasSlots && <Badge tone="neutral">{t('profiles.templates.slotsBadge', { count: parsed.slots.length })}</Badge>}
                </span>
              ) : undefined}
              {...templateNav.card(tpl)}
            />
          )
        })}
      </List>
    ) : (
      <EmptyState
        prominent icon={templateQuery ? 'search' : 'sliders'}
        title={t(templateQuery ? 'profiles.templates.emptySearchTitle' : 'profiles.templates.emptyTitle')}
        hint={t(templateQuery ? 'profiles.templates.emptySearchHint' : 'profiles.templates.emptyHint')}
        action={templateQuery
          ? <Button size="sm" icon="rotate-ccw" onClick={() => templateSearch.onSearchChange('')}>{t('common.resetFilters')}</Button>
          : <Button variant="primary" size="sm" icon="plus" disabled={templatesAtLimit(templates)} onClick={templateNav.openCreate}>{t('profiles.templates.newTemplate')}</Button>}
      />
    )
  ) : undefined

  return (
    <ResourceCenter
      dataView="profile-center" className={isSplit ? 'is-split' : undefined} icon="bot" title={t('profiles.center.title')}
      toolbarLabel={t('profiles.center.viewsAria')} categoriesAriaLabel={t('profiles.center.filterLabel')}
      toolbarLeading={
        <CenterTabSwitch
          ariaLabel={t('profiles.center.viewsAria')} value={centerTab}
          onChange={(nextTab) => { if (nextTab !== centerTab) nav.navigate(nextTab === 'templates' ? { kind: 'profiles', tab: 'templates' } : { kind: 'profiles' }) }}
          items={[
            { value: 'profiles', icon: 'bot', label: t('profiles.center.tabProfiles'), count: profiles.length },
            { value: 'templates', icon: 'sliders', label: t('profiles.center.tabTemplates'), count: templates.length },
          ]}
        />
      }
      actions={isTemplatesTab
        ? <ToolbarAction variant="primary" icon="plus" disabled={templatesAtLimit(templates)} onClick={templateNav.openCreate} label={t('profiles.templates.newTemplate')} />
        : <ToolbarAction variant="primary" icon="plus" onClick={nav.openCreate} label={t('profiles.center.newProfile')} />}
      {...(isTemplatesTab ? templateSearch : filters.resourceProps)}
      searchPlaceholder={t(isTemplatesTab ? 'profiles.templates.searchPlaceholder' : 'profiles.center.searchPlaceholder')}
      searchAriaLabel={t(isTemplatesTab ? 'profiles.templates.searchLabel' : 'profiles.center.searchLabel')}
      clearSearchLabel={t('common.clearSearch')}
      customBody={templatesBody} items={filteredProfiles} getItemKey={(p) => p.id}
      renderItem={(p) => <ProfileCard profile={p} defaultModelInfo={effectiveDefaultModelInfo} {...nav.card(p)} />}
      emptyTitle={t('profiles.center.emptyTitle')} emptyHint={t('profiles.center.emptyHint')}
      resetFiltersLabel={t('common.resetFilters')}
      overlays={
        <>
          <ProfileDetailDialog
            profile={nav.selectedItem} isNew={nav.isCreating} open={!isTemplatesTab && nav.isDialogOpen} onClose={nav.close} inline={inlineDialog}
            {...editorEvents(nav, 'profiles.notice.deleted')}
          />
          <TemplateDetailDialog
            template={templateNav.selectedItem} isNew={templateNav.isCreating} open={isTemplatesTab && templateNav.isDialogOpen} onClose={templateNav.close} inline={inlineDialog}
            {...editorEvents(templateNav, 'profiles.templates.notice.deleted')}
          />
        </>
      }
    />
  )
}
