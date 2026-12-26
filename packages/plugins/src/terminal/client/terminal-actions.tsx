/**
 * Shared terminal row/card action menu, status light, toolbar shortcut controls, drawer footer,
 * and close/rename modals. Exports only React components and TS types (Fast Refresh compliant).
 */
import { TERMINAL_SHORTCUTS } from '../shortcuts.js'
import type { ReactNode } from 'react'
import {
  Button, Callout, ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal,
  DropdownMenuSeparator, DropdownMenuTrigger, IconButton, Input, ModalDialog, PointDropdownMenu, StatusLight,
  formatShortcutDisplay, isImeComposingEvent, type HelmxIconName,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { TERMINAL_COPY, type TerminalListItem, type TerminalStatusPresentation } from './types.ts'
import { TERMINAL_INPUT_COPY } from './keybindings.ts'
import { DesktopShortcutPopover } from './ShortcutDialogs.tsx'
import type { TerminalActions, TerminalViewportControls, useTerminalItemMenus } from './live-docs.ts'

type TerminalMenus = ReturnType<typeof useTerminalItemMenus>

function TerminalActionMenuItems({ item, menus: { testIdPrefix, actions }, closeMenu }: {
  item: TerminalListItem; menus: TerminalMenus; closeMenu: () => void
}): ReactNode {
  const { onOpenSplitTerminal, onRequestRestart, onRequestNewFromTerminal, onRequestRename, onRequestClose } = actions
  const t = usePluginTranslator()
  const run = (fn: () => void) => () => { closeMenu(); fn() }
  return (
    <>
      {onOpenSplitTerminal ? (
        <DropdownMenuItem icon="columns" data-testid={`${testIdPrefix}-split-${item.id}`} onSelect={run(() => onOpenSplitTerminal(item.id))}>
          {t(TERMINAL_COPY.openInRightSplit)}
        </DropdownMenuItem>
      ) : null}
      {item.processState === 'exited' && onRequestRestart ? (
        <DropdownMenuItem icon="rotate-cw" data-testid={`${testIdPrefix}-restart-${item.id}`} onSelect={run(() => onRequestRestart(item))}>
          {t(TERMINAL_COPY.restart)}
        </DropdownMenuItem>
      ) : null}
      {onRequestNewFromTerminal ? (
        <DropdownMenuItem icon="copy" data-testid={`${testIdPrefix}-new-from-${item.id}`} onSelect={run(() => onRequestNewFromTerminal(item))}>
          {t(TERMINAL_COPY.newFromTerminal)}
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem icon="edit-3" data-testid={`${testIdPrefix}-rename-${item.id}`} onSelect={run(() => onRequestRename(item))}>
        {t(TERMINAL_COPY.rename)}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem icon="x" danger data-testid={`${testIdPrefix}-close-${item.id}`} onSelect={run(() => onRequestClose(item))}>
        {t(TERMINAL_COPY.closeTerminal)}
      </DropdownMenuItem>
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
  leading?: ReactNode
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
  leading, cancelDisabled, onCancel, primaryLabel, primaryIcon, primaryPending, primaryDisabled, onPrimary, secondary,
}: TerminalDialogFooterProps): ReactNode {
  const t = usePluginTranslator()
  return (
    <>
      {leading}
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

export function TerminalActionDialogs({ actions, inline, showItemContext }: {
  actions: TerminalActions
  inline?: boolean
  showItemContext?: boolean
}): ReactNode {
  const t = usePluginTranslator()
  const { pendingCloseItem: item, renaming: pending, renameDraft: value, renameError: error, confirmRename } = actions
  const cancelClose = () => actions.setPendingCloseItem(null)
  const cancelRename = () => actions.setRenamingItem(null)
  return (
    <>
      <ConfirmDialog
        open={item !== null}
        onOpenChange={(open) => !open && cancelClose()}
        title={t(TERMINAL_COPY.confirmCloseTitle)}
        description={showItemContext && item ? `${item.title} (${item.nodeId} · ${item.cwd}) — ${t(TERMINAL_COPY.confirmCloseDesc)}` : t(TERMINAL_COPY.confirmCloseDesc)}
        confirmText={t(TERMINAL_COPY.closeTerminal)}
        cancelText={t(TERMINAL_COPY.cancel)}
        danger pending={actions.closing} inline={inline}
        onConfirm={() => item && void actions.executeClose(item)}
        onCancel={cancelClose}
      />
      <ModalDialog
        open={actions.renamingItem !== null} onClose={cancelRename} size="sm" title={t(TERMINAL_COPY.rename)} inline={inline}
        footer={
          <TerminalDialogFooter
            cancelDisabled={pending} onCancel={cancelRename}
            primaryLabel={t(TERMINAL_COPY.save)} primaryPending={pending} primaryDisabled={value.trim() === ''} onPrimary={confirmRename}
          />
        }
      >
        {error && <Callout tone="err"><span role="alert">{error}</span></Callout>}
        <Input
          value={value}
          placeholder={t(TERMINAL_COPY.renamePlaceholder)}
          onChange={(e) => actions.setRenameDraft(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposingEvent(e)) return
            if (e.key === 'Enter' && value.trim() !== '') { e.preventDefault(); void confirmRename() }
          }}
        />
      </ModalDialog>
    </>
  )
}
