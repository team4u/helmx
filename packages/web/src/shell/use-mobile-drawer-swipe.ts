/**
 * 移动端壳层水平滑动手势 Hook：全程 { passive: true } 绑定在壳层容器，不阻塞原生滚动线程。
 * 支持正文右滑开侧栏 / 侧栏左滑关侧栏、正文左滑开标签列表 / 标签列表右滑关标签列表。
 * 状态机与全部防误触守卫内聚于 mobile-drawer-gesture.ts。
 */
import { useEffect, useRef, type RefObject } from 'react'
import {
  beginDrawerSwipe,
  endDrawerSwipe,
  hasActiveTextSelection,
  hasBlockingOverlay,
  isSwipeExcludedTarget,
  moveDrawerSwipe,
  type DrawerSwipeSession,
  type MobileSwipeSurface,
} from './mobile-drawer-gesture.js'

export interface UseMobileDrawerSwipeOptions {
  /** 壳层容器 ref（监听冒泡 touch 事件与作为祖先遍历边界）。 */
  containerRef: RefObject<HTMLElement | null>
  /** 是否启用（仅移动端视口且无主弹窗/右舞台浮层时启用）。 */
  enabled: boolean
  /** 当前移动端侧栏是否展开。 */
  sidebarOpen: boolean
  /** 当前移动端标签列表是否展开。 */
  tabSwitcherOpen?: boolean
  /** 主舞台状态下是否允许左滑打开标签列表（无标签或落地骨架态时为 false）。 */
  canOpenTabSwitcher?: boolean
  onOpenSidebar: () => void
  onCloseSidebar: () => void
  onOpenTabSwitcher?: () => void
  onCloseTabSwitcher?: () => void
}

export function useMobileDrawerSwipe(options: UseMobileDrawerSwipeOptions): void {
  const {
    containerRef,
    enabled,
    sidebarOpen,
    tabSwitcherOpen = false,
    canOpenTabSwitcher = false,
    onOpenSidebar,
    onCloseSidebar,
    onOpenTabSwitcher,
    onCloseTabSwitcher,
  } = options
  const latestRef = useRef({
    sidebarOpen,
    tabSwitcherOpen,
    canOpenTabSwitcher,
    onOpenSidebar,
    onCloseSidebar,
    onOpenTabSwitcher,
    onCloseTabSwitcher,
  })
  latestRef.current = {
    sidebarOpen,
    tabSwitcherOpen,
    canOpenTabSwitcher,
    onOpenSidebar,
    onCloseSidebar,
    onOpenTabSwitcher,
    onCloseTabSwitcher,
  }

  useEffect(() => {
    const el = containerRef.current
    if (!enabled || el === null) return

    let session: DrawerSwipeSession | null = null

    const onTouchStart = (event: TouchEvent): void => {
      session = null
      if (event.touches.length !== 1) return
      const touch = event.touches[0]
      if (touch === undefined) return
      const doc = el.ownerDocument
      const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
      const current = latestRef.current
      const activeSurface: MobileSwipeSurface = current.sidebarOpen
        ? 'sidebar'
        : current.tabSwitcherOpen
          ? 'tab-switcher'
          : 'none'
      if (hasBlockingOverlay(doc, { allowTabSwitcher: activeSurface === 'tab-switcher' })) return
      if (hasActiveTextSelection(win)) return
      if (isSwipeExcludedTarget(event.target, el)) return
      const viewportWidth = win?.innerWidth ?? el.clientWidth
      session = beginDrawerSwipe({
        x: touch.clientX,
        y: touch.clientY,
        timeMs: event.timeStamp > 0 ? event.timeStamp : Date.now(),
        viewportWidth,
        activeSurface,
        canOpenTabSwitcher: current.canOpenTabSwitcher && current.onOpenTabSwitcher !== undefined,
      })
    }

    const onTouchMove = (event: TouchEvent): void => {
      if (session === null) return
      if (event.touches.length !== 1) {
        session = null
        return
      }
      const touch = event.touches[0]
      if (touch === undefined) {
        session = null
        return
      }
      session = moveDrawerSwipe(session, {
        x: touch.clientX,
        y: touch.clientY,
        timeMs: event.timeStamp > 0 ? event.timeStamp : Date.now(),
      })
      if (session.phase === 'canceled') {
        session = null
      }
    }

    const onTouchEnd = (event: TouchEvent): void => {
      const active = session
      session = null
      if (active === null) return
      const touch = event.changedTouches[0]
      const doc = el.ownerDocument
      const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
      if (hasBlockingOverlay(doc, { allowTabSwitcher: active.surface === 'tab-switcher' })) return
      const action = endDrawerSwipe(active, {
        x: touch?.clientX ?? active.lastX,
        y: touch?.clientY ?? active.lastY,
        timeMs: event.timeStamp > 0 ? event.timeStamp : Date.now(),
        hasNonCollapsedSelection: hasActiveTextSelection(win),
      })
      if (action === 'open-sidebar') latestRef.current.onOpenSidebar()
      else if (action === 'close-sidebar') latestRef.current.onCloseSidebar()
      else if (action === 'open-tab-switcher') latestRef.current.onOpenTabSwitcher?.()
      else if (action === 'close-tab-switcher') latestRef.current.onCloseTabSwitcher?.()
    }

    const onTouchCancel = (): void => {
      session = null
    }

    el.addEventListener('touchstart', onTouchStart, { passive: true })
    el.addEventListener('touchmove', onTouchMove, { passive: true })
    el.addEventListener('touchend', onTouchEnd, { passive: true })
    el.addEventListener('touchcancel', onTouchCancel, { passive: true })
    return () => {
      el.removeEventListener('touchstart', onTouchStart)
      el.removeEventListener('touchmove', onTouchMove)
      el.removeEventListener('touchend', onTouchEnd)
      el.removeEventListener('touchcancel', onTouchCancel)
    }
  }, [containerRef, enabled])
}
