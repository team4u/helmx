/**
 * Sticky inline Find & Replace sub-bar for `<MarkdownEditor variant="document" />`.
 *
 * Uses strict `sm (28px)` Quiet Surface controls (`Input`, `ToggleChip`, `IconButton`,
 * `Button variant="secondary"`), `tabular-nums` match counting, IME-safe `Enter`/`Esc`
 * handling, and cross-platform shortcut re-entry (`Mod+F`, `Ctrl+H` / `Cmd+Option+F`).
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useCallback, type KeyboardEvent as ReactKeyboardEvent, type RefObject, type ReactNode } from 'react'
import { resolveLocalizedText, useUiLocale } from '../ui-locale-context.js'
import { Button, IconButton } from './Button.js'
import { Input } from './Input.js'
import { ToggleChip } from './ToggleChip.js'
import { isImeComposingEvent } from './primitive-helpers.js'
import { MARKDOWN_EDITOR_COPY, type MarkdownEditorCopyKey } from './markdown-editor/config.js'
import { isFindShortcut, isReplaceShortcut } from './markdown-editor/find-replace.js'

export interface MarkdownFindBarProps {
  query: string
  replacement: string
  matchCase: boolean
  replaceExpanded: boolean
  canEdit: boolean
  matchCount: number
  activeIndex: number
  findInputRef: RefObject<HTMLInputElement | null>
  replaceInputRef: RefObject<HTMLInputElement | null>
  onQueryChange: (next: string) => void
  onReplacementChange: (next: string) => void
  onMatchCaseChange: (next: boolean) => void
  onToggleReplaceExpanded: () => void
  onRequestFindFocus: () => void
  onRequestReplaceFocus: () => void
  onFindNext: () => void
  onFindPrev: () => void
  onReplaceCurrent: () => void
  onReplaceAll: () => void
  onClose: () => void
}

export function MarkdownFindBar({
  query,
  replacement,
  matchCase,
  replaceExpanded,
  canEdit,
  matchCount,
  activeIndex,
  findInputRef,
  replaceInputRef,
  onQueryChange,
  onReplacementChange,
  onMatchCaseChange,
  onToggleReplaceExpanded,
  onRequestFindFocus,
  onRequestReplaceFocus,
  onFindNext,
  onFindPrev,
  onReplaceCurrent,
  onReplaceAll,
  onClose,
}: MarkdownFindBarProps): ReactNode {
  const locale = useUiLocale()
  const t = useCallback(
    (key: MarkdownEditorCopyKey) => resolveLocalizedText(MARKDOWN_EDITOR_COPY[key], locale),
    [locale],
  )

  const hasQuery = query !== ''
  const hasMatches = matchCount > 0
  const countText = hasQuery
    ? hasMatches
      ? `${Math.max(1, activeIndex + 1)}/${matchCount}`
      : '0/0'
    : ''

  const handleBarKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (isImeComposingEvent(event.nativeEvent)) return
      if (event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        event.preventDefault()
        event.stopPropagation()
        event.nativeEvent.stopPropagation()
        onClose()
        return
      }
      if (isFindShortcut(event)) {
        event.preventDefault()
        event.stopPropagation()
        onRequestFindFocus()
        return
      }
      if (canEdit && isReplaceShortcut(event)) {
        event.preventDefault()
        event.stopPropagation()
        onRequestReplaceFocus()
      }
    },
    [canEdit, onClose, onRequestFindFocus, onRequestReplaceFocus],
  )

  const handleFindInputKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>): void => {
      if (isImeComposingEvent(event.nativeEvent)) return
      if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault()
        event.stopPropagation()
        if (event.shiftKey) onFindPrev()
        else onFindNext()
      }
    },
    [onFindNext, onFindPrev],
  )

  const handleReplaceInputKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>): void => {
      if (isImeComposingEvent(event.nativeEvent)) return
      if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault()
        event.stopPropagation()
        if (event.shiftKey) onFindPrev()
        else onReplaceCurrent()
      }
    },
    [onFindPrev, onReplaceCurrent],
  )

  return (
    <div
      className="helmx-md-find-bar"
      role="search"
      aria-label={t('findBarAria')}
      data-md-find-bar="true"
      onKeyDown={handleBarKeyDown}
    >
      <div className="helmx-md-find-row">
        {canEdit ? (
          <IconButton
            variant="ghost"
            size="sm"
            icon={replaceExpanded ? 'chevron-down' : 'chevron-right'}
            label={t('toggleReplaceRow')}
            aria-expanded={replaceExpanded}
            onClick={onToggleReplaceExpanded}
          />
        ) : null}
        <Input
          ref={findInputRef}
          size="sm"
          className="helmx-md-find-input"
          value={query}
          placeholder={t('findPlaceholder')}
          aria-label={t('findInputAria')}
          suffix={
            <span
              className={
                !hasQuery || hasMatches
                  ? 'helmx-md-find-count tabular-nums'
                  : 'helmx-md-find-count helmx-md-find-count--empty tabular-nums'
              }
              aria-live="polite"
            >
              {countText}
            </span>
          }
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={handleFindInputKeyDown}
        />
        <ToggleChip
          size="sm"
          mono
          selected={matchCase}
          title={t('matchCaseLabel')}
          aria-label={t('matchCaseLabel')}
          onClick={() => onMatchCaseChange(!matchCase)}
        >
          Aa
        </ToggleChip>
        <div className="helmx-md-find-nav">
          <IconButton
            variant="ghost"
            size="sm"
            icon="chevron-up"
            label={t('findPrev')}
            disabled={!hasMatches}
            onClick={onFindPrev}
          />
          <IconButton
            variant="ghost"
            size="sm"
            icon="chevron-down"
            label={t('findNext')}
            disabled={!hasMatches}
            onClick={onFindNext}
          />
          <IconButton
            variant="ghost"
            size="sm"
            icon="x"
            label={t('closeFind')}
            onClick={onClose}
          />
        </div>
      </div>

      {canEdit && replaceExpanded ? (
        <div className="helmx-md-find-row">
          <span className="helmx-md-find-indent" aria-hidden="true" />
          <Input
            ref={replaceInputRef}
            size="sm"
            className="helmx-md-find-input"
            value={replacement}
            placeholder={t('replacePlaceholder')}
            aria-label={t('replaceInputAria')}
            onChange={(e) => onReplacementChange(e.target.value)}
            onKeyDown={handleReplaceInputKeyDown}
          />
          <div className="helmx-md-replace-actions">
            <Button
              variant="secondary"
              size="sm"
              disabled={!hasMatches}
              onClick={onReplaceCurrent}
            >
              {t('replaceOne')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={!hasMatches}
              onClick={onReplaceAll}
            >
              {t('replaceAll')}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
