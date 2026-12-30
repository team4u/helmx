/**
 * dsl/journal.ts — Serialized WAL JournalWriter, conservative readJournal, stable canonical
 * key fingerprints, and scoped prefix JournalReplay.
 */
import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from 'node:fs'
import { appendFile, open, type FileHandle } from 'node:fs/promises'
import { assertPin, errorMessageOf, pinAction, resourceKey, type AgentSpawnRequest, type ReceiptRead } from '@helmx/protocol'
import { createSerialQueue } from '../../shared-helpers.js'
import { EXECUTION_FIELDS } from '../agent-execution.js'
import { checkJsonBudget, encodeBoundedJson, MAX_JOURNAL_BYTES, MAX_JOURNAL_LINE_BYTES, MAX_JOURNAL_ROWS, WorkflowBudgetError } from '../budgets.js'
import { canonicalJsonStringify, hasValidScopeIdentity, omitUndefined, redactPlainValue } from './boundary.js'
import type {
  ActionBinding,
  JournalAgentExecution,
  JournalScope,
  JournalWriteInput,
  WorkflowGateResult,
  WorkflowJournalEntry,
} from './types.js'

export interface AgentJournalKeyInput extends Pick<AgentSpawnRequest,
  'prompt' | 'model' | 'agentType' | 'effort' | 'isolation' | 'gate' | 'resume' | 'attachments' | 'cwd' | 'nodeId'
> {
  label?: string
  schema?: unknown
  maxSubagentDepth?: number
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

const EXEC_KEYS = new Set([...EXECUTION_FIELDS, 'worktree'])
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

export function receiptDisclosure(binding: ActionBinding, reads: readonly ReceiptRead[]) {
  return { reads, digest: sha256Prefix([binding.request, binding.runId, binding.pin, binding.target ?? null, reads]) }
}

function validBinding(value: unknown, idempotent: unknown, success = false): value is ActionBinding | 'node-script' {
  if (value === 'node-script') return true
  if (!isRec(value) || !isRec(value.pin) || !isRec(value.manifest) || typeof value.request !== 'string' || !value.request) return false
  const { pin, manifest } = value as unknown as ActionBinding
  if (typeof pin.pluginId !== 'string' || !pin.pluginId || typeof pin.actionId !== 'string' || !pin.actionId ||
      (manifest.visibility ?? 'public') !== 'public' || (idempotent && manifest.idempotent !== true)) return false
  if (typeof value.runId !== 'string' || !value.runId || !/^[0-9a-f]{32}$/.test(value.request)) return false
  if (manifest.resource) {
    if (typeof value.target !== 'string' || !value.target || !Array.isArray(value.resources) || !value.resources.length) return false
  } else if (value.target !== undefined || value.resources !== undefined) return false
  try {
    const binding = value as unknown as ActionBinding
    if (success) {
      const evidence = binding.disclosure
      if (!evidence || !Array.isArray(evidence.reads) || evidence.digest !== receiptDisclosure(binding, evidence.reads).digest) return false
      for (const read of evidence.reads as readonly ReceiptRead[]) {
        if (!Array.isArray(read.subjects) || !read.subjects.length || !read.subjects.every(s => typeof s === 'string' && s) ||
            !Array.isArray(read.chain) || !read.chain.length || !isOptTrue(read.guarded) ||
            (read.membership !== undefined && (!isPosInt(read.membership.root) || !isPosInt(read.membership.generation)))) return false
        read.chain.forEach(resourceKey)
      }
    } else if (binding.disclosure !== undefined) return false
    assertPin(pin, pinAction(manifest, pin.version))
    return true
  } catch { return false }
}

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
    case 'action_started': return isOptTrue(e.idempotent) && validBinding(e.binding, e.idempotent)
    case 'action': return typeof e.ok === 'boolean' && isOptTrue(e.idempotent) && (e.binding === 'preflight'
      ? !e.ok && e.idempotent === true
      : validBinding(e.binding, e.idempotent, e.ok))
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
  bytes: number
  rows: number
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

// JSON.stringify previously compared duplicate sequences in property order, ignoring whitespace.
function equalJournalJson(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object' || Array.isArray(left) !== Array.isArray(right)) return false
  const lhs = left as Record<string, unknown>
  const rhs = right as Record<string, unknown>
  const keys = Object.keys(lhs)
  const otherKeys = Object.keys(rhs)
  return keys.length === otherKeys.length && keys.every((key, index) => key === otherKeys[index] && equalJournalJson(lhs[key], rhs[key]))
}

export function readJournal(path: string, maxBytes = MAX_JOURNAL_BYTES, maxRows = MAX_JOURNAL_ROWS): JournalReadResult {
  const empty = { entries: [], bytes: 0, rows: 0, actionUncertain: false, ioErrors: 0, failedActions: 0 }
  const bySeq = new Map<number, WorkflowJournalEntry>()
  let bytes = 0
  let rows = 0
  let ioErrors = 0
  let corruptUncertain = false
  let failedActions = 0
  let fd: number | undefined
  const sizeError = (reason: string): never => { throw new WorkflowBudgetError(`journal ${path}: ${reason}`) }
  const acceptLine = (parts: Buffer[], size: number): void => {
    const line = (parts.length === 1 ? parts[0]! : Buffer.concat(parts, size)).toString('utf8')
    if (line.trim() === '') return
    if (++rows > maxRows) sizeError(`exceeds ${MAX_JOURNAL_ROWS} rows across replay history`)
    const verdict = classifyLine(line)
    if (verdict.kind !== 'entry') {
      ioErrors++
      if (verdict.kind === 'uncertain') corruptUncertain = true
      return
    }
    const { entry } = verdict
    checkJsonBudget(entry, MAX_JOURNAL_LINE_BYTES * 2, () => sizeError('row exceeds maximum JSON depth or size'))
    const previous = bySeq.get(entry.seq)
    if (previous === undefined) bySeq.set(entry.seq, entry)
    else if (!equalJournalJson(previous, entry)) { corruptUncertain = true; ioErrors++ }
  }

  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile()) return { ...empty, actionUncertain: true, readFailed: { code: 'EISDIR', message: `${path} is not a regular file` } }
    if (stat.size > maxBytes) sizeError(`exceeds ${MAX_JOURNAL_BYTES} bytes across replay history`)
    let parts: Buffer[] = []
    let lineBytes = 0
    for (;;) {
      const chunk = Buffer.allocUnsafe(64 * 1024)
      const length = readSync(fd, chunk, 0, Math.min(chunk.length, maxBytes - bytes + 1), null)
      if (length === 0) break
      bytes += length
      if (bytes > maxBytes) sizeError(`exceeds ${MAX_JOURNAL_BYTES} bytes across replay history`)
      let start = 0
      while (start < length) {
        const newline = chunk.subarray(start, length).indexOf(0x0a)
        const end = newline === -1 ? length : start + newline
        lineBytes += end - start
        if (lineBytes > MAX_JOURNAL_LINE_BYTES) sizeError(`row exceeds ${MAX_JOURNAL_LINE_BYTES} bytes`)
        parts.push(chunk.subarray(start, end))
        if (newline !== -1) {
          acceptLine(parts, lineBytes)
          parts = []
          lineBytes = 0
        }
        start = end + 1
      }
    }
    if (lineBytes > 0) acceptLine(parts, lineBytes)
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    if (err.code === 'ENOENT') return { ...empty, missing: true }
    return { ...empty, actionUncertain: true, readFailed: { code: err.code ?? 'EIO', message: err.message } }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }

  const entries = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
  for (const entry of entries) {
    if (entry.type === 'action' && !entry.ok && !entry.idempotent) failedActions++
  }
  return {
    entries, bytes, rows,
    actionUncertain: corruptUncertain || failedActions > 0 || hasUnsettledIntent(entries), ioErrors, failedActions,
  }
}

// A previous receipt at the same coordinate cannot settle a later dispatch.
function hasUnsettledIntent(entries: readonly WorkflowJournalEntry[]): boolean {
  const pending = new Map<string, Extract<WorkflowJournalEntry, { type: 'action_started' }>>()
  for (const entry of entries) {
    if (entry.type === 'action_started') {
      const key = actionIntentKey(entry)
      if (pending.has(key)) return true
      pending.set(key, entry)
    } else if (entry.type === 'action' && entry.binding !== 'preflight') {
      const key = actionIntentKey(entry)
      const intent = pending.get(key)
      const binding = typeof entry.binding === 'object' ? { ...entry.binding } : entry.binding
      if (typeof binding === 'object') delete binding.disclosure
      if (intent && (intent.idempotent !== entry.idempotent || !equalJournalJson(intent.binding, binding))) return true
      pending.delete(key)
    }
  }
  return pending.size > 0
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
  private bytes = 0
  private pendingRows = 0
  private rows: number
  private readonly maxBytes: number
  private readonly maxRows: number
  private handle?: FileHandle
  private poisoned = false
  private closed = false
  private needsTailNewlineCheck = true
  private readonly writes = createSerialQueue()
  agentIoErrors = 0

  constructor(private readonly path: string, private readonly fsyncActions = true, initialSeq = 0, limits?: { initialRows?: number; maxBytes?: number; maxRows?: number }) {
    this.rows = limits?.initialRows ?? 0
    this.maxBytes = limits?.maxBytes ?? MAX_JOURNAL_BYTES
    this.maxRows = limits?.maxRows ?? MAX_JOURNAL_ROWS
    if (Number.isInteger(initialSeq) && initialSeq > 0) this.seq = initialSeq
  }

  private async ensureHandle(): Promise<FileHandle | undefined> {
    if (this.closed) return undefined
    if (this.handle !== undefined) return this.handle
    let fh: FileHandle | undefined
    try {
      fh = await open(this.path, 'a+')
      this.bytes = (await fh.stat()).size
      if (this.needsTailNewlineCheck) {
        this.needsTailNewlineCheck = false
        try {
          const st = await fh.stat()
          if (st.size > 0) {
            const tail = Buffer.alloc(1)
            await fh.read(tail, 0, 1, st.size - 1)
            if (tail[0] !== 0x0a && this.bytes < this.maxBytes) {
              await appendFile(fh, '\n', 'utf-8')
              this.bytes++
            }
          }
        } catch { /* Best-effort tail newline repair */ }
      }
      this.handle = fh
      return fh
    } catch {
      await fh?.close().catch(() => {})
      return undefined
    }
  }

  /** Serialized append: guarantees `"type"` first key, enforces poisoned guard, prevents interleaving. */
  async append(entry: JournalWriteInput): Promise<number> {
    if (this.pendingRows >= 256) throw new WorkflowBudgetError(`journal ${this.path}: too many pending writes`)
    this.pendingRows++
    return this.writes.enqueue(async () => {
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
      const seq = entry.seq ?? this.seq
      // Place `type`, `v`, `seq` first so IDEMPOTENT_LINE_PREFIX reliably classifies truncated lines.
      const { type, seq: _ignoredSeq, ...rest } = entry
      const full = { type, v: 1 as const, seq, ...rest } as WorkflowJournalEntry
      const line = `${encodeBoundedJson(full, MAX_JOURNAL_LINE_BYTES, 'journal row')}\n`
      const bytes = Buffer.byteLength(line)
      if (this.bytes + bytes > this.maxBytes || this.rows >= this.maxRows) {
        throw new WorkflowBudgetError(`journal ${this.path}: cumulative budget exhausted (${this.maxBytes} bytes, ${this.maxRows} rows)`)
      }
      if (entry.seq === undefined) this.seq++
      this.bytes += bytes
      this.rows++
      try {
        await appendFile(handle, line, 'utf-8')
        if (isActionLine && this.fsyncActions) await handle.sync()
      } catch (error) {
        if (isActionLine) {
          this.poisoned = true
          throw new JournalWriteError(`workflow journal write failed (${type}): ${errorMessageOf(error)}`)
        }
        this.agentIoErrors++
      }
      return seq
    }).finally(() => { this.pendingRows-- })
  }

  get isPoisoned(): boolean {
    return this.poisoned
  }

  close(): Promise<void> {
    return this.writes.enqueue(async () => {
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
    if (hasUnsettledIntent(entries)) throw new Error('workflow_action_uncertain: missing or inconsistent action receipt')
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
