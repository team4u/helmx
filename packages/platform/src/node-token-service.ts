/**
 * NodeTokenService (`@helmx/platform`): BYOM node credential table (`config.json.nodes`, nodeId -> sha256(token)).
 * Serializes disk mutations with `beforeRename` write-guard and tracks outbound plaintext redaction disposers.
 */
import { randomBytes } from 'node:crypto'
import { HelmxError, isValidNodeId } from '@helmx/protocol'
import { sha256Hex, WriteGuard, type PlatformWriteOptions } from './write-guard.js'

export interface NodeTokenConfigPort {
  get(): Promise<Record<string, unknown>>
  updateBy(
    mutate: (current: Record<string, unknown>) => Record<string, unknown>,
    options: { beforeRename: () => void },
  ): Promise<Record<string, unknown>>
}

export interface NodeTokenServiceOptions {
  readonly addRedaction: (secret: string) => () => void
}

function readNodesTable(config: Record<string, unknown>): Record<string, string> | undefined {
  const nodes = config['nodes']
  if (nodes === undefined) return undefined
  if (typeof nodes !== 'object' || nodes === null || Array.isArray(nodes)) {
    throw new HelmxError('config_corrupt', 'config.json.nodes must be an object (nodeId -> sha256(token))', 500)
  }
  const table: Record<string, string> = Object.create(null)
  for (const [nodeId, digest] of Object.entries(nodes as Record<string, unknown>)) {
    if (typeof digest !== 'string' || digest === '') {
      throw new HelmxError('config_corrupt', `config.json.nodes['${nodeId}'] must be a non-empty digest string`, 500)
    }
    table[nodeId] = digest
  }
  return table
}

export class NodeTokenService {
  private readonly nodeTokenIndex = new Map<string, string>()
  private tokenMutationQueue: Promise<void> = Promise.resolve()
  private readonly tokenRedactionDisposers = new Map<string, Array<() => void>>()
  private readonly guard: WriteGuard

  constructor(
    private readonly config: NodeTokenConfigPort,
    private readonly options: NodeTokenServiceOptions,
    writeOptions: PlatformWriteOptions = {},
  ) {
    this.guard = new WriteGuard(writeOptions)
  }

  private runTokenMutation<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tokenMutationQueue.then(fn, fn)
    this.tokenMutationQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private mutateNodeEntry(apply: (nodes: Record<string, string> | undefined) => Record<string, string>): Promise<void> {
    return this.guard.run(async () => {
      await this.config.updateBy(
        (current) => ({ ...current, nodes: apply(readNodesTable(current)) }),
        { beforeRename: () => this.guard.check() },
      )
    })
  }

  private releaseTokenRedactions(nodeId: string): void {
    const disposers = this.tokenRedactionDisposers.get(nodeId)
    if (disposers === undefined) return
    this.tokenRedactionDisposers.delete(nodeId)
    for (const dispose of disposers) dispose()
  }

  async load(): Promise<void> {
    return this.runTokenMutation(async () => {
      const table = readNodesTable(await this.config.get())
      this.nodeTokenIndex.clear()
      if (table === undefined) return
      for (const [nodeId, digest] of Object.entries(table)) this.nodeTokenIndex.set(nodeId, digest)
    })
  }

  has(nodeId: string): boolean { return this.nodeTokenIndex.has(nodeId) }
  digestOf(nodeId: string): string | undefined { return this.nodeTokenIndex.get(nodeId) }
  nodeIds(): IterableIterator<string> { return this.nodeTokenIndex.keys() }

  assertIssuableNodeId(nodeId: string): void {
    this.guard.check()
    if (nodeId === 'local') {
      throw new HelmxError('cannot_issue_local', 'local is a built-in node and does not need an access token', 400, { nodeId })
    }
    if (!isValidNodeId(nodeId)) {
      throw new HelmxError(
        'validation_error',
        'nodeId must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/ (must start with an alphanumeric character, may contain . _ -, max length 128)',
        400,
        { nodeId },
      )
    }
  }

  private async commitDigest(nodeId: string, digest: string): Promise<void> {
    await this.mutateNodeEntry(nodes => ({ ...(nodes ?? {}), [nodeId]: digest }))
    this.nodeTokenIndex.set(nodeId, digest)
    this.releaseTokenRedactions(nodeId)
  }

  async bindDigest(nodeId: string, digest: string, afterChange: () => void): Promise<boolean> {
    this.assertIssuableNodeId(nodeId)
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new HelmxError('validation_error', 'Invalid node token digest', 400)
    return this.runTokenMutation(async () => {
      this.guard.check()
      if (this.nodeTokenIndex.get(nodeId) === digest) return false
      await this.commitDigest(nodeId, digest)
      afterChange()
      return true
    })
  }

  async issueToken<T>(nodeId: string, afterCommit: (issued: { token: string; createdAt: number }) => T): Promise<T> {
    this.assertIssuableNodeId(nodeId)
    return this.runTokenMutation(async () => {
      this.guard.check()
      const secret = randomBytes(24).toString('base64url')
      const token = `${nodeId}:${secret}`
      await this.commitDigest(nodeId, sha256Hex(token))
      this.tokenRedactionDisposers.set(nodeId, [
        this.options.addRedaction(token),
        this.options.addRedaction(secret),
      ])
      return afterCommit({ token, createdAt: Date.now() })
    })
  }

  async removeToken(
    nodeId: string,
    hooks: { readonly beforeRelease: () => void; readonly afterRelease: () => void },
  ): Promise<void> {
    this.guard.check()
    if (nodeId === 'local') {
      throw new HelmxError('cannot_remove_local_node', 'local is a built-in node and cannot be removed', 400, { nodeId })
    }
    return this.runTokenMutation(async () => {
      this.guard.check()
      if (!this.nodeTokenIndex.has(nodeId)) {
        throw new HelmxError('not_found', `node not found: ${nodeId}`, 404, { nodeId })
      }
      await this.mutateNodeEntry((nodes) => {
        if (nodes === undefined || !Object.hasOwn(nodes, nodeId)) {
          throw new HelmxError('not_found', `node not found: ${nodeId}`, 404, { nodeId })
        }
        const next = { ...nodes }
        delete next[nodeId]
        return next
      })
      this.nodeTokenIndex.delete(nodeId)
      hooks.beforeRelease()
      this.releaseTokenRedactions(nodeId)
      hooks.afterRelease()
    })
  }

  async dispose(): Promise<void> {
    await this.tokenMutationQueue
    for (const nodeId of [...this.tokenRedactionDisposers.keys()]) this.releaseTokenRedactions(nodeId)
  }
}
