/**
 * Validation and entry scanning helpers for in-place cross-restart reattach of native subagents.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Conversation, EntryId, EntryRecord, SettledSubmissionRecord } from '@earendil-works/pi-durable'
import {
  assertAgentTypeSyntax, ENV_EXEC_MAX_TIMEOUT_MS, HelmxError, isAbsoluteAgentPath,
  isPlainObject, isValidNodeId, NODE_ID_PATTERN, type AgentSpawnRequest,
} from '@helmx/protocol'
import { assistantTextOfEntry, readEntryById } from './entries.js'
import { assertSpawnForkFields } from './spawn-fork.js'
import { extractAcceptedStructuredOutputFromEntries } from './structured-output.js'

const ENTRY_SCAN_PAGE_SIZE = 256

function fail(message: string, details?: Record<string, unknown>): never {
  throw new HelmxError('validation_error', message, 400, details)
}

export function assertSpawnRequestModes(
  request: Pick<AgentSpawnRequest, 'agentType' | 'fork' | 'resume' | 'reattach' | 'requestId' | 'nodeId' | 'gateTimeoutMs'>,
): void {
  assertAgentTypeSyntax(request.agentType)
  assertSpawnForkFields(request)
  if (request.gateTimeoutMs !== undefined && (typeof request.gateTimeoutMs !== 'number' || !Number.isSafeInteger(request.gateTimeoutMs) || request.gateTimeoutMs <= 0 || request.gateTimeoutMs > ENV_EXEC_MAX_TIMEOUT_MS)) {
    fail(`gateTimeoutMs must be a positive safe integer <= ${ENV_EXEC_MAX_TIMEOUT_MS} (received ${String(request.gateTimeoutMs)})`, { gateTimeoutMs: request.gateTimeoutMs })
  }
  if (request.nodeId !== undefined) {
    if (!isValidNodeId(request.nodeId)) fail(`nodeId must match ${NODE_ID_PATTERN} (received ${String(request.nodeId)})`, { nodeId: request.nodeId })
    if (request.resume !== undefined) fail('nodeId and resume are mutually exclusive: cannot switch compute node when resuming an existing subagent', { nodeId: request.nodeId, resume: request.resume })
  }
  if (request.requestId !== undefined && (typeof request.requestId !== 'string' || request.requestId.trim() === '')) {
    fail(`requestId must be a non-empty string (received ${String(request.requestId)})`, { requestId: request.requestId })
  }
  if (request.reattach === undefined) return
  const raw = request.reattach
  if (!isPlainObject(raw)) fail('reattach must be a plain object')
  for (const key of Object.keys(raw)) {
    if (key !== 'conversationId' && key !== 'effectiveCwd') fail(`reattach contains unknown field "${key}"`, { field: key })
  }
  if (request.resume !== undefined) fail('reattach and resume are mutually exclusive: cannot reattach in-place while resuming an existing subagent', { resume: request.resume })
  if (request.fork === true) fail('reattach and fork are mutually exclusive: cannot reattach in-place while forking from parent conversation')
  if (typeof raw.conversationId !== 'number' || !Number.isSafeInteger(raw.conversationId) || raw.conversationId <= 0) {
    fail(`reattach.conversationId must be a positive safe integer (received ${String(raw.conversationId)})`, { conversationId: raw.conversationId })
  }
  if (raw.effectiveCwd !== undefined && (typeof raw.effectiveCwd !== 'string' || !isAbsoluteAgentPath(raw.effectiveCwd))) {
    fail(`reattach.effectiveCwd must be an absolute path (received ${String(raw.effectiveCwd)})`, { effectiveCwd: raw.effectiveCwd })
  }
}

export async function recoverAcceptedStructuredOutput(
  conversation: Pick<Conversation, 'entries'>, schema: Record<string, unknown>, entryId: EntryId, answerId?: EntryId,
): Promise<{ found: true; value: unknown } | { found: false }> {
  if (typeof conversation.entries !== 'function') return { found: false }
  const entries: EntryRecord[] = []
  for (let cursor = undefined; ;) {
    const page = await conversation.entries({ minEntryId: entryId, ...(answerId !== undefined ? { maxEntryId: answerId } : {}), order: 'ascending' }, ENTRY_SCAN_PAGE_SIZE, cursor, BACKGROUND_CONTEXT)
    entries.push(...page.items)
    if (page.next === undefined) break
    cursor = page.next
  }
  return extractAcceptedStructuredOutputFromEntries(entries, schema)
}

export async function readSubmissionAssistantText(
  conversation: Pick<Conversation, 'entries'>, settled: SettledSubmissionRecord, options: { redact?: (text: string) => string } = {},
): Promise<string | undefined> {
  if (settled.type !== 'input' || settled.status !== 'done' || settled.answer === undefined || typeof conversation.entries !== 'function') return undefined
  const applyRedact = (text: string): string => (options.redact !== undefined ? options.redact(text) : text)
  const directText = assistantTextOfEntry(await readEntryById(conversation, settled.answer, BACKGROUND_CONTEXT))
  if (directText !== '') return applyRedact(directText)
  if (settled.entry === undefined) return undefined
  for (let cursor = undefined; ;) {
    const page = await conversation.entries({ minEntryId: settled.entry, maxEntryId: settled.answer, order: 'descending' }, ENTRY_SCAN_PAGE_SIZE, cursor, BACKGROUND_CONTEXT)
    for (const entry of page.items) {
      if (entry.kind === 'pi.reset' || entry.kind === 'helmx.rewind') return undefined
      const text = assistantTextOfEntry(entry)
      if (text !== '') return applyRedact(text)
    }
    if (page.next === undefined) break
    cursor = page.next
  }
  return undefined
}
