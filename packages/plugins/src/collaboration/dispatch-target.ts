import { posix, win32 } from 'node:path'
import {
  DEFAULT_PROFILE_ID, FORK_CWD_RESOLVER_CAPABILITY_ID, HelmxError, isConversationArchived, assertProfileId, deriveConversationTitle, pickDefinedFields,
  type ConversationInit, type ConversationSummary, type ForkCwdResolverCapability, type HelmxPluginContext, type Profile,
} from '@helmx/protocol'
import {
  CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, WORKTREE_PLUGIN_ID,
  type AcquireWorktreeResult, type ConversationSpawnGuardCapability,
} from '../contracts.js'
import { assertProfileActive } from '../shared-helpers.js'
import { hiddenMembership, scopeProvider, type CollaborationScope } from './contracts.js'
import { keyOf, type Dispatch } from './dispatch-ledger.js'
import type { DispatchInput } from './dispatch-actions.js'
import { topLevel } from './member.js'

export const scopeChanged = () => new HelmxError('dispatch_scope_changed', 'Scope changed during dispatch. Review the target and start a new request.', 409)

export function assertActive(conversation: ConversationSummary) {
  if (isConversationArchived(conversation)) throw new HelmxError('conversation_archived', `Restore conversation #${conversation.id} before dispatching`, 409)
}

export function assertFreshPeer(peer: ConversationSummary) {
  if (peer.ownedBy !== 'human' || peer.forkedFrom || peer.lastEntryId || peer.completionSeq || peer.pendingAskCount || peer.status !== 'idle') {
    throw new HelmxError('dispatch_target_changed', 'The reserved conversation is no longer fresh. Review it before dispatching.', 409)
  }
}

export function projectDefaults(scope: CollaborationScope, workspaceId?: string) {
  const id = workspaceId ?? scope.defaultWorkspaceId
  const workspace = scope.workspaces.find(w => w.id === id)
  return keyOf(scope.defaultProfileId ?? DEFAULT_PROFILE_ID, id, workspace?.nodeId, workspace?.cwd)
}

// A retry keeps its reserved peer, even if the project has since chosen a main.
export function selectTarget(
  ctx: HelmxPluginContext, input: DispatchInput, previous: Dispatch | undefined,
  provider: ReturnType<typeof scopeProvider>, origin: CollaborationScope | undefined,
) {
  const requested = input.targetScope
  const directory = provider?.impl
  if (requested && requested.pluginId !== provider?.pluginId) throw scopeChanged()
  const project = requested && directory?.get(requested.id)
  if (requested && project?.id !== requested.id) throw scopeChanged()
  const byProject = !!project && input.targetConversationId === undefined
  const selectMain = byProject && input.targetMode !== 'new' && !previous?.creation
  const main = selectMain ? project.mainConversationId : undefined
  if (project?.archived) throw new HelmxError('scope_archived', 'Restore the archived scope before dispatching', 409)
  if (input.targetMode === 'main' && main === undefined) {
    throw new HelmxError('dispatch_main_missing', 'Choose a project main or use targetMode new', 409)
  }
  const id = previous?.targetConversationId ?? input.targetConversationId ?? main
  const existing = id === undefined ? undefined : topLevel(ctx, id)
  const member = existing && directory?.resolve(existing.id)
  const destination = project ?? (input.targetConversationId === undefined ? origin : member)
  if (member?.archived) throw new HelmxError('scope_archived', 'Restore the archived scope before dispatching', 409)
  if (existing) {
    assertActive(existing)
    if (selectMain && existing.id !== main) throw scopeChanged()
    if (!directory && hiddenMembership(ctx, existing.id)) throw scopeChanged()
    if (member?.id !== destination?.id && !(previous?.creation?.bindingPending && !member)) throw scopeChanged()
  }
  const defaults = byProject && (!existing || previous?.creation) ? projectDefaults(project, input.workspaceId) : undefined
  if (previous?.creation && defaults !== previous.creation.projectDefaults) throw scopeChanged()
  function checkDestination(targetId?: number) {
    const current = requested ? directory?.get(requested.id) : destination
    if (destination && (current?.id !== destination.id || current.archived)) throw scopeChanged()
    if (current && defaults && projectDefaults(current, input.workspaceId) !== defaults) throw scopeChanged()
    if (selectMain && current?.mainConversationId !== main) throw scopeChanged()
    if (targetId !== undefined) {
      const actual = directory?.resolve(targetId)
      if (actual?.archived || actual?.id !== destination?.id || (!directory && hiddenMembership(ctx, targetId))) throw scopeChanged()
    }
  }
  return { existing, destination, defaults, checkDestination }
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
function inheritedLocation(ctx: HelmxPluginContext, source: ConversationSummary, profile: Profile, input: DispatchInput) {
  const nodeId = source.nodeId ?? 'local'
  if (input.cwd !== undefined || profile.id !== source.profileId || (input.nodeId ?? profile.nodeId ?? nodeId) !== nodeId) return
  if (profile.cwd !== undefined && (profile.nodeId ?? nodeId) === nodeId) return
  for (const { impl } of ctx.consume<ForkCwdResolverCapability>(FORK_CWD_RESOLVER_CAPABILITY_ID)) {
    const cwd = impl.resolveForkCwd({ sourceConversationId: source.id, nodeId, cwd: source.cwd })
    if (cwd !== undefined) return { nodeId, cwd }
  }
}

export async function resolvePeer(
  ctx: HelmxPluginContext, scope: CollaborationScope | undefined, source: ConversationSummary, input: DispatchInput,
  existing: ConversationSummary | undefined, create: (init: ConversationInit) => Promise<ConversationSummary>, signal?: AbortSignal,
) {
  const explicit = input.nodeId !== undefined || input.cwd !== undefined
  const workspaceId = existing || explicit ? undefined : input.workspaceId ?? scope?.defaultWorkspaceId
  const workspace = scope?.workspaces.find(w => w.id === workspaceId)
  if (workspaceId !== undefined && !workspace) throw new HelmxError('validation_error', `Unknown scope workspace ${workspaceId}`, 400)
  const projectCreation = !!input.targetScope && !existing
  if (projectCreation && (explicit || input.profileId !== undefined)) {
    throw new HelmxError('validation_error', 'Project dispatch uses its configured profile and workspace. Select a project workspace with workspaceId.', 400)
  }
  const profileId = existing?.profileId ?? input.profileId ?? scope?.defaultProfileId ?? (projectCreation ? DEFAULT_PROFILE_ID : source.profileId)
  assertProfileId(profileId)
  const { host } = ctx
  const profile = await host.profiles.get(profileId)
  if (!profile) throw new HelmxError('not_found', `Profile ${profileId} not found`, 404)
  assertProfileActive(host, profile)
  const parent = profileId === source.profileId ? profile : await host.profiles.get(source.profileId)
  if (!parent) throw new HelmxError('not_found', `Profile ${source.profileId} not found`, 404)
  assertProfileActive(host, parent)
  if (input.isolation === 'worktree') {
    if (parent.restrictToCwd || profile.restrictToCwd) throw new HelmxError('path_outside_workspace', 'restrictToCwd prohibits a separate worktree', 403)
    host.prepareAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {})
  }
  const init = {
    ownedBy: 'human' as const, profileId, title: input.title?.trim() || deriveConversationTitle(input.text),
    ...pickDefinedFields(input, 'model'),
  }
  // resolveSpawnTarget inherits the sender's cwd. A project without a workspace uses
  // the same defaults as a fresh top-level conversation, never the sender's checkout.
  const projectNode = profile.nodeId ?? 'local'
  if (projectCreation && !workspace && !profile.cwd) {
    assertOnline(ctx, projectNode)
    if (projectNode !== 'local') throw new HelmxError('validation_error', 'Configure a project workspace or profile cwd for the remote node', 400)
    if (parent.restrictToCwd) throw new HelmxError('path_outside_workspace', 'A restricted sender requires a verifiable project directory', 403)
    signal?.throwIfAborted()
    return create({ ...init, nodeId: projectNode })
  }
  const location = existing ?? workspace ?? (projectCreation ? { nodeId: projectNode, cwd: profile.cwd } : inheritedLocation(ctx, source, profile, input))
  const { nodeId, sourceCwd: cwd } = await host.resolveSpawnTarget({
    parentConversationId: source.id, profileId,
    requestNodeId: location ? location.nodeId ?? 'local' : input.nodeId, requestCwd: location?.cwd ?? input.cwd,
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
  return create({ ...init, nodeId, cwd })
}

export async function isolatePeer(ctx: HelmxPluginContext, peer: ConversationSummary, signal?: AbortSignal) {
  const tree = await ctx.host.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {}, { conversationId: peer.id, signal }) as AcquireWorktreeResult
  const target = ctx.host.getConversation(peer.id)
  if (tree.nodeId !== (peer.nodeId ?? 'local') || (target.nodeId ?? 'local') !== tree.nodeId || !contains(tree.path, target.cwd)) {
    throw new HelmxError('worktree_mismatch', `Conversation #${peer.id} is not bound to the expected worktree`, 409)
  }
  return { target, worktreeId: tree.worktreeId }
}
