/** Sticky inline Find & Replace sub-bar for `<MarkdownEditor variant="document" />`. */
import { useState, type KeyboardEvent, type RefObject } from 'react'
import { Button, IconButton } from './Button.js'
import { Input } from './Input.js'
import { ToggleChip } from './ToggleChip.js'
import { isImeComposingEvent } from './primitive-helpers.js'
import type { MarkdownEditorCopyKey } from './markdown-editor/config.js'
import { isFindShortcut, isReplaceShortcut } from './markdown-editor/find-replace.js'
import type { MarkdownFindMatchState, MarkdownFindQuery } from './markdown-editor/types.js'

interface MarkdownFindBarProps extends MarkdownFindQuery, MarkdownFindMatchState {
  open: boolean
  canEdit: boolean
  expanded: boolean
  t: (key: MarkdownEditorCopyKey) => string
  findInputRef: RefObject<HTMLInputElement | null>
  replaceInputRef: RefObject<HTMLInputElement | null>
  focus: (target: 'find' | 'replace') => void
  collapse: () => void
  search: (change: Partial<MarkdownFindQuery>) => void
  step: (dir: 1 | -1) => void
  replace: (replacement: string, all: boolean) => void
  onClose: () => void
}

export function MarkdownFindBar({
  open, canEdit, expanded, t, query, matchCase, count, activeIndex,
  findInputRef, replaceInputRef, focus, collapse, search, step, replace, onClose,
}: MarkdownFindBarProps) {
  // Keep the draft across close/reopen without rerendering the document on every keystroke.
  const [replacement, setReplacement] = useState('')
  if (!open) return null
  const countText = !query ? '' : count ? `${Math.max(1, activeIndex + 1)}/${count}` : '0/0'
  const replaceOne = () => replace(replacement, false)
  const handleKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposingEvent(event.nativeEvent)) return
    const { target, key, metaKey, ctrlKey, altKey, shiftKey } = event
    const plain = !metaKey && !ctrlKey && !altKey
    let run: () => void
    if (plain && !shiftKey && key === 'Escape') run = onClose
    else if (plain && key === 'Enter' && (target === findInputRef.current || target === replaceInputRef.current)) {
      run = !shiftKey && target === replaceInputRef.current ? replaceOne : () => step(shiftKey ? -1 : 1)
    } else if (isFindShortcut(event)) run = () => focus('find')
    else if (canEdit && isReplaceShortcut(event)) run = () => focus('replace')
    else return
    event.preventDefault()
    event.stopPropagation()
    run()
  }
  const counter = (
    <span
      className={query && !count ? 'helmx-md-find-count helmx-md-find-count--empty tabular-nums' : 'helmx-md-find-count tabular-nums'}
      aria-live="polite"
    >
      {countText}
    </span>
  )
  const field = (isReplace: boolean) => (
    <Input
      ref={isReplace ? replaceInputRef : findInputRef}
      size="sm"
      className="helmx-md-find-input"
      value={isReplace ? replacement : query}
      placeholder={t(isReplace ? 'replacePlaceholder' : 'findPlaceholder')}
      aria-label={t(isReplace ? 'replaceInputAria' : 'findInputAria')}
      suffix={isReplace ? undefined : counter}
      onChange={event => isReplace ? setReplacement(event.target.value) : search({ query: event.target.value })}
    />
  )

  return (
    <div className="helmx-md-find-bar" role="search" aria-label={t('findBarAria')} data-md-find-bar="true" onKeyDown={handleKey}>
      <div className="helmx-md-find-row">
        {canEdit && (
          <IconButton
            variant="ghost"
            size="sm"
            icon={expanded ? 'chevron-down' : 'chevron-right'}
            label={t('toggleReplaceRow')}
            aria-expanded={expanded}
            onClick={expanded ? collapse : () => focus('replace')}
          />
        )}
        {field(false)}
        <ToggleChip
          size="sm"
          mono
          selected={matchCase}
          title={t('matchCaseLabel')}
          aria-label={t('matchCaseLabel')}
          onClick={() => search({ matchCase: !matchCase })}
        >
          Aa
        </ToggleChip>
        <div className="helmx-md-find-nav">
          <IconButton variant="ghost" size="sm" icon="chevron-up" label={t('findPrev')} disabled={!count} onClick={() => step(-1)} />
          <IconButton variant="ghost" size="sm" icon="chevron-down" label={t('findNext')} disabled={!count} onClick={() => step(1)} />
          <IconButton variant="ghost" size="sm" icon="x" label={t('closeFind')} onClick={onClose} />
        </div>
      </div>

      {canEdit && expanded && (
        <div className="helmx-md-find-row">
          <span className="helmx-md-find-indent" aria-hidden="true" />
          {field(true)}
          <div className="helmx-md-replace-actions">
            <Button variant="secondary" size="sm" disabled={!count} onClick={replaceOne}>{t('replaceOne')}</Button>
            <Button variant="secondary" size="sm" disabled={!count} onClick={() => replace(replacement, true)}>{t('replaceAll')}</Button>
          </div>
        </div>
      )}
    </div>
  )
}
