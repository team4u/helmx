/**
 * Searchable Radix `<Popover>` language picker for `<MarkdownEditor />` code blocks (Fast Refresh compliant).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { HelmxIcon } from '../icons.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { Popover, PopoverAnchor, PopoverContent, PopoverItem, PopoverPortal } from './Popover.js'
import { SearchBox } from './SearchBox.js'
import { isImeComposingEvent } from './primitive-helpers.js'
import { usePopoverOptions } from './roving-nav.js'
import { filterCodeBlockLanguages, MARKDOWN_EDITOR_COPY } from './markdown-editor/config.js'

export interface CodeLanguagePickerProps {
  open: boolean
  anchorEl: HTMLElement | null
  currentLanguage: string
  portalContainer?: HTMLElement | null
  onSelectLanguage: (language: string) => void
  onClose: () => void
}

export function CodeLanguagePicker({
  open, anchorEl, currentLanguage, portalContainer, onSelectLanguage, onClose,
}: CodeLanguagePickerProps): ReactNode {
  const t = useUiTranslator()

  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const virtualAnchorRef = useRef<HTMLElement | null>(anchorEl)
  virtualAnchorRef.current = anchorEl
  const lastAnchorRef = useRef<HTMLElement | null>(anchorEl)
  if (open && anchorEl !== null) lastAnchorRef.current = anchorEl
  const wasOpenRef = useRef(false)
  const shouldRestoreFocusRef = useRef(false)
  const [query, setQuery] = useState('')

  const restoreAnchorFocus = useCallback((): void => {
    const target = lastAnchorRef.current
    if (target !== null && target.isConnected) target.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    const wasOpen = wasOpenRef.current
    wasOpenRef.current = open
    if (!open) {
      setQuery('')
      if (wasOpen) {
        const active = typeof document !== 'undefined' ? document.activeElement : null
        const focusLost =
          shouldRestoreFocusRef.current || active === null || active === document.body || active === document.documentElement
        shouldRestoreFocusRef.current = false
        if (focusLost) restoreAnchorFocus()
      }
      return
    }
    shouldRestoreFocusRef.current = false
    const timer = setTimeout(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }, 0)
    return () => clearTimeout(timer)
  }, [open, restoreAnchorFocus])

  const { items, customCandidate } = useMemo(() => filterCodeBlockLanguages(query), [query])
  const totalCount = items.length + (customCandidate !== null ? 1 : 0)
  const normalizedCurrent = currentLanguage.trim().toLowerCase()

  const initialActiveIndex = useMemo(() => query.trim() ? 0 : Math.max(0, items.findIndex(item => item.value === normalizedCurrent)),
    [items, query, normalizedCurrent])
  const nav = usePopoverOptions(totalCount, open && totalCount > 0, index => {
    const language = items[index]?.value ?? customCandidate
    if (language === null) return
    shouldRestoreFocusRef.current = true
    onSelectLanguage(language)
  }, initialActiveIndex)

  useEffect(() => {
    if (open) nav.setActiveIndex(initialActiveIndex)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, open, initialActiveIndex])

  const handleSearchKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.defaultPrevented || isImeComposingEvent(event)) return
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key !== 'Enter' && event.key !== 'Escape') return nav.onKeyDown(event)
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Enter') nav.pickActive()
    else {
      shouldRestoreFocusRef.current = true
      onClose()
    }
  }, [nav, onClose])

  if (!open || anchorEl === null) return null

  return (
    <Popover open={open} onOpenChange={(nextOpen) => { if (!nextOpen) onClose() }}>
      <PopoverAnchor virtualRef={virtualAnchorRef} />
      <PopoverPortal container={portalContainer}>
        <PopoverContent
          portalled={false}
          align="start"
          sideOffset={4}
          className="helmx-md-lang-popover"
          onOpenAutoFocus={(e) => { e.preventDefault(); searchInputRef.current?.focus() }}
          onCloseAutoFocus={(e) => { e.preventDefault(); restoreAnchorFocus() }}
        >
          <div className="helmx-md-lang-search">
            <SearchBox
              inputRef={searchInputRef}
              value={query}
              onChange={setQuery}
              size="sm"
              surface="subtle"
              clearOnEscape={false}
              placeholder={t(MARKDOWN_EDITOR_COPY.codeSearchPlaceholder)}
              ariaLabel={t(MARKDOWN_EDITOR_COPY.codeSelectLanguage)}
              onKeyDown={handleSearchKeyDown}
            />
          </div>
          <div className="helmx-md-lang-list" role="listbox" tabIndex={-1} aria-label={t(MARKDOWN_EDITOR_COPY.codeSelectLanguage)}>
            {items.map((opt, idx) => {
              const isSelected = opt.value === normalizedCurrent
              return (
                <PopoverItem
                  key={opt.value === '' ? '__plain__' : opt.value}
                  {...nav.option(idx, isSelected)}
                  selected={isSelected}
                  className="mono"
                  trailing={isSelected ? <span className="helmx-md-lang-check" aria-hidden="true"><HelmxIcon name="check" size={12} /></span> : undefined}
                >
                  {opt.value === '' ? t(MARKDOWN_EDITOR_COPY.codePlainText) : opt.label}
                </PopoverItem>
              )
            })}
            {customCandidate !== null ? (
              <PopoverItem {...nav.option(items.length, false)} icon="plus">
                {`${t(MARKDOWN_EDITOR_COPY.codeUseCustomPrefix)} ${customCandidate}`}
              </PopoverItem>
            ) : null}
            {totalCount === 0 ? <div className="helmx-md-lang-empty">{t(MARKDOWN_EDITOR_COPY.codeNoMatch)}</div> : null}
          </div>
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  )
}
