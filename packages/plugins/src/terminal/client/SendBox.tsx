/**
 * Quiet Surface Quick Input `SendBox` with unified `@` File Mention & `/` Shortcut Completion
 * (Radix `CompletionPopoverShell`), 3-modifier `beforeinput` passthrough, bracketed-paste warning,
 * ArrowUp/Down history recall, template slot expansion, and attachment upload.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal-input.css'
import {
  useMemo, useRef, useState,
  type ChangeEvent, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent,
  type KeyboardEvent, type ReactNode,
} from 'react'
import {
  Badge, Button, Callout, CompletionPopoverShell, DropdownMenu, DropdownMenuContent,
  DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator,
  DropdownMenuTrigger, EmptyState, HelmxIcon, IconButton, Kbd, LoadingState, PopoverHeader,
  PopoverItem, SplitButton, useIsomorphicLayoutEffect, useListKeyboardNav,
} from '@helmx/ui'
import {
  TemplateSlotComposer, parsePromptTemplate, usePluginContext, usePluginQuery, usePluginTranslator,
  type TemplateSlotComposerHandle,
} from '@helmx/plugin-client'
import {
  dataTransferHasFileDrag, extractDroppedFiles, extractPastedFilesFromClipboardData, formatAttachedPathsForTerminal,
} from './clipboard-links.ts'
import {
  TERMINAL_INPUT_COPY, TERMINAL_TEMPLATE_SLOT_FORMATS, applyAtMentionSelection, createKeybindingRunner,
  dispatchSendBoxText, extractAtMentionContext, extractKeybindingSendBoxText, extractSlashShortcutContext,
  filterSlashKeybindings, formatActiveModifiersLabel, hasLockedMobileModifier, resolveShortcutIcon,
  resolveTerminalProcessContext, selectSendBoxSnippetKeybindings, type KeybindingRunner, type MobileModifierState,
  type TerminalKeybinding, type TerminalPreferencesDoc, type XtermSendBoxTarget,
} from './keybindings.ts'
import type { TerminalWorkspaceFilesResult } from '../contracts.js'
import { useTerminalPreferences } from './live-docs.ts'
import { useSendBoxDraft } from './sendbox-draft.ts'
import { useSendBoxInput } from './sendbox-input.ts'
import { ShortcutPopoverItem } from './ShortcutPopoverItem.tsx'

export interface SendBoxProps {
  terminalId?: string
  nodeId?: string
  activePresetId?: string
  activeProcess?: string
  foregroundCommand?: string
  processOverride?: string | null
  preferencesOverride?: TerminalPreferencesDoc
  disabled?: boolean
  mode?: 'desktop' | 'mobile'
  getXterm?: () => XtermSendBoxTarget | null
  onSendSequence: (sequence: string) => void
  onRunKeybinding?: (binding: TerminalKeybinding) => void
  onOpenShortcutsManager?: () => void
  onSaveDraftAsMacro?: (text: string, process?: string) => void
  onFocus?: () => void
  onClose?: () => void
  autoFocus?: boolean
  canAutoFocus?: () => boolean
  className?: string
  mentionDebounceMs?: number
  activeModifiers?: MobileModifierState
  onModifierIntercept?: (sequence: string) => void
  onConsumeOnceModifiers?: () => void
  onClearModifiers?: () => void
  pendingInsert?: { seq: number; text: string } | null
  onConsumePendingInsert?: (seq: number) => void
  onUploadAttachments?: (files: readonly File[]) => Promise<readonly string[]>
  onBlockedAttempt?: () => void
}

const COMPLETION_NAV_KEYS = new Set(['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter'])

export function SendBox(props: SendBoxProps): ReactNode {
  // Persisted drafts are scoped by terminal. In-flight work and transient editor state must be too.
  const terminal = useRef(props.terminalId)
  useIsomorphicLayoutEffect(() => { terminal.current = props.terminalId }, [props.terminalId])
  return <SendBoxEditor key={props.terminalId} {...props} currentTerminal={terminal} />
}

function SendBoxEditor(props: SendBoxProps & { currentTerminal: { current: SendBoxProps['terminalId'] } }): ReactNode {
  const {
    terminalId, nodeId, activePresetId, activeProcess, foregroundCommand, processOverride = null,
    preferencesOverride, disabled = false, mode = 'mobile', getXterm, onSendSequence, onRunKeybinding,
    onOpenShortcutsManager, onSaveDraftAsMacro, onFocus, onClose, className, mentionDebounceMs = 120,
    activeModifiers, onClearModifiers, onUploadAttachments, onBlockedAttempt,
  } = props
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const prefs = useTerminalPreferences(preferencesOverride)
  const draft = useSendBoxDraft(props)
  const { text, session: templateSession, textareaRef, mention, pendingMultiLineSubmit } = draft
  const input = useSendBoxInput(props, textareaRef, templateSession !== null)
  const { hasActiveMods } = input
  const isModLocked = Boolean(activeModifiers && hasLockedMobileModifier(activeModifiers))
  const [pending, setPending] = useState({ sending: false, uploads: 0 })
  const { sending, uploads } = pending
  const uploadingAttachments = uploads > 0
  // Keyboard and menu actions can both fire before React commits the disabled button.
  const inFlight = useRef(pending)
  function updatePending(change: Partial<typeof pending>) {
    inFlight.current = { ...inFlight.current, ...change }
    setPending(inFlight.current)
  }
  const templateHandleRef = useRef<TemplateSlotComposerHandle | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const fallbackRunnerRef = useRef<KeybindingRunner | null>(null)
  const addMenuOpenRef = useRef(false)
  const skipAddMenuCloseFocusRef = useRef(false)

  const sendRef = useRef(onSendSequence)
  useIsomorphicLayoutEffect(() => { sendRef.current = onSendSequence }, [onSendSequence])
  useIsomorphicLayoutEffect(() => () => fallbackRunnerRef.current?.cancel(), [disabled])

  const processOptions = useMemo(() => ({ mode, activePresetId, activeProcess, foregroundCommand, processOverride }),
    [mode, activePresetId, activeProcess, foregroundCommand, processOverride])
  const processContext = useMemo(() => resolveTerminalProcessContext(processOptions), [processOptions])
  const sendBoxSnippets = useMemo(() => selectSendBoxSnippetKeybindings(prefs.keybindings, processOptions), [prefs.keybindings, processOptions])
  const slashQuery = !disabled && !hasActiveMods && !templateSession && draft.dismissedSlashText !== text
    ? extractSlashShortcutContext(text)?.query : undefined
  const slashPartitioned = useMemo(() => slashQuery === undefined ? null : filterSlashKeybindings(prefs.keybindings, slashQuery, processOptions),
    [slashQuery, prefs.keybindings, processOptions])
  const slashItems = slashPartitioned?.flat ?? []
  const lookup = usePluginQuery<TerminalWorkspaceFilesResult>('list_workspace_files', {
    id: terminalId, query: mention?.query, limit: 15,
  }, { enabled: !!terminalId && !!mention, delay: mentionDebounceMs })
  const mentionItems = lookup.data?.items ?? []

  function selectSlashBinding(binding: TerminalKeybinding) {
    if (disabled) return
    if (binding.target === 'sendbox') {
      draft.applySnippet(extractKeybindingSendBoxText(binding))
      return
    }
    draft.edit('', { caret: 0 })
    if (onRunKeybinding) onRunKeybinding(binding)
    else {
      fallbackRunnerRef.current ??= createKeybindingRunner(seq => sendRef.current(seq))
      void fallbackRunnerRef.current.run(binding)
    }
  }

  function selectMention(index: number) {
    const item = mentionItems[index]
    if (!mention || !item) return
    const { nextValue, nextCursorPos } = applyAtMentionSelection(text, mention, item.path)
    draft.edit(nextValue, { caret: nextCursorPos })
  }

  const activeCompletion = slashItems.length ? {
    kind: 'slash' as const, ariaLabel: t(TERMINAL_INPUT_COPY.slashShortcutsHeader),
    className: 'term-sendbox-mentions term-sendbox-slash', testId: 'terminal-sendbox-slash',
    queryLabel: processContext.effectiveProcess ? `${processContext.effectiveProcess} · /${slashQuery}` : `/${slashQuery}`,
    count: slashItems.length, resetKey: '/' + slashItems.map(kb => kb.id).join('|'),
    onClose: draft.dismissSlash, onSelect: (i: number) => selectSlashBinding(slashItems[i]!),
  } : terminalId && mention ? {
    kind: 'mention' as const, ariaLabel: t(TERMINAL_INPUT_COPY.mentionsHeader),
    className: 'term-sendbox-mentions', testId: 'terminal-sendbox-mentions', queryLabel: `@${mention.query}`,
    count: mentionItems.length, resetKey: `@${mention.query}`, onClose: draft.dismissMention, onSelect: selectMention,
  } : null
  const nav = useListKeyboardNav({
    count: activeCompletion?.count ?? 0, enabled: !!activeCompletion?.count, resetKey: activeCompletion?.resetKey,
    initialIndex: activeCompletion?.kind === 'slash' ? 0 : -1, onSelect: activeCompletion?.onSelect,
  })

  function renderShortcut(binding: TerminalKeybinding, index: number, showProcessBadges = false) {
    return <ShortcutPopoverItem key={binding.id} binding={binding} optionRole showProcessBadges={showProcessBadges}
      active={nav.activeIndex === index} disabled={disabled} itemRef={nav.getItemRef(index)}
      onHover={e => nav.hoverIndex(index, e)} onSelect={selectSlashBinding} />
  }

  async function executeDispatch(submit: boolean, confirmMultiLine = false) {
    const snapshot = draft.snapshot()
    if (disabled) { if (snapshot.session || snapshot.text) onBlockedAttempt?.(); return }
    if (inFlight.current.sending || inFlight.current.uploads || !snapshot.text) return
    if (snapshot.session && !templateHandleRef.current?.validateAndFocusMissing()) return
    updatePending({ sending: true })
    try {
      const result = await dispatchSendBoxText({ term: getXterm?.() ?? null, text: snapshot.text, submit, sendSequence: onSendSequence, confirmMultiLine })
      draft.finishDispatch(snapshot, submit, result)
    } finally { updatePending({ sending: false }) }
  }

  async function insertUploadedAttachmentPaths(files: readonly File[]) {
    if (!onUploadAttachments || disabled || !files.length) return
    const selection = draft.selection()
    updatePending({ uploads: inFlight.current.uploads + 1 })
    try {
      const formatted = formatAttachedPathsForTerminal(await onUploadAttachments(files))
      if (formatted && props.currentTerminal.current === terminalId) draft.insert(formatted, 'attachment', selection)
    } finally { updatePending({ uploads: inFlight.current.uploads - 1 }) }
  }

  function handlePaste(e: ReactClipboardEvent<Element>) {
    if (!onUploadAttachments || disabled) return
    const files = extractPastedFilesFromClipboardData(e.clipboardData)
    if (!files.length) return
    e.preventDefault(); e.stopPropagation()
    void insertUploadedAttachmentPaths(files)
  }

  function restoreTextareaFocus(event: Event) {
    if (!textareaRef.current || disabled || props.canAutoFocus?.() === false) return
    event.preventDefault()
    textareaRef.current.focus()
  }

  function handleTriggerAtMention() {
    if (terminalId && !disabled) draft.insert('@', 'mention')
  }

  function handleChange(e: ChangeEvent<HTMLTextAreaElement>) {
    const el = e.currentTarget
    if (input.interceptChange(el, text)) return
    draft.edit(el.value, { mention: extractAtMentionContext(el.value, el.selectionStart) })
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (input.interceptKey(e)) return
    if (e.key === 'Escape') {
      const close = activeCompletion?.onClose ?? onClose
      if (close) { e.preventDefault(); close() }
      return
    }
    if (activeCompletion?.count) {
      if (e.key === 'Tab') { e.preventDefault(); activeCompletion.onSelect(Math.max(0, nav.activeIndex)); return }
      if (COMPLETION_NAV_KEYS.has(e.key)) { nav.onKeyDown(e); return }
    }
    if (draft.recallHistory(e)) return
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void executeDispatch(true) }
  }

  const canSaveDraftAsSnippet = Boolean(onSaveDraftAsMacro) && text.trim() !== ''
  const showUnifiedPlusMenu = sendBoxSnippets.length > 0 || canSaveDraftAsSnippet || Boolean(onOpenShortcutsManager) || (Boolean(onUploadAttachments) && Boolean(terminalId))
  const dispatchDisabled = disabled || sending || uploadingAttachments || (templateSession === null && text.length === 0)

  return (
    <div className={`term-sendbox-root term-sendbox-root--${mode}${className ? ` ${className}` : ''}`} data-testid="terminal-sendbox" data-mode={mode}>
      <div className="term-sendbox-inner">
        {activeCompletion ? (
          <CompletionPopoverShell open anchor={cardRef.current} inputRef={textareaRef} side="top" align="start" sideOffset={6} collisionPadding={8} portalled escapeBehavior="prevent" ariaLabel={activeCompletion.ariaLabel} className={activeCompletion.className} contentProps={{ 'data-testid': activeCompletion.testId }} onClose={activeCompletion.onClose}>
            <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{t(TERMINAL_INPUT_COPY.popoverNavHint)}</Kbd>}>
              <span className="helmx-completion-header-title"><span>{activeCompletion.ariaLabel}</span><span className="helmx-completion-query mono">{activeCompletion.queryLabel}</span></span>
            </PopoverHeader>
            {activeCompletion.kind === 'slash' && slashPartitioned ? (
              <div className="helmx-completion-list" role="listbox" aria-label={activeCompletion.ariaLabel}>
                {slashPartitioned.hasScoped && slashPartitioned.recommended.length > 0 && slashPartitioned.others.length > 0 ? <div className="helmx-completion-group-header">{t(TERMINAL_INPUT_COPY.kbRecommendedSection)}</div> : null}
                {slashPartitioned.recommended.map((kb, idx) => renderShortcut(kb, idx))}
                {slashPartitioned.others.length > 0 ? (
                  <div className="helmx-completion-group">
                    <div className="helmx-completion-group-header">{t(TERMINAL_INPUT_COPY.kbOtherPresetsSection)}</div>
                    {slashPartitioned.others.map((kb, idx) => renderShortcut(kb, slashPartitioned.recommended.length + idx, true))}
                  </div>
                ) : null}
              </div>
            ) : terminalId && !lookup.ready && !lookup.error ? (
              <LoadingState className="helmx-completion-state" label={t(TERMINAL_INPUT_COPY.mentionsLoading)} />
            ) : lookup.error ? (
              <div className="helmx-completion-state" role="alert"><Callout tone="err">{t(TERMINAL_INPUT_COPY.mentionsUnavailable)}</Callout></div>
            ) : mentionItems.length === 0 ? (
              <div className="helmx-completion-state"><EmptyState compact title={t(TERMINAL_INPUT_COPY.mentionsEmpty)} /></div>
            ) : (
              <div className="helmx-completion-list" role="listbox" aria-label={activeCompletion.ariaLabel}>
                {mentionItems.map((item, idx) => (
                  <PopoverItem key={item.path} ref={nav.getItemRef(idx)} role="option" aria-selected={nav.activeIndex === idx} active={nav.activeIndex === idx} icon={item.icon || 'file'} meta={item.dir !== '' ? <span className="mono">{item.dir}</span> : undefined} onMouseDown={(e) => e.preventDefault()} onClick={() => selectMention(idx)}>
                    <span className="mono">{item.path}</span>
                  </PopoverItem>
                ))}
              </div>
            )}
          </CompletionPopoverShell>
        ) : null}

        {pendingMultiLineSubmit !== null ? (
          <Callout tone="warn">
            <div className="flex-between gap-2 flex-wrap">
              <span>{t(TERMINAL_INPUT_COPY.sendBoxMultiLineWarn)}</span>
              <div className="flex-row-sm shrink-0">
                <Button variant="ghost" size="xs" onClick={draft.cancelMultiLine}>{t(TERMINAL_INPUT_COPY.cancel)}</Button>
                <Button variant="primary" size="xs" onClick={() => void executeDispatch(pendingMultiLineSubmit, true)}>{t(TERMINAL_INPUT_COPY.sendBoxSendAnyway)}</Button>
              </div>
            </div>
          </Callout>
        ) : null}

        <div
          ref={cardRef}
          className={`term-sendbox-card${hasActiveMods ? ' term-sendbox-card--mod-active' : ''}`}
          onDragOver={(e: ReactDragEvent<HTMLDivElement>) => { if (onUploadAttachments && !disabled && dataTransferHasFileDrag(e.dataTransfer)) { e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'copy' } }}
          onDrop={(e: ReactDragEvent<HTMLDivElement>) => {
            if (!onUploadAttachments || disabled) return
            const { files, skippedDirectories } = extractDroppedFiles(e.dataTransfer)
            if (files.length === 0 && skippedDirectories.length === 0) return
            e.preventDefault(); e.stopPropagation()
            if (skippedDirectories.length > 0) ctx.notify(t(TERMINAL_INPUT_COPY.sendBoxDirectoryUnsupported), 'warning')
            if (files.length > 0) void insertUploadedAttachmentPaths(files)
          }}
        >
          {hasActiveMods && activeModifiers ? (
            <div className="term-sendbox-modifier-banner" data-testid="terminal-sendbox-modifier-banner">
              <div className="flex-row-sm flex-wrap min-w-0">
                <span>{t(TERMINAL_INPUT_COPY.sendBoxModifierDirect)}</span>
                <span className="mono term-sendbox-modifier-badge">{formatActiveModifiersLabel(activeModifiers)}</span>
                <span className="text-muted">{isModLocked ? t(TERMINAL_INPUT_COPY.sendBoxModifierLockedHint) : t(TERMINAL_INPUT_COPY.sendBoxModifierOnceHint)}</span>
              </div>
              {onClearModifiers ? <Button variant="inline" size="xs" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={onClearModifiers}>{t(TERMINAL_INPUT_COPY.cancel)}</Button> : null}
            </div>
          ) : null}

          {templateSession !== null ? (
            <div className="term-sendbox-slot-wrap" data-testid="terminal-sendbox-template-slots">
              <TemplateSlotComposer
                compact session={templateSession} browseNodeId={nodeId ?? 'local'} allowedFormats={TERMINAL_TEMPLATE_SLOT_FORMATS}
                disabled={disabled || sending} handleRef={templateHandleRef} onPasteFiles={handlePaste}
                onSlotChange={draft.changeSlot} onSubmit={() => void executeDispatch(true)}
                onEditAsText={() => draft.edit(text, { caret: text.length, dismissSlash: true })}
                onClear={() => draft.edit('', { caret: 0 })}
              />
            </div>
          ) : null}

          <div className={`term-sendbox-row${templateSession !== null ? ' term-sendbox-row--slots' : ''}`}>
            {onUploadAttachments ? (
              <input ref={fileInputRef} type="file" multiple className="sr-only" tabIndex={-1} aria-hidden="true" data-testid="terminal-sendbox-file-input" onChange={(e) => { const f = e.target.files ? Array.from(e.target.files) : []; e.target.value = ''; if (f.length > 0) void insertUploadedAttachmentPaths(f) }} />
            ) : null}

            {showUnifiedPlusMenu ? (
              <DropdownMenu onOpenChange={(open) => { addMenuOpenRef.current = open; if (open) skipAddMenuCloseFocusRef.current = false }}>
                <DropdownMenuTrigger asChild>
                  <IconButton variant="ghost" size="sm" icon={uploadingAttachments ? <HelmxIcon name="loader" size={14} /> : <HelmxIcon name="plus" size={18} />} label={t(TERMINAL_INPUT_COPY.sendBoxAddMenu)} disabled={disabled || uploadingAttachments} className="term-sendbox-attach-btn" data-testid="terminal-sendbox-add-menu" onMouseDown={(e) => e.preventDefault()} />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  portalled align="start" side="top" sideOffset={8} className="term-sendbox-add-popover"
                  onCloseAutoFocus={(e) => {
                    if (addMenuOpenRef.current || skipAddMenuCloseFocusRef.current) { skipAddMenuCloseFocusRef.current = false; e.preventDefault(); return }
                    if (templateHandleRef.current) { e.preventDefault(); templateHandleRef.current.focusFirstSlot(); return }
                    restoreTextareaFocus(e)
                  }}
                >
                  {terminalId ? <DropdownMenuItem icon="at-sign" data-testid="terminal-sendbox-mention-trigger" onSelect={handleTriggerAtMention}>{t(TERMINAL_INPUT_COPY.sendBoxMentionFile)}</DropdownMenuItem> : null}
                  {onUploadAttachments ? <DropdownMenuItem icon="paperclip" data-testid="terminal-sendbox-attach-file" onSelect={() => { skipAddMenuCloseFocusRef.current = true; fileInputRef.current?.click() }}>{t(TERMINAL_INPUT_COPY.sendBoxAttachFile)}</DropdownMenuItem> : null}
                  {sendBoxSnippets.length > 0 ? (
                    <>
                      {terminalId || onUploadAttachments ? <DropdownMenuSeparator /> : null}
                      <div className="term-sendbox-add-scroll">
                        <DropdownMenuGroup>
                          <DropdownMenuLabel>{t(TERMINAL_INPUT_COPY.sendBoxSnippetsHeading)}</DropdownMenuLabel>
                          {sendBoxSnippets.map((kb) => {
                            const snippetText = extractKeybindingSendBoxText(kb), parsed = parsePromptTemplate(snippetText)
                            return (
                              <DropdownMenuItem key={kb.id} icon={parsed.hasSlots ? 'sliders' : resolveShortcutIcon(kb.icon)} trailing={parsed.hasSlots ? <Badge tone="neutral">{parsed.slots.length}</Badge> : undefined} data-testid={`terminal-sendbox-snippet-${kb.id}`} onSelect={() => { if (draft.applySnippet(snippetText)) skipAddMenuCloseFocusRef.current = true }}>
                                {kb.label}
                              </DropdownMenuItem>
                            )
                          })}
                        </DropdownMenuGroup>
                      </div>
                    </>
                  ) : null}
                  {canSaveDraftAsSnippet || onOpenShortcutsManager ? (
                    <>
                      {terminalId || onUploadAttachments || sendBoxSnippets.length > 0 ? <DropdownMenuSeparator /> : null}
                      {canSaveDraftAsSnippet ? (
                        <DropdownMenuItem icon="bookmark-plus" data-testid="terminal-sendbox-save-snippet" onSelect={() => { skipAddMenuCloseFocusRef.current = true; onSaveDraftAsMacro?.(templateSession?.template ?? text, processContext.effectiveProcess) }}>
                          {t(TERMINAL_INPUT_COPY.sendBoxSaveAsSnippet)}
                        </DropdownMenuItem>
                      ) : null}
                      {onOpenShortcutsManager ? (
                        <DropdownMenuItem icon="sliders" data-testid="terminal-sendbox-manage-snippets" onSelect={() => { skipAddMenuCloseFocusRef.current = true; onOpenShortcutsManager() }}>
                          {t(TERMINAL_INPUT_COPY.sendBoxManageSnippets)}
                        </DropdownMenuItem>
                      ) : null}
                    </>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : onUploadAttachments ? (
              <IconButton variant="ghost" size="sm" icon={uploadingAttachments ? 'loader' : 'paperclip'} label={t(TERMINAL_INPUT_COPY.sendBoxAttachFile)} disabled={disabled || uploadingAttachments} className="term-sendbox-attach-btn" data-testid="terminal-sendbox-attach-file" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={() => fileInputRef.current?.click()} />
            ) : terminalId ? (
              <IconButton variant="ghost" size="sm" icon="at-sign" label={t(TERMINAL_INPUT_COPY.sendBoxMentionFile)} disabled={disabled} className="term-sendbox-attach-btn" data-testid="terminal-sendbox-mention-trigger" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={handleTriggerAtMention} />
            ) : null}

            {templateSession !== null ? <div className="flex-1" /> : (
              <textarea
                ref={textareaRef} rows={1} value={text} disabled={disabled && hasActiveMods}
                onChange={handleChange} onKeyDown={handleKeyDown} onPaste={handlePaste} onFocus={onFocus}
                {...input.handlers}
                autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false} enterKeyHint="send"
                aria-label={t(TERMINAL_INPUT_COPY.sendBoxTitle)}
                placeholder={disabled && hasActiveMods ? t(TERMINAL_INPUT_COPY.sendBoxPlaceholderDisabled) : t(TERMINAL_INPUT_COPY.sendBoxPlaceholder)}
                className="term-sendbox-textarea" data-testid="terminal-sendbox-input"
              />
            )}

            <SplitButton
              variant="contrast" size="sm" icon="arrow-up"
              mainLabel={t(TERMINAL_INPUT_COPY.sendBoxSend)} mainTitle={`${t(TERMINAL_INPUT_COPY.sendBoxSend)} (Enter)`}
              triggerLabel={t(TERMINAL_INPUT_COPY.sendBoxSendOptions)} triggerTitle={t(TERMINAL_INPUT_COPY.sendBoxSendOptions)}
              disabled={dispatchDisabled} pending={sending} preventFocusOnPress onAction={() => void executeDispatch(true)}
              testId="terminal-sendbox-split-send" mainTestId="terminal-sendbox-send" mainClassName="term-sendbox-split-main"
              triggerTestId="terminal-sendbox-send-menu" menuTestId="terminal-sendbox-send-dropdown" menuClassName="term-sendbox-split-menu"
              onCloseAutoFocus={restoreTextareaFocus}
            >
              <DropdownMenuItem icon="arrow-up" description={t(TERMINAL_INPUT_COPY.sendBoxSendDesc)} shortcut={<Kbd size="sm" desktopOnly>Enter</Kbd>} data-testid="terminal-sendbox-menu-send" onSelect={() => void executeDispatch(true)}>{t(TERMINAL_INPUT_COPY.sendBoxSend)}</DropdownMenuItem>
              <DropdownMenuItem icon="corner-down-right" description={t(TERMINAL_INPUT_COPY.sendBoxInsertDesc)} data-testid="terminal-sendbox-menu-insert" onSelect={() => void executeDispatch(false)}>{t(TERMINAL_INPUT_COPY.sendBoxInsert)}</DropdownMenuItem>
            </SplitButton>
          </div>
        </div>
      </div>
    </div>
  )
}
