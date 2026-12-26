/**
 * Per-node terminal probe cache, runtime context cache, and monotonic invalidation epoch guard.
 */
import { HelmxError } from '@helmx/protocol'
import type { NodeTmuxCapabilities } from './contracts.js'
import { getAdapter, type MultiplexerAdapter, type NodeTerminalRuntimeContext } from './multiplexer-adapter.js'
import { makeUnavailableCapabilities } from './tmux-commands.js'

export interface OnlineBackend {
  capabilities: NodeTmuxCapabilities
  runtimeContext: NodeTerminalRuntimeContext
  adapter: MultiplexerAdapter
  probeEpoch: number
}

/** One shared probe per node. Existing pipes retain their control dialect while a
 * refresh is pending, but new processes must always use the current ready snapshot. */
export class NodeProbe {
  epoch = 0
  ready?: OnlineBackend
  invalid?: NodeTmuxCapabilities
  #control?: Pick<NodeTmuxCapabilities, 'supportsSubscription' | 'supportsSendKeysHexUtf8'> & { adapter: MultiplexerAdapter }

  constructor(readonly nodeId: string, private readonly refresh: () => Promise<OnlineBackend>) {}

  get control() {
    if (!this.#control) throw new HelmxError('terminal_probe_stale', `No control pipe was initialized on node '${this.nodeId}'`, 409, { nodeId: this.nodeId })
    return this.#control
  }

  async ensureReady(): Promise<void> {
    if (!this.ready) await this.refresh()
  }

  // Re-read after the await. A node change can invalidate even a cache hit.
  get backend(): OnlineBackend {
    if (this.ready) return this.ready
    if (this.invalid) throw buildNodeBackendUnavailableError(this.nodeId, this.invalid)
    throw new HelmxError('terminal_probe_stale', `Terminal backend context on node '${this.nodeId}' was invalidated before execution`, 409, { nodeId: this.nodeId })
  }

  accept(capabilities: NodeTmuxCapabilities, runtimeContext: NodeTerminalRuntimeContext): void {
    const adapter = getAdapter(runtimeContext.platform)
    const { supportsSubscription, supportsSendKeysHexUtf8 } = capabilities
    this.#control = { adapter, supportsSubscription, supportsSendKeysHexUtf8 }
    this.ready = { adapter, capabilities, runtimeContext, probeEpoch: this.epoch }
    this.invalid = undefined
  }

  invalidate(invalid?: NodeTmuxCapabilities): void {
    this.epoch += 1
    this.ready = undefined
    this.invalid = invalid
  }

  assertEpochFresh(probeEpoch: number, phase: string, stopped: boolean, isNodeOnline: boolean): void {
    if (!stopped && this.epoch === probeEpoch) return
    const { nodeId, invalid } = this
    if (!isNodeOnline) throw new HelmxError('node_offline', `Compute node '${nodeId}' went offline before ${phase}`, 409, { nodeId })
    if (invalid !== undefined) {
      throw buildNodeBackendUnavailableError(nodeId, invalid, `Terminal backend context on node '${nodeId}' became unavailable before ${phase}`)
    }
    throw new HelmxError('terminal_probe_stale', `Terminal backend context on node '${nodeId}' was invalidated before ${phase}`, 409, { nodeId })
  }
}

export function makeStaleProbeCapabilities(nodeId: string, platform: string | undefined, probedAt: number): NodeTmuxCapabilities {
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

export function buildNodeBackendUnavailableError(nodeId: string, capabilities: NodeTmuxCapabilities, fallbackMessage?: string): HelmxError {
  const fallbackCode = capabilities.backend === 'psmux' ? 'terminal_psmux_unavailable' : 'terminal_tmux_unavailable'
  const errorCode = capabilities.errorCode ?? fallbackCode
  const defaultMessage = fallbackMessage ?? (capabilities.backend === 'psmux' ? `psmux is unavailable on Windows node '${nodeId}'` : `tmux (>= 3.0) is unavailable on node '${nodeId}'`)
  return new HelmxError(errorCode, capabilities.errorMessage ?? defaultMessage, errorCode === 'terminal_platform_unsupported' ? 400 : 409, { nodeId, capabilities })
}
