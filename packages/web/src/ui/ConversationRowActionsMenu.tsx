import { useContext, useLayoutEffect, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ConversationMenuItem, ConversationSummary } from '@helmx/protocol/browser'
import {
  ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal,
  DropdownMenuSeparator, DropdownMenuTrigger, HelmxIcon, IconButton, PointDropdownMenu,
  type HelmxIconName, type PointDropdownMenuBindingProps,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxExternalStore, useStoreActions } from '../lib/store-context.js'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { isConversationArchived } from '../conversation/archive-model.js'
import { hasConversationRowActions } from '../overview/conversation-item-model.js'
import { archiveUndoContext, executeSingleArchiveWithUndo } from '../shell/archive-ops.js'
import { DeleteImpactSummary } from '../shell/DeleteImpactSummary.js'
import { isConversationArchivable, isConversationDeletable, isConversationPinnable, isConversationRenamable } from '../shell/sidebar-model.js'
import { ConversationMenuGroups } from './ConversationMenuGroups.js'
import { RowMenuContext, useConversationMenuItems } from './use-conversation-menu-items.js'

export interface RowMenuPrependItem { key: string; icon: string; label: string; shortcut?: ReactNode; onSelect: () => void }

export function ConversationRowActionsMenu({
  conversation, enableDelete = false, prependItems, onRequestRename, triggerTabIndex, contextMenu, checkScope, expectedScope, descendantCount,
}: {
  checkScope?: (ids: readonly number[]) => string | undefined
  expectedScope?: string
  descendantCount?: number
  conversation: ConversationSummary; triggerTabIndex?: number; enableDelete?: boolean
  prependItems?: ReadonlyArray<RowMenuPrependItem>; onRequestRename?: () => void; contextMenu?: PointDropdownMenuBindingProps
}): ReactNode {
  const externalStore = useHelmxExternalStore()
  const { pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const [buttonOpen, setButtonOpen] = useState(false)
  const [pinning, setPinning] = useState(false)
  const [archiving, setArchiving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const deletingRef = useRef(false)
  const suppressCloseFocusRestoreRef = useRef(false)

  function inScope() {
    const error = checkScope?.([conversation.id])
    if (!error) return true
    pushNotice({ type: 'notification', level: 'error', title: error })
    return false
  }

  const contextMenuOpen = contextMenu !== undefined && contextMenu.point !== null
  useEffect(() => { if (contextMenuOpen) setButtonOpen(false) }, [contextMenuOpen])

  const { menuGroups, registerMenuItems } = useConversationMenuItems()
  const mountMenu = useContext(RowMenuContext)
  const [selection, setSelection] = useState<{ item: ConversationMenuItem; target: HTMLElement | null }>()
  const menuOpen = buttonOpen || contextMenuOpen
  const pluginMenuOpen = conversation.parentConversationId === undefined && (menuOpen || selection !== undefined)
  useLayoutEffect(() => pluginMenuOpen ? mountMenu?.(conversation.id, registerMenuItems) : undefined,
    [pluginMenuOpen, mountMenu, conversation.id, registerMenuItems])
  useEffect(() => {
    if (!selection || menuOpen) return
    // The point menu traps focus until it unmounts. Hand the dialog a surviving return target.
    selection.target?.focus({ preventScroll: true })
    setSelection(undefined)
    if (inScope()) selection.item.onSelect()
  }, [selection, menuOpen])

  const archived = isConversationArchived(conversation)
  const canPin = isConversationPinnable(conversation)
  const canRename = onRequestRename !== undefined && isConversationRenamable(conversation)
  const hostArchiveAction: 'archive' | 'restore' | null = isConversationArchivable(conversation) ? (archived ? 'restore' : 'archive') : null
  const canDelete = enableDelete && isConversationDeletable(conversation)
  const hasHostItems = canPin || canRename || hostArchiveAction !== null

  if (!hasConversationRowActions({ conversation, enableDelete, prependItemsCount: prependItems?.length ?? 0 })) return null

  const closeMenus = (): void => { setButtonOpen(false); contextMenu?.onClose() }
  const handleCloseAutoFocus = (event: Event): void => {
    if (!suppressCloseFocusRestoreRef.current) return
    suppressCloseFocusRestoreRef.current = false
    event.preventDefault()
  }
  const notifyErr = (title: string, err: unknown) =>
    pushNotice({ type: 'notification', level: 'error', title, body: t('conv.row.errorBody', { id: conversation.id, error: errorText(err) }) })

  const runHostPinAction = async (): Promise<void> => {
    if (pinning || !canPin || !inScope()) return
    const nextPinned = !conversation.pinned
    setPinning(true)
    try {
      await conversationsApi.patch(conversation.id, { pinned: nextPinned, ...(expectedScope !== undefined && { expectedScope }) })
      pushNotice({
        type: 'notification', level: 'success', tag: `conversation-pin:${conversation.id}`,
        title: t(nextPinned ? 'shell.sidebar.pinnedTitle' : 'shell.sidebar.unpinnedTitle', { title: conversation.title || t('conv.labelWithId', { id: conversation.id }) }),
      })
      closeMenus()
    } catch (err) { notifyErr(t('shell.sidebar.pinFailed'), err) }
    finally { setPinning(false) }
  }

  const runHostArchiveAction = async (): Promise<void> => {
    if (archiving || hostArchiveAction === null || !inScope()) return
    setArchiving(true)
    try {
      await executeSingleArchiveWithUndo({ conversation, targetArchived: hostArchiveAction === 'archive', expectedScope, ...archiveUndoContext(externalStore), pushNotice, t })
      closeMenus()
    } catch (err) { notifyErr(t(hostArchiveAction === 'archive' ? 'conv.row.archiveFailed' : 'conv.row.restoreFailed'), err) }
    finally { setArchiving(false) }
  }

  const menuLabel = t(hostArchiveAction === null ? 'conv.row.pluginActions' : 'conv.row.actions')
  const menuAriaLabel = t('conv.row.menuAria', { id: conversation.id, label: menuLabel })
  const pinLabel = t(conversation.pinned ? 'shell.sidebar.unpinConversation' : 'shell.sidebar.pinConversation')
  const rowItem = (label: string, icon: HelmxIconName, opts: { title?: string; disabled?: boolean; spin?: boolean; danger?: boolean; onSelect: () => void }) => (
    <DropdownMenuItem className={opts.danger ? 'popover-item popover-item-danger' : undefined} danger={opts.danger} disabled={opts.disabled} title={opts.title ?? label} onSelect={opts.onSelect}>
      <span className="pane-more-item-label"><HelmxIcon name={icon} size={13} className={opts.spin ? 'spin-slow' : undefined} />{label}</span>
    </DropdownMenuItem>
  )

  const menuItems = (
    <>
      {(prependItems?.length ?? 0) > 0 && (
        <>
          {prependItems!.map((item) => (
            <DropdownMenuItem key={`prepend:${item.key}`} icon={item.icon} shortcut={item.shortcut} title={item.label} onSelect={() => { closeMenus(); if (inScope()) item.onSelect() }}>{item.label}</DropdownMenuItem>
          ))}
          {hasHostItems && <DropdownMenuSeparator className="popover-separator" />}
        </>
      )}
      {canPin && rowItem(pinLabel, pinning ? 'loader' : conversation.pinned ? 'pin-off' : 'pin', { disabled: pinning, spin: pinning, onSelect: () => void runHostPinAction() })}
      {canRename && rowItem(t('common.rename'), 'edit-3', { onSelect: () => { suppressCloseFocusRestoreRef.current = true; closeMenus(); onRequestRename?.() } })}
      {hostArchiveAction !== null && rowItem(
        t(hostArchiveAction === 'archive' ? 'conv.pane.archiveConversation' : 'conv.pane.restoreConversation'),
        archiving ? 'loader' : hostArchiveAction === 'archive' ? 'archive' : 'rotate-ccw',
        { disabled: archiving, spin: archiving, title: t(hostArchiveAction === 'archive' ? 'conv.row.archiveTitle' : 'conv.row.restoreTitle'), onSelect: () => void runHostArchiveAction() },
      )}
      <ConversationMenuGroups groups={menuGroups} onSelect={item => {
        suppressCloseFocusRestoreRef.current = true
        setSelection({ item, target: contextMenu?.returnFocusTarget ?? triggerRef.current })
      }} />
      {canDelete && (
        <>
          {(hasHostItems || (prependItems?.length ?? 0) > 0 || menuGroups.length > 0) && <DropdownMenuSeparator />}
          {rowItem(t('conv.pane.deleteConversation'), 'trash-2', { danger: true, disabled: deleting, title: t('common.irreversibleAction'), onSelect: () => { if (!inScope()) return; suppressCloseFocusRestoreRef.current = true; setDeleteConfirmOpen(true) } })}
        </>
      )}
    </>
  )

  return (
    <>
      <DropdownMenu open={buttonOpen && !contextMenuOpen} onOpenChange={(next) => { if (next) contextMenu?.onClose(); setButtonOpen(next) }}>
        <DropdownMenuTrigger asChild>
          <IconButton ref={triggerRef} variant="ghost" size="xs" tabIndex={triggerTabIndex} icon={<HelmxIcon name="more" size={13} />} label={menuLabel} aria-label={menuAriaLabel} onClick={(e) => e.stopPropagation()} />
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent className="pane-more-popover conversation-menu-content" align="end" sideOffset={4} onCloseAutoFocus={handleCloseAutoFocus}>{menuItems}</DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>
      {contextMenu !== undefined && (
        <PointDropdownMenu {...contextMenu} className="pane-more-popover conversation-menu-content" aria-label={menuAriaLabel} onCloseAutoFocus={handleCloseAutoFocus}>{menuItems}</PointDropdownMenu>
      )}
      {canDelete && (
        <ConfirmDialog
          open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}
          title={t('conv.pane.deleteConfirmTitle', { id: conversation.id })} description={t('common.irreversibleAction')}
          confirmText={t('conv.pane.deleteConversation')} danger onCancel={() => setDeleteConfirmOpen(false)}
          onConfirm={() => {
            if (deletingRef.current || !inScope()) return
            deletingRef.current = true; setDeleteConfirmOpen(false)
            void (async () => {
              setDeleting(true)
              try {
                await conversationsApi.remove(conversation.id, expectedScope)
                pushNotice({ type: 'notification', level: 'success', title: t('conv.pane.conversationDeleted', { id: conversation.id }) })
              } catch (err) {
                pushNotice({ type: 'notification', level: 'error', title: t('conv.pane.deleteFailed'), body: errorText(err) })
              } finally { deletingRef.current = false; setDeleting(false) }
            })()
          }}
        >
          {deleteConfirmOpen ? <DeleteImpactSummary mode="single" targetIds={[conversation.id]} knownDescendantCount={descendantCount} /> : null}
        </ConfirmDialog>
      )}
    </>
  )
}
