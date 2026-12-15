/**
 * Per-timeline sharded external store and hook for lightweight tool call summaries.
 * Fast Refresh friendly (Context + store factory + hook only, no components).
 */
import { createContext, useContext } from 'react'
import type { TimelineToolCallStatus, TimelineToolCallSummary } from '@helmx/protocol/browser'
import { isPlainRecord } from './internal/decode.js'
import { NOOP_UNSUBSCRIBE, useKeyedHostSubscription } from './internal/hooks.js'

export interface TimelineToolCallsStore {
  subscribe(toolName: string, listener: () => void): () => void
  getSnapshot(toolName: string): ReadonlyArray<TimelineToolCallSummary>
}

export type TimelineToolCallsInput =
  | ReadonlyMap<string, ReadonlyArray<TimelineToolCallSummary>>
  | ReadonlyArray<TimelineToolCallSummary>

export interface TimelineToolCallsStoreController extends TimelineToolCallsStore {
  update(next: TimelineToolCallsInput): boolean
}

const EMPTY_TIMELINE_TOOL_CALLS: ReadonlyArray<TimelineToolCallSummary> = Object.freeze([])
const FORBIDDEN_BULKY_KEYS = ['result', 'resultText', 'resultTruncation', 'structuredOutput'] as const
const isValidStatus = (value: unknown): value is TimelineToolCallStatus =>
  value === 'running' || value === 'done' || value === 'error'

function normalizeSummary(raw: unknown, expectedToolName?: string): TimelineToolCallSummary {
  if (!isPlainRecord(raw)) throw new TypeError('TimelineToolCallSummary must be a plain object')
  for (const key of FORBIDDEN_BULKY_KEYS) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) throw new TypeError(`TimelineToolCallSummary must not carry bulky field "${key}"`)
  }
  const { callId, toolName, index, status, input, presentationMeta } = raw
  if (typeof callId !== 'string' || callId === '') throw new TypeError('TimelineToolCallSummary.callId must be a non-empty string')
  if (typeof toolName !== 'string' || toolName === '') throw new TypeError('TimelineToolCallSummary.toolName must be a non-empty string')
  if (expectedToolName !== undefined && toolName !== expectedToolName) {
    throw new TypeError(`TimelineToolCallSummary.toolName "${toolName}" does not match shard key "${expectedToolName}"`)
  }
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
    throw new TypeError('TimelineToolCallSummary.index must be a non-negative safe integer')
  }
  if (!isValidStatus(status)) throw new TypeError('TimelineToolCallSummary.status must be "running", "done", or "error"')
  if (presentationMeta !== undefined && !isPlainRecord(presentationMeta)) {
    throw new TypeError('TimelineToolCallSummary.presentationMeta must be a plain object when provided')
  }
  return Object.freeze({
    callId, toolName, index, status,
    ...(input !== undefined ? { input } : {}),
    ...(presentationMeta !== undefined ? { presentationMeta } : {}),
  })
}

const isMapInput = (input: unknown): input is ReadonlyMap<string, ReadonlyArray<TimelineToolCallSummary>> =>
  input instanceof Map ||
  (typeof input === 'object' && input !== null && !Array.isArray(input) &&
    typeof (input as { forEach?: unknown }).forEach === 'function' &&
    typeof (input as { get?: unknown }).get === 'function')

function normalizeInput(input: TimelineToolCallsInput): Map<string, TimelineToolCallSummary[]> {
  const grouped = new Map<string, TimelineToolCallSummary[]>()
  if (Array.isArray(input)) {
    for (const raw of input) {
      const summary = normalizeSummary(raw)
      let bucket = grouped.get(summary.toolName)
      if (bucket === undefined) grouped.set(summary.toolName, (bucket = []))
      bucket.push(summary)
    }
    return grouped
  }
  if (isMapInput(input)) {
    input.forEach((rawItems, toolName) => {
      if (typeof toolName !== 'string' || toolName === '') throw new TypeError('TimelineToolCallsStore shard key must be a non-empty string')
      if (!Array.isArray(rawItems)) throw new TypeError(`TimelineToolCallsStore shard "${toolName}" must be an array`)
      if (rawItems.length === 0) return
      grouped.set(toolName, rawItems.map((raw) => normalizeSummary(raw, toolName)))
    })
    return grouped
  }
  throw new TypeError('TimelineToolCallsStore.update expects a ReadonlyMap or ReadonlyArray')
}

const sameSummary = (a: TimelineToolCallSummary, b: TimelineToolCallSummary): boolean =>
  a === b || (a.callId === b.callId && a.toolName === b.toolName && a.index === b.index && a.status === b.status && Object.is(a.input, b.input) && Object.is(a.presentationMeta, b.presentationMeta))

const sameShardList = (prev: ReadonlyArray<TimelineToolCallSummary>, next: ReadonlyArray<TimelineToolCallSummary>): boolean =>
  prev === next || (prev.length === next.length && prev.every((item, i) => sameSummary(item, next[i]!)))

export function createTimelineToolCallsStore(initial?: TimelineToolCallsInput): TimelineToolCallsStoreController {
  const shards = new Map<string, ReadonlyArray<TimelineToolCallSummary>>()
  const listeners = new Map<string, Set<() => void>>()

  function update(next: TimelineToolCallsInput): boolean {
    const nextByTool = normalizeInput(next)
    const changedTools: string[] = []
    for (const existingTool of [...shards.keys()]) {
      if (!nextByTool.has(existingTool)) { shards.delete(existingTool); changedTools.push(existingTool) }
    }
    for (const [toolName, nextItems] of nextByTool) {
      const prevItems = shards.get(toolName)
      if (prevItems !== undefined && sameShardList(prevItems, nextItems)) continue
      const committed = nextItems.map((item, i) => (prevItems !== undefined && i < prevItems.length && sameSummary(prevItems[i]!, item) ? prevItems[i]! : item))
      shards.set(toolName, Object.freeze(committed))
      changedTools.push(toolName)
    }
    if (changedTools.length === 0) return false
    for (const toolName of changedTools) {
      const set = listeners.get(toolName)
      if (set !== undefined) for (const listener of [...set]) listener()
    }
    return true
  }

  if (initial !== undefined) update(initial)

  return {
    subscribe(toolName: string, listener: () => void): () => void {
      if (typeof toolName !== 'string' || toolName === '') return NOOP_UNSUBSCRIBE
      let set = listeners.get(toolName)
      if (set === undefined) listeners.set(toolName, (set = new Set()))
      set.add(listener)
      let released = false
      return () => {
        if (released) return
        released = true
        const current = listeners.get(toolName)
        if (current === undefined) return
        current.delete(listener)
        if (current.size === 0) listeners.delete(toolName)
      }
    },
    getSnapshot: (toolName: string) =>
      typeof toolName === 'string' && toolName !== '' ? (shards.get(toolName) ?? EMPTY_TIMELINE_TOOL_CALLS) : EMPTY_TIMELINE_TOOL_CALLS,
    update,
  }
}

export const TimelineToolCallsContext = createContext<TimelineToolCallsStore | undefined>(undefined)

export function useTimelineToolCalls(toolName: string): ReadonlyArray<TimelineToolCallSummary> {
  const store = useContext(TimelineToolCallsContext)
  const key = typeof toolName === 'string' && toolName !== '' ? toolName : undefined
  return useKeyedHostSubscription(store, key, store?.subscribe, store?.getSnapshot, EMPTY_TIMELINE_TOOL_CALLS)
}
