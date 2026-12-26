import { useId, useMemo, useState, type KeyboardEvent, type RefObject } from 'react'
import { Button, IconButton } from '../Button.js'
import { Input } from '../Input.js'
import { Popover, PopoverAnchor, PopoverContent, PopoverPortal, PopoverTrigger } from '../Popover.js'
import type { SelectionAnchorRect } from '../SelectionAskBar.js'
import { isImeComposingEvent } from '../primitive-helpers.js'
import { formatMarkdownToolbarTooltip, MARKDOWN_TOOLBAR_LINK_SHORTCUT, type MarkdownEditorCopyKey } from './config.js'
import { resolveEditorKeyIntent } from './keymap.js'
import type { MarkdownWysiwygEditorInstance } from './types.js'

export interface EditorLinkTarget {
  href: string
  text: string
  anchor: SelectionAnchorRect | null
}

interface LinkProps {
  editorRef: RefObject<MarkdownWysiwygEditorInstance | null>
  active: boolean
  onOpenChange: (open: boolean) => void
  onLinkClick?: (href: string, event: MouseEvent) => void
  t: (key: MarkdownEditorCopyKey) => string
}

function LinkForm({ target, editorRef, active, onOpenChange, onLinkClick, t }: LinkProps & { target: EditorLinkTarget }) {
  const urlId = useId(), textId = useId()
  const [url, setUrl] = useState(target.href)
  const [text, setText] = useState(target.text)
  const href = url.trim()
  const canOpen = href !== '' && (onLinkClick !== undefined || /^https?:\/\//i.test(href))

  function apply() {
    const label = text.trim()
    editorRef.current?.setLink(url, { text: label, replaceText: label !== target.text.trim() })
    onOpenChange(false)
  }
  function handleKey(event: KeyboardEvent<HTMLInputElement>) {
    if (isImeComposingEvent(event)) return
    if (event.key === 'Enter') {
      event.preventDefault()
      apply()
    } else if (event.key === 'Escape' || resolveEditorKeyIntent(event.nativeEvent) === 'link') {
      event.preventDefault()
      event.stopPropagation()
      onOpenChange(false)
      editorRef.current?.focus()
    }
  }

  return (
    <>
      <label className="helmx-md-link-label" htmlFor={urlId}>{t('linkUrlLabel')}</label>
      <Input id={urlId} size="sm" mono value={url} placeholder={t('linkUrlPlaceholder')} onChange={e => setUrl(e.target.value)} onKeyDown={handleKey} />
      <label className="helmx-md-link-label" htmlFor={textId}>{t('linkTextLabel')}</label>
      <Input id={textId} size="sm" value={text} placeholder={t('linkTextPlaceholder')} onChange={e => setText(e.target.value)} onKeyDown={handleKey} />
      <div className="helmx-md-link-actions">
        {canOpen && (
          <IconButton
            variant="ghost" size="xs" icon="external-link" label={t('linkOpen')}
            onClick={event => {
              if (onLinkClick) onLinkClick(href, event.nativeEvent)
              else window.open(href, '_blank', 'noopener,noreferrer')
              onOpenChange(false)
            }}
          />
        )}
        <span className="helmx-md-link-actions-spacer" aria-hidden="true" />
        {active && (
          <Button variant="ghost" size="xs" onClick={() => { editorRef.current?.setLink(''); onOpenChange(false) }}>
            {t('linkRemove')}
          </Button>
        )}
        <Button variant="primary" size="xs" onClick={apply}>{t('linkApply')}</Button>
      </div>
    </>
  )
}

export function EditorLinkPopover({ target, surfaceRef, portalContainer, disabled, ...props }: LinkProps & {
  target: EditorLinkTarget | null
  surfaceRef?: RefObject<HTMLElement | null>
  portalContainer: HTMLElement | null
  disabled: boolean
}) {
  // The blocks toolbar has no trigger. Keep the selection anchor while focus moves into the form.
  const virtualRef = useMemo(() => ({ current: {
    getBoundingClientRect() {
      const rect = target?.anchor, box = surfaceRef?.current?.getBoundingClientRect()
      return new DOMRect(rect?.left ?? (box ? box.left + 8 : 0), rect?.top ?? (box ? box.top + 4 : 0), rect?.width ?? 1, rect?.height ?? 20)
    },
  } }), [surfaceRef, target])
  const { active, editorRef, onOpenChange, t } = props
  return (
    <Popover open={target !== null} onOpenChange={onOpenChange}>
      {surfaceRef ? <PopoverAnchor virtualRef={virtualRef} /> : (
        <PopoverTrigger asChild>
          <IconButton
            variant="ghost" size="xs" icon="link" label={t('link')}
            title={formatMarkdownToolbarTooltip(t('link'), MARKDOWN_TOOLBAR_LINK_SHORTCUT)}
            active={active} disabled={disabled}
          />
        </PopoverTrigger>
      )}
      <PopoverPortal container={portalContainer}>
        <PopoverContent
          portalled={false} align="start" sideOffset={6} className="helmx-md-link-popover"
          onCloseAutoFocus={event => {
            event.preventDefault()
            // Radix runs this after another control (e.g. Find) may have claimed focus.
            const doc = portalContainer?.ownerDocument
            if (!doc?.activeElement?.isConnected || doc.activeElement === doc.body) editorRef.current?.focus()
          }}
        >
          {target && <LinkForm {...props} target={target} />}
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  )
}
