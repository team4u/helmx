import { HelmxIcon, IconButton, ToggleChip, ToggleChipGroup } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'

interface Filter {
  value: string
  clear: () => void
  edit?: () => void
}

export function SidebarFilterChips({ project, query, profile, onRemove }: {
  project: Filter
  query: Filter
  profile: Filter
  onRemove: () => void
}) {
  const { t } = useWebLocale()
  const chip = (name: string, { value, clear, edit }: Filter) => {
    if (!value) return null
    const label = t('shell.overview.clearFilterChip', { name, value })
    const remove = () => { clear(); onRemove() }
    if (edit) return <span className="sidebar-filter-chip-pair">
      <ToggleChip size="xs" selected title={value} onClick={edit}><span className="truncate">{value}</span></ToggleChip>
      <IconButton size="xs" icon="x" label={label} onClick={remove} />
    </span>
    return <ToggleChip size="xs" selected aria-label={label} title={label} onClick={remove}>
      <span className="truncate">{value}</span><HelmxIcon name="x" size={11} />
    </ToggleChip>
  }
  return <ToggleChipGroup className="sidebar-filter-chips" label={t('shell.overview.activeFilters')}>
    {chip(t('shell.sidebar.projectFilterName'), project)}
    {chip(t('shell.overview.filterNameProfile'), profile)}
    {chip(t('shell.overview.searchPlaceholder'), query)}
  </ToggleChipGroup>
}
