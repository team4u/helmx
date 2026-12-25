/**
 * 原生 spawn isolation: worktree 分配、并发互斥、resume、嵌套派生、元信息安全与 inspect 只读检视测试。
 */
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { assertSameDir, assertSiblingWorktreeDir, gitConfigExecutablePath, nativePathFromShellOutput, removeDirSync } from '@helmx/test-kit/node'
import { HelmxError, type AgentExecutionInfo } from '@helmx/protocol'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterAll, beforeAll, describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { SecretStash } from '@helmx/kernel'
import { WorktreeAllocator, type ManagedWorktreeRecord } from '../src/worktree/worktree.js'
import { WORKTREES_KV_NAMESPACE } from '../src/worktree/worktree-store.js'
import { resolveWorktreeContextSection } from '../src/worktree/worktree-context.js'
import { extractWorktreeExecutionMeta } from '../src/contracts.js'
import { MemoryKvStore, createGitTemplate, createMemoryWorktreeKv, type GitTemplate } from './helpers/plugin-test-env.js'
import {
  assertHelmxReject,
  bareAllocator,
  bareFabricOf,
  childPromptText,
  dirnameOf,
  localNodePorts,
  openSpawnHarness,
  rawRecords,
  spawnOneWorktreeRecord,
  stubChunkedExec,
} from './helpers/native-worktree-harness.js'

let rootDir: string
let gitTemplate: GitTemplate

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'helmx-native-worktree-alloc-'))
  gitTemplate = createGitTemplate('helmx-native-wt-alloc-tpl-')
})
afterAll(() => { gitTemplate.cleanup(); removeDirSync(rootDir) })

const makeGitRepo = (dir: string) => gitTemplate.cloneTo(dir)

async function withHarness(name: string, fn: (ctx: { dir: string; repo: string; th: Awaited<ReturnType<typeof openSpawnHarness>> }) => Promise<void>, repoOverride?: (dir: string) => string) {
  const dir = join(rootDir, name)
  const repo = repoOverride ? repoOverride(dir) : makeGitRepo(join(dir, 'repo'))
  const th = await openSpawnHarness(repo, join(dir, 'data'))
  try { await fn({ dir, repo, th }) } finally { await th.close() }
}

const stubPath = 'C:\\dev space\\wt'
const stubId = `local:${stubPath}`

function makeStubInspectAllocator(stub: ReturnType<typeof stubChunkedExec>, base: string) {
  const docs = new MemoryKvStore()
  docs.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, stubId, {
    id: stubId, nodeId: 'local', repoRoot: 'C:\\dev space\\repo', path: stubPath, branch: 'stub-branch',
    baseCommit: base, dirtySource: false, parentConversationId: 1, origin: 'native', status: 'active', createdAt: Date.now(),
  })
  return new WorktreeAllocator({
    exec: stub.exec,
    nodeExists: async () => ({ ok: true, value: true }),
    nodeCanonicalPath: async (_nodeId, path) => ({ ok: true, value: path }),
    inspectPathUsage: async () => { throw new HelmxError('unsupported', 'inspect 用例不扫描进程占用', 501) },
    kv: createMemoryWorktreeKv(docs),
  })
}

describe('原生 isolation: worktree 分配、并发、边界、resume 与嵌套', () => {
  it('创建 worktree 与 helmx/spawn-*、gate 在树内执行、并发 4 allocate 无锁冲突、dirty 提示与 resume 续接/冲突/缺失', async () => {
    await withHarness('t1-core', async ({ dir, repo, th }) => {
      let resolved: AgentExecutionInfo | undefined
      th.faux.setResponses([
        fauxAssistantMessage([fauxToolCall('bash', { command: 'pwd && git branch --show-current' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('任务完成'),
      ])
      const result = await th.spawnIsolated({
        parentConversationId: 1, prompt: '在 worktree 里执行 pwd', isolation: 'worktree',
        gate: 'pwd > .helmx-gate-pwd.txt && test -f README.md && git rev-parse --is-inside-work-tree | grep -qx true',
        onResolved: (info: AgentExecutionInfo) => { resolved = info },
      })
      assert.equal(result, '任务完成')
      const wt = extractWorktreeExecutionMeta(resolved!).worktree!
      assert.ok(wt.branch.startsWith('helmx/spawn-') && existsSync(join(wt.path, 'README.md')) && existsSync(join(wt.path, '.helmx-gate-pwd.txt')) && !existsSync(join(repo, '.helmx-gate-pwd.txt')))
      assertSiblingWorktreeDir(dir, wt.path)
      assertSameDir(nativePathFromShellOutput(readFileSync(join(wt.path, '.helmx-gate-pwd.txt'), 'utf8').trim()), wt.path)
      const childId = resolved!.conversationId!
      assert.equal(th.mirrors.get(childId)?.cwd, wt.path)
      const prompt = await childPromptText(th.harness, childId)
      assert.ok(prompt.includes('在 worktree 里执行 pwd') && !prompt.includes('<worktree_context>'))
      const rec = th.allocator.findActive({ path: wt.path })!
      assert.ok(rec.origin === 'native' && !rec.dirtySource && /^[0-9a-f]{40}$/.test(rec.baseCommit) && resolveWorktreeContextSection(rec)?.text.includes('git commit'))

      // resume 续接沿用原树 / 冲突 cwd / 目录缺失
      let resumedWt: { path: string; branch: string } | undefined
      th.faux.setResponses([fauxAssistantMessage('续接完成')])
      assert.equal(await th.spawnIsolated({ parentConversationId: 1, prompt: '续接', resume: String(childId), onResolved: (i: AgentExecutionInfo) => { resumedWt = extractWorktreeExecutionMeta(i).worktree } }), '续接完成')
      assert.deepEqual([resumedWt?.path, resumedWt?.branch, th.mirrors.size], [wt.path, wt.branch, 1])
      await assertHelmxReject(() => th.spawnIsolated({ parentConversationId: 1, prompt: '续接', resume: String(childId), cwd: '/tmp/conflicting-cwd' }), 'resume_cwd_conflict', (e) => assert.ok(e.message.includes(wt.path)))
      removeDirSync(wt.path)
      await assertHelmxReject(() => th.spawnIsolated({ parentConversationId: 1, prompt: '续接', resume: String(childId) }), 'worktree_missing')

      // 并发 4 allocate 无 config.lock 冲突
      const recs = await Promise.all([1, 2, 3, 4].map((i) => th.allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1, labelHint: `p${i}` })))
      assert.deepEqual([new Set(recs.map((r) => r.path)).size, new Set(recs.map((r) => r.branch)).size], [4, 4])

      // dirty 源仓库提示
      writeFileSync(join(repo, 'uncommitted.txt'), 'dirty\n')
      th.faux.setResponses([fauxAssistantMessage('完成')])
      const dirty = await spawnOneWorktreeRecord(th, { prompt: 'dirty 源任务' })
      assert.ok(dirty.record.dirtySource && !existsSync(join(dirty.record.path, 'uncommitted.txt')) && resolveWorktreeContextSection(dirty.record)?.text.includes('不包含源工作区未提交的改动'))
    })
  })

  it('非 Git / 不存在路径 / 普通文件拒绝、嵌套同级分配与 detached HEAD、机密拒绝与 4 条 git 预检', async () => {
    // 非 Git & 缺失/文件 cwd
    await withHarness('t3-plain', async ({ dir, repo: notRepo, th }) => {
      await assertHelmxReject(() => th.allocator.allocate({ nodeId: 'local', sourceCwd: notRepo, parentConversationId: 1 }), 'not_a_git_repo', (e) => assert.ok(e.message.includes(notRepo)))
      await assertHelmxReject(() => th.spawnIsolated({ parentConversationId: 1, prompt: 't', isolation: 'worktree' }), 'not_a_git_repo')
      const regularFile = join(dir, 'regular-file')
      writeFileSync(regularFile, 'x\n')
      for (const target of [join(dir, 'does-not-exist'), regularFile]) {
        await assertHelmxReject(() => th.allocator.allocate({ nodeId: 'local', sourceCwd: target, parentConversationId: 1 }), 'cwd_not_found', (e) => assert.ok(e.status === 400 && e.message.includes('"local" refers to the Hub process host')))
        await assertHelmxReject(() => th.spawnIsolated({ parentConversationId: 1, prompt: 't', cwd: target, isolation: 'worktree' }), 'cwd_not_found', (e) => assert.equal(e.status, 400))
      }
      assert.equal(th.mirrors.size, 0)
    }, (dir) => { const p = join(dir, 'plain'); mkdirSync(p, { recursive: true }); return p })

    // 嵌套分配 + detached HEAD + 4 git calls + 非常规布局
    const dir = join(rootDir, 't12-23')
    const repo = makeGitRepo(join(dir, 'repo'))
    const subDir = join(repo, 'nested', 'module')
    mkdirSync(subDir, { recursive: true })
    const basePorts = localNodePorts()
    const gitCalls: string[][] = []
    const sharedKv = new MemoryKvStore()
    const counting = new WorktreeAllocator({
      ...basePorts,
      exec: async (n, c, a, o) => { gitCalls.push([...a]); return basePorts.exec(n, c, a, o) },
      inspectPathUsage: (n, p, s) => bareFabricOf().execution.inspectPathUsage(n, p, s),
      kv: createMemoryWorktreeKv(sharedKv),
    })
    const parent = await counting.allocate({ nodeId: 'local', sourceCwd: subDir, parentConversationId: 1 })
    assertSameDir(parent.repoRoot, repo)
    assert.deepEqual([parent.baseBranch, parent.dirtySource, gitCalls.length], ['main', false, 4])

    const allocator = bareAllocator(sharedKv)
    writeFileSync(join(parent.path, 'parent-work.txt'), 'x\n')
    execFileSync('git', ['add', '.'], { cwd: parent.path })
    execFileSync('git', ['commit', '-qm', 'parent work'], { cwd: parent.path })
    const parentHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: parent.path, encoding: 'utf8' }).trim()
    const child = await allocator.allocate({ nodeId: 'local', sourceCwd: parent.path, parentConversationId: 1 })
    assertSameDir(child.repoRoot, repo)
    assert.deepEqual([child.baseCommit, child.baseBranch, child.parentWorktreeId, dirnameOf(child.path), existsSync(join(child.path, 'parent-work.txt'))], [parentHead, parent.branch, parent.id, dirnameOf(parent.path), true])

    execFileSync('git', ['checkout', '-q', '--detach'], { cwd: repo })
    assert.equal((await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })).baseBranch, undefined)

    const [bareDir, sepWork, unbornDir] = [join(dir, 'bare.git'), join(dir, 'sep-work'), join(dir, 'unborn')]
    execFileSync('git', ['init', '-q', '--bare', bareDir])
    execFileSync('git', ['init', '-q', `--separate-git-dir=${join(dir, 'sep-git')}`, sepWork])
    execFileSync('git', ['init', '-q', '-b', 'main', unbornDir])
    for (const [target, code] of [[bareDir, 'worktree_unsupported_layout'], [sepWork, 'worktree_unsupported_layout'], [unbornDir, 'worktree_failed']] as const) {
      await assertHelmxReject(() => allocator.allocate({ nodeId: 'local', sourceCwd: target, parentConversationId: 1 }), code)
    }

    // 机密路径/分支名拒绝
    const secDir = join(rootDir, 't13-sec')
    const secRepo = makeGitRepo(join(secDir, 'repo'))
    const docs = new MemoryKvStore()
    const SECRET = '{{SECRET_wt99}}'
    const secAlloc = bareAllocator(docs, { redact: (t) => t.replaceAll(SECRET, '***') })
    const secretRepoRoot = join(secDir, `repo-${SECRET}`)
    execFileSync('git', ['clone', '-q', secRepo, secretRepoRoot], { cwd: secDir })
    await assertHelmxReject(() => secAlloc.allocate({ nodeId: 'local', sourceCwd: secretRepoRoot, parentConversationId: 1 }), 'worktree_metadata_secret', (e) => assert.ok(!e.message.includes(SECRET)))
    execFileSync('git', ['checkout', '-q', '-b', `dev-${SECRET}`], { cwd: secRepo })
    await assertHelmxReject(() => secAlloc.allocate({ nodeId: 'local', sourceCwd: secRepo, parentConversationId: 1 }), 'worktree_metadata_secret', (e) => assert.ok(!e.message.includes(SECRET)))
    assert.equal(rawRecords(docs).length, 0)
  })
})

describe('inspect 只读检视：脱敏、diff 驱动隔离、失效基线与受限分块采集', () => {
  it('真实 git：切换分支仍可检视，目录消失或被同基线同名分支的另一仓占用时不读取差异', async () => {
    const dir = join(rootDir, 'inspect ownership')
    const repo = makeGitRepo(join(dir, 'main repo'))
    const allocator = bareAllocator(new MemoryKvStore())
    const { id: worktreeId, path, branch, baseCommit } = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
    const inspect = () => allocator.inspect({ worktreeId })
    const file = () => allocator.inspectFile({ worktreeId, filePath: 'draft.txt' })
    const git = (...args: string[]) => execFileSync('git', args, { cwd: path, encoding: 'utf8' }).trim()

    git('checkout', '-qb', 'other-branch')
    writeFileSync(join(path, 'draft.txt'), 'original\n')
    const changed = await inspect()
    assert.deepEqual([changed.currentBranch, changed.branchChanged], ['other-branch', true])
    assert.equal((await file()).kind, 'untracked')
    git('checkout', '-q', branch)
    renameSync(path, join(dir, 'moved'))
    assert.equal((await inspect()).unavailableReason, 'directory_missing')
    await assertHelmxReject(file, 'worktree_missing')

    makeGitRepo(path)
    git('checkout', '-qb', branch)
    assert.equal(git('rev-parse', 'HEAD'), baseCommit)
    assert.ok(execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' }).includes(`branch refs/heads/${branch}`))
    writeFileSync(join(path, 'draft.txt'), 'foreign\n')
    for (const probe of [inspect, file]) {
      await assertHelmxReject(probe, 'worktree_mismatch', e => assert.equal(e.status, 409))
    }
  })

  it('真实 git：脱敏、--no-ext-diff/--no-textconv 隔离与失效 baseCommit 拒绝', async () => {
    const dir = join(rootDir, 't16-17')
    const repo = makeGitRepo(join(dir, 'repo'))
    const driverMarker = join(dir, 'ext-diff-invoked')
    const textconvMarker = join(dir, 'textconv-invoked')
    writeFileSync(join(dir, 'fake-driver.sh'), `#!/bin/sh\ntouch '${driverMarker}'\necho DRIVER-RAN\n`)
    writeFileSync(join(dir, 'fake-textconv.sh'), `#!/bin/sh\ntouch '${textconvMarker}'\necho TEXCONV-RAN\n`)
    chmodSync(join(dir, 'fake-driver.sh'), 0o755)
    chmodSync(join(dir, 'fake-textconv.sh'), 0o755)
    writeFileSync(join(repo, 'note.txt'), 'note-v1\n')
    writeFileSync(join(repo, 'data.bin'), 'BINOLD\n')
    writeFileSync(join(repo, '.gitattributes'), '*.txt diff=helmxtest\n*.bin diff=helmxtext\n')
    const gitR = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
    gitR(['add', '.']); gitR(['commit', '-qm', 'attrs'])
    gitR(['config', 'diff.helmxtest.command', gitConfigExecutablePath(join(dir, 'fake-driver.sh'))])
    gitR(['config', 'diff.helmxtext.textconv', gitConfigExecutablePath(join(dir, 'fake-textconv.sh'))])

    const docs = new MemoryKvStore()
    const stash = new SecretStash()
    const secret = 'sk-live-9f2e7c41d8ab54'
    const release = stash.addRedaction(secret)
    const allocator = bareAllocator(docs, { redact: (t) => stash.redact(t) })
    const rec = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
    writeFileSync(join(rec.path, 'creds.txt'), `token=${secret}\n`)
    execFileSync('git', ['add', 'creds.txt'], { cwd: rec.path })
    execFileSync('git', ['commit', '-qm', 'feat: add creds'], { cwd: rec.path })
    writeFileSync(join(rec.path, `${secret}.txt`), 'untracked\n')
    writeFileSync(join(rec.path, 'note.txt'), 'note-v2\n')
    writeFileSync(join(rec.path, 'data.bin'), 'BINNEW-PAYLOAD-XYZ\n')

    const sum = await allocator.inspect({ worktreeId: rec.id })
    assert.ok(sum.exists && sum.commits.some((c) => c.subject.includes('add creds')) && sum.files.some((f) => f.path.includes('[REDACTED]') && f.untracked) && sum.files.every((f) => !f.path.includes(secret)))
    const credDiff = await allocator.inspectFile({ worktreeId: rec.id, filePath: 'creds.txt' })
    assert.ok(credDiff.kind === 'diff' && credDiff.hunks.flatMap((h) => h.rows.map((r) => r.text)).join('\n').includes('[REDACTED]'))
    const binDiff = await allocator.inspectFile({ worktreeId: rec.id, filePath: 'data.bin' })
    assert.ok(binDiff.kind === 'diff' && !existsSync(driverMarker) && !existsSync(textconvMarker))
    assert.ok(binDiff.hunks.flatMap((h) => h.rows.map((r) => r.text)).join('\n').includes('BINNEW-PAYLOAD-XYZ'))
    execFileSync('git', ['diff', rec.baseCommit], { cwd: rec.path, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
    assert.ok(existsSync(driverMarker) && existsSync(textconvMarker))
    release()

    const stored = docs.getParsed<ManagedWorktreeRecord>('builtin:worktree', WORKTREES_KV_NAMESPACE, rec.id)!
    docs.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, rec.id, { ...stored, baseCommit: 'deadbeef'.repeat(5) })
    allocator.invalidateCache()
    await assertHelmxReject(() => allocator.inspect({ worktreeId: rec.id }), 'worktree_check_failed', (e) => assert.match(e.message, /bad object|unknown revision|fatal/i))
  })

  const base = 'a1b2c3d4'.repeat(5), head = 'e5f6a7b8'.repeat(5)
  const mainEntry = `worktree C:/dev space/repo\0HEAD ${base}\0branch refs/heads/main\0\0`
  const treeEntry = `worktree C:/dev space/wt\0HEAD ${head}\0branch refs/heads/stub-branch\0\0`
  const listCommand = 'worktree list --porcelain -z'
  const rootProbe = 'rev-parse --path-format=absolute --is-bare-repository --git-common-dir --show-toplevel'
  const authority: Record<string, string> = {
    'rev-parse --path-format=absolute --git-common-dir': 'C:/dev space/repo/.git\r\n',
    [listCommand]: mainEntry + treeEntry,
    [rootProbe]: 'false\r\nC:\\dev space\\repo\\.git\r\nC:/dev space/wt\r\n',
  }

  it('受控 exec：Windows 登记缺失、可修剪、树根不符或探测输出残缺时，摘要和文件均在读取差异前中止', async () => {
    for (const [invalid, code] of [
      [{ [listCommand]: mainEntry }, 'worktree_mismatch'],
      [{ [listCommand]: mainEntry + treeEntry.slice(0, -1) + 'prunable broken link\0\0' }, 'worktree_mismatch'],
      [{ [rootProbe]: 'false\nC:/dev space/repo/.git\nC:/dev space\n' }, 'worktree_mismatch'],
      [{ [rootProbe]: 'false\n' }, 'worktree_check_failed'],
    ] as const) {
      const responses: Record<string, string> = { ...authority, ...invalid }
      const rejected = stubChunkedExec(args => ({ output: responses[args.join(' ')] ?? '' }))
      const allocator = makeStubInspectAllocator(rejected, base)
      await assertHelmxReject(() => allocator.inspect({ worktreeId: stubId }), code)
      await assertHelmxReject(() => allocator.inspectFile({ worktreeId: stubId, filePath: 'big.ts' }), code)
      assert.ok(rejected.seen.every(args => args.includes('rev-parse') || args.includes('worktree')))
    }
  })

  it('受控 exec：-z 截断超 500 文件、inspectFile 行预算拒绝与 git 失败诊断 2000 字符截断', async () => {
    const diffBase = `diff --no-ext-diff --no-textconv --find-renames ${base}`
    const statusTokens = [`# branch.oid ${head}`, '# branch.head stub-branch', '1 .M N... 100644 100644 100644 aaaaaaaa bbbbbbbb big.ts', ...Array.from({ length: 550 }, (_, i) => `? file-${String(i).padStart(3, '0')}.txt`)]
    const responses: Record<string, string> = {
      'status --porcelain=v2 --branch --untracked-files=all -z': `${statusTokens.join('\0')}\0`,
      'status --porcelain=v2 --branch --untracked-files=all -z -- huge.ts': `# branch.oid ${head}\0# branch.head stub-branch\0`,
      'status --porcelain=v2 --branch --untracked-files=all -z -- big.ts': [`# branch.oid ${head}`, '# branch.head stub-branch', '1 .M N... 100644 100644 100644 aaaaaaaa bbbbbbbb big.ts', ''].join('\0'),
      [`rev-list --count ${base}..${head}`]: '3\n',
      ...authority,
      [`rev-list --count ${base}..stub-branch`]: '3\n',
      [`${diffBase} --numstat -z`]: '2\t1\tbig.ts\0',
      [`${diffBase} --name-status -z`]: 'M\0big.ts\0',
      [`${diffBase} --numstat -z -- huge.ts`]: '5000\t10\thuge.ts\0',
      [`${diffBase} --name-status -z -- huge.ts`]: 'M\0huge.ts\0',
      [`${diffBase} --numstat -z -- big.ts`]: '1\t0\tbig.ts\0',
      [`${diffBase} --name-status -z -- big.ts`]: 'M\0big.ts\0',
      [`${diffBase} -U3 -- big.ts`]: 'diff --git a/big.ts b/big.ts\n--- a/big.ts\n+++ b/big.ts\n@@ -1,1 +1,2 @@\n line1\n+line2\n',
    }
    const stub = stubChunkedExec((args) => {
      const k = args.join(' ')
      if (k in responses) return { output: responses[k]! }
      if (k.startsWith('log --no-show-signature -z --max-count=51')) return { output: `${head}\x1f${head.slice(0, 7)}\x1ffeat: stub\x1fTester\x1f1700000000\0` }
      return { output: '', exitCode: 1 }
    })
    stub.setChunkSize(7)
    const alloc = makeStubInspectAllocator(stub, base)
    const res = await alloc.inspect({ worktreeId: stubId })
    assert.deepEqual([res.summary.dirtyFileCount, res.summary.untrackedCount, res.files.length, res.filesTruncated, res.commitsAhead, res.unmergedCommits], [551, 550, 500, true, 3, 3])
    assert.equal(stub.seen.filter((a) => a.includes('diff') && !a.includes('--numstat') && !a.includes('--name-status')).length, 0)

    const huge = await alloc.inspectFile({ worktreeId: stubId, filePath: 'huge.ts' })
    assert.ok(huge.kind === 'too_large' && huge.reason === 'line_budget_exceeded' && huge.additions === 5000)
    const big = await alloc.inspectFile({ worktreeId: stubId, filePath: 'big.ts' })
    assert.ok(big.kind === 'diff' && big.hunks.length === 1)
    assert.ok(stub.seen.filter((a) => a.includes('diff')).every((argv) => argv.includes('--no-ext-diff') && argv.includes('--no-textconv')))

    assert.equal(stub.seen.filter(args => args.includes('list')).length, 3)
    assert.equal(stub.seen.filter(args => args.includes('--show-toplevel')).length, 3)

    const failStub = stubChunkedExec((args) => {
      const k = args.join(' ')
      if (k === 'status --porcelain=v2 --branch --untracked-files=all -z') return { output: `# branch.oid ${head}\0# branch.head stub-branch\0` }
      if (k in authority) return { output: authority[k]! }
      if (k.startsWith('rev-list') || k.startsWith('diff') || k.startsWith('log')) return { output: `fatal: bad object ${base}\n${'x'.repeat(3000)}`, exitCode: 128 }
      return { output: '' }
    })
    await assertHelmxReject(() => makeStubInspectAllocator(failStub, base).inspect({ worktreeId: stubId }), 'worktree_check_failed', (e) => {
      assert.ok(/bad object/.test(e.message) && e.message.length < 3000 && (e.details as { output?: string })?.output?.length === 2000)
    })
  })
})
