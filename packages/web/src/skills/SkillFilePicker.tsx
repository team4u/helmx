/**
 * Grouped, searchable skill file picker popover for multi-directory or large
 * (> 8 files) skills inside SkillReaderView (both DetailDrawer and SkillPreviewModal).
 *
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import type * as React from 'react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  Button,
  EmptyState,
  HelmxIcon,
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverItem,
  PopoverTrigger,
  SearchBox,
  useListKeyboardNav,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  SKILL_MAIN_FILENAME,
  buildSkillFileGroups,
  skillFileGroupItemMeta,
  skillFileIconName,
  type SkillFileEntry,
} from './skill-reader-model.js'

export interface SkillFilePickerProps {
  skillId: string
  files: readonly SkillFileEntry[]
  activePath: string
  activeFile: SkillFileEntry | undefined
  inline?: boolean
  onSelectPath: (path: string) => void
}

export function SkillFilePicker({
  skillId,
  files,
  activePath,
  activeFile,
  inline = false,
  onSelectPath,
}: SkillFilePickerProps): React.JSX.Element {
  const { t } = useWebLocale()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const listId = useId()

  useEffect(() => {
    setOpen(false)
    setQuery('')
  }, [skillId])

  const grouped = useMemo(() => buildSkillFileGroups(files, query), [files, query])
  const trimmedQuery = query.trim()

  const flatIndexByPath = useMemo(() => {
    const map = new Map<string, number>()
    grouped.flatItems.forEach((item, index) => {
      map.set(item.path, index)
    })
    return map
  }, [grouped.flatItems])

  const initialIndex = useMemo(() => {
    if (grouped.flatItems.length === 0) return -1
    if (trimmedQuery !== '') return 0
    const selectedIdx = flatIndexByPath.get(activePath)
    return selectedIdx !== undefined ? selectedIdx : 0
  }, [grouped.flatItems.length, trimmedQuery, flatIndexByPath, activePath])

  const handleSelectEntry = (path: string): void => {
    onSelectPath(path)
    setOpen(false)
    setQuery('')
  }

  const nav = useListKeyboardNav({
    count: grouped.flatItems.length,
    initialIndex,
    loop: true,
    enabled: open,
    onSelect: (index) => {
      const picked = grouped.flatItems[index]
      if (picked !== undefined) {
        handleSelectEntry(picked.path)
      }
    },
  })

  useEffect(() => {
    if (!open) return
    nav.setActiveIndex(initialIndex)
  }, [open, trimmedQuery, initialIndex, nav.setActiveIndex])

  const handleOpenChange = (nextOpen: boolean): void => {
    setOpen(nextOpen)
    if (!nextOpen) {
      setQuery('')
    }
  }

  const handlePopoverKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (
      (event.key === 'Home' || event.key === 'End') &&
      typeof document !== 'undefined' &&
      document.activeElement === searchInputRef.current
    ) {
      return
    }
    nav.onKeyDown(event)
  }

  const activeDisplayPath = activeFile?.displayPath ?? SKILL_MAIN_FILENAME
  const activeOptionId = nav.activeIndex >= 0 ? `${listId}-opt-${nav.activeIndex}` : undefined

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          variant="secondary"
          size="sm"
          className="skill-file-picker-trigger w-full"
          aria-label={t('skills.drawer.chooseFile')}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={activeDisplayPath}
        >
          <HelmxIcon
            name={skillFileIconName(activePath)}
            size={13}
            className="skill-file-picker-trigger-icon shrink-0"
          />
          <span className="skill-file-picker-trigger-label flex-1 truncate text-sm mono">
            {activeFile?.fileName ?? SKILL_MAIN_FILENAME}
          </span>
          <HelmxIcon
            name="chevron-down"
            size={13}
            className="skill-file-picker-trigger-chevron shrink-0"
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        portalled={!inline}
        align="start"
        side="bottom"
        sideOffset={6}
        className="skill-file-picker-popover flex-col gap-1"
        onKeyDown={handlePopoverKeyDown}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          searchInputRef.current?.focus({ preventScroll: true })
        }}
        onEscapeKeyDown={(event) => {
          event.stopPropagation()
        }}
      >
        <div className="skill-file-picker-search shrink-0">
          <SearchBox
            size="sm"
            surface="subtle"
            clearOnEscape={false}
            inputRef={searchInputRef}
            value={query}
            onChange={setQuery}
            onCleared={() => searchInputRef.current?.focus({ preventScroll: true })}
            placeholder={t('skills.reader.searchFilesPlaceholder')}
            ariaLabel={t('skills.reader.searchFilesLabel')}
            clearLabel={t('skills.center.clearSearch')}
            inputRole="combobox"
            ariaAutocomplete="list"
            ariaControls={listId}
            ariaExpanded={open}
            ariaActiveDescendant={activeOptionId}
          />
        </div>
        <PopoverHeader
          divider
          title={t('skills.reader.filesHeader')}
          trailing={
            <span className="skill-file-picker-count text-xs tabular-nums">
              {trimmedQuery !== ''
                ? `${grouped.flatItems.length}/${files.length}`
                : String(files.length)}
            </span>
          }
        />
        <div
          id={listId}
          role="listbox"
          aria-label={t('skills.drawer.chooseFile')}
          className="skill-file-picker-list flex-col gap-1"
        >
          {grouped.groups.length === 0 ? (
            <EmptyState compact icon="search" title={t('skills.reader.noMatchingFiles')} />
          ) : (
            grouped.groups.map((group) => (
              <div
                key={group.key}
                role="group"
                aria-label={group.label}
                className="skill-file-picker-group flex-col"
                data-group-key={group.key}
              >
                <div className="skill-file-picker-group-header flex-row text-xs font-medium">
                  <HelmxIcon name={group.icon} size={12} className="skill-file-picker-group-icon shrink-0" />
                  <span className="skill-file-picker-group-label flex-1 truncate mono" title={group.label}>
                    {group.label}
                  </span>
                  <span className="skill-file-picker-group-count shrink-0 tabular-nums">{group.items.length}</span>
                </div>
                {group.items.map((item) => {
                  const flatIndex = flatIndexByPath.get(item.path) ?? -1
                  const selected = item.path === activePath
                  const active = flatIndex === nav.activeIndex
                  const subMeta = skillFileGroupItemMeta(item, group.key)
                  return (
                    <PopoverItem
                      key={item.path || '__main__'}
                      id={flatIndex >= 0 ? `${listId}-opt-${flatIndex}` : undefined}
                      ref={flatIndex >= 0 ? nav.getItemRef(flatIndex) : undefined}
                      role="option"
                      aria-selected={selected}
                      active={active}
                      selected={selected}
                      data-file-path={item.path}
                      className="skill-file-picker-item"
                      icon={skillFileIconName(item.path)}
                      meta={subMeta !== '' ? subMeta : undefined}
                      trailing={
                        selected ? (
                          <HelmxIcon name="check" size={13} className="skill-file-picker-check" />
                        ) : undefined
                      }
                      title={item.displayPath}
                      onMouseEnter={() => {
                        if (flatIndex >= 0) nav.setActiveIndex(flatIndex)
                      }}
                      onClick={() => handleSelectEntry(item.path)}
                    >
                      <span className="skill-file-picker-item-name truncate text-sm mono">{item.fileName}</span>
                    </PopoverItem>
                  )
                })}
              </div>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
