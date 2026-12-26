import { HelmxIcon, ToggleChip, ToggleChipGroup } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'

interface Filter {
  value: string
  clear: () => void
}

export function SidebarFilterChips({ query, profile, onRemove }: {
  query: Filter
  profile?: Filter
  onRemove: () => void
}) {
  const { t } = useWebLocale()
  const chip = (name: string, { value, clear }: Filter) => {
    if (!value) return null
    const label = t('shell.overview.clearFilterChip', { name, value })
    return <ToggleChip size="xs" selected aria-label={label} title={label} onClick={() => { clear(); onRemove() }}>
      <span className="truncate">{value}</span><HelmxIcon name="x" size={11} />
    </ToggleChip>
  }
  return <ToggleChipGroup className="sidebar-filter-chips" label={t('shell.overview.activeFilters')}>
    {profile && chip(t('shell.overview.filterNameProfile'), profile)}
    {chip(t('shell.overview.searchPlaceholder'), query)}
  </ToggleChipGroup>
}
