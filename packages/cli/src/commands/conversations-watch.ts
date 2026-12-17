/** SSE streaming watch commands (`events watch` and `conversations watch`). */
import { isConversationStatus, isPlainObject, type ConversationStatus, type ConversationSummary } from '@helmx/protocol'
import { flagValue } from '../args.js'
import { CliError } from '../errors.js'
import { resolveDisplayString } from '../output.js'
import { watchJsonSse } from '../stream.js'
import { formatConversationTiming, formatDurationMs, type ConversationTimingInput } from '../timing.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { assertNoExtraPositionals, assertNotSelfTarget, parsePositiveInt, requirePositional } from './shared.js'

const WATCH_SETTLED_STATUSES = new Set<ConversationStatus>(['done', 'idle', 'error'])

interface WatchedConversationSnapshot extends ConversationTimingInput {
  id: number
  title: string
  status: ConversationStatus
  doing?: string
  lastError?: string
}

const EVENT_SUMMARIZERS: Readonly<Record<string, (ev: Record<string, unknown>) => string>> = {
  'conversation.upsert': (ev) => {
    const c = isPlainObject(ev['conversation']) ? (ev['conversation'] as Partial<ConversationSummary>) : undefined
    const timing = c ? formatConversationTiming(c, Date.now()) : ''
    return `#${c?.id ?? '?'} ${c?.title ?? ''} (${c?.status ?? '?'})${timing ? ` — ${timing}` : ''}`
  },
  'conversation.deleted': (ev) => `#${String(ev['conversationId'] ?? '?')}`,
  'ask.upsert': (ev) => {
    const a = isPlainObject(ev['ask']) ? ev['ask'] : undefined
    return `${String(a?.['id'] ?? '?')} ${resolveDisplayString(a?.['title'] ?? '')}`
  },
  'ask.resolved': (ev) => `${String(ev['askId'] ?? '?')} -> ${String(ev['status'] ?? '?')}`,
  'plugin.changed': (ev) => String((isPlainObject(ev['plugin']) ? ev['plugin'] : undefined)?.['id'] ?? '?'),
  notification: (ev) => resolveDisplayString(ev['title'] ?? ''),
}

function summarizeEvent(payload: unknown): string {
  if (!isPlainObject(payload)) return JSON.stringify(payload)
  const seq = typeof payload['seq'] === 'number' ? payload['seq'] : '?'
  const ev = payload['event']
  if (!isPlainObject(ev) || typeof ev['type'] !== 'string') return `${seq}  ${JSON.stringify(payload)}`
  const render = EVENT_SUMMARIZERS[ev['type']]
  return `${seq}  ${ev['type']}  ${render ? render(ev) : JSON.stringify(ev)}`
}

function asWatchedSnapshot(raw: unknown): WatchedConversationSnapshot | undefined {
  if (!isPlainObject(raw)) return undefined
  const { id, status } = raw
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || !isConversationStatus(status)) return undefined
  return {
    id,
    title: typeof raw['title'] === 'string' ? raw['title'] : '',
    status,
    ...(typeof raw['doing'] === 'string' ? { doing: raw['doing'] } : {}),
    ...(typeof raw['runDurationMs'] === 'number' ? { runDurationMs: raw['runDurationMs'] } : {}),
    ...(typeof raw['runStartedAt'] === 'number' ? { runStartedAt: raw['runStartedAt'] } : {}),
    ...(typeof raw['pendingAskSince'] === 'number' ? { pendingAskSince: raw['pendingAskSince'] } : {}),
    ...(typeof raw['pendingAskCount'] === 'number' ? { pendingAskCount: raw['pendingAskCount'] } : {}),
    ...(typeof raw['lastError'] === 'string' ? { lastError: raw['lastError'] } : {}),
  }
}

export function eventsWatchCommand(): CommandSpec {
  return {
    path: ['events', 'watch'],
    description: 'Subscribe to the global SSE event stream (GET /api/events; snapshot frames + incremental updates)',
    async run(ctx: CommandContext) {
      assertNoExtraPositionals(ctx.positionals, 0)
      let counts = { conversations: 0, pendingAsks: 0, plugins: 0 }
      await watchJsonSse(await ctx.hub(), ctx.io, '/api/events', (event, payload) => {
        if (ctx.json) {
          const frame = isPlainObject(payload) && (event.startsWith('snapshot.') || payload['more'] === true)
            ? { ...payload, type: event }
            : payload
          return ctx.io.out(`${JSON.stringify(frame ?? null)}\n`)
        }
        if (event === 'snapshot' || event === 'snapshot.part' || event === 'snapshot.end') {
          if (!isPlainObject(payload)) return ctx.io.out('snapshot (invalid payload)\n')
          if (event === 'snapshot') counts = { conversations: 0, pendingAsks: 0, plugins: 0 }
          for (const key of ['conversations', 'pendingAsks', 'plugins'] as const) {
            const items = payload[key]
            if (Array.isArray(items)) counts[key] += items.length
          }
          if (event !== 'snapshot.part' && payload['more'] !== true) {
            ctx.io.out(`snapshot seq=${typeof payload['seq'] === 'number' ? payload['seq'] : '?'} conversations=${counts.conversations} pendingAsks=${counts.pendingAsks} plugins=${counts.plugins}\n`)
          }
          return
        }
        ctx.io.out(`${summarizeEvent(payload)}\n`)
      })
    },
  }
}

export function conversationsWatchCommand(): CommandSpec {
  return {
    path: ['conversations', 'watch'],
    description: 'Watch a conversation by id until its current turn settles (global SSE; exit 0 on done/idle, 1 on error, 124 on --timeout; self-watch is rejected)',
    flags: [
      { name: 'timeout', type: 'number', help: 'give up after this many milliseconds and exit 124' },
      { name: 'quiet', type: 'boolean', help: 'print only the final result line (scripting)' },
    ],
    positional: '<id>',
    async run(ctx: CommandContext) {
      const id = parsePositiveInt(requirePositional(ctx.positionals, 0, 'id', 'missing_conversation_target'), 'conversation ID')
      assertNoExtraPositionals(ctx.positionals, 1)
      const timeoutMs = flagValue<number>(ctx.flags, 'timeout')
      if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) {
        throw new CliError(`--timeout must be a positive integer (milliseconds), got "${timeoutMs}"`, 'invalid_flag_value')
      }
      assertNotSelfTarget(
        ctx.env,
        [id],
        'self_watch_forbidden',
        (selfId) =>
          `refusing to watch conversation #${selfId}: it is the conversation executing this command (circular wait — the turn cannot settle while this tool call is blocked); watch a different conversation, or unset HELMX_ENV if this really is an interactive terminal`,
      )
      const quiet = ctx.flags.get('quiet') === true
      const startedAt = Date.now()
      let snapshotSeen = false, missing = false, deleted = false
      let snapshotSeq: number | undefined
      let settled: ConversationStatus | undefined
      let lastStatus: ConversationStatus | undefined
      let lastDoing: string | undefined
      let summary: WatchedConversationSnapshot | undefined

      const progress = (text: string, jsonValue: Record<string, unknown>): void => {
        if (!quiet) ctx.io.out(ctx.json ? `${JSON.stringify(jsonValue)}\n` : `${text}\n`)
      }
      const applySummary = (next: WatchedConversationSnapshot, abort: () => void): void => {
        summary = next
        if (next.status !== lastStatus) {
          const from = lastStatus
          lastStatus = next.status
          if (from === undefined) {
            const timing = formatConversationTiming(next, Date.now())
            progress(`watching #${next.id} ${next.title} (${next.status})${timing ? ` — ${timing}` : ''}`, { type: 'watch', conversation: next })
          } else {
            progress(`[${new Date().toTimeString().slice(0, 8)}] status: ${from} -> ${next.status}`, { type: 'status', conversationId: next.id, status: next.status })
          }
        }
        if (next.doing !== lastDoing) {
          lastDoing = next.doing
          if (next.doing) progress(`  doing: ${next.doing}`, { type: 'doing', conversationId: next.id, doing: next.doing })
        }
        if (WATCH_SETTLED_STATUSES.has(next.status)) { settled = next.status; abort() }
      }

      const outcome = await watchJsonSse(
        await ctx.hub(),
        ctx.io,
        '/api/events',
        (event, payload, stream) => {
          if (settled !== undefined || deleted || missing || !isPlainObject(payload)) return
          if (event === 'snapshot' || event === 'snapshot.part' || event === 'snapshot.end') {
            if (event === 'snapshot') snapshotSeq = typeof payload['seq'] === 'number' ? payload['seq'] : undefined
            else if (snapshotSeq === undefined || snapshotSeq !== payload['seq'] || snapshotSeen) {
              throw new CliError('Unexpected SSE snapshot continuation', 'invalid_response')
            }
            if (event !== 'snapshot.end') {
              const list = Array.isArray(payload['conversations']) ? payload['conversations'] : []
              const found = list.find((entry) => isPlainObject(entry) && entry['id'] === id)
              if (found !== undefined) summary = asWatchedSnapshot(found)
            }
            if (event !== 'snapshot.part' && payload['more'] !== true) {
              snapshotSeen = true
              if (!summary) { missing = true; stream.abort() }
              else applySummary(summary, stream.abort)
            }
            return
          }
          const inner = payload['event']
          if (!isPlainObject(inner)) return
          if (inner['type'] === 'conversation.upsert') {
            const conv = asWatchedSnapshot(inner['conversation'])
            if (conv?.id === id) applySummary(conv, stream.abort)
          } else if (inner['type'] === 'conversation.deleted' && inner['conversationId'] === id) {
            deleted = true
            stream.abort()
          }
        },
        { timeoutMs },
      )

      if (outcome.cancelled) return 0
      if (deleted) throw new CliError(`conversation #${id} was deleted while watching`, 'conversation_deleted')
      if (!snapshotSeen) {
        throw outcome.timedOut
          ? new CliError(`conversation #${id} did not settle within ${timeoutMs}ms (no snapshot received)`, 'watch_timeout', 124)
          : new CliError('event stream ended before the snapshot frame arrived', 'stream_closed')
      }
      if (missing) throw new CliError(`conversation #${id} not found in the snapshot (it may have been deleted already)`, 'conversation_not_found')
      if (settled === undefined) {
        const doingSuffix = lastDoing ? `, doing: ${lastDoing}` : ''
        throw outcome.timedOut
          ? new CliError(`conversation #${id} did not settle within ${timeoutMs}ms (last status: ${lastStatus ?? '?'}${doingSuffix})`, 'watch_timeout', 124)
          : new CliError(`event stream ended before conversation #${id} settled (last status: ${lastStatus ?? '?'})`, 'stream_closed')
      }

      const elapsedMs = Math.max(0, Date.now() - startedAt)
      const runMs = typeof summary?.runDurationMs === 'number' && Number.isFinite(summary.runDurationMs) ? summary.runDurationMs : undefined
      if (ctx.json) {
        ctx.io.out(`${JSON.stringify({
          type: 'result',
          conversationId: id,
          status: settled,
          elapsedMs,
          ...(runMs !== undefined && runMs >= 0 ? { runDurationMs: runMs } : {}),
          ...(settled === 'error' && summary?.lastError !== undefined ? { lastError: summary.lastError } : {}),
        })}\n`)
      } else {
        const errorSuffix = settled === 'error' && summary?.lastError ? ` — ${summary.lastError}` : ''
        const totalSuffix = runMs !== undefined && runMs > 0 ? `, total ${formatDurationMs(runMs)}` : ''
        ctx.io.out(`#${id} ${summary?.title ?? ''} settled: ${settled}${errorSuffix} (in ${formatDurationMs(elapsedMs)}${totalSuffix})\n`)
      }
      return settled === 'error' ? 1 : 0
    },
  }
}
