import type { EntryRecord, Tx } from '@earendil-works/pi-durable'
import { HelmxError, isPlainObject } from '@helmx/protocol'
import { historyPages, rewindIntervalOf } from './conversation-pagination.js'
import { inputDeliveryTime } from './entries.js'
import { replyTime } from './reading-index.js'
import { asConversationId, asEntryId } from './sdk-ids.js'
import type { ConvMeta } from './store.js'

type Clock = Pick<ConvMeta, 'id' | 'createdAt' | 'touchedAt' | 'touchThrough'>

function exchangeTime(entry: EntryRecord): number | undefined {
  if (entry.kind === 'pi.assistant') return replyTime(entry)
  if (entry.kind !== 'helmx.input' && entry.kind !== 'pi.user') return
  const data = isPlainObject(entry.data) ? entry.data : undefined
  const origin = data?.origin ?? (entry.kind === 'pi.user' ? 'human' : undefined)
  if (origin !== 'human') return
  const at = inputDeliveryTime(entry) ?? data?.createdAt
  return typeof at === 'number' && Number.isSafeInteger(at) && at >= 0 ? at : undefined
}

function retainedAt(entry: EntryRecord) {
  const at = isPlainObject(entry.data) && entry.data.retainedTouchedAt
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) {
    throw new HelmxError('invalid_rewind_entry', `Missing exchange time on history overwrite marker ${entry.id}`, 500)
  }
  return at
}

/** Fold newest first. The replacement input precedes its marker in the same SDK commit.
 * Keep it, then stop before the erased suffix and use the prefix recorded by that rewrite. */
function exchangeProjection(id: number, floor: number, base: number) {
  let latest = 0
  return {
    visit(entry: EntryRecord) {
      if (entry.id <= floor || entry.conversationId !== id) return false
      const cut = rewindIntervalOf(entry)
      if (cut) {
        base = retainedAt(entry)
        floor = Math.max(floor, cut.through)
      } else latest = Math.max(latest, exchangeTime(entry) ?? 0)
      return true
    },
    time: () => Math.max(base, latest),
  }
}

export function projectTouch(meta: Clock, entries: readonly EntryRecord[], through: number): number {
  const projection = exchangeProjection(meta.id, meta.touchThrough, meta.touchedAt)
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    if (entry.id <= through && !projection.visit(entry)) break
  }
  return Math.max(meta.createdAt, projection.time())
}

/** Replay the missing suffix up to the last cut. Provider clocks can go backwards, so a
 * damaged checkpoint or a rewrite needs the maximum over the surviving prefix. */
async function readTouch(tx: Tx, id: number, through: number, floor: number, checkpoint = 0) {
  const query = {
    conversationId: asConversationId(id), order: 'descending' as const,
    minEntryId: asEntryId(floor + 1), maxEntryId: asEntryId(through),
  }
  const projection = exchangeProjection(id, floor, checkpoint)
  for await (const entries of historyPages(cursor => tx.scanEntries(query, 48, cursor))) {
    if (!entries.every(projection.visit)) break
  }
  return projection.time()
}

export async function retainedTouch(tx: Tx, id: number, before: number, tail: readonly EntryRecord[]): Promise<number> {
  // Rewriting the replacement itself cuts just before its marker. Its immediate predecessor may be erased.
  const marker = tail.find(e => {
    const cut = rewindIntervalOf(e)
    return cut && cut.through < before
  })
  if (marker) return retainedAt(marker)
  return before <= 1 ? 0 : readTouch(tx, id, before - 1, 0)
}

/** Never include inherited entries or commits buffered after the observed snapshot. */
export async function recoverTouch(tx: Tx, meta: Clock, through: number, inherited: number): Promise<number> {
  const valid = meta.touchThrough <= through
  const floor = valid ? Math.max(inherited, meta.touchThrough) : inherited
  const at = await readTouch(tx, meta.id, through, floor, valid ? meta.touchedAt : undefined)
  return Math.max(meta.createdAt, at)
}
