/** Central standby-stage profile selector (Radix Popover). */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { EmptyState, HelmxIcon, Kbd, Popover, PopoverContent, PopoverHeader, PopoverItem, PopoverTrigger, SearchBox, scrollListItemIntoView, useListHoverGuard } from '@helmx/ui'
import { usePanelShortcut } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isImeComposing } from '../lib/ime.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import { formatModShiftShortcut } from '../shell/shortcuts-model.js'
import { RemoteNodeTag } from '../shell/SidebarPrimitives.js'
import {
  STANDBY_PROFILE_SEARCH_THRESHOLD,
  filterStandbyProfileOptions,
  formatStandbyProfileMeta,
  initialStandbyProfileActiveIndex,
  isCoarseTouchViewport,
  stepStandbyProfileIndex,
  type StandbyProfileOption,
} from './conversation-stores.js'

export interface StandbyProfilePickerProps {
  profileId: string
  label: string
  remoteNodeId: string | null
  options: ReadonlyArray<StandbyProfileOption>
  canSwitch: boolean
  panel: 'primary' | 'split'
  onSelectProfile: (nextProfileId: string, closePicker: () => void) => void
  onReturnFocus: (explicit?: boolean) => boolean
  onFallbackFocusComposer: () => void
}

export function StandbyProfilePicker({
  profileId,
  label,
  remoteNodeId,
  options,
  canSwitch,
  panel,
  onSelectProfile,
  onReturnFocus,
  onFallbackFocusComposer,
}: StandbyProfilePickerProps): ReactNode {
  const { t } = useWebLocale()
  const isMobile = useIsMobileViewport()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const flagsRef = useRef({ outside: false, picked: false })

  const showSearch = options.length > STANDBY_PROFILE_SEARCH_THRESHOLD
  const filtered = useMemo(() => (open ? filterStandbyProfileOptions(options, query) : []), [open, options, query])
  const filteredKeys = useMemo(() => filtered.map((o) => o.profileId).join('\0'), [filtered])
  const latestFilteredRef = useRef(filtered)
  latestFilteredRef.current = filtered
  const skipNextScrollRef = useRef(false)
  const hoverGuard = useListHoverGuard()

  useEffect(() => { if (!canSwitch) setOpen(false) }, [canSwitch])
  useEffect(() => {
    setQuery('')
    skipNextScrollRef.current = false
    if (open) flagsRef.current = { outside: false, picked: false }
    else hoverGuard.unlock()
  }, [open, hoverGuard])
  useEffect(() => {
    skipNextScrollRef.current = false
    hoverGuard.unlock()
    setActiveIndex(open ? initialStandbyProfileActiveIndex(latestFilteredRef.current, profileId, query) : -1)
  }, [open, query, filteredKeys, profileId, hoverGuard])
  useEffect(() => {
    if (skipNextScrollRef.current) { skipNextScrollRef.current = false; return }
    if (open && activeIndex >= 0) scrollListItemIntoView(itemRefs.current[activeIndex], listRef.current)
  }, [open, activeIndex])

  usePanelShortcut(rootRef, 'toggle-profile-picker', () => {
    if (!canSwitch) { setOpen(false); onFallbackFocusComposer(); return }
    setOpen((p) => !p)
  }, panel)

  const handlePick = (nextId: string): void => {
    flagsRef.current.picked = true
    if (nextId !== profileId) onSelectProfile(nextId, () => setOpen(false))
    else setOpen(false)
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (isImeComposing(e)) return
    const lockHoverForKeyboard = (): void => {
      hoverGuard.lock((target) => {
        if (!(target instanceof Node)) return
        const len = latestFilteredRef.current.length
        for (let i = 0; i < len; i += 1) {
          const el = itemRefs.current[i]
          if (el !== null && el !== undefined && el.isConnected && el.contains(target)) {
            skipNextScrollRef.current = true
            setActiveIndex(i)
            return
          }
        }
      })
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      skipNextScrollRef.current = false
      lockHoverForKeyboard()
      setActiveIndex((p) => stepStandbyProfileIndex(p, filtered.length, e.key === 'ArrowDown' ? 1 : -1))
    } else if ((e.key === 'Home' || e.key === 'End') && filtered.length > 0 && document.activeElement !== searchInputRef.current) {
      e.preventDefault()
      skipNextScrollRef.current = false
      lockHoverForKeyboard()
      setActiveIndex(e.key === 'Home' ? 0 : filtered.length - 1)
    } else if (e.key === 'Enter') {
      const chosen = filtered[activeIndex] ?? (filtered.length === 1 ? filtered[0] : undefined)
      if (chosen) { e.preventDefault(); e.stopPropagation(); handlePick(chosen.profileId) }
    }
  }

  return (
    <div ref={rootRef} className="agent-standby-profile-picker">
      {!canSwitch ? (
        <span className="agent-standby-profile-static">
          <HelmxIcon name="bot" size={16} className="agent-standby-profile-icon" />
          <span className="agent-standby-intro-name">{label}</span>
          {remoteNodeId !== null ? <RemoteNodeTag nodeId={remoteNodeId} /> : null}
        </span>
      ) : (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="agent-standby-profile-trigger"
              aria-label={t('composer.standby.switchProfileAria', { name: label })}
              title={t('composer.standby.switchProfileTitleWithShortcut', { shortcut: formatModShiftShortcut('O') })}
              aria-haspopup="dialog"
              aria-expanded={open}
            >
              <HelmxIcon name="bot" size={15} className="agent-standby-profile-icon" />
              <span className="agent-standby-profile-trigger-label">{label}</span>
              {remoteNodeId !== null ? <RemoteNodeTag nodeId={remoteNodeId} /> : null}
              <HelmxIcon name="chevron-down" size={13} className="agent-standby-profile-trigger-chevron" />
            </button>
          </PopoverTrigger>
          <PopoverContent
            portalled
            side="bottom"
            align="center"
            sideOffset={8}
            className="composer-popover agent-standby-profile-popover"
            onKeyDown={handleKeyDown}
            onOpenAutoFocus={(e) => {
              e.preventDefault()
              if (showSearch && !isMobile && !isCoarseTouchViewport()) searchInputRef.current?.focus({ preventScroll: true })
              else listRef.current?.focus({ preventScroll: true })
            }}
            onInteractOutside={() => { flagsRef.current.outside = true }}
            onEscapeKeyDown={(e) => { e.stopPropagation() }}
            onCloseAutoFocus={(e) => {
              const { outside, picked } = flagsRef.current
              flagsRef.current = { outside: false, picked: false }
              if (!outside && onReturnFocus(picked)) e.preventDefault()
            }}
          >
            {showSearch ? (
              <div className="composer-model-search-bar">
                <SearchBox size="sm" surface="subtle" clearable={false} clearOnEscape={false} className="composer-model-search-input" inputRef={searchInputRef} ariaLabel={t('composer.standby.searchProfilesAria')} placeholder={t('composer.standby.searchProfilesPlaceholder')} value={query} onChange={setQuery} />
              </div>
            ) : null}
            <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{t('composer.kbd.navConfirm')}</Kbd>}>
              <span>{t('composer.standby.switchProfileHeader')}</span>
            </PopoverHeader>
            <div ref={listRef} tabIndex={-1} role="listbox" aria-label={t('composer.standby.switchProfileHeader')} className="agent-standby-profile-list">
              {filtered.length === 0 ? (
                <EmptyState compact title={t('composer.standby.noMatchingProfiles')} />
              ) : (
                filtered.map((opt, idx) => {
                  const selected = opt.profileId === profileId
                  const meta = formatStandbyProfileMeta(opt)
                  return (
                    <PopoverItem
                      key={opt.profileId}
                      ref={(node) => { itemRefs.current[idx] = node }}
                      role="option"
                      aria-selected={selected}
                      active={idx === activeIndex}
                      selected={selected}
                      data-profile-id={opt.profileId}
                      className="agent-standby-profile-item"
                      meta={meta !== '' ? <span title={meta}>{meta}</span> : undefined}
                      trailing={selected ? <HelmxIcon name="check" size={13} className="agent-standby-profile-item-check" /> : undefined}
                      onMouseEnter={(e) => {
                        if (!hoverGuard.allowHover(e)) return
                        skipNextScrollRef.current = true
                        setActiveIndex(idx)
                      }}
                      onFocus={() => setActiveIndex(idx)}
                      onClick={() => handlePick(opt.profileId)}
                    >
                      <span className="agent-standby-profile-item-head">
                        <HelmxIcon name="bot" size={13} className="agent-standby-profile-icon" />
                        <span className="agent-standby-profile-item-label">{opt.label}</span>
                        {opt.remoteNodeId !== null ? <RemoteNodeTag nodeId={opt.remoteNodeId} /> : null}
                      </span>
                    </PopoverItem>
                  )
                })
              )}
            </div>
          </PopoverContent>
        </Popover>
      )}
    </div>
  )
}
