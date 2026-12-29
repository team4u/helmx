/** Action cluster of the conversation top bar: changes, outline, workbench toggle, more menu (new topic leads). */
import { useRef, type ComponentProps } from 'react'
import type { ConversationMenuItem, ConversationSummary } from '@helmx/protocol/browser'
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal,
  DropdownMenuSeparator, DropdownMenuTrigger, HelmxIcon, IconButton, useScreenTopbarNavigation, useScreenTopbarTrailing,
} from '@helmx/ui'
import { ChangesButton } from '../../assistant/AssistantActivity.js'
import { ConversationMenuGroups } from '../../ui/ConversationMenuGroups.js'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { conversationsApi } from '../../lib/api.js'
import { useHelmxSelector, useStoreActions } from '../../lib/store-context.js'
import { RIGHT_STAGE_INLINE_MIN_WIDTH } from '../../lib/types.js'
import { useMaxWidthMediaQuery, useMinWidthMediaQuery } from '../../lib/use-media-query.js'
import { canCompareConversations } from '../../lib/workbench-navigation.js'
import { isConversationDeletable } from '../../shell/sidebar-model.js'
import { ConversationOutlinePopover } from '../ConversationOutlinePopover.js'
import { describeWorkbenchPanels, type WorkbenchTab } from '../workbench-model.js'
import type { ConversationPaneActions as ConversationPaneActionsApi, ConversationPaneOutline } from './pane-hooks.js'

function CompareConversationItem({ conversationId, onSelect }: { conversationId: number; onSelect: () => void }) {
  const { t } = useWebLocale()
  const { setActiveModal } = useStoreActions()
  const inline = useMinWidthMediaQuery(RIGHT_STAGE_INLINE_MIN_WIDTH)
  const available = useHelmxSelector(state => state.nav.primaryTarget.kind === 'conversation'
    && state.nav.primaryTarget.conversationId === conversationId && canCompareConversations(state, inline))
  if (!available) return null
  return (
    <DropdownMenuItem icon="columns" onSelect={() => {
      onSelect()
      setActiveModal({ kind: 'command-palette', initialScope: 'conversations', splitMode: true })
    }}>{t('conv.pane.compareConversation')}</DropdownMenuItem>
  )
}

export interface ConversationPaneActionsProps {
  related?: ComponentProps<typeof ChangesButton>['related']
  conversation: ConversationSummary; isSplit?: boolean; isCompacting: boolean; compactPending: boolean
  actionPending: string | null; archived: boolean; canManageArchive: boolean
  outline: ConversationPaneOutline; timelineHasItems: boolean
  workbench: { tabs: ReadonlyArray<WorkbenchTab>; active?: boolean }
  menuGroups?: readonly (readonly ConversationMenuItem[])[]
  moreOpen: boolean; onMoreOpenChange: (open: boolean) => void
  runAction: ConversationPaneActionsApi['runAction']; onToggleArchive: () => void; onRename: () => void
  onNewThread: () => void; onOpenWorkbench?: () => void; onRestoreRightStage?: () => void
  onRequestReset: () => void; onRequestDelete: () => void
}

export function ConversationPaneActions({
  conversation, related, isSplit, isCompacting, compactPending, actionPending, archived, canManageArchive,
  outline, timelineHasItems, workbench, menuGroups, moreOpen, onMoreOpenChange,
  runAction, onToggleArchive, onRename, onNewThread, onOpenWorkbench, onRestoreRightStage, onRequestReset, onRequestDelete,
}: ConversationPaneActionsProps) {
  const { t } = useWebLocale()
  const hostTopbarTrailing = useScreenTopbarTrailing()
  const hostNavigation = useScreenTopbarNavigation()
  // Reserve title space when the tab switcher or focus controls join the top bar.
  const restoreInMenu = useMaxWidthMediaQuery(360) && !!hostTopbarTrailing
  const moreButtonRef = useRef<HTMLButtonElement | null>(null)
  const moreInteractedOutsideRef = useRef(false)
  const suppressCloseFocusRef = useRef(false)

  const prepareDialog = () => {
    // A follow-up dialog needs a focus return target that survives menu dismissal.
    suppressCloseFocusRef.current = true
    moreButtonRef.current?.focus({ preventScroll: true })
  }
  const archivePending = actionPending === 'archive' || actionPending === 'restore-archive'
  const workbenchPanels = describeWorkbenchPanels(workbench.tabs)
  const workbenchLabel = workbenchPanels === '' ? t('common.workbench') : t('conv.pane.workbenchWithPanels', { panels: workbenchPanels })
  const showOutlineEntry = timelineHasItems || outline.paged

  return (
    <div className="pane-actions">
      {conversation.parentConversationId === undefined && <ChangesButton conversationId={conversation.id} related={related} />}
      {showOutlineEntry ? (
        <ConversationOutlinePopover
          open={outline.open} onOpenChange={outline.onOpenChange} hasItems={showOutlineEntry}
          panel={isSplit ? 'split' : 'primary'} nodes={outline.nodes}
          activeNodeKey={outline.activeNodeKey} totalRunMs={conversation.runDurationMs} liveTiming={conversation}
          summaryTurnCount={conversation.completionSeq > 0 ? conversation.completionSeq : undefined}
          source={outline.source} onSelectTarget={outline.onSelectTarget}
        />
      ) : null}
      {onRestoreRightStage && !restoreInMenu ? (
        <IconButton size="sm" icon="panel-right-open" className="conv-right-stage-restore-btn" label={t('conv.pane.restoreRightStage')} onClick={onRestoreRightStage} />
      ) : null}
      {onOpenWorkbench !== undefined ? (
        <Button
          size="sm" variant={workbench.active ? 'primary' : 'secondary'} icon={<HelmxIcon name="panel-right" size={12} />}
          className="conv-workbench-btn"
          aria-label={workbenchLabel} title={workbenchLabel} aria-pressed={workbench.active} onClick={onOpenWorkbench}
        >
          <span className="pane-action-label">{t('common.workbench')}</span>
        </Button>
      ) : null}
      <span className="pane-more-menu">
        <DropdownMenu open={moreOpen} onOpenChange={(next) => { if (next) { moreInteractedOutsideRef.current = false; suppressCloseFocusRef.current = false }; onMoreOpenChange(next) }}>
          <DropdownMenuTrigger asChild>
            <IconButton ref={moreButtonRef} icon={<HelmxIcon name="more" size={14} />} variant="ghost" size="sm" label={t('conv.pane.moreActions')} aria-expanded={moreOpen} />
          </DropdownMenuTrigger>
          <DropdownMenuPortal>
            <DropdownMenuContent
              className="pane-more-popover conversation-menu-content" align="end" sideOffset={6}
              aria-label={t('conv.row.menuAria', { id: conversation.id, label: t('conv.row.actions') })}
              onInteractOutside={() => { moreInteractedOutsideRef.current = true }}
              onCloseAutoFocus={(e) => {
                if (suppressCloseFocusRef.current) { suppressCloseFocusRef.current = false; e.preventDefault(); return }
                if (moreInteractedOutsideRef.current) { moreInteractedOutsideRef.current = false; return }
                e.preventDefault(); moreButtonRef.current?.focus()
              }}
            >
              {/* The pane navigates away to the standby page, so the menu must not pull focus back to its trigger. */}
              <DropdownMenuItem className="popover-item" onSelect={() => { suppressCloseFocusRef.current = true; onNewThread() }}>
                <span className="pane-more-item-label"><HelmxIcon name="plus" size={13} />{t('conv.pane.newTopicCmd')}</span>
              </DropdownMenuItem>
              {onRestoreRightStage && restoreInMenu && (
                <DropdownMenuItem icon="panel-right-open" onSelect={() => { suppressCloseFocusRef.current = true; onRestoreRightStage() }}>
                  {t('conv.pane.restoreRightStage')}
                </DropdownMenuItem>
              )}
              {!isSplit && <CompareConversationItem conversationId={conversation.id} onSelect={prepareDialog} />}
              <DropdownMenuItem className="popover-item" onSelect={() => { suppressCloseFocusRef.current = true; onRename() }}>
                <span className="pane-more-item-label"><HelmxIcon name="edit" size={13} />{t('common.rename')}</span>
              </DropdownMenuItem>
              <DropdownMenuItem className="popover-item" disabled={actionPending !== null || isCompacting} onSelect={() => void runAction('compact', () => conversationsApi.compact(conversation.id))}>
                <span className="pane-more-item-label">
                  <HelmxIcon name={compactPending ? 'loader' : 'archive'} size={13} className={compactPending ? 'spin-slow' : undefined} />
                  {isCompacting ? t('conv.divider.compacting') : t('conv.pane.compactContext')}
                </span>
              </DropdownMenuItem>
              {canManageArchive && (
                <DropdownMenuItem className="popover-item" disabled={actionPending !== null} onSelect={onToggleArchive}>
                  <span className="pane-more-item-label">
                    <HelmxIcon name={archivePending ? 'loader' : archived ? 'rotate-ccw' : 'archive'} size={13} className={archivePending ? 'spin-slow' : undefined} />
                    {t(archived ? 'common.restore' : 'common.archive')}
                  </span>
                </DropdownMenuItem>
              )}
              <ConversationMenuGroups groups={menuGroups} disabled={actionPending !== null} onSelect={item => {
                prepareDialog()
                item.onSelect()
              }} />
              <DropdownMenuSeparator className="popover-separator" />
              <DropdownMenuItem className="popover-item popover-item-danger" danger disabled={actionPending !== null} onSelect={() => { suppressCloseFocusRef.current = true; onRequestReset() }}>
                <span className="pane-more-item-label"><HelmxIcon name={actionPending === 'reset' ? 'loader' : 'rotate-ccw'} size={13} />{t('conv.pane.resetContextCmd')}</span>
              </DropdownMenuItem>
              {isConversationDeletable(conversation) && (
                <DropdownMenuItem className="popover-item popover-item-danger" danger onSelect={() => { suppressCloseFocusRef.current = true; onRequestDelete() }}>
                  <span className="pane-more-item-label"><HelmxIcon name="trash-2" size={13} />{t('common.delete')}</span>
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
