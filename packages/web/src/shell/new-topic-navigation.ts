/**
 * Shared "new topic" commit for the workspace tab bar `+` and `Mod+Shift+O` (the Omnibox
 * "New conversation" command routes through it as well): both resolve one target with
 * `resolveNewTopicTarget` and navigate from here.
 *
 * It also keeps an unsent standby draft of the same agent reachable. The workspace tab key is
 * `agent:<profileId>` regardless of node/cwd, so opening the standby under another environment
 * swaps that tab's target and the earlier draft would drop out of sight without a trace. The new
 * topic keeps the node/cwd exactly as resolved (never the draft's), and a warning offers the way
 * back to the draft, which stays at its own coordinates.
 */
import { getStandbyDraft, standbyDirtyDraftKeys, standbyDraftKey } from '../conversation/conversation-stores.js'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { ResolvedTarget, ToastNotice } from '../lib/types.js'

export type NewTopicOpenTarget = (target: ResolvedTarget, opts?: { split?: boolean; history?: 'push' | 'replace' }) => void

export interface OpenNewTopicInput {
  target: ResolvedTarget
  panel: 'primary' | 'split'
  openTarget: NewTopicOpenTarget
  t: WebMessageTranslator
  /** Receives the warning that leads back to a draft left under another environment. */
  pushNotice?: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
}

export interface StandbyDraftCoordinate {
  panel: 'primary' | 'split'
  profileId: string
  nodeId?: string
  cwd?: string
}

/** Draft keys are `JSON.stringify` of `{ panel, profileId, nodeId?, cwd? }`; unknown shapes yield `null`. */
export function parseStandbyDraftKey(key: string): StandbyDraftCoordinate | null {
  try {
    const raw: unknown = JSON.parse(key)
    if (raw === null || typeof raw !== 'object') return null
    const rec = raw as Record<string, unknown>
    const { panel, profileId } = rec
    if ((panel !== 'primary' && panel !== 'split') || typeof profileId !== 'string' || profileId === '') return null
    return {
      panel, profileId,
      ...(typeof rec['nodeId'] === 'string' && rec['nodeId'] !== '' ? { nodeId: rec['nodeId'] } : {}),
      ...(typeof rec['cwd'] === 'string' && rec['cwd'] !== '' ? { cwd: rec['cwd'] } : {}),
    }
  } catch {
    return null
  }
}

/**
 * The unsent draft of the same agent in the same panel under another environment (node/cwd), if
 * any. A draft that is sending or anchored to a conversation being created settles on its own
 * (the tab swap during a send is an existing, tested flow) and is not reported.
 */
export function findStandbyDraftLeftBehind(target: StandbyDraftCoordinate): StandbyDraftCoordinate | null {
  const toKey = standbyDraftKey(target)
  for (const key of standbyDirtyDraftKeys()) {
    const coord = parseStandbyDraftKey(key)
    if (key === toKey || coord === null || coord.panel !== target.panel || coord.profileId !== target.profileId) continue
    const record = getStandbyDraft(key)
    if (record.sending || record.conversationId !== undefined) continue
    return coord
  }
  return null
}

const agentTargetOf = (coord: StandbyDraftCoordinate): ResolvedTarget =>
  ({ kind: 'agent', profileId: coord.profileId, ...(coord.nodeId !== undefined ? { nodeId: coord.nodeId } : {}), ...(coord.cwd !== undefined ? { cwd: coord.cwd } : {}) })

/** `remote-box · /srv/app`, `/srv/app`, `remote-box`, or the default-environment label. */
export function describeStandbyEnvironment(coord: StandbyDraftCoordinate, t: WebMessageTranslator): string {
  const parts = [coord.nodeId !== undefined && coord.nodeId !== 'local' ? coord.nodeId : undefined, coord.cwd]
    .filter((part): part is string => part !== undefined && part !== '')
  return parts.length > 0 ? parts.join(' · ') : t('conv.pane.newTopicDraftDefaultEnv')
}

/** Navigate to a resolved new-topic target (standby page, or the profiles center when no agent qualifies). */
export function openNewTopic(input: OpenNewTopicInput): void {
  const { target, panel, openTarget, t, pushNotice } = input
  const opts = panel === 'split' ? { split: true } : undefined
  if (target.kind !== 'agent') { openTarget(target, opts); return }
  const leftBehind = findStandbyDraftLeftBehind({ panel, profileId: target.profileId, nodeId: target.nodeId, cwd: target.cwd })
  if (leftBehind !== null) {
    const leftBehindTarget = agentTargetOf(leftBehind)
    pushNotice?.({
      type: 'notification', level: 'warning',
      title: t('conv.pane.newTopicDraftLeftTitle'),
      body: t('conv.pane.newTopicDraftLeftBody', { profileId: target.profileId, environment: describeStandbyEnvironment(leftBehind, t) }),
      action: {
        label: t('conv.pane.newTopicOpenLeftDraft'),
        onAction: () => openNewTopic({ ...input, target: leftBehindTarget, panel: leftBehind.panel }),
      },
    })
  }
  openStandbyWithFocus({ panel, profileId: target.profileId }, () => openTarget(target, opts))
}
