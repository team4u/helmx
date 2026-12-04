/**
 * 会话树条目的共享交互零件：总览卡片（ConversationOverview）与侧栏工作集树项
 * （SidebarConversationList）共用同一套状态灯位、行尾动作簇、批量勾选框与
 * 「抽屉速览 / 右分屏打开」视图动作语义。布局外壳与 class 钩子由调用方给定，
 * 两处视图保留各自排版；交互契约（零占位规则、actions-only 修饰、动作层拦截冒泡、
 * 批量模式 ARIA）只在这里定义一次。
 */
import type { ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { Checkbox } from '@helmx/ui'
import type { ConversationStatusIndication } from '../overview/conversation-item-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { ConversationStatusDot } from '../shell/SidebarPrimitives.js'
import { ConversationRowActionsMenu, type RowMenuPrependItem } from './ConversationRowActionsMenu.js'

/**
 * 单灯位：`hasLight` 为 false 时零占位；给定 `className` 时包成状态槽位 span
 * （总览卡片槽位与侧栏行槽位共用），否则直接渲染灯点（总览后代芯片）。
 */
export function ConversationStatusLight({
  indication,
  className,
}: {
  indication: ConversationStatusIndication
  className?: string
}): ReactNode {
  if (!indication.hasLight) return null
  const dot = (
    <ConversationStatusDot
      conv={indication.conv}
      background={indication.background}
      aggregate={indication.aggregate}
      showDone={indication.showDone}
    />
  )
  return className === undefined ? dot : <span className={className}>{dot}</span>
}

/**
 * 行尾动作菜单：以「在右侧打开」为通用前置视图动作（指向卡片直达目标会话），
 * 其后沿用宿主归档 / 恢复与可删除时的删除项；托管 / 受保护会话也至少保留该只读视图动作。
 */
export function ConversationViewActionsMenu({
  conversation,
  targetConversationId,
  onOpenPinned,
  onOpenSplit,
  triggerTabIndex,
}: {
  conversation: ConversationSummary
  targetConversationId: number
  onOpenPinned?: (conversationId: number) => void
  onOpenSplit: (conversationId: number) => void
  /** Roving-list owners take the trigger out of the Tab order (`-1`); it is reached with ArrowRight. */
  triggerTabIndex?: number
}): ReactNode {
  const { t } = useWebLocale()
  const prependItems: RowMenuPrependItem[] = [
    ...(onOpenPinned !== undefined
      ? [
          {
            key: 'open-pinned',
            icon: 'check' as const,
            label: t('shell.sidebar.openInPinnedTab'),
            onSelect: () => onOpenPinned(targetConversationId),
          },
        ]
      : []),
    {
      key: 'open-split',
      icon: 'panel-right',
      label: t('shell.sidebar.openInRightSplit'),
      onSelect: () => onOpenSplit(targetConversationId),
    },
  ]
  return (
    <ConversationRowActionsMenu
      conversation={conversation}
      enableDelete
      prependItems={prependItems}
      triggerTabIndex={triggerTabIndex}
    />
  )
}

/**
 * 行尾元信息簇：[前置微标] + [灯位] + [动作]，三者皆空时零占位；无灯位且无
 * 微标时挂 actions-only 修饰类（桌面 hover 由 CSS 收拢占位）。`actions` 在批量
 * 模式传 null 即整体隐藏；动作包裹层拦截冒泡，菜单开合绝不触发整行 / 整卡点击。
 */
export function ConversationItemHeadMeta({
  className,
  actionsOnlyClassName,
  statusSlotClassName,
  actionsClassName,
  leading,
  status,
  actions,
}: {
  className: string
  actionsOnlyClassName: string
  statusSlotClassName: string
  actionsClassName: string
  /** 前置只读微标（如分屏在场标）；null / undefined 表示没有。 */
  leading?: ReactNode
  status: ConversationStatusIndication
  /** 非批量模式的行尾动作；null / undefined 表示不渲染。 */
  actions: ReactNode
}): ReactNode {
  const hasLeading = leading !== null && leading !== undefined
  const hasActions = actions !== null && actions !== undefined
  if (!hasLeading && !status.hasLight && !hasActions) return null
  const actionsOnly = !hasLeading && !status.hasLight
  return (
    <span className={`${className}${actionsOnly ? ` ${actionsOnlyClassName}` : ''}`}>
      {leading}
      <ConversationStatusLight indication={status} className={statusSlotClassName} />
      {hasActions && (
        <span className={actionsClassName} onClick={(e) => e.stopPropagation()}>
          {actions}
        </span>
      )}
    </span>
  )
}

/**
 * 批量勾选框：可访问名称沿用会话标题；不可勾选（在途自动化 / 托管）时禁用并以
 * title 说明保护原因。包裹层拦截冒泡，勾选切换绝不触发整行 / 整卡点击。
 */
export function ConversationBatchCheckbox({
  conversationId,
  titleText,
  selectable,
  selected,
  onToggleSelect,
  className,
  checkboxClassName,
}: {
  conversationId: number
  titleText: string
  selectable: boolean
  selected: boolean
  onToggleSelect: (conversationId: number) => void
  className: string
  checkboxClassName?: string
}): ReactNode {
  const { t } = useWebLocale()
  return (
    <span className={className} onClick={(e) => e.stopPropagation()}>
      <Checkbox
        className={checkboxClassName}
        checked={selected}
        aria-label={titleText}
        disabled={!selectable}
        title={selectable ? undefined : t('shell.overview.batchProtected')}
        onChange={() => {
          if (selectable) onToggleSelect(conversationId)
        }}
      />
    </span>
  )
}
