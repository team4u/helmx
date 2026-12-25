/**
 * Shared "new topic" commit for the workspace tab bar `+` and `Mod+Shift+O` (the Omnibox
 * "New conversation" command routes through it as well): both resolve one target with
 * `resolveNewTopicTarget` and navigate from here.
 *
 * It also keeps an unsent standby draft reachable when the new topic displaces it. The standby
 * tab key includes the agent and draft scope but excludes node/cwd, so
 * opening the same agent under another environment re-targets that tab and the draft written
 * under the previous coordinates would drop out of sight without a trace. The new topic keeps its
 * node/cwd exactly as resolved; the displaced draft stays at its own coordinates and a warning
 * bound to exactly those coordinates leads back to it. The open slot is read through live getters
 * again when that action runs, so recovering one draft never swaps a newer one out unnoticed.
 */
import type { UiStateStore } from '@helmx/ui'
import {
  getStandbyDraft, isStandbyDraftDirty, readSavedComposerDraft, standbyDraftKey, standbyDraftScopeKey,
  type StandbyCoordinate, type StandbyDraftState,
} from '../conversation/conversation-stores.js'
import { openStandbyWithFocus, type OpenStandbyFocusOptions } from '../conversation/standby-focus.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { agentSlot } from '../lib/target-path-model.js'
import type { RightStageState } from '../lib/right-stage-model.js'
import { isSameResolvedTarget, type ResolvedTarget, type ToastNotice } from '../lib/types.js'
import { resolveWorkspaceTabTarget, type WorkspaceTabsControllerState } from './workspace-tabs-model.js'

export type NewTopicOpenTarget = (target: ResolvedTarget, opts?: { split?: boolean; history?: 'push' | 'replace' }) => void

export interface OpenNewTopicInput {
  target: ResolvedTarget
  panel: 'primary' | 'split'
  openTarget: NewTopicOpenTarget
  t: WebMessageTranslator
  uiState?: UiStateStore
  /** Receives the warning that leads back to the standby draft the new topic displaces. */
  pushNotice?: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  /**
   * Live readers of the open standby slots: workspace tabs (primary panel) and right stage (split
   * panel). They are read at navigation time and again when a recovery notice is acted upon, so
   * the slot that is actually re-targeted is examined, not a snapshot from when the notice was made.
   */
  getWorkspaceTabs?: () => WorkspaceTabsControllerState | undefined
  getRightStage?: () => RightStageState | undefined
}

export type StandbyDraftCoordinate = StandbyCoordinate

const coordinateOf = (panel: 'primary' | 'split', { kind: _, ...coord }: Extract<ResolvedTarget, { kind: 'agent' }>): StandbyDraftCoordinate =>
  ({ panel, ...coord })

/**
 * The standby tab (primary) or split frame whose unsent draft the new `target` pushes out of its
 * slot: the open standby of the same agent whose coordinates differ from the target. A clean
 * standby, a draft that is sending or anchored to a conversation being created (it settles on its
 * own), or no open standby at all yields `null`.
 */
export function findDisplacedStandbyDraft(input: {
  target: StandbyDraftCoordinate
  uiState?: UiStateStore
  workspaceTabs: WorkspaceTabsControllerState | undefined
  rightStage: RightStageState | undefined
}): StandbyDraftCoordinate | null {
  const { target } = input
  const open: Extract<ResolvedTarget, { kind: 'agent' }> | null = (() => {
    if (target.panel === 'primary') {
      const key = `agent:${agentSlot(target)}`
      const tabs = input.workspaceTabs
      if (tabs === undefined || !tabs.strip.tabs.some((tab) => tab.key === key)) return null
      const resolved = resolveWorkspaceTabTarget(tabs, key)
      return resolved?.kind === 'agent' ? resolved : null
    }
    const frame = input.rightStage?.tabs.find((f) => f.kind === 'agent' && agentSlot(f) === agentSlot(target))
    return frame !== undefined && frame.kind === 'agent' ? frame : null
  })()
  if (open === null) return null
  const current = coordinateOf(target.panel, open)
  const key = standbyDraftKey(current)
  if (key === standbyDraftKey(target)) return null
  const record = getStandbyDraft(key)
  if (record.sending || record.conversationId !== undefined) return null
  // After a reload, an inactive standby tab may not have mounted its composer yet.
  if (!isStandbyDraftDirty(key) && !readSavedComposerDraft(input.uiState ?? null, standbyDraftScopeKey(key))) return null
  return current
}

/**
 * Human-readable environment of a standby page: the environment explicitly chosen on it (node and
 * directory pickers), otherwise the coordinates it was opened with. `remote-box · /srv/app`,
 * `/srv/app`, `remote-box`, or the default-environment label.
 */
export function describeStandbyEnvironment(coord: StandbyDraftCoordinate, draft: Pick<StandbyDraftState, 'envCustomized' | 'envNodeId' | 'envCwd'>, t: WebMessageTranslator): string {
  const nodeId = draft.envCustomized ? draft.envNodeId || 'local' : coord.nodeId
  const cwd = draft.envCustomized ? (draft.envCwd ?? '').trim() : coord.cwd
  const parts = [nodeId !== undefined && nodeId !== 'local' ? nodeId : undefined, cwd].filter((part): part is string => part !== undefined && part !== '')
  return parts.length > 0 ? parts.join(' · ') : t('conv.pane.newTopicDraftDefaultEnv')
}

const agentTargetOf = ({ panel: _, ...coord }: StandbyDraftCoordinate): ResolvedTarget => ({ kind: 'agent', ...coord })

/** Navigate to a resolved new-topic target (standby page, or the profiles center when no agent qualifies). */
export function openNewTopic(input: OpenNewTopicInput, options?: OpenStandbyFocusOptions & {
  caret?: 'start' | 'end'
  onNavigate?: () => void
  prefill?: (coordinate: StandbyDraftCoordinate) => void
}): void {
  const { target, panel, openTarget, t, pushNotice, getWorkspaceTabs, getRightStage } = input
  const opts = panel === 'split' ? { split: true } : undefined
  if (target.kind !== 'agent') { openTarget(target, opts); return }
  // Read the slot now (this call) — the action below re-reads it through the same getters when run.
  const workspaceTabs = getWorkspaceTabs?.()
  const primary = workspaceTabs && resolveWorkspaceTabTarget(workspaceTabs, workspaceTabs.strip.activeKey)
  // The navigation store reveals an identical primary target instead of opening a duplicate split.
  const destination = panel === 'split' && primary && isSameResolvedTarget(primary, target) ? 'primary' : panel
  const coordinate = coordinateOf(destination, target)
  const displaced = findDisplacedStandbyDraft({ target: coordinate, uiState: input.uiState, workspaceTabs, rightStage: getRightStage?.() })
  if (displaced !== null) {
    pushNotice?.({
      type: 'notification', level: 'warning',
      title: t('conv.pane.newTopicDraftDisplacedTitle'),
      body: t('conv.pane.newTopicDraftDisplacedBody', {
        profileId: target.profileId,
        environment: describeStandbyEnvironment(displaced, getStandbyDraft(standbyDraftKey(displaced)), t),
      }),
      action: {
        label: t('conv.pane.newTopicOpenDisplacedDraft'),
        onAction: () => openNewTopic({ ...input, target: agentTargetOf(displaced), panel: displaced.panel }),
      },
    })
  }
  // Prefill belongs only to this navigation, never to the recovery action above.
  options?.prefill?.(coordinate)
  openStandbyWithFocus({ ...coordinate, caret: options?.caret }, () => {
    openTarget(target, opts)
    options?.onNavigate?.()
  }, options)
}
