/**
 * 原生 spawn isolation: worktree 分配、并发互斥、resume、嵌套派生、元信息安全与 inspect 只读检视测试。
 */
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { assertSiblingWorktreeDir, assertSameDir, gitConfigExecutablePath, nativePathFromShellOutput, removeDirSync } from '@helmx/test-kit/node'
import { HelmxError, type AgentExecutionInfo } from '@helmx/protocol'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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
import { createGitTemplate, createMemoryWorktreeKv, MemoryKvStore, type GitTemplate } from './helpers/plugin-test-env.js'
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

afterAll(() => {
  gitTemplate.cleanup()
  removeDirSync(rootDir)
})

const makeGitRepo = (dir: string) => gitTemplate.cloneTo(dir)

async function withHarness(name: string, fn: (ctx: { dir: string; repo: string; th: Awaited<ReturnType<typeof openSpawnHarness>> }) => Promise<void>, repoOverride?: (dir: string) => string): Promise<void> {
  const dir = join(rootDir, name)
  const repo = repoOverride ? repoOverride(dir) : makeGitRepo(join(dir, 'repo'))
  const th = await openSpawnHarness(repo, join(dir, 'data'))
  try {
    await fn({ dir, repo, th })
  } finally {
    await th.close()
  }
}

function makeStubInspectAllocator(stub: ReturnType<typeof stubChunkedExec>, base: string): WorktreeAllocator {
  const docs = new MemoryKvStore()
  docs.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, 'local:/wt', {
    id: 'local:/wt', nodeId: 'local', repoRoot: '/repo', path: '/wt', branch: 'stub-branch',
    baseCommit: base, dirtySource: false, parentConversationId: 1, origin: 'native', status: 'active', createdAt: Date.now(),
  })
  return new WorktreeAllocator({
    exec: stub.exec as never,
    nodeExists: async () => ({ ok: true, value: true }) as never,
    nodeCanonicalPath: async () => ({ ok: true, value: '/wt' }) as never,
    inspectPathUsage: async () => { throw new HelmxError('unsupported', 'inspect 用例不扫描进程占用', 501) },
    kv: createMemoryWorktreeKv(docs),
  })
}

describe('原生 isolation: worktree 基础链路', () => {
  it('创建真实 worktree 与 helmx/spawn-* 分支；onResolved 回传 worktree；子会话与 gate 均在 worktree 内执行', async () => {
    await withHarness('t1', async ({ dir, th }) => {
      let resolved: AgentExecutionInfo | undefined
      th.faux.setResponses([
        fauxAssistantMessage([fauxToolCall('bash', { command: 'pwd && git branch --show-current' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('任务完成'),
      ])
      const result = await th.spawnIsolated({
        parentConversationId: 1, prompt: '在 worktree 里执行 pwd', isolation: 'worktree',
        gate: 'test -f README.md && git rev-parse --is-inside-work-tree | grep -qx true',
        onResolved: (info: AgentExecutionInfo) => { resolved = info },
      } as never)
      assert.equal(result, '任务完成')

      const resolvedWt = resolved ? extractWorktreeExecutionMeta(resolved).worktree : undefined
      assert.ok(resolvedWt)
      assert.ok(resolvedWt.branch.startsWith('helmx/spawn-'))
      assertSiblingWorktreeDir(dir, resolvedWt.path)
      assert.ok(existsSync(resolvedWt.path) && existsSync(join(resolvedWt.path, 'README.md')))
      assert.equal(resolved!.effectiveCwd, resolvedWt.path)

      const childId = resolved!.conversationId!
      assert.ok(childId > 0)
      assert.equal(th.mirrors.get(childId)?.cwd, resolvedWt.path)
      const prompt = await childPromptText(th.harness, childId)
      assert.ok(prompt.includes('在 worktree 里执行 pwd') && !prompt.includes('<worktree_context>'))

      const rec = th.allocator.findActive({ path: resolvedWt.path })
      assert.ok(rec)
      const section = resolveWorktreeContextSection(rec)
      assert.ok(section && section.text.includes('<worktree_context>') && section.text.includes('git add') && section.text.includes('git commit'))
      assert.equal(rec.branch, resolvedWt.branch)
      assert.equal(rec.origin, 'native')
      assert.equal(rec.dirtySource, false)
      assert.ok(/^[0-9a-f]{40}$/.test(rec.baseCommit))
    })
  })

  it('gate 真实在 worktree 目录内执行（pwd 校验 + 文件存在性校验）', async () => {
    await withHarness('t1-gate', async ({ repo, th }) => {
      th.faux.setResponses([fauxAssistantMessage('gate 取证完成')])
      let wtPath = ''
      await th.spawnIsolated({
        parentConversationId: 1, prompt: 'gate 取证', isolation: 'worktree',
        gate: 'pwd > .helmx-gate-pwd.txt && test -f README.md',
        onResolved: (info: AgentExecutionInfo) => { wtPath = extractWorktreeExecutionMeta(info).worktree?.path ?? '' },
      } as never)
      assert.ok(wtPath !== '' && existsSync(join(wtPath, '.helmx-gate-pwd.txt')))
      assertSameDir(nativePathFromShellOutput(readFileSync(join(wtPath, '.helmx-gate-pwd.txt'), 'utf8').trim()), wtPath)
      assert.ok(!existsSync(join(repo, '.helmx-gate-pwd.txt')))
    })
  })
})

describe('并发 worktree 分配（per-repo mutex）', () => {
  it('Promise.all 同时 4 个 allocate：全部成功创建，无 config.lock 冲突', async () => {
    await withHarness('t2', async ({ repo, th }) => {
      const records = await Promise.all([1, 2, 3, 4].map((i) =>
        th.allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1, labelHint: `p${i}` }),
      ))
      assert.equal(new Set(records.map((r) => r.path)).size, 4)
      assert.equal(new Set(records.map((r) => r.branch)).size, 4)
      for (const r of records) assert.ok(existsSync(r.path) && r.branch.startsWith('helmx/spawn-'))
    })
  })
})

describe('非 Git 目录与缺失目录显式拒绝', () => {
  it('非 Git 目录：allocate 与 spawnIsolated 均抛 not_a_git_repo 且不派生子会话', async () => {
    await withHarness('t3', async ({ repo: notRepo, th }) => {
      await assertHelmxReject(() => th.allocator.allocate({ nodeId: 'local', sourceCwd: notRepo, parentConversationId: 1 }), 'not_a_git_repo', (err) => {
        assert.ok(err.message.includes(notRepo))
      })
      th.faux.setResponses([fauxAssistantMessage('不应到达')])
      await assertHelmxReject(() => th.spawnIsolated({ parentConversationId: 1, prompt: '任务', isolation: 'worktree' } as never), 'not_a_git_repo')
      assert.equal(th.mirrors.size, 0)
    }, (dir) => {
      const plain = join(dir, 'plain')
      mkdirSync(plain, { recursive: true })
      return plain
    })
  })

  it('allocate 与 isolation: worktree 在不存在目录或普通文件处抛 cwd_not_found（含 local 宿主机提示），不误报 not_a_git_repo', async () => {
    await withHarness('t3c', async ({ dir, th }) => {
      const missing = join(dir, 'does-not-exist')
      const regularFile = join(dir, 'regular-file')
      writeFileSync(regularFile, 'not a dir\n')
      for (const targetPath of [missing, regularFile]) {
        await assertHelmxReject(() => th.allocator.allocate({ nodeId: 'local', sourceCwd: targetPath, parentConversationId: 1 }), 'cwd_not_found', (err) => {
          assert.equal(err.status, 400)
          assert.deepEqual(err.details, { nodeId: 'local', sourceCwd: targetPath })
          assert.ok(err.message.includes('"local" refers to the Hub process host (not the Docker host if Hub runs in a container)'))
        })
        await assertHelmxReject(() => th.spawnIsolated({ parentConversationId: 1, prompt: '任务', cwd: targetPath, isolation: 'worktree' } as never), 'cwd_not_found', (err) => {
          assert.equal(err.status, 400)
        })
      }
      assert.equal(th.mirrors.size, 0)
    })
  })
})

describe('dirty 源仓库诚实提示', () => {
  it('dirtySource 如实记录；before_turn 段落含 <worktree_context>（dirty 提示 + 提交提醒）且 prompt 不重复注入', async () => {
    await withHarness('t4', async ({ repo, th }) => {
      writeFileSync(join(repo, 'uncommitted.txt'), 'dirty\n')
      th.faux.setResponses([fauxAssistantMessage('完成')])
      const { childId, record } = await spawnOneWorktreeRecord(th, { prompt: 'dirty 源任务' })
      assert.equal(record.dirtySource, true)
      assert.ok(!existsSync(join(record.path, 'uncommitted.txt')))
      assert.ok(!(await childPromptText(th.harness, childId)).includes('<worktree_context>'))
      const section = resolveWorktreeContextSection(record)
      assert.ok(section && section.text.includes('<worktree_context>') && section.text.includes('不包含源工作区未提交的改动') && section.text.includes(record.branch))
    })
  })
})

describe('resume 续接绑定 worktree 的子会话', () => {
  it('沿用原 worktree 不二次创建；冲突 cwd 抛 resume_cwd_conflict；目录缺失抛 worktree_missing', async () => {
    await withHarness('t5', async ({ th }) => {
      th.faux.setResponses([fauxAssistantMessage('第一轮')])
      const { childId, record } = await spawnOneWorktreeRecord(th, { prompt: '第一轮' })

      // 1) 正常 resume：严格沿用原 worktree
      let resumedWt: { path: string; branch: string } | undefined
      th.faux.setResponses([fauxAssistantMessage('续接完成')])
      const second = await th.spawnIsolated({
        parentConversationId: 1, prompt: '续接', resume: String(childId),
        onResolved: (info: AgentExecutionInfo) => { resumedWt = extractWorktreeExecutionMeta(info).worktree },
      } as never)
      assert.equal(second, '续接完成')
      assert.deepEqual([resumedWt?.path, resumedWt?.branch], [record.path, record.branch])
      assert.equal(th.mirrors.size, 1)
      assert.ok(!(await childPromptText(th.harness, childId)).includes('<worktree_context>'))
      assert.ok(resolveWorktreeContextSection(th.allocator.getForConversation(childId))?.text.includes('<worktree_context>'))

      // 2) 冲突 cwd -> resume_cwd_conflict
      await assertHelmxReject(
        () => th.spawnIsolated({ parentConversationId: 1, prompt: '续接', resume: String(childId), cwd: '/tmp/conflicting-cwd' } as never),
        'resume_cwd_conflict',
        (err) => assert.ok(err.message.includes(record.path)),
      )

      // 3) 目录外部被删 -> worktree_missing
      removeDirSync(record.path)
      await assertHelmxReject(
        () => th.spawnIsolated({ parentConversationId: 1, prompt: '续接', resume: String(childId) } as never),
        'worktree_missing',
      )
    })
  })
})

describe('从已有 worktree 再派生（嵌套隔离）与多级 baseBranch', () => {
  it('sourceCwd 为隔离 worktree 时同级分配不嵌套；baseCommit/baseBranch/parentWorktreeId 准确；detached HEAD 不记录 baseBranch', async () => {
    const dir = join(rootDir, 't12')
    const repo = makeGitRepo(join(dir, 'repo'))
    const allocator = bareAllocator(new MemoryKvStore())
    try {
      const parent = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
      writeFileSync(join(parent.path, 'parent-work.txt'), 'x\n')
      execFileSync('git', ['add', '.'], { cwd: parent.path })
      execFileSync('git', ['commit', '-qm', 'parent work'], { cwd: parent.path })
      const parentHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: parent.path, encoding: 'utf8' }).trim()

      const child = await allocator.allocate({ nodeId: 'local', sourceCwd: parent.path, parentConversationId: 1 })
      assertSameDir(child.repoRoot, repo)
      assert.equal(child.baseCommit, parentHead)
      assert.equal(parent.baseBranch, 'main')
      assert.equal(parent.parentWorktreeId, undefined)
      assert.equal(child.baseBranch, parent.branch)
      assert.equal(child.parentWorktreeId, parent.id)
      assert.equal(dirnameOf(child.path), dirnameOf(parent.path))
      assert.ok(existsSync(join(child.path, 'parent-work.txt')))

      // detached HEAD 源目录
      execFileSync('git', ['checkout', '-q', '--detach'], { cwd: repo })
      const detached = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
      assert.equal(detached.baseBranch, undefined)
      assert.ok(existsSync(detached.path))
    } finally {
      removeDirSync(dir)
    }
  })
})

describe('持久化元数据机密检查', () => {
  it('repoRoot 路径或 baseBranch 含已登记 secret 时均拒绝 worktree_metadata_secret 且不落库、不回显', async () => {
    const dir = join(rootDir, 't13-sec')
    const repo = makeGitRepo(join(dir, 'repo'))
    const docs = new MemoryKvStore()
    const SECRET = '{{SECRET_wt99}}'
    const allocator = bareAllocator(docs, { redact: (t) => t.replaceAll(SECRET, '***') })
    try {
      const secretRepoRoot = join(dir, `repo-${SECRET}`)
      execFileSync('git', ['clone', '-q', repo, secretRepoRoot], { cwd: dir })
      await assertHelmxReject(() => allocator.allocate({ nodeId: 'local', sourceCwd: secretRepoRoot, parentConversationId: 1 }), 'worktree_metadata_secret', (err) => {
        assert.ok(!err.message.includes(SECRET))
      })
      assert.equal(rawRecords(docs).length, 0)

      execFileSync('git', ['checkout', '-q', '-b', `dev-${SECRET}`], { cwd: repo })
      await assertHelmxReject(() => allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 }), 'worktree_metadata_secret', (err) => {
        assert.ok(!err.message.includes(SECRET))
      })
      assert.equal(rawRecords(docs).length, 0)
    } finally {
      removeDirSync(dir)
    }
  })
})

describe('inspect 只读检视：脱敏、diff 驱动隔离与失效基线（真实 git）', () => {
  it('diff/status 成功输出经 redact 脱敏；已失效 baseCommit 显式 worktree_check_failed', async () => {
    const dir = join(rootDir, 't16')
    const repo = makeGitRepo(join(dir, 'repo'))
    const docs = new MemoryKvStore()
    const stash = new SecretStash()
    const secret = 'sk-live-9f2e7c41d8ab54'
    const release = stash.addRedaction(secret)
    const allocator = bareAllocator(docs, { redact: (t) => stash.redact(t) })
    try {
      const record = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
      const git = (args: string[]) => execFileSync('git', args, { cwd: record.path, encoding: 'utf-8' })
      writeFileSync(join(record.path, 'creds.txt'), `token=${secret}\n`)
      git(['add', 'creds.txt'])
      git(['commit', '-qm', 'feat: add creds'])
      writeFileSync(join(record.path, `${secret}.txt`), 'untracked\n')

      const result = await allocator.inspect({ worktreeId: record.id })
      assert.equal(result.exists, true)
      assert.ok(result.commits.some((c) => c.subject.includes('add creds')))
      assert.ok(result.files.some((f) => f.path.includes('[REDACTED]') && f.untracked))
      assert.ok(result.files.every((f) => !f.path.includes(secret)))

      const fileDiff = await allocator.inspectFile({ worktreeId: record.id, filePath: 'creds.txt' })
      assert.equal(fileDiff.kind, 'diff')
      if (fileDiff.kind === 'diff') {
        const allText = fileDiff.hunks.flatMap((h) => h.rows.map((r) => r.text)).join('\n')
        assert.ok(allText.includes('[REDACTED]') && !allText.includes(secret))
      }
      release()

      // 篡改 baseCommit 为不可达提交 -> worktree_check_failed
      const stored = docs.getParsed<ManagedWorktreeRecord>('builtin:worktree', WORKTREES_KV_NAMESPACE, record.id)!
      docs.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, record.id, { ...stored, baseCommit: 'deadbeef'.repeat(5) })
      allocator.invalidateCache()
      await assertHelmxReject(() => allocator.inspect({ worktreeId: record.id }), 'worktree_check_failed', (err) => {
        assert.match(err.message, /bad object|unknown revision|fatal/i)
      })
    } finally {
      removeDirSync(dir)
    }
  })

  it('diff 固定 --no-ext-diff --no-textconv：自定义 diff 驱动与 textconv 过滤器均不触发（对照组可触发）', async () => {
    const dir = join(rootDir, 't17')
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
    const gitRepo = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
    gitRepo(['add', '.'])
    gitRepo(['commit', '-qm', 'add bin + attributes'])
    gitRepo(['config', 'diff.helmxtest.command', gitConfigExecutablePath(join(dir, 'fake-driver.sh'))])
    gitRepo(['config', 'diff.helmxtext.textconv', gitConfigExecutablePath(join(dir, 'fake-textconv.sh'))])

    const allocator = bareAllocator(new MemoryKvStore())
    try {
      const record = await allocator.allocate({ nodeId: 'local', sourceCwd: repo, parentConversationId: 1 })
      writeFileSync(join(record.path, 'note.txt'), 'note-v2\n')
      writeFileSync(join(record.path, 'data.bin'), 'BINNEW-PAYLOAD-XYZ\n')
      const summary = await allocator.inspect({ worktreeId: record.id })
      assert.ok(summary.exists && summary.files.some((f) => f.path === 'data.bin'))
      const fileDiff = await allocator.inspectFile({ worktreeId: record.id, filePath: 'data.bin' })
      assert.equal(fileDiff.kind, 'diff')
      assert.ok(!existsSync(driverMarker) && !existsSync(textconvMarker))
      if (fileDiff.kind === 'diff') {
        const allText = fileDiff.hunks.flatMap((h) => h.rows.map((r) => r.text)).join('\n')
        assert.ok(!allText.includes('DRIVER-RAN') && !allText.includes('TEXCONV-RAN') && allText.includes('BINNEW-PAYLOAD-XYZ'))
      }
      execFileSync('git', ['diff', record.baseCommit], { cwd: record.path, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
      assert.ok(existsSync(driverMarker) && existsSync(textconvMarker))
    } finally {
      removeDirSync(dir)
    }
  })
})

describe('inspect 受限采集与按需单文件预算（受控 exec 分块注入）', () => {
  it('inspect 仅跑 -z 元数据并截断超 500 文件；inspectFile 拦截超大行数；git 失败截断诊断输出', async () => {
    const base = 'a1b2c3d4'.repeat(5)
    const head = 'e5f6a7b8'.repeat(5)
    const diffBase = `diff --no-ext-diff --no-textconv --find-renames ${base}`
    const statusTokens = [
      `# branch.oid ${head}`, '# branch.head stub-branch',
      '1 .M N... 100644 100644 100644 aaaaaaaa bbbbbbbb big.ts',
      ...Array.from({ length: 550 }, (_, i) => `? file-${String(i).padStart(3, '0')}.txt`),
    ]
    const responses: Record<string, string> = {
      'status --porcelain=v2 --branch --untracked-files=all -z': `${statusTokens.join('\0')}\0`,
      'status --porcelain=v2 --branch --untracked-files=all -z -- huge.ts': `# branch.oid ${head}\0# branch.head stub-branch\0`,
      'status --porcelain=v2 --branch --untracked-files=all -z -- big.ts': [`# branch.oid ${head}`, '# branch.head stub-branch', '1 .M N... 100644 100644 100644 aaaaaaaa bbbbbbbb big.ts', ''].join('\0'),
      [`rev-list --count ${base}..${head}`]: '3\n',
      'rev-parse --path-format=absolute --git-common-dir': '/repo/.git\n',
      'worktree list --porcelain -z': `worktree /repo\0HEAD ${base}\0branch refs/heads/main\0\0`,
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
      const key = args.join(' ')
      if (key in responses) return { output: responses[key]! }
      if (key.startsWith('log --no-show-signature -z --max-count=51')) return { output: `${head}\x1f${head.slice(0, 7)}\x1ffeat: stub commit\x1fTester\x1f1700000000\0` }
      return { output: '', exitCode: 1 }
    })
    stub.setChunkSize(7)
    const allocator = makeStubInspectAllocator(stub, base)

    const result = await allocator.inspect({ worktreeId: 'local:/wt' })
    assert.deepEqual([result.summary.dirtyFileCount, result.summary.untrackedCount, result.summary.totalFiles, result.files.length, result.filesTruncated], [551, 550, 551, 500, true])
    assert.equal(result.files[0]!.path, 'big.ts')
    assert.deepEqual([result.commits.length, result.commitsAhead, result.unmergedCommits, result.branchChanged], [1, 3, 3, undefined])
    assert.equal(stub.seen.filter((a) => a.includes('diff') && !a.includes('--numstat') && !a.includes('--name-status')).length, 0)

    const huge = await allocator.inspectFile({ worktreeId: 'local:/wt', filePath: 'huge.ts' })
    assert.equal(huge.kind, 'too_large')
    if (huge.kind === 'too_large') assert.deepEqual([huge.reason, huge.additions], ['line_budget_exceeded', 5000])

    const big = await allocator.inspectFile({ worktreeId: 'local:/wt', filePath: 'big.ts' })
    assert.equal(big.kind, 'diff')
    if (big.kind === 'diff') assert.equal(big.hunks.length, 1)

    const diffInvocations = stub.seen.filter((a) => a.includes('diff'))
    assert.ok(diffInvocations.length >= 4 && diffInvocations.every((argv) => argv.includes('--no-ext-diff') && argv.includes('--no-textconv')))

    // git 失败诊断截断（2000 字符）
    const failStub = stubChunkedExec((args) => {
      const key = args.join(' ')
      if (key === 'status --porcelain=v2 --branch --untracked-files=all -z') return { output: `# branch.oid ${head}\0# branch.head stub-branch\0` }
      if (key === 'rev-parse --path-format=absolute --git-common-dir') return { output: '/repo/.git\n' }
      if (key === 'worktree list --porcelain -z') return { output: `worktree /repo\0HEAD ${base}\0branch refs/heads/main\0\0` }
      if (key.startsWith('rev-list') || key.startsWith('diff') || key.startsWith('log')) return { output: `fatal: bad object ${base}\n${'x'.repeat(3000)}`, exitCode: 128 }
      return { output: '' }
    })
    await assertHelmxReject(() => makeStubInspectAllocator(failStub, base).inspect({ worktreeId: 'local:/wt' }), 'worktree_check_failed', (err) => {
      assert.match(err.message, /bad object/)
      assert.ok(err.message.length < 3000)
      assert.equal((err.details as { output?: string } | undefined)?.output?.length, 2000)
    })
  })
})

describe('allocate 批量 Git 预检与非常规布局诚实拒绝', () => {
  it('单次 allocate 全程仅触发 4 条 git 子命令且子目录定位仓库根；bare / separate-git-dir / unborn HEAD 精确报错', async () => {
    const dir = join(rootDir, 't23')
    const repo = makeGitRepo(join(dir, 'repo'))
    const subDir = join(repo, 'nested', 'module')
    mkdirSync(subDir, { recursive: true })
    const basePorts = localNodePorts()
    const gitCalls: string[][] = []
    const countingAllocator = new WorktreeAllocator({
      ...basePorts,
      exec: async (nodeId, cwd, args, options) => { gitCalls.push([...args]); return basePorts.exec(nodeId, cwd, args, options) },
      inspectPathUsage: (nodeId, path, signal) => bareFabricOf().execution.inspectPathUsage(nodeId, path, signal),
      kv: createMemoryWorktreeKv(new MemoryKvStore()),
    })
    const allocator = bareAllocator(new MemoryKvStore())
    try {
      const record = await countingAllocator.allocate({ nodeId: 'local', sourceCwd: subDir, parentConversationId: 1 })
      assertSameDir(record.repoRoot, repo)
      assert.equal(record.baseBranch, 'main')
      assert.equal(record.dirtySource, false)
      assert.equal(gitCalls.length, 4)

      const bareDir = join(dir, 'bare.git')
      execFileSync('git', ['init', '-q', '--bare', bareDir])
      const sepWork = join(dir, 'sep-work')
      execFileSync('git', ['init', '-q', `--separate-git-dir=${join(dir, 'sep-git')}`, sepWork])
      const unbornDir = join(dir, 'unborn')
      execFileSync('git', ['init', '-q', '-b', 'main', unbornDir])

      for (const [target, code] of [[bareDir, 'worktree_unsupported_layout'], [sepWork, 'worktree_unsupported_layout'], [unbornDir, 'worktree_failed']] as const) {
        await assertHelmxReject(() => allocator.allocate({ nodeId: 'local', sourceCwd: target, parentConversationId: 1 }), code)
      }
    } finally {
      removeDirSync(dir)
    }
  })
})
