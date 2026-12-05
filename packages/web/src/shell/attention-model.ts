/**
 * 全局并发态势纯函数层（零 React / DOM 依赖，可直接单测）。
 *
 * 口径严格同源自既有模型，绝不重复实现判定：
 * - 根会话树聚合复用 quiet-notify-model 的 resolveNotificationRootId（沿
 *   parentConversationId 上溯到最高存活祖先，防御环与脏深度）；
 * - 后台在途复用 background-activity-model 的 ConversationBackgroundIndex
 *   （workbench badge tone=accent + 上下文精简），以及
 *   resolveStandingStatusIndicator 的代表位裁决（error > blocked > working >
 *   done > idle，平手保留列表头）与后台摘要合并；
 * - 暴露边界复用 sidebar-model 的 isConversationArchived /
 *   collectEnabledPluginIds / isProfileVisible：已归档根会话、已停用插件托管
 *   Profile 的会话不进态势；被 sidebarSection 接管的活跃会话（托管 / 后台
 *   Worker 等）依然纳入——并发在跑的工作无论挂在哪个空间都不允许失明。
 *
 * 诚实性：摘要只呈现真实 lastError / doing / backgroundSummary / 后代运行
 * 计数，绝不编造进度百分比；tone 只是既有五态事实的聚合灯色。逐树明细的
 * 展示形态是侧栏工作集与会话总览（overview-model 消费 aggregateAttentionTrees，
 * 保持全量运行/待处理口径）；Activity Rail 对话空间图标与移动端汉堡按钮消费
 * 视野外入口态势指示（buildAttentionModel 按成员级排除正在查看的会话），灯色复用
 * @helmx/ui 的 StatusLightTone，多处信号并存时按唯一聚合优先级 STATUS_LIGHT_PRIORITY
 * 裁决：需处理（failed > blocked）> 有新结果（done）> 运行中（working > background）。
 */

import type { ConversationSummary, Profile } from '@helmx/protocol/browser'
import { STATUS_LIGHT_PRIORITY, type StatusLightTone } from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { activeRightStageFrame } from '../lib/right-stage-model.js'
import { modalConversationId, type ActiveModal, type ResolvedTarget, type RightStageState } from '../lib/types.js'
import { resolveStandingStatusIndicator } from './background-activity-model.js'
import { resolveNotificationRootId } from './quiet-notify-model.js'
import { isConversationArchived } from '../conversation/archive-model.js'
import {
  collectEnabledPluginIds,
  isProfileVisible,
  type ConversationBackgroundIndex,
} from './conversation-status-model.js'
import type { PluginActivityLike } from '../lib/live-state.js'

/** 态势三桶：需处理 > 有新结果 > 运行中。 */
export type AttentionBucket = 'needs_attention' | 'running' | 'unread_done'

/** 会话是否处于「等待人类」状态（blocked 或有待答 Ask）。 */
function isWaitingForHuman(conv: Pick<ConversationSummary, 'status' | 'pendingAskCount'>): boolean {
  return conv.status === 'blocked' || conv.pendingAskCount > 0
}

/** 会话是否机器活跃（working 或后台在途）。 */
function isMachineActive(
  conv: Pick<ConversationSummary, 'id' | 'status'>,
  background: ConversationBackgroundIndex,
): boolean {
  return conv.status === 'working' || background.get(conv.id)?.active === true
}

/**
 * 全局视野外态势指示（移动端汉堡按钮与 Activity Rail 对话空间圆点消费）：
 * 基于 aggregateAttentionTrees 的根树与曝光边界，对 `viewedConversationIds`
 * 做成员级视野外排除（正在当前屏幕查看的会话不点亮抽屉/空间入口圆点，同树
 * 未查看后代的异常/审批/在途信号保留）；`#/overview` 仍通过
 * aggregateAttentionTrees 保持全量口径。
 */
export interface GlobalAttentionIndicator {
  /** 需处理树数（failed 或等待人类）。 */
  needsAttentionCount: number
  /** 运行中树数（成员 working 或仅后台在途）。 */
  runningCount: number
  /** 有新结果树数（根 done 且 unread）。 */
  unreadDoneCount: number
  /** 参与计数的树总数。 */
  totalCount: number
  /** 聚合灯色（@helmx/ui StatusLightTone；跨树按 STATUS_LIGHT_PRIORITY 裁决，无信号为 null）。 */
  tone: StatusLightTone | null
}

/** 根树聚合中间产物：态势平铺条目与会话总览共用的单树事实（含未落入三桶的安静树）。 */
export interface AttentionTreeAggregate {
  /** 根会话（树的锚点）。 */
  root: ConversationSummary
  /** 整棵子树成员（含根；输入顺序）。 */
  members: ConversationSummary[]
  hasError: boolean
  hasWaiting: boolean
  hasMachineActive: boolean
  /** 三桶归属；无任何信号（安静树）为 null。 */
  bucket: AttentionBucket | null
  /** 树内最高优先级状态代表（failed > blocked > working > done > idle）。 */
  representative: ConversationSummary
  /** 树内任一会话后台在途（badge accent / 上下文精简）。 */
  backgroundActive: boolean
  /** 树内后台摘要（去重后以「 · 」连接，可为空串）。 */
  backgroundSummary: string
  /** 子树中除根外正在 working/blocked 或后台在途的后代会话数。 */
  activeDescendantCount: number
  /** 点击直达目标：树内有等待人类的会话时指向最新一条（直达审批现场），否则根会话。 */
  targetConversationId: number
}

/**
 * 按根会话树聚合全量事实（态势微标、侧栏工作集与会话总览共享的唯一聚合口径）：
 * - 沿 resolveNotificationRootId 上溯归树；根按 createdAt 倒序（同刻 id 倒序）；
 * - 暴露边界：已归档根树、根会话 Profile 被已停用插件托管的树不产出；
 *   sidebarSection 接管的会话照常纳入；
 * - 乐观已读：若传入 viewedConversationIds，正在查看的根会话不进入
 *   `unread_done`（与 useUnreadSync 的前台自动清未读同源，消除网络返回前
 *   窗口期的计数与绿点错位）；`needs_attention` 与 `running` 绝不做当前
 *   会话排除，保证所有页面的全局态势计数与总览 1:1 稳定一致；
 * - 安静树（bucket === null）也产出——总览「全部」筛选需要。
 */
export function aggregateAttentionTrees(input: {
  conversations: ReadonlyArray<ConversationSummary>
  background: ConversationBackgroundIndex
  profiles: ReadonlyArray<Profile>
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
  /** 当前正在查看的会话 ID（仅用于 unread_done 乐观已读；缺省不做乐观已读）。 */
  viewedConversationIds?: ReadonlySet<number>
}): AttentionTreeAggregate[] {
  const viewed = input.viewedConversationIds ?? EMPTY_VIEWED
  const byId = new Map<number, ConversationSummary>(
    input.conversations.map((conversation) => [conversation.id, conversation] as const),
  )
  const enabledPluginIds = collectEnabledPluginIds(input.plugins)

  const trees = new Map<number, ConversationSummary[]>()
  for (const conversation of input.conversations) {
    const rootId = resolveNotificationRootId(byId, conversation.id)
    const members = trees.get(rootId)
    if (members) members.push(conversation)
    else trees.set(rootId, [conversation])
  }
  const rootIds = [...trees.keys()].sort((a, b) => {
    const rootA = byId.get(a)!
    const rootB = byId.get(b)!
    return rootB.createdAt - rootA.createdAt || rootB.id - rootA.id
  })

  const aggregates: AttentionTreeAggregate[] = []
  for (const rootId of rootIds) {
    const root = byId.get(rootId)
    const members = trees.get(rootId)
    if (root === undefined || members === undefined) continue
    if (isConversationArchived(root)) continue
    const rootProfile = input.profiles.find((profile) => profile.id === root.profileId)
    if (rootProfile !== undefined && !isProfileVisible(rootProfile, enabledPluginIds)) continue

    let hasError = false
    let hasWaiting = false
    let hasMachineActive = false
    let activeDescendantCount = 0
    for (const member of members) {
      if (member.status === 'error') hasError = true
      if (isWaitingForHuman(member)) hasWaiting = true
      if (isMachineActive(member, input.background)) hasMachineActive = true
      if (member.id !== root.id && (member.status === 'working' || member.status === 'blocked' || input.background.get(member.id)?.active === true)) {
        activeDescendantCount += 1
      }
    }
    const isAutomatedRoot = root.ownedBy === 'helmx'
    const bucket: AttentionBucket | null = hasError || hasWaiting
      ? 'needs_attention'
      : hasMachineActive
        ? 'running'
        : !isAutomatedRoot && root.status === 'done' && root.unread === true && !viewed.has(root.id)
          ? 'unread_done'
          : null

    // 代表位与后台聚合：成员按 updatedAt 倒序传入，平手保留最近更新者（确定性）。
    const membersByRecency = [...members].sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
    const standing = resolveStandingStatusIndicator(membersByRecency, input.background)
    if (standing === null) continue

    // 直达目标：树内有等待人类的会话时指向最新一条（updatedAt 倒序，同刻 id 倒序）。
    let targetConversationId = root.id
    for (const member of members) {
      if (!isWaitingForHuman(member)) continue
      const current = byId.get(targetConversationId)
      const currentIsWaiting = current !== undefined && isWaitingForHuman(current)
      if (
        !currentIsWaiting ||
        member.updatedAt > current!.updatedAt ||
        (member.updatedAt === current!.updatedAt && member.id > current!.id)
      ) {
        targetConversationId = member.id
      }
    }

    aggregates.push({
      root,
      members,
      hasError,
      hasWaiting,
      hasMachineActive,
      bucket,
      representative: standing.representative,
      backgroundActive: standing.backgroundActive,
      backgroundSummary: standing.backgroundSummary,
      activeDescendantCount,
      targetConversationId,
    })
  }
  return aggregates
}

/**
 * 构建全局视野外态势指示（移动端汉堡按钮与 Activity Rail 对话空间按钮的同源 indicator）：
 * 基于 aggregateAttentionTrees 对每棵根树的成员做 `viewedConversationIds` 成员级排除
 * （只剔除当前主屏/分屏/顶层抽屉正在查看的会话自身，同树未查看后代仍计入），并按
 * `STATUS_LIGHT_PRIORITY` 裁决最高优先级灯色（需处理 > 有新结果 > 运行中）；运行中树
 * 有成员在 working 时点亮 working，只有后台在途时点亮 background 空心蓝环。
 */
export function buildAttentionModel(input: {
  conversations: ReadonlyArray<ConversationSummary>
  background: ConversationBackgroundIndex
  profiles: ReadonlyArray<Profile>
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
  /** 当前正在查看的会话 ID（成员级视野外排除；缺省不排除任何会话）。 */
  viewedConversationIds?: ReadonlySet<number>
}): GlobalAttentionIndicator {
  const viewed = input.viewedConversationIds ?? EMPTY_VIEWED
  let needsAttentionCount = 0
  let runningCount = 0
  let unreadDoneCount = 0
  let totalCount = 0
  let toneRank = 0
  let tone: StatusLightTone | null = null
  for (const aggregate of aggregateAttentionTrees(input)) {
    const { root, members } = aggregate
    let unviewedHasError = false
    let unviewedHasWaiting = false
    let unviewedHasMachineActive = false
    let unviewedHasWorking = false
    for (const member of members) {
      if (viewed.has(member.id)) continue
      if (member.status === 'error') unviewedHasError = true
      if (isWaitingForHuman(member)) unviewedHasWaiting = true
      if (member.status === 'working') unviewedHasWorking = true
      if (isMachineActive(member, input.background)) unviewedHasMachineActive = true
    }
    const isAutomatedRoot = root.ownedBy === 'helmx'
    const indicatorBucket: AttentionBucket | null = unviewedHasError || unviewedHasWaiting
      ? 'needs_attention'
      : unviewedHasMachineActive
        ? 'running'
        : !isAutomatedRoot && root.status === 'done' && root.unread === true && !viewed.has(root.id)
          ? 'unread_done'
          : null
    if (indicatorBucket === null) continue
    // 自动化顶层根树：后台运行/完成保持静默，仅在 error/blocked 时计入全局态势微标。
    if (isAutomatedRoot && indicatorBucket !== 'needs_attention') continue
    totalCount += 1
    if (indicatorBucket === 'needs_attention') needsAttentionCount += 1
    else if (indicatorBucket === 'running') runningCount += 1
    else unreadDoneCount += 1
    const indicatorTone: StatusLightTone =
      indicatorBucket === 'needs_attention'
        ? unviewedHasError
          ? 'failed'
          : 'blocked'
        : indicatorBucket === 'unread_done'
          ? 'done'
          : unviewedHasWorking
            ? 'working'
            : 'background'
    if (STATUS_LIGHT_PRIORITY[indicatorTone] > toneRank) {
      toneRank = STATUS_LIGHT_PRIORITY[indicatorTone]
      tone = indicatorTone
    }
  }

  return { needsAttentionCount, runningCount, unreadDoneCount, totalCount, tone }
}

/**
 * 诚实树摘要（态势行与总览卡片共用）：优先呈现根自身事实，再呈现后台摘要和子树计数；
 * 不用单个子代理的局部 doing 冒充整棵树进度。
 */
export function composeHonestTreeSummary(input: {
  representative: ConversationSummary
  backgroundActive: boolean
  backgroundSummary: string
  activeDescendantCount: number
  /** Root status prevents a descendant's local doing text from masquerading as the tree summary. */
  root?: ConversationSummary
  t: WebMessageTranslator
}): string {
  const { t } = input
  const representative = input.representative
  if (representative.status === 'error' && representative.lastError?.trim()) {
    return representative.lastError.trim()
  }
  if (input.root?.status === 'working' && input.root.doing?.trim()) {
    return input.root.doing.trim()
  }
  if (input.activeDescendantCount > 0) {
    return t('shell.attention.descendantsActive', { count: input.activeDescendantCount })
  }
  if (input.backgroundActive && input.backgroundSummary.trim()) {
    return input.backgroundSummary.trim()
  }
  // Callers without a root preserve the standalone representative contract.
  if (input.root === undefined && input.activeDescendantCount === 0 && representative.status === 'working' && representative.doing?.trim()) {
    return representative.doing.trim()
  }
  return ''
}

/**
 * 收集当前主屏/分屏/顶层抽屉/关联弹窗正在查看的会话 ID：
 * 供 aggregateAttentionTrees 的 `unread_done` 乐观已读与卡片绿点即时消除使用
 * （与 useUnreadSync 的前台可见会话口径严格同源）。
 */
export function collectViewedConversationIds(input: {
  primaryTarget: ResolvedTarget | null
  rightTarget?: ResolvedTarget | null
  rightStage?: RightStageState
  activeModal?: ActiveModal
}): Set<number> {
  const viewed = new Set<number>()
  for (const target of [input.primaryTarget, input.rightTarget ?? null]) {
    if (target?.kind === 'conversation') viewed.add(target.conversationId)
  }
  const activeRight = input.rightStage !== undefined ? activeRightStageFrame(input.rightStage) : undefined
  if (activeRight?.kind === 'conversation') {
    viewed.add(activeRight.conversationId)
  }
  const modalConvId = input.activeModal !== undefined ? modalConversationId(input.activeModal) : undefined
  if (modalConvId !== undefined) viewed.add(modalConvId)
  return viewed
}

const EMPTY_VIEWED: ReadonlySet<number> = new Set()

/**
 * 态势可读摘要（移动端汉堡按钮与 Activity Rail 对话空间按钮的 aria-label / Tooltip 附加段）：
 * 只列出非零桶，按优先级（需处理 · 有新结果 · 运行中）以「 · 」连接；无信号返回空串（调用方据此不加后缀）。
 */
export function composeAttentionSummary(
  indicator: GlobalAttentionIndicator,
  t: WebMessageTranslator,
): string {
  const parts: string[] = []
  if (indicator.needsAttentionCount > 0) {
    parts.push(t('shell.attention.needsCount', { count: indicator.needsAttentionCount }))
  }
  if (indicator.unreadDoneCount > 0) {
    parts.push(t('shell.attention.unreadCount', { count: indicator.unreadDoneCount }))
  }
  if (indicator.runningCount > 0) {
    parts.push(t('shell.attention.runningCount', { count: indicator.runningCount }))
  }
  return parts.join(' · ')
}
