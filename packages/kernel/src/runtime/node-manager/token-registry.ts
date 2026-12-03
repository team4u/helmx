/**
 * Serialized BYOM node token table (`config.json.nodes`) and outbound plaintext redaction registry.
 *
 * Persistence invariant (B2): all token mutations serialize through a single promise chain and
 * persist the candidate snapshot via `configSvc.update({ nodes })` BEFORE committing to memory,
 * updating redactions, firing listeners, or evicting active connections.
 */
import { randomBytes } from 'node:crypto'
import { HelmxError, isValidNodeId } from '@helmx/protocol'
import { sha256hex } from '@helmx/envfabric'
import type { SecretStash } from '../../services/index.js'
import type { ConfigStorePort } from '../../platform-ports.js'

export interface NodeTokenRegistryDeps {
  readonly configSvc: ConfigStorePort
  readonly stash: SecretStash
  readonly assertWritable: () => void
}

export class NodeTokenRegistry {
  /** Node token index registered in config.json (nodeId -> sha256(token)). */
  private readonly nodeTokenIndex = new Map<string, string>()
  /** Serializes token-table mutations so concurrent issue/remove calls never clobber disk snapshots. */
  private tokenMutationQueue: Promise<void> = Promise.resolve()
  /** Disposers for plaintext token redaction entries registered per nodeId. */
  private readonly tokenRedactionDisposers = new Map<string, Array<() => void>>()
  private readonly configSvc: ConfigStorePort
  private readonly stash: SecretStash
  private readonly assertWritable: () => void

  constructor(deps: NodeTokenRegistryDeps) {
    this.configSvc = deps.configSvc
    this.stash = deps.stash
    this.assertWritable = deps.assertWritable
  }

  private runTokenMutation<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tokenMutationQueue.then(fn, fn)
    this.tokenMutationQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /** Persist a candidate token table snapshot to config.json.nodes. */
  private async persistNodeTokens(table: ReadonlyMap<string, string>): Promise<void> {
    const nodes: Record<string, string> = {}
    for (const [nodeId, digest] of table) nodes[nodeId] = digest
    await this.configSvc.update({ nodes })
  }

  private releaseTokenRedactions(nodeId: string): void {
    const disposers = this.tokenRedactionDisposers.get(nodeId)
    if (disposers === undefined) return
    this.tokenRedactionDisposers.delete(nodeId)
    for (const dispose of disposers) dispose()
  }

  /** Load config.json nodes token table (nodeId -> sha256(token)); throws explicitly if corrupted. */
  async load(): Promise<void> {
    return this.runTokenMutation(async () => {
      const config = await this.configSvc.get()
      const nodes = config['nodes']
      this.nodeTokenIndex.clear()
      if (nodes === undefined) return
      if (typeof nodes !== 'object' || nodes === null || Array.isArray(nodes)) {
        throw new HelmxError('config_corrupt', 'config.json.nodes must be an object (nodeId -> sha256(token))', 500)
      }
      for (const [nodeId, digest] of Object.entries(nodes as Record<string, unknown>)) {
        if (typeof digest !== 'string' || digest === '') {
          throw new HelmxError('config_corrupt', `config.json.nodes['${nodeId}'] must be a non-empty digest string`, 500)
        }
        this.nodeTokenIndex.set(nodeId, digest)
      }
    })
  }

  has(nodeId: string): boolean {
    return this.nodeTokenIndex.has(nodeId)
  }

  /** Read token digest directly (consumed by EnvFabric fail-closed authentication; nodeId -> sha256(token)). */
  digestOf(nodeId: string): string | undefined {
    return this.nodeTokenIndex.get(nodeId)
  }

  nodeIds(): IterableIterator<string> {
    return this.nodeTokenIndex.keys()
  }

  /** Validate writability and nodeId constraints before issuing a token. */
  assertIssuableNodeId(nodeId: string): void {
    this.assertWritable()
    if (nodeId === 'local') {
      throw new HelmxError('cannot_issue_local', 'local is a built-in node and does not need an access token', 400, { nodeId })
    }
    if (!isValidNodeId(nodeId)) {
      throw new HelmxError(
        'validation_error',
        'nodeId must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/ ' +
          '(must start with an alphanumeric character, may contain . _ -, max length 128)',
        400,
        { nodeId },
      )
    }
  }

  /**
   * Issue or rotate a node token atomically: persists candidate snapshot first, then commits
   * memory digest + redaction disposers, then invokes `afterCommit` within the serialized lock.
   */
  async issueToken<T>(
    nodeId: string,
    afterCommit: (issued: { token: string; createdAt: number }) => T,
  ): Promise<T> {
    this.assertIssuableNodeId(nodeId)
    return this.runTokenMutation(async () => {
      this.assertWritable()
      const secret = randomBytes(24).toString('base64url')
      const token = `${nodeId}:${secret}`
      const digest = sha256hex(token)
      const candidate = new Map(this.nodeTokenIndex)
      candidate.set(nodeId, digest)
      await this.persistNodeTokens(candidate)
      this.nodeTokenIndex.set(nodeId, digest)
      this.releaseTokenRedactions(nodeId)
      // Outbound secret redaction for plaintext token (never written to DB, injected into model context, or logged).
      this.tokenRedactionDisposers.set(nodeId, [
        this.stash.addRedaction(token),
        this.stash.addRedaction(secret),
      ])
      return afterCommit({ token, createdAt: Date.now() })
    })
  }

  /**
   * Remove a node token atomically: persists removal before mutating memory, invoking removal
   * listeners (`beforeRelease`), releasing redactions, and severing active connections (`afterRelease`).
   */
  async removeToken(
    nodeId: string,
    hooks: {
      readonly beforeRelease: () => void
      readonly afterRelease: () => void
    },
  ): Promise<void> {
    this.assertWritable()
    if (nodeId === 'local') {
      throw new HelmxError('cannot_remove_local_node', 'local is a built-in node and cannot be removed', 400, { nodeId })
    }
    return this.runTokenMutation(async () => {
      this.assertWritable()
      if (!this.nodeTokenIndex.has(nodeId)) {
        throw new HelmxError('not_found', `node not found: ${nodeId}`, 404, { nodeId })
      }
      const candidate = new Map(this.nodeTokenIndex)
      candidate.delete(nodeId)
      await this.persistNodeTokens(candidate)
      this.nodeTokenIndex.delete(nodeId)
      hooks.beforeRelease()
      this.releaseTokenRedactions(nodeId)
      hooks.afterRelease()
    })
  }

  /** Drain in-flight token mutations and release all plaintext redaction disposers. */
  async dispose(): Promise<void> {
    await this.tokenMutationQueue
    for (const nodeId of [...this.tokenRedactionDisposers.keys()]) {
      this.releaseTokenRedactions(nodeId)
    }
  }
}
