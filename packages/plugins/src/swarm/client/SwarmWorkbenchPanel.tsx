/**
 * builtin:swarm right workbench panel (single sequential board orchestration card, Fast Refresh compliant).
 */
import { useConversationPreview } from '@helmx/plugin-client'
import type { ReactNode } from 'react'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, EmptyState, LoadingState, Select, Stack, StatusLight, Tooltip,
  formatCompactTimestamp, resolveLocalizedText, type LocalizedText, type SelectOption, type StatusLightTone,
} from '@helmx/ui'
import { externalConversationId } from '../contracts-types.js'
import * as C from './copy.ts'
import { formatSwarmGroupOptionLabels } from './board-model.ts'
import { useSwarmPanelController } from './useSwarmPanelController.ts'
import { SwarmBoardPostsSection, SwarmCloseGroupDialog, SwarmMembersSection, SwarmRetainedWorktreesSection } from './SwarmPanelSections.tsx'

export function SwarmWorkbenchPanel(props?: Partial<WorkbenchPanelProps>): ReactNode {
  const preview = useConversationPreview()
  const s = useSwarmPanelController(props)
  const t = (text: LocalizedText): string => resolveLocalizedText(text, s.locale)

  if (s.conversationId === undefined || (!s.targetGroupId && !s.hasArchivedTag)) {
    if (s.checkingConversation) return <div className="sw-panel flex-col">{s.conversationError
      ? <Callout tone="err" title={s.conversationError}><Button size="xs" onClick={s.retryConversation}>{t(C.PANEL_RETRY)}</Button></Callout>
      : <LoadingState label={t(C.PANEL_LOADING)} />}</div>
    return <div className="sw-panel flex-col"><EmptyState compact title={t(C.PANEL_EMPTY_TITLE)} hint={t(C.PANEL_EMPTY_HINT)} /></div>
  }

  let switcherNode: ReactNode = null
  if (s.showGroupSwitcher) {
    const labelById = formatSwarmGroupOptionLabels(s.groupOptions, formatCompactTimestamp)
    const selectOptions: SelectOption<string>[] = s.groupOptions.map((g) => {
      const timeText = g.createdAt > 0 ? formatCompactTimestamp(g.createdAt) : ''
      return {
        value: g.id, label: labelById.get(g.id) ?? g.title,
        meta: (
          <span className="sw-panel-switcher-meta">
            {timeText !== '' ? <span className="sw-panel-switcher-time mono tabular-nums">{timeText}</span> : null}
            <Badge tone={g.status === 'active' ? 'accent' : 'neutral'}>{t(g.status === 'active' ? C.PANEL_GROUP_STATUS_ACTIVE : C.PANEL_GROUP_STATUS_CLOSED)}</Badge>
          </span>
        ),
      }
    })
    switcherNode = (
      <div className="sw-panel-switcher flex-row min-w-0">
        <Select size="sm" prefixIcon="layers" className="w-full" popoverClassName="helmx-select-popover-wide" aria-label={t(C.PANEL_GROUP_SWITCH_ARIA)} value={s.resolvedGroupId ?? ''} options={selectOptions} onChange={(ev) => s.selectGroup(ev.target.value)} />
        {s.groupsFallback.loadOlder ? <Button size="sm" variant="ghost" onClick={s.groupsFallback.loadOlder}>{t(C.PANEL_OLDER_GROUPS)}</Button> : null}
        {s.groupsFallback.showLatest ? <Button size="sm" variant="ghost" onClick={s.groupsFallback.showLatest}>{t(C.PANEL_SHOW_LATEST)}</Button> : null}
      </div>
    )
  }

  if (s.loading) return <div ref={s.panelRef} className="sw-panel flex-col">{switcherNode}<LoadingState label={t(C.PANEL_LOADING)} /></div>
  if (!s.model || !s.effectiveBoard) {
    return (
      <div ref={s.panelRef} className="sw-panel flex-col">
        {switcherNode}
        <Callout tone={s.loadError ? 'err' : 'warn'} title={t(C.PANEL_STATUS_LOAD_FAILED)}>
          {s.loadError ? <p className="sw-panel-error-text break-word">{s.loadError}</p> : null}
          <Button variant="secondary" size="xs" icon="rotate-cw" onClick={s.fallback.reload}>{t(C.PANEL_RETRY)}</Button>
        </Callout>
      </div>
    )
  }

  const { effectiveBoard, model } = s, currentConvId = s.conversationId
  const isCoordinatorActive = effectiveBoard.group.status === 'active' && currentConvId === effectiveBoard.group.coordinatorConversationId
  const headlineText = C.resolvePanelHeadlineText(effectiveBoard, s.locale)
  const resolvePostConversationId = ({ from }: { from: string }): number => from === 'coordinator'
    ? effectiveBoard.group.coordinatorConversationId : externalConversationId(from) ?? s.memberConvByName.get(from) ?? currentConvId
  const statusLight: StatusLightTone = model.status === 'attention' ? 'blocked' : model.status === 'completed' ? 'done' : 'working'
  const statusLabel = C.panelStatusLabel(model.status, s.locale)

  return (
    <div ref={s.panelRef} className="sw-panel flex-col">
      {switcherNode}
      <div className="sw-panel-head flex-between flex-wrap">
        <span className="sw-panel-head-left min-w-0">
          <span className="sw-panel-title truncate" title={effectiveBoard.group.title}>{effectiveBoard.group.title}</span>
          <Badge tone="neutral" className="tabular-nums">{`${model.progress.done}/${model.progress.total}`}</Badge>
        </span>
        <span className="sw-panel-head-right shrink-0">
          {s.groupTiming ? <Tooltip content={s.groupTiming.tooltip} className="sw-timing-tooltip"><span className="sw-panel-elapsed mono text-xs nowrap tabular-nums">{s.groupTiming.label}</span></Tooltip> : null}
          <StatusLight size="sm" tone={statusLight} label={statusLabel} title={statusLabel} />
          {s.isFallbackData || isCoordinatorActive ? (
            <Stack direction="horizontal" gap="xs" align="center" className="sw-panel-head-actions">
              {s.isFallbackData ? <><Badge tone="neutral">{t(C.PANEL_FALLBACK_NOTE)}</Badge><Button variant="secondary" size="xs" icon="rotate-cw" onClick={s.fallback.reload}>{t(C.PANEL_REFRESH)}</Button></> : null}
              {isCoordinatorActive ? <Button variant="secondary" size="xs" icon="check-circle" className="sw-panel-close-btn" disabled={s.busyAction !== undefined || !s.canCloseGroup} onClick={s.openCloseDialog}>{t(C.PANEL_CLOSE_GROUP)}</Button> : null}
            </Stack>
          ) : null}
        </span>
      </div>
      {headlineText ? <p className={`sw-panel-headline sw-panel-headline-${model.headlineTone} break-word`}>{headlineText}</p> : null}
      {model.objective !== undefined ? <div className="sw-panel-objective flex-col"><span className="sw-panel-kv-key text-xs">{t(C.PANEL_OBJECTIVE)}</span><p className="sw-panel-objective-text break-word">{model.objective}</p></div> : null}
      <SwarmMembersSection locale={s.locale} effectiveBoard={effectiveBoard} model={model} nowMs={s.nowMs} onOpenConversation={preview} />
      {effectiveBoard.nextArchivedBefore !== undefined || s.archivedBefore !== undefined ? (
        <Stack direction="horizontal" gap="xs">
          {effectiveBoard.nextArchivedBefore !== undefined ? <Button size="xs" variant="ghost" pending={s.archivePage.loading} onClick={() => s.showArchive(effectiveBoard.nextArchivedBefore)}>{t(C.PANEL_OLDER_MEMBERS)}</Button> : null}
          {s.archivedBefore !== undefined ? <Button size="xs" variant="ghost" onClick={() => s.showArchive()}>{t(C.PANEL_SHOW_LATEST)}</Button> : null}
        </Stack>
      ) : null}
      {s.archivePage.error ? <Callout tone="err" title={s.archivePage.error}><Button size="xs" onClick={s.archivePage.reload}>{t(C.PANEL_RETRY)}</Button></Callout> : null}
      {model.retainedWorktrees?.length ? <SwarmRetainedWorktreesSection locale={s.locale} items={model.retainedWorktrees} coordinatorConversationId={effectiveBoard.group.coordinatorConversationId} /> : null}
      <SwarmBoardPostsSection
        locale={s.locale} conversationId={currentConvId} effectiveBoard={effectiveBoard} model={model}
        historyExpanded={s.historyExpanded} highlightedSeq={s.highlightedSeq} returnSeq={s.returnSeq}
        peekState={s.peekState} peekPost={s.peekPost} peekAnchorRef={s.peekAnchorRef}
        peekLoading={s.peekReadState.loading} peekError={s.peekReadState.error}
        hasEarlier={s.readState.hasEarlier} loadingEarlier={s.readState.loadingEarlier} readLoading={s.readState.loading} readError={s.readState.error}
        resolvePostConversationId={resolvePostConversationId} onToggleHistory={s.toggleHistory}
        onJumpBack={s.handleJumpBack} onDismissJumpBack={() => s.setReturnPoint(undefined)} onLoadEarlier={s.readState.loadEarlier} onShowLatest={s.readState.showLatest}
        onRetryRead={s.readState.retry} onOpenPeek={s.handleOpenPeek}
        onLocateFromPeek={s.handleLocateFromPeek} onRetryPeek={s.peekReadState.retry} onClosePeek={() => s.setPeekState(undefined)}
      />
      {isCoordinatorActive ? (
        <SwarmCloseGroupDialog
          locale={s.locale} open={s.closeDialogOpen} closing={s.busyAction === 'close_group'} confirmDisabled={!s.canCloseGroup}
          keepWorktree={s.closeKeepWorktree} abortRunning={s.closeAbortRunning}
          hasActiveWorkingMembers={effectiveBoard.activeWorkingMembers.length > 0} error={s.closeError}
          onKeepWorktreeChange={s.setCloseKeepWorktree} onAbortRunningChange={s.setCloseAbortRunning}
          onClose={s.dismissCloseDialog} onConfirm={s.confirmCloseGroup}
        />
      ) : null}
    </div>
  )
}
