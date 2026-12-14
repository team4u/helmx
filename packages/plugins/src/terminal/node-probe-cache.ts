/**
 * Per-node terminal probe cache, runtime context cache, and monotonic invalidation epoch guard.
 *
 * Isolates concurrent `probeNode` / `reconcile` / `create` / `restart` flows against stale overwrites
 * when a refresh, `node.changed` event, or `stop()` advances the node's probe epoch.
 */
import { HelmxError } from '@helmx/protocol'
import type { NodeTmuxCapabilities } from './contracts.js'
import type { NodeTerminalRuntimeContext } from './multiplexer-adapter.js'
import { makeUnavailableCapabilities } from './tmux-commands.js'

export interface ReadyNodeProbeSnapshot {
  capabilities: NodeTmuxCapabilities
  runtimeContext: NodeTerminalRuntimeContext
  probeEpoch: number
}

export class NodeProbeCache {
  readonly #capabilities = new Map<string, NodeTmuxCapabilities>()
  /** Process-local runtime context per node (never persisted to docs or exposed in DTOs). */
  readonly #runtimeContexts = new Map<string, NodeTerminalRuntimeContext>()
  /** Monotonic invalidation epoch per node guarding async probes/reconcile against stale overwrites. */
  readonly #epochs = new Map<string, number>()
  /** Latest non-ready probe result recorded at the current epoch for honest diagnostics on superseded calls. */
  readonly #lastInvalid = new Map<string, { epoch: number; capabilities: NodeTmuxCapabilities }>()

  epochOf(nodeId: string): number {
    return this.#epochs.get(nodeId) ?? 0
  }

  getCapabilities(nodeId: string): NodeTmuxCapabilities | undefined {
    return this.#capabilities.get(nodeId)
  }

  getRuntimeContext(nodeId: string): NodeTerminalRuntimeContext | undefined {
    return this.#runtimeContexts.get(nodeId)
  }

  /** Returns the latest non-ready capabilities only if they belong to the current epoch. */
  getLatestInvalid(nodeId: string): NodeTmuxCapabilities | undefined {
    const entry = this.#lastInvalid.get(nodeId)
    if (entry === undefined || entry.epoch !== this.epochOf(nodeId)) return undefined
    return entry.capabilities
  }

  isFresh(nodeId: string, probeEpoch: number, stopped: boolean): boolean {
    return !stopped && this.epochOf(nodeId) === probeEpoch
  }

  syncReady(
    nodeId: string,
    capabilities: NodeTmuxCapabilities,
    runtimeContext: NodeTerminalRuntimeContext,
  ): void {
    this.#capabilities.set(nodeId, capabilities)
    this.#runtimeContexts.set(nodeId, runtimeContext)
    this.#lastInvalid.delete(nodeId)
  }

  invalidate(nodeId: string, invalidCapabilities?: NodeTmuxCapabilities): number {
    const nextEpoch = this.epochOf(nodeId) + 1
    this.#epochs.set(nodeId, nextEpoch)
    this.#capabilities.delete(nodeId)
    this.#runtimeContexts.delete(nodeId)
    if (invalidCapabilities !== undefined) {
      this.#lastInvalid.set(nodeId, { epoch: nextEpoch, capabilities: invalidCapabilities })
    } else {
      this.#lastInvalid.delete(nodeId)
    }
    return nextEpoch
  }

  /** Advance every known node's epoch and drop all cached probe state (used on manager `stop()`). */
  invalidateAll(): void {
    for (const nodeId of new Set([
      ...this.#epochs.keys(),
      ...this.#capabilities.keys(),
      ...this.#runtimeContexts.keys(),
    ])) {
      this.#epochs.set(nodeId, this.epochOf(nodeId) + 1)
    }
    this.#capabilities.clear()
    this.#runtimeContexts.clear()
    this.#lastInvalid.clear()
  }

  assertEpochFresh(
    nodeId: string,
    probeEpoch: number,
    phase: string,
    state: { stopped: boolean; isNodeOnline: boolean },
  ): void {
    if (this.isFresh(nodeId, probeEpoch, state.stopped)) return
    if (!state.isNodeOnline) {
      throw new HelmxError(
        'node_offline',
        `Compute node '${nodeId}' went offline before ${phase}`,
        409,
        { nodeId },
      )
    }
    const latestInvalid = this.getLatestInvalid(nodeId)
    if (latestInvalid !== undefined) {
      throw buildNodeBackendUnavailableError(
        nodeId,
        latestInvalid,
        `Terminal backend context on node '${nodeId}' became unavailable before ${phase}`,
      )
    }
    throw new HelmxError(
      'terminal_probe_stale',
      `Terminal backend context on node '${nodeId}' was invalidated before ${phase}`,
      409,
      { nodeId },
    )
  }
}

export function makeStaleProbeCapabilities(
  nodeId: string,
  platform: string | undefined,
  probedAt: number,
): NodeTmuxCapabilities {
  return makeUnavailableCapabilities({
    platform: platform ?? 'linux',
    backend: platform === 'win32' ? 'psmux' : 'tmux',
    status: 'error',
    supported: true,
    installedBinaries: {},
    probedAt,
    errorCode: 'terminal_probe_stale',
    errorMessage: `Probe for node '${nodeId}' was superseded by a newer refresh or node state change`,
  })
}

export function buildNodeBackendUnavailableError(
  nodeId: string,
  capabilities: NodeTmuxCapabilities,
  fallbackMessage?: string,
): HelmxError {
  const fallbackCode =
    capabilities.backend === 'psmux' ? 'terminal_psmux_unavailable' : 'terminal_tmux_unavailable'
  const errorCode = capabilities.errorCode ?? fallbackCode
  const status = errorCode === 'terminal_platform_unsupported' ? 400 : 409
  const defaultMessage =
    fallbackMessage ??
    (capabilities.backend === 'psmux'
      ? `psmux is unavailable on Windows node '${nodeId}'`
      : `tmux (>= 3.0) is unavailable on node '${nodeId}'`)
  return new HelmxError(errorCode, capabilities.errorMessage ?? defaultMessage, status, {
    nodeId,
    capabilities,
  })
}
