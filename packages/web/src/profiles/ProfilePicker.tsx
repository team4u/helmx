import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { EmptyState, HelmxIcon, Kbd, PopoverContent, PopoverHeader, PopoverItem, SearchBox, scrollListItemIntoView, useListHoverGuard } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isImeComposing } from '../lib/ime.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import { RemoteNodeTag } from '../shell/SidebarPrimitives.js'
import {
  filterStandbyProfileOptions,
  formatStandbyProfileMeta,
  initialStandbyProfileActiveIndex,
  isCoarseTouchViewport,
  stepStandbyProfileIndex,
  type StandbyProfileOption,
} from '../conversation/conversation-stores.js'

interface ProfilePickerProps {
  open: boolean
  label: string
  options: ReadonlyArray<StandbyProfileOption>
  profileId?: string
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
  className?: string
  onSelectProfile: (profileId: string) => void
  onReturnFocus: (picked: boolean) => boolean
}

export function ProfilePicker({
  open, label, options, profileId, align = 'center', sideOffset = 8, className = '', onSelectProfile, onReturnFocus,
}: ProfilePickerProps) {
  const { t } = useWebLocale()
  const isMobile = useIsMobileViewport()
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const flagsRef = useRef({ outside: false, picked: false })

  const filtered = useMemo(() => (open ? filterStandbyProfileOptions(options, query) : []), [open, options, query])
  const filteredKeys = useMemo(() => filtered.map((o) => o.profileId).join('\0'), [filtered])
  const latestFilteredRef = useRef(filtered)
  latestFilteredRef.current = filtered
  const skipNextScrollRef = useRef(false)
  const hoverGuard = useListHoverGuard()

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

  const handlePick = (nextId: string): void => {
    flagsRef.current.picked = true
    onSelectProfile(nextId)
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
    <PopoverContent
      portalled
      side="bottom"
      align={align}
      sideOffset={sideOffset}
      className={`profile-picker-popover ${className}`}
      aria-label={label}
      onKeyDown={handleKeyDown}
      onOpenAutoFocus={(e) => {
        e.preventDefault()
        if (!isMobile && !isCoarseTouchViewport()) searchInputRef.current?.focus({ preventScroll: true })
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
      <div className="composer-model-search-bar">
        <SearchBox size="sm" surface="subtle" clearable={false} clearOnEscape={false} className="composer-model-search-input" inputRef={searchInputRef} ariaLabel={t('composer.standby.searchProfilesAria')} placeholder={t('composer.standby.searchProfilesPlaceholder')} value={query} onChange={setQuery} />
      </div>
      <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{t('composer.kbd.navConfirm')}</Kbd>}>
        <span>{label}</span>
      </PopoverHeader>
      <div ref={listRef} tabIndex={-1} role="listbox" aria-label={label} className="agent-standby-profile-list">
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
  )
}
