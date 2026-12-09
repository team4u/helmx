/**
 * `core:nodes` commands: node listing, Hub endpoints, directory browsing, remote upgrade, and TCP
 * port-forwarding session management — the one execution behind `core:nodes.*` actions and the `/api/nodes*`
 * JSON routes (`nodes.issue`, the forward event stream and `/api/env/exec` stay HTTP-only).
 */
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import {
  HelmxError,
  NODE_CORE_OPERATIONS,
  isAbsoluteTargetPath,
  pathRulesForShape,
  targetPathShape,
  type NodeForwardSession,
} from '@helmx/protocol'
import { ValidationError, requireHttpUrl } from '../../shared/request-validation.js'
import type { ProfileReader } from '../../platform-ports.js'
import type { NodeForwardService } from '@helmx/envfabric'
import type { ConversationService } from '../conversation-service.js'
import type { NodeManager } from '../node-manager.js'
import { normalizePathForTarget, targetPlatformForNode } from '../target-platform.js'
import { isStrictlyInsideRoot } from '../tools/target-path.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { registerCoreActionsFromOperations, type CoreOperationCommands } from './from-operations.js'
import { requireStrictSemverField, type CoreActionRegistrar } from './shared.js'

export type NodeCommandsDeps = {
  readonly nodes: Pick<
    NodeManager,
    | 'envFabric'
    | 'listNodes'
    | 'getHubAccess'
    | 'listNodeDirectories'
    | 'checkNodeUpgrade'
    | 'upgradeNode'
    | 'retryNodeAutoUpgrade'
    | 'removeNode'
  >
  readonly nodeForward: Pick<NodeForwardService, 'list' | 'get' | 'stop'>
  readonly conversations: Pick<ConversationService, 'getConversation'>
  readonly profiles: Pick<ProfileReader, 'get'>
}

function isTildePath(path: string): boolean {
  return path === '~' || path.startsWith('~/') || path.startsWith('~\\')
}

function stripNonRootTrailingSep(path: string, shape: 'posix' | 'win32'): string {
  if (shape === 'posix') {
    if (path === '/') return '/'
    const trimmed = path.replace(/\/+$/, '')
    return trimmed === '' ? '/' : trimmed
  }
  if (path === '\\') return '\\'
  if (/^[A-Za-z]:[\\/]?$/.test(path)) {
    return `${path[0]!.toUpperCase()}:\\`
  }
  if (/^\\\\[^\\/]+\\[^\\/]+[\\/]?$/.test(path)) {
    return `${path.replace(/[\\/]+$/, '')}\\`
  }
  const trimmed = path.replace(/[\\/]+$/, '')
  return trimmed === '' ? '\\' : trimmed
}

function isEqualOrInsideRoot(target: string, root: string, shape: 'posix' | 'win32'): boolean {
  const rules = pathRulesForShape(shape)
  const normTarget = stripNonRootTrailingSep(rules.normalize(target), shape)
  const normRoot = stripNonRootTrailingSep(rules.normalize(root), shape)
  const cmpTarget = shape === 'win32' ? normTarget.toLowerCase() : normTarget
  const cmpRoot = shape === 'win32' ? normRoot.toLowerCase() : normRoot
  if (cmpTarget === cmpRoot) return true
  return isStrictlyInsideRoot(normTarget, normRoot, shape)
}

/**
 * Enforce `Profile.restrictToCwd` on `nodes.dirs` for session-bound callers (`caller.nodeDirsCwdScope`): same
 * node + lexical and canonical `cwd` containment; human HTTP/CLI calls and unrestricted conversations bypass it.
 */
async function assertNodesDirsCwdScope(
  deps: NodeCommandsDeps,
  conversationId: number,
  targetNodeId: string,
  requestedPath: string | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  const conv = deps.conversations.getConversation(conversationId)
  let restricted = false
  try {
    restricted = (await deps.profiles.get(conv.profileId))?.restrictToCwd === true
  } catch (error) {
    throw new HelmxError(
      'path_outside_workspace',
      `cannot verify restrictToCwd for profile '${conv.profileId}' of conversation ${conversationId}: ${error instanceof Error ? error.message : String(error)}`,
      403,
      { conversationId, profileId: conv.profileId },
    )
  }
  if (!restricted) return

  const convNodeId = conv.nodeId ?? 'local'
  if (targetNodeId !== convNodeId) {
    throw new HelmxError(
      'path_outside_workspace',
      `path_outside_workspace: target node '${targetNodeId}' differs from conversation node '${convNodeId}'; this conversation is restricted to its working directory (Profile.restrictToCwd)`,
      403,
      { nodeId: targetNodeId, conversationNodeId: convNodeId },
    )
  }

  const platformInfo = targetPlatformForNode(deps.nodes.envFabric, targetNodeId)
  const platform = platformInfo.known ? platformInfo.platform : undefined
  const normCwd = normalizePathForTarget(conv.cwd, platformInfo)
  if (!normCwd.ok) {
    throw new HelmxError('path_outside_workspace', normCwd.reason, 403, { nodeId: targetNodeId, cwd: conv.cwd })
  }
  const shape = platform ?? targetPathShape(normCwd.path) ?? 'posix'
  const rules = pathRulesForShape(shape)
  const normalizedCwd = stripNonRootTrailingSep(rules.normalize(normCwd.path), shape)

  const ctx = signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
  const env = deps.nodes.envFabric.envFor(targetNodeId, normalizedCwd)

  // Fail fast if a remote node is offline before probing `~` or canonical paths.
  if (targetNodeId !== 'local' && !deps.nodes.envFabric.isOnline(targetNodeId)) {
    throw new HelmxError(
      'node_offline',
      `node ${targetNodeId} is offline or unreachable; cannot browse directories (never falls back to local)`,
      409,
      { nodeId: targetNodeId },
    )
  }

  let normalizedTarget: string
  if (requestedPath === undefined || isTildePath(requestedPath)) {
    const resolved = await env.absolutePath(requestedPath ?? '~', ctx)
    if (!resolved.ok || !isAbsoluteTargetPath(resolved.value)) {
      throw new HelmxError(
        'path_outside_workspace',
        `path_outside_workspace: cannot verify directory '${requestedPath ?? '~'}' inside conversation cwd (${normalizedCwd})`,
        403,
        { nodeId: targetNodeId, path: requestedPath ?? '~', cwd: normalizedCwd },
      )
    }
    const targetShape = platform ?? targetPathShape(resolved.value) ?? shape
    normalizedTarget = stripNonRootTrailingSep(pathRulesForShape(targetShape).normalize(resolved.value), targetShape)
  } else {
    if (requestedPath.includes('\u0000') || requestedPath.trim() === '') {
      throw new HelmxError('validation_error', 'path must be a non-empty string without NUL bytes', 400, {
        nodeId: targetNodeId,
        path: requestedPath,
      })
    }
    if (!isAbsoluteTargetPath(requestedPath)) {
      throw new HelmxError(
        'validation_error',
        `path must be an absolute path or '~' (got '${requestedPath}')`,
        400,
        { nodeId: targetNodeId, path: requestedPath },
      )
    }
    const normReq = normalizePathForTarget(requestedPath, platformInfo)
    if (!normReq.ok) {
      throw new HelmxError('validation_error', normReq.reason, 400, {
        nodeId: targetNodeId,
        path: requestedPath,
        pathCode: normReq.code,
      })
    }
    normalizedTarget = stripNonRootTrailingSep(rules.normalize(normReq.path), shape)
  }

  // 1. Lexical containment check (blocks escapes before canonical IO).
  if (!isEqualOrInsideRoot(normalizedTarget, normalizedCwd, shape)) {
    throw new HelmxError(
      'path_outside_workspace',
      `path_outside_workspace: '${requestedPath ?? normalizedTarget}' resolves to ${normalizedTarget}, outside the conversation cwd (${normalizedCwd}); this conversation is restricted to its working directory (Profile.restrictToCwd)`,
      403,
      { nodeId: targetNodeId, path: normalizedTarget, cwd: normalizedCwd },
    )
  }

  // 2. Canonical containment check (blocks symlinked subdirectories pointing outside cwd).
  const canonCwdRes = await env.canonicalPath(normalizedCwd, ctx)
  if (!canonCwdRes.ok) {
    throw new HelmxError(
      'path_outside_workspace',
      `path_outside_workspace: cannot canonicalize conversation cwd (${normalizedCwd})`,
      403,
      { nodeId: targetNodeId, cwd: normalizedCwd },
    )
  }
  const canonCwd = stripNonRootTrailingSep(rules.normalize(canonCwdRes.value), shape)

  let probe = normalizedTarget
  for (let depth = 0; depth < 64; depth += 1) {
    const canonTargetRes = await env.canonicalPath(probe, ctx)
    if (canonTargetRes.ok) {
      const canonTarget = stripNonRootTrailingSep(rules.normalize(canonTargetRes.value), shape)
      if (!isEqualOrInsideRoot(canonTarget, canonCwd, shape)) {
        throw new HelmxError(
          'path_outside_workspace',
          `path_outside_workspace: '${requestedPath ?? normalizedTarget}' canonically resolves to ${canonTarget}, outside conversation cwd (${canonCwd})`,
          403,
          { nodeId: targetNodeId, path: normalizedTarget, canonicalPath: canonTarget, cwd: canonCwd },
        )
      }
      break
    }
    if (canonTargetRes.error.code !== 'not_found' && canonTargetRes.error.code !== 'not_directory') {
      throw new HelmxError(
        'path_outside_workspace',
        `path_outside_workspace: cannot verify canonical containment for '${requestedPath ?? normalizedTarget}': ${canonTargetRes.error.message}`,
        403,
        { nodeId: targetNodeId, path: normalizedTarget },
      )
    }
    const parent = stripNonRootTrailingSep(rules.dirname(probe), shape)
    if (parent === probe) break
    probe = parent
  }
}

export function createNodeCommands(deps: NodeCommandsDeps): CoreOperationCommands<typeof NODE_CORE_OPERATIONS> {
  const { nodes } = deps
  return {
    'nodes.list': () => nodes.listNodes(),

    'nodes.endpoints': () => nodes.getHubAccess(),

    'nodes.dirs': async (input, caller) => {
      const nodeId = input.id as string
      const requestedPath = typeof input.path === 'string' ? input.path : undefined
      if (caller.nodeDirsCwdScope && caller.conversationId !== undefined) {
        await assertNodesDirsCwdScope(deps, caller.conversationId, nodeId, requestedPath, caller.signal)
      }
      return nodes.listNodeDirectories(nodeId, {
        ...(requestedPath !== undefined ? { path: requestedPath } : {}),
        ...(input.includeFiles === true ? { includeFiles: true } : {}),
        ...(caller.signal !== undefined ? { signal: caller.signal } : {}),
      })
    },

    'nodes.upgrade_check': (input, caller) => {
      const nodeId =
        (typeof input.id === 'string' ? input.id : undefined) ?? (caller.conversationId !== undefined
          ? deps.conversations.getConversation(caller.conversationId).nodeId ?? 'local'
          : undefined)
      if (nodeId === undefined) {
        throw new ValidationError('id is required when no conversation context is present')
      }
      const registryUrl =
        input.registryUrl !== undefined ? requireHttpUrl(input.registryUrl, 'registryUrl') : undefined
      return nodes.checkNodeUpgrade(nodeId, registryUrl !== undefined ? { registryUrl } : {})
    },

    'nodes.forwards': () => deps.nodeForward.list(),

    'nodes.forward_inspect': (input) => requireForwardSession(deps, input.id as string),

    'nodes.remove': async (input) => {
      await nodes.removeNode(input.id as string)
      return { ok: true }
    },

    'nodes.upgrade': async (input) => {
      const opts: { targetVersion?: string; registryUrl?: string; force?: boolean } = {}
      if (input.targetVersion !== undefined) {
        opts.targetVersion = requireStrictSemverField(input.targetVersion as string)
      }
      if (input.registryUrl !== undefined) {
        opts.registryUrl = requireHttpUrl(input.registryUrl, 'registryUrl')
      }
      if (input.force !== undefined) opts.force = input.force as boolean
      return nodes.upgradeNode(input.id as string, opts)
    },

    'nodes.auto_upgrade_retry': (input) => {
      return { ok: true, autoUpgrade: nodes.retryNodeAutoUpgrade(input.id as string) }
    },

    'nodes.forward_stop': async (input) => {
      const id = input.id as string
      requireForwardSession(deps, id)
      await deps.nodeForward.stop(id)
      return { ok: true }
    },
  }
}

/** Missing (or already stopped) forward session; the HTTP routes answer it with their historical id-free 404 body. */
export class ForwardSessionNotFoundError extends HelmxError {
  constructor(readonly forwardId: string) {
    super('not_found', `forwarding session not found or already stopped: ${forwardId}`, 404)
  }
}

function requireForwardSession(deps: NodeCommandsDeps, id: string): NodeForwardSession {
  const session = deps.nodeForward.get(id)
  if (session === undefined) {
    throw new ForwardSessionNotFoundError(id)
  }
  return session
}

export function registerNodeCoreActions(runtime: CoreActionsRuntimeHost, pluginHost: CoreActionRegistrar): void {
  registerCoreActionsFromOperations(pluginHost, NODE_CORE_OPERATIONS, createNodeCommands(runtime))
}
