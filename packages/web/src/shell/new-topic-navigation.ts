/**
 * Shared navigation for contextual new topics and explicit standby links.
 *
 * It also keeps an unsent standby draft reachable when the new topic displaces it. The standby
 * tab key includes the agent and draft scope but excludes node/cwd, so
 * opening the same agent under another environment re-targets that tab and the draft written
 * under the previous coordinates would drop out of sight without a trace. The new topic keeps its
 * node/cwd exactly as resolved; the displaced draft stays at its own coordinates and a warning
 * bound to exactly those coordinates leads back to it. The open slot is read through live getters
 * again when that action runs, so recovering one draft never swaps a newer one out unnoticed.
 */
import type { HelmxExternalStore } from '../lib/helmx-store.js'
import {
  getStandbyDraft, isStandbyDraftDirty, standbyDraftKey, type StandbyCoordinate, type StandbyDraftState,
} from '../conversation/agent-standby/standby-drafts.js'
import { readSavedComposerDraft, standbyDraftScopeKey } from '../conversation/composer-persistence.js'
import { openStandbyWithFocus, type OpenStandbyFocusOptions } from '../conversation/standby-focus.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { agentSlot } from '../lib/target-path-model.js'
import type { RightStageState } from '../lib/right-stage-model.js'
import { isSameResolvedTarget, type ResolvedTarget, type ToastNotice } from '../lib/types.js'
import { resolveWorkspaceTabTarget, type WorkspaceTabsControllerState } from './workspace-tabs-model.js'

type TopicNavigation = Pick<NonNullable<Parameters<HelmxExternalStore['actions']['openTarget']>[1]>, 'tabMode' | 'history' | 'replaceTarget'>
export type NewTopicOpenTarget = (target: ResolvedTarget, opts?: TopicNavigation & { split?: boolean }) => void

export interface OpenNewTopicInput {
  target: ResolvedTarget
  panel: 'primary' | 'split'
  openTarget: NewTopicOpenTarget
  t: WebMessageTranslator
  /** Receives the warning that leads back to the standby draft the new topic displaces. */
  pushNotice?: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  /** Draft recovery must see the current tab, split and session storage even when invoked later. */
  store: Pick<HelmxExternalStore, 'uiState' | 'getWorkspaceTabs' | 'getRightStage'> | null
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
  uiState: HelmxExternalStore['uiState'] | undefined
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
  navigation?: TopicNavigation
  caret?: 'start' | 'end'
  onNavigate?: () => void
  prefill?: (coordinate: StandbyDraftCoordinate) => boolean
}): boolean {
  const { target, panel, openTarget, t, pushNotice, store } = input
  const opts = panel === 'split' ? { ...options?.navigation, split: true } : options?.navigation
  if (target.kind !== 'agent') { openTarget(target, opts); return true }
  // Read the slot now (this call) — the action below re-reads it through the same getters when run.
  const workspaceTabs = store?.getWorkspaceTabs()
  const primary = workspaceTabs && resolveWorkspaceTabTarget(workspaceTabs, workspaceTabs.strip.activeKey)
  // The navigation store reveals an identical primary target instead of opening a duplicate split.
  const destination = panel === 'split' && primary && isSameResolvedTarget(primary, target) ? 'primary' : panel
  const coordinate = coordinateOf(destination, target)
  // A refused prefill must not displace another draft, request focus or navigate.
  if (options?.prefill?.(coordinate) === false) return false
  const displaced = findDisplacedStandbyDraft({ target: coordinate, uiState: store?.uiState, workspaceTabs, rightStage: store?.getRightStage() })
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
        onAction: () => { openNewTopic({ ...input, target: agentTargetOf(displaced), panel: displaced.panel }) },
      },
    })
  }
  openStandbyWithFocus({ ...coordinate, caret: options?.caret }, () => {
    openTarget(target, opts)
    options?.onNavigate?.()
  }, options)
  return true
}
