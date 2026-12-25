import { posix, win32 } from 'node:path'
import {
  FORK_CWD_RESOLVER_CAPABILITY_ID, HelmxError, assertProfileId, deriveConversationTitle,
  type ConversationInit, type ConversationSummary, type ForkCwdResolverCapability, type HelmxPluginContext, type Profile,
} from '@helmx/protocol'
import {
  CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, WORKTREE_PLUGIN_ID,
  type AcquireWorktreeResult, type ConversationSpawnGuardCapability,
} from '../contracts.js'
import type { Project } from './contracts.js'
import type { DispatchInput } from './dispatch-actions.js'
import type { ProjectStore } from './ports.js'
import { assertProjectProfileActive } from './store-fields.js'

export function member(ctx: HelmxPluginContext, store: ProjectStore, projectId: string, conversationId: number) {
  const conversation = ctx.host.getConversation(conversationId)
  if (conversation.parentConversationId !== undefined || store.membership(conversationId)?.projectId !== projectId) {
    throw new HelmxError('conversation_scope_violation', `Conversation #${conversationId} must be a top-level member of project ${projectId}`, 403)
  }
  return conversation
}

export function assertCanDispatch(ctx: HelmxPluginContext, sourceId: number) {
  for (const guard of ctx.consume<ConversationSpawnGuardCapability>(CONVERSATION_SPAWN_GUARD_CAPABILITY_ID)) {
    guard.impl.assertCanSpawn(sourceId)
  }
}

export function assertAvailable(target: ConversationSummary, rejectBusy: boolean) {
  if (target.pendingAskCount > 0 || target.status === 'blocked') throw new HelmxError('ask_pending', `Conversation #${target.id} is awaiting an answer`, 409)
  if (rejectBusy && target.status === 'working') throw new HelmxError('conversation_busy', `Conversation #${target.id} is busy`, 409)
}

export function assertOnline(ctx: HelmxPluginContext, nodeId: string) {
  if (!ctx.host.nodeIpc.isOnline(nodeId)) throw new HelmxError('node_offline', `Node ${nodeId} is offline`, 409, { nodeId })
}

function contains(root: string, cwd: string) {
  const paths = root.startsWith('/') ? posix : win32
  const rel = paths.relative(root, cwd)
  return !paths.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${paths.sep}`)
}

// When a same-node Profile has no cwd, the host would inherit even a temporary worktree.
function inheritedLocation(ctx: HelmxPluginContext, source: ConversationSummary, profile: Profile) {
  const nodeId = source.nodeId ?? 'local'
  if (profile.id !== source.profileId || profile.cwd !== undefined || (profile.nodeId ?? nodeId) !== nodeId) return
  for (const { impl } of ctx.consume<ForkCwdResolverCapability>(FORK_CWD_RESOLVER_CAPABILITY_ID)) {
    const cwd = impl.resolveForkCwd({ sourceConversationId: source.id, nodeId, cwd: source.cwd })
    if (cwd !== undefined) return { nodeId, cwd }
  }
}

export async function resolvePeer(
  ctx: HelmxPluginContext, project: Project, source: ConversationSummary, input: DispatchInput,
  existing: ConversationSummary | undefined, create: (init: ConversationInit) => Promise<ConversationSummary>, signal?: AbortSignal,
) {
  if (input.targetConversationId !== undefined && (input.title !== undefined || input.workspaceId !== undefined || input.profileId !== undefined)) {
    throw new HelmxError('validation_error', 'title, workspaceId and profileId apply only when creating a conversation', 400)
  }
  const workspaceId = existing ? undefined : input.workspaceId ?? project.defaultWorkspaceId
  const workspace = project.resources.find(resource => resource.id === workspaceId)
  if (workspaceId !== undefined && workspace?.kind !== 'workspace') throw new HelmxError('validation_error', `Unknown project workspace ${workspaceId}`, 400)
  const profileId = existing?.profileId ?? input.profileId ?? project.defaultProfileId ?? source.profileId
  assertProfileId(profileId)
  const { host } = ctx
  const profile = await host.profiles.get(profileId)
  if (!profile) throw new HelmxError('not_found', `Profile ${profileId} not found`, 404)
  assertProjectProfileActive(host, profile)
  const parent = profileId === source.profileId ? profile : await host.profiles.get(source.profileId)
  if (!parent) throw new HelmxError('not_found', `Profile ${source.profileId} not found`, 404)
  if (input.isolation === 'worktree') {
    if (parent.restrictToCwd || profile.restrictToCwd) throw new HelmxError('path_outside_workspace', 'restrictToCwd prohibits a separate worktree', 403)
    host.prepareAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {})
  }
  const location = existing ?? (workspace?.kind === 'workspace' ? workspace : inheritedLocation(ctx, source, profile))
  const { nodeId, sourceCwd: cwd } = await host.resolveSpawnTarget({
    parentConversationId: source.id, profileId,
    ...(location ? { requestNodeId: location.nodeId ?? 'local', requestCwd: location.cwd } : {}),
  })
  assertOnline(ctx, nodeId)
  const canonical = (rootPath: string) => host.scopedFs({ nodeId, rootPath }).canonicalRoot(signal)
  const realCwd = await canonical(cwd)
  // The host checks the lexical scope. An in-tree symlink may still resolve outside it.
  if (parent.restrictToCwd && ((source.nodeId ?? 'local') !== nodeId || !contains(await canonical(source.cwd), realCwd))) {
    throw new HelmxError('path_outside_workspace', `Target is outside conversation #${source.id}'s working directory`, 403)
  }
  if (existing) {
    assertAvailable(existing, input.whenBusy === 'reject' || input.isolation === 'worktree')
    return existing
  }
  signal?.throwIfAborted()
  return create({ ownedBy: 'human', profileId, nodeId, cwd, title: input.title?.trim() || deriveConversationTitle(input.text) })
}

export async function isolatePeer(ctx: HelmxPluginContext, peer: ConversationSummary, signal?: AbortSignal) {
  const tree = await ctx.host.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {}, { conversationId: peer.id, signal }) as AcquireWorktreeResult
  const target = ctx.host.getConversation(peer.id)
  if (tree.nodeId !== (peer.nodeId ?? 'local') || (target.nodeId ?? 'local') !== tree.nodeId || !contains(tree.path, target.cwd)) {
    throw new HelmxError('worktree_mismatch', `Conversation #${peer.id} is not bound to the expected worktree`, 409)
  }
  return { target, worktreeId: tree.worktreeId }
}
