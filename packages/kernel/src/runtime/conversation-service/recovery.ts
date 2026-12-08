/**
 * Startup recovery of all persisted conversations (ConversationService.recover).
 *
 * Scans the durable store page by page: tombstoned conversations are skipped, conversations without a Helmx mirror
 * are reported to the host (onMissingMirror seeds parent chains), the effective model is aligned per conversation
 * (tier references that cannot be resolved yet are deferred, not fatal), and the tracker observes the conversation
 * so mirrors, queued inputs and active runs are restored before the scheduler resumes.
 */

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Storage } from '@earendil-works/pi-durable'
import { HelmxError, type Profile } from '@helmx/protocol'
import type { ConversationTracker } from '../conversations.js'
import type { HelmxStore } from '../store.js'
import { hasSdkLiveTasks, scanSdkConversations } from '../sdk-ids.js'

export interface ConversationRecoveryHost {
  readonly storage: Pick<Storage, 'scanConversations' | 'scanTasks'>
  readonly store: HelmxStore
  readonly alignConversationModel: (
    id: number,
    emitEvent: boolean,
    profileCache?: Map<string, Promise<Profile | undefined>>,
    options?: { deferUnregisteredProvider?: boolean },
  ) => Promise<{ deferredProvider?: boolean } | void>
  readonly tracker: Pick<ConversationTracker, 'observe'>
  readonly onForkSource?: (conversationId: number, sourceConversationId: number, entryId?: number) => void
}

export async function recoverConversations(
  host: ConversationRecoveryHost,
  onMissingMirror: (id: number, parentConversationId: number | undefined, parentAt?: number) => Promise<void>,
): Promise<{ deferredTierAlignment: boolean; tombstonesWithLiveTasks: number[] }> {
  const batchProfiles = new Map<string, Promise<Profile | undefined>>()
  const tombstonesWithLiveTasks: number[] = []
  let deferredTierAlignment = false
  let cursor: unknown = undefined
  for (;;) {
    const page = await scanSdkConversations(host.storage, 500, cursor, BACKGROUND_CONTEXT)
    for (const record of page.items) {
      const id = Number(record.id)
      if (record.parent?.conversationId !== undefined) {
        const sourceConversationId = Number(record.parent.conversationId)
        const rawAt = record.parent.at !== undefined ? Number(record.parent.at) : undefined
        const entryId =
          rawAt !== undefined && Number.isSafeInteger(rawAt) && rawAt > 0 ? rawAt : undefined
        if (Number.isSafeInteger(sourceConversationId) && sourceConversationId > 0) {
          host.onForkSource?.(id, sourceConversationId, entryId)
        }
      }
      if (host.store.isDeleted(id)) {
        if (await hasSdkLiveTasks(host.storage, id, BACKGROUND_CONTEXT)) {
          tombstonesWithLiveTasks.push(id)
        }
        continue
      }
      if (!host.store.getConv(id)) {
        await onMissingMirror(
          id,
          record.parent?.conversationId !== undefined ? Number(record.parent.conversationId) : undefined,
          record.parent?.at !== undefined ? Number(record.parent.at) : undefined,
        )
        if (host.store.isDeleted(id)) continue
      }
      try {
        const aligned = await host.alignConversationModel(id, false, batchProfiles, {
          deferUnregisteredProvider: true,
        })
        if (aligned?.deferredProvider === true) {
          deferredTierAlignment = true
        }
      } catch (err) {
        if (!(err instanceof HelmxError && err.code === 'model_tier_not_found')) throw err
        deferredTierAlignment = true
      }
      await host.tracker.observe(id)
    }
    if (!page.next) break
    cursor = page.next
  }
  return { deferredTierAlignment, tombstonesWithLiveTasks }
}
