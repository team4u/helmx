import { posix, win32 } from 'node:path'
import {
  DEFAULT_PROFILE_ID, HelmxError, isConversationArchived, assertProfileId, deriveConversationTitle, pickDefinedFields,
  type ConversationInit, type ConversationSummary, type HelmxAgentReportOptions, type DraftScope, type HelmxPluginContext,
} from '@helmx/protocol'
import {
  WORKTREE_ATTACHMENT_CAPABILITY_ID, WORKTREE_PLUGIN_ID,
  type AcquireWorktreeResult, type WorktreeAttachmentCapability, type ManagedWorktreeRecord,
} from '../contracts.js'
import { assertProfileActive } from '../shared-helpers.js'
import { conversationEnvironment, isAwaitingAnswer, matchesConversationEnvironment } from '../conversation-state.js'
import { isConsultation } from '../projects/visibility.js'
import { scopeProvider, type CollaborationScope } from './contracts.js'
import { keyOf, type Envelope } from './message-store.js'
import type { SendInput } from './message-contracts.js'
import { topLevel } from './member.js'

type PeerInput = Omit<SendInput, 'requestId'>

export const scopeChanged = () => new HelmxError('message_scope_changed', 'Scope changed during message delivery. Review the target and start a new request.', 409)

export function assertActive(conversation: ConversationSummary) {
  if (isConsultation(conversation)) throw new HelmxError('consult_transient', 'A temporary consultation cannot own or receive messages.', 409)
  if (isConversationArchived(conversation)) throw new HelmxError('conversation_archived', `Restore conversation #${conversation.id} before sending messages`, 409)
}

export function assertFreshPeer(peer: ConversationSummary) {
  if (peer.ownedBy !== 'human' || peer.forkedFrom || peer.lastEntryId || peer.completionSeq || peer.pendingAskCount || peer.status !== 'idle') {
    throw new HelmxError('message_target_changed', 'The reserved conversation is no longer fresh. Review it before sending messages.', 409)
  }
}

export function projectDefaults(scope: CollaborationScope, workspaceId?: string) {
  const id = workspaceId ?? scope.defaultWorkspaceId
  const workspace = scope.workspaces.find(w => w.id === id)
  return keyOf(scope.defaultProfileId ?? DEFAULT_PROFILE_ID, id, workspace?.nodeId, workspace?.cwd)
}

// A retry always keeps its reserved peer.
export function selectTarget(
  ctx: HelmxPluginContext, input: PeerInput, previous: Envelope | undefined,
  provider: NonNullable<ReturnType<typeof scopeProvider>>, origin: CollaborationScope,
) {
  const requested = input.targetScope
  const directory = provider.impl
  if (requested && requested.pluginId !== provider.pluginId) throw scopeChanged()
  const id = previous?.targetConversationId ?? input.targetConversationId
  const existing = id === undefined ? undefined : topLevel(ctx, id)
  if (existing) assertActive(existing)
  // A saved source scope also pins the recipient unless a target project is named.
  const destinationId = requested?.id ?? (existing && !input.expectedScope ? directory.rootScopeId(existing.id) : origin.id)
  if (!destinationId) throw scopeChanged()
  const destination = directory.get(destinationId)
  if (!destination || destination.id !== destinationId) throw scopeChanged()
  if (destination.archived) throw new HelmxError('scope_archived', 'Restore the archived scope before sending messages', 409)
  const defaults = !input.targetConversationId ? projectDefaults(destination, input.workspaceId) : undefined
  if (previous?.creation && defaults !== previous.creation.projectDefaults) throw scopeChanged()
  const checkDestination = (targetId?: number) => {
    const current = directory.get(destinationId)
    if (!current || current.id !== destinationId || current.archived) throw scopeChanged()
    if (defaults && projectDefaults(current, input.workspaceId) !== defaults) throw scopeChanged()
    if (targetId !== undefined && (directory.rootScopeId(targetId) !== current.id || directory.resolve(targetId)?.id !== current.id)) throw scopeChanged()
  }
  checkDestination(existing?.id)
  return { existing, destination, defaults, checkDestination }
}

const targetChanged = (id: number) => new HelmxError('message_target_changed', `The environment of conversation #${id} changed. Review it before starting a new request.`, 409)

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

export async function environmentOf(ctx: HelmxPluginContext, c: ConversationSummary): Promise<NonNullable<Envelope['environment']>> {
  // Detach removes the binding. Capture the original directory and repository before it disappears.
  const location = await resolveWorktree(ctx, c)
  return { ...conversationEnvironment(c), ...(location && { worktreeOrigin: location.origin }) }
}

function verifyTarget(task: Envelope, c: ConversationSummary, cwd: string) {
  const expected = task.environment!
  if (task.targetConversationId !== c.id || !matchesConversationEnvironment(c, { ...expected, cwd })
    || (expected.model !== undefined && expected.model !== c.model)
    || (expected.thinkingLevel !== undefined && expected.thinkingLevel !== c.thinkingLevel)) throw targetChanged(c.id)
}

export function verifyPeer(task: Envelope, c: ConversationSummary) {
  verifyTarget(task, c, task.environment!.cwd)
}

// A follow-up may cross a verified attach boundary. Pin the verified location
// through the synchronous commit hook, including the provider and its live binding.
export async function verifyEnvironment(ctx: HelmxPluginContext, task: Envelope, target: ConversationSummary) {
  const { id, cwd } = target
  const origin = task.environment!.worktreeOrigin
  if (!origin) {
    verifyPeer(task, target)
    return (current: ConversationSummary) => verifyPeer(task, current)
  }
  verifyTarget(task, target, cwd)
  const location = await resolveWorktree(ctx, target)
  if (!location || location.origin.cwd !== origin.cwd || location.origin.repoRoot !== origin.repoRoot) throw targetChanged(id)
  return (current: ConversationSummary) => {
    verifyTarget(task, current, cwd)
    location.check()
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

export async function resolvePeer(
  ctx: HelmxPluginContext, scope: DraftScope, group: CollaborationScope, source: ConversationSummary, input: PeerInput,
  existing: ConversationSummary | undefined, create: (init: ConversationInit) => Promise<ConversationSummary>, signal?: AbortSignal, actor = source.id,
) {
  const explicit = input.nodeId !== undefined || input.cwd !== undefined
  const workspaceId = existing || explicit ? undefined : input.workspaceId ?? group.defaultWorkspaceId
  const workspace = group.workspaces.find(w => w.id === workspaceId)
  if (workspaceId !== undefined && !workspace) throw new HelmxError('validation_error', 'Unknown project workspace ' + workspaceId, 400)
  const profileId = existing?.profileId ?? input.profileId ?? group.defaultProfileId ?? DEFAULT_PROFILE_ID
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
    ownedBy: 'human' as const, scope, profileId, title: input.title?.trim() || deriveConversationTitle(input.text),
    ...pickDefinedFields(input, 'model'),
  }
  // Spawn inherits the parent directory. Leave top-level defaults to the creation service.
  const location = existing ?? workspace
  if (!location && !input.cwd) {
    if (input.nodeId) assertOnline(ctx, input.nodeId)
    if (restricted.length) throw new HelmxError('path_outside_workspace', 'A restricted sender requires a verifiable project directory', 403)
    signal?.throwIfAborted()
    return create({ ...init, ...pickDefinedFields(input, 'nodeId') })
  }
  const { nodeId, sourceCwd: cwd } = await host.resolveSpawnTarget({
    parentConversationId: source.id, profileId,
    requestNodeId: location?.nodeId ?? input.nodeId ?? 'local', requestCwd: location?.cwd ?? input.cwd,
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
  return create(workspace ? { ...init, workspaceId } : { ...init, nodeId, cwd })
}

export async function pinWorktree(ctx: HelmxPluginContext, peer: ConversationSummary, id: string) {
  const { worktrees } = await ctx.host.invokeAction(WORKTREE_PLUGIN_ID, 'list_worktrees', {}) as { worktrees: ManagedWorktreeRecord[] }
  const active = worktrees.find(w => w.id === id && w.status === 'active' && w.conversationId === peer.id && w.nodeId === (peer.nodeId ?? 'local'))
  if (!active || !contains(active.path, peer.cwd)) throw targetChanged(peer.id)
  const location = await resolveWorktree(ctx, peer)
  if (!location || location.origin.cwd === peer.cwd) throw targetChanged(peer.id)
  return location.check
}

export async function isolatePeer(ctx: HelmxPluginContext, peer: ConversationSummary, signal?: AbortSignal) {
  const tree = await ctx.host.invokeAction(WORKTREE_PLUGIN_ID, 'worktree_attach_current', {}, { conversationId: peer.id, signal }) as AcquireWorktreeResult
  const target = ctx.host.getConversation(peer.id)
  if (tree.nodeId !== (peer.nodeId ?? 'local') || (target.nodeId ?? 'local') !== tree.nodeId || !contains(tree.path, target.cwd)) {
    throw new HelmxError('worktree_mismatch', `Conversation #${peer.id} is not bound to the expected worktree`, 409)
  }
  return { target, worktreeId: tree.worktreeId }
}
