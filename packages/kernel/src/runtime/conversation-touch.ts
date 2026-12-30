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

/** The replacement input precedes its marker in the same SDK commit. Keep that input while
 * dropping the old suffix, even when its timestamps are newer than the replacement's. */
export function projectTouch(meta: Clock, entries: readonly EntryRecord[], through: number): number {
  let base = meta.touchedAt, added = 0, floor = meta.touchThrough
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    if (entry.id <= floor) break
    if (entry.id > through || entry.conversationId !== meta.id) continue
    const cut = rewindIntervalOf(entry)
    if (cut) {
      base = retainedAt(entry)
      floor = cut.through
    } else added = Math.max(added, exchangeTime(entry) ?? 0)
  }
  return Math.max(meta.createdAt, base, added)
}

/** With a checkpoint, replay only missing commits. When looking up a rewrite boundary, stop
 * at the nearest exchange. A cut carries its retained prefix so replay skips the erased span. */
async function readTouch(tx: Tx, id: number, through: number, floor: number, checkpoint?: number) {
  const query = {
    conversationId: asConversationId(id), order: 'descending' as const,
    minEntryId: asEntryId(floor + 1), maxEntryId: asEntryId(through),
  }
  let latest = 0, stop = floor
  let base = checkpoint ?? 0
  for await (const entries of historyPages(cursor => tx.scanEntries(query, 16, cursor))) {
    for (const entry of entries) {
      if (entry.id <= stop || entry.conversationId !== id) return Math.max(base, latest)
      const cut = rewindIntervalOf(entry)
      if (cut) {
        base = retainedAt(entry)
        stop = cut.through
        continue
      }
      const at = exchangeTime(entry)
      if (at === undefined) continue
      if (checkpoint === undefined) return Math.max(base, at)
      latest = Math.max(latest, at)
    }
  }
  return Math.max(base, latest)
}

export async function retainedTouch(tx: Tx, id: number, before: number, tail: readonly EntryRecord[]): Promise<number> {
  // Rewriting the replacement itself cuts just before its marker. Its immediate predecessor may be erased.
  const marker = tail.find(e => e.kind === 'helmx.rewind' && (rewindIntervalOf(e)?.through ?? Infinity) < before)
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
