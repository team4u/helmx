/**
 * Cross-node command execution target resolution, active exec tracking, and `runShell` dispatch.
 */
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
  /** In-flight `execEnv` counts per nodeId (backs busy checks for standalone remote execs). */
  private readonly activeExecCounts = new Map<string, number>()
  private readonly envFabric: ExecutionTargetPort
  private readonly toolDeps: HelmxToolDeps
  private readonly convOf: (conversationId: number) => { nodeId?: string; cwd: string }

  constructor(deps: NodeRemoteExecDeps) {
    this.envFabric = deps.envFabric
    this.toolDeps = deps.toolDeps
    this.convOf = deps.convOf
  }

  /** Number of in-flight `execEnv` calls targeting `nodeId` (read-only busy signal). */
  activeExecCount(nodeId: string): number {
    return this.activeExecCounts.get(nodeId) ?? 0
  }

  /**
   * Cross-node command execution (POST /api/env/exec): runs a command on target (nodeId, cwd).
   * Returns 409 node_offline if remote node is offline (never falls back to local); onChunk streams stdout/stderr
   * chunks (for NDJSON streaming mode); signal propagates cancellation (killing the remote process tree).
   */
  async execEnv(
    req: EnvExecRequest,
    onChunk?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void,
    signal?: AbortSignal,
  ): Promise<EnvExecResponse> {
    if (typeof req.command !== 'string' && !Array.isArray(req.command)) {
      throw new HelmxError('validation_error', 'command must be a string or string array', 400)
    }
    const { nodeId, cwd } = this.resolveExecTarget(req)
    this.activeExecCounts.set(nodeId, (this.activeExecCounts.get(nodeId) ?? 0) + 1)
    try {
      const result = await runShell(this.toolDeps, req.command as string, {
        ...(cwd !== undefined ? { cwd } : {}),
        nodeId,
        conversationId: req.conversationId,
        ...(req.env === undefined ? {} : { env: req.env }),
        ...(req.timeoutMs === undefined ? {} : { timeoutMs: req.timeoutMs }),
        signal,
        // Streaming mode: forward chunk callbacks (caller handles throttling); Hub-side aggregate cap matches
        // runShell's STREAM_AGGREGATE_LIMIT_BYTES (avoiding redundant 64 MiB buffering leaks—streaming clients
        // already receive all chunks, and terminal output only aggregates for diagnostics, throwing output_limit_exceeded
        // if exceeded without changing the frame protocol).
        ...(onChunk !== undefined ? { onOutputChunk: onChunk } : {}),
      })
      if (result.errorCode === 'node_draining') {
        throw new HelmxError(
          'node_draining',
          result.output !== '' ? result.output : `node ${nodeId} is draining (upgrade in progress); command rejected`,
          503,
          { nodeId },
        )
      }
      return {
        ok: result.ok,
        exitCode: result.exitCode,
        output: result.output,
        timedOut: result.timedOut,
      }
    } finally {
      const remaining = (this.activeExecCounts.get(nodeId) ?? 1) - 1
      if (remaining <= 0) this.activeExecCounts.delete(nodeId)
      else this.activeExecCounts.set(nodeId, remaining)
    }
  }

  /**
   * Target resolution: explicit nodeId/cwd > conversation binding (nodeId, cwd) > 'local'/Hub cwd.
   * Default arguments never accidentally execute on Hub: when conversationId is provided, inherit its remote binding.
   * cwd absoluteness follows target rules (POSIX / and Windows drive/UNC are valid), rejecting drive-relative paths
   * (C:relative) without wrongly using Hub's path.isAbsolute to reject Windows paths.
   * cwd is then normalized for the target node's platform (POSIX paths on a win32 target convert to Windows paths;
   * unknown platforms are left untouched without guessing; unmappable bare POSIX roots return validation_error with original cwd).
   */
  resolveExecTarget(req: { nodeId?: string; cwd?: string; conversationId?: number }): { nodeId: string; cwd: string | undefined } {
    let nodeId = req.nodeId
    let cwd = req.cwd
    if (req.conversationId !== undefined) {
      const meta = this.convOf(req.conversationId)
      if (nodeId === undefined) nodeId = meta.nodeId ?? 'local'
      if (cwd === undefined) cwd = meta.cwd
    }
    nodeId = nodeId ?? 'local'
    if (cwd === undefined) cwd = nodeId === 'local' ? this.toolDeps.defaultCwd : undefined
    if (cwd !== undefined && (typeof cwd !== 'string' || !isAbsoluteTargetPath(cwd))) {
      throw new HelmxError(
        'validation_error',
        `cwd must be an absolute path (starting with POSIX / or Windows drive/UNC; drive-relative and relative paths are rejected; got ${String(cwd)})`,
        400,
        { cwd },
      )
    }
    // Target-platform-aware cwd normalization (same primitive as runShell, avoiding duplicate rules):
    // local uses Hub host platform; remote uses registered platform (offline/unreported yields unknown platform and passes
    // through without guessing so the subsequent online check surfaces the real cause); on win32 targets, WSL / Git Bash
    // POSIX paths normalize to Windows paths, while unmappable bare POSIX roots fail with validation_error (preserving original cwd).
    const platformInfo = targetPlatformForNode(this.envFabric, nodeId)
    if (cwd !== undefined) {
      const cwdNorm = normalizePathForTarget(cwd, platformInfo)
      if (!cwdNorm.ok) {
        throw new HelmxError(
          'validation_error',
          `cwd cannot be normalized for target node platform: ${cwdNorm.reason}`,
          400,
          { cwd, pathCode: cwdNorm.code },
        )
      }
      cwd = cwdNorm.path
    }
    // Remote target with unset cwd: forbid blind execution (node daemon dataDir is not the user's intended workspace;
    // security invariant: default parameters must never silently run on Hub or an arbitrary directory).
    if (nodeId !== 'local' && cwd === undefined) {
      throw new HelmxError(
        'validation_error',
        `executing on remote node ${nodeId} requires an explicit cwd or bound conversation (blind execution in node default directory is rejected)`,
        400,
        { nodeId },
      )
    }
    if (nodeId !== 'local' && !this.envFabric.isOnline(nodeId)) {
      throw new HelmxError('node_offline', `node ${nodeId} is offline or unreachable; execution rejected (never falls back to local)`, 409, {
        nodeId,
      })
    }
    return { nodeId, cwd }
  }
}
