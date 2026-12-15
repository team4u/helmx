import * as React from 'react'
import { useId } from 'react'
import {
  Button, CardGrid, EmptyState, Screen, ScreenToolbar, SearchBox, TabCount,
  Tabs, TabsList, TabsTrigger,
  type CardGridGap, type CardGridMinWidth, type HelmxIconName,
} from '@helmx/ui'
import type { ResourceCategoryPill } from './resource-center-model.js'

export interface ResourceCenterProps<TItem, TCategory extends string = string> {
  dataView: string
  className?: string
  icon: HelmxIconName
  title: React.ReactNode
  actions?: React.ReactNode
  banner?: React.ReactNode
  overlays?: React.ReactNode
  toolbarLabel: string
  categoriesAriaLabel?: string
  toolbarLeading?: React.ReactNode
  toolbarRight?: React.ReactNode
  searchValue?: string
  onSearchChange?: (next: string) => void
  searchPlaceholder?: string
  searchAriaLabel?: string
  clearSearchLabel?: string
  activeCategory?: TCategory
  onCategoryChange?: (next: TCategory) => void
  categories?: ReadonlyArray<ResourceCategoryPill<TCategory>>
  customBody?: React.ReactNode
  beforeGrid?: React.ReactNode
  items?: ReadonlyArray<TItem>
  getItemKey?: (item: TItem) => string
  renderItem?: (item: TItem) => React.ReactNode
  gridMinWidth?: CardGridMinWidth
  gridGap?: CardGridGap
  emptyTitle?: React.ReactNode
  emptyHint?: React.ReactNode
  emptyIcon?: HelmxIconName
  canResetFilters?: boolean
  resetFiltersLabel?: string
  onResetFilters?: () => void
  isTabPanel?: boolean
}

export function ResourceCenter<TItem, TCategory extends string = string>({
  dataView, className, icon, title, actions, banner, overlays, toolbarLabel, categoriesAriaLabel,
  toolbarLeading, toolbarRight, searchValue, onSearchChange, searchPlaceholder, searchAriaLabel,
  clearSearchLabel, activeCategory, onCategoryChange, categories, customBody, beforeGrid,
  items = [], getItemKey, renderItem, gridMinWidth = 'md', gridGap = 'md',
  emptyTitle, emptyHint, emptyIcon = 'search', canResetFilters = false, resetFiltersLabel,
  onResetFilters, isTabPanel = true,
}: ResourceCenterProps<TItem, TCategory>): React.JSX.Element {
  const panelId = useId()
  const hasCategories = Boolean(categories?.length) && activeCategory !== undefined && onCategoryChange !== undefined
  const showTabPanel = isTabPanel && hasCategories
  const searchNode = toolbarRight !== undefined
    ? toolbarRight
    : searchValue !== undefined && onSearchChange !== undefined
      ? (
          <SearchBox
            variant="toolbar" size="sm" value={searchValue} onChange={onSearchChange}
            placeholder={searchPlaceholder} ariaLabel={searchAriaLabel} clearLabel={clearSearchLabel}
          />
        )
      : undefined

  return (
    <Screen
      topbar dataView={dataView} className={className} icon={icon} title={title}
      bodyId={showTabPanel ? panelId : undefined} bodyRole={showTabPanel ? 'tabpanel' : undefined}
      actions={actions} banner={banner} overlays={overlays}
      toolbar={
        <ScreenToolbar label={toolbarLabel} actions={searchNode}>
          {toolbarLeading}
          {hasCategories ? (
            <Tabs value={activeCategory} onValueChange={(v) => onCategoryChange!(v as TCategory)} variant="pills" size="sm">
              <TabsList aria-label={categoriesAriaLabel ?? toolbarLabel}>
                {categories!.map((pill) => (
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
    >
      {customBody !== undefined ? customBody : (
        <>
          {beforeGrid}
          {items.length > 0 && getItemKey !== undefined && renderItem !== undefined ? (
            <CardGrid minWidth={gridMinWidth} gap={gridGap}>
              {items.map((item) => <React.Fragment key={getItemKey(item)}>{renderItem(item)}</React.Fragment>)}
            </CardGrid>
          ) : (
            <EmptyState
              prominent icon={emptyIcon} title={emptyTitle} hint={emptyHint} hintSubtle
              action={canResetFilters && onResetFilters !== undefined && resetFiltersLabel !== undefined
                ? <Button size="sm" icon="rotate-ccw" onClick={onResetFilters}>{resetFiltersLabel}</Button>
                : undefined}
            />
          )}
        </>
      )}
    </Screen>
  )
}
