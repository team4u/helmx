/**
 * `Profile.restrictToCwd` boundary for agent-supplied filesystem paths.
 *
 * Enforces cross-node + lexical + canonical containment inside the caller conversation's
 * `(conversation.nodeId, conversation.cwd)` BEFORE any filesystem IO. Unrestricted profiles
 * (including default `notes` and `assistant`) pass freely; remote canonicalization goes through
 * `executionEnv` so local `fs.realpath` never runs on remote paths.
 */
import {
  HelmxError,
  normalizeTargetPath,
  type HelmxHostApi,
} from '@helmx/protocol'
import { getConversationOrUndefined } from '../shared-helpers.js'
import {
  isCrossOsPathInsideRoot,
  resolveCanonicalPathBestEffort,
  resolveVaultPathShape,
  stripNonRootTrailingSeparator,
} from './sources.js'

export type ConversationCwdGuardHost = Pick<
  HelmxHostApi,
  'getConversation' | 'profiles' | 'nodeIpc' | 'executionEnv'
>

export async function assertConversationCwdGuard(
  host: ConversationCwdGuardHost,
  targetNodeId: string,
  targetPath: string,
  conversationId: number | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (conversationId === undefined) return
  const conv = getConversationOrUndefined(host, conversationId)
  if (conv === undefined) {
    throw new HelmxError(
      'path_outside_workspace',
      `path_outside_workspace: unable to verify workspace boundary for conversation ${conversationId}`,
      403,
      { nodeId: targetNodeId, path: targetPath, conversationId },
    )
  }
  const profile = await host.profiles.get(conv.profileId)
  if (profile?.restrictToCwd !== true) return

  const convNodeId = conv.nodeId?.trim() || 'local'
  if (targetNodeId !== convNodeId) {
    throw new HelmxError(
      'path_outside_workspace',
      `path_outside_workspace: conversation ${conversationId} is restricted to node '${convNodeId}' and cannot access node '${targetNodeId}' path '${targetPath}' (Profile.restrictToCwd)`,
      403,
      { nodeId: targetNodeId, expectedNodeId: convNodeId, path: targetPath },
    )
  }

  const rawCwd = conv.cwd?.trim()
  const shape = resolveVaultPathShape(
    convNodeId,
    rawCwd ?? targetPath,
    host.nodeIpc.nodePlatform?.(convNodeId),
  )
  const normCwdRes =
    rawCwd !== undefined && rawCwd !== '' ? normalizeTargetPath(rawCwd, shape) : { ok: false as const, reason: 'empty cwd' }
  const normTargetRes = normalizeTargetPath(targetPath, shape)
  if (!normCwdRes.ok || !normTargetRes.ok) {
    throw new HelmxError(
      'path_outside_workspace',
      `path_outside_workspace: conversation ${conversationId} has no valid working directory on node '${convNodeId}' (Profile.restrictToCwd)`,
      403,
      { nodeId: targetNodeId, path: targetPath },
    )
  }

  const normCwd = stripNonRootTrailingSeparator(normCwdRes.path, shape)
  const normTarget = stripNonRootTrailingSeparator(normTargetRes.path, shape)
  if (!isCrossOsPathInsideRoot(normCwd, normTarget, shape)) {
    throw new HelmxError(
      'path_outside_workspace',
      `path_outside_workspace: '${targetPath}' resolves outside conversation cwd '${normCwd}' on node '${convNodeId}' (Profile.restrictToCwd)`,
      403,
      { nodeId: targetNodeId, path: targetPath, cwd: normCwd },
    )
  }

  // Canonical containment verification (symlink escape protection) without ever running local fs.realpath on remote paths!
  if (convNodeId === 'local') {
    const [realCwd, realTarget] = await Promise.all([
      resolveCanonicalPathBestEffort(normCwd),
      resolveCanonicalPathBestEffort(normTarget),
    ])
    if (!isCrossOsPathInsideRoot(realCwd, realTarget, shape)) {
      throw new HelmxError(
        'path_outside_workspace',
        `path_outside_workspace: '${targetPath}' resolves via symlink to '${realTarget}' outside conversation cwd '${realCwd}' (Profile.restrictToCwd)`,
        403,
        { nodeId: targetNodeId, path: targetPath, cwd: realCwd },
      )
    }
  } else if (host.nodeIpc.isOnline(convNodeId)) {
    const env = host.executionEnv(convNodeId, normCwd)
    const { BACKGROUND_CONTEXT, withAbortSignal } = await import('@earendil-works/chord/context')
    const execCtx =
      signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
    const [cwdCanon, targetCanon] = await Promise.all([
      env.canonicalPath(normCwd, execCtx),
      env.canonicalPath(normTarget, execCtx),
    ])
    if (cwdCanon.ok && targetCanon.ok) {
      const effShape = resolveVaultPathShape(
        convNodeId,
        cwdCanon.value,
        host.nodeIpc.nodePlatform?.(convNodeId),
      )
      if (!isCrossOsPathInsideRoot(cwdCanon.value, targetCanon.value, effShape)) {
        throw new HelmxError(
          'path_outside_workspace',
          `path_outside_workspace: '${targetPath}' resolves via symlink to '${targetCanon.value}' outside conversation cwd '${cwdCanon.value}' on node '${convNodeId}' (Profile.restrictToCwd)`,
          403,
          { nodeId: targetNodeId, path: targetPath, cwd: cwdCanon.value },
        )
      }
    }
  }
}
