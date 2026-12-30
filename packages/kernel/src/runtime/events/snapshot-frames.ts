import { EVENT_SNAPSHOT_LISTS, HelmxError, redactJsonValue, type HelmxResumedFrame, type HelmxSnapshot } from '@helmx/protocol'
import { serializeEventFrame, type EventStreamFrame } from './event-stream-port.js'

const BATCH_BYTES = 256 * 1024
// A legal 2 MiB public document plus the surrounding envelope fits below the transport's frame limit.
const MAX_ITEM_BYTES = 3 * 1024 * 1024

/** The first frame always carries the watermark. Overflow lists are sent in bounded parts. */
export function* snapshotFrames(
  name: 'snapshot' | 'resumed', snapshot: HelmxSnapshot | HelmxResumedFrame, redact: (text: string) => string,
  checks?: readonly (() => boolean)[],
): Generator<EventStreamFrame> {
  const header = { ...snapshot } as Record<string, unknown>
  for (const key of EVENT_SNAPSHOT_LISTS) {
    if (Array.isArray(header[key])) header[key] = []
  }
  const safeHeader = redactJsonValue(header, redact, { stripUndefined: 'object-proto-only' }) as Record<string, unknown>
  let segment = safeHeader
  let segmentBytes = Buffer.byteLength(JSON.stringify(safeHeader))
  let split = false
  let docIndex = 0
  const emit = (payload: Record<string, unknown>) => {
    const frame = serializeEventFrame(split ? 'snapshot.part' : name, payload)
    if (!checks || !Array.isArray(payload.pluginDocs) || !payload.pluginDocs.length) return frame
    const start = docIndex
    docIndex += payload.pluginDocs.length
    const segmentChecks = checks.slice(start, docIndex)
    return { ...frame, documentsCurrent: () => segmentChecks.every(check => check()) }
  }
  const lists = snapshot as unknown as Partial<Record<(typeof EVENT_SNAPSHOT_LISTS)[number], unknown[]>>
  for (const key of EVENT_SNAPSHOT_LISTS) {
    for (const item of lists[key] ?? []) {
      const safe = redactJsonValue(item, redact, { stripUndefined: 'object-proto-only' })
      const bytes = Buffer.byteLength(JSON.stringify(safe)) + 1
      if (bytes > MAX_ITEM_BYTES) {
        throw new HelmxError('event_snapshot_item_too_large', `An SSE snapshot item in ${key} exceeds the frame budget`, 413, { key, maxBytes: MAX_ITEM_BYTES, bytes })
      }
      if (segmentBytes > 0 && segmentBytes + bytes > BATCH_BYTES) {
        yield emit(split ? segment : { ...segment, more: true })
        split = true
        segment = { seq: snapshot.seq }
        segmentBytes = 0
      }
      if (!Array.isArray(segment[key])) segment[key] = []
      ;(segment[key] as unknown[]).push(safe)
      segmentBytes += bytes
    }
  }
  yield emit(segment)
  if (split) yield serializeEventFrame('snapshot.end', { seq: snapshot.seq })
}
