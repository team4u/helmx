/**
 * Shared composer shell (.composer-shell / .composer-box / chips / auto-growing textarea /
 * unified popovers / toolbar / status row) consumed by Composer and StandbyComposer.
 * The toolbar stays quiet on every screen: `+`, model, plugin contributions and send. Mention,
 * commands, prompt templates, input history and the short-draft expand live in the `+` menu;
 * typing `@` / `/` and the keyboard shortcuts keep working as direct triggers. The template
 * picker shares the `/` menu's template items but never edits the draft before a pick.
 */
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import {
  Badge,
  Button,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRoot,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  HelmxIcon,
  IconButton,
  Kbd,
  Tooltip,
  formatShortcutDisplay,
  resolveLocalizedText,
  useScreenTabHost,
  useHorizontalOverflow,
  type BadgeTone,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { insertTriggerSymbol, type QualifiedCommand } from '../lib/commands-model.js'
import { formatBytes } from '../lib/format.js'
import { isImeComposing } from '../lib/ime.js'
import { matchesVisiblePaneShortcut, PaneShortcutContext } from '../lib/pane-shortcuts.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useIsMobileViewport, useMaxWidthMediaQuery, useMediaQuery } from '../lib/use-media-query.js'
import { formatModShortcut, type HelmxShortcutDetail } from '../shell/shortcuts-model.js'
import { detectCompletionToken } from './composer-completion-model.js'
import { isComposerLongDraft, useComposerLayout } from './composer-model-layout.js'
import { CommandPopover, CompletionPopover, ComposerHistoryPopover, ComposerTemplatePicker, type ComposerHistorySlotProps } from './ComposerPopover.js'
import {
  focusComposerInput,
  registerComposerFocusRequestListener,
  resolvePinnedQuickActions,
  useComposerSlashPrefs,
} from './conversation-stores.js'
import { ImageLightboxModal } from './ImageLightboxModal.js'
import { COMPOSER_SHORTCUTS } from './keybindings-model.js'
import type { ResolvedPromptTemplate } from './prompt-templates-model.js'
import type { UseComposerCompletionsResult } from './composer-shell-props.js'
import type { UseComposerAttachmentsResult } from './use-composer-attachments.js'
import type { ComposerSendApi } from './composer-send.js'
import { useComposerViewport } from './use-composer-viewport.js'

export interface ComposerAttachmentItem {
  key: string
  name: string
  size: number
  icon: string
  previewUrl?: string
  onPreview?: (event: React.MouseEvent<HTMLButtonElement>) => void
  badge?: { label: string; tone?: BadgeTone; className?: string }
  removeDisabled?: boolean
  onRemove: () => void
}
export interface ComposerReferenceItem {
  key: string
  label: string
  icon?: string
  title?: string
  onPreview?: (event: React.MouseEvent<HTMLButtonElement>) => void
  removeDisabled?: boolean
  onRemove: () => void
}
export interface ComposerDraftGroupProps {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  ariaLabel: string
  value: string
  placeholder: string | ((mobile: boolean) => string)
  readOnly?: boolean
  onTextChange: (value: string, caret: number) => void
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
}
export interface ComposerPlusMenuGroupProps {
  uploadButtonLabel: string
  uploadDisabled?: boolean
  disabled?: boolean
  renderSlot?: (closeMenu: () => void) => React.ReactNode
  commands?: ReadonlyArray<QualifiedCommand>
  commandsDisabled?: boolean
  onRunCommand?: (cmd: QualifiedCommand) => void
  /** Disables the "Prompt templates" entry (a send is in flight); template items live in `completions.slashMenuItems`. */
  templatesDisabled?: boolean
  /** Applies a picked template over the current draft selection; absent hides the entry. */
  onApplyStarter?: (template: ResolvedPromptTemplate) => void
  onManageTemplates?: () => void
}
export interface ComposerSlotsProps {
  aboveBox?: React.ReactNode
  boxBanner?: React.ReactNode
  templateEditor?: React.ReactNode
  modelPicker: React.ReactNode
  toolbar?: React.ReactNode
  history?: ComposerHistorySlotProps
  sendControls: React.ReactNode
  statusRow?: React.ReactNode
}
export interface ComposerShortcutScopeProps {
  panel?: 'primary' | 'split'
  active?: boolean
  onRunShortcutCommand?: (pluginId: string, commandId: string, source?: 'shortcut' | 'palette') => boolean
}
export interface ComposerInputShellProps {
  attachments: ReadonlyArray<ComposerAttachmentItem>
  uploads?: Pick<ComposerSendApi, 'uploadTasks' | 'retryUpload' | 'dismissUpload'>
  references?: ReadonlyArray<ComposerReferenceItem>
  expandable?: boolean
  draft: ComposerDraftGroupProps
  files: UseComposerAttachmentsResult
  plusMenu: ComposerPlusMenuGroupProps
  completions: UseComposerCompletionsResult
  slots: ComposerSlotsProps
  shortcuts?: ComposerShortcutScopeProps
}

function ChipRemoveButton({ label, disabled, onClick }: { label: string; disabled?: boolean; onClick: () => void }) {
  return (
    <Tooltip content={label} side="top">
      <IconButton icon={<HelmxIcon name="x" size={10} />} variant="ghost" size="xs" aria-label={label} disabled={disabled} onClick={onClick} />
    </Tooltip>
  )
}

function ComposerStatusRow({ children }: { children: React.ReactNode }) {
  const rowRef = useRef<HTMLDivElement | null>(null)
  const overflow = useHorizontalOverflow(rowRef)

  useEffect(() => {
    const el = rowRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      if (el.scrollWidth <= el.clientWidth + 1 || e.deltaY === 0 || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return
      const prev = el.scrollLeft
      el.scrollLeft += e.deltaY
      if (el.scrollLeft !== prev) e.preventDefault()
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  return (
    <div ref={rowRef} className="composer-status-row" data-overflow-left={overflow.left ? 'true' : undefined} data-overflow-right={overflow.right ? 'true' : undefined}>
      {children}
    </div>
  )
}

export function ComposerInputShell({
  attachments,
  uploads,
  references,
  expandable = true,
  draft,
  files,
  plusMenu,
  completions,
  slots,
  shortcuts,
}: ComposerInputShellProps): React.JSX.Element {
  const { locale, t } = useWebLocale()
  const shellRef = useRef<HTMLDivElement | null>(null)
  const composerBoxRef = useRef<HTMLDivElement | null>(null)
  const plusTriggerRef = useRef<HTMLButtonElement | null>(null)
  const plusMenuContentRef = useRef<HTMLDivElement | null>(null)
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [lightboxAtt, setLightboxAtt] = useState<{ src: string; name: string } | null>(null)
  const slashListboxId = useId()
  const completionListboxId = useId()
  const [activeSlashOptionId, setActiveSlashOptionId] = useState<string | undefined>(undefined)
  const [activeCompletionOptionId, setActiveCompletionOptionId] = useState<string | undefined>(undefined)
  const slashPrefs = useComposerSlashPrefs()
  const pinnedActions = useMemo(
    () => (slots.templateEditor === undefined ? resolvePinnedQuickActions(completions.slashMenuItems, slashPrefs.pinnedIds) : []),
    [completions.slashMenuItems, slashPrefs.pinnedIds, slots.templateEditor],
  )
  const mobile = useIsMobileViewport()
  const isMobileShell = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const isCoarseTouch = useMediaQuery('(pointer: coarse)')
  useComposerViewport(shellRef, composerBoxRef, mobile || isCoarseTouch)
  const hideShortcutHints = isMobileShell || isCoarseTouch
  const canExpand = expandable && slots.templateEditor === undefined
  const isExpanded = canExpand && expanded
  const { narrow, overflowing } = useComposerLayout(composerBoxRef, draft.textareaRef, draft.value, mobile, canExpand && !isExpanded)
  const isCompactToolbar = isMobileShell || narrow
  const expandShortcutLabel = formatModShortcut('Shift+E')
  const expandOpenLabel = hideShortcutHints ? t('composer.expand.openLabel') : t('composer.expand.open', { shortcut: expandShortcutLabel })

  // A long draft surfaces the expand button on every screen; short drafts reach it through the `+` menu or Shift+E.
  // An empty draft is never long by overflow — only the length heuristic applies.
  const isLongDraft = canExpand && (isComposerLongDraft(draft.value) || (draft.value !== '' && overflowing))
  const showToolbarExpandButton = canExpand && !isExpanded && isLongDraft
  const showMenuExpandItem = canExpand && !isExpanded && !isLongDraft

  useEffect(() => {
    if (lightboxAtt !== null && !attachments.some((att) => att.previewUrl === lightboxAtt.src)) setLightboxAtt(null)
  }, [attachments, lightboxAtt])

  const plusMenuOpenRef = useRef(plusMenuOpen)
  plusMenuOpenRef.current = plusMenuOpen
  const menuFlagsRef = useRef<{ closedByAction: boolean; openedByKeyboard: boolean; focusAfterClose: 'none' | 'preserve-caret' | 'end' | 'history' | 'templates' }>({
    closedByAction: false,
    openedByKeyboard: false,
    focusAfterClose: 'none',
  })
  const closePlusMenu = useCallback(() => {
    menuFlagsRef.current = { closedByAction: true, openedByKeyboard: false, focusAfterClose: 'none' }
    setPlusMenuOpen(false)
  }, [])

  const paneId = useContext(PaneShortcutContext)
  const shortcutPanel = shortcuts?.panel ?? 'primary'
  const shortcutActive = useScreenTabHost().active && shortcuts?.active !== false
  const onRunShortcutCommandRef = useRef(shortcuts?.onRunShortcutCommand)
  onRunShortcutCommandRef.current = shortcuts?.onRunShortcutCommand
  const plusMenuDisabled = plusMenu.disabled ?? false
  const uploadDisabled = plusMenu.uploadDisabled ?? false
  const { textareaRef } = draft

  useEffect(() => {
    if (!shortcutActive || typeof window === 'undefined') return
    const onShortcut = (event: Event): void => {
      const detail = (event as CustomEvent<Partial<HelmxShortcutDetail> | undefined>).detail
      if (!detail || event.defaultPrevented) return
      if (detail.action === 'run-plugin-command') {
        if (typeof detail.pluginId === 'string' && typeof detail.commandId === 'string' && matchesVisiblePaneShortcut(composerBoxRef.current, detail, shortcutPanel, paneId)) {
          if (onRunShortcutCommandRef.current?.(detail.pluginId, detail.commandId, detail.source)) event.preventDefault()
        }
        return
      }
      if (detail.action !== 'toggle-plus-menu') return
      const triggerEl = plusTriggerRef.current
      if (plusMenuDisabled || !triggerEl || triggerEl.disabled || !matchesVisiblePaneShortcut(triggerEl, detail, shortcutPanel, paneId)) return
      event.preventDefault()
      if (plusMenuOpenRef.current) {
        menuFlagsRef.current = { closedByAction: true, openedByKeyboard: false, focusAfterClose: 'end' }
        setPlusMenuOpen(false)
        focusComposerInput(textareaRef)
      } else {
        menuFlagsRef.current = { closedByAction: false, openedByKeyboard: true, focusAfterClose: 'none' }
        setPlusMenuOpen(true)
      }
    }
    window.addEventListener('helmx:shortcut', onShortcut)
    return () => window.removeEventListener('helmx:shortcut', onShortcut)
  }, [shortcutActive, shortcutPanel, paneId, plusMenuDisabled, textareaRef])

  useEffect(() => {
    if (!plusMenuOpen || !menuFlagsRef.current.openedByKeyboard) return
    menuFlagsRef.current.openedByKeyboard = false
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return
    const rafId = window.requestAnimationFrame(() => {
      const content = plusMenuContentRef.current
      if (!content) return
      const target = content.querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled]):not([aria-disabled="true"])') ?? content
      if (document.activeElement !== target) target.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [plusMenuOpen])

  useEffect(() => {
    registerComposerFocusRequestListener(textareaRef, () => {
      if (plusMenuOpenRef.current) menuFlagsRef.current.focusAfterClose = 'end'
    })
    return () => registerComposerFocusRequestListener(textareaRef, null)
  }, [textareaRef])

  const canUseTextTriggers = slots.templateEditor === undefined
  const templateItems = useMemo(() => completions.slashMenuItems.filter((item) => item.kind === 'template' && item.template !== undefined), [completions.slashMenuItems])
  const hasTemplateItems = canUseTextTriggers && plusMenu.onApplyStarter !== undefined && templateItems.length > 0
  const hasQuickSection = canUseTextTriggers || slots.history !== undefined || showMenuExpandItem
  const hasToolsSection = plusMenu.renderSlot !== undefined || Boolean(plusMenu.commands?.length)
  const activePopoverOpen = completions.slashOpen || completions.completionOpen
  const activeListboxId = completions.slashOpen ? slashListboxId : completions.completionOpen ? completionListboxId : undefined
  const activeOptionId = completions.slashOpen ? activeSlashOptionId : completions.completionOpen ? activeCompletionOptionId : undefined

  // Menu entries open their list rather than toggling it. Opening `+` already dismissed the previous
  // list, so a `@` / `/` token still sitting before the caret (typed or left by an earlier entry) is
  // reused to bring the full list back instead of stacking a second trigger.
  const triggerQuickSymbol = useCallback(
    (symbol: '@' | '/'): void => {
      if (draft.readOnly || slots.templateEditor !== undefined) return
      const el = textareaRef.current
      const start = el?.selectionStart ?? draft.value.length
      const existing = detectCompletionToken(draft.value.slice(0, start))
      const reusable = existing !== null && existing.trigger === symbol
      const { next, nextCaret } = reusable ? { next: draft.value, nextCaret: start } : insertTriggerSymbol(draft.value, start, el?.selectionEnd ?? start, symbol)
      if (reusable) completions.detectPopover(next, nextCaret)
      else draft.onTextChange(next, nextCaret)
      requestAnimationFrame(() => {
        const target = textareaRef.current
        if (!target) return
        target.focus()
        target.setSelectionRange(nextCaret, nextCaret)
      })
    },
    [completions, draft, slots.templateEditor, textareaRef],
  )

  const handleTextareaKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
      if (!isImeComposing(e) && !e.defaultPrevented && canExpand) {
        if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'e') {
          e.preventDefault()
          setExpanded((prev) => !prev)
          return
        }
        if (isExpanded && e.key === 'Escape' && !activePopoverOpen) {
          e.preventDefault()
          e.stopPropagation()
          setExpanded(false)
          return
        }
      }
      draft.onKeyDown(e)
    },
    [activePopoverOpen, canExpand, draft, isExpanded],
  )

  const returnFromTemplatePicker = useCallback((): boolean => {
    // Touch never focuses the editor from the picker (soft keyboard): the shell falls back to the `+` trigger on Esc,
    // and a rejected pick lands on it too. Desktop hands focus back to the editor with its selection intact.
    if (isCoarseTouch) return false
    const el = textareaRef.current
    if (el === null || !el.isConnected || draft.readOnly) return false
    const start = el.selectionStart
    const end = el.selectionEnd
    focusComposerInput(textareaRef)
    el.setSelectionRange(start, end)
    return true
  }, [draft.readOnly, isCoarseTouch, textareaRef])

  const manageTemplatesItem = plusMenu.onManageTemplates ? (
    <DropdownMenuItem
      icon="sliders"
      className="composer-plus-menu-manage-item"
      title={t('composer.plusMenu.manageTemplatesTitle')}
      onSelect={() => { menuFlagsRef.current.closedByAction = true; plusMenu.onManageTemplates?.() }}
    >
      {t('composer.plusMenu.manageTemplatesItem')}
    </DropdownMenuItem>
  ) : null

  return (
    <div ref={shellRef} className="composer-shell">
      <div className="composer-inner">
        {slots.aboveBox}
        <div
          className="composer-box"
          ref={composerBoxRef}
          data-dragging={files.dragging ? 'true' : undefined}
          data-expanded={isExpanded ? 'true' : undefined}
          onDragEnter={files.onDragEnter}
          onDragOver={files.onDragOver}
          onDragLeave={files.onDragLeave}
          onDrop={files.onDrop}
        >
          {files.dragging ? (
            <div className="composer-drop-overlay" aria-hidden="true">
              <HelmxIcon name="upload" size={16} />
              <span>{t('composer.dnd.dropHint')}</span>
            </div>
          ) : null}
          {slots.boxBanner}
          {(references?.length || attachments.length > 0 || uploads?.uploadTasks.length) ? (
            <div className="composer-attachments">
              {references?.map((ref) => {
                const iconAndLabel = (
                  <>
                    <HelmxIcon name={ref.icon ?? 'file-text'} size={11} />
                    <span className="composer-file-ref-label">{ref.label}</span>
                  </>
                )
                return (
                  <span key={ref.key} className="composer-file-ref-chip" title={ref.title ?? ref.label}>
                    {ref.onPreview ? <button type="button" className="composer-file-ref-preview" onClick={ref.onPreview}>{iconAndLabel}</button> : iconAndLabel}
                    <ChipRemoveButton label={t('composer.fileRef.removeTitle', { name: ref.label })} disabled={ref.removeDisabled} onClick={ref.onRemove} />
                  </span>
                )
              })}
              {attachments.map((att) => (
                <span key={att.key} className={att.previewUrl !== undefined ? 'attachment-chip attachment-chip-image' : 'attachment-chip'} title={att.name}>
                  {att.previewUrl !== undefined ? (
                    <button type="button" className="composer-att-thumb-btn" aria-label={t('conv.attachment.previewName', { name: att.name })} title={t('conv.attachment.clickToEnlarge', { name: att.name })} onClick={att.onPreview ?? (() => setLightboxAtt({ src: att.previewUrl!, name: att.name }))}>
                      <img src={att.previewUrl} alt={att.name} className="composer-att-thumb-img" />
                    </button>
                  ) : null}
                  {att.previewUrl === undefined && att.onPreview !== undefined ? (
                    <button type="button" className="composer-att-preview-trigger" aria-label={t('conv.attachment.previewName', { name: att.name })} onClick={att.onPreview}>
                      <HelmxIcon name={att.icon} size={11} />
                      <span className="attachment-chip-name">{att.name}</span>
                    </button>
                  ) : (
                    <>
                      {att.previewUrl === undefined ? <HelmxIcon name={att.icon} size={11} /> : null}
                      <span className="attachment-chip-name">{att.name}</span>
                    </>
                  )}
                  <span className="attachment-chip-size mono tabular-nums">{formatBytes(att.size)}</span>
                  {att.badge !== undefined ? <Badge tone={att.badge.tone ?? 'neutral'} className={att.badge.className}>{att.badge.label}</Badge> : null}
                  <ChipRemoveButton label={t('composer.standby.removeAttachmentTitle', { name: att.name })} disabled={att.removeDisabled} onClick={att.onRemove} />
                </span>
              ))}
              {uploads?.uploadTasks.map((task) => {
                const isFailed = task.status === 'failed'
                return (
                  <span key={task.key} className={`attachment-chip composer-upload-task-chip${isFailed ? ' is-failed' : ' is-uploading'}`} title={task.error ?? task.name}>
                    <HelmxIcon name={isFailed ? 'alert-circle' : 'loader'} size={11} className={isFailed ? undefined : 'spin'} />
                    <span className="attachment-chip-name">{task.name}</span>
                    <span className="attachment-chip-size mono tabular-nums">{formatBytes(task.size)}</span>
                    <Badge tone={isFailed ? 'err' : 'neutral'}>{t(isFailed ? 'status.failed' : 'composer.attach.uploadingBadge')}</Badge>
                    {isFailed ? (
                      <IconButton size="xs" variant="ghost" icon="rotate-ccw" label={t('composer.attach.retryUploadTitle', { name: task.name })} title={t('composer.attach.retryUploadTitle', { name: task.name })} className="composer-upload-retry-btn" onClick={() => void uploads.retryUpload(task.key)} />
                    ) : null}
                    <ChipRemoveButton label={t('composer.attach.dismissUploadTitle', { name: task.name })} onClick={() => uploads.dismissUpload(task.key)} />
                  </span>
                )
              })}
            </div>
          ) : null}
          {slots.templateEditor !== undefined ? (
            slots.templateEditor
          ) : (
            <>
              {isExpanded ? (
                <div className="composer-expanded-header">
                  <span className="composer-expanded-title">
                    <HelmxIcon name="maximize-2" size={12} />
                    <span>{t('composer.expand.title')}</span>
                  </span>
                  <span className="composer-expanded-stats tabular-nums">
                    {t('composer.expand.stats', { chars: draft.value.length, lines: draft.value === '' ? 0 : draft.value.split(/\r?\n/).length })}
                  </span>
                  <Button size="xs" variant="ghost" icon="minimize-2" onClick={() => { setExpanded(false); focusComposerInput(textareaRef) }}>
                    {t(hideShortcutHints ? 'composer.expand.closeLabel' : 'composer.expand.close')}
                  </Button>
                </div>
              ) : null}
              <textarea
                aria-label={draft.ariaLabel}
                ref={textareaRef}
                className="composer-textarea selectable"
                data-composer-draft-managed="true"
                role={activePopoverOpen ? 'combobox' : undefined}
                aria-expanded={activePopoverOpen ? true : undefined}
                aria-autocomplete={activePopoverOpen ? 'list' : undefined}
                aria-controls={activeListboxId}
                aria-activedescendant={activeOptionId}
                value={draft.value}
                rows={isExpanded ? 8 : 1}
                readOnly={draft.readOnly ?? false}
                placeholder={typeof draft.placeholder === 'function' ? draft.placeholder(mobile) : draft.placeholder}
                onChange={(e) => draft.onTextChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
                onKeyUp={completions.handleTextareaKeyUp}
                onClick={completions.handleTextareaClick}
                onKeyDown={handleTextareaKeyDown}
                onPaste={files.onPaste}
                enterKeyHint="send"
                spellCheck={false}
              />
              {completions.slashOpen ? (
                <CommandPopover query={completions.popoverQuery} slashItems={completions.slashMenuItems} onPick={completions.applySlashPick} onClose={completions.closeSlashPopover} anchorRef={composerBoxRef} inputRef={textareaRef} listboxId={slashListboxId} onActiveOptionIdChange={setActiveSlashOptionId} slashPrefs={slashPrefs} />
              ) : null}
              <CompletionPopover open={completions.completionOpen} trigger={completions.completionTrigger} snapshot={completions.completionSnapshot} onPick={completions.applyCompletionPick} onSelectCategory={completions.selectCompletionCategory} onClearCategory={completions.clearCompletionCategory} onClose={completions.closeCompletionPopover} anchorRef={composerBoxRef} inputRef={textareaRef} listboxId={completionListboxId} onActiveOptionIdChange={setActiveCompletionOptionId} />
            </>
          )}
          {slots.history !== undefined ? (
            <ComposerHistoryPopover
              {...slots.history}
              open={historyOpen}
              onOpenChange={setHistoryOpen}
              anchorRef={composerBoxRef}
              triggerRef={plusTriggerRef}
              onReturnFocus={() => {
                const triggerEl = plusTriggerRef.current
                if (triggerEl && !triggerEl.disabled) { triggerEl.focus({ preventScroll: true }); return true }
                return false
              }}
            />
          ) : null}
          {hasTemplateItems ? (
            <ComposerTemplatePicker
              open={templatePickerOpen}
              onOpenChange={setTemplatePickerOpen}
              items={templateItems}
              onSelect={(item) => { if (item.template !== undefined) plusMenu.onApplyStarter?.(item.template) }}
              anchorRef={composerBoxRef}
              triggerRef={plusTriggerRef}
              onReturnFocus={returnFromTemplatePicker}
            />
          ) : null}
          {pinnedActions.length > 0 ? (
            <div className="composer-pinned-bar" role="toolbar" aria-label={t('composer.pinned.barAria')}>
              {pinnedActions.map((item) => (
                <span key={item.id} className="composer-pinned-chip">
                  <button
                    type="button"
                    className="composer-pinned-trigger"
                    disabled={draft.readOnly}
                    title={item.hint ?? item.label}
                    onClick={() => {
                      slashPrefs.recordRecent(item.id)
                      if (item.run !== undefined) item.run()
                      else if (item.apply !== undefined) completions.applySlashPick(item.apply)
                    }}
                  >
                    {item.icon !== undefined ? <HelmxIcon name={item.icon} size={11} /> : null}
                    <span>{item.label}</span>
                  </button>
                  <IconButton size="xs" variant="ghost" icon="x" label={t('composer.pinned.unpin', { name: item.label })} title={t('composer.pinned.unpin', { name: item.label })} className="composer-pinned-unpin" onClick={() => slashPrefs.unpin(item.id)} />
                </span>
              ))}
            </div>
          ) : null}
          <div className="composer-toolbar" data-compact-toolbar={isCompactToolbar ? 'true' : undefined}>
            <div className="composer-toolbar-left">
              <DropdownMenuRoot
                open={plusMenuOpen}
                onOpenChange={(next) => {
                  if (next) {
                    menuFlagsRef.current.closedByAction = false
                    menuFlagsRef.current.focusAfterClose = 'none'
                    // Reopening `+` supersedes the pickers it launched, so one list is on screen at a time.
                    setHistoryOpen(false)
                    setTemplatePickerOpen(false)
                  } else menuFlagsRef.current.openedByKeyboard = false
                  setPlusMenuOpen(next)
                }}
              >
                <DropdownMenuTrigger asChild>
                  <IconButton
                    ref={plusTriggerRef}
                    icon={<HelmxIcon name="plus" size={18} />}
                    variant="ghost"
                    size="sm"
                    className="composer-plus-trigger"
                    data-state={plusMenuOpen || historyOpen || templatePickerOpen ? 'open' : 'closed'}
                    aria-label={t('composer.plusMenu.aria')}
                    title={hideShortcutHints ? t('composer.plusMenu.titleMobile') : t('composer.plusMenu.title', { shortcut: COMPOSER_SHORTCUTS.togglePlusMenu })}
                    disabled={plusMenuDisabled}
                  />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  ref={plusMenuContentRef}
                  portalled
                  align="start"
                  side="top"
                  sideOffset={8}
                  className="composer-plus-menu"
                  onEscapeKeyDown={() => { menuFlagsRef.current.closedByAction = false; menuFlagsRef.current.focusAfterClose = 'none' }}
                  onCloseAutoFocus={(event) => {
                    const { focusAfterClose, closedByAction } = menuFlagsRef.current
                    menuFlagsRef.current.focusAfterClose = 'none'
                    menuFlagsRef.current.closedByAction = false
                    if (focusAfterClose === 'history') { event.preventDefault(); setHistoryOpen(true); return }
                    if (focusAfterClose === 'templates') { event.preventDefault(); setTemplatePickerOpen(true); return }
                    if (focusAfterClose === 'end') { event.preventDefault(); focusComposerInput(textareaRef, 'end'); return }
                    if (focusAfterClose === 'preserve-caret') { event.preventDefault(); focusComposerInput(textareaRef); return }
                    const active = document.activeElement
                    if (closedByAction || (active !== null && active !== document.body && active !== document.documentElement)) event.preventDefault()
                  }}
                >
                  {hasQuickSection ? (
                    <>
                      {canUseTextTriggers ? (
                        <>
                          <DropdownMenuItem icon="at-sign" className="composer-plus-menu-mention-item" disabled={draft.readOnly} onSelect={() => { menuFlagsRef.current.closedByAction = true; menuFlagsRef.current.focusAfterClose = 'preserve-caret'; triggerQuickSymbol('@') }}>
                            {t('composer.toolbar.mentionTrigger')}
                          </DropdownMenuItem>
                          <DropdownMenuItem icon="slash" className="composer-plus-menu-slash-item" shortcut={hideShortcutHints ? undefined : <Kbd size="sm" desktopOnly>/</Kbd>} disabled={draft.readOnly} title={t('composer.plusMenu.slashSearchTitle')} onSelect={() => { menuFlagsRef.current.closedByAction = true; menuFlagsRef.current.focusAfterClose = 'preserve-caret'; triggerQuickSymbol('/') }}>
                            {t('composer.toolbar.slashTrigger')}
                          </DropdownMenuItem>
                          {hasTemplateItems ? (
                            <DropdownMenuItem icon="layout-list" className="composer-plus-menu-templates-item" disabled={draft.readOnly || plusMenu.templatesDisabled} title={t('composer.plusMenu.templatesTitle')} onSelect={() => { menuFlagsRef.current.closedByAction = true; menuFlagsRef.current.focusAfterClose = 'templates' }}>
                              {t('composer.plusMenu.templatesItem')}
                            </DropdownMenuItem>
                          ) : null}
                        </>
                      ) : null}
                      {slots.history !== undefined ? (
                        <DropdownMenuItem icon="history" className="composer-plus-menu-history-item" disabled={slots.history.disabled} onSelect={() => { menuFlagsRef.current.closedByAction = true; menuFlagsRef.current.focusAfterClose = 'history' }}>
                          {t('composer.history.buttonTitle')}
                        </DropdownMenuItem>
                      ) : null}
                      {showMenuExpandItem ? (
                        <DropdownMenuItem icon="maximize-2" className="composer-plus-menu-expand-item" shortcut={hideShortcutHints ? undefined : <Kbd size="sm" desktopOnly>{expandShortcutLabel}</Kbd>} onSelect={() => { menuFlagsRef.current.closedByAction = true; menuFlagsRef.current.focusAfterClose = 'preserve-caret'; setExpanded(true) }}>
                          {t('composer.expand.openLabel')}
                        </DropdownMenuItem>
                      ) : null}
                      <DropdownMenuSeparator />
                    </>
                  ) : null}
                  <DropdownMenuItem icon="paperclip" disabled={uploadDisabled} onSelect={() => { menuFlagsRef.current.closedByAction = true; files.openFilePicker() }}>
                    {plusMenu.uploadButtonLabel}
                  </DropdownMenuItem>
                  {hasToolsSection ? (
                    <div className="composer-plus-menu-group">
                      <DropdownMenuSeparator />
                      {plusMenu.renderSlot?.(closePlusMenu)}
                      {plusMenu.commands?.map((cmd) => {
                        const rawShortcut = typeof cmd.spec.shortcut === 'string' ? cmd.spec.shortcut.trim() : ''
                        const formattedShortcut = rawShortcut !== '' ? formatShortcutDisplay(rawShortcut) : undefined
                        const slashHint = cmd.spec.slash !== undefined ? `/${cmd.spec.slash}` : undefined
                        return (
                          <DropdownMenuItem
                            key={`cmd:${cmd.pluginId}/${cmd.spec.id}`}
                            icon={cmd.spec.icon ?? 'terminal'}
                            shortcut={formattedShortcut !== undefined && !hideShortcutHints ? <span className="composer-plus-menu-command-hints">{slashHint !== undefined && <span>{slashHint}</span>}<Kbd size="sm" desktopOnly>{formattedShortcut}</Kbd></span> : slashHint}
                            disabled={plusMenu.commandsDisabled}
                            onSelect={() => { menuFlagsRef.current.closedByAction = true; plusMenu.onRunCommand?.(cmd) }}
                          >
                            {resolveLocalizedText(cmd.spec.title, locale)}
                          </DropdownMenuItem>
                        )
                      })}
                    </div>
                  ) : null}
                  {manageTemplatesItem ? (
                    <>
                      <DropdownMenuSeparator />
                      {manageTemplatesItem}
                    </>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenuRoot>
              {slots.modelPicker}
              {slots.toolbar}
              <input ref={files.fileInputRef} type="file" multiple className="composer-file-input" disabled={uploadDisabled} onChange={files.onFileInputChange} />
            </div>
            <div className="composer-toolbar-right">
              {showToolbarExpandButton ? (
                <IconButton size="sm" variant="ghost" icon="maximize-2" label={expandOpenLabel} title={expandOpenLabel} className="composer-expand-btn" onClick={() => { setExpanded(true); focusComposerInput(textareaRef) }} />
              ) : null}
              {slots.sendControls}
            </div>
          </div>
        </div>
        {slots.statusRow !== undefined ? <ComposerStatusRow>{slots.statusRow}</ComposerStatusRow> : null}
      </div>
      {lightboxAtt !== null ? <ImageLightboxModal src={lightboxAtt.src} alt={lightboxAtt.name} onClose={() => setLightboxAtt(null)} /> : null}
    </div>
  )
}
