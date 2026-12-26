import { useState, type DragEvent as ReactDragEvent, type ReactNode } from 'react'
import { isSidebarViewsPreferenceCustomized, type SidebarViewsPreference } from '@helmx/protocol/browser'
import { Button, EmptyState, HelmxIcon, IconButton, Switch, Tooltip } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  movePinnedSidebarViewBy,
  partitionSidebarViewEntries,
  reorderPinnedSidebarViews,
  toggleSidebarViewPinned,
  type CanonicalSidebarScreenEntry,
} from './rail-views-preference.js'

export interface SidebarViewsManagerProps {
  entries: ReadonlyArray<CanonicalSidebarScreenEntry>
  preference: SidebarViewsPreference
  onChangePreference: (next: SidebarViewsPreference) => void
  onResetPreference: () => void
  onDone: () => void
}

type DropPosition = 'before' | 'after'

export function SidebarViewsManager({
  entries,
  preference,
  onChangePreference,
  onResetPreference,
  onDone,
}: SidebarViewsManagerProps): ReactNode {
  const { t } = useWebLocale()
  const { pinned, unpinned } = partitionSidebarViewEntries(entries, preference)
  const customized = isSidebarViewsPreferenceCustomized(preference)
  const [draggingKey, setDraggingKey] = useState<string | null>(null)
  const [dropIndicator, setDropIndicator] = useState<{ key: string; position: DropPosition } | null>(null)

  const togglePin = (key: string, next: boolean) => onChangePreference(toggleSidebarViewPinned(preference, entries, key, next))
  const move = (key: string, delta: -1 | 1) => onChangePreference(movePinnedSidebarViewBy(preference, entries, key, delta))
  const clearDrag = () => {
    setDraggingKey(null)
    setDropIndicator(null)
  }

  const onDragStart = (e: ReactDragEvent<HTMLDivElement>, key: string) => {
    setDraggingKey(key)
    setDropIndicator(null)
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', key)
    }
  }

  const onDragOver = (e: ReactDragEvent<HTMLDivElement>, targetKey: string) => {
    if (draggingKey === null || draggingKey === targetKey) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
    const rect = e.currentTarget.getBoundingClientRect()
    const position: DropPosition = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
    setDropIndicator((prev) => (prev?.key === targetKey && prev.position === position ? prev : { key: targetKey, position }))
  }

  const onDrop = (e: ReactDragEvent<HTMLDivElement>, targetKey: string) => {
    e.preventDefault()
    const sourceKey = draggingKey ?? e.dataTransfer?.getData('text/plain') ?? null
    const indicator = dropIndicator
    clearDrag()
    if (sourceKey === null || sourceKey === targetKey) return
    const fromIndex = pinned.findIndex((x) => x.screenKey === sourceKey)
    const rawTo = pinned.findIndex((x) => x.screenKey === targetKey)
    if (fromIndex === -1 || rawTo === -1) return
    let toIndex = (indicator?.key === targetKey ? indicator.position : 'before') === 'after' ? rawTo + 1 : rawTo
    if (fromIndex < toIndex) toIndex -= 1
    if (fromIndex !== toIndex) onChangePreference(reorderPinnedSidebarViews(preference, entries, fromIndex, toIndex))
  }

  const renderSection = (isPinned: boolean) => {
    const items = isPinned ? pinned : unpinned
    return (
      <div className="sidebar-views-manager-section" data-section={isPinned ? 'pinned' : 'unpinned'}>
        <div className="sidebar-views-manager-section-label">
          <span>{t(isPinned ? 'shell.sidebar.viewsManagePinnedSection' : 'shell.sidebar.viewsManageUnpinnedSection')}</span>
          <span className="tabular-nums">{items.length}</span>
        </div>
        {items.length === 0 ? (
          <div className="sidebar-views-manager-empty">
            {t(isPinned ? 'shell.sidebar.viewsManageNonePinnedHint' : 'shell.sidebar.viewsManageAllPinnedHint')}
          </div>
        ) : (
          <div className="sidebar-views-manager-list">
            {items.map(({ screenKey, icon, label }, idx) => (
              <div
                key={screenKey}
                className={`sidebar-views-manage-row${isPinned && draggingKey === screenKey ? ' is-dragging' : ''}`}
                data-screen-key={screenKey}
                data-drop-position={isPinned && dropIndicator?.key === screenKey ? dropIndicator.position : undefined}
                draggable={isPinned ? items.length > 1 : undefined}
                onDragStart={isPinned ? (e) => onDragStart(e, screenKey) : undefined}
                onDragOver={isPinned ? (e) => onDragOver(e, screenKey) : undefined}
                onDrop={isPinned ? (e) => onDrop(e, screenKey) : undefined}
                onDragEnd={isPinned ? clearDrag : undefined}
              >
                {isPinned && <span className="sidebar-views-manage-grip" aria-hidden="true">
                  <HelmxIcon name="grip-vertical" size={12} />
                </span>}
                <HelmxIcon name={icon} size={14} className="sidebar-views-manage-icon" />
                <span className="sidebar-views-manage-label" title={label}>{label}</span>
                <span className="sidebar-views-manage-controls">
                  {isPinned && ([-1, 1] as const).map((delta) => (
                    <IconButton
                      key={delta}
                      variant="ghost"
                      size="xs"
                      icon={delta < 0 ? 'arrow-up' : 'arrow-down'}
                      label={t(delta < 0 ? 'shell.sidebar.viewsManageMoveUp' : 'shell.sidebar.viewsManageMoveDown', { label })}
                      disabled={!items[idx + delta]}
                      onClick={() => move(screenKey, delta)}
                    />
                  ))}
                  <Switch
                    checked={isPinned}
                    aria-label={t(isPinned ? 'shell.sidebar.viewsManageUnpin' : 'shell.sidebar.viewsManagePin', { label })}
                    onChange={(checked) => togglePin(screenKey, checked)}
                  />
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="sidebar-group sidebar-views-manager" data-testid={entries.length ? 'sidebar-views-manager' : undefined}>
      <div className="sidebar-views-manager-bar">
        <span className="sidebar-group-header">{t('shell.sidebar.viewsManageOpen')}</span>
        <div className="sidebar-views-manager-actions">
          {entries.length > 0 && customized && (
            <Tooltip content={t('shell.sidebar.viewsManageReset')} side="bottom">
              <Button variant="inline" size="xs" onClick={onResetPreference}>
                {t('shell.sidebar.viewsManageReset')}
              </Button>
            </Tooltip>
          )}
          <Button variant="secondary" size="xs" onClick={onDone}>
            {t('shell.sidebar.viewsManageDone')}
          </Button>
        </div>
      </div>

      {entries.length ? <>{renderSection(true)}{renderSection(false)}</> : (
        <EmptyState compact title={t('shell.nav.noOpenableEntry')} hint={t('shell.nav.noViewsBody')} />
      )}
    </div>
  )
}
