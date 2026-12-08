/**
 * 按根会话树独立结算的后台浏览器通知装配 hook：订阅全局实时状态 → 纯函数
 * 快照 → 防抖确认后经 DOM 边界投递。App 根（HelmxShellInner）挂载一次。
 *
 * - 自洽发现所需 badge doc：复用 collectBackgroundBadgeDocs 找出启用面板的
 *   按会话角标 doc，经 store.ensurePluginDoc 按需加载（幂等去重，与侧栏共用
 *   同一通道）——不把 Sidebar 当作隐式必需的数据加载者；
 * - badge doc 未完成首次加载期间保持全局未知（badgeUnknown = true），阻止任何
 *   根会话树误报「已完成」（blocked 通知不受未知门控阻滞，独立及时提醒）；
 * - 按根会话树独立结算完成通知：树 A 仍在运行不阻塞树 B 结算完成；每棵树在
 *   周期内持续累计参与会话（含被归并的派生子会话），跨被本树活动取消的防抖
 *   窗口保留；结算时无 error 报「Helmx 会话已完成」，有 error 报「Helmx 会话已结束」
 *   （附「有失败」），tag 为 `helmx-conv-${rootId}`，点击跳转 rootId（仍存在时）；
 * - 等待处理（blocked）独立立即通道：树内任意会话新进入 blocked 或水位推进
 *   （stateChangeSeq:pendingAskCount 变化），即使同树仍有后台任务或 badge doc
 *   尚未就绪，经短防抖 blockedSettleMs 确认仍处 blocked 即处理一次；挂载/开启/
 *   首连时登记既有 blocked 基线水位不误报；无论此刻是否前台均记录已处理水位并
 *   清空该树此前完成周期累计（仅保留此刻仍在机器在途的会话），避免因卡在等待
 *   人类而同时误报「已完成」；
 * - SSE 断流挂起：任一通道防抖到期时若断流，置本树对应 hold 标记待重连后按最新
 *   事实复核；偏好关闭 / 未认证即清空全部计时、周期累计与水位基线；
 * - 权限、连接与页面非前台活跃（!isPageActive()）在触发当刻逐项现场复核。
 */
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { createWebTranslator } from '../i18n/catalog.js'
import {
  isPageActive,
  readBrowserNotificationPermission,
  showBrowserNotification,
} from '../lib/browser-notification.js'
import {
  useAuthConnection,
  useConversationBackgroundSlice,
  useConversations,
  useGroupedUi,
  usePluginDocsSubset,
  useStoreActions,
  useThemePreferencesState,
  type HelmxStoreActions,
} from '../lib/store-context.js'
import {
  collectScreenItemStatusDocs,
  composeScreenItemNotification,
  composeTreeBlockedNotification,
  composeTreeCompletionNotification,
  getBlockedWatermark,
  isScreenItemQuietTone,
  resolveActivitySnapshot,
  resolveNotificationRootId,
  resolveScreenItemActivitySnapshot,
  shouldDeliverQuietNotification,
  type QuietNotificationDraft,
  type RootTreeActivity,
  type ScreenItemNotificationDraft,
  type ScreenItemQuietTone,
} from './quiet-notify-model.js'

/** 时序参数（集中定义；对象引用共享，测试可临时改写后复原，与 sseClientTimings 同约定）。 */
export const quietNotifyTimings = {
  /** 完成通知需持续安静的最短时长（毫秒），吸收子代理归零后异步唤醒父会话与 followUp 衔接。 */
  settleMs: 2_500,
  /** blocked 等待处理状态确认短防抖时长（毫秒），吸收瞬时过渡抖动。 */
  blockedSettleMs: 500,
}

/** 按根会话树去重 tag：同树新状态互相替换不堆积，不同根会话互不覆盖。 */
const treeNotificationTag = (rootId: number): string => `helmx-conv-${rootId}`

/** 单棵根会话树的周期与防抖状态。 */
interface RootTreeCycle {
  /** 本周期该树累计参与机器活动的会话 ID（跨被活动取消的防抖窗口保留）。 */
  accumulatedConversationIds: Set<number>
  /** 该树累计周期最近一次观测到的根会话归属是否属于 helmx（用于临时 helmx 会话完成后立即删除的场景防误报）。 */
  rootOwnedByHelmx: boolean
  /** 完成通知防抖计时器（null = 未在计时）。 */
  completionTimer: ReturnType<typeof setTimeout> | null
  /** 完成安静已满窗但 SSE 断流：保留周期等重连后按最新事实结算。 */
  holdForReconnect: boolean
  /** blocked 短防抖计时器（null = 未在计时）。 */
  blockedTimer: ReturnType<typeof setTimeout> | null
  /** blocked 防抖已满窗但 SSE 断流：保留待复核标记等重连后按最新事实处理。 */
  blockedHoldForReconnect: boolean
}

/** 通知状态机全部可变状态（ref 持有，避免状态机自身触发重渲染）。 */
interface NotifierState {
  trees: Map<number, RootTreeCycle>
  /** 已登记基线或已处理过的 blocked 会话水位（convId -> `${stateChangeSeq}:${pendingAskCount}`）。 */
  handledBlockedWatermarks: Map<number, string>
  /** 本轮跟踪周期是否已完成初始 blocked 基线登记。 */
  baselineSeeded: boolean
}

function ensureTreeCycle(trees: Map<number, RootTreeCycle>, rootId: number): RootTreeCycle {
  let cycle = trees.get(rootId)
  if (cycle === undefined) {
    cycle = {
      accumulatedConversationIds: new Set<number>(),
      rootOwnedByHelmx: false,
      completionTimer: null,
      holdForReconnect: false,
      blockedTimer: null,
      blockedHoldForReconnect: false,
    }
    trees.set(rootId, cycle)
  }
  return cycle
}

function pruneTreeCycleIfEmpty(trees: Map<number, RootTreeCycle>, rootId: number): void {
  const cycle = trees.get(rootId)
  if (cycle === undefined) return
  if (
    cycle.accumulatedConversationIds.size === 0 &&
    cycle.completionTimer === null &&
    !cycle.holdForReconnect &&
    cycle.blockedTimer === null &&
    !cycle.blockedHoldForReconnect
  ) {
    trees.delete(rootId)
  }
}

function buildConversationIndex(
  conversations: ReadonlyArray<ConversationSummary>,
): Map<number, ConversationSummary> {
  return new Map<number, ConversationSummary>(
    conversations.map((conversation) => [conversation.id, conversation] as [number, ConversationSummary]),
  )
}

function hasUnacknowledgedBlocked(
  treeSnap: RootTreeActivity | undefined,
  byId: ReadonlyMap<number, ConversationSummary>,
  handledWatermarks: ReadonlyMap<number, string>,
): boolean {
  if (treeSnap === undefined) return false
  for (const id of treeSnap.blockedConversationIds) {
    const conv = byId.get(id)
    if (conv === undefined) continue
    if (handledWatermarks.get(id) !== getBlockedWatermark(conv)) return true
  }
  return false
}

/** 投递当刻逐项现场复核（认证、偏好、权限、连接、页面非前台）后才真正弹出，点击跳转主会话。 */
function deliverTreeNotification(
  rootId: number,
  draft: QuietNotificationDraft | null,
  flags: { authenticated: boolean; quietNotifyEnabled: boolean; sseConnected: boolean },
  openTarget: HelmxStoreActions['openTarget'],
): void {
  if (draft === null) return
  if (
    !shouldDeliverQuietNotification({
      authenticated: flags.authenticated,
      preferenceEnabled: flags.quietNotifyEnabled,
      permission: readBrowserNotificationPermission(),
      connected: flags.sseConnected,
      pageActive: isPageActive(),
    })
  ) {
    return
  }
  const primaryConversationId = draft.primaryConversationId
  showBrowserNotification({
    title: draft.title,
    body: draft.body,
    tag: treeNotificationTag(rootId),
    url: primaryConversationId === null ? undefined : `/#/c/${primaryConversationId}`,
    onClick:
      primaryConversationId === null
        ? undefined
        : () => openTarget({ kind: 'conversation', conversationId: primaryConversationId }),
  })
}

/** 单个声明式插件屏条目的防抖与断流挂起状态。 */
interface ScreenItemCycle {
  pendingTone: ScreenItemQuietTone | null
  timer: ReturnType<typeof setTimeout> | null
  holdForReconnect: boolean
}

/** 声明式插件屏条目的通知状态机可变状态。 */
interface ScreenNotifierState {
  /** 已登记初始基线的 public doc key（首载/重开/重载后不误报存量状态）。 */
  seededDocKeys: Set<string>
  /** 每个条目已确认或已处理的最新静默通知灯色（离开该灯色即释放，再次进入视为新事件）。 */
  handledTones: Map<string, ScreenItemQuietTone>
  /** 活跃的防抖计时器与断流挂起标记（按 item.key 索引）。 */
  cycles: Map<string, ScreenItemCycle>
}

function ensureScreenItemCycle(
  cycles: Map<string, ScreenItemCycle>,
  key: string,
): ScreenItemCycle {
  let cycle = cycles.get(key)
  if (cycle === undefined) {
    cycle = { pendingTone: null, timer: null, holdForReconnect: false }
    cycles.set(key, cycle)
  }
  return cycle
}

function clearScreenItemCycle(cycles: Map<string, ScreenItemCycle>, key: string): void {
  const cycle = cycles.get(key)
  if (cycle === undefined) return
  if (cycle.timer !== null) clearTimeout(cycle.timer)
  cycles.delete(key)
}

function deliverScreenItemNotification(
  draft: ScreenItemNotificationDraft,
  flags: { authenticated: boolean; quietNotifyEnabled: boolean; sseConnected: boolean },
  openTarget: HelmxStoreActions['openTarget'],
): void {
  if (
    !shouldDeliverQuietNotification({
      authenticated: flags.authenticated,
      preferenceEnabled: flags.quietNotifyEnabled,
      permission: readBrowserNotificationPermission(),
      connected: flags.sseConnected,
      pageActive: isPageActive(),
    })
  ) {
    return
  }
  showBrowserNotification({
    title: draft.title,
    body: draft.body,
    tag: draft.tag,
    url: draft.url,
    onClick: () => openTarget(draft.target),
  })
}

export function useQuietNotifier(): void {
  const conversations = useConversations()
  const groupedUi = useGroupedUi()
  const { badgeDocs, pendingBadgeDocs, snapshot: backgroundSnapshot } = useConversationBackgroundSlice()
  const { authenticated, sseConnected } = useAuthConnection()
  const { locale, quietNotifyEnabled } = useThemePreferencesState()
  const { ensurePluginDoc, openTarget } = useStoreActions()

  // 语言切换只更新 locale ref，不进任何回调/effect 依赖：badge doc 发现与订阅
  // 不因切换语言重跑，投递时刻（防抖计时器/重连复核回调）按当前 locale 构造
  // WebMessageTranslator 直接传入 composeTree*，既不重连重新请求，也不经英文二次解析。
  const localeRef = useRef(locale)

  const background = backgroundSnapshot.byConversation

  // badge doc 自洽发现与按需加载（幂等去重由 ensurePluginDoc 保证）。当前启用
  // 面板所需 doc 只要不在 store 快照中就保持未知，包括插件重载清空后的窗口；
  // ensure 失败时 store 已明示 toast，未知持续到后续状态变化重试，绝不误报已完成。
  useEffect(() => {
    if (!authenticated) return
    for (const ref of badgeDocs) {
      if (pendingBadgeDocs.has(`${ref.pluginId}/${ref.doc}`)) {
        void ensurePluginDoc(ref.pluginId, ref.doc)
      }
    }
  }, [badgeDocs, pendingBadgeDocs, authenticated, ensurePluginDoc])

  // 声明式多文档插件屏（ScreenSpec.workspaceTabs.itemStatus）自洽发现与按需加载。
  const screenDocRefs = useMemo(
    () => collectScreenItemStatusDocs(groupedUi.screens),
    [groupedUi.screens],
  )
  const screenDocKeys = useMemo(
    () => screenDocRefs.map((ref) => `${ref.pluginId}/${ref.doc}`),
    [screenDocRefs],
  )
  const screenPluginDocs = usePluginDocsSubset(screenDocKeys)

  useEffect(() => {
    if (!authenticated || !quietNotifyEnabled) return
    for (const ref of screenDocRefs) {
      if (!Object.hasOwn(screenPluginDocs, `${ref.pluginId}/${ref.doc}`)) {
        void ensurePluginDoc(ref.pluginId, ref.doc)
      }
    }
  }, [screenDocRefs, screenPluginDocs, authenticated, quietNotifyEnabled, ensurePluginDoc])

  const snapshot = useMemo(
    () => resolveActivitySnapshot({ conversations, background, pendingBadgeDocs }),
    [conversations, background, pendingBadgeDocs],
  )
  const screenSnapshot = useMemo(
    () => resolveScreenItemActivitySnapshot({ screens: groupedUi.screens, pluginDocs: screenPluginDocs }),
    [groupedUi.screens, screenPluginDocs],
  )

  // 计时器仅从已提交 render 后的 layout/passive effect 启动，latest refs 同步也
  // 放在 layout effect，避免并发 React 放弃 render 时泄漏未提交快照。
  const snapshotRef = useRef(snapshot)
  const screenSnapshotRef = useRef(screenSnapshot)
  const conversationsRef = useRef(conversations)
  const flagsRef = useRef({ authenticated, quietNotifyEnabled, sseConnected })
  const stateRef = useRef<NotifierState>({
    trees: new Map(),
    handledBlockedWatermarks: new Map(),
    baselineSeeded: false,
  })
  const screenStateRef = useRef<ScreenNotifierState>({
    seededDocKeys: new Set(),
    handledTones: new Map(),
    cycles: new Map(),
  })

  const settleCompletionRef = useRef<(rootId: number) => void>(() => {})
  const settleBlockedRef = useRef<(rootId: number) => void>(() => {})
  const settleScreenItemRef = useRef<(key: string) => void>(() => {})

  useLayoutEffect(() => {
    snapshotRef.current = snapshot
    screenSnapshotRef.current = screenSnapshot
    conversationsRef.current = conversations
    flagsRef.current = { authenticated, quietNotifyEnabled, sseConnected }
    localeRef.current = locale

    const state = stateRef.current
    const screenState = screenStateRef.current
    if (authenticated && quietNotifyEnabled) {
      const byId = buildConversationIndex(conversations)

      // 首次进入跟踪状态（挂载初值、关闭后重开、或初始 SSE 快照首达）时先登记
      // 已处于 blocked 态的基线水位，确保页面打开时已待审批会话不误报。
      if (!state.baselineSeeded && sseConnected) {
        for (const conv of conversations) {
          if (conv.status === 'blocked') {
            state.handledBlockedWatermarks.set(conv.id, getBlockedWatermark(conv))
          }
        }
        state.baselineSeeded = true
      }

      // 离开 blocked 态的会话释放其水位，后续再次进入 blocked 时视为新待处理。
      const currentBlockedIds = new Set<number>()
      for (const treeSnap of snapshot.trees.values()) {
        for (const id of treeSnap.blockedConversationIds) currentBlockedIds.add(id)
      }
      for (const id of state.handledBlockedWatermarks.keys()) {
        if (!currentBlockedIds.has(id)) state.handledBlockedWatermarks.delete(id)
      }

      // 声明式多文档屏条目：插件停用或重载清除缓存时撤回已建基线；首载 doc 时登记存量基线不误报。
      for (const docKey of [...screenState.seededDocKeys]) {
        if (!screenSnapshot.declaredDocKeys.has(docKey) || !screenSnapshot.loadedDocKeys.has(docKey)) {
          screenState.seededDocKeys.delete(docKey)
        }
      }
      if (sseConnected) {
        for (const docKey of screenSnapshot.loadedDocKeys) {
          if (screenState.seededDocKeys.has(docKey)) continue
          for (const entry of screenSnapshot.items.values()) {
            if (entry.docKey === docKey && isScreenItemQuietTone(entry.statusTone)) {
              screenState.handledTones.set(entry.key, entry.statusTone)
            }
          }
          screenState.seededDocKeys.add(docKey)
        }
      }
      // 离开已处理状态灯（或条目/插件已消失）的声明式屏条目释放水位，后续再进入视为新事件。
      for (const [key, tone] of [...screenState.handledTones.entries()]) {
        const live = screenSnapshot.items.get(key)
        if (live === undefined || live.statusTone !== tone) {
          screenState.handledTones.delete(key)
        }
      }

      // 父节点被删时将存活参与者迁移到新存活根，避免旧根在子会话仍在途时抢跑结算。
      for (const [treeId, cycle] of state.trees) {
        for (const cid of [...cycle.accumulatedConversationIds]) {
          if (!byId.has(cid)) continue
          const currentRootId = resolveNotificationRootId(byId, cid)
          if (currentRootId !== treeId) {
            cycle.accumulatedConversationIds.delete(cid)
            const targetCycle = ensureTreeCycle(state.trees, currentRootId)
            targetCycle.accumulatedConversationIds.add(cid)
            const rootSummary = byId.get(currentRootId)
            if (rootSummary !== undefined) {
              targetCycle.rootOwnedByHelmx = rootSummary.ownedBy === 'helmx'
            }
          }
        }
      }

      // 累计各树当前机器在途参与者。
      for (const [rootId, treeSnap] of snapshot.trees) {
        if (treeSnap.activeConversationIds.size === 0) continue
        const cycle = ensureTreeCycle(state.trees, rootId)
        const rootSummary = byId.get(rootId)
        if (rootSummary !== undefined) {
          cycle.rootOwnedByHelmx = rootSummary.ownedBy === 'helmx'
        }
        for (const id of treeSnap.activeConversationIds) {
          cycle.accumulatedConversationIds.add(id)
        }
      }
    }

    settleCompletionRef.current = (rootId: number) => {
      const currentFlags = flagsRef.current
      if (!currentFlags.authenticated || !currentFlags.quietNotifyEnabled) return
      const currentState = stateRef.current
      const cycle = currentState.trees.get(rootId)
      if (cycle === undefined || cycle.accumulatedConversationIds.size === 0) return
      const currentSnapshot = snapshotRef.current
      const treeSnap = currentSnapshot.trees.get(rootId)
      const isTreeIdle =
        !currentSnapshot.badgeUnknown &&
        (treeSnap === undefined ||
          (treeSnap.activeConversationIds.size === 0 && treeSnap.blockedConversationIds.size === 0))
      if (!isTreeIdle) return
      if (!currentFlags.sseConnected) {
        cycle.holdForReconnect = true
        return
      }
      const accumulated = new Set(cycle.accumulatedConversationIds)
      const rootOwnedByHelmx = cycle.rootOwnedByHelmx
      cycle.accumulatedConversationIds.clear()
      cycle.rootOwnedByHelmx = false
      cycle.holdForReconnect = false
      const draft = composeTreeCompletionNotification({
        rootId,
        accumulatedConversationIds: accumulated,
        rootOwnedByHelmx,
        conversations: conversationsRef.current,
        t: createWebTranslator(localeRef.current),
      })
      pruneTreeCycleIfEmpty(currentState.trees, rootId)
      deliverTreeNotification(rootId, draft, currentFlags, openTarget)
    }

    settleBlockedRef.current = (rootId: number) => {
      const currentFlags = flagsRef.current
      if (!currentFlags.authenticated || !currentFlags.quietNotifyEnabled) return
      const currentState = stateRef.current
      const cycle = currentState.trees.get(rootId)
      const treeSnap = snapshotRef.current.trees.get(rootId)
      const currentConversations = conversationsRef.current
      const byId = buildConversationIndex(currentConversations)
      if (!hasUnacknowledgedBlocked(treeSnap, byId, currentState.handledBlockedWatermarks)) {
        if (cycle !== undefined) cycle.blockedHoldForReconnect = false
        return
      }
      if (!currentFlags.sseConnected) {
        ensureTreeCycle(currentState.trees, rootId).blockedHoldForReconnect = true
        return
      }
      const activeNow = treeSnap?.activeConversationIds ?? new Set<number>()
      const blockedNow = treeSnap?.blockedConversationIds ?? new Set<number>()
      const draft = composeTreeBlockedNotification({
        rootId,
        blockedConversationIds: blockedNow,
        accumulatedConversationIds: cycle?.accumulatedConversationIds,
        conversations: currentConversations,
        t: createWebTranslator(localeRef.current),
      })
      // 无论页面此刻是否在前台，均标记本次 blocked 水位已处理（防切后台后滞后补弹或重复提醒）。
      for (const id of blockedNow) {
        const conv = byId.get(id)
        if (conv !== undefined) currentState.handledBlockedWatermarks.set(id, getBlockedWatermark(conv))
      }
      // 清空该树此前的完成周期累计（仅保留此刻仍在机器在途的会话），避免因卡在等待人类停下而误报「已完成」。
      if (cycle !== undefined) {
        cycle.blockedHoldForReconnect = false
        cycle.accumulatedConversationIds = new Set(activeNow)
        if (cycle.completionTimer !== null) {
          clearTimeout(cycle.completionTimer)
          cycle.completionTimer = null
        }
        cycle.holdForReconnect = false
        pruneTreeCycleIfEmpty(currentState.trees, rootId)
      }
      deliverTreeNotification(rootId, draft, currentFlags, openTarget)
    }

    settleScreenItemRef.current = (key: string) => {
      const currentFlags = flagsRef.current
      if (!currentFlags.authenticated || !currentFlags.quietNotifyEnabled) return
      const currentScreenState = screenStateRef.current
      const liveItem = screenSnapshotRef.current.items.get(key)
      if (
        liveItem === undefined ||
        !currentScreenState.seededDocKeys.has(liveItem.docKey) ||
        !isScreenItemQuietTone(liveItem.statusTone) ||
        currentScreenState.handledTones.get(key) === liveItem.statusTone
      ) {
        clearScreenItemCycle(currentScreenState.cycles, key)
        return
      }
      if (!currentFlags.sseConnected) {
        const cycle = ensureScreenItemCycle(currentScreenState.cycles, key)
        cycle.pendingTone = liveItem.statusTone
        cycle.holdForReconnect = true
        return
      }
      const tone = liveItem.statusTone
      // 无论页面此刻是否在前台，均标记本次状态灯已处理（防切后台后滞后补弹或重复提醒）。
      currentScreenState.handledTones.set(key, tone)
      clearScreenItemCycle(currentScreenState.cycles, key)
      const currentLocale = localeRef.current
      const draft = composeScreenItemNotification({
        item: liveItem,
        tone,
        locale: currentLocale,
        t: createWebTranslator(currentLocale),
      })
      deliverScreenItemNotification(draft, currentFlags, openTarget)
    }
  }, [snapshot, screenSnapshot, conversations, authenticated, quietNotifyEnabled, sseConnected, locale, openTarget])

  useEffect(() => {
    const state = stateRef.current
    const screenState = screenStateRef.current
    if (!authenticated || !quietNotifyEnabled) {
      // 明确放弃周期：清空全部计时、周期累计、重连待结算与 blocked 基线（关闭期间不追踪）。
      for (const cycle of state.trees.values()) {
        if (cycle.completionTimer !== null) clearTimeout(cycle.completionTimer)
        if (cycle.blockedTimer !== null) clearTimeout(cycle.blockedTimer)
      }
      state.trees.clear()
      state.handledBlockedWatermarks.clear()
      state.baselineSeeded = false

      for (const cycle of screenState.cycles.values()) {
        if (cycle.timer !== null) clearTimeout(cycle.timer)
      }
      screenState.cycles.clear()
      screenState.handledTones.clear()
      screenState.seededDocKeys.clear()
      return
    }

    const byId = buildConversationIndex(conversations)
    const allRootIds = new Set<number>([...snapshot.trees.keys(), ...state.trees.keys()])
    for (const rootId of allRootIds) {
      const treeSnap = snapshot.trees.get(rootId)
      const cycle = state.trees.get(rootId)

      // 1) blocked 等待处理通道：独立于同树其他并行后台任务与 badgeUnknown。
      const pendingBlocked = hasUnacknowledgedBlocked(treeSnap, byId, state.handledBlockedWatermarks)
      if (!pendingBlocked) {
        if (cycle !== undefined) {
          if (cycle.blockedTimer !== null) {
            clearTimeout(cycle.blockedTimer)
            cycle.blockedTimer = null
          }
          cycle.blockedHoldForReconnect = false
        }
      } else {
        const targetCycle = ensureTreeCycle(state.trees, rootId)
        if (targetCycle.blockedHoldForReconnect) {
          if (sseConnected) {
            targetCycle.blockedHoldForReconnect = false
            settleBlockedRef.current(rootId)
          }
        } else if (targetCycle.blockedTimer === null) {
          targetCycle.blockedTimer = setTimeout(() => {
            const current = stateRef.current.trees.get(rootId)
            if (current !== undefined) current.blockedTimer = null
            settleBlockedRef.current(rootId)
          }, quietNotifyTimings.blockedSettleMs)
        }
      }

      // 2) 完成通知通道：该树无在途、无 blocked 且 !badgeUnknown 才进入防抖窗口。
      const latestCycle = state.trees.get(rootId)
      if (latestCycle === undefined) continue
      const treeActive = (treeSnap?.activeConversationIds.size ?? 0) > 0
      const treeBlocked = (treeSnap?.blockedConversationIds.size ?? 0) > 0
      const treeIdleForCompletion = !snapshot.badgeUnknown && !treeActive && !treeBlocked

      if (!treeIdleForCompletion) {
        if (latestCycle.completionTimer !== null) {
          clearTimeout(latestCycle.completionTimer)
          latestCycle.completionTimer = null
        }
        latestCycle.holdForReconnect = false
      } else if (latestCycle.holdForReconnect) {
        if (sseConnected) {
          latestCycle.holdForReconnect = false
          settleCompletionRef.current(rootId)
        }
      } else if (latestCycle.accumulatedConversationIds.size > 0 && latestCycle.completionTimer === null) {
        latestCycle.completionTimer = setTimeout(() => {
          const current = stateRef.current.trees.get(rootId)
          if (current !== undefined) current.completionTimer = null
          settleCompletionRef.current(rootId)
        }, quietNotifyTimings.settleMs)
      }

      pruneTreeCycleIfEmpty(state.trees, rootId)
    }

    // 3) 声明式多文档插件屏条目（ScreenSpec.workspaceTabs.itemStatus）后台通知通道。
    const allScreenItemKeys = new Set<string>([
      ...screenSnapshot.items.keys(),
      ...screenState.cycles.keys(),
    ])
    for (const key of allScreenItemKeys) {
      const entry = screenSnapshot.items.get(key)
      const needsNotice =
        entry !== undefined &&
        screenState.seededDocKeys.has(entry.docKey) &&
        isScreenItemQuietTone(entry.statusTone) &&
        screenState.handledTones.get(key) !== entry.statusTone

      if (!needsNotice) {
        clearScreenItemCycle(screenState.cycles, key)
        continue
      }

      const tone = entry.statusTone as ScreenItemQuietTone
      const cycle = ensureScreenItemCycle(screenState.cycles, key)
      if (cycle.holdForReconnect) {
        if (sseConnected) {
          cycle.holdForReconnect = false
          settleScreenItemRef.current(key)
        }
        continue
      }
      if (cycle.timer !== null && cycle.pendingTone !== tone) {
        clearTimeout(cycle.timer)
        cycle.timer = null
      }
      if (cycle.timer === null) {
        cycle.pendingTone = tone
        cycle.timer = setTimeout(() => {
          const current = screenStateRef.current.cycles.get(key)
          if (current !== undefined) current.timer = null
          settleScreenItemRef.current(key)
        }, quietNotifyTimings.blockedSettleMs)
      }
    }
  }, [snapshot, screenSnapshot, conversations, authenticated, quietNotifyEnabled, sseConnected])

  useEffect(
    () => () => {
      for (const cycle of stateRef.current.trees.values()) {
        if (cycle.completionTimer !== null) {
          clearTimeout(cycle.completionTimer)
          cycle.completionTimer = null
        }
        if (cycle.blockedTimer !== null) {
          clearTimeout(cycle.blockedTimer)
          cycle.blockedTimer = null
        }
      }
      for (const cycle of screenStateRef.current.cycles.values()) {
        if (cycle.timer !== null) {
          clearTimeout(cycle.timer)
          cycle.timer = null
        }
      }
    },
    [],
  )
}
