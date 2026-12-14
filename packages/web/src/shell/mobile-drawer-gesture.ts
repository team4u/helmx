/**
 * 移动端壳层水平手势纯逻辑状态机与 DOM 冲突守卫（零 React 依赖，可直接单测）：
 *
 * - 壳层手势（避开左右 28px iOS/Android 全面屏系统返回边缘）：
 *   - 主舞台（activeSurface === 'none'）：右滑打开左侧栏；有打开标签时左滑打开标签列表；
 *   - 侧栏展开（activeSurface === 'sidebar'）：仅允许左滑关闭侧栏（绝不连带打开标签列表）；
 * - 复用 `@helmx/ui` 单真源通用水平滑动常量、文本选区检测与 DOM 冲突守卫；
 *   正文左滑采用略严的 1.8 水平轴比与 60px 位移门槛，降低右手拇指上划滚屏的斜掠误触；
 * - DOM 冲突守卫：Radix 浮层/详情抽屉/标签切换器打开时自动阻塞壳层手势，
 *   触摸起点落在表单/代码/表格/横向滚动容器/data-swipe-ignore 内时放行。
 */

import {
  HORIZONTAL_SWIPE_DIRECTION_RATIO,
  HORIZONTAL_SWIPE_EDGE_GUARD_PX,
  HORIZONTAL_SWIPE_LOCK_DISTANCE_PX,
  HORIZONTAL_SWIPE_LOCK_MAX_DELAY_MS,
  HORIZONTAL_SWIPE_MAX_DURATION_MS,
  HORIZONTAL_SWIPE_THRESHOLD_PX,
  hasActiveHorizontalSwipeSelection,
  isHorizontalSwipeExcludedTarget,
  type HorizontalSwipeComputedStyleLike,
} from '@helmx/ui'
import { hasVisibleOverlayElement, isElementVisibleInDocument } from '../lib/dom-visibility.js'

/** 左右系统边缘让位宽度（避开 iOS 左边缘返回与 Android 双侧全面屏返回）。 */
export const SWIPE_EDGE_GUARD_PX = HORIZONTAL_SWIPE_EDGE_GUARD_PX
/** 首段方向锁定距离阈值（达到即裁决水平锁定或永久取消）。 */
export const SWIPE_LOCK_DISTANCE_PX = HORIZONTAL_SWIPE_LOCK_DISTANCE_PX
/** 默认水平主轴比值门槛（|dx| 必须严格大于 |dy| * 1.5）。 */
export const SWIPE_DIRECTION_RATIO = HORIZONTAL_SWIPE_DIRECTION_RATIO
/** 正文区左滑打开标签列表的水平主轴比值门槛（收紧斜角，降低右手上划滚屏误触）。 */
export const SWIPE_TAB_OPEN_DIRECTION_RATIO = 1.8
/** 右滑打开侧栏的最小水平位移。 */
export const SWIPE_OPEN_THRESHOLD_PX = 56
/** 左滑打开标签列表的最小水平位移。 */
export const SWIPE_TAB_OPEN_THRESHOLD_PX = 60
/** 反向滑动关闭侧栏的最小水平位移。 */
export const SWIPE_CLOSE_THRESHOLD_PX = HORIZONTAL_SWIPE_THRESHOLD_PX
/** 按下后走出首段锁定区的最晚时限（超期视为长按选字或停留，直接取消）。 */
export const SWIPE_LOCK_MAX_DELAY_MS = HORIZONTAL_SWIPE_LOCK_MAX_DELAY_MS
/** 单次轻扫的总时长上限。 */
export const SWIPE_MAX_DURATION_MS = HORIZONTAL_SWIPE_MAX_DURATION_MS

export type MobileSwipeSurface = 'none' | 'sidebar'
export type MobileSwipeAction = 'open-sidebar' | 'close-sidebar' | 'open-tab-switcher'
export type DrawerSwipePhase = 'pending' | 'locked' | 'canceled'

export interface DrawerSwipeSession {
  surface: MobileSwipeSurface
  canOpenTabSwitcher: boolean
  /** 仅在 `phase === 'locked'` 时确定具体动作；`pending`/`canceled` 时为 `null`。 */
  action: MobileSwipeAction | null
  phase: DrawerSwipePhase
  startX: number
  startY: number
  startTimeMs: number
  lastX: number
  lastY: number
}

export interface BeginDrawerSwipeInput {
  x: number
  y: number
  timeMs: number
  viewportWidth: number
  activeSurface: MobileSwipeSurface
  /** 主舞台状态下是否允许左滑打开标签列表（无标签或落地骨架态时为 false）。 */
  canOpenTabSwitcher?: boolean
}

function resolveCandidateAction(
  surface: MobileSwipeSurface,
  canOpenTabSwitcher: boolean,
  dx: number,
): MobileSwipeAction | null {
  if (dx === 0) return null
  if (surface === 'sidebar') return dx < 0 ? 'close-sidebar' : null
  if (dx > 0) return 'open-sidebar'
  return canOpenTabSwitcher ? 'open-tab-switcher' : null
}

function getActionDirectionRatio(action: MobileSwipeAction): number {
  return action === 'open-tab-switcher' ? SWIPE_TAB_OPEN_DIRECTION_RATIO : SWIPE_DIRECTION_RATIO
}

function expectsRightwardSwipe(action: MobileSwipeAction): boolean {
  return action === 'open-sidebar'
}

/** 初始化一次候选手势；起点落在左右系统边缘保护区则返回 null。 */
export function beginDrawerSwipe(input: BeginDrawerSwipeInput): DrawerSwipeSession | null {
  const { x, y, timeMs, viewportWidth, activeSurface, canOpenTabSwitcher = false } = input
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(viewportWidth)) return null
  if (viewportWidth <= SWIPE_EDGE_GUARD_PX * 2) return null
  if (x < SWIPE_EDGE_GUARD_PX || x > viewportWidth - SWIPE_EDGE_GUARD_PX) return null
  return {
    surface: activeSurface,
    canOpenTabSwitcher,
    action: null,
    phase: 'pending',
    startX: x,
    startY: y,
    startTimeMs: timeMs,
    lastX: x,
    lastY: y,
  }
}

export interface MoveDrawerSwipeInput {
  x: number
  y: number
  timeMs: number
}

/** 推进候选手势状态：首段满 12px 时锁死方向与目标动作，超期或偏离主轴即永久 canceled。 */
export function moveDrawerSwipe(
  session: DrawerSwipeSession,
  input: MoveDrawerSwipeInput,
): DrawerSwipeSession {
  if (session.phase === 'canceled') return session
  const { x, y, timeMs } = input
  const elapsed = timeMs - session.startTimeMs
  if (elapsed < 0 || elapsed > SWIPE_MAX_DURATION_MS) {
    return { ...session, phase: 'canceled', action: null, lastX: x, lastY: y }
  }

  const dx = x - session.startX
  const dy = y - session.startY
  const absDx = Math.abs(dx)
  const absDy = Math.abs(dy)

  if (session.phase === 'pending') {
    if (Math.max(absDx, absDy) < SWIPE_LOCK_DISTANCE_PX) {
      if (elapsed > SWIPE_LOCK_MAX_DELAY_MS) {
        return { ...session, phase: 'canceled', action: null, lastX: x, lastY: y }
      }
      return { ...session, lastX: x, lastY: y }
    }
    if (elapsed > SWIPE_LOCK_MAX_DELAY_MS) {
      return { ...session, phase: 'canceled', action: null, lastX: x, lastY: y }
    }
    const candidate = resolveCandidateAction(session.surface, session.canOpenTabSwitcher, dx)
    if (candidate !== null && absDx > absDy * getActionDirectionRatio(candidate)) {
      return { ...session, phase: 'locked', action: candidate, lastX: x, lastY: y }
    }
    return { ...session, phase: 'canceled', action: null, lastX: x, lastY: y }
  }

  if (session.action === null) {
    return { ...session, phase: 'canceled', action: null, lastX: x, lastY: y }
  }

  // 已锁定水平方向后若明显转为纵向或反向折返，则取消本次手势
  const stillSameSide = expectsRightwardSwipe(session.action) ? dx > 0 : dx < 0
  if ((!stillSameSide && absDx >= SWIPE_LOCK_DISTANCE_PX) || absDy > absDx) {
    return { ...session, phase: 'canceled', action: null, lastX: x, lastY: y }
  }
  return { ...session, lastX: x, lastY: y }
}

export interface EndDrawerSwipeInput {
  x: number
  y: number
  timeMs: number
  hasNonCollapsedSelection: boolean
}

/** 结束手势裁决：返回应执行的壳层动作或 null。 */
export function endDrawerSwipe(
  session: DrawerSwipeSession,
  input: EndDrawerSwipeInput,
): MobileSwipeAction | null {
  if (session.phase !== 'locked' || session.action === null) return null
  if (input.hasNonCollapsedSelection) return null
  const elapsed = input.timeMs - session.startTimeMs
  if (elapsed < 0 || elapsed > SWIPE_MAX_DURATION_MS) return null
  const dx = input.x - session.startX
  const dy = input.y - session.startY
  if (Math.abs(dx) <= Math.abs(dy) * getActionDirectionRatio(session.action)) return null
  switch (session.action) {
    case 'open-sidebar':
      return dx >= SWIPE_OPEN_THRESHOLD_PX ? 'open-sidebar' : null
    case 'close-sidebar':
      return dx <= -SWIPE_CLOSE_THRESHOLD_PX ? 'close-sidebar' : null
    case 'open-tab-switcher':
      return dx <= -SWIPE_TAB_OPEN_THRESHOLD_PX ? 'open-tab-switcher' : null
  }
}

/**
 * 检测页面当前是否挂载了交互浮层（Radix Dialog/AlertDialog/Menu/Listbox/Popover，
 * 忽略 Tooltip、隐藏/inert 节点、舞台内流式 listbox 与侧栏抽屉自身）。
 */
export function hasBlockingOverlay(doc: Document): boolean {
  if (
    hasVisibleOverlayElement(
      doc,
      '[role="dialog"]:not(.helmx-sidebar), [role="alertdialog"], [role="menu"], [role="listbox"]',
    )
  ) {
    return true
  }
  const poppers = doc.querySelectorAll('[data-radix-popper-content-wrapper]')
  for (const popper of poppers) {
    if (
      isElementVisibleInDocument(popper, { checkInert: true, checkVisibilityStyle: true }) &&
      popper.querySelector('[role="tooltip"]') === null
    ) {
      return true
    }
  }
  return false
}

/** 检测窗口当前是否存在非空文本选区（长按拖选保护）。 */
export const hasActiveTextSelection = hasActiveHorizontalSwipeSelection

const SHELL_EXCLUDED_CLASSES = ['composer-pills', 'helmx-table-wrap', 'mobile-bottom-nav']

export type SwipeComputedStyleLike = HorizontalSwipeComputedStyleLike

/** 判断触摸起点是否位于需要豁免壳层水平手势的元素内（复用 `@helmx/ui` 单真源）。 */
export function isSwipeExcludedTarget(
  target: EventTarget | null,
  boundary: Element | null,
  getStyle?: (el: Element) => SwipeComputedStyleLike,
): boolean {
  return isHorizontalSwipeExcludedTarget(target, boundary, {
    excludedClasses: SHELL_EXCLUDED_CLASSES,
    ...(getStyle !== undefined ? { getStyle } : {}),
  })
}
