import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  ScreenTopbarTrailingContext,
  TabCountButton,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useHelmxSelector,
  useHomeLandingPending,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { resolveTabsButtonStatusLight } from './activity-model.js'
import { TaskView } from './TaskView.js'
import { useGlobalActivity } from './use-global-activity.js'
import { resolveBackgroundTabsStatusLight } from './workspace-tabs-model.js'

export interface MobileWorkspaceTabControlsProps {
  children: ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  hideTopbarTabCount?: boolean
  portalContainer?: HTMLElement | null
  inlineDialog?: boolean
}

export function MobileWorkspaceTabControls({
  children,
  open: controlledOpen,
  onOpenChange: onOpenChangeProp,
  hideTopbarTabCount = false,
  portalContainer,
  inlineDialog,
}: MobileWorkspaceTabControlsProps): ReactNode {
  const isMobileViewport = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const homeLandingPending = useHomeLandingPending()
  const canShowSwitcher = isMobileViewport && !homeLandingPending
  const showTopbarTabButton = useHelmxSelector((s) => canShowSwitcher && !hideTopbarTabCount && s.workspaceTabs.strip.tabs.length > 0)

  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const isControlled = controlledOpen !== undefined
  const switcherOpen = isControlled ? controlledOpen : uncontrolledOpen
  const setSwitcherOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) setUncontrolledOpen(next)
      onOpenChangeProp?.(next)
    },
    [isControlled, onOpenChangeProp],
  )
  useEffect(() => {
    if (!canShowSwitcher && switcherOpen) setSwitcherOpen(false)
  }, [canShowSwitcher, switcherOpen, setSwitcherOpen])

  const mobileTabButton = useMemo(
    () => showTopbarTabButton ? <MobileWorkspaceTabCount open={switcherOpen} onOpenChange={setSwitcherOpen} /> : null,
    [showTopbarTabButton, switcherOpen, setSwitcherOpen],
  )

  return (
    <ScreenTopbarTrailingContext.Provider value={mobileTabButton}>
      {children}
      {canShowSwitcher && switcherOpen && (
        <TaskView
          initialScope="open"
          onClose={() => setSwitcherOpen(false)}
          portalContainer={portalContainer}
          inline={inlineDialog}
        />
      )}
    </ScreenTopbarTrailingContext.Provider>
  )
}

function MobileWorkspaceTabCount({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }): ReactNode {
  const { tabs, activeKey } = useWorkspaceTabs().strip
  const activitySummary = useGlobalActivity()
  const { t } = useWebLocale()
  const status = resolveTabsButtonStatusLight(resolveBackgroundTabsStatusLight(tabs, activeKey), activitySummary)
  const label = t('shell.tabs.mobileSwitcherAria', { count: tabs.length })
  return (
    <TabCountButton
      count={tabs.length}
      statusTone={status?.statusTone}
      statusLabel={status?.statusLabel}
      active={open}
      ariaLabel={label}
      title={label}
      className="mobile-workspace-tab-btn"
      onClick={() => onOpenChange(true)}
    />
  )
}
