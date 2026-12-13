/**
 * Searchable input-history popover triggered from the composer toolbar (desktop)
 * or the unified `+` menu (mobile / narrow split). Shows recent human prompts
 * submitted in the current session (and timeline human entries when in an active
 * conversation) so users can recall or append text and staged context references
 * without triggering historical rollback edit.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import type { ContextReference } from '@helmx/protocol/browser'
import {
  Badge,
  EmptyState,
  IconButton,
  PopoverAnchor,
  PopoverContent,
  PopoverHeader,
  PopoverItem,
  PopoverRoot,
  PopoverTrigger,
  SearchBox,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isImeComposing } from '../lib/ime.js'
import type { InputHistoryItem } from './composer-history-draft.js'
import { isCoarseTouchViewport } from './standby-model.js'

export interface ComposerHistoryPopoverProps {
  items: ReadonlyArray<InputHistoryItem>
  disabled?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  showTrigger?: boolean
  anchorRef?: React.RefObject<HTMLElement | null>
  onReturnFocus?: () => boolean | void
  onSelect: (text: string, references: ReadonlyArray<ContextReference> | undefined, mode: 'replace' | 'append') => void
}

function summarizeHistoryPreview(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  return singleLine.length > 120 ? `${singleLine.slice(0, 120)}…` : singleLine
}

export function ComposerHistoryPopover({
  items,
  disabled = false,
  open: openProp,
  onOpenChange,
  showTrigger = true,
  anchorRef,
  onReturnFocus,
  onSelect,
}: ComposerHistoryPopoverProps) {
  const { t } = useWebLocale()
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const [query, setQuery] = useState('')
  const contentRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const interactedOutsideRef = useRef(false)
  const selectedRef = useRef(false)

  const isControlled = openProp !== undefined
  const open = isControlled ? openProp : uncontrolledOpen

  useEffect(() => {
    if (!open) return
    selectedRef.current = false
    interactedOutsideRef.current = false
  }, [open])

  const filtered = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter((tok) => tok !== '')
    if (tokens.length === 0) return items
    return items.filter((item) => {
      const hay = item.text.toLowerCase()
      return tokens.every((tok) => hay.includes(tok))
    })
  }, [items, query])

  const setOpen = (nextOpen: boolean): void => {
    if (nextOpen) {
      selectedRef.current = false
      interactedOutsideRef.current = false
    } else {
      setQuery('')
    }
    if (!isControlled) setUncontrolledOpen(nextOpen)
    onOpenChange?.(nextOpen)
  }

  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      {showTrigger ? (
        <PopoverTrigger asChild>
          <IconButton
            size="md"
            variant="ghost"
            icon="history"
            disabled={disabled}
            active={open}
            label={t('composer.history.buttonTitle')}
            title={t('composer.history.buttonTitle')}
            className="composer-history-trigger"
          />
        </PopoverTrigger>
      ) : anchorRef !== undefined ? (
        <PopoverAnchor virtualRef={anchorRef} />
      ) : null}
      <PopoverContent
        ref={contentRef}
        tabIndex={-1}
        portalled
        side="top"
        align="start"
        sideOffset={8}
        collisionPadding={12}
        className="composer-popover composer-history-popover"
        aria-label={t('composer.history.header')}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          if (!isCoarseTouchViewport() && items.length > 0) {
            searchInputRef.current?.focus({ preventScroll: true })
          } else {
            contentRef.current?.focus({ preventScroll: true })
          }
        }}
        onInteractOutside={() => {
          interactedOutsideRef.current = true
        }}
        onCloseAutoFocus={(event) => {
          if (interactedOutsideRef.current) {
            interactedOutsideRef.current = false
            return
          }
          if (selectedRef.current) {
            selectedRef.current = false
            event.preventDefault()
            return
          }
          if (!showTrigger && onReturnFocus?.() === true) {
            event.preventDefault()
            return
          }
          const active = typeof document !== 'undefined' ? document.activeElement : null
          if (active !== null && active !== document.body && active !== document.documentElement) {
            event.preventDefault()
          }
        }}
        onEscapeKeyDown={(event) => {
          event.stopPropagation()
          if (isImeComposing(event)) {
            event.preventDefault()
            return
          }
          if (query !== '') {
            event.preventDefault()
            setQuery('')
            searchInputRef.current?.focus({ preventScroll: true })
          }
        }}
      >
        <PopoverHeader>{t('composer.history.header')}</PopoverHeader>
        {items.length > 0 ? (
          <div className="composer-history-search">
            <SearchBox
              inputRef={searchInputRef}
              value={query}
              onChange={setQuery}
              clearOnEscape={query !== ''}
              onCleared={() => searchInputRef.current?.focus({ preventScroll: true })}
              placeholder={t('composer.history.searchPlaceholder')}
              aria-label={t('composer.history.searchPlaceholder')}
              size="sm"
            />
          </div>
        ) : null}
        {items.length === 0 ? (
          <div className="composer-completion-state">
            <EmptyState compact title={t('composer.history.empty')} />
          </div>
        ) : filtered.length === 0 ? (
          <div className="composer-completion-state">
            <EmptyState compact title={t('composer.history.noMatches')} />
          </div>
        ) : (
          <div className="composer-history-list" role="list" aria-label={t('composer.history.header')}>
            {filtered.map((item) => {
              const refCount = item.references?.length ?? 0
              return (
                <div key={item.id} className="composer-history-row" role="listitem">
                  <PopoverItem
                    className="composer-history-item"
                    title={item.text}
                    onClick={() => {
                      selectedRef.current = true
                      onSelect(item.text, item.references, 'replace')
                      setOpen(false)
                    }}
                  >
                    <span className="composer-history-preview">{summarizeHistoryPreview(item.text)}</span>
                    {refCount > 0 ? (
                      <Badge tone="neutral" className="popover-item-badge">
                        {t('composer.queue.referencesCount', { count: refCount })}
                      </Badge>
                    ) : null}
                  </PopoverItem>
                  <IconButton
                    size="xs"
                    variant="ghost"
                    icon="plus"
                    label={t('composer.history.appendEntry')}
                    title={t('composer.history.appendEntry')}
                    className="composer-history-append-btn"
                    onClick={() => {
                      selectedRef.current = true
                      onSelect(item.text, item.references, 'append')
                      setOpen(false)
                    }}
                  />
                </div>
              )
            })}
          </div>
        )}
      </PopoverContent>
    </PopoverRoot>
  )
}
