/**
 * WorktreeAllocator 节点侧探测与解析层（纯机制、零状态）。
 */
import type { ExecutionEnv, FileError, Result } from '@earendil-works/pi-durable/env'
import { HelmxError, pathRulesForShape, targetPathShape } from '@helmx/protocol'
import type { ManagedWorktreeRecord } from '../contracts.js'
import { errorMessageOf } from '../shared-helpers.js'

export interface WorktreeExecOptions { timeoutMs?: number; signal?: AbortSignal }
export interface WorktreeExecResult { ok: boolean; exitCode: number | null; output: string; timedOut: boolean }

export interface WorktreeNodePorts {
  exec: (nodeId: string, cwd: string, args: readonly string[], options?: WorktreeExecOptions) => Promise<WorktreeExecResult>
  nodeExists: (nodeId: string, path: string) => Promise<Result<boolean, FileError>>
  nodeCanonicalPath: (nodeId: string, path: string) => Promise<Result<string, FileError>>
  executionEnv?: (nodeId: string, cwd: string) => ExecutionEnv
  redact?: (text: string) => string
}

const GIT_TIMEOUT_MS = 120_000
export const COMMIT_HEX_RE = /^[0-9a-f]{7,64}$/i

interface WorktreeEntry {
  path: string
  head: string
  branch?: string
  detached: boolean
  locked: boolean
  lockedReason?: string
  prunable: boolean
  prunableReason?: string
}

export interface RepoAuthority {
  mainPath: string
  commonDir: string
  canonicalCommonDir: string
  entries: WorktreeEntry[]
}

export type GitOkResult = { ok: true; output: string }
type GitResult = GitOkResult | { ok: false; output: string; exitCode: number | null }

export interface MergeReferenceQuery {
  nodeId: string
  repoRoot: string
  mainHead: string
  mergedInto: string | undefined
  baseBranch: string | undefined
  signal?: AbortSignal
}

const redactOf = (ports: WorktreeNodePorts) => ports.redact ?? ((t: string) => t)
const checkFailed = (message: string, details?: Record<string, unknown>) =>
  new HelmxError('worktree_check_failed', message, 502, details)

function parseWorktreeList(output: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = []
  let cur: WorktreeEntry | undefined
  const flush = () => { if (cur !== undefined) { entries.push(cur); cur = undefined } }
  for (const token of output.split('\0')) {
    if (token === '') { flush(); continue }
    if (token.startsWith('worktree ')) {
      flush()
      cur = { path: token.slice(9), head: '', detached: false, locked: false, prunable: false }
      continue
    }
    if (cur === undefined) continue
    const sp = token.indexOf(' ')
    const kw = sp < 0 ? token : token.slice(0, sp)
    const val = sp < 0 ? undefined : token.slice(sp + 1)
    if (kw === 'HEAD' && val !== undefined) cur.head = val
    else if (kw === 'branch' && val !== undefined) cur.branch = val
    else if (kw === 'detached' && val === undefined) cur.detached = true
    else if (kw === 'locked') { cur.locked = true; if (val !== undefined) cur.lockedReason = val }
    else if (kw === 'prunable') { cur.prunable = true; if (val !== undefined) cur.prunableReason = val }
  }
  flush()
  return entries
}

export function parseStatusPorcelainV2(output: string): { oid: string; branch?: string; dirty: boolean } {
  let oid = ''
  let branch: string | undefined
  let dirty = false
  for (const line of output.split(/\r?\n/)) {
    if (line === '') continue
    if (line.startsWith('# branch.oid ')) oid = line.slice(13).trim()
    else if (line.startsWith('# branch.head ')) {
      const head = line.slice(14).trim()
      if (head !== '' && head !== '(detached)') branch = head
    } else if (!line.startsWith('#')) dirty = true
  }
  return { oid, ...(branch !== undefined ? { branch } : {}), dirty }
}

export function normalizePathValue(path: string): string {
  const rules = pathRulesForShape(targetPathShape(path))
  return rules === undefined ? path : rules.normalize(path)
}

export function matchWorktreeEntry(entries: readonly WorktreeEntry[], path: string): WorktreeEntry | undefined {
  const normalized = normalizePathValue(path)
  return entries.find((e) => normalizePathValue(e.path) === normalized) ?? entries.find((e) => e.path === path)
}

/** A copied .git file may point at another checkout. Require Git's own entry for this top level. */
export async function probeLinkedWorktree(
  exec: WorktreeNodePorts['exec'], nodeId: string, cwd: string, signal?: AbortSignal,
): Promise<{ kind: 'linked'; root: string; mainPath: string } | { kind: 'none'; mainPath: string } | { kind: 'unknown' }> {
  const run = (args: string[]) => exec(nodeId, cwd, ['git', ...args], { timeoutMs: 5000, signal })
  const rev = await run(['rev-parse', '--is-inside-work-tree', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'])
  if (!rev.ok || rev.exitCode !== 0 || rev.timedOut) return { kind: 'unknown' }
  const fields = rev.output.replace(/\r?\n$/, '').split(/\r?\n/)
  const [inside, gitDir, commonDir, root] = fields
  if (fields.length !== 4 || inside !== 'true' || !gitDir || !commonDir || !root) return { kind: 'unknown' }
  if (normalizePathValue(gitDir) === normalizePathValue(commonDir)) return { kind: 'none', mainPath: normalizePathValue(root) }

  const list = await run(['worktree', 'list', '--porcelain', '-z'])
  if (!list.ok || list.exitCode !== 0 || list.timedOut) return { kind: 'unknown' }
  const entries = parseWorktreeList(list.output)
  const entry = matchWorktreeEntry(entries, root)
  const main = entries[0]
  if (!main?.path || !entry || entry === main || entry.prunable) return { kind: 'unknown' }
  return { kind: 'linked', root: normalizePathValue(root), mainPath: normalizePathValue(main.path) }
}

export async function gitExec(
  ports: WorktreeNodePorts,
  nodeId: string,
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<GitResult> {
  const res = await ports.exec(nodeId, cwd, ['git', ...args], { timeoutMs: GIT_TIMEOUT_MS, ...(signal !== undefined ? { signal } : {}) })
  if (!res.ok || res.exitCode !== 0 || res.timedOut) {
    const diag = res.timedOut && !res.output.includes('timeout') ? `${res.output}${res.output === '' ? '' : '\n'}[git timeout]` : res.output
    return { ok: false, output: redactOf(ports)(diag), exitCode: res.exitCode }
  }
  return { ok: true, output: res.output }
}

export async function dirExistsOnNode(ports: WorktreeNodePorts, nodeId: string, path: string): Promise<boolean> {
  const redact = redactOf(ports)
  let failure: string
  try {
    const result = await ports.nodeExists(nodeId, path)
    if (result.ok) return result.value
    failure = `${result.error.code}: ${result.error.message}`
  } catch (error) {
    failure = errorMessageOf(error)
  }
  throw checkFailed(
    `无法探测节点 ${nodeId} 上 '${redact(path)}' 是否存在（${failure}）：节点离线/权限/超时一律不当作目录缺失，操作中止`,
    { nodeId, path: redact(path), failure },
  )
}

export async function canonicalPathOnNode(ports: WorktreeNodePorts, nodeId: string, path: string): Promise<string> {
  const redact = redactOf(ports)
  const result = await ports.nodeCanonicalPath(nodeId, path)
  if (!result.ok) throw checkFailed(`节点 ${nodeId} 无法确认真实路径 ${redact(path)}：${redact(result.error.message)}`)
  return result.value
}

export async function probeWorktreeSource(ports: WorktreeNodePorts, nodeId: string, cwd: string, signal?: AbortSignal) {
  const rev = await gitExec(ports, nodeId, cwd, ['rev-parse', '--path-format=absolute', '--is-bare-repository', '--git-common-dir', '--show-toplevel'], signal)
  const [bareFlag = '', commonDir = '', sourceToplevel = ''] = rev.output.split(/\r?\n/, 3)
  return { rev, bareFlag: bareFlag.trim(), commonDir, sourceToplevel }
}

async function readCommonDir(ports: WorktreeNodePorts, nodeId: string, cwd: string, signal?: AbortSignal): Promise<string> {
  const redact = redactOf(ports)
  const common = await gitExec(ports, nodeId, cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], signal)
  const commonDir = common.ok ? common.output.trim() : ''
  if (!common.ok || commonDir === '') {
    throw checkFailed(
      `无法在节点 ${nodeId} 解析 '${redact(cwd)}' 的 git common-dir（不猜测主仓路径，操作中止）：\n${common.output.trim()}`,
      { nodeId, cwd: redact(cwd), output: common.output.slice(0, 2000) },
    )
  }
  return commonDir
}

export async function resolveRepoCommonDir(
  ports: WorktreeNodePorts,
  nodeId: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ commonDir: string; canonicalCommonDir: string }> {
  const commonDir = await readCommonDir(ports, nodeId, cwd, signal)
  return { commonDir, canonicalCommonDir: await canonicalPathOnNode(ports, nodeId, commonDir) }
}

export async function resolveRepoAuthority(
  ports: WorktreeNodePorts,
  nodeId: string,
  cwd: string,
  signal?: AbortSignal,
  knownCommonDir?: string,
): Promise<RepoAuthority> {
  const redact = redactOf(ports)
  const commonDir = knownCommonDir || (await readCommonDir(ports, nodeId, cwd, signal))
  const list = await gitExec(ports, nodeId, cwd, ['worktree', 'list', '--porcelain', '-z'], signal)
  if (!list.ok) {
    throw checkFailed(
      `无法在节点 ${nodeId} 读取 '${redact(cwd)}' 的权威 worktree 登记（git worktree list 失败，操作中止）：\n${list.output.trim()}`,
      { nodeId, cwd: redact(cwd), output: list.output.slice(0, 2000) },
    )
  }
  const entries = parseWorktreeList(list.output)
  const main = entries[0]
  if (!main?.path) {
    throw checkFailed(`节点 ${nodeId} 上 '${redact(cwd)}' 的权威 worktree 登记为空（无法确定主工作树，操作中止）`, { nodeId, cwd: redact(cwd) })
  }
  const rules = pathRulesForShape(targetPathShape(commonDir) ?? targetPathShape(main.path))
  if (rules.normalize(commonDir) !== rules.normalize(rules.join(main.path, '.git'))) {
    throw new HelmxError(
      'worktree_unsupported_layout',
      `仓库布局不受支持：git common-dir '${redact(commonDir)}' 不在主工作树 '${redact(main.path)}' 下（--separate-git-dir / 裸仓库等形态不猜测主仓路径，显式拒绝）`,
      400,
      { nodeId, commonDir: redact(commonDir), mainPath: redact(main.path) },
    )
  }
  return { mainPath: main.path, commonDir, canonicalCommonDir: await canonicalPathOnNode(ports, nodeId, commonDir), entries }
}

export async function verifyRegisteredWorktree(
  record: ManagedWorktreeRecord,
  authority: RepoAuthority,
  mismatch: (reason: string) => HelmxError,
  readTree: () => Promise<{ commonDir: string; sourceToplevel: string }>,
): Promise<void> {
  if (normalizePathValue(authority.mainPath) !== normalizePathValue(record.repoRoot)) throw mismatch('源仓库已变更')
  const entry = matchWorktreeEntry(authority.entries, record.path)
  if (!entry || entry.prunable || entry === authority.entries[0]) throw mismatch('原仓库中没有对应的有效工作树登记')

  // 目录被另一个仓库替换后，原仓库仍可能保留旧路径登记。
  const tree = await readTree()
  if (normalizePathValue(tree.commonDir) !== normalizePathValue(authority.commonDir)
    || normalizePathValue(tree.sourceToplevel) !== normalizePathValue(record.path)) {
    throw mismatch('登记目录已被替换')
  }
}

export async function pruneWorktreeRegistrations(
  ports: WorktreeNodePorts,
  nodeId: string,
  repoRoot: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; output: string }> {
  const res = await gitExec(ports, nodeId, repoRoot, ['worktree', 'prune'], signal)
  return { ok: res.ok, output: res.output.trim() }
}

export async function deleteManagedBranch(
  ports: WorktreeNodePorts,
  nodeId: string,
  repoRoot: string,
  branch: string,
  force: boolean,
  signal?: AbortSignal,
): Promise<{ deleted: boolean; failureOutput?: string }> {
  const verify = await gitExec(ports, nodeId, repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], signal)
  if (!verify.ok && verify.exitCode === 1) return { deleted: true }
  const del = await gitExec(ports, nodeId, repoRoot, ['branch', force ? '-D' : '-d', branch], signal)
  return del.ok ? { deleted: true } : { deleted: false, failureOutput: del.output }
}

async function verifyCommitRef(
  ports: WorktreeNodePorts,
  nodeId: string,
  repoRoot: string,
  refExpr: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const verify = await gitExec(ports, nodeId, repoRoot, ['rev-parse', '--verify', '--quiet', refExpr], signal)
  const commit = verify.output.trim()
  return verify.ok && COMMIT_HEX_RE.test(commit) ? commit : undefined
}

export async function resolveMergeReferenceHead(ports: WorktreeNodePorts, query: MergeReferenceQuery): Promise<string> {
  const redact = redactOf(ports)
  const { nodeId, repoRoot, mainHead, mergedInto, baseBranch, signal } = query
  if (mergedInto !== undefined) {
    const commit = await verifyCommitRef(ports, nodeId, repoRoot, `${mergedInto}^{commit}`, signal)
    if (commit === undefined) {
      throw new HelmxError(
        'validation_error',
        `mergedInto 指向的分支或提交不存在：${redact(mergedInto)}（不回退主工作树，操作中止）`,
        400,
        { mergedInto: redact(mergedInto) },
      )
    }
    return commit
  }
  if (baseBranch) {
    const commit = await verifyCommitRef(ports, nodeId, repoRoot, `refs/heads/${baseBranch}^{commit}`, signal)
    if (commit !== undefined) return commit
  }
  return mainHead
}

export async function countUnmergedCommits(
  ports: WorktreeNodePorts,
  nodeId: string,
  repoRoot: string,
  referenceHead: string,
  branch: string,
  signal?: AbortSignal,
): Promise<number> {
  const unmerged = await gitExec(ports, nodeId, repoRoot, ['rev-list', '--count', `${referenceHead}..${branch}`], signal)
  if (!unmerged.ok) {
    throw checkFailed(
      `无法确认分支 ${branch} 相对参考提交 ${referenceHead} 的未合入提交（git rev-list 失败，清理中止）：\n${unmerged.output.trim()}`,
      { referenceHead, branch, output: unmerged.output.slice(0, 2000) },
    )
  }
  return Number.parseInt(unmerged.output.trim(), 10) || 0
}
