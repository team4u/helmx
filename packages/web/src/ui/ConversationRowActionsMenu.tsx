/**
 * ConversationRowActionsMenu：左栏会话行「更多操作」菜单。
 *
 * - 菜单形态：Radix DropdownMenu 封装（Web 规范：操作菜单必须 DropdownMenu），
 *   内容经 Portal 挂载到 body，不再被侧栏滚动容器裁剪；受控 open 由 Radix
 *   负责点击外部 / Escape 关闭与焦点管理，无任何手写浮层与全局监听；
 * - 调用方可经 prependItems 在宿主动作之前注入通用前置动作（如图表/卡片
 *   场景的「抽屉速览 / 右分屏打开」视图动作）：仅 prependItems 时菜单也渲染
 *   （其余动作全空不再整体吞掉），其后还有宿主/插件/删除动作时补分隔线；
 * - 宿主内置动作：归档会话 / 恢复会话（Web 宿主策略：宿主命名空间 tag，
 *   经现有会话 PATCH 落库；仅对可人工归档管理的会话提供，见 sidebar-model）；
 * - 插件动作：conversation.row.action 微插槽逐项渲染 PluginMicroAction（menu 形态，
 *   inDropdown 参与 Radix 键盘导航；onSelect preventDefault 阻止自动关闭，
 *   需 onInvoked 受控关闭菜单）；
 * - 无任何可渲染动作时整体不渲染，零视觉残留；
 * - Trigger 点击不冒泡（不触发所在行切换会话）；
 * - scope 过滤由 action-model.matchConversationActions 按实际会话判定。
 */
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  HelmxIcon,
  IconButton,
  PointDropdownMenu,
  type PointDropdownMenuBindingProps,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxExternalStore, useStoreActions } from '../lib/store-context.js'
import { conversationsApi } from '../lib/api.js'
import { isConversationArchived } from '../conversation/archive-model.js'
import { hasConversationRowActions } from '../overview/conversation-item-model.js'
import { executeSingleArchiveWithUndo } from '../shell/archive-ops.js'
import { DeleteImpactSummary } from '../shell/DeleteImpactSummary.js'
import {
  isConversationArchivable,
  isConversationDeletable,
  isConversationPinnable,
  isConversationRenamable,
} from '../shell/sidebar-model.js'

/** 调用方注入的通用前置菜单动作（渲染于宿主归档/删除动作之前）。 */
export interface RowMenuPrependItem {
  key: string
  icon: string
  label: string
  shortcut?: ReactNode
  onSelect: () => void
}

export function ConversationRowActionsMenu({
  conversation,
  enableDelete = false,
  prependItems,
  onRequestRename,
  triggerTabIndex,
  contextMenu,
}: {
  conversation: ConversationSummary
  /** Roving-list owners take the trigger out of the Tab order (`-1`); it is reached with ArrowRight. */
  triggerTabIndex?: number
  /** 额外提供「删除会话」项（带确认弹窗；仅对可人类删除的会话渲染）。
   * 侧栏会话行保持默认 false（删除走会话面板），总览卡等大操作面开启。 */
  enableDelete?: boolean
  /** 通用前置动作（视图速览/分屏等）：仅 prependItems 时菜单也渲染；
   * 其后还有任何宿主/删除动作时自动补一条分隔线。 */
  prependItems?: ReadonlyArray<RowMenuPrependItem>
  /** 可选就地重命名回调（由调用方行组件接管输入框焦点）。 */
  onRequestRename?: () => void
  /** 可选坐标右键菜单绑定（来自 `useContextMenuTrigger().menuProps`），与 `···` 按钮共享单份菜单项与业务态。 */
  contextMenu?: PointDropdownMenuBindingProps
}): ReactNode {
  const externalStore = useHelmxExternalStore()
  const { pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const [buttonOpen, setButtonOpen] = useState(false)
  const [pinning, setPinning] = useState(false)
  const [archiving, setArchiving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const suppressCloseFocusRestoreRef = useRef(false)
  const deletingRef = useRef(false)

  const contextMenuOpen = contextMenu !== undefined && contextMenu.point !== null
  const effectiveButtonOpen = buttonOpen && !contextMenuOpen

  useEffect(() => {
    if (contextMenuOpen) setButtonOpen(false)
  }, [contextMenuOpen])

  // 宿主归档与置顶动作可达性：人类自有的根会话可置顶/归档；已归档会话始终提供恢复
  // （当前会话若已归档，仍须提供恢复入口）。
  const archived = isConversationArchived(conversation)
  const canPin = isConversationPinnable(conversation)
  const canRename = onRequestRename !== undefined && isConversationRenamable(conversation)
  const hostArchiveAction: 'archive' | 'restore' | null = isConversationArchivable(conversation)
    ? archived
      ? 'restore'
      : 'archive'
    : null
  const canDelete = enableDelete && isConversationDeletable(conversation)
  const hasPrependItems = prependItems !== undefined && prependItems.length > 0
  const hasHostItems = canPin || canRename || hostArchiveAction !== null
  const hasFollowingActions = hasHostItems || canDelete

  if (
    !hasConversationRowActions({
      conversation,
      enableDelete,
      prependItemsCount: prependItems?.length ?? 0,
    })
  ) {
    return null
  }

  const closeMenus = (): void => {
    setButtonOpen(false)
    contextMenu?.onClose()
  }

  const handleButtonOpenChange = (nextOpen: boolean): void => {
    if (nextOpen) contextMenu?.onClose()
    setButtonOpen(nextOpen)
  }

  const runHostPinAction = async (): Promise<void> => {
    if (pinning || !canPin) return
    const nextPinned = !conversation.pinned
    setPinning(true)
    try {
      await conversationsApi.patch(conversation.id, { pinned: nextPinned })
      pushNotice({
        type: 'notification',
        level: 'info',
        title: nextPinned ? t('shell.sidebar.pinnedTitle') : t('shell.sidebar.unpinnedTitle'),
        body: conversation.title || t('shell.conversationFallback', { id: conversation.id }),
      })
      closeMenus()
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('shell.sidebar.pinFailed'),
        body: t('conv.row.errorBody', {
          id: conversation.id,
          error: err instanceof Error ? err.message : String(err),
        }),
      })
    } finally {
      setPinning(false)
    }
  }

  const runHostArchiveAction = async (): Promise<void> => {
    if (archiving || hostArchiveAction === null) return
    setArchiving(true)
    try {
      await executeSingleArchiveWithUndo({
        conversation,
        targetArchived: hostArchiveAction === 'archive',
        getConversation: externalStore?.getConversationSummary,
        pushNotice,
        t,
      })
      closeMenus()
    } catch (err) {
      pushNotice({
        type: 'notification',
        level: 'error',
        title: hostArchiveAction === 'archive' ? t('conv.row.archiveFailed') : t('conv.row.restoreFailed'),
        body: t('conv.row.errorBody', {
          id: conversation.id,
          error: err instanceof Error ? err.message : String(err),
        }),
      })
    } finally {
      setArchiving(false)
    }
  }

  const menuLabel = hostArchiveAction === null ? t('conv.row.pluginActions') : t('conv.row.actions')
  const menuAriaLabel = t('conv.row.menuAria', { id: conversation.id, label: menuLabel })

  const menuItems = (
    <>
      {hasPrependItems && (
        <>
          {prependItems!.map((item) => (
            <DropdownMenuItem
              key={`prepend:${item.key}`}
              icon={item.icon}
              shortcut={item.shortcut}
              title={item.label}
              onSelect={() => {
                closeMenus()
                item.onSelect()
              }}
            >
              {item.label}
            </DropdownMenuItem>
          ))}
          {hasFollowingActions && <DropdownMenuSeparator className="popover-separator" />}
        </>
      )}
      {canPin && (
        <DropdownMenuItem
          disabled={pinning}
          title={conversation.pinned ? t('shell.sidebar.unpinConversation') : t('shell.sidebar.pinConversation')}
          onSelect={() => {
            void runHostPinAction()
          }}
        >
          <span className="pane-more-item-label">
            <HelmxIcon
              name={pinning ? 'loader' : conversation.pinned ? 'pin-off' : 'pin'}
              size={13}
              className={pinning ? 'spin-slow' : undefined}
            />
            {conversation.pinned ? t('shell.sidebar.unpinConversation') : t('shell.sidebar.pinConversation')}
          </span>
        </DropdownMenuItem>
      )}
      {canRename && (
        <DropdownMenuItem
          title={t('shell.sidebar.renameConversation')}
          onSelect={() => {
            suppressCloseFocusRestoreRef.current = true
            closeMenus()
            onRequestRename?.()
          }}
        >
          <span className="pane-more-item-label">
            <HelmxIcon name="edit-3" size={13} />
            {t('shell.sidebar.renameConversation')}
          </span>
        </DropdownMenuItem>
      )}
      {hostArchiveAction !== null && (
        <DropdownMenuItem
          disabled={archiving}
          title={
            hostArchiveAction === 'archive'
              ? t('conv.row.archiveTitle')
              : t('conv.row.restoreTitle')
          }
          onSelect={() => {
            void runHostArchiveAction()
          }}
        >
          <span className="pane-more-item-label">
            <HelmxIcon
              name={archiving ? 'loader' : hostArchiveAction === 'archive' ? 'archive' : 'rotate-ccw'}
              size={13}
              className={archiving ? 'spin-slow' : undefined}
            />
            {hostArchiveAction === 'archive' ? t('conv.pane.archiveConversation') : t('conv.pane.restoreConversation')}
          </span>
        </DropdownMenuItem>
      )}
      {canDelete && (
        <>
          {hasHostItems && <DropdownMenuSeparator className="popover-separator" />}
          <DropdownMenuItem
            className="popover-item popover-item-danger"
            danger
            disabled={deleting}
            title={t('conv.pane.deleteConfirmDesc')}
            onSelect={() => {
              suppressCloseFocusRestoreRef.current = true
              setDeleteConfirmOpen(true)
            }}
          >
            <span className="pane-more-item-label">
              <HelmxIcon name="trash-2" size={13} />
              {t('conv.pane.deleteConversation')}
            </span>
          </DropdownMenuItem>
        </>
      )}
    </>
  )

  return (
    <>
      <DropdownMenu open={effectiveButtonOpen} onOpenChange={handleButtonOpenChange}>
        <DropdownMenuTrigger asChild>
          <IconButton
            variant="ghost"
            size="xs"
            tabIndex={triggerTabIndex}
            icon={<HelmxIcon name="more" size={13} />}
            label={menuLabel}
            aria-label={menuAriaLabel}
            onClick={(e) => e.stopPropagation()}
          />
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent
            className="pane-more-popover"
            align="end"
            sideOffset={4}
            onCloseAutoFocus={(event) => {
              if (suppressCloseFocusRestoreRef.current) {
                suppressCloseFocusRestoreRef.current = false
                event.preventDefault()
              }
            }}
          >
            {menuItems}
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>
      {contextMenu !== undefined && (
        <PointDropdownMenu
          {...contextMenu}
          className="pane-more-popover"
          aria-label={menuAriaLabel}
          onCloseAutoFocus={(event) => {
            if (suppressCloseFocusRestoreRef.current) {
              suppressCloseFocusRestoreRef.current = false
              event.preventDefault()
            }
          }}
        >
          {menuItems}
        </PointDropdownMenu>
      )}
      {canDelete && (
        <ConfirmDialog
          open={deleteConfirmOpen}
          onOpenChange={setDeleteConfirmOpen}
          title={t('conv.pane.deleteConfirmTitle', { id: conversation.id })}
          description={t('conv.pane.deleteConfirmDesc')}
          confirmText={t('conv.pane.deleteConversation')}
          danger
          onConfirm={() => {
            if (deletingRef.current) return
            deletingRef.current = true
            setDeleteConfirmOpen(false)
            void (async () => {
              setDeleting(true)
              try {
                await conversationsApi.remove(conversation.id)
                // 导航（若该会话正被打开）由 conversation.deleted SSE 事件统一
                // 处理，这里不做任何目标切换——与会话面板删除同语义。
                pushNotice({
                  type: 'notification',
                  level: 'info',
                  title: t('conv.pane.conversationDeleted'),
                  body: t('conv.pane.conversationDeletedBody', { id: conversation.id }),
                })
              } catch (err) {
                pushNotice({
                  type: 'notification',
                  level: 'error',
                  title: t('conv.pane.deleteFailed'),
                  body: err instanceof Error ? err.message : String(err),
                })
              } finally {
                deletingRef.current = false
                setDeleting(false)
              }
            })()
          }}
          onCancel={() => setDeleteConfirmOpen(false)}
        >
          {deleteConfirmOpen ? (
            <DeleteImpactSummary mode="single" targetIds={[conversation.id]} />
          ) : null}
        </ConfirmDialog>
      )}
    </>
  )
}
