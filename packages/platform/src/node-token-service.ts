/**
 * NodeTokenService (`@helmx/platform`): BYOM node credential table behind the node control plane. Issues
 * `nodeId:secret` join tokens, persists only `sha256(token)` under `config.json.nodes` (nodeId -> hex digest)
 * and answers the EnvFabric fail-closed authenticator with those digests. Satisfies the kernel's
 * `NodeCredentialPort` structurally (the port lives on the kernel consumer side).
 *
 * Persistence invariant: every mutation serializes through one promise chain and applies a node-level change
 * (add / rotate / remove of ONE nodeId) to the latest on-disk table inside the config file lock BEFORE
 * committing memory, swapping redactions, or running the caller's commit hooks, so a failed write leaves
 * memory, listeners, redactions and active connections untouched — and a concurrent writer (another instance,
 * the CLI, an external edit) never has its `nodes` entries or root keys overwritten by a stale local snapshot.
 * The host writability guard is consulted at entry, on the queue turn, when the locked write starts and — as the
 * final-commit check — through `beforeRename` right before the rename flips the temp file into place (after every
 * write await, before every retry): a veto there commits nothing (no generation bump, no hook, no memory change).
 * The in-memory index is a boot-time mirror of the table plus this instance's own committed changes; it is
 * deliberately not synchronized live across instances (one Hub owns a data directory).
 *
 * The plaintext token exists only inside `issueToken`: it is returned once to the caller (connect guide) and
 * registered for outbound redaction through the host port until rotation / removal / disposal; it is never
 * written to disk. Account tokens (`config.json.auth`) are a different credential domain and never touch this table.
 */
import { createHash, randomBytes } from 'node:crypto'
import { HelmxError, isValidNodeId } from '@helmx/protocol'
import { WriteGuard, type PlatformWriteOptions } from './write-guard.js'

/**
 * Minimal `config.json` access the node token table needs: `get()` for the boot-time load and `updateBy` for an
 * in-lock read-modify-write. `@helmx/env-io` `JsonConfigFile` bound to `<dataDir>/config.json` satisfies it:
 * the mutate callback runs synchronously against the freshest on-disk state under the file lock, and a callback
 * that throws (corrupt table, unknown node) rejects without writing or advancing the generation. `beforeRename`
 * is mandatory here: it is the final-commit guard the service relies on (synchronous, right before the rename).
 */
export interface NodeTokenConfigPort {
  get(): Promise<Record<string, unknown>>
  updateBy(
    mutate: (current: Record<string, unknown>) => Record<string, unknown>,
    options: { beforeRename: () => void },
  ): Promise<Record<string, unknown>>
}

export interface NodeTokenServiceOptions {
  /** Registers a plaintext secret for the host's global outbound redaction; returns its disposer. */
  readonly addRedaction: (secret: string) => () => void
}

function sha256hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Validate and read `config.nodes` (nodeId -> sha256(token)); `undefined` when the key is absent. Every read
 * path (boot load and in-lock mutations) shares this check so a corrupted table always fails explicitly.
 */
function readNodesTable(config: Record<string, unknown>): Record<string, string> | undefined {
  const nodes = config['nodes']
  if (nodes === undefined) return undefined
  if (typeof nodes !== 'object' || nodes === null || Array.isArray(nodes)) {
    throw new HelmxError('config_corrupt', 'config.json.nodes must be an object (nodeId -> sha256(token))', 500)
  }
  // Prototype-less so a hand-written `__proto__` key stays an own entry (never silently dropped by the setter).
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
  /** Node token index registered in config.json (nodeId -> sha256(token)); boot-time mirror plus own commits. */
  private readonly nodeTokenIndex = new Map<string, string>()
  /** Serializes token-table mutations so concurrent issue/remove calls never clobber disk snapshots. */
  private tokenMutationQueue: Promise<void> = Promise.resolve()
  /** Disposers for plaintext token redaction entries registered per nodeId. */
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
    this.tokenMutationQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /**
   * Apply one node-level change to the latest on-disk table inside the config file lock. `WriteGuard.run` checks
   * the live guard as the locked write starts; the authoritative final-commit check is `beforeRename`, invoked
   * by the env-io mechanism synchronously right before the rename (after the temp write / fsync / chmod / close
   * awaits and before every transient-lock retry), so a host that turned closed/fatal at any point while the
   * mutation waited for the lock or for the temp write never lands it. Only `nodes[nodeId]` is touched: every
   * other node digest and every other config root key are preserved as read under the lock, never recomputed
   * from the local mirror.
   */
  private mutateNodeEntry(
    apply: (nodes: Record<string, string> | undefined) => Record<string, string>,
  ): Promise<void> {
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

  /** Load config.json nodes token table (nodeId -> sha256(token)); throws explicitly if corrupted. */
  async load(): Promise<void> {
    return this.runTokenMutation(async () => {
      const config = await this.config.get()
      const table = readNodesTable(config)
      this.nodeTokenIndex.clear()
      if (table === undefined) return
      for (const [nodeId, digest] of Object.entries(table)) this.nodeTokenIndex.set(nodeId, digest)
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
    this.guard.check()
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
   * Issue or rotate a node token atomically: persists the new digest for this one node first, then commits
   * memory digest + redaction disposers, then invokes `afterCommit` within the serialized lock.
   */
  async issueToken<T>(
    nodeId: string,
    afterCommit: (issued: { token: string; createdAt: number }) => T,
  ): Promise<T> {
    this.assertIssuableNodeId(nodeId)
    return this.runTokenMutation(async () => {
      this.guard.check()
      const secret = randomBytes(24).toString('base64url')
      const token = `${nodeId}:${secret}`
      const digest = sha256hex(token)
      await this.mutateNodeEntry((nodes) => ({ ...(nodes ?? {}), [nodeId]: digest }))
      this.nodeTokenIndex.set(nodeId, digest)
      this.releaseTokenRedactions(nodeId)
      // Outbound secret redaction for plaintext token (never written to disk, injected into model context, or logged).
      this.tokenRedactionDisposers.set(nodeId, [
        this.options.addRedaction(token),
        this.options.addRedaction(secret),
      ])
      return afterCommit({ token, createdAt: Date.now() })
    })
  }

  /**
   * Remove a node token atomically: persists removal before mutating memory, invoking removal
   * listeners (`beforeRelease`), releasing redactions, and severing active connections (`afterRelease`).
   * The removal is decided against the latest on-disk table under the lock: a node another writer already
   * removed is `404 not_found` with nothing written and no hook run.
   */
  async removeToken(
    nodeId: string,
    hooks: {
      readonly beforeRelease: () => void
      readonly afterRelease: () => void
    },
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

  /** Drain in-flight token mutations and release all plaintext redaction disposers. */
  async dispose(): Promise<void> {
    await this.tokenMutationQueue
    for (const nodeId of [...this.tokenRedactionDisposers.keys()]) {
      this.releaseTokenRedactions(nodeId)
    }
  }
}
