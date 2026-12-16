/** Action cluster of the conversation top bar: outline, workbench toggle, promote, more menu (outline on narrow panes). */
import { useRef } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge, Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal,
  DropdownMenuSeparator, DropdownMenuTrigger, HelmxIcon, IconButton, Tooltip, useScreenTopbarNavigation, useScreenTopbarTrailing,
} from '@helmx/ui'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { conversationsApi } from '../../lib/api.js'
import { formatModShortcut } from '../../shell/shortcuts-model.js'
import { isConversationDeletable } from '../../shell/sidebar-model.js'
import { ConversationOutlinePopover } from '../ConversationOutlinePopover.js'
import { describeWorkbenchPanels, type WorkbenchBadgeTone, type WorkbenchTab } from '../workbench-model.js'
import type { ConversationPaneActions as ConversationPaneActionsApi, ConversationPaneOutline } from './pane-hooks.js'

export interface ConversationPaneActionsProps {
  conversation: ConversationSummary; isSplit?: boolean; isCompacting: boolean; compactPending: boolean
  actionPending: string | null; archived: boolean; canManageArchive: boolean
  outline: ConversationPaneOutline; showOutline?: boolean; timelineHasItems: boolean
  /** `tone` is the aggregated status of panels that currently report a count; each panel keeps its own number in the picker. */
  workbench: { tabs: ReadonlyArray<WorkbenchTab>; tone: WorkbenchBadgeTone; active: boolean }
  moreOpen: boolean; onMoreOpenChange: (open: boolean) => void
  runAction: ConversationPaneActionsApi['runAction']; onToggleArchive: () => void; onRename: () => void
  onOpenWorkbench: () => void; onPromoteToPrimary?: () => void
  onRequestReset: () => void; onRequestDelete: () => void
}

export function ConversationPaneActions({
  conversation, isSplit, isCompacting, compactPending, actionPending, archived, canManageArchive,
  outline, showOutline = true, timelineHasItems, workbench, moreOpen, onMoreOpenChange,
  runAction, onToggleArchive, onRename, onOpenWorkbench, onPromoteToPrimary, onRequestReset, onRequestDelete,
}: ConversationPaneActionsProps) {
  const { t } = useWebLocale()
  const hostTopbarTrailing = useScreenTopbarTrailing()
  const hostNavigation = useScreenTopbarNavigation()
  const moreButtonRef = useRef<HTMLButtonElement | null>(null)
  const moreInteractedOutsideRef = useRef(false)
  const suppressCloseFocusRef = useRef(false)

  const archivePending = actionPending === 'archive' || actionPending === 'restore-archive'
  // The toggle is the single right-stage entry of a conversation (desktop restore, mobile workbench);
  // it is a status dot rather than a sum across panels, and never infers an error.
  const showWorkbench = !isSplit
  const workbenchPanels = describeWorkbenchPanels(workbench.tabs)
  const workbenchLabel = workbenchPanels === '' ? t('conv.pane.workbench') : t('conv.pane.workbenchWithPanels', { panels: workbenchPanels })
  const workbenchTitle = `${t('conv.pane.workbenchTitle', { shortcut: formatModShortcut('J') })}${workbenchPanels === '' ? '' : ` · ${workbenchPanels}`}`
  const showOutlineEntry = showOutline && timelineHasItems

  return (
    <div className="pane-actions">
      {showOutlineEntry ? (
        /* Narrow panes fold the trigger into the `···` menu below; the popover then hangs off that
           menu button and `Mod+G` keeps claiming through it. */
        <ConversationOutlinePopover
          open={outline.open} onOpenChange={outline.onOpenChange} hasItems={timelineHasItems}
          panel={isSplit ? 'split' : 'primary'} badgeCount={outline.badgeCount} nodes={outline.nodes}
          activeNodeKey={outline.activeNodeKey} totalRunMs={conversation.runDurationMs} liveTiming={conversation}
          summaryTurnCount={conversation.completionSeq > 0 ? conversation.completionSeq : undefined}
          hasEarlierHistory={outline.hasEarlierHistory} loadingEarlierHistory={outline.loadingEarlierHistory}
          onLoadEarlierHistory={outline.loadEarlierHistory} onSelectTarget={outline.onSelectTarget}
          menuAnchorRef={moreButtonRef}
        />
      ) : null}
      {showWorkbench ? (
        <Button
          size="sm" variant={workbench.active ? 'primary' : 'secondary'} icon={<HelmxIcon name="panel-right" size={12} />}
          className="conv-workbench-btn" data-badge-tone={workbench.tone === 'neutral' ? undefined : workbench.tone}
          aria-label={workbenchLabel} title={workbenchTitle} aria-pressed={workbench.active} onClick={onOpenWorkbench}
        >
          <span className="pane-action-label">{t('conv.pane.workbench')}</span>
        </Button>
      ) : null}
      {isSplit && onPromoteToPrimary !== undefined ? (
        <Tooltip content={t('conv.rightStage.moveToPrimaryTitle')} side="bottom">
          <Button size="sm" variant="ghost" icon={<HelmxIcon name="external-link" size={12} />} className="right-stage-promote-btn" aria-label={t('conv.rightStage.moveToPrimary')} onClick={onPromoteToPrimary}>
            <span className="pane-action-label">{t('conv.rightStage.moveToPrimary')}</span>
          </Button>
        </Tooltip>
      ) : null}
      <span className="pane-more-menu">
        <DropdownMenu open={moreOpen} onOpenChange={(next) => { if (next) { moreInteractedOutsideRef.current = false; suppressCloseFocusRef.current = false }; onMoreOpenChange(next) }}>
          <DropdownMenuTrigger asChild>
            <IconButton ref={moreButtonRef} icon={<HelmxIcon name="more" size={14} />} variant="ghost" size="sm" label={t('conv.pane.moreActions')} aria-expanded={moreOpen} />
          </DropdownMenuTrigger>
          <DropdownMenuPortal>
            <DropdownMenuContent
              className="pane-more-popover" align="end" sideOffset={6}
              onInteractOutside={() => { moreInteractedOutsideRef.current = true }}
              onCloseAutoFocus={(e) => {
                if (suppressCloseFocusRef.current) { suppressCloseFocusRef.current = false; e.preventDefault(); return }
                if (moreInteractedOutsideRef.current) { moreInteractedOutsideRef.current = false; return }
                e.preventDefault(); moreButtonRef.current?.focus()
              }}
            >
              {showOutlineEntry ? (
                <DropdownMenuItem
                  className="popover-item conv-more-outline-item" icon="list-tree"
                  trailing={outline.badgeCount > 0 ? <Badge tone="neutral" className="tabular-nums">{outline.badgeCount}</Badge> : undefined}
                  onSelect={() => { suppressCloseFocusRef.current = true; outline.onOpenChange(true) }}
                >
                  {t('conv.outline.trigger')}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem className="popover-item" onSelect={() => { suppressCloseFocusRef.current = true; onRename() }}>
                <span className="pane-more-item-label"><HelmxIcon name="edit" size={13} />{t('conv.pane.renameConversation')}</span>
              </DropdownMenuItem>
              <DropdownMenuItem className="popover-item" disabled={actionPending !== null || isCompacting} onSelect={() => void runAction('compact', () => conversationsApi.compact(conversation.id), t('conv.pane.compactionSubmitted'))}>
                <span className="pane-more-item-label">
                  <HelmxIcon name={compactPending ? 'loader' : 'archive'} size={13} className={compactPending ? 'spin-slow' : undefined} />
                  {isCompacting ? t('conv.divider.compacting') : t('conv.pane.compactContext')}
                </span>
              </DropdownMenuItem>
              {canManageArchive && (
                <DropdownMenuItem className="popover-item" disabled={actionPending !== null} onSelect={onToggleArchive}>
                  <span className="pane-more-item-label">
                    <HelmxIcon name={archivePending ? 'loader' : archived ? 'rotate-ccw' : 'archive'} size={13} className={archivePending ? 'spin-slow' : undefined} />
                    {archived ? t('conv.pane.restoreConversation') : t('conv.pane.archiveConversation')}
                  </span>
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator className="popover-separator" />
              <DropdownMenuItem className="popover-item popover-item-danger" danger disabled={actionPending !== null} onSelect={() => { suppressCloseFocusRef.current = true; onRequestReset() }}>
                <span className="pane-more-item-label"><HelmxIcon name={actionPending === 'reset' ? 'loader' : 'rotate-ccw'} size={13} />{t('conv.pane.resetContextCmd')}</span>
              </DropdownMenuItem>
              {isConversationDeletable(conversation) && (
                <DropdownMenuItem className="popover-item popover-item-danger" danger onSelect={() => { suppressCloseFocusRef.current = true; onRequestDelete() }}>
                  <span className="pane-more-item-label"><HelmxIcon name="trash-2" size={13} />{t('conv.pane.deleteConversation')}</span>
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenuPortal>
        </DropdownMenu>
      </span>
      {hostNavigation.trailing}
      {!isSplit && hostTopbarTrailing}
    </div>
  )
}
