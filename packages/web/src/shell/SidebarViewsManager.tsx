/**
 * Inline sidebar views manager rendered inside the Views context sidebar:
 * lets users pin/unpin plugin screens to/from the left Activity Rail, reorder
 * pinned entries via drag-and-drop or keyboard/touch up-down controls, and reset
 * back to plugin defaults.
 */
import { useState, type DragEvent as ReactDragEvent, type ReactNode } from 'react'
import {
  isSidebarViewsPreferenceCustomized,
  type SidebarViewsPreference,
} from '@helmx/protocol/browser'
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

  const handleTogglePin = (screenKey: string, nextPinned: boolean): void => {
    onChangePreference(toggleSidebarViewPinned(preference, entries, screenKey, nextPinned))
  }

  const handleMove = (screenKey: string, delta: -1 | 1): void => {
    onChangePreference(movePinnedSidebarViewBy(preference, entries, screenKey, delta))
  }

  const handleDragStart = (event: ReactDragEvent<HTMLDivElement>, screenKey: string): void => {
    setDraggingKey(screenKey)
    setDropIndicator(null)
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', screenKey)
    }
  }

  const handleDragOver = (event: ReactDragEvent<HTMLDivElement>, targetKey: string): void => {
    if (draggingKey === null || draggingKey === targetKey) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    const rect = event.currentTarget.getBoundingClientRect()
    const position: DropPosition = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
    setDropIndicator((prev) =>
      prev !== null && prev.key === targetKey && prev.position === position ? prev : { key: targetKey, position },
    )
  }

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>, targetKey: string): void => {
    event.preventDefault()
    const sourceKey = draggingKey ?? event.dataTransfer?.getData('text/plain') ?? null
    const indicator = dropIndicator
    setDraggingKey(null)
    setDropIndicator(null)
    if (sourceKey === null || sourceKey === targetKey) return
    const fromIndex = pinned.findIndex((entry) => entry.screenKey === sourceKey)
    const rawTargetIndex = pinned.findIndex((entry) => entry.screenKey === targetKey)
    if (fromIndex === -1 || rawTargetIndex === -1) return
    const position: DropPosition =
      indicator !== null && indicator.key === targetKey ? indicator.position : 'before'
    let toIndex = position === 'after' ? rawTargetIndex + 1 : rawTargetIndex
    if (fromIndex < toIndex) toIndex -= 1
    if (fromIndex === toIndex) return
    onChangePreference(reorderPinnedSidebarViews(preference, entries, fromIndex, toIndex))
  }

  const handleDragEnd = (): void => {
    setDraggingKey(null)
    setDropIndicator(null)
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
        <EmptyState
          compact
          title={t('shell.nav.noOpenableEntry')}
          hint={t('shell.nav.noViewsBody')}
        />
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
            {pinned.map((entry, index) => {
              const isDragging = draggingKey === entry.screenKey
              const dropPos = dropIndicator?.key === entry.screenKey ? dropIndicator.position : undefined
              return (
                <div
                  key={entry.screenKey}
                  className={`sidebar-views-manage-row${isDragging ? ' is-dragging' : ''}`}
                  data-screen-key={entry.screenKey}
                  data-drop-position={dropPos}
                  draggable={pinned.length > 1}
                  onDragStart={(event) => handleDragStart(event, entry.screenKey)}
                  onDragOver={(event) => handleDragOver(event, entry.screenKey)}
                  onDrop={(event) => handleDrop(event, entry.screenKey)}
                  onDragEnd={handleDragEnd}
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
                      disabled={index === 0}
                      onClick={() => handleMove(entry.screenKey, -1)}
                    />
                    <IconButton
                      variant="ghost"
                      size="xs"
                      icon="arrow-down"
                      label={t('shell.sidebar.viewsManageMoveDown', { label: entry.label })}
                      disabled={index === pinned.length - 1}
                      onClick={() => handleMove(entry.screenKey, 1)}
                    />
                    <Switch
                      checked
                      aria-label={t('shell.sidebar.viewsManageUnpin', { label: entry.label })}
                      onChange={(checked) => handleTogglePin(entry.screenKey, checked)}
                    />
                  </span>
                </div>
              )
            })}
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
              <div
                key={entry.screenKey}
                className="sidebar-views-manage-row"
                data-screen-key={entry.screenKey}
              >
                <HelmxIcon name={entry.icon} size={14} className="sidebar-views-manage-icon" />
                <span className="sidebar-views-manage-label" title={entry.label}>
                  {entry.label}
                </span>
                <span className="sidebar-views-manage-controls">
                  <Switch
                    checked={false}
                    aria-label={t('shell.sidebar.viewsManagePin', { label: entry.label })}
                    onChange={(checked) => handleTogglePin(entry.screenKey, checked)}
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
