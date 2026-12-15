import { HelmxError, type EnvExecRequest, type EnvExecResponse } from '@helmx/protocol'
import type { ExecutionTargetPort } from '../execution-ports.js'
import { normalizePathForTarget, targetPlatformForNode } from '../target-platform.js'
import type { HelmxToolDeps } from '../tool-deps.js'
import { isAbsoluteTargetPath, runShell } from '../tools.js'

export interface NodeRemoteExecDeps {
  readonly envFabric: ExecutionTargetPort
  readonly toolDeps: HelmxToolDeps
  readonly convOf: (conversationId: number) => { nodeId?: string; cwd: string }
}

export class NodeRemoteExec {
  private readonly activeExecCounts = new Map<string, number>()

  constructor(private readonly deps: NodeRemoteExecDeps) {}

  activeExecCount(nodeId: string): number { return this.activeExecCounts.get(nodeId) ?? 0 }

  async execEnv(
    req: EnvExecRequest, onChunk?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void, signal?: AbortSignal,
  ): Promise<EnvExecResponse> {
    if (typeof req.command !== 'string' && !Array.isArray(req.command)) {
      throw new HelmxError('validation_error', 'command must be a string or string array', 400)
    }
    const { nodeId, cwd } = this.resolveExecTarget(req)
    this.activeExecCounts.set(nodeId, (this.activeExecCounts.get(nodeId) ?? 0) + 1)
    try {
      const result = await runShell(this.deps.toolDeps, req.command as string, {
        ...(cwd !== undefined ? { cwd } : {}),
        nodeId, conversationId: req.conversationId,
        ...(req.env !== undefined ? { env: req.env } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        signal,
        ...(onChunk !== undefined ? { onOutputChunk: onChunk } : {}),
      })
      if (result.errorCode === 'node_draining') {
        throw new HelmxError('node_draining', result.output || `node ${nodeId} is draining (upgrade in progress); command rejected`, 503, { nodeId })
      }
      return { ok: result.ok, exitCode: result.exitCode, output: result.output, timedOut: result.timedOut }
    } finally {
      const remaining = (this.activeExecCounts.get(nodeId) ?? 1) - 1
      if (remaining <= 0) this.activeExecCounts.delete(nodeId)
      else this.activeExecCounts.set(nodeId, remaining)
    }
  }

  resolveExecTarget(req: { nodeId?: string; cwd?: string; conversationId?: number }): { nodeId: string; cwd: string | undefined } {
    let { nodeId, cwd } = req
    if (req.conversationId !== undefined) {
      const meta = this.deps.convOf(req.conversationId)
      nodeId ??= meta.nodeId ?? 'local'
      cwd ??= meta.cwd
    }
    nodeId ??= 'local'
    if (cwd === undefined && nodeId === 'local') cwd = this.deps.toolDeps.defaultCwd
    if (cwd !== undefined && (typeof cwd !== 'string' || !isAbsoluteTargetPath(cwd))) {
      throw new HelmxError('validation_error', `cwd must be an absolute path (starting with POSIX / or Windows drive/UNC; drive-relative and relative paths are rejected; got ${String(cwd)})`, 400, { cwd })
    }
    if (cwd !== undefined) {
      const norm = normalizePathForTarget(cwd, targetPlatformForNode(this.deps.envFabric, nodeId))
      if (!norm.ok) throw new HelmxError('validation_error', `cwd cannot be normalized for target node platform: ${norm.reason}`, 400, { cwd, pathCode: norm.code })
      cwd = norm.path
    }
    if (nodeId !== 'local' && cwd === undefined) {
      throw new HelmxError('validation_error', `executing on remote node ${nodeId} requires an explicit cwd or bound conversation (blind execution in node default directory is rejected)`, 400, { nodeId })
    }
    if (nodeId !== 'local' && !this.deps.envFabric.isOnline(nodeId)) {
      throw new HelmxError('node_offline', `node ${nodeId} is offline or unreachable; execution rejected (never falls back to local)`, 409, { nodeId })
    }
    return { nodeId, cwd }
  }
}
