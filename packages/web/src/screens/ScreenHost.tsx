/**
 * 全屏视图宿主：所有 screen 一律经 PluginUiView 渲染（json / client 双轨，零插件 ID 特判）。
 * 主屏 / 分屏分别由 App 传入对应 target；本组件把 params / isSplit / setParams
 * 组装为协议标准 ScreenProps 经 slotProps 注入插件组件。
 * DOM 骨架复用 `@helmx/ui` 的 `ScreenFrame`（与 `<Screen topbar>` 五大中心同一外壳），
 * 本组件只负责路由、插件匹配、slot 落点与分屏控制。
 */
import * as React from 'react'
import { useCallback, useMemo, useRef, useState } from 'react'
import {
  HelmxIcon,
  ScreenFrame,
  ScreenHostContext,
  useIsomorphicLayoutEffect,
  type ScreenBeforeTabCloseHandler,
  type ScreenHostState,
  type ScreenTabMetaUpdate,
} from '@helmx/ui'
import { ScreenParamsContext } from '@helmx/plugin-client'
import { resolveLocalizedText, type ScreenParamsScope, type ScreenSpec } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useGroupedUi, useLocationTargets, useStoreActions } from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'
import { useScreenSidebarSlot } from '../shell/screen-sidebar-slot-context.js'
import {
  extractScreenTitleParamBasename,
  isDocScreenTarget,
} from '../shell/workspace-tabs-model.js'
import { PluginUiView } from '../ui/PluginUiView.js'

export interface ScreenHostProps {
  pluginId: string
  screenId: string
  isSplit?: boolean
  /** Frozen per-frame target passed by `ScreenWindowStage` so hidden `<Activity>` frames never observe another tab's params. */
  targetOverride?: Extract<ResolvedTarget, { kind: 'screen' }>
  /** Whether this frame is currently visible (`false` while hidden inside `<Activity>`). Defaults to `true`. */
  visible?: boolean
  /** Canonical workspace tab key when mounted inside `ScreenWindowStage`. */
  tabKey?: string
  /** Dynamic tab metadata sink (owned by `ScreenWindowFrame` outside `<Activity>`). */
  onTabMetaChange?: (meta: ScreenTabMetaUpdate) => void
  /** Async close-guard sink (owned by `ScreenWindowFrame` outside `<Activity>`). */
  setBeforeTabClose?: (handler: ScreenBeforeTabCloseHandler | null) => void
  /** Pin enclosing workspace tab (`preview` -> `pinned`). */
  onPinTab?: () => void
  /** Programmatically close enclosing workspace tab (`force: true` bypasses close guards). */
  onCloseTab?: (options?: { force?: boolean }) => void
}

export function ScreenHost({
  pluginId,
  screenId,
  isSplit,
  targetOverride,
  visible,
  tabKey,
  onTabMetaChange,
  setBeforeTabClose,
  onPinTab,
  onCloseTab,
}: ScreenHostProps): React.JSX.Element {
  const groupedUi = useGroupedUi()
  // 顶栏 `.pane-title-group` 内的标题槽、`.pane-actions` 内的动作槽与顶栏下方通栏工具栏槽：
  // 宿主只提供 DOM 落点，插件 `<Screen titlePopover / actions / toolbar>` 经 ScreenHostContext
  // portal 进来（与五大中心共享同一套页面壳结构），无贡献的槽为空不占位。
  const [headerTitleSlot, setHeaderTitleSlot] = useState<HTMLSpanElement | null>(null)
  const [headerActionsSlot, setHeaderActionsSlot] = useState<HTMLDivElement | null>(null)
  const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null)
  const coordKey = `${pluginId}/${screenId}:${tabKey ?? ''}`
  const [scopedTitleClaimed, setScopedTitleClaimed] = useState<{
    coordKey: string
    claimed: boolean
  }>({ coordKey, claimed: false })
  const titleClaimed = scopedTitleClaimed.coordKey === coordKey && scopedTitleClaimed.claimed
  const [scopedDynamicMeta, setScopedDynamicMeta] = useState<{
    coordKey: string
    meta: ScreenTabMetaUpdate
  }>({ coordKey, meta: {} })
  const dynamicMeta = scopedDynamicMeta.coordKey === coordKey ? scopedDynamicMeta.meta : {}
  const sidebarSlotCtx = useScreenSidebarSlot()
  const sidebarOwnerRef = useRef<symbol | null>(null)
  if (sidebarOwnerRef.current === null) {
    sidebarOwnerRef.current = Symbol('screen-sidebar-owner')
  }
  const sidebarOwner = sidebarOwnerRef.current
  const { primaryTarget, rightTarget } = useLocationTargets()
  const { setScreenParams } = useStoreActions()
  const { locale, t } = useWebLocale()
  const matched = groupedUi.screens.find(
    (s) => s.pluginId === pluginId && (s.spec as { id?: string }).id === screenId,
  )

  const isVisible = visible !== false
  const isVisibleRef = useRef(isVisible)
  isVisibleRef.current = isVisible
  // Synchronously flip isVisibleRef on React 19 <Activity mode="hidden"> commit
  // (before deferred OffscreenLane re-renders) so async callbacks cannot leak setParams.
  useIsomorphicLayoutEffect(() => {
    isVisibleRef.current = isVisible
    return () => {
      isVisibleRef.current = false
    }
  }, [isVisible])
  const canHostSidebar = isSplit !== true && isVisible && sidebarSlotCtx !== null && matched !== undefined
  const setOwnedClaim = sidebarSlotCtx?.setOwnedClaim
  const spec = matched !== undefined ? (matched.spec as ScreenSpec) : undefined
  const fallbackSidebarTitle =
    spec !== undefined
      ? resolveLocalizedText(spec.label, locale) || `${pluginId}/${screenId}`
      : undefined

  const handleSidebarClaimChange = useCallback(
    (claimed: boolean, label?: string) => {
      if (!canHostSidebar || setOwnedClaim === undefined) return
      if (!claimed) {
        setOwnedClaim(sidebarOwner, null)
        return
      }
      const trimmed = label?.trim()
      const title = trimmed && trimmed.length > 0 ? trimmed : fallbackSidebarTitle
      setOwnedClaim(sidebarOwner, { pluginId, ...(title !== undefined ? { title } : {}) })
    },
    [canHostSidebar, setOwnedClaim, sidebarOwner, pluginId, fallbackSidebarTitle],
  )

  const handleHeaderTitleClaimChange = useCallback(
    (claimed: boolean) => {
      setScopedTitleClaimed((prev) => {
        if (prev.coordKey === coordKey && prev.claimed === claimed) return prev
        return { coordKey, claimed }
      })
    },
    [coordKey],
  )

  useIsomorphicLayoutEffect(() => {
    if (!isVisible) {
      setScopedTitleClaimed((prev) =>
        prev.coordKey === coordKey && !prev.claimed ? prev : { coordKey, claimed: false },
      )
    }
  }, [isVisible, coordKey])

  const handleTabMetaChange = useCallback(
    (meta: ScreenTabMetaUpdate) => {
      setScopedDynamicMeta((prev) => {
        if (
          prev.coordKey === coordKey &&
          prev.meta.title === meta.title &&
          prev.meta.icon === meta.icon &&
          prev.meta.tooltip === meta.tooltip &&
          prev.meta.dirty === meta.dirty &&
          prev.meta.statusTone === meta.statusTone &&
          prev.meta.statusLabel === meta.statusLabel
        ) {
          return prev
        }
        return { coordKey, meta }
      })
      onTabMetaChange?.(meta)
    },
    [coordKey, onTabMetaChange],
  )

  // Release any sidebar claim synchronously before paint when this host hides inside <Activity>,
  // unmounts, switches to split, changes screen identity, or its plugin disappears/disables.
  useIsomorphicLayoutEffect(() => {
    if (setOwnedClaim === undefined) return
    if (!canHostSidebar) {
      setOwnedClaim(sidebarOwner, null)
      return
    }
    return () => {
      setOwnedClaim(sidebarOwner, null)
    }
  }, [canHostSidebar, setOwnedClaim, sidebarOwner, pluginId, screenId])

  // 主屏（!isSplit 且 visible !== false）接入全局侧栏 portal 槽；隐藏帧与右分屏显式传 null，绝不抢占左栏。
  const sidebarSlot = canHostSidebar ? sidebarSlotCtx.slotElement : null
  const closeMobileSidebar = canHostSidebar ? sidebarSlotCtx.closeMobileSidebar : undefined
  const isMultiDocHosted = isSplit !== true && tabKey !== undefined && spec?.workspaceTabs !== undefined
  // 参数取自冻结帧目标（ScreenWindowStage）或当前屏（主/右舞台各自独立），setParams 同样绑定到当前屏的 store 方法；
  // 单一派生同时供协议 ScreenProps（slotProps）与 useScreenParams 的
  // ScreenParamsContext（屏内嵌套组件免 prop-drilling），URL hash 仍是唯一真相。
  const target: ResolvedTarget | null = targetOverride ?? (isSplit ? rightTarget : primaryTarget)
  // 视图标题（ScreenSpec.label）属 LocalizedText 显示元数据：按 store 权威 locale 解析；
  // 多文档标签页支持动态 tabTitle/tabIcon 覆盖，加载前以 titleParam basename / itemIcon 兜底。
  const isDocTarget =
    isMultiDocHosted &&
    spec !== undefined &&
    target !== null &&
    target.kind === 'screen' &&
    isDocScreenTarget(target, spec.workspaceTabs)
  const fallbackItemIcon = isDocTarget ? spec?.workspaceTabs?.itemIcon : undefined
  const rawTitleParam =
    isDocTarget &&
    spec?.workspaceTabs?.titleParam !== undefined &&
    target !== null &&
    target.kind === 'screen'
      ? target.params?.[spec.workspaceTabs.titleParam]
      : undefined
  const titleParamBasename =
    rawTitleParam !== undefined ? extractScreenTitleParamBasename(rawTitleParam) : ''
  const screenLabel = spec !== undefined ? resolveLocalizedText(spec.label, locale).trim() : ''
  const fallbackTitle =
    (isDocTarget && titleParamBasename !== '' ? titleParamBasename : screenLabel) ||
    `${pluginId}/${screenId}`
  const resolvedTitle = dynamicMeta.title?.trim() || fallbackTitle
  const resolvedIcon = dynamicMeta.icon ?? fallbackItemIcon ?? spec?.icon

  const screenHostState = useMemo<ScreenHostState>(
    () => ({
      hosted: true,
      active: isVisible,
      multiDocHosted: isMultiDocHosted,
      headerTitleSlot,
      headerTitle: resolvedTitle,
      onHeaderTitleClaimChange: handleHeaderTitleClaimChange,
      headerActionsSlot,
      toolbarSlot,
      sidebarSlot,
      onTabMetaChange: handleTabMetaChange,
      ...(setBeforeTabClose !== undefined ? { setBeforeTabClose } : {}),
      ...(onPinTab !== undefined ? { onPinTab } : {}),
      ...(onCloseTab !== undefined ? { onCloseTab } : {}),
      ...(canHostSidebar
        ? {
            sidebarPluginId: pluginId,
            onSidebarClaimChange: handleSidebarClaimChange,
            closeMobileSidebar,
          }
        : {}),
    }),
    [
      isVisible,
      isMultiDocHosted,
      headerTitleSlot,
      resolvedTitle,
      handleHeaderTitleClaimChange,
      headerActionsSlot,
      toolbarSlot,
      sidebarSlot,
      handleTabMetaChange,
      setBeforeTabClose,
      onPinTab,
      onCloseTab,
      canHostSidebar,
      pluginId,
      handleSidebarClaimChange,
      closeMobileSidebar,
    ],
  )

  const screenScope = useMemo<ScreenParamsScope>(() => {
    const params =
      target !== null && target.kind === 'screen' && target.pluginId === pluginId && target.screenId === screenId
        ? target.params ?? {}
        : {}
    return {
      isSplit: isSplit === true,
      params,
      setParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) => {
        // Guard against hidden kept-alive <Activity> frames mutating the active primary target.
        if (isSplit !== true && !isVisibleRef.current) return
        setScreenParams(patch, { split: isSplit === true, push: options?.push })
      },
    }
  }, [pluginId, screenId, isSplit, target, setScreenParams])
  const slotProps = useMemo<Record<string, unknown>>(
    () => ({ pluginId, screenId, ...screenScope }),
    [pluginId, screenId, screenScope],
  )

  if (matched === undefined || spec === undefined) {
    return (
      <ScreenFrame
        icon="alert-triangle"
        title={t('shell.screen.notFoundTitle', { pluginId, screenId })}
        topbarTrailing={isSplit === true ? null : undefined}
      >
        <div className="callout callout-warn">
          <HelmxIcon name="alert-triangle" size={13} />
          <span>
            {t('shell.screen.notFoundBody', { pluginId, screenId })}
          </span>
        </div>
      </ScreenFrame>
    )
  }

  return (
    <ScreenFrame
      icon={resolvedIcon}
      title={resolvedTitle}
      titleHidden={titleClaimed && isVisible}
      titleSlot={<span ref={setHeaderTitleSlot} className="pane-title-slot" />}
      actions={<div ref={setHeaderActionsSlot} className="pane-actions-slot" />}
      toolbar={<div ref={setToolbarSlot} className="screen-host-toolbar-slot" />}
      topbarTrailing={isSplit === true ? null : undefined}
    >
      <ScreenHostContext.Provider value={screenHostState}>
        <ScreenParamsContext.Provider value={screenScope}>
          <PluginUiView
            pluginId={pluginId}
            spec={spec}
            slotProps={slotProps}
            label={t('shell.screen.viewLabel', { id: screenId })}
          />
        </ScreenParamsContext.Provider>
      </ScreenHostContext.Provider>
    </ScreenFrame>
  )
}
