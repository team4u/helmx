/**
 * 会话树条目共享的纯展示模型（零 React 依赖）：
 * 总览卡片（ConversationOverview）与侧栏工作集树项（SidebarConversationList）
 * 渲染同一棵根会话树 / 同一条后代会话时，身份（标题回退）、远端节点、时间锚、
 * 单灯位裁决、批量勾选口径与 ARIA 文案只在这里派生一次；两处视图只保留各自的布局。
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { hasConversationStatusLight, type StatusAggregateCounts } from '../shell/background-activity-model.js'
import type { ConversationBackgroundActivity } from '../shell/conversation-status-model.js'
import {
  isConversationArchivable,
  isConversationBulkSelectable,
  isConversationDeletable,
} from '../shell/sidebar-model.js'
import type { OverviewCard, OverviewDescendant } from './overview-types.js'
import {
  resolveOverviewCardRunStartedAt,
  resolveOverviewCardWaitingSince,
  resolveOverviewDescendantChipAnchor,
} from './overview-timing.js'

/**
 * Whether `ConversationRowActionsMenu` renders at least one actionable item for this conversation.
 * Callers reuse this single predicate to gate right-click interception (`disabled: !hasActions`)
 * so rows with zero actions never swallow the browser's native context menu.
 */
export function hasConversationRowActions(options: {
  conversation: Pick<ConversationSummary, 'id' | 'parentConversationId' | 'ownedBy' | 'tags' | 'status'>
  enableDelete?: boolean
  prependItemsCount?: number
}): boolean {
  if ((options.prependItemsCount ?? 0) > 0) return true
  if (isConversationArchivable(options.conversation)) return true
  if (options.enableDelete === true && isConversationDeletable(options.conversation)) return true
  return false
}

/**
 * Ignores synthetic React `contextmenu` events that bubbled from portalled overlays
 * (such as `<ConfirmDialog>`, `<DropdownMenuContent>`, or `<PointDropdownMenu>` mounted on
 * `document.body`) rather than real DOM descendants of the row/card container.
 */
export function isPortalledContextMenuTarget(
  target: EventTarget | null,
  currentTarget: HTMLElement | null,
): boolean {
  return (
    typeof Node !== 'undefined' &&
    target instanceof Node &&
    currentTarget !== null &&
    !currentTarget.contains(target)
  )
}

/** 会话展示标题：空标题回退为「会话 #id」（可访问名称、tooltip 与文本共用同一口径）。 */
export function conversationItemTitle(
  conv: Pick<ConversationSummary, 'id' | 'title'>,
  t: WebMessageTranslator,
): string {
  return conv.title || t('shell.conversationFallback', { id: conv.id })
}

/** 远端节点 ID：本机（`local`）或未声明节点时为 null。 */
export function conversationRemoteNodeId(conv: Pick<ConversationSummary, 'nodeId'>): string | null {
  return conv.nodeId !== undefined && conv.nodeId !== 'local' ? conv.nodeId : null
}

/** 批量模式下主入口按钮的可访问名称：标题 · 切换选择。 */
export function batchToggleLabel(titleText: string, t: WebMessageTranslator): string {
  return `${titleText} · ${t('shell.overview.batchToggleCard')}`
}

/** 批量管理开关文案（进入 / 退出）。 */
export function batchModeToggleLabel(batchMode: boolean, t: WebMessageTranslator): string {
  return t(batchMode ? 'shell.agents.exitBulk' : 'shell.agents.manageBulk')
}

/**
 * 单灯位渲染输入：根会话不带子树聚合，后代芯片 / 子行携带各自子树计数；
 * `hasLight` 为 false 时整个槽位零占位（已读完成、无在途的空闲会话）。
 */
export interface ConversationStatusIndication {
  conv: ConversationSummary
  background: ConversationBackgroundActivity | undefined
  aggregate: StatusAggregateCounts | undefined
  showDone: boolean
  hasLight: boolean
}

export function resolveConversationStatusIndication(input: {
  conv: ConversationSummary
  background?: ConversationBackgroundActivity
  aggregate?: StatusAggregateCounts
  viewedConversationIds: ReadonlySet<number>
}): ConversationStatusIndication {
  const showDone = input.conv.unread && !input.viewedConversationIds.has(input.conv.id)
  return {
    conv: input.conv,
    background: input.background,
    aggregate: input.aggregate,
    showDone,
    hasLight: hasConversationStatusLight({
      conv: input.conv,
      background: input.background,
      aggregate: input.aggregate,
      showDone,
    }),
  }
}

/** 根会话树（总览卡片 / 侧栏主项）共享的展示模型。 */
export interface ConversationTreeItemModel {
  root: ConversationSummary
  titleText: string
  /** 树内代表位处于 error 时的诊断摘要（注意力文案与 tooltip 共用）。 */
  errorText: string | undefined
  remoteNodeId: string | null
  /** 需处理且树内有等待人类会话时的最早等待起点。 */
  waitingSince: number | undefined
  /** 进行中树的当前运行起点。 */
  runningSince: number | undefined
  /** 批量勾选口径（与 useBulkArchive 的 selectableIds 同源）。 */
  selectable: boolean
  status: ConversationStatusIndication
}

export function buildConversationTreeItemModel(
  card: OverviewCard,
  viewedConversationIds: ReadonlySet<number>,
  t: WebMessageTranslator,
): ConversationTreeItemModel {
  return {
    root: card.root,
    titleText: conversationItemTitle(card.root, t),
    errorText: card.representative.status === 'error' ? card.representative.lastError?.trim() : undefined,
    remoteNodeId: conversationRemoteNodeId(card.root),
    waitingSince: resolveOverviewCardWaitingSince(card),
    runningSince: resolveOverviewCardRunStartedAt(card),
    selectable: isConversationBulkSelectable(card.root),
    status: resolveConversationStatusIndication({
      conv: card.root,
      background: { active: card.backgroundActive, summary: card.backgroundSummary },
      viewedConversationIds,
    }),
  }
}

/** 后代会话（总览芯片 / 侧栏缩进子行）共享的展示模型。 */
export interface ConversationDescendantModel {
  descendant: OverviewDescendant
  conv: ConversationSummary
  titleText: string
  /** 实时秒表起点锚：等待人类 / 运行中；安静后代无锚。 */
  anchor: { kind: 'waiting' | 'running'; since: number } | undefined
  status: ConversationStatusIndication
}

export function buildConversationDescendantModel(
  descendant: OverviewDescendant,
  viewedConversationIds: ReadonlySet<number>,
  t: WebMessageTranslator,
): ConversationDescendantModel {
  return {
    descendant,
    conv: descendant.conv,
    titleText: conversationItemTitle(descendant.conv, t),
    anchor: resolveOverviewDescendantChipAnchor(descendant),
    status: resolveConversationStatusIndication({
      conv: descendant.conv,
      background: descendant.backgroundActive ? { active: true, summary: '' } : undefined,
      aggregate: {
        activeCount: descendant.subtreeActiveCount,
        errorCount: descendant.subtreeErrorCount,
        waitingCount: descendant.subtreeWaitingCount,
      },
      viewedConversationIds,
    }),
  }
}
