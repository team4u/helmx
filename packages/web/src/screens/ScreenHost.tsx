import * as React from 'react'
import { useCallback, useMemo, useRef, useState } from 'react'
import {
  HelmxIcon, ScreenFrame, ScreenHostContext, useIsomorphicLayoutEffect,
  type ScreenBeforeTabCloseHandler, type ScreenHostState, type ScreenTabMetaUpdate,
} from '@helmx/ui'
import { ScreenParamsContext } from '@helmx/plugin-client'
import { resolveLocalizedText, type ScreenParamsScope, type ScreenSpec } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useGroupedUi, useLocationTargets, useStoreActions } from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'
import { useScreenSidebarSlot } from '../shell/screen-sidebar-slot-context.js'
import { extractScreenTitleParamBasename, isDocScreenTarget } from '../shell/workspace-tabs-model.js'
import { PluginUiView } from '../ui/PluginUiView.js'

export interface ScreenHostProps {
  pluginId: string
  screenId: string
  isSplit?: boolean
  targetOverride?: Extract<ResolvedTarget, { kind: 'screen' }>
  visible?: boolean
  tabKey?: string
  onTabMetaChange?: (meta: ScreenTabMetaUpdate) => void
  setBeforeTabClose?: (handler: ScreenBeforeTabCloseHandler | null) => void
  onPinTab?: () => void
  onCloseTab?: (options?: { force?: boolean }) => void
}

const META_KEYS: ReadonlyArray<keyof ScreenTabMetaUpdate> = ['title', 'icon', 'tooltip', 'dirty', 'statusTone', 'statusLabel']

export function ScreenHost({
  pluginId, screenId, isSplit, targetOverride, visible, tabKey,
  onTabMetaChange, setBeforeTabClose, onPinTab, onCloseTab,
}: ScreenHostProps): React.JSX.Element {
  const groupedUi = useGroupedUi()
  const [headerTitleSlot, setHeaderTitleSlot] = useState<HTMLSpanElement | null>(null)
  const [headerActionsSlot, setHeaderActionsSlot] = useState<HTMLDivElement | null>(null)
  const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null)
  const coordKey = `${pluginId}/${screenId}:${tabKey ?? ''}`
  const [scopedTitleClaimed, setScopedTitleClaimed] = useState({ coordKey, claimed: false })
  const titleClaimed = scopedTitleClaimed.coordKey === coordKey && scopedTitleClaimed.claimed
  const [scopedDynamicMeta, setScopedDynamicMeta] = useState<{ coordKey: string; meta: ScreenTabMetaUpdate }>({ coordKey, meta: {} })
  const dynamicMeta = scopedDynamicMeta.coordKey === coordKey ? scopedDynamicMeta.meta : {}
  const sidebarSlotCtx = useScreenSidebarSlot()
  const sidebarOwnerRef = useRef<symbol | null>(null)
  sidebarOwnerRef.current ??= Symbol('screen-sidebar-owner')
  const sidebarOwner = sidebarOwnerRef.current
  const { primaryTarget, rightTarget } = useLocationTargets()
  const { setScreenParams } = useStoreActions()
  const { locale, t } = useWebLocale()
  const matched = groupedUi.screens.find((s) => s.pluginId === pluginId && (s.spec as { id?: string }).id === screenId)

  const isVisible = visible !== false
  const isVisibleRef = useRef(isVisible)
  isVisibleRef.current = isVisible
  // Synchronously flip isVisibleRef on React 19 <Activity mode="hidden"> commit before deferred re-renders.
  useIsomorphicLayoutEffect(() => {
    isVisibleRef.current = isVisible
    return () => { isVisibleRef.current = false }
  }, [isVisible])

  const canHostSidebar = isSplit !== true && isVisible && sidebarSlotCtx !== null && matched !== undefined
  const setOwnedClaim = sidebarSlotCtx?.setOwnedClaim
  const spec = matched !== undefined ? (matched.spec as ScreenSpec) : undefined
  const fallbackSidebarTitle = spec !== undefined ? resolveLocalizedText(spec.label, locale) || `${pluginId}/${screenId}` : undefined

  const handleSidebarClaimChange = useCallback(
    (claimed: boolean, label?: string) => {
      if (!canHostSidebar || setOwnedClaim === undefined) return
      if (!claimed) { setOwnedClaim(sidebarOwner, null); return }
      const title = label?.trim() || fallbackSidebarTitle
      setOwnedClaim(sidebarOwner, { pluginId, ...(title !== undefined ? { title } : {}) })
    },
    [canHostSidebar, setOwnedClaim, sidebarOwner, pluginId, fallbackSidebarTitle],
  )

  const handleHeaderTitleClaimChange = useCallback(
    (claimed: boolean) => setScopedTitleClaimed((p) => (p.coordKey === coordKey && p.claimed === claimed ? p : { coordKey, claimed })),
    [coordKey],
  )

  useIsomorphicLayoutEffect(() => {
    if (!isVisible) setScopedTitleClaimed((p) => (p.coordKey === coordKey && !p.claimed ? p : { coordKey, claimed: false }))
  }, [isVisible, coordKey])

  const handleTabMetaChange = useCallback(
    (meta: ScreenTabMetaUpdate) => {
      setScopedDynamicMeta((p) =>
        p.coordKey === coordKey && META_KEYS.every((k) => p.meta[k] === meta[k]) ? p : { coordKey, meta },
      )
      onTabMetaChange?.(meta)
    },
    [coordKey, onTabMetaChange],
  )

  useIsomorphicLayoutEffect(() => {
    if (setOwnedClaim === undefined) return
    if (!canHostSidebar) { setOwnedClaim(sidebarOwner, null); return }
    return () => setOwnedClaim(sidebarOwner, null)
  }, [canHostSidebar, setOwnedClaim, sidebarOwner, pluginId, screenId])

  const sidebarSlot = canHostSidebar ? sidebarSlotCtx.slotElement : null
  const closeMobileSidebar = canHostSidebar ? sidebarSlotCtx.closeMobileSidebar : undefined
  const isMultiDocHosted = isSplit !== true && tabKey !== undefined && spec?.workspaceTabs !== undefined
  const target: ResolvedTarget | null = targetOverride ?? (isSplit ? rightTarget : primaryTarget)
  const isDocTarget = isMultiDocHosted && spec !== undefined && target?.kind === 'screen' && isDocScreenTarget(target, spec.workspaceTabs)
  const rawTitleParam = isDocTarget && spec?.workspaceTabs?.titleParam !== undefined && target?.kind === 'screen'
    ? target.params?.[spec.workspaceTabs.titleParam]
    : undefined
  const titleParamBasename = rawTitleParam !== undefined ? extractScreenTitleParamBasename(rawTitleParam) : ''
  const screenLabel = spec !== undefined ? resolveLocalizedText(spec.label, locale).trim() : ''
  const resolvedTitle = dynamicMeta.title?.trim() || ((isDocTarget && titleParamBasename !== '' ? titleParamBasename : screenLabel) || `${pluginId}/${screenId}`)
  const resolvedIcon = dynamicMeta.icon ?? (isDocTarget ? spec?.workspaceTabs?.itemIcon : undefined) ?? spec?.icon

  const screenHostState = useMemo<ScreenHostState>(
    () => ({
      hosted: true, active: isVisible, multiDocHosted: isMultiDocHosted,
      headerTitleSlot, headerTitle: resolvedTitle, onHeaderTitleClaimChange: handleHeaderTitleClaimChange,
      headerActionsSlot, toolbarSlot, sidebarSlot, onTabMetaChange: handleTabMetaChange,
      ...(setBeforeTabClose !== undefined ? { setBeforeTabClose } : {}),
      ...(onPinTab !== undefined ? { onPinTab } : {}),
      ...(onCloseTab !== undefined ? { onCloseTab } : {}),
      ...(canHostSidebar ? { sidebarPluginId: pluginId, onSidebarClaimChange: handleSidebarClaimChange, closeMobileSidebar } : {}),
    }),
    [
      isVisible, isMultiDocHosted, headerTitleSlot, resolvedTitle, handleHeaderTitleClaimChange,
      headerActionsSlot, toolbarSlot, sidebarSlot, handleTabMetaChange, setBeforeTabClose,
      onPinTab, onCloseTab, canHostSidebar, pluginId, handleSidebarClaimChange, closeMobileSidebar,
    ],
  )

  const screenScope = useMemo<ScreenParamsScope>(() => {
    const params = target?.kind === 'screen' && target.pluginId === pluginId && target.screenId === screenId ? (target.params ?? {}) : {}
    return {
      isSplit: isSplit === true,
      params,
      setParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) => {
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
          <span>{t('shell.screen.notFoundBody', { pluginId, screenId })}</span>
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
