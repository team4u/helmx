import type { LiveRun, Tx } from '@earendil-works/pi-durable'
import { isPlainObject } from '@helmx/protocol'

/** Inspect the durable run in the admission transaction. The observer can still describe
 * the previous run, and a continuation owns the original first entry. */
export async function isQuietRun(tx: Tx, run: Pick<LiveRun, 'first' | 'inputs'> | undefined) {
  if (!run) return false
  let first = run.first && await tx.entry(run.first)
  if (first?.kind !== 'helmx.input' && run.inputs.length) {
    const sub = await tx.submission(run.inputs[0]!)
    if (sub?.entry) first = await tx.entry(sub.entry)
  }
  return first?.kind === 'helmx.input' && isPlainObject(first.data) && first.data.origin === 'agent' && first.data.quiet === true
}
