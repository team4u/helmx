/**
 * Searchable Radix `<Popover>` language picker for `<MarkdownEditor />` code blocks.
 *
 * Uses `<SearchBox surface="subtle" size="sm" />` + `<PopoverItem>` + `useListKeyboardNav`,
 * supporting both canonical `highlight.js/lib/common` + `mermaid` + `plain text` languages
 * and arbitrary custom fence identifiers (e.g. `dockerfile`, `hcl`, `zig`) on Enter/Click.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import type { LocalizedText } from '@helmx/protocol/browser'
import { HelmxIcon } from '../icons.js'
import { resolveLocalizedText, useUiLocale } from '../ui-locale-context.js'
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverItem,
  PopoverPortal,
} from './Popover.js'
import { SearchBox } from './SearchBox.js'
import { useListKeyboardNav } from './use-list-keyboard-nav.js'
import { MARKDOWN_EDITOR_COPY } from './markdown-editor/copy.js'
import { filterCodeBlockLanguages } from './markdown-editor/code-languages.js'

export interface CodeLanguagePickerProps {
  open: boolean
  anchorEl: HTMLElement | null
  currentLanguage: string
  portalContainer?: HTMLElement | null
  onSelectLanguage: (language: string) => void
  onClose: () => void
}

export function CodeLanguagePicker({
  open,
  anchorEl,
  currentLanguage,
  portalContainer,
  onSelectLanguage,
  onClose,
}: CodeLanguagePickerProps): ReactNode {
  const locale = useUiLocale()
  const t = useCallback(
    (entry: LocalizedText) => resolveLocalizedText(entry, locale),
    [locale],
  )

  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const virtualAnchorRef = useRef<HTMLElement | null>(anchorEl)
  virtualAnchorRef.current = anchorEl

  const [query, setQuery] = useState<string>('')

  useEffect(() => {
    if (!open) {
      setQuery('')
      return
    }
    const timer = setTimeout(() => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }, 0)
    return () => clearTimeout(timer)
  }, [open])

  const { items, customCandidate } = useMemo(() => filterCodeBlockLanguages(query), [query])
  const totalCount = items.length + (customCandidate !== null ? 1 : 0)

  const normalizedCurrent = currentLanguage.trim().toLowerCase()

  const initialActiveIndex = useMemo(() => {
    if (query.trim() !== '') return totalCount > 0 ? 0 : -1
    const idx = items.findIndex((item) => item.value === normalizedCurrent)
    return idx >= 0 ? idx : 0
  }, [items, normalizedCurrent, query, totalCount])

  const commitLanguage = useCallback(
    (lang: string): void => {
      onSelectLanguage(lang)
    },
    [onSelectLanguage],
  )

  const nav = useListKeyboardNav({
    count: totalCount,
    initialIndex: initialActiveIndex,
    loop: true,
    enabled: open && totalCount > 0,
    onSelect: (index) => {
      if (index >= 0 && index < items.length) {
        commitLanguage(items[index]!.value)
      } else if (customCandidate !== null && index === items.length) {
        commitLanguage(customCandidate)
      }
    },
  })

  useEffect(() => {
    if (!open) return
    nav.setActiveIndex(initialActiveIndex)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, open, initialActiveIndex])

  const handleSearchKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>): void => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === 'Home' ||
        event.key === 'End'
      ) {
        nav.onKeyDown(event)
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        event.stopPropagation()
        if (nav.activeIndex >= 0 && nav.activeIndex < items.length) {
          commitLanguage(items[nav.activeIndex]!.value)
          return
        }
        if (customCandidate !== null) {
          commitLanguage(customCandidate)
          return
        }
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    },
    [nav, items, customCandidate, commitLanguage, onClose],
  )

  if (!open || anchorEl === null) return null

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose()
      }}
    >
      <PopoverAnchor virtualRef={virtualAnchorRef} />
      <PopoverPortal container={portalContainer}>
        <PopoverContent
          portalled={false}
          align="start"
          sideOffset={4}
          className="helmx-md-lang-popover"
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            searchInputRef.current?.focus()
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
          }}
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
          <div
            className="helmx-md-lang-list"
            role="listbox"
            tabIndex={-1}
            aria-label={t(MARKDOWN_EDITOR_COPY.codeSelectLanguage)}
          >
            {items.map((opt, idx) => {
              const isSelected = opt.value === normalizedCurrent
              const isActive = nav.activeIndex === idx
              const displayLabel =
                opt.value === '' ? t(MARKDOWN_EDITOR_COPY.codePlainText) : opt.label
              return (
                <PopoverItem
                  key={opt.value === '' ? '__plain__' : opt.value}
                  ref={nav.getItemRef(idx)}
                  role="option"
                  aria-selected={isSelected}
                  active={isActive}
                  selected={isSelected}
                  className="mono"
                  trailing={
                    isSelected ? (
                      <span className="helmx-md-lang-check" aria-hidden="true">
                        <HelmxIcon name="check" size={12} />
                      </span>
                    ) : undefined
                  }
                  onMouseEnter={() => nav.setActiveIndex(idx)}
                  onClick={() => commitLanguage(opt.value)}
                >
                  {displayLabel}
                </PopoverItem>
              )
            })}
            {customCandidate !== null ? (
              <PopoverItem
                ref={nav.getItemRef(items.length)}
                role="option"
                aria-selected={false}
                active={nav.activeIndex === items.length}
                icon="plus"
                onMouseEnter={() => nav.setActiveIndex(items.length)}
                onClick={() => commitLanguage(customCandidate)}
              >
                {`${t(MARKDOWN_EDITOR_COPY.codeUseCustomPrefix)} ${customCandidate}`}
              </PopoverItem>
            ) : null}
            {totalCount === 0 ? (
              <div className="helmx-md-lang-empty">
                {t(MARKDOWN_EDITOR_COPY.codeNoMatch)}
              </div>
            ) : null}
          </div>
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  )
}
