/**
 * 全屏视图宿主：所有 screen 一律经 PluginUiView 渲染（json / client 双轨，零插件 ID 特判）。
 * 主屏 / 分屏分别由 App 传入对应 target；本组件把 params / isSplit / setParams
 * 组装为协议标准 ScreenProps 经 slotProps 注入插件组件。
 * DOM 骨架复用 `@helmx/ui` 的 `ScreenFrame`（与 `<Screen topbar>` 五大中心同一外壳），
 * 本组件只负责路由、插件匹配、slot 落点与分屏控制。
 */
import * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { HelmxIcon, ScreenFrame, ScreenHostContext, type ScreenHostState } from '@helmx/ui'
import { ScreenParamsContext } from '@helmx/plugin-client'
import { resolveLocalizedText, type ScreenParamsScope, type ScreenSpec } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useGroupedUi, useLocationTargets, useStoreActions } from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'
import { useScreenSidebarSlot } from '../shell/screen-sidebar-slot-context.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { CloseSplitButton, SplitToggleButton } from '../ui/SplitControls.js'
import { usePaneSplitToggle } from '../ui/use-pane-split-toggle.js'

export interface ScreenHostProps {
  pluginId: string
  screenId: string
  isSplit?: boolean
  onCloseSplit?: () => void
}

export function ScreenHost({ pluginId, screenId, isSplit, onCloseSplit }: ScreenHostProps): React.JSX.Element {
  const groupedUi = useGroupedUi()
  // 顶栏 `.pane-actions` 内的动作槽与顶栏下方通栏工具栏槽：宿主只提供 DOM 落点，
  // 插件 `<Screen actions>` 与 `<Screen toolbar>` 经 ScreenHostContext portal 进来
  // （与五大中心共享同一套页面壳结构），无贡献的槽为空不占位。
  const [headerActionsSlot, setHeaderActionsSlot] = useState<HTMLDivElement | null>(null)
  const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null)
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

  const canHostSidebar = isSplit !== true && sidebarSlotCtx !== null && matched !== undefined
  const setOwnedClaim = sidebarSlotCtx?.setOwnedClaim
  const fallbackSidebarTitle =
    matched !== undefined
      ? resolveLocalizedText((matched.spec as ScreenSpec).label, locale) || `${pluginId}/${screenId}`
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

  // Release any sidebar claim immediately when this host unmounts, switches to split,
  // changes screen identity, or its plugin disappears/disables.
  useEffect(() => {
    if (setOwnedClaim === undefined) return
    if (!canHostSidebar) {
      setOwnedClaim(sidebarOwner, null)
      return
    }
    return () => {
      setOwnedClaim(sidebarOwner, null)
    }
  }, [canHostSidebar, setOwnedClaim, sidebarOwner, pluginId, screenId])

  // 主屏（!isSplit）接入全局侧栏 portal 槽；右分屏（isSplit === true）显式传 null，绝不抢占左栏。
  const sidebarSlot = canHostSidebar ? sidebarSlotCtx.slotElement : null
  const closeMobileSidebar = canHostSidebar ? sidebarSlotCtx.closeMobileSidebar : undefined
  const screenHostState = useMemo<ScreenHostState>(
    () => ({
      hosted: true,
      headerActionsSlot,
      toolbarSlot,
      sidebarSlot,
      ...(canHostSidebar
        ? {
            sidebarPluginId: pluginId,
            onSidebarClaimChange: handleSidebarClaimChange,
            closeMobileSidebar,
          }
        : {}),
    }),
    [
      headerActionsSlot,
      toolbarSlot,
      sidebarSlot,
      canHostSidebar,
      pluginId,
      handleSidebarClaimChange,
      closeMobileSidebar,
    ],
  )

  // 参数取自当前屏（主/右舞台各自独立），setParams 同样绑定到当前屏的 store 方法；
  // 单一派生同时供协议 ScreenProps（slotProps）与 useScreenParams 的
  // ScreenParamsContext（屏内嵌套组件免 prop-drilling），URL hash 仍是唯一真相。
  const target: ResolvedTarget | null = isSplit ? rightTarget : primaryTarget
  const screenScope = useMemo<ScreenParamsScope>(() => {
    const params =
      target !== null && target.kind === 'screen' && target.pluginId === pluginId && target.screenId === screenId
        ? target.params ?? {}
        : {}
    return {
      isSplit: isSplit === true,
      params,
      setParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) =>
        setScreenParams(patch, { split: isSplit === true, push: options?.push }),
    }
  }, [pluginId, screenId, isSplit, target, setScreenParams])
  const slotProps = useMemo<Record<string, unknown>>(
    () => ({ pluginId, screenId, ...screenScope }),
    [pluginId, screenId, screenScope],
  )

  const { isSplitActive, toggleSplit } = usePaneSplitToggle({
    isSplit,
    onCloseSplit,
    getSplitTarget: () => ({
      kind: 'screen',
      pluginId,
      screenId,
      params: target !== null && target.kind === 'screen' ? target.params : undefined,
    }),
  })

  const splitControls = isSplit ? (
    <CloseSplitButton onCloseSplit={onCloseSplit} />
  ) : (
    <SplitToggleButton isSplitActive={isSplitActive} onToggleSplit={toggleSplit} />
  )

  if (matched === undefined) {
    return (
      <ScreenFrame
        icon="alert-triangle"
        title={t('shell.screen.notFoundTitle', { pluginId, screenId })}
        topbarEnd={splitControls}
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

  // 视图标题（ScreenSpec.label）属 LocalizedText 显示元数据：按 store 权威 locale 解析。
  const spec = matched.spec as ScreenSpec

  return (
    <ScreenFrame
      icon={spec.icon}
      title={resolveLocalizedText(spec.label, locale) || `${pluginId}/${screenId}`}
      actions={<div ref={setHeaderActionsSlot} className="pane-actions-slot" />}
      topbarEnd={splitControls}
      toolbar={<div ref={setToolbarSlot} className="screen-host-toolbar-slot" />}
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
