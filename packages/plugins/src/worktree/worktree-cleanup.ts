/**
 * 受管 worktree 清理状态机：选择器解析、占用/持有锁拦截、per-repo 锁、归属与 realpath 校验、
 * 脏工作区/未合入保护、进程占用检查与 git worktree remove / branch 删除。
 */
import { HelmxError, type NodePathUsage } from '@helmx/protocol'
import { setTimeout as delay } from 'node:timers/promises'
import { errorMessageOf, isConversationNotFoundError } from '../shared-helpers.js'
import {
  canonicalPathOnNode,
  countUnmergedCommits,
  deleteManagedBranch,
  dirExistsOnNode,
  gitExec,
  matchWorktreeEntry,
  normalizePathValue,
  pruneWorktreeRegistrations,
  resolveMergeReferenceHead,
  resolveRepoAuthority,
  resolveRepoCommonDir,
  type RepoAuthority,
} from './worktree-git.js'
import { validateWorktreeSelector, type ManagedWorktreeRecord, type WorktreeStore } from './worktree-store.js'
import { ownerMismatchError } from './worktree-inspect.js'
import type { CleanupInput, CleanupResult, WorktreeAllocatorDeps, WorktreeCoordinates } from './worktree-types.js'

const MANAGED_BRANCH_PREFIX = 'helmx/spawn-'
type RepoLockFn = <T>(nodeId: string, canonicalCommonDir: string, fn: () => Promise<T>) => Promise<T>
type ProcessUsageCheckResult = { processUsage: 'verified' } | { processUsage: 'unverified'; note: string }

const cleanupResult = (
  record: ManagedWorktreeRecord,
  extra: Omit<CleanupResult, keyof WorktreeCoordinates>,
): CleanupResult => ({ worktreeId: record.id, path: record.path, branch: record.branch, nodeId: record.nodeId, ...extra })

function assertWorktreeUnoccupied(
  deps: Pick<WorktreeAllocatorDeps, 'isConversationWorking' | 'isPathInUse'>,
  store: WorktreeStore,
  redact: (text: string) => string,
  record: ManagedWorktreeRecord,
  expectedHold?: CleanupInput['expectedHold'],
): void {
  if (expectedHold && (record.hold?.pluginId !== expectedHold.pluginId || record.hold.holdId !== expectedHold.holdId)) {
    throw new HelmxError('worktree_in_use', '工作树持有锁已改变，拒绝清理', 409, { worktreeId: record.id })
  }
  const selfHeld = expectedHold !== undefined
  const held =
    record.status === 'active' && record.hold !== undefined && !selfHeld
      ? record
      : store.findOverlappingHeldRecord(record.nodeId, record.path, { recordId: record.id })
  if (held?.hold !== undefined) {
    const safeLabel = redact(held.hold.label)
    throw new HelmxError(
      'worktree_in_use',
      `worktree '${record.path}'（节点 ${record.nodeId}）正被持久持有锁占用（${safeLabel}），拒绝清理（force 不可绕过）`,
      409,
      {
        worktreeId: record.id, path: record.path, nodeId: record.nodeId,
        hold: { pluginId: held.hold.pluginId, holdId: held.hold.holdId, label: safeLabel, acquiredAt: held.hold.acquiredAt },
      },
    )
  }
  const checkWorking = deps.isConversationWorking ?? ((id) => store.isConversationWorking(id))
  if (record.conversationId !== undefined) {
    let working = false
    try { working = checkWorking(record.conversationId) } catch (err) { if (!isConversationNotFoundError(err)) throw err }
    if (working) {
      throw new HelmxError('worktree_in_use', `worktree '${record.path}' 关联的子代理仍在运行中，拒绝清理`, 409, {
        path: record.path, conversationId: record.conversationId,
      })
    }
  }
  const inUse =
    deps.isPathInUse !== undefined
      ? deps.isPathInUse(record.nodeId, record.path)
      : store.isPathInUse(
          record.nodeId,
          record.path,
          expectedHold ? { ignoreRecordHold: { recordId: record.id, pluginId: expectedHold.pluginId } } : undefined,
        )
  if (inUse) {
    throw new HelmxError('worktree_in_use', `worktree '${record.path}'（节点 ${record.nodeId}）仍被引用，拒绝清理`, 409, {
      path: record.path, nodeId: record.nodeId,
    })
  }
}

async function assertPathUnusedByProcesses(
  deps: Pick<WorktreeAllocatorDeps, 'inspectPathUsage'>,
  redact: (text: string) => string,
  record: ManagedWorktreeRecord,
  opts: { allowUnverifiedUsage?: boolean; signal?: AbortSignal } = {},
): Promise<ProcessUsageCheckResult> {
  const baseDetails = { worktreeId: record.id, nodeId: record.nodeId, path: redact(record.path) }
  const checkFailed = (msg: string, extra?: Record<string, unknown>) =>
    new HelmxError('worktree_process_check_failed', msg, 502, { ...baseDetails, ...extra })

  const probe = deps.inspectPathUsage
  if (probe === undefined) {
    throw checkFailed(`worktree '${record.path}'（节点 ${record.nodeId}）未装配进程占用探测端口，无法证明无进程占用，清理中止（force 也不可绕过）`)
  }
  let usage: NodePathUsage
  try {
    usage = await probe(record.nodeId, record.path, opts.signal)
    for (let attempt = 0; attempt < 2 && usage.complete !== true && usage.matchedTotal === 0 && usage.processes.length === 0; attempt += 1) {
      await delay(25 * (attempt + 1), undefined, { signal: opts.signal })
      usage = await probe(record.nodeId, record.path, opts.signal)
    }
  } catch (error) {
    if (error instanceof HelmxError && (error.code === 'aborted' || error.code === 'validation_error' || error.code === 'resource_forbidden')) throw error
    if (error instanceof HelmxError && error.code === 'path_usage_not_supported') {
      const rawPlatform = (error.details as { platform?: unknown } | undefined)?.platform
      const platform = typeof rawPlatform === 'string' && rawPlatform.trim() !== '' ? rawPlatform : undefined
      const nodeLabel = platform !== undefined ? `节点 ${record.nodeId}（平台 ${platform}）` : `节点 ${record.nodeId}`
      if (opts.allowUnverifiedUsage === true) {
        return { processUsage: 'unverified', note: redact(`${nodeLabel}不支持进程占用扫描，已按 allowUnverifiedUsage 显式承担风险放行`) }
      }
      throw new HelmxError(
        'worktree_usage_unverifiable',
        `${nodeLabel}不支持进程占用扫描（当前仅支持 Linux /proc），无法证明 worktree '${record.path}' 为 0 占用，清理已中止。请确认无进程或终端占用该目录后，显式传 allowUnverifiedUsage: true（CLI：--allow-unverified-usage）承担风险继续清理，或在 Linux 节点执行（force 不会绕过占用检查）。`,
        501,
        { ...baseDetails, ...(platform !== undefined ? { platform } : {}), cause: redact(`${error.code}: ${error.message}`) },
      )
    }
    const cause = error instanceof HelmxError ? `${error.code}: ${error.message}` : errorMessageOf(error)
    throw checkFailed(`无法完成 worktree '${record.path}'（节点 ${record.nodeId}）的进程占用扫描（${redact(cause)}），不能证明 0 占用，清理中止（force 也不可绕过）`, { cause: redact(cause) })
  }
  if (usage.matchedTotal > 0 || usage.processes.length > 0) {
    const shown = usage.processes.map((p) => `${p.pid}${p.name !== undefined ? `(${p.name})` : ''}[${p.source}:${redact(p.path)}]`)
    throw new HelmxError(
      'worktree_process_in_use',
      `worktree '${record.path}'（节点 ${record.nodeId}）被 ${usage.matchedTotal} 个进程的工作目录或打开文件引用（${shown.join('、')}${usage.matchedTotal > shown.length ? ` 等 ${usage.matchedTotal} 个` : ''}${usage.processesTruncated ? '；清单截断' : ''}）；这是删除前快照，不会自动终止任何进程，请先在目标节点处理后再清理（force 也不可绕过）`,
      409,
      {
        ...baseDetails,
        pids: usage.processes.map((p) => p.pid),
        processes: usage.processes.map((p) => ({ pid: p.pid, ...(p.name !== undefined ? { name: p.name } : {}), source: p.source, path: redact(p.path) })),
        matchedTotal: usage.matchedTotal,
        processesTruncated: usage.processesTruncated,
        complete: usage.complete,
      },
    )
  }
  if (usage.complete !== true) {
    const diag = usage.diagnostics.map((d) => redact(d))
    throw checkFailed(`worktree '${record.path}'（节点 ${record.nodeId}）的进程占用扫描不完整（${diag.join('；') || '原因未知'}），不能证明 0 占用，清理中止（force 也不可绕过）`, { diagnostics: diag })
  }
  return { processUsage: 'verified' }
}

function markRecordRemoved(
  store: WorktreeStore,
  id: string,
  opts: { removedReason?: 'directory_missing_forced'; unverifiedUsage?: boolean; deleteBranch?: boolean; branchDeleted?: boolean; branchDeleteError?: string },
): void {
  store.updateRecord(id, (r) => {
    const { hold: _clearedHold, branchDeleteError: prevErr, ...clean } = r
    const next: ManagedWorktreeRecord = {
      ...clean,
      status: 'removed',
      removedAt: Date.now(),
      ...(opts.removedReason !== undefined ? { removedReason: opts.removedReason } : {}),
      ...(opts.unverifiedUsage === true ? { unverifiedUsage: true } : {}),
    }
    if (opts.deleteBranch === true) {
      next.branchDeleted = opts.branchDeleted === true
      if (opts.branchDeleted !== true && opts.branchDeleteError !== undefined) next.branchDeleteError = opts.branchDeleteError.slice(0, 2000)
    } else if (prevErr !== undefined) {
      next.branchDeleteError = prevErr
    }
    return next
  })
}

async function checkRegisteredBranch(deps: WorktreeAllocatorDeps, record: ManagedWorktreeRecord, authority: RepoAuthority, input: CleanupInput) {
  const referenceHead = await resolveMergeReferenceHead(deps, record, authority, input)
  const unmergedCommits = await countUnmergedCommits(deps, record.nodeId, authority.mainPath, referenceHead, record.branch, input.signal)
  return { referenceHead, unmergedCommits }
}

async function deleteBranchAgainstAuthority(deps: WorktreeAllocatorDeps, record: ManagedWorktreeRecord, authority: RepoAuthority, input: CleanupInput) {
  const { unmergedCommits } = await checkRegisteredBranch(deps, record, authority, input)
  input.assertBeforeRemove?.()
  return deleteManagedBranch(deps, record.nodeId, authority.mainPath, record.branch, input.force === true || unmergedCommits === 0, input.signal)
}

async function verifyAuthorityOwnership(
  deps: WorktreeAllocatorDeps,
  redact: (text: string) => string,
  fresh: ManagedWorktreeRecord,
  commonDir: string,
  signal?: AbortSignal,
) {
  const locked = await resolveRepoAuthority(deps, fresh.nodeId, fresh.repoRoot, signal, commonDir)
  const { entries } = locked
  const mainEntry = entries[0]!
  const match = matchWorktreeEntry(entries, fresh.path)
  if (match === undefined) {
    throw ownerMismatchError(fresh, 'not_in_worktree_list', '不在权威 worktree 登记中（目录仍存在：路径上的内容已不受本仓库管理）', {
      registeredEntries: entries.map((e) => redact(e.path)).slice(0, 20),
    })
  }
  if (match === mainEntry || normalizePathValue(match.path) === normalizePathValue(mainEntry.path)) {
    throw ownerMismatchError(fresh, 'main_worktree', '指向主工作树（主工作树绝不清除）', { mainPath: redact(mainEntry.path) })
  }
  if (match.locked) {
    throw new HelmxError(
      'worktree_locked',
      `worktree '${fresh.path}'（节点 ${fresh.nodeId}）已被 git worktree lock 锁定${match.lockedReason !== undefined ? `（${redact(match.lockedReason)}）` : ''}，拒绝清理（请先解锁）`,
      409,
      { worktreeId: fresh.id, path: fresh.path, nodeId: fresh.nodeId, ...(match.lockedReason !== undefined ? { lockedReason: redact(match.lockedReason) } : {}) },
    )
  }
  if (match.prunable) {
    throw ownerMismatchError(fresh, 'prunable', `的 gitdir 链接已断（${match.prunableReason !== undefined ? redact(match.prunableReason) : 'prunable'}：登记路径上的目录可能已被替换）`)
  }
  if (match.branch !== `refs/heads/${fresh.branch}`) {
    throw ownerMismatchError(
      fresh, 'branch_changed',
      `的权威登记分支为 ${match.branch ?? (match.detached ? 'detached' : '未知')}，与登记分支 ${fresh.branch} 不一致（工作树可能已被用户替换或改签分支）`,
      { authorityBranch: redact(match.branch ?? '') },
    )
  }
  if (match.head === '' || /^0+$/.test(match.head)) {
    throw ownerMismatchError(fresh, 'head_unreadable', '的权威登记 HEAD 缺失（工作树状态不可信）', { authorityHead: match.head })
  }
  const canonicalRecord = await canonicalPathOnNode(deps, fresh.nodeId, fresh.path)
  if (canonicalRecord === (await canonicalPathOnNode(deps, fresh.nodeId, mainEntry.path))) {
    throw ownerMismatchError(fresh, 'main_worktree', `经真实路径解析指向主工作树 ${redact(mainEntry.path)}`, { mainPath: redact(mainEntry.path) })
  }
  for (const other of entries) {
    if (other !== match && canonicalRecord === (await canonicalPathOnNode(deps, fresh.nodeId, other.path))) {
      throw ownerMismatchError(fresh, 'symlink_redirect', `经真实路径解析指向其他工作树 ${redact(other.path)}（登记路径可能已被软链替换）`, { redirectedTo: redact(other.path) })
    }
  }
  return locked
}

async function forceClearMissingRegistration(
  deps: WorktreeAllocatorDeps,
  store: WorktreeStore,
  redact: (text: string) => string,
  withRepoLock: RepoLockFn,
  record: ManagedWorktreeRecord,
  input: CleanupInput,
): Promise<CleanupResult> {
  if (await dirExistsOnNode(deps, record.nodeId, record.path)) {
    throw new HelmxError(
      'worktree_missing',
      `受管 worktree '${record.path}'（节点 ${record.nodeId}）目录在二次复核时重新出现（可能与外部操作竞争）；请重试常规清理（不带 force）`,
      409,
      { worktreeId: record.id, path: record.path, branch: record.branch, nodeId: record.nodeId },
    )
  }
  const authority = await resolveRepoAuthority(deps, record.nodeId, record.repoRoot, input.signal)
  return withRepoLock(record.nodeId, authority.canonicalCommonDir, async () => {
    const fresh = store.requireById(record.id)
    if (fresh.status === 'removed') return cleanupResult(record, { removed: false, branchDeleted: fresh.branchDeleted === true })
    assertWorktreeUnoccupied(deps, store, redact, fresh, input.expectedHold)
    input.assertBeforeRemove?.()
    const pruned = await pruneWorktreeRegistrations(deps, fresh.nodeId, authority.mainPath, input.signal)
    const branch = input.deleteBranch && !fresh.branchDeleted
      ? await deleteBranchAgainstAuthority(deps, fresh, authority, input)
      : { deleted: fresh.branchDeleted === true }
    const removedReason = 'directory_missing_forced'
    markRecordRemoved(store, fresh.id, {
      removedReason, deleteBranch: input.deleteBranch, branchDeleted: branch.deleted,
      branchDeleteError: branch.deleted ? undefined : branch.failureOutput ?? '',
    })
    return cleanupResult(record, {
      removed: true, branchDeleted: branch.deleted, removedReason,
      prune: { ran: true, ok: pruned.ok, ...(pruned.output !== '' ? { output: redact(pruned.output) } : {}) },
    })
  })
}

export async function cleanupWorktree(
  deps: WorktreeAllocatorDeps,
  store: WorktreeStore,
  redact: (text: string) => string,
  withRepoLock: RepoLockFn,
  input: CleanupInput,
): Promise<CleanupResult> {
  validateWorktreeSelector(input, 'cleanup')
  if (input.mergedInto !== undefined && (typeof input.mergedInto !== 'string' || input.mergedInto === '' || /[\s\u0000-\u001f~^:]|\.\.|^-/.test(input.mergedInto))) {
    throw new HelmxError('validation_error', 'mergedInto 必须是不含空白与范围操作符（.. ~ ^ :）且不以 - 开头的非空分支/提交名', 400, { mergedInto: input.mergedInto })
  }
  const initial = store.resolveRecord(input, 'cleanup')
  if (!initial.branch.startsWith(MANAGED_BRANCH_PREFIX)) {
    throw new HelmxError('validation_error', `受管 worktree '${initial.path}' 的分支 '${initial.branch}' 不在 helmx 受管前缀（${MANAGED_BRANCH_PREFIX}）内，拒绝清理`, 400, {
      path: initial.path, branch: initial.branch,
    })
  }

  return store.withWorktreeLock(initial.id, async () => {
    const record = store.requireById(initial.id)
    if (record.status === 'removed') {
      if (!input.deleteBranch || record.branchDeleted) return cleanupResult(record, { removed: false, branchDeleted: record.branchDeleted === true })
      // Removal releases the hold. Its former owner cannot use it to delete a branch later.
      if (input.expectedHold) assertWorktreeUnoccupied(deps, store, redact, record, input.expectedHold)
      const authority = await resolveRepoAuthority(deps, record.nodeId, record.repoRoot, input.signal)
      return withRepoLock(record.nodeId, authority.canonicalCommonDir, async () => {
        const del = await deleteBranchAgainstAuthority(deps, record, authority, input)
        const failure = del.failureOutput ?? ''
        store.updateRecord(record.id, ({ branchDeleteError: _ignored, ...clean }) => ({
          ...clean, branchDeleted: del.deleted, ...(!del.deleted && { branchDeleteError: failure.slice(0, 2000) }),
        }))
        if (!del.deleted) throw new HelmxError('branch_delete_failed', `重试删除分支 ${record.branch} 失败（登记保持 removed，可再次重试）：\n${failure.trim()}`, 502, {
          worktreeId: record.id, branch: record.branch, output: failure.slice(0, 2000),
        })
        return cleanupResult(record, { removed: false, branchDeleted: true })
      })
    }

    assertWorktreeUnoccupied(deps, store, redact, record, input.expectedHold)

    if (!(await dirExistsOnNode(deps, record.nodeId, record.path))) {
      if (input.force !== true) {
        throw new HelmxError(
          'worktree_missing',
          `受管 worktree '${record.path}'（节点 ${record.nodeId}）目录已不存在（节点真实 fs 探测证实）；登记保留，请人工核对后处理（不自动 prune）；确认无需保留时可显式传 force: true 走登记清除（二次复核缺失后清登记，分支按 mergedInto/merged 规则处置，并在主仓执行 git worktree prune 收敛 git 侧残留）`,
          409,
          { worktreeId: record.id, path: record.path, branch: record.branch, nodeId: record.nodeId },
        )
      }
      return forceClearMissingRegistration(deps, store, redact, withRepoLock, record, input)
    }

    const { commonDir, canonicalCommonDir } = await resolveRepoCommonDir(deps, record.nodeId, record.repoRoot, input.signal)
    return withRepoLock(record.nodeId, canonicalCommonDir, async () => {
      const fresh = store.requireById(record.id)
      if (fresh.status === 'removed') return cleanupResult(record, { removed: false, branchDeleted: fresh.branchDeleted === true })
      assertWorktreeUnoccupied(deps, store, redact, fresh, input.expectedHold)

      const locked = await verifyAuthorityOwnership(deps, redact, fresh, commonDir, input.signal)

      let merged = false
      if (input.force !== true) {
        const status = await gitExec(deps, fresh.nodeId, fresh.path, ['status', '--porcelain', '--untracked-files=all'], input.signal)
        if (!status.ok) {
          throw new HelmxError('worktree_check_failed', `无法确认 worktree '${fresh.path}' 的工作区状态（git status 失败；绝不当作干净或目录缺失，清理中止）：\n${status.output.trim()}`, 502, {
            worktreeId: fresh.id, path: fresh.path, output: status.output.slice(0, 2000),
          })
        }
        const dirtyFiles = status.output.trim().split('\n').map((l) => l.trim()).filter(Boolean)
        const { referenceHead, unmergedCommits } = await checkRegisteredBranch(deps, fresh, locked, input)
        merged = unmergedCommits === 0
        if (dirtyFiles.length > 0 || unmergedCommits > 0) {
          throw new HelmxError(
            'worktree_dirty',
            `worktree '${fresh.path}' (branch: ${fresh.branch}) 含未提交修改、未跟踪文件或未合入提交（相对参考提交 ${referenceHead}）；请先检视/合入，或显式传 force: true 强制清理`,
            409,
            { worktreeId: fresh.id, path: fresh.path, branch: fresh.branch, dirtyFiles: dirtyFiles.slice(0, 200), unmergedCommits, referenceHead },
          )
        }
      }

      input.assertBeforeRemove?.()
      await deps.releaseIdleHolders?.(fresh.nodeId, fresh.path, fresh.conversationId, input.signal)
      const usageCheck = await assertPathUnusedByProcesses(deps, redact, fresh, { allowUnverifiedUsage: input.allowUnverifiedUsage, signal: input.signal })

      input.assertBeforeRemove?.()
      const remove = await gitExec(deps, fresh.nodeId, locked.mainPath, ['worktree', 'remove', ...(input.force === true ? ['--force'] : []), fresh.path], input.signal)
      if (!remove.ok) {
        throw new HelmxError('worktree_remove_failed', `移除 worktree '${fresh.path}'（节点 ${fresh.nodeId}）失败：\n${remove.output.trim()}`, 502, {
          worktreeId: fresh.id, path: fresh.path, branch: fresh.branch, output: remove.output.slice(0, 2000),
        })
      }

      const branch = input.deleteBranch === true
        ? await deleteManagedBranch(deps, fresh.nodeId, locked.mainPath, fresh.branch, input.force === true || merged, input.signal)
        : undefined
      const failure = branch && !branch.deleted ? branch.failureOutput ?? '' : undefined
      markRecordRemoved(store, fresh.id, {
        unverifiedUsage: usageCheck.processUsage === 'unverified', deleteBranch: input.deleteBranch,
        branchDeleted: branch?.deleted, branchDeleteError: failure,
      })
      if (failure !== undefined) {
        throw new HelmxError(
          'branch_delete_failed',
          `worktree '${fresh.path}' 已移除，但删除分支 ${fresh.branch} 失败（登记已置 removed，可重试 cleanup 传 deleteBranch:true）：\n${failure.trim()}`,
          502,
          { worktreeId: fresh.id, path: fresh.path, branch: fresh.branch, output: failure.slice(0, 2000) },
        )
      }
      return cleanupResult(record, {
        removed: true, branchDeleted: branch?.deleted ?? false, processUsage: usageCheck.processUsage,
        ...(usageCheck.processUsage === 'unverified' ? { processUsageNote: usageCheck.note } : {}),
      })
    })
  })
}
