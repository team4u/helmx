/**
 * Unified right stage shell:
 * - Renders `rightStack` inside an inline side-by-side container on desktop
 *   (`inline={true}`, `>= 1024px`) or inside a single Radix modal Dialog on
 *   narrower viewports (`inline={false}`, `< 1024px`);
 * - Keeps up to `MAX_RIGHT_STAGE_KEEPALIVE_FRAMES` top frames mounted under
 *   React 19 `<Activity>`;
 * - Hosts conversation frames with inline multi-surface tabs, standalone
 *   workbench frames (single 46px header + breadcrumbs), and secondary targets
 *   with zero duplicate headers.
 */
import { Activity, useMemo, type ReactNode } from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  HelmxIcon,
  IconButton,
  Tooltip,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  isRightStageFrameKeepAlive,
  resolveRightWorkbenchConversationId,
  rightStageFrameKey,
  topRightStageFrame,
} from '../lib/right-stage-model.js'
import {
  useConversationDetail,
  useConversations,
  useGroupedUi,
  useRightMaximized,
  useRightStack,
  useStoreActions,
} from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'
import { MaximizeRightStageButton } from '../ui/SplitControls.js'
import { RightStageContext, type RightStageContextValue } from '../ui/right-stage-context.js'
import { ConversationPane } from './ConversationPane.js'
import { WorkbenchView } from './WorkbenchView.js'
import { resolveRightFrameLabel, resolveRightStageAriaLabel } from './right-stage-view-model.js'

export interface RightStageShellProps {
  /** True when mounted inline inside `.helmx-right-pane` (>= 1024px); false renders a modal overlay dialog. */
  inline: boolean
  activeConversationId: number | undefined
  renderTargetPane: (
    target: Exclude<ResolvedTarget, { kind: 'conversation' }>,
    opts: { onCloseSplit: () => void },
  ) => ReactNode
  /** Skip Radix portal in happy-dom / inline DOM tests when overlay mode is active. */
  disablePortal?: boolean
}

function RightStageBreadcrumbNav({
  rightStack,
  frameLabels,
  prevLabel,
  onBack,
  onTruncate,
}: {
  rightStack: ReturnType<typeof useRightStack>
  frameLabels: ReadonlyArray<string>
  prevLabel: string | undefined
  onBack: () => void
  onTruncate: (index: number) => void
}) {
  const { t } = useWebLocale()
  return (
    <div className="right-stage-nav">
      {rightStack.length > 1 && prevLabel !== undefined ? (
        <Tooltip content={t('conv.rightStage.backAria', { label: prevLabel })} side="bottom">
          <Button
            size="sm"
            variant="ghost"
            className="right-stage-back-btn"
            icon={<HelmxIcon name="arrow-left" size={13} />}
            aria-label={t('conv.rightStage.backAria', { label: prevLabel })}
            onClick={onBack}
          >
            <span className="right-stage-back-label">{t('conv.rightStage.backLabel')}</span>
          </Button>
        </Tooltip>
      ) : null}
      <nav className="right-stage-crumbs" aria-label={t('conv.rightStage.breadcrumbAria')}>
        {rightStack.map((frame, index) => {
          const key = rightStageFrameKey(frame)
          const label = frameLabels[index] ?? key
          const isLast = index === rightStack.length - 1
          return (
            <span key={key} className="right-stage-crumb-item">
              {index > 0 ? <HelmxIcon name="chevron-right" size={11} className="right-stage-crumb-sep" /> : null}
              {isLast ? (
                <span className="right-stage-crumb-current" aria-current="page" title={label}>
                  {label}
                </span>
              ) : (
                <button
                  type="button"
                  className="right-stage-crumb-btn"
                  title={label}
                  onClick={() => onTruncate(index)}
                >
                  {label}
                </button>
              )}
            </span>
          )
        })}
      </nav>
    </div>
  )
}

export function RightStageShell({
  inline,
  activeConversationId,
  renderTargetPane,
  disablePortal = false,
}: RightStageShellProps): ReactNode {
  const rightStack = useRightStack()
  const rightMaximized = useRightMaximized()
  const conversations = useConversations()
  const groupedUi = useGroupedUi()
  const { locale, t } = useWebLocale()
  const {
    setWorkbenchTab,
    setRightConversationTab,
    promoteRightConversationToPrimary,
    popRightFrame,
    truncateRightStack,
    closeRightStage,
    toggleRightMaximized,
  } = useStoreActions()

  const topFrame = topRightStageFrame(rightStack)
  const topConvDetail = useConversationDetail(topFrame?.kind === 'conversation' ? topFrame.conversationId : undefined)
  const frameLabels = useMemo(
    () =>
      rightStack.map((frame, idx) =>
        resolveRightFrameLabel({
          frame,
          conversations,
          ...(idx === rightStack.length - 1 && topConvDetail !== undefined
            ? { topConversationDetailTitle: topConvDetail.title }
            : {}),
          groupedUi,
          locale,
          t,
        }),
      ),
    [rightStack, conversations, topConvDetail, groupedUi, locale, t],
  )
  const prevLabel = rightStack.length > 1 ? frameLabels[rightStack.length - 2] : undefined
  const topAriaLabel = useMemo(
    () =>
      topFrame !== undefined
        ? resolveRightStageAriaLabel({
            topFrame,
            conversations,
            ...(topConvDetail !== undefined ? { topConversationDetailTitle: topConvDetail.title } : {}),
            groupedUi,
            locale,
            t,
          })
        : t('conv.rightStage.stageAria'),
    [topFrame, conversations, topConvDetail, groupedUi, locale, t],
  )

  const stageContextValue = useMemo<RightStageContextValue>(
    () => ({
      inline,
      maximized: inline && rightMaximized,
      stackDepth: rightStack.length,
      ...(prevLabel !== undefined ? { prevLabel, onBack: popRightFrame } : {}),
      ...(inline ? { onToggleMaximize: toggleRightMaximized } : {}),
      onClose: closeRightStage,
    }),
    [inline, rightMaximized, rightStack.length, prevLabel, popRightFrame, toggleRightMaximized, closeRightStage],
  )

  if (rightStack.length === 0 || topFrame === undefined) return null

  const framesBody = (
    <div className="right-stage-body">
      {rightStack.map((frame, index) => {
        if (!isRightStageFrameKeepAlive(rightStack.length, index)) return null
        const key = rightStageFrameKey(frame)
        const isTop = index === rightStack.length - 1
        return (
          <Activity key={key} mode={isTop ? 'visible' : 'hidden'}>
            <div
              className="right-stage-frame"
              data-right-frame-visible={isTop ? 'true' : 'false'}
              hidden={!isTop}
            >
              {frame.kind === 'conversation' ? (
                <div className="right-stage-conv-frame">
                  {rightStack.length > 2 ? (
                    <div className="right-stage-subbar">
                      <RightStageBreadcrumbNav
                        rightStack={rightStack}
                        frameLabels={frameLabels}
                        prevLabel={prevLabel}
                        onBack={popRightFrame}
                        onTruncate={truncateRightStack}
                      />
                    </div>
                  ) : null}
                  <ConversationPane
                    conversationId={frame.conversationId}
                    isSplit
                    activeSurfaceTab={frame.tab}
                    onSurfaceTabChange={setRightConversationTab}
                    onPromoteToPrimary={promoteRightConversationToPrimary}
                    rightStageBack={rightStack.length === 2 && prevLabel !== undefined ? { label: prevLabel, onBack: popRightFrame } : undefined}
                    onCloseSplit={closeRightStage}
                    staged={isTop}
                  />
                </div>
              ) : frame.kind === 'workbench' ? (
                <div className="right-stage-wb-frame">
                  <header className="pane-topbar right-stage-wb-header">
                    {rightStack.length > 1 ? (
                      <RightStageBreadcrumbNav
                        rightStack={rightStack}
                        frameLabels={frameLabels}
                        prevLabel={prevLabel}
                        onBack={popRightFrame}
                        onTruncate={truncateRightStack}
                      />
                    ) : (
                      <div className="right-stage-nav">
                        <span className="right-stage-single-title" title={frameLabels[index]}>
                          {frameLabels[index]}
                        </span>
                      </div>
                    )}
                    <div className="pane-actions right-stage-actions">
                      {inline ? (
                        <MaximizeRightStageButton
                          maximized={rightMaximized}
                          onToggle={toggleRightMaximized}
                        />
                      ) : null}
                      <Tooltip content={t('conv.rightStage.close')} side="bottom">
                        <IconButton
                          icon={<HelmxIcon name="x" size={14} />}
                          variant="ghost"
                          size="sm"
                          className="right-stage-close-btn split-close-btn"
                          aria-label={t('conv.rightStage.close')}
                          onClick={closeRightStage}
                        />
                      </Tooltip>
                    </div>
                  </header>
                  <WorkbenchView
                    conversationId={resolveRightWorkbenchConversationId(rightStack, index, activeConversationId)}
                    tab={frame.tab}
                    onTabChange={setWorkbenchTab}
                    active={isTop}
                  />
                </div>
              ) : (
                <div className="right-stage-target-frame">
                  {rightStack.length > 1 ? (
                    <div className="right-stage-subbar">
                      <RightStageBreadcrumbNav
                        rightStack={rightStack}
                        frameLabels={frameLabels}
                        prevLabel={prevLabel}
                        onBack={popRightFrame}
                        onTruncate={truncateRightStack}
                      />
                    </div>
                  ) : null}
                  {renderTargetPane(frame, { onCloseSplit: closeRightStage })}
                </div>
              )}
            </div>
          </Activity>
        )
      })}
    </div>
  )

  if (inline) {
    return (
      <RightStageContext.Provider value={stageContextValue}>
        <div
          className="right-stage-shell is-inline"
          data-right-mode="inline"
          data-right-depth={rightStack.length}
          aria-label={topAriaLabel}
        >
          {framesBody}
        </div>
      </RightStageContext.Provider>
    )
  }

  return (
    <Dialog
      open
      modal
      inline={disablePortal}
      onOpenChange={(open) => {
        if (!open) closeRightStage()
      }}
    >
      <DialogPortal inline={disablePortal}>
        <DialogOverlay className="right-stage-overlay-backdrop" aria-label={t('conv.rightStage.close')} />
        <DialogContent
          className="right-stage-overlay-dialog"
          data-helmx-panel="split"
          data-right-mode="overlay"
          data-right-depth={rightStack.length}
          aria-label={topAriaLabel}
          aria-describedby={undefined}
          /* Relies on DialogContent's container auto-focus so opening never focuses the top-right close button or triggers its Tooltip. */
          onEscapeKeyDown={(event) => {
            event.preventDefault()
            popRightFrame()
          }}
        >
          <DialogTitle className="sr-only">{topAriaLabel}</DialogTitle>
          <RightStageContext.Provider value={stageContextValue}>
            {framesBody}
          </RightStageContext.Provider>
        </DialogContent>
      </DialogPortal>
    </Dialog>
  )
}
