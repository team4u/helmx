/**
 * dsl/journal.ts — Serialized WAL JournalWriter, conservative readJournal, stable canonical
 * key fingerprints, and scoped prefix JournalReplay.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { appendFile, open, type FileHandle } from 'node:fs/promises'
import { errorMessageOf } from '@helmx/protocol'
import { canonicalJsonStringify, hasValidScopeIdentity, omitUndefined, redactPlainValue } from './boundary.js'
import type {
  JournalAgentExecution,
  JournalScope,
  JournalWriteInput,
  WorkflowGateResult,
  WorkflowJournalEntry,
} from './types.js'

export interface AgentJournalKeyInput {
  prompt: string
  label?: string
  model?: string
  agentType?: string
  effort?: string
  isolation?: string
  gate?: string
  resume?: string
  schema?: unknown
  attachments?: string[]
  maxSubagentDepth?: number
  cwd?: string
  nodeId?: string
}

const AGENT_KEY_OPTIONAL_FIELDS = [
  'label', 'model', 'agentType', 'effort', 'isolation', 'gate',
  'resume', 'attachments', 'schema', 'maxSubagentDepth', 'cwd', 'nodeId',
] as const

const sha256Prefix = (value: unknown): string =>
  createHash('sha256').update(canonicalJsonStringify(value)).digest('hex').slice(0, 32)

/** Stable v5 canonical-object fingerprint: key-order invariant, distinguishing omitted vs empty attachments. */
export function agentJournalKey(input: AgentJournalKeyInput): string {
  const payload: Record<string, unknown> = { v: 5, prompt: input.prompt }
  for (const field of AGENT_KEY_OPTIONAL_FIELDS) {
    if (input[field] !== undefined) payload[field] = input[field]
  }
  return sha256Prefix(payload)
}

export const actionJournalKey = (actionId: string, input: unknown): string =>
  sha256Prefix(['action', actionId, input ?? {}])

export const sleepJournalKey = (durationMs: number): string => sha256Prefix(['sleep', durationMs])

export const nodeScriptJournalKey = (input: {
  name: string; script: string; args: unknown; nodeId?: string; cwd?: string
}): string =>
  sha256Prefix(['node-script', input.name, input.script, input.args ?? null, input.nodeId ?? null, input.cwd ?? null])

export const journalCoordKey = (scope: JournalScope, attempt = 1): string =>
  JSON.stringify([scope.scopePath, scope.scopeCallIndex, attempt])

// ---------------------------------------------------------------------------
// Row shape validators
// ---------------------------------------------------------------------------

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNonNegInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0
const isPosInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1
const isOptStr = (v: unknown): boolean => v === undefined || typeof v === 'string'
const isOptBool = (v: unknown): boolean => v === undefined || typeof v === 'boolean'
const isOptTrue = (v: unknown): boolean => v === undefined || v === true
const onlyKeys = (obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean =>
  Object.keys(obj).every((k) => allowed.has(k))

const EXEC_KEYS = new Set(['nodeId', 'conversationId', 'executionId', 'effectiveCwd', 'worktree'])
const GATE_KEYS = new Set(['ok', 'output', 'exitCode', 'timedOut'])

const isExecShape = (v: unknown): v is JournalAgentExecution =>
  isRec(v) &&
  onlyKeys(v, EXEC_KEYS) &&
  isOptStr(v['nodeId']) &&
  (v['conversationId'] === undefined || isPosInt(v['conversationId'])) &&
  isOptStr(v['executionId']) &&
  isOptStr(v['effectiveCwd']) &&
  (v['worktree'] === undefined || isRec(v['worktree']))

const isGateShape = (v: unknown): v is WorkflowGateResult =>
  isRec(v) &&
  onlyKeys(v, GATE_KEYS) &&
  typeof v['ok'] === 'boolean' &&
  typeof v['output'] === 'string' &&
  (v['exitCode'] === undefined || v['exitCode'] === null || Number.isInteger(v['exitCode'])) &&
  isOptBool(v['timedOut'])

function isValidJournalEntry(value: unknown): value is WorkflowJournalEntry {
  if (typeof value !== 'object' || value === null) return false
  const e = value as Record<string, unknown>
  if (e['v'] !== 1 || !isNonNegInt(e['seq']) || !isNonNegInt(e['index']) || !hasValidScopeIdentity(e) || typeof e['key'] !== 'string') {
    return false
  }
  switch (e['type']) {
    case 'agent':
      return (
        typeof e['ok'] === 'boolean' && isOptStr(e['text']) && isOptTrue(e['resumed']) && isOptStr(e['model']) &&
        (e['attempt'] === undefined || isPosInt(e['attempt'])) && isOptStr(e['prompt']) && isOptStr(e['error']) &&
        isOptBool(e['timedOut']) && (e['execution'] === undefined || isExecShape(e['execution'])) &&
        (e['gate'] === undefined || isGateShape(e['gate']))
      )
    case 'agent_started':
      return typeof e['requestId'] === 'string' && e['requestId'] !== '' &&
        (e['attempt'] === undefined || isPosInt(e['attempt'])) && isExecShape(e['execution'])
    case 'action_started': return isOptTrue(e['idempotent'])
    case 'action': return typeof e['ok'] === 'boolean' && isOptTrue(e['idempotent'])
    case 'sleep_started': return isNonNegInt(e['startedAt']) && isNonNegInt(e['durationMs'])
    case 'sleep': return e['ok'] === true && isNonNegInt(e['durationMs'])
    default: return false
  }
}

// ---------------------------------------------------------------------------
// Conservative journal reader
// ---------------------------------------------------------------------------

export interface JournalReadResult {
  entries: WorkflowJournalEntry[]
  actionUncertain: boolean
  ioErrors: number
  failedActions: number
  missing?: true
  readFailed?: { code: string; message: string }
}

const IDEMPOTENT_LINE_PREFIX = /^\s*\{\s*"type"\s*:\s*"(?:agent|sleep)(?:_started)?"/
const IDEMPOTENT_TYPES = new Set<unknown>(['agent', 'agent_started', 'sleep', 'sleep_started'])
const actionIntentKey = (e: { scopePath: string; scopeCallIndex: number; index: number; key: string }): string =>
  JSON.stringify([e.scopePath, e.scopeCallIndex, e.index, e.key])

function classifyLine(line: string): { kind: 'entry'; entry: WorkflowJournalEntry } | { kind: 'agentCorrupt' | 'uncertain' } {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return IDEMPOTENT_LINE_PREFIX.test(line) ? { kind: 'agentCorrupt' } : { kind: 'uncertain' }
  }
  if (isValidJournalEntry(parsed)) return { kind: 'entry', entry: parsed }
  if (typeof parsed === 'object' && parsed !== null && IDEMPOTENT_TYPES.has((parsed as { type?: unknown }).type)) {
    return { kind: 'agentCorrupt' }
  }
  return { kind: 'uncertain' }
}

export function readJournal(path: string): JournalReadResult {
  let raw: string
  try {
    raw = readFileSync(path, 'utf-8')
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    if (err.code === 'ENOENT') return { entries: [], actionUncertain: false, ioErrors: 0, failedActions: 0, missing: true }
    return {
      entries: [], actionUncertain: true, ioErrors: 0, failedActions: 0,
      readFailed: { code: err.code ?? 'EIO', message: err.message },
    }
  }

  const entries: WorkflowJournalEntry[] = []
  let ioErrors = 0
  let corruptUncertain = false
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    const verdict = classifyLine(line)
    if (verdict.kind === 'entry') entries.push(verdict.entry)
    else { ioErrors++; if (verdict.kind === 'uncertain') corruptUncertain = true }
  }

  const startedByKey = new Map<string, Extract<WorkflowJournalEntry, { type: 'action_started' }>>()
  const bySeq = new Map<number, string>()
  let failedActions = 0
  for (const entry of entries) {
    if (entry.type === 'action_started') startedByKey.set(actionIntentKey(entry), entry)
    else if (entry.type === 'action' && !entry.ok && entry.idempotent !== true) failedActions++
    const serialized = JSON.stringify(entry)
    const previous = bySeq.get(entry.seq)
    if (previous !== undefined && previous !== serialized) { corruptUncertain = true; ioErrors++ }
    bySeq.set(entry.seq, serialized)
  }
  for (const entry of entries) {
    if (entry.type === 'action') startedByKey.delete(actionIntentKey(entry))
  }
  const dangling = [...startedByKey.values()].some((started) => started.idempotent !== true)

  entries.sort((a, b) => a.seq - b.seq)
  const deduped: WorkflowJournalEntry[] = []
  let lastSeq = -1
  for (const entry of entries) {
    if (entry.seq !== lastSeq) { lastSeq = entry.seq; deduped.push(entry) }
  }

  return { entries: deduped, actionUncertain: dangling || corruptUncertain || failedActions > 0, ioErrors, failedActions }
}

export const journalExists = (path: string): boolean => existsSync(path)

/** Value-level redaction before persisting journal entries (action rows already redacted by caller). */
export function redactJournalEntry(entry: JournalWriteInput, redact: (text: string) => string): JournalWriteInput {
  if (entry.type === 'agent_started') {
    return { ...entry, execution: redactPlainValue(entry.execution, redact) as JournalAgentExecution }
  }
  if (entry.type !== 'agent') return entry
  return omitUndefined({
    ...entry,
    text: entry.text !== undefined ? redact(entry.text) : undefined,
    prompt: entry.prompt !== undefined ? redact(entry.prompt) : undefined,
    model: entry.model !== undefined ? redact(entry.model) : undefined,
    execution: entry.execution !== undefined ? (redactPlainValue(entry.execution, redact) as JournalAgentExecution) : undefined,
    error: entry.error !== undefined ? redact(entry.error) : undefined,
    gate: entry.gate !== undefined ? { ...entry.gate, output: redact(entry.gate.output) } : undefined,
  })
}

// ---------------------------------------------------------------------------
// Serialized WAL JournalWriter
// ---------------------------------------------------------------------------

export class JournalWriteError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'JournalWriteError'
  }
}

export class JournalWriter {
  private seq = 0
  private handle?: FileHandle
  private poisoned = false
  private closed = false
  private needsTailNewlineCheck: boolean
  private writeChain: Promise<void> = Promise.resolve()
  agentIoErrors = 0

  constructor(private readonly path: string, private readonly fsyncActions = true, initialSeq = 0) {
    if (Number.isInteger(initialSeq) && initialSeq > 0) this.seq = initialSeq
    this.needsTailNewlineCheck = this.seq > 0
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writeChain.then(fn)
    this.writeChain = task.then(() => undefined, () => undefined)
    return task
  }

  private async ensureHandle(): Promise<FileHandle | undefined> {
    if (this.closed) return undefined
    if (this.handle !== undefined) return this.handle
    try {
      const fh = await open(this.path, 'a+')
      if (this.needsTailNewlineCheck) {
        this.needsTailNewlineCheck = false
        try {
          const st = await fh.stat()
          if (st.size > 0) {
            const tail = Buffer.alloc(1)
            await fh.read(tail, 0, 1, st.size - 1)
            if (tail[0] !== 0x0a) await appendFile(fh, '\n', 'utf-8')
          }
        } catch { /* Best-effort tail newline repair */ }
      }
      this.handle = fh
      return fh
    } catch {
      return undefined
    }
  }

  /** Serialized append: guarantees `"type"` first key, enforces poisoned guard, prevents interleaving. */
  append(entry: JournalWriteInput): Promise<number> {
    return this.enqueue(async () => {
      if (this.poisoned) throw new JournalWriteError(`workflow journal is poisoned (${this.path}); refusing further writes`)
      const isActionLine = entry.type === 'action_started' || entry.type === 'action'
      const handle = await this.ensureHandle()
      if (handle === undefined) {
        if (isActionLine) {
          this.poisoned = true
          throw new JournalWriteError(`workflow journal unavailable: cannot open ${this.path}`)
        }
        this.agentIoErrors++
        return this.seq
      }
      const seq = entry.seq ?? this.seq++
      // Place `type`, `v`, `seq` first so IDEMPOTENT_LINE_PREFIX reliably classifies truncated lines.
      const { type, seq: _ignoredSeq, ...rest } = entry
      const full = { type, v: 1 as const, seq, ...rest } as WorkflowJournalEntry
      try {
        await appendFile(handle, `${JSON.stringify(full)}\n`, 'utf-8')
        if (isActionLine && this.fsyncActions) await handle.sync()
      } catch (error) {
        if (isActionLine) {
          this.poisoned = true
          throw new JournalWriteError(`workflow journal write failed (${type}): ${errorMessageOf(error)}`)
        }
        this.agentIoErrors++
      }
      return seq
    })
  }

  get isPoisoned(): boolean {
    return this.poisoned
  }

  close(): Promise<void> {
    return this.enqueue(async () => {
      this.closed = true
      const fh = this.handle
      this.handle = undefined
      if (fh !== undefined) await fh.close().catch(() => {})
    })
  }
}

// ---------------------------------------------------------------------------
// Scoped Prefix Replay
// ---------------------------------------------------------------------------

type SettledEntry = Exclude<WorkflowJournalEntry, { type: 'action_started' | 'agent_started' | 'sleep_started' }>
export type StartedAgentEntry = Extract<WorkflowJournalEntry, { type: 'agent_started' }>
export type StartedSleepEntry = Extract<WorkflowJournalEntry, { type: 'sleep_started' }>

export interface ReplayResult {
  hit: boolean
  entry?: SettledEntry
  conflictError?: string
}

export class JournalReplay {
  private readonly entries: readonly WorkflowJournalEntry[]
  private readonly settled = new Map<string, SettledEntry>()
  private readonly startedAgents = new Map<string, StartedAgentEntry>()
  private readonly startedSleeps = new Map<string, StartedSleepEntry>()
  private readonly scopes = new Set<string>()
  private readonly broken = new Set<string>()
  private readonly consumedActions = new Set<WorkflowJournalEntry>()

  constructor(entries: readonly WorkflowJournalEntry[]) {
    this.entries = [...entries]
    for (const entry of this.entries) {
      if (!hasValidScopeIdentity(entry)) throw new Error('workflow_action_uncertain: invalid journal scope identity')
      this.scopes.add(entry.scopePath)
      if (entry.type === 'action_started') continue
      if (entry.type === 'sleep_started') { this.startedSleeps.set(journalCoordKey(entry, 1), entry); continue }
      if (entry.type === 'agent_started') { this.startedAgents.set(journalCoordKey(entry, entry.attempt ?? 1), entry); continue }
      const key = journalCoordKey(entry, entry.type === 'agent' ? (entry.attempt ?? 1) : 1)
      const prev = this.settled.get(key)
      if (prev !== undefined && !((prev.type === 'action' && prev.idempotent === true) || prev.type === 'sleep')) {
        throw new Error(`workflow_action_uncertain: duplicate journal coordinate ${key}`)
      }
      this.settled.set(key, entry)
    }
  }

  history(scope: JournalScope, attempt = 1): SettledEntry | undefined {
    return this.settled.get(journalCoordKey(scope, attempt))
  }

  private lookupStarted<T extends { key: string }>(
    map: Map<string, T>, scope: JournalScope, attempt: number, key?: string,
  ): T | undefined {
    if (this.isBroken(scope.scopePath)) return undefined
    const coord = journalCoordKey(scope, attempt)
    if (this.settled.has(coord)) return undefined
    const started = map.get(coord)
    return started === undefined || (key !== undefined && started.key !== key) ? undefined : started
  }

  startedSleep = (scope: JournalScope, key?: string): StartedSleepEntry | undefined =>
    this.lookupStarted(this.startedSleeps, scope, 1, key)

  startedAgent = (scope: JournalScope, attempt = 1, key?: string): StartedAgentEntry | undefined =>
    this.lookupStarted(this.startedAgents, scope, attempt, key)

  unsettledStartedAgents(): StartedAgentEntry[] {
    return [...this.startedAgents.entries()].filter(([coord]) => !this.settled.has(coord)).map(([, e]) => e)
  }

  terminalFailureAttempt(scope: JournalScope): number {
    let last: Extract<SettledEntry, { type: 'agent' }> | undefined
    for (const entry of this.entries) {
      if (entry.scopePath !== scope.scopePath) continue
      if (entry.scopeCallIndex > scope.scopeCallIndex) return 0
      if (entry.scopeCallIndex !== scope.scopeCallIndex || entry.type !== 'agent') continue
      if (last === undefined || (entry.attempt ?? 1) > (last.attempt ?? 1)) last = entry
    }
    return last !== undefined && !last.ok ? (last.attempt ?? 1) : 0
  }

  private isBroken(path: string): boolean {
    for (const parent of this.broken) {
      if (path === parent || path.startsWith(`${parent}/`)) return true
    }
    return false
  }

  match(
    scope: JournalScope,
    key: string,
    kind: 'agent' | 'action' | 'sleep',
    options: { attempt?: number; allowFailure?: boolean; resumed?: boolean } = {},
  ): ReplayResult {
    if (this.isBroken(scope.scopePath)) return this.miss(scope)
    const entry = this.history(scope, options.attempt)
    if (
      entry === undefined ||
      entry.type !== kind ||
      entry.key !== key ||
      (!entry.ok && !(entry.type === 'agent' && options.allowFailure === true)) ||
      (entry.type === 'agent' && options.resumed !== undefined && (entry.resumed === true) !== options.resumed)
    ) {
      return this.miss(scope)
    }
    return { hit: true, entry }
  }

  consumeAction(entry: WorkflowJournalEntry): void {
    this.consumedActions.add(entry)
    for (const intent of this.entries) {
      if (
        intent.type === 'action_started' &&
        intent.scopePath === entry.scopePath &&
        intent.scopeCallIndex === entry.scopeCallIndex &&
        intent.index === entry.index &&
        intent.key === entry.key
      ) {
        this.consumedActions.add(intent)
      }
    }
  }

  miss(scope: JournalScope): ReplayResult {
    this.broken.add(scope.scopePath)
    const childPrefix = `${scope.scopePath}/`
    const uncertain = this.entries.some((entry) => {
      if ((entry.type !== 'action' && entry.type !== 'action_started') || entry.idempotent === true || this.consumedActions.has(entry)) {
        return false
      }
      if (!this.scopes.has(scope.scopePath)) return true
      if (entry.scopePath === scope.scopePath) return entry.scopeCallIndex >= scope.scopeCallIndex
      return entry.scopePath.startsWith(childPrefix) || scope.scopePath.startsWith(`${entry.scopePath}/`)
    })
    return uncertain
      ? {
          hit: false,
          conflictError:
            `workflow_action_uncertain: journal replay broke prefix at ${scope.scopePath}:${scope.scopeCallIndex}, ` +
            'but the remaining journal suffix contains non-idempotent action(s). Automatic live rerun would risk repeating external side effects.',
        }
      : { hit: false }
  }
}
