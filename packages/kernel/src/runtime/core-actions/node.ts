/**
 * `core:nodes` commands shared by `core:nodes.*` actions and `/api/nodes*` JSON routes.
 */
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { NodeForwardService } from '@helmx/envfabric'
import {
  HelmxError,
  NODE_CORE_OPERATIONS,
  isAbsoluteTargetPath,
  isStrictSemver,
  pathRulesForShape,
  stripSemverVPrefix,
  targetPathShape,
  type NodeForwardSession,
} from '@helmx/protocol'
import { pickDefined } from '../../shared/json.js'
import type { ProfileReader } from '../../platform-ports.js'
import { ValidationError, requireHttpUrl } from '../../shared/request-validation.js'
import type { ConversationService } from '../conversation-service.js'
import type { NodeManager } from '../node-manager.js'
import { normalizePathForTarget, targetPlatformForNode } from '../target-platform.js'
import { isStrictlyInsideRoot } from '../tools/target-path.js'
import type { CoreOperationCommands } from './index.js'

export type NodeCommandsDeps = {
  readonly nodes: Pick<
    NodeManager,
    'envFabric' | 'listNodes' | 'getHubAccess' | 'listNodeDirectories' | 'checkNodeUpgrade' | 'upgradeNode' | 'retryNodeAutoUpgrade' | 'removeNode'
  >
  readonly nodeForward: Pick<NodeForwardService, 'list' | 'get' | 'stop'>
  readonly conversations: Pick<ConversationService, 'getConversation'>
  readonly profiles: Pick<ProfileReader, 'get'>
}

export class ForwardSessionNotFoundError extends HelmxError {
  constructor(readonly forwardId: string) {
    super('not_found', `forwarding session not found or already stopped: ${forwardId}`, 404)
  }
}

const isTildePath = (path: string): boolean => path === '~' || path.startsWith('~/') || path.startsWith('~\\')

function stripNonRootTrailingSep(path: string, shape: 'posix' | 'win32'): string {
  if (shape === 'posix') return path === '/' ? '/' : path.replace(/\/+$/, '') || '/'
  if (path === '\\') return '\\'
  if (/^[A-Za-z]:[\\/]?$/.test(path)) return `${path[0]!.toUpperCase()}:\\`
  if (/^\\\\[^\\/]+\\[^\\/]+[\\/]?$/.test(path)) return `${path.replace(/[\\/]+$/, '')}\\`
  return path.replace(/[\\/]+$/, '') || '\\'
}

function isEqualOrInsideRoot(target: string, root: string, shape: 'posix' | 'win32'): boolean {
  const rules = pathRulesForShape(shape)
  const normTarget = stripNonRootTrailingSep(rules.normalize(target), shape)
  const normRoot = stripNonRootTrailingSep(rules.normalize(root), shape)
  if ((shape === 'win32' ? normTarget.toLowerCase() : normTarget) === (shape === 'win32' ? normRoot.toLowerCase() : normRoot)) {
    return true
  }
  return isStrictlyInsideRoot(normTarget, normRoot, shape)
}

function failOutside(message: string, details: Record<string, unknown>): never {
  throw new HelmxError('path_outside_workspace', message, 403, details)
}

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
    failOutside(
      `cannot verify restrictToCwd for profile '${conv.profileId}' of conversation ${conversationId}: ${error instanceof Error ? error.message : String(error)}`,
      { conversationId, profileId: conv.profileId },
    )
  }
  if (!restricted) return

  const convNodeId = conv.nodeId ?? 'local'
  if (targetNodeId !== convNodeId) {
    failOutside(
      `path_outside_workspace: target node '${targetNodeId}' differs from conversation node '${convNodeId}'; this conversation is restricted to its working directory (Profile.restrictToCwd)`,
      { nodeId: targetNodeId, conversationNodeId: convNodeId },
    )
  }

  const platformInfo = targetPlatformForNode(deps.nodes.envFabric, targetNodeId)
  const platform = platformInfo.known ? platformInfo.platform : undefined
  const normCwd = normalizePathForTarget(conv.cwd, platformInfo)
  if (!normCwd.ok) failOutside(normCwd.reason, { nodeId: targetNodeId, cwd: conv.cwd })
  const shape = platform ?? targetPathShape(normCwd.path) ?? 'posix'
  const rules = pathRulesForShape(shape)
  const normalizedCwd = stripNonRootTrailingSep(rules.normalize(normCwd.path), shape)

  const ctx = signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
  const env = deps.nodes.envFabric.envFor(targetNodeId, normalizedCwd)
  if (targetNodeId !== 'local' && !deps.nodes.envFabric.isOnline(targetNodeId)) {
    throw new HelmxError('node_offline', `node ${targetNodeId} is offline or unreachable; cannot browse directories (never falls back to local)`, 409, {
      nodeId: targetNodeId,
    })
  }

  let normalizedTarget: string
  if (requestedPath === undefined || isTildePath(requestedPath)) {
    const resolved = await env.absolutePath(requestedPath ?? '~', ctx)
    if (!resolved.ok || !isAbsoluteTargetPath(resolved.value)) {
      failOutside(`path_outside_workspace: cannot verify directory '${requestedPath ?? '~'}' inside conversation cwd (${normalizedCwd})`, {
        nodeId: targetNodeId,
        path: requestedPath ?? '~',
        cwd: normalizedCwd,
      })
    }
    const targetShape = platform ?? targetPathShape(resolved.value) ?? shape
    normalizedTarget = stripNonRootTrailingSep(pathRulesForShape(targetShape).normalize(resolved.value), targetShape)
  } else {
    if (requestedPath.includes('\u0000') || requestedPath.trim() === '') {
      throw new HelmxError('validation_error', 'path must be a non-empty string without NUL bytes', 400, { nodeId: targetNodeId, path: requestedPath })
    }
    if (!isAbsoluteTargetPath(requestedPath)) {
      throw new HelmxError('validation_error', `path must be an absolute path or '~' (got '${requestedPath}')`, 400, { nodeId: targetNodeId, path: requestedPath })
    }
    const normReq = normalizePathForTarget(requestedPath, platformInfo)
    if (!normReq.ok) {
      throw new HelmxError('validation_error', normReq.reason, 400, { nodeId: targetNodeId, path: requestedPath, pathCode: normReq.code })
    }
    normalizedTarget = stripNonRootTrailingSep(rules.normalize(normReq.path), shape)
  }

  if (!isEqualOrInsideRoot(normalizedTarget, normalizedCwd, shape)) {
    failOutside(
      `path_outside_workspace: '${requestedPath ?? normalizedTarget}' resolves to ${normalizedTarget}, outside the conversation cwd (${normalizedCwd}); this conversation is restricted to its working directory (Profile.restrictToCwd)`,
      { nodeId: targetNodeId, path: normalizedTarget, cwd: normalizedCwd },
    )
  }

  const canonCwdRes = await env.canonicalPath(normalizedCwd, ctx)
  if (!canonCwdRes.ok) failOutside(`path_outside_workspace: cannot canonicalize conversation cwd (${normalizedCwd})`, { nodeId: targetNodeId, cwd: normalizedCwd })
  const canonCwd = stripNonRootTrailingSep(rules.normalize(canonCwdRes.value), shape)

  let probe = normalizedTarget
  for (let depth = 0; depth < 64; depth += 1) {
    const canonTargetRes = await env.canonicalPath(probe, ctx)
    if (canonTargetRes.ok) {
      const canonTarget = stripNonRootTrailingSep(rules.normalize(canonTargetRes.value), shape)
      if (!isEqualOrInsideRoot(canonTarget, canonCwd, shape)) {
        failOutside(
          `path_outside_workspace: '${requestedPath ?? normalizedTarget}' canonically resolves to ${canonTarget}, outside conversation cwd (${canonCwd})`,
          { nodeId: targetNodeId, path: normalizedTarget, canonicalPath: canonTarget, cwd: canonCwd },
        )
      }
      break
    }
    if (canonTargetRes.error.code !== 'not_found' && canonTargetRes.error.code !== 'not_directory') {
      failOutside(`path_outside_workspace: cannot verify canonical containment for '${requestedPath ?? normalizedTarget}': ${canonTargetRes.error.message}`, {
        nodeId: targetNodeId,
        path: normalizedTarget,
      })
    }
    const parent = stripNonRootTrailingSep(rules.dirname(probe), shape)
    if (parent === probe) break
    probe = parent
  }
}

function requireStrictSemverField(raw: string): string {
  if (raw.trim() === '') throw new ValidationError('targetVersion must be a non-empty version (omit to upgrade to latest)')
  if (!isStrictSemver(stripSemverVPrefix(raw))) {
    throw new ValidationError('targetVersion must be strict SemVer (optional single v prefix, e.g. 1.2.3 or v1.2.3)')
  }
  return raw
}

function requireForwardSession(deps: NodeCommandsDeps, id: string): NodeForwardSession {
  const session = deps.nodeForward.get(id)
  if (!session) throw new ForwardSessionNotFoundError(id)
  return session
}

export function createNodeCommands(deps: NodeCommandsDeps): CoreOperationCommands<typeof NODE_CORE_OPERATIONS> {
  const { nodes } = deps
  return {
    'nodes.list': () => nodes.listNodes(),
    'nodes.endpoints': () => nodes.getHubAccess(),
    'nodes.dirs': async (input, caller) => {
      const nodeId = input.id as string
      const path = typeof input.path === 'string' ? input.path : undefined
      if (caller.nodeDirsCwdScope && caller.conversationId !== undefined) {
        await assertNodesDirsCwdScope(deps, caller.conversationId, nodeId, path, caller.signal)
      }
      return nodes.listNodeDirectories(
        nodeId,
        pickDefined({ path, includeFiles: input.includeFiles === true ? true : undefined, signal: caller.signal }),
      )
    },
    'nodes.upgrade_check': (input, caller) => {
      const nodeId =
        (typeof input.id === 'string' ? input.id : undefined) ??
        (caller.conversationId !== undefined ? deps.conversations.getConversation(caller.conversationId).nodeId ?? 'local' : undefined)
      if (!nodeId) throw new ValidationError('id is required when no conversation context is present')
      const registryUrl = input.registryUrl !== undefined ? requireHttpUrl(input.registryUrl, 'registryUrl') : undefined
      return nodes.checkNodeUpgrade(nodeId, registryUrl !== undefined ? { registryUrl } : {})
    },
    'nodes.forwards': () => deps.nodeForward.list(),
    'nodes.forward_inspect': (input) => requireForwardSession(deps, input.id as string),
    'nodes.remove': async (input) => {
      await nodes.removeNode(input.id as string)
      return { ok: true }
    },
    'nodes.upgrade': (input) =>
      nodes.upgradeNode(
        input.id as string,
        pickDefined({
          targetVersion: input.targetVersion !== undefined ? requireStrictSemverField(input.targetVersion as string) : undefined,
          registryUrl: input.registryUrl !== undefined ? requireHttpUrl(input.registryUrl, 'registryUrl') : undefined,
          force: input.force as boolean | undefined,
        }),
      ),
    'nodes.auto_upgrade_retry': (input) => ({ ok: true, autoUpgrade: nodes.retryNodeAutoUpgrade(input.id as string) }),
    'nodes.forward_stop': async (input) => {
      const id = input.id as string
      requireForwardSession(deps, id)
      await deps.nodeForward.stop(id)
      return { ok: true }
    },
  }
}
