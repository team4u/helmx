/**
 * Shared terminal row/card action menu, status light, toolbar shortcut controls, drawer footer,
 * and close/rename modals. Exports only React components and TS types (Fast Refresh compliant).
 */
import { TERMINAL_SHORTCUTS } from '../shortcuts.js'
import { useState, type ReactNode } from 'react'
import {
  Button, ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal,
  DropdownMenuSeparator, DropdownMenuTrigger, EditorActions, Field, IconButton, Input, ModalDialog, PointDropdownMenu, StatusLight,
  formatShortcutDisplay, isImeComposingEvent, type DropdownMenuItemProps, type HelmxIconName,
} from '@helmx/ui'
import { usePluginAction, usePluginTranslator } from '@helmx/plugin-client'
import { formatErrorMessage, TERMINAL_COPY, type TerminalListItem, type TerminalStatusPresentation } from './types.ts'
import { TERMINAL_INPUT_COPY } from './keybindings.ts'
import { DesktopShortcutPopover } from './ShortcutDialogs.tsx'
import type { TerminalActions, TerminalViewportControls, useTerminalItemMenus } from './live-docs.ts'

type TerminalMenus = ReturnType<typeof useTerminalItemMenus>

function TerminalActionMenuItems({ item, menus: { testIdPrefix, actions }, closeMenu }: {
  item: TerminalListItem; menus: TerminalMenus; closeMenu: () => void
}): ReactNode {
  const { onOpenSplitTerminal, onRequestRestart, onRequestNewFromTerminal, onRequestRename, onRequestClose } = actions
  const t = usePluginTranslator()
  const action = (id: string, icon: DropdownMenuItemProps['icon'], title: keyof typeof TERMINAL_COPY, run?: (target: TerminalListItem) => void) => run && (
    <DropdownMenuItem icon={icon} danger={id === 'close'} data-testid={`${testIdPrefix}-${id}-${item.id}`}
      aria-label={id === 'close' ? t(TERMINAL_COPY.closeTerminal) : undefined}
      onSelect={() => { closeMenu(); run(item) }}>
      {t(TERMINAL_COPY[title])}
    </DropdownMenuItem>
  )
  return (
    <>
      {action('split', 'columns', 'openInRightSplit', onOpenSplitTerminal && (target => onOpenSplitTerminal(target.id)))}
      {item.processState === 'exited' && action('restart', 'rotate-cw', 'restart', onRequestRestart)}
      {action('new-from', 'copy', 'newFromTerminal', onRequestNewFromTerminal)}
      {action('rename', 'pencil', 'rename', onRequestRename)}
      <DropdownMenuSeparator />
      {action('close', 'trash-2', 'close', onRequestClose)}
    </>
  )
}

export function TerminalContextMenu({ menus }: { menus: TerminalMenus }): ReactNode {
  const t = usePluginTranslator()
  const { contextMenu, contextTargetItem } = menus
  return (
    <PointDropdownMenu {...contextMenu.menuProps} aria-label={t(TERMINAL_COPY.moreActions)}>
      {contextTargetItem ? <TerminalActionMenuItems menus={menus} item={contextTargetItem} closeMenu={contextMenu.close} /> : null}
    </PointDropdownMenu>
  )
}

export function TerminalActionMenu({ menus, item }: { menus: TerminalMenus; item: TerminalListItem }): ReactNode {
  const t = usePluginTranslator()
  return (
    <DropdownMenu open={menus.openBtnMenuId === item.id} onOpenChange={(open) => menus.setButtonOpen(item.id, open)}>
      <DropdownMenuTrigger asChild>
        <IconButton
          variant="ghost" size="xs" icon="more-horizontal" tabIndex={-1}
          label={t(TERMINAL_COPY.moreActions)} data-testid={`${menus.testIdPrefix}-actions-${item.id}`}
        />
      </DropdownMenuTrigger>
      <DropdownMenuPortal>
        <DropdownMenuContent align="end" sideOffset={4}>
          <TerminalActionMenuItems menus={menus} item={item} closeMenu={menus.closeBtnMenu} />
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenu>
  )
}

export function TerminalStatusLight({ status }: { status: TerminalStatusPresentation }): ReactNode {
  if (status.tone === null) return null
  return <StatusLight size="sm" tone={status.tone} label={status.badgeLabel ?? status.tooltip} title={status.tooltip} />
}

export function TerminalViewportToolbarControls({ terminal, viewport, sendBoxDesktopOnly }: {
  terminal: TerminalListItem
  viewport: TerminalViewportControls
  sendBoxDesktopOnly?: boolean
}): ReactNode {
  const { viewportState, controllerRef, popoverProps } = viewport
  const t = usePluginTranslator()
  return (
    <>
      <DesktopShortcutPopover
        className="term-topbar-desktop-only"
        {...popoverProps}
        activePresetId={terminal.presetId}
        activeProcess={terminal.activeProcess}
        foregroundCommand={terminal.foregroundCommand}
        onSendSequence={(seq) => controllerRef.current?.sendSequence(seq)}
        onInsertToSendBox={(text) => controllerRef.current?.insertToSendBox(text)}
        onReturnFocus={() => controllerRef.current?.focusTerminal()}
      />
      <IconButton
        variant="ghost" size="sm" icon="message-square"
        active={viewportState.desktopSendBoxOpen} aria-pressed={viewportState.desktopSendBoxOpen}
        label={t(TERMINAL_INPUT_COPY.toggleSendBox)}
        title={`${t(TERMINAL_INPUT_COPY.toggleSendBox)} (${formatShortcutDisplay(TERMINAL_SHORTCUTS['toggle-sendbox'])})`}
        className={sendBoxDesktopOnly ? 'term-topbar-desktop-only' : undefined}
        data-testid="terminal-desktop-sendbox-toggle"
        onClick={() => controllerRef.current?.toggleSendBox()}
      />
    </>
  )
}

export interface TerminalDialogFooterProps {
  cancelDisabled?: boolean
  onCancel: () => void
  primaryLabel?: string
  primaryIcon?: HelmxIconName
  primaryPending?: boolean
  primaryDisabled?: boolean
  onPrimary?: () => void
  secondary?: ReactNode
}

export function TerminalDialogFooter({
  cancelDisabled, onCancel, primaryLabel, primaryIcon, primaryPending, primaryDisabled, onPrimary, secondary,
}: TerminalDialogFooterProps): ReactNode {
  const t = usePluginTranslator()
  return (
    <>
      <div className="flex-1" />
      {secondary}
      <Button variant="ghost" size="sm" disabled={cancelDisabled} onClick={onCancel}>{t(TERMINAL_COPY.cancel)}</Button>
      {primaryLabel && onPrimary ? (
        <Button variant="primary" size="sm" icon={primaryIcon} pending={primaryPending} disabled={primaryDisabled} onClick={onPrimary}>
          {primaryLabel}
        </Button>
      ) : null}
    </>
  )
}

function TerminalRenameDialog({ item, inline, onClose }: {
  item: TerminalListItem; inline?: boolean; onClose: () => void
}) {
  const t = usePluginTranslator()
  const [draft, setDraft] = useState(item.title)
  const [discard, setDiscard] = useState(false)
  const rename = usePluginAction({ formatError: formatErrorMessage, onSuccess: onClose })
  const title = draft.trim()
  const dirty = title !== item.title.trim()
  const canSave = dirty && !!title && !rename.pending && !discard
  const submit = () => {
    if (canSave) void rename.run('rename', { id: item.id, title })
  }
  const requestClose = () => {
    if (rename.pending) return
    if (dirty) setDiscard(true)
    else onClose()
  }
  return (
    <ModalDialog open inline={inline} size="sm" title={t(TERMINAL_COPY.rename)} initialFocus="first-field"
      dirty={dirty} onClose={requestClose} closeDisabled={rename.pending} onSubmit={submit}
      footer={<EditorActions onCancel={requestClose} cancelLabel={t(TERMINAL_COPY.cancel)}
        onSave={submit} saveLabel={t(TERMINAL_COPY.save)} saveDisabled={!canSave} saving={rename.pending} />}
    >
      <Field label={t(TERMINAL_COPY.renameLabel)} error={rename.error && <span role="alert">{rename.error}</span>} required>
        <Input value={draft} disabled={rename.pending} placeholder={t(TERMINAL_COPY.renamePlaceholder)}
          onChange={event => { setDraft(event.target.value); rename.clearError() }}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.ctrlKey || event.metaKey || isImeComposingEvent(event)) return
            event.preventDefault()
            submit()
          }} />
      </Field>
      <ConfirmDialog open={discard} onOpenChange={setDiscard} inline={inline} danger
        title={t(TERMINAL_COPY.discardTitle)} confirmText={t(TERMINAL_COPY.discard)}
        cancelText={t(TERMINAL_COPY.keepEditing)} onConfirm={onClose} />
    </ModalDialog>
  )
}

export function TerminalActionDialogs({ actions, inline, showItemContext }: {
  actions: TerminalActions
  inline?: boolean
  showItemContext?: boolean
}): ReactNode {
  const t = usePluginTranslator()
  const { pendingCloseItem: item, renamingItem } = actions
  const cancelClose = () => actions.setPendingCloseItem(null)
  return (
    <>
      <ConfirmDialog
        open={item !== null}
        onOpenChange={(open) => !open && cancelClose()}
        title={t(TERMINAL_COPY.confirmCloseTitle)}
        description={showItemContext && item ? `${item.title} (${item.nodeId} · ${item.cwd}) — ${t(TERMINAL_COPY.confirmCloseDesc)}` : t(TERMINAL_COPY.confirmCloseDesc)}
        confirmText={t(TERMINAL_COPY.close)}
        cancelText={t(TERMINAL_COPY.cancel)}
        danger pending={actions.closing} inline={inline}
        onConfirm={() => item && void actions.executeClose(item)}
        onCancel={cancelClose}
      />
      {renamingItem && <TerminalRenameDialog key={renamingItem.id} item={renamingItem} inline={inline} onClose={actions.cancelRename} />}
    </>
  )
}
