/**
 * Shared "new topic" commit: every entry (workspace tab bar `[+]`, `Mod+Shift+O`, mobile nav,
 * Omnibox) resolves one target with `resolveNewTopicTarget` and navigates through here. Unsent
 * standby drafts of the same agent are carried along by the navigation layer (`openTarget`).
 */
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import type { ResolvedTarget } from '../lib/types.js'

export type NewTopicOpenTarget = (target: ResolvedTarget, opts?: { split?: boolean; history?: 'push' | 'replace' }) => void

export interface OpenNewTopicInput {
  target: ResolvedTarget
  panel: 'primary' | 'split'
  openTarget: NewTopicOpenTarget
  /** `false` defers navigation out of the native gesture (dropdown item select). */
  flush?: boolean
}

/** Navigate to a resolved new-topic target (standby page, or the profiles center when no agent qualifies). */
export function openNewTopic(input: OpenNewTopicInput): void {
  const { target, panel, openTarget } = input
  const opts = panel === 'split' ? { split: true } : undefined
  if (target.kind !== 'agent') { openTarget(target, opts); return }
  openStandbyWithFocus({ panel, profileId: target.profileId }, () => openTarget(target, opts), { flush: input.flush })
}
