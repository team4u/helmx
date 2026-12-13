/**
 * Shared composer shell (.composer-shell / .composer-box / attachment chips /
 * auto-growing textarea / CommandPopover / CompletionPopover / toolbar / status row)
 * consumed by both active-conversation Composer and AgentStandbyPane.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import type { ContextReference, ProfileStarterPrompt, PromptTemplate } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRoot,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  HelmxIcon,
  IconButton,
  Kbd,
  Tooltip,
  formatShortcutDisplay,
  resolveLocalizedText,
  type BadgeTone,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { QualifiedCommand, SlashMenuItem } from '../lib/commands-model.js'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
import { formatBytes } from '../lib/format.js'
import { isImeComposing } from '../lib/ime.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import type { HelmxShortcutDetail } from '../shell/shortcuts-model.js'
import { formatModShortcut } from '../shell/shortcuts-model.js'
import { CommandPopover } from './CommandPopover.js'
import { CompletionPopover } from './CompletionPopover.js'
import type { MergedCompletionItem } from './composer-completion-model.js'
import { focusComposerInput, registerComposerFocusRequestListener } from './composer-controller.js'
import type { InputHistoryItem } from './composer-history-draft.js'
import { ComposerHistoryPopover } from './ComposerHistoryPopover.js'
import {
  isComposerLongDraft,
  useAdaptiveModelTriggerLayout,
  useNarrowComposerContainer,
} from './composer-model-layout.js'
import { resolvePinnedQuickActions, useComposerSlashPrefs } from './composer-slash-prefs.js'
import { ImageLightboxModal } from './ImageLightboxModal.js'
import { COMPOSER_SHORTCUTS } from './keybindings-model.js'
import {
  formatTemplateModelBadge,
  presetOfTemplate,
  templateActionIcon,
  type ApplyStarterOptions,
  type PromptTemplateModelPreset,
} from './prompt-templates-model.js'
import { isCoarseTouchViewport } from './standby-model.js'
import { parsePromptTemplate } from './template-slots-model.js'
import type { CompletionSourceSnapshot } from './use-composer-completion.js'
import { useComposerViewport } from './use-composer-viewport.js'

const HELMX_SHORTCUT_EVENT = 'helmx:shortcut' as const

export interface ComposerAttachmentItem {
  key: string
  name: string
  size: number
  icon: string
  previewUrl?: string
  onPreview?: () => void
  badge?: { label: string; tone?: BadgeTone; className?: string }
  removeDisabled?: boolean
  onRemove: () => void
}

export interface ComposerUploadTaskItem {
  readonly localId: string
  readonly name: string
  readonly size: number
  readonly status: 'uploading' | 'failed'
  readonly error?: string
  readonly onRetry?: () => void
  readonly onDismiss: () => void
}

export interface ComposerReferenceItem {
  key: string
  label: string
  icon?: string
  title?: string
  onPreview?: () => void
  removeDisabled?: boolean
  onRemove: () => void
}

export interface ComposerDraftGroupProps {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  ariaLabel: string
  value: string
  placeholder: string
  readOnly?: boolean
  onTextChange: (value: string, caret: number) => void
  onKeyUp: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
  onClick: (e: React.MouseEvent<HTMLTextAreaElement>) => void
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
  onPaste: (e: React.ClipboardEvent) => void
}

export interface ComposerDndGroupProps {
  dragging: boolean
  onDragEnter: (e: React.DragEvent) => void
  onDragOver: (e: React.DragEvent) => void
  onDragLeave: (e: React.DragEvent) => void
  onDrop: (e: React.DragEvent) => void
}

export interface ComposerPlusMenuGroupProps {
  fileInputRef: React.RefObject<HTMLInputElement | null>
  uploadButtonLabel: string
  uploadDisabled?: boolean
  disabled?: boolean
  onOpenFilePicker: () => void
  onFileInputChange: (e: React.ChangeEvent<HTMLInputElement>) => void
  renderSlot?: (closeMenu: () => void) => React.ReactNode
  commands?: ReadonlyArray<QualifiedCommand>
  commandsDisabled?: boolean
  onRunCommand?: (cmd: QualifiedCommand) => void
  starters?: ReadonlyArray<ProfileStarterPrompt>
  globalTemplates?: ReadonlyArray<PromptTemplate>
  startersDisabled?: boolean
  onApplyStarter?: (
    prompt: string,
    preset?: PromptTemplateModelPreset,
    options?: ApplyStarterOptions,
  ) => void
  onManageTemplates?: () => void
}

export interface ComposerCompletionGroupProps {
  slashOpen: boolean
  popoverQuery: string
  slashMenuItems: SlashMenuItem[]
  onPickSlash: (apply: string) => void
  onCloseSlash: () => void
  completionOpen: boolean
  completionTrigger: '@' | '#' | ':'
  completionSnapshot: CompletionSourceSnapshot
  onPickCompletion: (entry: MergedCompletionItem) => void
  onCloseCompletion: () => void
}

export interface ComposerHistorySlotProps {
  items: ReadonlyArray<InputHistoryItem>
  disabled?: boolean
  onSelect: (text: string, references: ReadonlyArray<ContextReference> | undefined, mode: 'replace' | 'append') => void
}

export interface ComposerSlotsProps {
  aboveBox?: React.ReactNode
  boxBanner?: React.ReactNode
  templateEditor?: React.ReactNode
  modelPicker: React.ReactNode
  toolbar?: React.ReactNode
  history?: ComposerHistorySlotProps
  historyTrigger?: React.ReactNode
  sendControls: React.ReactNode
  statusRow?: React.ReactNode
}

export interface ComposerShortcutScopeProps {
  panel?: 'primary' | 'split'
  active?: boolean
  onRunShortcutCommand?: (pluginId: string, commandId: string, source?: 'shortcut' | 'palette') => void
}

export interface ComposerInputShellProps {
  attachments: ReadonlyArray<ComposerAttachmentItem>
  uploadTasks?: ReadonlyArray<ComposerUploadTaskItem>
  references?: ReadonlyArray<ComposerReferenceItem>
  expandable?: boolean
  draft: ComposerDraftGroupProps
  dnd: ComposerDndGroupProps
  plusMenu: ComposerPlusMenuGroupProps
  completions: ComposerCompletionGroupProps
  slots: ComposerSlotsProps
  shortcuts?: ComposerShortcutScopeProps
}

function matchesShortcutScopeElement(
  el: HTMLElement | null,
  detail: Partial<HelmxShortcutDetail>,
  shortcutPanel: 'primary' | 'split',
): boolean {
  if (el === null || !el.isConnected || !isElementVisibleInDocument(el) || el.closest('[inert], [aria-hidden="true"]') !== null) {
    return false
  }
  const ownerAttr = el.closest('[data-helmx-panel]')?.getAttribute('data-helmx-panel')
  return detail.panel === (ownerAttr === 'primary' || ownerAttr === 'split' ? ownerAttr : shortcutPanel)
}

function ChipRemoveButton({ label, disabled, onClick }: { label: string; disabled?: boolean; onClick: () => void }): React.JSX.Element {
  return (
    <Tooltip content={label} side="top">
      <IconButton icon={<HelmxIcon name="x" size={10} />} variant="ghost" size="xs" aria-label={label} disabled={disabled} onClick={onClick} />
    </Tooltip>
  )
}

function ComposerStatusRow({ children }: { children: React.ReactNode }): React.JSX.Element {
  const rowRef = useRef<HTMLDivElement | null>(null)
  const [overflow, setOverflow] = useState({ left: false, right: false })

  useEffect(() => {
    const el = rowRef.current
    if (el === null) return
    const syncOverflow = (): void => {
      const left = el.scrollLeft > 2
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2
      setOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }))
    }
    let rafId: number | null = null
    const scheduleSync = (): void => {
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        if (rafId !== null) return
        rafId = window.requestAnimationFrame(() => {
          rafId = null
          syncOverflow()
        })
      } else {
        syncOverflow()
      }
    }
    const onWheel = (e: WheelEvent): void => {
      if (el.scrollWidth <= el.clientWidth + 1 || e.deltaY === 0 || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return
      const prev = el.scrollLeft
      el.scrollLeft += e.deltaY
      if (el.scrollLeft !== prev) e.preventDefault()
    }

    syncOverflow()
    el.addEventListener('scroll', syncOverflow, { passive: true })
    el.addEventListener('wheel', onWheel, { passive: false })
    const hasWindow = typeof window !== 'undefined'
    if (hasWindow) window.addEventListener('resize', syncOverflow)
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(syncOverflow) : null
    ro?.observe(el)
    const mo = typeof MutationObserver === 'function' ? new MutationObserver(scheduleSync) : null
    mo?.observe(el, { childList: true, subtree: true, characterData: true, attributes: false })
    return () => {
      el.removeEventListener('scroll', syncOverflow)
      el.removeEventListener('wheel', onWheel)
      if (hasWindow) window.removeEventListener('resize', syncOverflow)
      ro?.disconnect()
      mo?.disconnect()
      if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId)
      }
    }
  }, [])

  return (
    <div ref={rowRef} className="composer-status-row" data-overflow-left={overflow.left ? 'true' : undefined} data-overflow-right={overflow.right ? 'true' : undefined}>
      {children}
    </div>
  )
}

export function ComposerInputShell({
  attachments,
  uploadTasks,
  references,
  expandable = true,
  draft,
  dnd,
  plusMenu,
  completions,
  slots,
  shortcuts,
}: ComposerInputShellProps): React.JSX.Element {
  const { locale, t } = useWebLocale()
  const shellRef = useRef<HTMLDivElement | null>(null)
  const composerBoxRef = useRef<HTMLDivElement | null>(null)
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const plusTriggerRef = useRef<HTMLButtonElement | null>(null)
  const plusMenuContentRef = useRef<HTMLDivElement | null>(null)
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [textareaOverflowing, setTextareaOverflowing] = useState(false)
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
  useComposerViewport({ shellRef, composerBoxRef })
  const isMobileShell = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const isCoarseTouch = isCoarseTouchViewport()
  const hideShortcutHints = isMobileShell || isCoarseTouch
  const isNarrowContainer = useNarrowComposerContainer(composerBoxRef)
  const isCompactToolbar = isMobileShell || isNarrowContainer
  useAdaptiveModelTriggerLayout(toolbarRef)

  const canExpand = expandable && slots.templateEditor === undefined
  const isExpanded = canExpand && expanded
  const expandShortcutLabel = formatModShortcut('Shift+E')

  useLayoutEffect(() => {
    if (!canExpand || isExpanded) {
      setTextareaOverflowing(false)
      return
    }
    const el = draft.textareaRef.current
    const overflowing = el !== null && el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 2
    setTextareaOverflowing((prev) => (prev === overflowing ? prev : overflowing))
  }, [canExpand, draft.textareaRef, draft.value, isCompactToolbar, isExpanded])

  const isLongDraft = canExpand && (textareaOverflowing || isComposerLongDraft(draft.value, draft.textareaRef.current))
  const showToolbarExpandButton = canExpand && (!isCompactToolbar || isExpanded || isLongDraft)

  useEffect(() => {
    if (lightboxAtt !== null && !attachments.some((att) => att.previewUrl === lightboxAtt.src)) setLightboxAtt(null)
  }, [attachments, lightboxAtt])

  const plusMenuOpenRef = useRef(plusMenuOpen)
  plusMenuOpenRef.current = plusMenuOpen
  const menuFlagsRef = useRef<{
    closedByAction: boolean
    openedByKeyboard: boolean
    closeFocusTextarea: 'none' | 'preserve-caret' | 'end'
  }>({ closedByAction: false, openedByKeyboard: false, closeFocusTextarea: 'none' })

  const closePlusMenu = useCallback(() => {
    menuFlagsRef.current = { closedByAction: true, openedByKeyboard: false, closeFocusTextarea: 'none' }
    setPlusMenuOpen(false)
  }, [])

  const shortcutPanel = shortcuts?.panel ?? 'primary'
  const shortcutActive = shortcuts?.active ?? true
  const onRunShortcutCommandRef = useRef(shortcuts?.onRunShortcutCommand)
  onRunShortcutCommandRef.current = shortcuts?.onRunShortcutCommand
  const plusMenuDisabled = plusMenu.disabled ?? false
  const uploadDisabled = plusMenu.uploadDisabled ?? false
  const menuCommandsDisabled = plusMenu.commandsDisabled ?? false
  const startersDisabled = plusMenu.startersDisabled ?? false
  const { textareaRef } = draft

  useEffect(() => {
    if (!shortcutActive || typeof window === 'undefined') return
    const onShortcut = (event: Event): void => {
      const detail = (event as CustomEvent<Partial<HelmxShortcutDetail> | undefined>).detail
      if (!detail) return
      if (detail.action === 'run-plugin-command') {
        if (typeof detail.pluginId === 'string' && typeof detail.commandId === 'string' && matchesShortcutScopeElement(composerBoxRef.current, detail, shortcutPanel)) {
          onRunShortcutCommandRef.current?.(detail.pluginId, detail.commandId, detail.source)
        }
        return
      }
      if (detail.action !== 'toggle-plus-menu') return
      const triggerEl = plusTriggerRef.current
      if (plusMenuDisabled || triggerEl === null || triggerEl.disabled || !matchesShortcutScopeElement(triggerEl, detail, shortcutPanel)) return
      if (plusMenuOpenRef.current) {
        menuFlagsRef.current = { closedByAction: true, openedByKeyboard: false, closeFocusTextarea: 'end' }
        setPlusMenuOpen(false)
        focusComposerInput(textareaRef)
      } else {
        menuFlagsRef.current = { closedByAction: false, openedByKeyboard: true, closeFocusTextarea: 'none' }
        setPlusMenuOpen(true)
      }
    }
    window.addEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
    return () => window.removeEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
  }, [shortcutActive, shortcutPanel, plusMenuDisabled, textareaRef])

  useEffect(() => {
    if (!plusMenuOpen || !menuFlagsRef.current.openedByKeyboard) return
    menuFlagsRef.current.openedByKeyboard = false
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return
    const rafId = window.requestAnimationFrame(() => {
      const content = plusMenuContentRef.current
      if (content === null) return
      const target = content.querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled]):not([aria-disabled="true"])') ?? content
      if (document.activeElement !== target) target.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [plusMenuOpen])

  useEffect(() => {
    registerComposerFocusRequestListener(textareaRef, () => {
      if (plusMenuOpenRef.current) menuFlagsRef.current.closeFocusTextarea = 'end'
    })
    return () => registerComposerFocusRequestListener(textareaRef, null)
  }, [textareaRef])

  const hasCompactTopSection = isCompactToolbar && (slots.templateEditor === undefined || slots.history !== undefined || canExpand)

  const hasToolsSection = plusMenu.renderSlot !== undefined || (plusMenu.commands !== undefined && plusMenu.commands.length > 0)
  const hasProfileStarters = Boolean(plusMenu.starters?.length && plusMenu.onApplyStarter)
  const hasGlobalTemplates = Boolean(plusMenu.globalTemplates?.length && plusMenu.onApplyStarter)
  const hasAnyTemplates = hasProfileStarters || hasGlobalTemplates
  const canQuickSlashSearch = draft.value === '' && slots.templateEditor === undefined && !draft.readOnly && !plusMenuDisabled && !startersDisabled
  const activePopoverOpen = completions.slashOpen || completions.completionOpen
  const activeListboxId = completions.slashOpen
    ? slashListboxId
    : completions.completionOpen
      ? completionListboxId
      : undefined
  const activeOptionId = completions.slashOpen
    ? activeSlashOptionId
    : completions.completionOpen
      ? activeCompletionOptionId
      : undefined

  const templateScopeLabels = { session: t('composer.model.defaultModeLabel'), nextTurn: t('composer.model.nextTurnModeLabel') }
  const renderTemplateMenuItem = (itemKey: string, template: ProfileStarterPrompt | PromptTemplate): React.JSX.Element => {
    const parsed = parsePromptTemplate(template.prompt)
    const isAutoSend = !parsed.hasSlots && template.autoSend === true
    const modelBadge = formatTemplateModelBadge(template, templateScopeLabels)
    return (
      <DropdownMenuItem
        key={itemKey}
        icon={templateActionIcon(parsed.hasSlots, template.autoSend)}
        trailing={
          parsed.hasSlots || isAutoSend || modelBadge !== undefined ? (
            <span className="composer-starter-trailing">
              {isAutoSend ? <Badge tone="neutral" className="composer-starter-auto-send-badge">{t('composer.starter.autoSendBadge')}</Badge> : null}
              {modelBadge !== undefined ? <Badge tone="neutral" className="composer-starter-model-badge mono">{modelBadge}</Badge> : null}
              {parsed.hasSlots ? <Badge tone="neutral" className="composer-starter-slot-badge">{t('composer.starter.slotsCount', { count: parsed.slots.length })}</Badge> : null}
            </span>
          ) : undefined
        }
        disabled={startersDisabled}
        onSelect={() => {
          menuFlagsRef.current.closedByAction = true
          plusMenu.onApplyStarter?.(
            template.prompt,
            presetOfTemplate(template),
            isAutoSend ? { autoSend: true } : undefined,
          )
        }}
      >
        {template.label}
      </DropdownMenuItem>
    )
  }

  const triggerQuickSymbol = useCallback(
    (symbol: '@' | '/'): void => {
      if (draft.readOnly || slots.templateEditor !== undefined) return
      if (symbol === '/' && completions.slashOpen) {
        completions.onCloseSlash()
        focusComposerInput(textareaRef)
        return
      }
      if (symbol === '@' && completions.completionOpen && completions.completionTrigger === '@') {
        completions.onCloseCompletion()
        focusComposerInput(textareaRef)
        return
      }
      const el = textareaRef.current
      const value = draft.value
      const start = el?.selectionStart ?? value.length
      const end = el?.selectionEnd ?? start
      const prevChar = start > 0 ? value[start - 1]! : ''
      const needsSpace = prevChar !== '' && !/\s/.test(prevChar)
      const insertion = needsSpace ? ` ${symbol}` : symbol
      const nextValue = `${value.slice(0, start)}${insertion}${value.slice(end)}`
      const nextCaret = start + insertion.length
      draft.onTextChange(nextValue, nextCaret)
      requestAnimationFrame(() => {
        const target = textareaRef.current
        if (target === null) return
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

  const expandedCharCount = draft.value.length
  const expandedLineCount = draft.value === '' ? 0 : draft.value.split(/\r?\n/).length

  return (
    <div ref={shellRef} className="composer-shell">
      <div className="composer-inner">
        {slots.aboveBox}
        <div
          className="composer-box"
          ref={composerBoxRef}
          data-dragging={dnd.dragging ? 'true' : undefined}
          data-expanded={isExpanded ? 'true' : undefined}
          onDragEnter={dnd.onDragEnter}
          onDragOver={dnd.onDragOver}
          onDragLeave={dnd.onDragLeave}
          onDrop={dnd.onDrop}
        >
          {dnd.dragging ? (
            <div className="composer-drop-overlay" aria-hidden="true">
              <HelmxIcon name="upload" size={16} />
              <span>{t('composer.dnd.dropHint')}</span>
            </div>
          ) : null}
          {slots.boxBanner}
          {(references && references.length > 0) || attachments.length > 0 || (uploadTasks && uploadTasks.length > 0) ? (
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
                    {ref.onPreview ? (
                      <button type="button" className="composer-file-ref-preview" onClick={ref.onPreview}>{iconAndLabel}</button>
                    ) : (
                      iconAndLabel
                    )}
                    <ChipRemoveButton label={t('composer.fileRef.removeTitle', { name: ref.label })} disabled={ref.removeDisabled} onClick={ref.onRemove} />
                  </span>
                )
              })}
              {attachments.map((att) => (
                <span key={att.key} className={att.previewUrl !== undefined ? 'attachment-chip attachment-chip-image' : 'attachment-chip'} title={att.name}>
                  {att.previewUrl !== undefined ? (
                    <button
                      type="button"
                      className="composer-att-thumb-btn"
                      aria-label={t('conv.attachment.previewName', { name: att.name })}
                      title={t('conv.attachment.clickToEnlarge', { name: att.name })}
                      onClick={() => setLightboxAtt({ src: att.previewUrl!, name: att.name })}
                    >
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
              {uploadTasks?.map((task) => {
                const isFailed = task.status === 'failed'
                return (
                  <span
                    key={task.localId}
                    className={`attachment-chip composer-upload-task-chip${isFailed ? ' is-failed' : ' is-uploading'}`}
                    title={task.error ?? task.name}
                  >
                    <HelmxIcon name={isFailed ? 'alert-circle' : 'loader'} size={11} className={isFailed ? undefined : 'spin'} />
                    <span className="attachment-chip-name">{task.name}</span>
                    <span className="attachment-chip-size mono tabular-nums">{formatBytes(task.size)}</span>
                    <Badge tone={isFailed ? 'err' : 'neutral'}>
                      {t(isFailed ? 'composer.attach.failedBadge' : 'composer.attach.uploadingBadge')}
                    </Badge>
                    {isFailed && task.onRetry !== undefined ? (
                      <IconButton
                        size="xs"
                        variant="ghost"
                        icon="rotate-ccw"
                        label={t('composer.attach.retryUploadTitle', { name: task.name })}
                        title={t('composer.attach.retryUploadTitle', { name: task.name })}
                        className="composer-upload-retry-btn"
                        onClick={task.onRetry}
                      />
                    ) : null}
                    <ChipRemoveButton
                      label={t('composer.attach.dismissUploadTitle', { name: task.name })}
                      onClick={task.onDismiss}
                    />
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
                    {t('composer.expand.stats', { chars: expandedCharCount, lines: expandedLineCount })}
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    icon="minimize-2"
                    onClick={() => {
                      setExpanded(false)
                      focusComposerInput(textareaRef)
                    }}
                  >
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
                placeholder={draft.placeholder}
                onChange={(e) => draft.onTextChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
                onKeyUp={draft.onKeyUp}
                onClick={draft.onClick}
                onKeyDown={handleTextareaKeyDown}
                onPaste={draft.onPaste}
                enterKeyHint="send"
                spellCheck={false}
              />
              {completions.slashOpen ? (
                <CommandPopover
                  query={completions.popoverQuery}
                  slashItems={completions.slashMenuItems}
                  onPick={completions.onPickSlash}
                  onClose={completions.onCloseSlash}
                  anchorRef={composerBoxRef}
                  inputRef={textareaRef}
                  listboxId={slashListboxId}
                  onActiveOptionIdChange={setActiveSlashOptionId}
                  slashPrefs={slashPrefs}
                />
              ) : null}
              <CompletionPopover
                open={completions.completionOpen}
                trigger={completions.completionTrigger}
                snapshot={completions.completionSnapshot}
                onPick={completions.onPickCompletion}
                onClose={completions.onCloseCompletion}
                anchorRef={composerBoxRef}
                inputRef={textareaRef}
                listboxId={completionListboxId}
                onActiveOptionIdChange={setActiveCompletionOptionId}
              />
            </>
          )}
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
                      if (item.run !== undefined) {
                        item.run()
                      } else if (item.apply !== undefined) {
                        completions.onPickSlash(item.apply)
                      }
                    }}
                  >
                    {item.icon !== undefined ? <HelmxIcon name={item.icon} size={11} /> : null}
                    <span>{item.label}</span>
                  </button>
                  <IconButton
                    size="xs"
                    variant="ghost"
                    icon="x"
                    label={t('composer.pinned.unpin', { name: item.label })}
                    title={t('composer.pinned.unpin', { name: item.label })}
                    className="composer-pinned-unpin"
                    onClick={() => slashPrefs.unpin(item.id)}
                  />
                </span>
              ))}
            </div>
          ) : null}
          <div
            ref={toolbarRef}
            className="composer-toolbar"
            data-compact-toolbar={isCompactToolbar ? 'true' : undefined}
          >
            <div className="composer-toolbar-left">
              <DropdownMenuRoot
                open={plusMenuOpen}
                onOpenChange={(next) => {
                  if (next) {
                    menuFlagsRef.current.closedByAction = false
                    menuFlagsRef.current.closeFocusTextarea = 'none'
                  } else {
                    menuFlagsRef.current.openedByKeyboard = false
                  }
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
                    aria-label={t('composer.plusMenu.aria')}
                    title={
                      hideShortcutHints
                        ? t('composer.plusMenu.titleMobile')
                        : t('composer.plusMenu.title', { shortcut: COMPOSER_SHORTCUTS.togglePlusMenu })
                    }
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
                  onEscapeKeyDown={() => {
                    menuFlagsRef.current.closedByAction = false
                    menuFlagsRef.current.closeFocusTextarea = 'none'
                  }}
                  onCloseAutoFocus={(event) => {
                    const { closeFocusTextarea, closedByAction } = menuFlagsRef.current
                    menuFlagsRef.current.closeFocusTextarea = 'none'
                    menuFlagsRef.current.closedByAction = false
                    if (closeFocusTextarea === 'end') {
                      event.preventDefault()
                      focusComposerInput(textareaRef, 'end')
                      return
                    }
                    if (closeFocusTextarea === 'preserve-caret') {
                      event.preventDefault()
                      focusComposerInput(textareaRef)
                      return
                    }
                    const active = document.activeElement
                    if (closedByAction || (active !== null && active !== document.body && active !== document.documentElement)) {
                      event.preventDefault()
                    }
                  }}
                >
                  {hasCompactTopSection ? (
                    <>
                      {slots.templateEditor === undefined ? (
                        <>
                          <DropdownMenuItem
                            icon="at-sign"
                            className="composer-plus-menu-mention-item"
                            disabled={draft.readOnly}
                            onSelect={() => {
                              menuFlagsRef.current.closedByAction = true
                              menuFlagsRef.current.closeFocusTextarea = 'preserve-caret'
                              triggerQuickSymbol('@')
                            }}
                          >
                            {t('composer.toolbar.mentionTrigger')}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            icon="slash"
                            className="composer-plus-menu-slash-item"
                            shortcut={hideShortcutHints ? undefined : <Kbd size="sm" desktopOnly>/</Kbd>}
                            disabled={draft.readOnly}
                            title={t('composer.plusMenu.slashSearchTitle')}
                            onSelect={() => {
                              menuFlagsRef.current.closedByAction = true
                              menuFlagsRef.current.closeFocusTextarea = 'preserve-caret'
                              triggerQuickSymbol('/')
                            }}
                          >
                            {t('composer.toolbar.slashTrigger')}
                          </DropdownMenuItem>
                        </>
                      ) : null}
                      {slots.history !== undefined ? (
                        <DropdownMenuItem
                          icon="history"
                          className="composer-plus-menu-history-item"
                          disabled={slots.history.disabled}
                          onSelect={() => {
                            menuFlagsRef.current.closedByAction = true
                            menuFlagsRef.current.closeFocusTextarea = 'none'
                            setHistoryOpen(true)
                          }}
                        >
                          {t('composer.history.buttonTitle')}
                        </DropdownMenuItem>
                      ) : null}
                      {canExpand ? (
                        <DropdownMenuItem
                          icon={isExpanded ? 'minimize-2' : 'maximize-2'}
                          className="composer-plus-menu-expand-item"
                          shortcut={
                            hideShortcutHints
                              ? undefined
                              : <Kbd size="sm" desktopOnly>{isExpanded ? 'Esc' : expandShortcutLabel}</Kbd>
                          }
                          onSelect={() => {
                            menuFlagsRef.current.closedByAction = true
                            menuFlagsRef.current.closeFocusTextarea = 'preserve-caret'
                            setExpanded((prev) => !prev)
                          }}
                        >
                          {t(isExpanded ? 'composer.expand.closeLabel' : 'composer.expand.openLabel')}
                        </DropdownMenuItem>
                      ) : null}
                      <DropdownMenuSeparator />
                    </>
                  ) : null}
                  <DropdownMenuItem
                    icon="paperclip"
                    disabled={uploadDisabled}
                    onSelect={() => {
                      menuFlagsRef.current.closedByAction = true
                      plusMenu.onOpenFilePicker()
                    }}
                  >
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
                            shortcut={
                              formattedShortcut !== undefined && !hideShortcutHints ? (
                                <span className="composer-plus-menu-command-hints">
                                  {slashHint !== undefined && <span>{slashHint}</span>}
                                  <Kbd size="sm" desktopOnly>{formattedShortcut}</Kbd>
                                </span>
                              ) : (
                                slashHint
                              )
                            }
                            disabled={menuCommandsDisabled}
                            onSelect={() => {
                              menuFlagsRef.current.closedByAction = true
                              plusMenu.onRunCommand?.(cmd)
                            }}
                          >
                            {resolveLocalizedText(cmd.spec.title, locale)}
                          </DropdownMenuItem>
                        )
                      })}
                    </div>
                  ) : null}
                  {hasAnyTemplates ? (
                    <>
                      <DropdownMenuSeparator />
                      <div className="composer-plus-menu-templates-scroll">
                        {hasProfileStarters ? (
                          <DropdownMenuGroup className="composer-plus-menu-starters">
                            <DropdownMenuLabel>
                              {t(hasGlobalTemplates ? 'composer.plusMenu.profileTemplatesHeading' : 'composer.plusMenu.startersHeading')}
                            </DropdownMenuLabel>
                            {plusMenu.starters!.map((starter, index) => renderTemplateMenuItem(`starter:${index}:${starter.label}`, starter))}
                          </DropdownMenuGroup>
                        ) : null}
                        {hasGlobalTemplates ? (
                          <>
                            {hasProfileStarters ? <DropdownMenuSeparator /> : null}
                            <DropdownMenuGroup className="composer-plus-menu-global-templates">
                              <DropdownMenuLabel>
                                {t('composer.plusMenu.globalTemplatesHeading')}
                              </DropdownMenuLabel>
                              {plusMenu.globalTemplates!.map((tpl) => renderTemplateMenuItem(`global-tpl:${tpl.id}`, tpl))}
                            </DropdownMenuGroup>
                          </>
                        ) : null}
                      </div>
                      <DropdownMenuSeparator />
                      {!isCompactToolbar ? (
                        <DropdownMenuItem
                          icon="search"
                          className="composer-plus-menu-slash-item"
                          shortcut={hideShortcutHints ? undefined : <Kbd size="sm" desktopOnly>/</Kbd>}
                          disabled={!canQuickSlashSearch}
                          title={t('composer.plusMenu.slashSearchTitle')}
                          onSelect={() => {
                            menuFlagsRef.current.closeFocusTextarea = 'end'
                            menuFlagsRef.current.closedByAction = true
                            draft.onTextChange('/', 1)
                          }}
                        >
                          {t('composer.plusMenu.slashSearchHint')}
                        </DropdownMenuItem>
                      ) : null}
                      {plusMenu.onManageTemplates !== undefined ? (
                        <DropdownMenuItem
                          icon="sliders"
                          className="composer-plus-menu-manage-item"
                          title={t('composer.plusMenu.manageTemplatesTitle')}
                          onSelect={() => {
                            menuFlagsRef.current.closedByAction = true
                            plusMenu.onManageTemplates?.()
                          }}
                        >
                          {t('composer.plusMenu.manageTemplatesItem')}
                        </DropdownMenuItem>
                      ) : null}
                    </>
                  ) : plusMenu.onManageTemplates !== undefined ? (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        icon="sliders"
                        className="composer-plus-menu-manage-item"
                        title={t('composer.plusMenu.manageTemplatesTitle')}
                        onSelect={() => {
                          menuFlagsRef.current.closedByAction = true
                          plusMenu.onManageTemplates?.()
                        }}
                      >
                        {t('composer.plusMenu.manageTemplatesItem')}
                      </DropdownMenuItem>
                    </>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenuRoot>
              {slots.modelPicker}
              {!isCompactToolbar && slots.templateEditor === undefined ? (
                <span className="composer-quick-triggers">
                  <IconButton
                    size="sm"
                    variant="ghost"
                    icon="at-sign"
                    disabled={draft.readOnly}
                    label={t('composer.toolbar.mentionTrigger')}
                    title={t('composer.toolbar.mentionTrigger')}
                    className="composer-quick-trigger-btn"
                    onClick={() => triggerQuickSymbol('@')}
                  />
                  <IconButton
                    size="sm"
                    variant="ghost"
                    icon="slash"
                    disabled={draft.readOnly}
                    label={t('composer.toolbar.slashTrigger')}
                    title={t('composer.toolbar.slashTrigger')}
                    className="composer-quick-trigger-btn"
                    onClick={() => triggerQuickSymbol('/')}
                  />
                </span>
              ) : null}
              {slots.history !== undefined ? (
                <ComposerHistoryPopover
                  items={slots.history.items}
                  disabled={slots.history.disabled}
                  onSelect={slots.history.onSelect}
                  open={historyOpen}
                  onOpenChange={setHistoryOpen}
                  showTrigger={!isCompactToolbar}
                  anchorRef={isCompactToolbar ? composerBoxRef : undefined}
                  onReturnFocus={() => {
                    const triggerEl = plusTriggerRef.current
                    if (triggerEl !== null && !triggerEl.disabled) {
                      triggerEl.focus({ preventScroll: true })
                      return true
                    }
                    return false
                  }}
                />
              ) : !isCompactToolbar ? (
                slots.historyTrigger
              ) : null}
              {slots.toolbar}
              <input ref={plusMenu.fileInputRef} type="file" multiple className="composer-file-input" disabled={uploadDisabled} onChange={plusMenu.onFileInputChange} />
            </div>
            <div className="composer-toolbar-right">
              {showToolbarExpandButton ? (
                <IconButton
                  size="sm"
                  variant="ghost"
                  icon={isExpanded ? 'minimize-2' : 'maximize-2'}
                  active={isExpanded}
                  label={
                    hideShortcutHints
                      ? t(isExpanded ? 'composer.expand.closeLabel' : 'composer.expand.openLabel')
                      : t(isExpanded ? 'composer.expand.close' : 'composer.expand.open', { shortcut: expandShortcutLabel })
                  }
                  title={
                    hideShortcutHints
                      ? t(isExpanded ? 'composer.expand.closeLabel' : 'composer.expand.openLabel')
                      : t(isExpanded ? 'composer.expand.close' : 'composer.expand.open', { shortcut: expandShortcutLabel })
                  }
                  className="composer-expand-btn"
                  onClick={() => {
                    setExpanded((prev) => !prev)
                    focusComposerInput(textareaRef)
                  }}
                />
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
