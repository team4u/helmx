import { posix, win32 } from 'node:path'
import {
  DEFAULT_PROFILE_ID, FORK_CWD_RESOLVER_CAPABILITY_ID, HelmxError, isConversationArchived, assertProfileId, deriveConversationTitle, pickDefinedFields,
  type ConversationInit, type ConversationSummary, type ForkCwdResolverCapability, type HelmxAgentReportOptions, type HelmxPluginContext, type Profile,
} from '@helmx/protocol'
import {
  CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, WORKTREE_ATTACHMENT_CAPABILITY_ID, WORKTREE_PLUGIN_ID,
  type AcquireWorktreeResult, type ConversationSpawnGuardCapability, type WorktreeAttachmentCapability,
} from '../contracts.js'
import { assertProfileActive } from '../shared-helpers.js'
import { conversationEnvironment, isAwaitingAnswer, matchesConversationEnvironment } from '../conversation-state.js'
import { isConsultation } from '../projects/visibility.js'
import { hiddenMembership, scopeProvider, type CollaborationScope } from './contracts.js'
import { keyOf, type Work, type WorkLedger } from './work-ledger.js'
import type { DispatchInput } from './dispatch-actions.js'
import { topLevel } from './member.js'

export const scopeChanged = () => new HelmxError('dispatch_scope_changed', 'Scope changed during dispatch. Review the target and start a new request.', 409)

export function assertActive(conversation: ConversationSummary) {
  if (isConsultation(conversation)) throw new HelmxError('consult_transient', 'A temporary consultation cannot own or receive ongoing work.', 409)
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

// A retry always keeps its reserved peer.
export function selectTarget(
  ctx: HelmxPluginContext, input: DispatchInput, previous: Work | undefined,
  provider: ReturnType<typeof scopeProvider>, origin: CollaborationScope | undefined,
) {
  const requested = input.targetScope
  const directory = provider?.impl
  if (requested && requested.pluginId !== provider?.pluginId) throw scopeChanged()
  const project = requested && directory?.get(requested.id)
  if (requested && project?.id !== requested.id) throw scopeChanged()
  if (project?.archived) throw new HelmxError('scope_archived', 'Restore the archived scope before dispatching', 409)
  const id = previous?.targetConversationId ?? input.targetConversationId
  const existing = id === undefined ? undefined : topLevel(ctx, id)
  const member = existing && directory?.resolve(existing.id)
  // An explicit source scope also pins the recipient unless a target project is named.
  const destination = project ?? (input.targetConversationId === undefined || input.expectedScope !== undefined ? origin : member)
  if (member?.archived) throw new HelmxError('scope_archived', 'Restore the archived scope before dispatching', 409)
  if (existing) {
    assertActive(existing)
    if (directory?.rootScopeId(existing.id) !== member?.id || (!directory && hiddenMembership(ctx, existing.id))) throw scopeChanged()
    if (member?.id !== destination?.id && !(previous?.creation?.bindingPending && !member)) throw scopeChanged()
  }
  const defaults = destination && !input.targetConversationId ? projectDefaults(destination, input.workspaceId) : undefined
  if (previous?.creation && defaults !== previous.creation.projectDefaults) throw scopeChanged()
  function checkDestination(targetId?: number) {
    const current = destination && directory?.get(destination.id)
    if (destination && (current?.id !== destination.id || current.archived)) throw scopeChanged()
    if (current && defaults && projectDefaults(current, input.workspaceId) !== defaults) throw scopeChanged()
    if (targetId !== undefined) {
      const actual = directory?.resolve(targetId)
      if (actual?.archived || directory?.rootScopeId(targetId) !== actual?.id || actual?.id !== destination?.id || (!directory && hiddenMembership(ctx, targetId))) throw scopeChanged()
    }
  }
  return { existing, destination, defaults, checkDestination }
}

const targetChanged = (id: number) => new HelmxError('dispatch_target_changed', `The environment of conversation #${id} changed. Review it before starting a new request.`, 409)

async function resolveWorktree(ctx: HelmxPluginContext, { id, nodeId = 'local', cwd }: ConversationSummary) {
  const provider = () => ctx.consume<WorktreeAttachmentCapability>(WORKTREE_ATTACHMENT_CAPABILITY_ID).find(p => p.pluginId === WORKTREE_PLUGIN_ID)?.impl
  const active = provider()
  const location = await active?.resolve(id, nodeId, cwd)
  if (!location) return
  const check = () => {
    if (provider() !== active || !location.isCurrent()) throw targetChanged(id)
  }
  check()
  return { origin: location.origin, check }
}

export async function environmentOf(ctx: HelmxPluginContext, c: ConversationSummary): Promise<Work['environment']> {
  // Detach removes the binding. Capture the original directory and repository before it disappears.
  const location = await resolveWorktree(ctx, c)
  return { ...conversationEnvironment(c), ...(location && { worktreeOrigin: location.origin }) }
}

function verifyTarget(task: Work, c: ConversationSummary, cwd: string) {
  const expected = task.environment
  if (task.targetConversationId !== c.id || !matchesConversationEnvironment(c, { ...expected, cwd })
    || (expected.model !== undefined && expected.model !== c.model)
    || (expected.thinkingLevel !== undefined && expected.thinkingLevel !== c.thinkingLevel)) throw targetChanged(c.id)
}

export function verifyDispatchEnvironment(task: Work, c: ConversationSummary) {
  verifyTarget(task, c, task.environment.cwd)
}

// Only follow-up notifications may cross an attach boundary. Pin the verified location
// through the synchronous commit hook, including the provider and its live binding.
export async function verifyEnvironment(ctx: HelmxPluginContext, task: Work, target: ConversationSummary) {
  const { id, cwd } = target
  const origin = task.environment.worktreeOrigin
  if (task.worktreeId || !origin) {
    verifyDispatchEnvironment(task, target)
    return (current: ConversationSummary) => verifyDispatchEnvironment(task, current)
  }
  verifyTarget(task, target, cwd)
  const location = await resolveWorktree(ctx, target)
  if (!location || location.origin.cwd !== origin.cwd || location.origin.repoRoot !== origin.repoRoot) throw targetChanged(id)
  return (current: ConversationSummary) => {
    verifyTarget(task, current, cwd)
    location.check()
  }
}

// Only a durable creation intent may attach a fresh peer. A previously bound
// target that later left the project must never be reclaimed by a retry.
export async function bindPeer(ctx: HelmxPluginContext, ledger: WorkLedger, task: Work) {
  const destination = task.scope ?? task.targetScope
  if (!task.creation?.bindingPending || !destination) return
  const provider = scopeProvider(ctx, destination.pluginId)?.impl
  const project = provider?.get(destination.id)
  if (!provider || !project || project.archived) throw scopeChanged()
  if (task.creation.projectDefaults && projectDefaults(project, task.creation.workspaceId) !== task.creation.projectDefaults) throw scopeChanged()
  const peer = topLevel(ctx, task.targetConversationId)
  assertActive(peer)
  verifyDispatchEnvironment(task, peer)
  const member = provider.resolve(peer.id)
  if (member && member.id !== destination.id) throw scopeChanged()
  assertFreshPeer(peer)
  if (!member) await provider.attach(destination.id, peer.id)
  if (scopeProvider(ctx, destination.pluginId)?.impl !== provider || provider.resolve(peer.id)?.id !== destination.id) throw scopeChanged()
  delete task.creation.bindingPending
  await ledger.save(task)
}

export function assertCanDispatch(ctx: HelmxPluginContext, sourceId: number, actor = sourceId) {
  for (const guard of ctx.consume<ConversationSpawnGuardCapability>(CONVERSATION_SPAWN_GUARD_CAPABILITY_ID)) {
    if (actor !== sourceId) guard.impl.assertCanSpawn(actor)
    guard.impl.assertCanSpawn(sourceId)
  }
}

export function assertAvailable(target: ConversationSummary, rejectBusy: boolean) {
  if (isAwaitingAnswer(target)) throw new HelmxError('ask_pending', `Conversation #${target.id} is awaiting an answer`, 409)
  if (rejectBusy && target.status === 'working') throw new HelmxError('conversation_busy', `Conversation #${target.id} is busy`, 409)
}

type PeerReport = Omit<HelmxAgentReportOptions, 'whenPendingAsk' | 'expectedStateSeq'> &
  Required<Pick<HelmxAgentReportOptions, 'whenBusy' | 'assertBeforeCommit'>>
type Recipient = Pick<ConversationSummary, 'id' | 'stateChangeSeq'>

// Bind the commit guard and the receipt lookup to the same recipient snapshot.
export function deliverToPeer(host: HelmxPluginContext['host'], target: Recipient, text: string, opts: PeerReport) {
  return host.deliverAgentReport(target.id, text, { ...opts, whenPendingAsk: 'reject', expectedStateSeq: target.stateChangeSeq })
}

export async function deliverWithReceipt(host: HelmxPluginContext['host'], target: Recipient, text: string, opts: PeerReport) {
  const { id } = target
  await deliverToPeer(host, target, text, opts)
  return host.getConversationSubmission(id, opts.requestId)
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
  existing: ConversationSummary | undefined, create: (init: ConversationInit) => Promise<ConversationSummary>, signal?: AbortSignal, actor = source.id,
) {
  const explicit = input.nodeId !== undefined || input.cwd !== undefined
  const workspaceId = existing || explicit ? undefined : input.workspaceId ?? scope?.defaultWorkspaceId
  const workspace = scope?.workspaces.find(w => w.id === workspaceId)
  if (workspaceId !== undefined && !workspace) throw new HelmxError('validation_error', `Unknown scope workspace ${workspaceId}`, 400)
  const projectCreation = !!scope && !existing
  const profileId = existing?.profileId ?? input.profileId ?? scope?.defaultProfileId ?? (projectCreation ? DEFAULT_PROFILE_ID : source.profileId)
  assertProfileId(profileId)
  const { host } = ctx
  async function activeProfile(id: string) {
    const profile = await host.profiles.get(id)
    if (!profile) throw new HelmxError('not_found', `Profile ${id} not found`, 404)
    assertProfileActive(host, profile)
    return profile
  }
  const profile = await activeProfile(profileId)
  const parent = profileId === source.profileId ? profile : await activeProfile(source.profileId)
  // Selecting a different business source cannot widen the caller's workspace.
  const restricted = parent.restrictToCwd ? [source] : []
  if (actor !== source.id) {
    const caller = topLevel(ctx, actor)
    const callerProfile = await activeProfile(caller.profileId)
    if (callerProfile.restrictToCwd) restricted.push(caller)
  }
  if (input.isolation === 'worktree') {
    if (restricted.length || profile.restrictToCwd) throw new HelmxError('path_outside_workspace', 'restrictToCwd prohibits a separate worktree', 403)
    host.prepareAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {})
  }
  const init = {
    ownedBy: 'human' as const, profileId, title: input.title?.trim() || deriveConversationTitle(input.text),
    ...pickDefinedFields(input, 'model'),
  }
  // resolveSpawnTarget inherits the sender's cwd. A project without a workspace uses
  // the same defaults as a fresh top-level conversation, never the sender's checkout.
  const projectNode = input.nodeId ?? profile.nodeId ?? 'local'
  const profileCwd = !profile.nodeId || profile.nodeId === projectNode ? profile.cwd : undefined
  if (projectCreation && !explicit && !workspace && !profileCwd) {
    assertOnline(ctx, projectNode)
    if (projectNode !== 'local') throw new HelmxError('validation_error', 'Configure a project workspace or profile cwd for the remote node', 400)
    if (restricted.length) throw new HelmxError('path_outside_workspace', 'A restricted sender requires a verifiable project directory', 403)
    signal?.throwIfAborted()
    return create({ ...init, nodeId: projectNode })
  }
  const location = existing ?? workspace ?? (projectCreation && !explicit ? { nodeId: projectNode, cwd: profile.cwd } : inheritedLocation(ctx, source, profile, input))
  const { nodeId, sourceCwd: cwd } = await host.resolveSpawnTarget({
    parentConversationId: source.id, profileId,
    requestNodeId: location ? location.nodeId ?? 'local' : input.nodeId, requestCwd: location?.cwd ?? input.cwd,
  })
  assertOnline(ctx, nodeId)
  const canonical = (rootPath: string) => host.scopedFs({ nodeId, rootPath }).canonicalRoot(signal)
  const realCwd = await canonical(cwd)
  // The host checks the lexical scope. An in-tree symlink may still resolve outside it.
  for (const sender of restricted) {
    if ((sender.nodeId ?? 'local') !== nodeId || !contains(await canonical(sender.cwd), realCwd)) {
      throw new HelmxError('path_outside_workspace', `Target is outside conversation #${sender.id}'s working directory`, 403)
    }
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
