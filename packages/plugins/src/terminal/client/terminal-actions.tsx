/**
 * Shared terminal row/card action menu, status light, toolbar shortcut controls, drawer footer,
 * and close/rename modals. Exports only React components and TS types (Fast Refresh compliant).
 */
import { TERMINAL_SHORTCUTS } from '../shortcuts.js'
import type { ReactNode, RefObject } from 'react'
import {
  Button, Callout, ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal,
  DropdownMenuSeparator, DropdownMenuTrigger, IconButton, Input, ModalDialog, StatusLight,
  formatShortcutDisplay, isImeComposingEvent, type HelmxIconName,
} from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { TERMINAL_COPY, type TerminalListItem, type TerminalStatusPresentation } from './types.ts'
import { TERMINAL_INPUT_COPY, type TerminalPreferencesDoc } from './keybindings.ts'
import { DesktopShortcutPopover } from './ShortcutDialogs.tsx'
import type { TerminalViewportController, TerminalViewportUiState } from './TerminalViewport.tsx'

export interface TerminalActionMenuItemsProps {
  item: TerminalListItem
  testIdPrefix: string
  closeMenu: () => void
  onOpenSplitTerminal?: (id: string) => void
  onRequestRestart?: (item: TerminalListItem) => void
  onRequestNewFromTerminal?: (item: TerminalListItem) => void
  onRequestRename: (item: TerminalListItem) => void
  onRequestClose: (item: TerminalListItem) => void
}

export function TerminalActionMenuItems({
  item, testIdPrefix, closeMenu, onOpenSplitTerminal, onRequestRestart, onRequestNewFromTerminal, onRequestRename, onRequestClose,
}: TerminalActionMenuItemsProps): ReactNode {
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

export interface TerminalActionMenuProps extends TerminalActionMenuItemsProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function TerminalActionMenu({ open, onOpenChange, ...rest }: TerminalActionMenuProps): ReactNode {
  const t = usePluginTranslator()
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <IconButton
          variant="ghost" size="xs" icon="more-horizontal" tabIndex={-1}
          label={t(TERMINAL_COPY.moreActions)} data-testid={`${rest.testIdPrefix}-actions-${rest.item.id}`}
        />
      </DropdownMenuTrigger>
      <DropdownMenuPortal>
        <DropdownMenuContent align="end" sideOffset={4}>
          <TerminalActionMenuItems {...rest} />
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenu>
  )
}

export function TerminalStatusLight({ status }: { status: TerminalStatusPresentation }): ReactNode {
  if (status.tone === null) return null
  return <StatusLight size="sm" tone={status.tone} label={status.badgeLabel ?? status.tooltip} title={status.tooltip} />
}

export interface TerminalViewportToolbarControlsProps {
  terminal: TerminalListItem
  viewportState: TerminalViewportUiState
  controllerRef: RefObject<TerminalViewportController | null>
  shortcutsPopoverOpen: boolean
  onShortcutsPopoverOpenChange: (open: boolean) => void
  processOverride: string | null
  onProcessOverrideChange: (next: string | null) => void
  shortcutsPinned: boolean
  onShortcutsPinnedChange: (next: boolean) => void
  preferences: TerminalPreferencesDoc
  onOpenCreate: () => void
  onOpenManager: () => void
  sendBoxDesktopOnly?: boolean
}

export function TerminalViewportToolbarControls({
  terminal, viewportState, controllerRef, shortcutsPopoverOpen, onShortcutsPopoverOpenChange,
  processOverride, onProcessOverrideChange, shortcutsPinned, onShortcutsPinnedChange,
  preferences, onOpenCreate, onOpenManager, sendBoxDesktopOnly = false,
}: TerminalViewportToolbarControlsProps): ReactNode {
  const t = usePluginTranslator()
  return (
    <>
      <DesktopShortcutPopover
        className="term-topbar-desktop-only"
        open={shortcutsPopoverOpen}
        onOpenChange={onShortcutsPopoverOpenChange}
        activePresetId={terminal.presetId}
        activeProcess={terminal.activeProcess}
        foregroundCommand={terminal.foregroundCommand}
        processOverride={processOverride}
        onProcessOverrideChange={onProcessOverrideChange}
        onSendSequence={(seq) => controllerRef.current?.sendSequence(seq)}
        onInsertToSendBox={(text) => controllerRef.current?.insertToSendBox(text)}
        onReturnFocus={() => controllerRef.current?.focusTerminal()}
        onOpenCreate={onOpenCreate}
        onOpenManager={onOpenManager}
        preferencesOverride={preferences}
        pinned={shortcutsPinned}
        onPinnedChange={onShortcutsPinnedChange}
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

export interface TerminalCloseConfirmDialogProps {
  item: TerminalListItem | null
  pending: boolean
  inline?: boolean
  showItemContext?: boolean
  onConfirm: (item: TerminalListItem) => void
  onClose: () => void
}

export function TerminalCloseConfirmDialog({
  item, pending, inline, showItemContext = false, onConfirm, onClose,
}: TerminalCloseConfirmDialogProps): ReactNode {
  const t = usePluginTranslator()
  return (
    <ConfirmDialog
      open={item !== null}
      onOpenChange={(open) => !open && onClose()}
      title={t(TERMINAL_COPY.confirmCloseTitle)}
      description={showItemContext && item ? `${item.title} (${item.nodeId} · ${item.cwd}) — ${t(TERMINAL_COPY.confirmCloseDesc)}` : t(TERMINAL_COPY.confirmCloseDesc)}
      confirmText={t(TERMINAL_COPY.closeTerminal)}
      cancelText={t(TERMINAL_COPY.cancel)}
      danger pending={pending} inline={inline}
      onConfirm={() => item && onConfirm(item)}
      onCancel={onClose}
    />
  )
}

export interface TerminalRenameModalProps {
  open: boolean; value: string; pending: boolean; inline?: boolean
  error?: string | null; onChange: (next: string) => void; onConfirm: () => void; onClose: () => void
}

export function TerminalRenameModal({ open, value, pending, inline, error, onChange, onConfirm, onClose }: TerminalRenameModalProps): ReactNode {
  const t = usePluginTranslator()
  return (
    <ModalDialog
      open={open} onClose={onClose} size="sm" title={t(TERMINAL_COPY.rename)} inline={inline}
      footer={
        <TerminalDialogFooter
          cancelDisabled={pending} onCancel={onClose}
          primaryLabel={t(TERMINAL_COPY.save)} primaryPending={pending} primaryDisabled={value.trim() === ''} onPrimary={onConfirm}
        />
      }
    >
      {error && <Callout tone="err"><span role="alert">{error}</span></Callout>}
      <Input
        value={value}
        placeholder={t(TERMINAL_COPY.renamePlaceholder)}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposingEvent(e)) return
          if (e.key === 'Enter' && value.trim() !== '') { e.preventDefault(); onConfirm() }
        }}
      />
    </ModalDialog>
  )
}
