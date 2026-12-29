import { createHash, randomUUID } from 'node:crypto'
import type { SqliteExecutor } from '@earendil-works/chord/sqlite'
import { HelmxError, isPlainObject, redactJsonValue, REQUEST_SCHEMA_PATTERNS, type ConversationInputAdmission, type ConversationSummary } from '@helmx/protocol'
import { conversationSummaryViolation } from '../../shared/conversation-shape.js'
import { parseStoredJson } from './shared.js'
import type { SqliteMirrorQueue } from './write-queue.js'

type Result = ConversationSummary | ConversationInputAdmission
type Request<T extends Result> = {
  requestId: string
  payload: object
  execute: (key: string) => Promise<T>
  recover: (conversationId: number, inputId: string) => Promise<T | undefined>
} & ({ operation: 'create'; conversationId?: never } | { operation: 'send'; conversationId: number; verifyOnly?: boolean })
type Receipt = { fingerprint: string; input_id: string; conversation_id: number | null; result_json: string | null }

function digest(value: unknown): string {
  const json = JSON.stringify(value, (_, item: unknown) => isPlainObject(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
  return createHash('sha256').update(json).digest('hex')
}

const conflict = () => new HelmxError('request_id_conflict', 'This requestId already identifies a different request.', 409)
const uncertain = () => new HelmxError('request_id_uncertain', 'Cannot confirm the previous request. Check the conversation before issuing a new request.', 409)

/** Reserve before hooks or SDK writes. A missing receipt after reservation never authorizes another execution. */
export class ConversationRequestRepo {
  private readonly active = new Map<string, { fingerprint: string; result: Promise<Result> }>()

  constructor(
    private readonly queue: SqliteMirrorQueue,
    private readonly isDeleted: (id: number) => boolean,
    private readonly redact: (text: string) => string,
  ) {}

  async run<T extends Result>(request: Request<T>): Promise<T> {
    const { operation, requestId, payload } = request
    if (typeof requestId !== 'string' || !REQUEST_SCHEMA_PATTERNS.id.test(requestId)) {
      throw new HelmxError('validation_error', 'Invalid conversation requestId', 400)
    }
    const key = digest([operation, requestId])
    const fingerprint = digest(payload)
    const checked = (result: T): T => {
      const id = 'id' in result ? result.id : request.conversationId
      if (id !== undefined && this.isDeleted(id)) throw new HelmxError('not_found', 'The original conversation has been deleted.', 404)
      return result
    }
    const current = this.active.get(key)
    if (current) {
      if (current.fingerprint !== fingerprint) throw conflict()
      return checked(await current.result as T)
    }
    const result = this.executeOnce(key, fingerprint, request)
    if (request.operation === 'send' && request.verifyOnly) return checked(await result)
    this.active.set(key, { fingerprint, result })
    try { return checked(await result) }
    finally { this.active.delete(key) }
  }

  private async executeOnce<T extends Result>(key: string, fingerprint: string, request: Request<T>): Promise<T> {
    const { queue } = this
    // A client key must never match a plugin's internal SDK submission ID.
    const inputId = randomUUID()
    let claimed = false
    if (request.operation !== 'send' || !request.verifyOnly) queue.enqueue(async () => {
      claimed = await queue.db.runCounted(
        `INSERT INTO helmx_conversation_requests (request_key, fingerprint, input_id, conversation_id)
         VALUES (?, ?, ?, ?) ON CONFLICT(request_key) DO NOTHING`,
        key, fingerprint, inputId, request.conversationId ?? null,
      ) === 1
    })
    await queue.flushPublic()
    let result: T | undefined
    if (claimed) {
      result = await request.execute(request.operation === 'create' ? key : inputId)
    } else {
      const row = await queue.db.get<Receipt>('SELECT * FROM helmx_conversation_requests WHERE request_key = ?', key)
      if (!row && request.operation === 'send' && request.verifyOnly) {
        if (this.isDeleted(request.conversationId)) throw new HelmxError('not_found', 'The original conversation has been deleted.', 404)
        throw new HelmxError('request_id_missing', 'No matching send has been registered.', 404)
      }
      if (!row) throw uncertain()
      if (row.fingerprint !== fingerprint) throw conflict()
      if (row.conversation_id === null || (request.operation === 'send' && row.conversation_id !== request.conversationId)) throw uncertain()
      if (this.isDeleted(row.conversation_id)) {
        throw new HelmxError('not_found', 'The original conversation has been deleted.', 404)
      }
      if (row.result_json !== null) {
        const saved = parseStoredJson<unknown>('conversation request receipt', row.result_json)
        if (!isPlainObject(saved)) throw uncertain()
        const valid = request.operation === 'create'
          ? saved.id === row.conversation_id && conversationSummaryViolation(saved) === null
          : saved.status === 'handled' || (saved.status === 'accepted' && Number.isSafeInteger(saved.submissionId) && Number(saved.submissionId) > 0)
        if (!valid) throw uncertain()
        return saved as T
      }
      result = await request.recover(row.conversation_id, row.input_id)
      if (!result) throw uncertain()
    }
    const id = 'id' in result ? result.id : request.conversationId
    if (id === undefined) throw uncertain()
    const json = JSON.stringify(redactJsonValue(result, this.redact, { stripUndefined: 'plain' }))
    if (!this.isDeleted(id)) {
      queue.enqueue(() => queue.db.run('UPDATE helmx_conversation_requests SET result_json = ? WHERE request_key = ? AND conversation_id = ?', json, key, id))
      await queue.flushPublic()
    }
    return result
  }

  // Registration is durable even if observation or event publication fails before returning the summary.
  bindCreationInTx(tx: SqliteExecutor, key: string, id: number): Promise<void> {
    return tx.run('UPDATE helmx_conversation_requests SET conversation_id = ? WHERE request_key = ?', id, key)
  }

  // Retain the key tombstone to prevent resurrection, but erase the original summary with the conversation.
  clearResultsInTx(tx: SqliteExecutor, id: number): Promise<void> {
    return tx.run('UPDATE helmx_conversation_requests SET result_json = NULL WHERE conversation_id = ?', id)
  }
}
