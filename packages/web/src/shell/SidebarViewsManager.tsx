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

  if (entries.length === 0) {
    return (
      <div className="sidebar-group sidebar-views-manager">
        <div className="sidebar-views-manager-bar">
          <span className="sidebar-group-header">{t('shell.sidebar.viewsManageOpen')}</span>
          <div className="sidebar-views-manager-actions">
            <Button variant="secondary" size="xs" onClick={onDone}>
              {t('shell.sidebar.viewsManageDone')}
            </Button>
          </div>
        </div>
        <EmptyState compact title={t('shell.nav.noOpenableEntry')} hint={t('shell.nav.noViewsBody')} />
      </div>
    )
  }

  return (
    <div className="sidebar-group sidebar-views-manager" data-testid="sidebar-views-manager">
      <div className="sidebar-views-manager-bar">
        <span className="sidebar-group-header">{t('shell.sidebar.viewsManageOpen')}</span>
        <div className="sidebar-views-manager-actions">
          {customized && (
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

      <div className="sidebar-views-manager-section" data-section="pinned">
        <div className="sidebar-views-manager-section-label">
          <span>{t('shell.sidebar.viewsManagePinnedSection')}</span>
          <span className="tabular-nums">{pinned.length}</span>
        </div>
        {pinned.length === 0 ? (
          <div className="sidebar-views-manager-empty">{t('shell.sidebar.viewsManageNonePinnedHint')}</div>
        ) : (
          <div className="sidebar-views-manager-list">
            {pinned.map((entry, idx) => (
              <div
                key={entry.screenKey}
                className={`sidebar-views-manage-row${draggingKey === entry.screenKey ? ' is-dragging' : ''}`}
                data-screen-key={entry.screenKey}
                data-drop-position={dropIndicator?.key === entry.screenKey ? dropIndicator.position : undefined}
                draggable={pinned.length > 1}
                onDragStart={(e) => onDragStart(e, entry.screenKey)}
                onDragOver={(e) => onDragOver(e, entry.screenKey)}
                onDrop={(e) => onDrop(e, entry.screenKey)}
                onDragEnd={clearDrag}
              >
                <span className="sidebar-views-manage-grip" aria-hidden="true">
                  <HelmxIcon name="grip-vertical" size={12} />
                </span>
                <HelmxIcon name={entry.icon} size={14} className="sidebar-views-manage-icon" />
                <span className="sidebar-views-manage-label" title={entry.label}>
                  {entry.label}
                </span>
                <span className="sidebar-views-manage-controls">
                  <IconButton
                    variant="ghost"
                    size="xs"
                    icon="arrow-up"
                    label={t('shell.sidebar.viewsManageMoveUp', { label: entry.label })}
                    disabled={idx === 0}
                    onClick={() => move(entry.screenKey, -1)}
                  />
                  <IconButton
                    variant="ghost"
                    size="xs"
                    icon="arrow-down"
                    label={t('shell.sidebar.viewsManageMoveDown', { label: entry.label })}
                    disabled={idx === pinned.length - 1}
                    onClick={() => move(entry.screenKey, 1)}
                  />
                  <Switch
                    checked
                    aria-label={t('shell.sidebar.viewsManageUnpin', { label: entry.label })}
                    onChange={(checked) => togglePin(entry.screenKey, checked)}
                  />
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="sidebar-views-manager-section" data-section="unpinned">
        <div className="sidebar-views-manager-section-label">
          <span>{t('shell.sidebar.viewsManageUnpinnedSection')}</span>
          <span className="tabular-nums">{unpinned.length}</span>
        </div>
        {unpinned.length === 0 ? (
          <div className="sidebar-views-manager-empty">{t('shell.sidebar.viewsManageAllPinnedHint')}</div>
        ) : (
          <div className="sidebar-views-manager-list">
            {unpinned.map((entry) => (
              <div key={entry.screenKey} className="sidebar-views-manage-row" data-screen-key={entry.screenKey}>
                <HelmxIcon name={entry.icon} size={14} className="sidebar-views-manage-icon" />
                <span className="sidebar-views-manage-label" title={entry.label}>
                  {entry.label}
                </span>
                <span className="sidebar-views-manage-controls">
                  <Switch
                    checked={false}
                    aria-label={t('shell.sidebar.viewsManagePin', { label: entry.label })}
                    onChange={(checked) => togglePin(entry.screenKey, checked)}
                  />
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
