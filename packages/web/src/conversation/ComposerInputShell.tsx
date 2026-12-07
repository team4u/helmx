/**
 * Shared composer shell (.composer-shell / .composer-box / attachment chips /
 * auto-growing textarea / CommandPopover / CompletionPopover / toolbar / status row)
 * consumed by both active-conversation Composer and AgentStandbyPane.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { ProfileStarterPrompt, PromptTemplate } from '@helmx/protocol/browser'
import {
  Badge,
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
import type { HelmxShortcutDetail } from '../shell/shortcuts-model.js'
import { CommandPopover } from './CommandPopover.js'
import { CompletionPopover } from './CompletionPopover.js'
import type { MergedCompletionItem } from './composer-completion-model.js'
import {
  focusComposerInput,
  registerComposerFocusRequestListener,
} from './composer-controller.js'
import { ImageLightboxModal } from './ImageLightboxModal.js'
import { COMPOSER_SHORTCUTS } from './keybindings-model.js'
import {
  formatTemplateModelBadge,
  presetOfTemplate,
  type PromptTemplateModelPreset,
} from './prompt-templates-model.js'
import { parsePromptTemplate } from './template-slots-model.js'
import type { CompletionSourceSnapshot } from './use-composer-completion.js'

const HELMX_SHORTCUT_EVENT = 'helmx:shortcut' as const

export interface ComposerAttachmentItem {
  key: string
  name: string
  size: number
  icon: string
  previewUrl?: string
  onPreview?: () => void
  badge?: {
    label: string
    tone?: BadgeTone
    className?: string
  }
  removeDisabled?: boolean
  onRemove: () => void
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
  onApplyStarter?: (prompt: string, preset?: PromptTemplateModelPreset) => void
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

export interface ComposerSlotsProps {
  aboveBox?: React.ReactNode
  boxBanner?: React.ReactNode
  /** Interactive template slot editor replacing the plain textarea while a template session is active. */
  templateEditor?: React.ReactNode
  modelPicker: React.ReactNode
  toolbar?: React.ReactNode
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
  references?: ReadonlyArray<ComposerReferenceItem>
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
  if (el === null || !el.isConnected) return false
  if (!isElementVisibleInDocument(el) || el.closest('[inert], [aria-hidden="true"]') !== null) {
    return false
  }
  const ownerAttr = el.closest('[data-helmx-panel]')?.getAttribute('data-helmx-panel')
  const resolvedPanel = ownerAttr === 'primary' || ownerAttr === 'split' ? ownerAttr : shortcutPanel
  return detail.panel === resolvedPanel
}

function ComposerStatusRow({ children }: { children: React.ReactNode }): React.JSX.Element {
  const rowRef = useRef<HTMLDivElement | null>(null)
  const [overflow, setOverflow] = useState<{ left: boolean; right: boolean }>({ left: false, right: false })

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
        return
      }
      syncOverflow()
    }

    const onWheel = (e: WheelEvent): void => {
      if (el.scrollWidth <= el.clientWidth + 1) return
      if (e.deltaY === 0 || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return
      const prev = el.scrollLeft
      el.scrollLeft += e.deltaY
      if (el.scrollLeft !== prev) {
        e.preventDefault()
      }
    }

    syncOverflow()
    el.addEventListener('scroll', syncOverflow, { passive: true })
    el.addEventListener('wheel', onWheel, { passive: false })

    const hasWindow = typeof window !== 'undefined'
    if (hasWindow) {
      window.addEventListener('resize', syncOverflow)
    }
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(syncOverflow) : null
    ro?.observe(el)
    const mo =
      typeof MutationObserver === 'function'
        ? new MutationObserver(scheduleSync)
        : null
    mo?.observe(el, { childList: true, subtree: true, characterData: true, attributes: false })

    return () => {
      el.removeEventListener('scroll', syncOverflow)
      el.removeEventListener('wheel', onWheel)
      if (hasWindow) {
        window.removeEventListener('resize', syncOverflow)
      }
      ro?.disconnect()
      mo?.disconnect()
      if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId)
      }
    }
  }, [])

  return (
    <div
      ref={rowRef}
      className="composer-status-row"
      data-overflow-left={overflow.left ? 'true' : undefined}
      data-overflow-right={overflow.right ? 'true' : undefined}
    >
      {children}
    </div>
  )
}

export function ComposerInputShell({
  attachments,
  references,
  draft,
  dnd,
  plusMenu,
  completions,
  slots,
  shortcuts,
}: ComposerInputShellProps): React.JSX.Element {
  const { locale, t } = useWebLocale()
  const composerBoxRef = useRef<HTMLDivElement | null>(null)
  const plusTriggerRef = useRef<HTMLButtonElement | null>(null)
  const plusMenuContentRef = useRef<HTMLDivElement | null>(null)
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const [lightboxAtt, setLightboxAtt] = useState<{ src: string; name: string } | null>(null)

  useEffect(() => {
    if (lightboxAtt !== null && !attachments.some((att) => att.previewUrl === lightboxAtt.src)) {
      setLightboxAtt(null)
    }
  }, [attachments, lightboxAtt])
  const plusMenuOpenRef = useRef(plusMenuOpen)
  plusMenuOpenRef.current = plusMenuOpen
  const plusMenuClosedByActionRef = useRef(false)
  const plusMenuOpenedByKeyboardRef = useRef(false)
  const plusMenuCloseFocusTextareaRef = useRef(false)
  const closePlusMenu = useCallback(() => {
    plusMenuOpenedByKeyboardRef.current = false
    plusMenuCloseFocusTextareaRef.current = false
    plusMenuClosedByActionRef.current = true
    setPlusMenuOpen(false)
  }, [])

  const shortcutPanel = shortcuts?.panel ?? 'primary'
  const shortcutActive = shortcuts?.active ?? true
  const onRunShortcutCommandRef = useRef(shortcuts?.onRunShortcutCommand)
  onRunShortcutCommandRef.current = shortcuts?.onRunShortcutCommand
  const plusMenuDisabled = plusMenu.disabled ?? false
  const uploadDisabled = plusMenu.uploadDisabled ?? false
  const menuCommandsDisabled = plusMenu.commandsDisabled ?? false
  const { textareaRef } = draft

  useEffect(() => {
    if (!shortcutActive || typeof window === 'undefined') return
    const onShortcut = (event: Event): void => {
      const detail = (event as CustomEvent<Partial<HelmxShortcutDetail> | undefined>).detail
      if (detail === undefined || detail === null) return
      if (detail.action === 'run-plugin-command') {
        if (typeof detail.pluginId !== 'string' || typeof detail.commandId !== 'string') return
        if (!matchesShortcutScopeElement(composerBoxRef.current, detail, shortcutPanel)) {
          return
        }
        onRunShortcutCommandRef.current?.(detail.pluginId, detail.commandId, detail.source)
        return
      }
      if (detail.action !== 'toggle-plus-menu') return
      const triggerEl = plusTriggerRef.current
      if (plusMenuDisabled || triggerEl === null || triggerEl.disabled) return
      if (!matchesShortcutScopeElement(triggerEl, detail, shortcutPanel)) {
        return
      }

      if (plusMenuOpenRef.current) {
        plusMenuOpenedByKeyboardRef.current = false
        plusMenuClosedByActionRef.current = true
        plusMenuCloseFocusTextareaRef.current = true
        setPlusMenuOpen(false)
        focusComposerInput(textareaRef)
      } else {
        plusMenuClosedByActionRef.current = false
        plusMenuCloseFocusTextareaRef.current = false
        plusMenuOpenedByKeyboardRef.current = true
        setPlusMenuOpen(true)
      }
    }
    window.addEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
    return () => window.removeEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
  }, [shortcutActive, shortcutPanel, plusMenuDisabled, textareaRef])

  useEffect(() => {
    if (!plusMenuOpen || !plusMenuOpenedByKeyboardRef.current) return
    plusMenuOpenedByKeyboardRef.current = false
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return
    const rafId = window.requestAnimationFrame(() => {
      const content = plusMenuContentRef.current
      if (content === null) return
      const firstItem = content.querySelector<HTMLElement>(
        '[role="menuitem"]:not([data-disabled]):not([aria-disabled="true"])',
      )
      const target = firstItem ?? content
      if (document.activeElement !== target) {
        target.focus({ preventScroll: true })
      }
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [plusMenuOpen])
  const hasToolsSection =
    plusMenu.renderSlot !== undefined || (plusMenu.commands !== undefined && plusMenu.commands.length > 0)
  const hasProfileStartersSection =
    plusMenu.starters !== undefined &&
    plusMenu.starters.length > 0 &&
    plusMenu.onApplyStarter !== undefined
  const hasGlobalTemplatesSection =
    plusMenu.globalTemplates !== undefined &&
    plusMenu.globalTemplates.length > 0 &&
    plusMenu.onApplyStarter !== undefined
  const startersDisabled = plusMenu.startersDisabled ?? false
  const hasAnyTemplates = hasProfileStartersSection || hasGlobalTemplatesSection
  const canQuickSlashSearch =
    draft.value === '' &&
    slots.templateEditor === undefined &&
    !draft.readOnly &&
    !plusMenuDisabled &&
    !startersDisabled

  useEffect(() => {
    registerComposerFocusRequestListener(textareaRef, () => {
      if (plusMenuOpenRef.current) {
        plusMenuCloseFocusTextareaRef.current = true
      }
    })
    return () => {
      registerComposerFocusRequestListener(textareaRef, null)
    }
  }, [textareaRef])

  const handleQuickSlashSearch = (): void => {
    plusMenuCloseFocusTextareaRef.current = true
    plusMenuClosedByActionRef.current = true
    setPlusMenuOpen(false)
    draft.onTextChange('/', 1)
  }

  const slashSearchAffordance = canQuickSlashSearch ? (
    <button
      type="button"
      tabIndex={-1}
      className="composer-plus-menu-slash-trigger"
      title={t('composer.plusMenu.slashSearchTitle')}
      onClick={handleQuickSlashSearch}
    >
      {t('composer.plusMenu.slashSearchHint')}
    </button>
  ) : (
    <span
      className="composer-plus-menu-slash-hint"
      title={t('composer.plusMenu.slashSearchTitle')}
    >
      {t('composer.plusMenu.slashSearchHint')}
    </span>
  )

  const manageTemplatesAffordance =
    plusMenu.onManageTemplates !== undefined ? (
      <button
        type="button"
        tabIndex={-1}
        className="composer-plus-menu-slash-trigger composer-plus-menu-manage-trigger"
        title={t('composer.plusMenu.manageTemplatesTitle')}
        onClick={() => {
          closePlusMenu()
          plusMenu.onManageTemplates?.()
        }}
      >
        {t('composer.plusMenu.manageTemplatesShort')}
      </button>
    ) : null

  const topTemplateActions = (
    <span className="composer-plus-menu-label-actions">
      {slashSearchAffordance}
      {manageTemplatesAffordance}
    </span>
  )

  const templateScopeLabels = {
    session: t('composer.model.defaultModeLabel'),
    nextTurn: t('composer.model.nextTurnModeLabel'),
  }
  const renderTemplateMenuItem = (
    itemKey: string,
    template: ProfileStarterPrompt | PromptTemplate,
  ): React.JSX.Element => {
    const parsed = parsePromptTemplate(template.prompt)
    const modelBadge = formatTemplateModelBadge(template, templateScopeLabels)
    return (
      <DropdownMenuItem
        key={itemKey}
        icon={parsed.hasSlots ? 'sliders' : 'corner-down-right'}
        trailing={
          parsed.hasSlots || modelBadge !== undefined ? (
            <span className="composer-starter-trailing">
              {modelBadge !== undefined ? (
                <Badge tone="neutral" className="composer-starter-model-badge mono">
                  {modelBadge}
                </Badge>
              ) : null}
              {parsed.hasSlots ? (
                <Badge tone="neutral" className="composer-starter-slot-badge">
                  {t('composer.starter.slotsCount', { count: parsed.slots.length })}
                </Badge>
              ) : null}
            </span>
          ) : undefined
        }
        disabled={startersDisabled}
        onSelect={() => {
          plusMenuClosedByActionRef.current = true
          plusMenu.onApplyStarter?.(template.prompt, presetOfTemplate(template))
        }}
      >
        {template.label}
      </DropdownMenuItem>
    )
  }

  return (
    <div className="composer-shell">
      <div className="composer-inner">
        {slots.aboveBox}
        <div
          className="composer-box"
          ref={composerBoxRef}
          data-dragging={dnd.dragging ? 'true' : undefined}
          onDragEnter={dnd.onDragEnter}
          onDragOver={dnd.onDragOver}
          onDragLeave={dnd.onDragLeave}
          onDrop={dnd.onDrop}
        >
          {slots.boxBanner}
          {(references !== undefined && references.length > 0) || attachments.length > 0 ? (
            <div className="composer-attachments">
              {references?.map((ref) => (
                <span key={ref.key} className="composer-file-ref-chip" title={ref.title ?? ref.label}>
                  {ref.onPreview !== undefined ? (
                    <button
                      type="button"
                      className="composer-file-ref-preview"
                      onClick={ref.onPreview}
                    >
                      <HelmxIcon name={ref.icon ?? 'file-text'} size={11} />
                      <span className="composer-file-ref-label">{ref.label}</span>
                    </button>
                  ) : (
                    <>
                      <HelmxIcon name={ref.icon ?? 'file-text'} size={11} />
                      <span className="composer-file-ref-label">{ref.label}</span>
                    </>
                  )}
                  <Tooltip content={t('composer.fileRef.removeTitle', { name: ref.label })} side="top">
                    <IconButton
                      icon={<HelmxIcon name="x" size={10} />}
                      variant="ghost"
                      size="xs"
                      aria-label={t('composer.fileRef.removeTitle', { name: ref.label })}
                      disabled={ref.removeDisabled}
                      onClick={ref.onRemove}
                    />
                  </Tooltip>
                </span>
              ))}
              {attachments.map((att) => (
                <span
                  key={att.key}
                  className={att.previewUrl !== undefined ? 'attachment-chip attachment-chip-image' : 'attachment-chip'}
                  title={att.name}
                >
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
                    <button
                      type="button"
                      className="composer-att-preview-trigger"
                      aria-label={t('conv.attachment.previewName', { name: att.name })}
                      onClick={att.onPreview}
                    >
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
                  {att.badge !== undefined ? (
                    <Badge tone={att.badge.tone ?? 'neutral'} className={att.badge.className}>
                      {att.badge.label}
                    </Badge>
                  ) : null}
                  <Tooltip content={t('composer.standby.removeAttachmentTitle', { name: att.name })} side="top">
                    <IconButton
                      icon={<HelmxIcon name="x" size={10} />}
                      variant="ghost"
                      size="xs"
                      aria-label={t('composer.standby.removeAttachmentTitle', { name: att.name })}
                      disabled={att.removeDisabled}
                      onClick={att.onRemove}
                    />
                  </Tooltip>
                </span>
              ))}
            </div>
          ) : null}
          {slots.templateEditor !== undefined ? (
            slots.templateEditor
          ) : (
            <>
              <textarea
                aria-label={draft.ariaLabel}
                ref={textareaRef}
                className="composer-textarea selectable"
                data-composer-draft-managed="true"
                value={draft.value}
                rows={1}
                readOnly={draft.readOnly ?? false}
                placeholder={draft.placeholder}
                onChange={(e) => draft.onTextChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
                onKeyUp={draft.onKeyUp}
                onClick={draft.onClick}
                onKeyDown={draft.onKeyDown}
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
              />
            </>
          )}
          <div className="composer-toolbar">
            <div className="composer-toolbar-left">
              <DropdownMenuRoot
                open={plusMenuOpen}
                onOpenChange={(next) => {
                  if (next) {
                    plusMenuClosedByActionRef.current = false
                    plusMenuCloseFocusTextareaRef.current = false
                  } else {
                    plusMenuOpenedByKeyboardRef.current = false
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
                    title={t('composer.plusMenu.title', { shortcut: COMPOSER_SHORTCUTS.togglePlusMenu })}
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
                    plusMenuClosedByActionRef.current = false
                    plusMenuCloseFocusTextareaRef.current = false
                  }}
                  onCloseAutoFocus={(event) => {
                    const closeFocusTextarea = plusMenuCloseFocusTextareaRef.current
                    const closedByAction = plusMenuClosedByActionRef.current
                    plusMenuCloseFocusTextareaRef.current = false
                    plusMenuClosedByActionRef.current = false
                    if (closeFocusTextarea) {
                      event.preventDefault()
                      focusComposerInput(textareaRef, 'end')
                      return
                    }
                    const active = document.activeElement
                    const anotherTargetFocused =
                      active !== null && active !== document.body && active !== document.documentElement
                    if (closedByAction || anotherTargetFocused) {
                      event.preventDefault()
                    }
                  }}
                >
                  <DropdownMenuItem
                    icon="paperclip"
                    disabled={uploadDisabled}
                    onSelect={() => {
                      plusMenuClosedByActionRef.current = true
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
                        const rawShortcut =
                          typeof cmd.spec.shortcut === 'string' ? cmd.spec.shortcut.trim() : ''
                        const formattedShortcut =
                          rawShortcut !== '' ? formatShortcutDisplay(rawShortcut) : undefined
                        const slashHint = cmd.spec.slash !== undefined ? `/${cmd.spec.slash}` : undefined
                        return (
                          <DropdownMenuItem
                            key={`cmd:${cmd.pluginId}/${cmd.spec.id}`}
                            icon={cmd.spec.icon ?? 'terminal'}
                            // 斜杠别名常显（手机没有键盘快捷键时仍能看到 /xxx），键盘快捷键键帽仅桌面显示。
                            shortcut={
                              formattedShortcut !== undefined ? (
                                <span className="composer-plus-menu-command-hints">
                                  {slashHint !== undefined && <span>{slashHint}</span>}
                                  <Kbd size="sm" desktopOnly>
                                    {formattedShortcut}
                                  </Kbd>
                                </span>
                              ) : (
                                slashHint
                              )
                            }
                            disabled={menuCommandsDisabled}
                            onSelect={() => {
                              plusMenuClosedByActionRef.current = true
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
                        {hasProfileStartersSection ? (
                          <DropdownMenuGroup className="composer-plus-menu-starters">
                            <DropdownMenuLabel className="composer-plus-menu-label-row">
                              <span>
                                {hasGlobalTemplatesSection
                                  ? t('composer.plusMenu.profileTemplatesHeading')
                                  : t('composer.plusMenu.startersHeading')}
                              </span>
                              {topTemplateActions}
                            </DropdownMenuLabel>
                            {plusMenu.starters!.map((starter, index) =>
                              renderTemplateMenuItem(`starter:${index}:${starter.label}`, starter),
                            )}
                          </DropdownMenuGroup>
                        ) : null}
                        {hasGlobalTemplatesSection ? (
                          <>
                            {hasProfileStartersSection ? <DropdownMenuSeparator /> : null}
                            <DropdownMenuGroup className="composer-plus-menu-global-templates">
                              {hasProfileStartersSection ? (
                                <DropdownMenuLabel>{t('composer.plusMenu.globalTemplatesHeading')}</DropdownMenuLabel>
                              ) : (
                                <DropdownMenuLabel className="composer-plus-menu-label-row">
                                  <span>{t('composer.plusMenu.globalTemplatesHeading')}</span>
                                  {topTemplateActions}
                                </DropdownMenuLabel>
                              )}
                              {plusMenu.globalTemplates!.map((tpl) =>
                                renderTemplateMenuItem(`global-tpl:${tpl.id}`, tpl),
                              )}
                            </DropdownMenuGroup>
                          </>
                        ) : null}
                      </div>
                    </>
                  ) : plusMenu.onManageTemplates !== undefined ? (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        icon="sliders"
                        onSelect={() => {
                          plusMenuClosedByActionRef.current = true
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
              {slots.toolbar}
              <input
                ref={plusMenu.fileInputRef}
                type="file"
                multiple
                className="composer-file-input"
                disabled={uploadDisabled}
                onChange={plusMenu.onFileInputChange}
              />
            </div>
            {slots.sendControls}
          </div>
        </div>
        {slots.statusRow !== undefined ? <ComposerStatusRow>{slots.statusRow}</ComposerStatusRow> : null}
      </div>
      {lightboxAtt !== null ? (
        <ImageLightboxModal
          src={lightboxAtt.src}
          alt={lightboxAtt.name}
          onClose={() => setLightboxAtt(null)}
        />
      ) : null}
    </div>
  )
}
