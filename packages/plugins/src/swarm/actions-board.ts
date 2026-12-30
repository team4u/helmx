import { guardGroup, guardMember, postReader, readableMember } from './access.js'
import { MAX_BOARD_PAGE_BYTES } from './board-storage.js'
import { MAX_BOARD_POST_BYTES, postAdmissionBytes } from './admission.js'
import { HelmxError, matchesSearchQuery, redactJsonValue, type HelmxPluginContext } from '@helmx/protocol'
import {
  COORDINATOR_ESCALATION_KINDS, MAX_BOARD_POST_BODY_CHARS, assertBoardPostKind, assertGroupId, groupClosedError, groupNotFoundError, isPosIntId, managementSender, swarmError,
  type BoardPost, type BoardPostKind, type BoardViewDoc, type CollabGroupRecord, type SwarmCoordinator, type WorktreeHandoffSnapshot,
} from './contracts.js'
import { resolveBoardTargets, resolveDefaultWake, truncateUtf8, type BoardCallerIdentity } from './board-router.js'
import { inspectManagedWorktree, isIgnorableWorktreeError, toWorktreeHandoffSnapshot } from './worktree-bridge.js'
import {
  SWARM_WORKBENCH_TARGET,
  buildSwarmMemberCompletionItem,
  type SwarmMemberCompletionItem,
} from './context-reference.js'
import type { BoardPostInput, BoardReadInput, BoardReadPage, BoardStatusInput, CompleterInput, CompleterOutput } from './action-schemas.js'

export function createBoardHandlers(ctx: HelmxPluginContext, coordinator: SwarmCoordinator) {
  const { groups } = coordinator

  const boardPost = async (
    input: Omit<BoardPostInput, 'kind'> & { kind: BoardPostKind },
    conversationId: number | undefined, signal?: AbortSignal, idempotencyKey?: string, callerPrincipal?: string, source?: BoardPost['source'],
  ): Promise<{ post: BoardPost }> => {
    if (typeof input.body !== 'string' || !input.body.trim()) throw new HelmxError('validation_error', 'board_post.body 必须是非空文本', 400, {})
    if (input.body.length > MAX_BOARD_POST_BODY_CHARS) {
      throw new HelmxError('validation_error', `board_post.body 超过最大长度限制（最大 ${MAX_BOARD_POST_BODY_CHARS} 字符，实际 ${input.body.length}）`, 400, { maxLength: MAX_BOARD_POST_BODY_CHARS, actualLength: input.body.length })
    }
    const kind = assertBoardPostKind(input.kind)
    if (kind === 'stall') throw new HelmxError('validation_error', "kind='stall' 为系统保留静默告警类型，禁止手动发布", 400, {})

    const participant = conversationId === undefined ? undefined : groups.findGroupByParticipant(conversationId)
    const groupId = input.groupId === undefined ? participant?.group.id : assertGroupId(input.groupId)
    if (callerPrincipal && (!participant || participant.group.id !== groupId)) {
      throw swarmError('conversation_scope_violation', '受限主体只能在所属活跃协作组发帖', 403)
    }
    if (!groupId) throw swarmError('swarm_group_not_found', '未找到关联的活跃协作组，请指定 groupId', 404)
    const targetGroup = participant?.group.id === groupId ? participant.group : groups.getGroup(groupId)
    if (!targetGroup) throw groupNotFoundError(groupId)
    const senderMember = participant?.role === 'worker' && participant.group.id === groupId ? participant.member : undefined
    const checkGroup = guardGroup(ctx.host, targetGroup, 'send')
    const checkSender = senderMember && guardMember(ctx.host, groupId, senderMember, 'send', 'read')
    const caller: BoardCallerIdentity = senderMember ? { role: 'worker', from: senderMember.name } : {
      role: conversationId === targetGroup.coordinatorConversationId ? 'coordinator' : 'external',
      from: managementSender(targetGroup, conversationId),
    }

    if (!Array.isArray(input.to) || !input.to.every((t) => typeof t === 'string') || (input.refs !== undefined && !Array.isArray(input.refs))) {
      throw new HelmxError('validation_error', 'to 必须是文本数组，refs 必须是正整数数组', 400, {})
    }
    const cost = postAdmissionBytes({ ...input, idempotencyKey, source })
    const sampleWorktree = senderMember?.worktreeId !== undefined && (kind === 'handoff' || kind === 'done')
    return groups.admitPost(targetGroup.id, cost + (sampleWorktree ? MAX_BOARD_POST_BYTES : 0), async () => {
      if (idempotencyKey !== undefined) {
        const existing = groups.findPostByKey(targetGroup.id, idempotencyKey)
        if (existing) {
          if (!postReader(ctx.host, targetGroup, groups.findMember)(existing)) throw swarmError('resource_forbidden', '无权读取原黑板消息', 403)
          return { post: existing }
        }
      }
      if (targetGroup.status !== 'active') throw groupClosedError(targetGroup.id, '已结单，无法追加黑板消息')
      if (input.wake !== undefined && typeof input.wake !== 'boolean') throw new HelmxError('validation_error', 'wake 必须是布尔值', 400, {})

      const wake = input.wake ?? resolveDefaultWake(kind, Array.isArray(input.to) ? input.to : [])
      const { normalizedTo, resolvedTargets } = resolveBoardTargets(targetGroup, caller, input.to, { wake })

      const checks = [checkGroup]
      if (checkSender) checks.push(checkSender)
      if (caller.from !== 'coordinator' && ((wake && resolvedTargets.includes('coordinator')) || COORDINATOR_ESCALATION_KINDS.has(kind))) {
        checks.push(ctx.host.guardConversationAccess(targetGroup.coordinatorConversationId, 'send'))
      }
      for (const member of targetGroup.members) {
        if (!resolvedTargets.includes(member.name)) continue
        checks.push(guardMember(ctx.host, groupId, member, wake ? 'run' : 'send', 'send'))
        if (wake) checks.push(ctx.host.guardConversationAccess(member.conversationId, 'run'))
      }
      const refs: number[] = []
      if (input.refs !== undefined) {
        if (!Array.isArray(input.refs)) throw new HelmxError('validation_error', 'refs 必须是正整数数组', 400, {})
        for (const ref of input.refs) {
          if (!isPosIntId(ref) || ref > targetGroup.headSeq) {
            throw new HelmxError('validation_error', `refs 含不存在的黑板序号 #${String(ref)}（当前 headSeq=${targetGroup.headSeq}）`, 400, { ref, headSeq: targetGroup.headSeq })
          }
          if (!refs.includes(ref)) refs.push(ref)
        }
      }

      let worktreeSnapshot: WorktreeHandoffSnapshot | undefined
      if (senderMember?.worktreeId !== undefined && (kind === 'handoff' || kind === 'done')) {
        try { worktreeSnapshot = toWorktreeHandoffSnapshot(senderMember.worktreeId, await inspectManagedWorktree(ctx, senderMember.worktreeId, signal)) } catch (err) {
          if (!isIgnorableWorktreeError(err)) throw err
        }
      }

      const post = await groups.appendPost(targetGroup.id, {
        assertBeforeCommit: () => { for (const check of checks) check() },
        ...(source && { source }), from: caller.from, to: normalizedTo, resolvedTargets, wake, kind, refs, body: input.body.trim(),
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        ...(worktreeSnapshot !== undefined ? { worktreeSnapshot } : {}),
      })
      return { post }
    })
  }

  const resolveReadableGroup = (explicitGroupId: string | undefined, conversationId: number | undefined, callerPrincipal?: string): CollabGroupRecord => {
    if (conversationId === undefined && callerPrincipal !== undefined) {
      throw swarmError('conversation_scope_violation', `受限主体 '${callerPrincipal}' 未绑定会话，无权读取 Swarm 黑板`, 403, { callerPrincipal })
    }
    if (explicitGroupId?.trim()) {
      const validId = assertGroupId(explicitGroupId)
      const group = groups.getGroup(validId)
      if (!group) throw groupNotFoundError(validId)
      if (callerPrincipal && conversationId !== undefined && group.coordinatorConversationId !== conversationId && !groups.findMember(group, conversationId)) {
        throw swarmError('conversation_scope_violation', `会话 #${conversationId} 不属于协作组 '${group.id}'`, 403, { conversationId, groupId: group.id })
      }
      return group
    }
    const found = conversationId !== undefined ? groups.findLatestGroupForConversation(conversationId) : undefined
    if (found) return found
    throw swarmError('swarm_group_not_found', '未找到关联协作组；请显式传入 groupId', 404)
  }

  const boardRead = async (input: BoardReadInput, conversationId: number | undefined, callerPrincipal?: string): Promise<BoardReadPage> => {
    const group = resolveReadableGroup(input.groupId, conversationId, callerPrincipal)
    guardGroup(ctx.host, group, 'read')
    const limit = input.limit ?? 50
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 200) {
      throw new HelmxError('validation_error', 'limit 必须是 1..200 整数', 400, {})
    }
    if (input.sinceSeq !== undefined && (!Number.isSafeInteger(input.sinceSeq) || input.sinceSeq < 0)) {
      throw new HelmxError('validation_error', 'sinceSeq 必须是非负安全整数', 400, {})
    }
    if (input.beforeSeq !== undefined && (!isPosIntId(input.beforeSeq) || input.sinceSeq !== undefined)) {
      throw new HelmxError('validation_error', 'beforeSeq 必须是正整数，且不能与 sinceSeq 同时使用', 400, {})
    }
    if (input.seqs !== undefined && (!Array.isArray(input.seqs) || input.seqs.length > 200 || !input.seqs.every(isPosIntId))) {
      throw new HelmxError('validation_error', 'seqs 必须是最多 200 项的正整数数组', 400, {})
    }
    const base = { groupId: group.id, headSeq: group.headSeq }
    const visible = postReader(ctx.host, group, groups.findMember)
    if (input.postOffset !== undefined) {
      const offset = input.postOffset
      if (input.seqs?.length !== 1 || !Number.isSafeInteger(offset) || offset < 0 || input.sinceSeq !== undefined || input.beforeSeq !== undefined || input.from !== undefined || input.kind !== undefined || input.q !== undefined) {
        throw new HelmxError('validation_error', 'postOffset 必须搭配单个 seqs 序号使用', 400, {})
      }
      for (const post of groups.scanPosts(group.id, { seqs: input.seqs })) {
        if (!visible(post)) continue
        const json = Buffer.from(JSON.stringify(redactJsonValue(post, (text) => ctx.host.redact(text))))
        if (offset >= json.length || (json[offset]! & 0xc0) === 0x80) throw new HelmxError('validation_error', 'postOffset 必须指向有效的 UTF-8 字节边界', 400, {})
        let end = Math.min(json.length, offset + 32 * 1024)
        while (end < json.length && (json[end]! & 0xc0) === 0x80) end -= 1
        return { ...base, posts: [], postChunk: { seq: post.seq, text: json.toString('utf8', offset, end), ...(end < json.length ? { nextOffset: end } : {}) } }
      }
      return { ...base, posts: [] }
    }
    const kind = input.kind === undefined ? undefined : assertBoardPostKind(input.kind)
    const descending = input.beforeSeq !== undefined || (input.sinceSeq === undefined && input.seqs === undefined)
    const posts: BoardPost[] = [], excerptedSeqs: number[] = []
    let bytes = 1024, hasMore = false
    for (const post of groups.scanPosts(group.id, { ...input, kind, descending, beforeSeq: Math.min(input.beforeSeq ?? Infinity, group.headSeq + 1) })) {
      if (!visible(post)) continue
      if (input.q?.trim() && !matchesSearchQuery([post.body, post.from, post.kind, ...post.to], input.q)) continue
      let item = post, size = Buffer.byteLength(JSON.stringify(post)) + 1
      if (size + 1024 > MAX_BOARD_PAGE_BYTES) {
        item = { seq: post.seq, groupId: post.groupId, from: truncateUtf8(post.from, 64),
          to: post.to.slice(0, 32).map((target) => truncateUtf8(target, 64)),
          resolvedTargets: post.resolvedTargets.slice(0, 32).map((target) => truncateUtf8(target, 64)),
          wake: post.wake, kind: post.kind, refs: post.refs.slice(0, 32), createdAt: post.createdAt,
          body: `${truncateUtf8(post.body, 8 * 1024)}\n[Full record: board_read with seqs: [${post.seq}], postOffset: 0]` }
        size = Buffer.byteLength(JSON.stringify(item)) + 24
      }
      if (posts.length === limit || bytes + size > MAX_BOARD_PAGE_BYTES) { hasMore = true; break }
      if (item !== post) excerptedSeqs.push(post.seq)
      posts.push(item); bytes += size
    }
    const cursor = hasMore ? posts.at(-1)?.seq : undefined
    if (descending) { posts.reverse(); excerptedSeqs.reverse() }
    return { ...base, posts, ...(excerptedSeqs.length ? { excerptedSeqs } : {}),
      ...(cursor !== undefined ? (descending ? { nextBeforeSeq: cursor } : { nextSinceSeq: cursor }) : {}) }
  }

  const boardStatus = async (input: BoardStatusInput, conversationId: number | undefined, callerPrincipal?: string): Promise<BoardViewDoc> => {
    const group = resolveReadableGroup(input.groupId, conversationId, callerPrincipal)
    guardGroup(ctx.host, group, 'read')
    return groups.buildBoardView(group.id, input.archivedBefore)
  }

  const completeBoardMembers = (input: CompleterInput, contextConversationId: number | undefined, callerPrincipal?: string): CompleterOutput => {
    const targetConvId = input.conversationId ?? contextConversationId
    if (callerPrincipal && (targetConvId === undefined || targetConvId !== contextConversationId)) {
      throw swarmError('conversation_scope_violation', '受限主体只能查询绑定会话的候选成员', 403)
    }
    const participant = targetConvId !== undefined ? groups.findGroupByParticipant(targetConvId) : undefined
    if (targetConvId !== undefined) ctx.host.guardConversationAccess(targetConvId, 'read')
    if (!participant) return { items: [] }
    guardGroup(ctx.host, participant.group, 'read')
    const redact = (text: string): string => (typeof ctx.host.redact === 'function' ? ctx.host.redact(text) : text)
    const q = (input.query ?? '').trim().replace(/^@+/, '').toLowerCase()
    const items: SwarmMemberCompletionItem[] = [
      participant.role === 'worker'
        ? buildSwarmMemberCompletionItem({
            id: 'coordinator',
            label: '@coordinator',
            hint: 'Group coordinator',
            icon: 'shield',
            target: SWARM_WORKBENCH_TARGET,
            redact,
          })
        : buildSwarmMemberCompletionItem({
            id: 'all',
            label: '@all',
            hint: 'Broadcast to all active members',
            icon: 'users',
            target: SWARM_WORKBENCH_TARGET,
            redact,
          }),
    ]
    for (const m of participant.group.members) {
      if (m.lifecycle !== 'active' || (participant.role === 'worker' && m.name === participant.member.name)) continue
      if (!readableMember(ctx.host, participant.group.id, m)) continue
      items.push(
        buildSwarmMemberCompletionItem({
          id: m.name,
          label: `@${m.name}`,
          hint: `${m.profileId} · ${m.access} · ${m.isolation}`,
          icon: 'bot',
          target: `conversation:${m.conversationId}`,
          redact,
        }),
      )
    }
    return { items: q === '' ? items : items.filter((i) => `${i.id}\n${i.label}\n${i.hint}`.toLowerCase().includes(q)) }
  }

  return { boardPost, boardRead, boardStatus, completeBoardMembers }
}
