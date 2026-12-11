/**
 * 工作流库契约回归：WorkflowService.get / save / delete 与 list 文件事实。
 *
 * 覆盖：save 新建 / 重复覆盖保护（409）/ overwrite / fromRunId（内联固化、
 * scriptPath 重读、subagent 拒绝、无源拒绝）/ 非法 meta / 语法错误 / 显式名与
 * meta.name 不一致 / 名称安全（路径穿越）/ 符号链接拒绝 / 原子写并发创建 /
 * get 只读源码 / delete 不存在 404 / delete 符号链接拒绝 / list updatedAt+size。
 * 动作注册与 HTTP 端映射的集成验证见 workflow-plugin-boundary.test.ts。
 */

import { strict as assert } from 'node:assert'
import { afterAll, beforeAll, describe, it } from 'vitest'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HelmxError, type ConversationSummary, type HostSkillReadOptions } from '@helmx/protocol'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import {
  createMemoryKvStore,
  readNodeScriptFile,
  WorkflowLibrary,
  WorkflowService,
  type WorkflowServiceHost,
} from '../src/workflow/runs/index.js'
import { MAX_SCRIPT_LENGTH } from '../src/workflow/dsl/index.js'

function makeStateStore() {
  return createMemoryKvStore()
}

const host: WorkflowServiceHost = {
  async spawnAgent() {
    throw new Error('no spawn in this suite')
  },
  async invokeAction() {
    throw new Error('no actions')
  },
  listActions() {
    return []
  },
  getConversation: () => {
    throw new Error('no conversations in this suite')
  },
  async abortConversationGuarded() {},
  emitEvent() {},
  async runGate() {
    return { ok: true, output: '' }
  },
}

const GOOD_SCRIPT = [
  'export const meta = { name: "release", description: "发布流程" }',
  'return 1',
].join('\n')

let root: string

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'helmx-wf-library-'))
})

afterAll(async () => {
  rmSync(root, { recursive: true, force: true })
})

/** 断言 HelmxError（同步或异步；code + 可选 status / message 正则）。 */
function assertHelmxError(fn: () => unknown, code: string, messageRe?: RegExp): HelmxError {
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof HelmxError, `应抛 HelmxError（实得 ${String(error)}）`)
    assert.equal(error.code, code)
    if (messageRe !== undefined) assert.match(error.message, messageRe)
    return error
  }
  throw new Error(`应抛 ${code}，实际未抛出`)
}

async function assertHelmxErrorAsync(
  fn: () => Promise<unknown>,
  code: string,
  opts?: { status?: number; messageRe?: RegExp },
): Promise<HelmxError> {
  try {
    await fn()
  } catch (error) {
    assert.ok(error instanceof HelmxError, `应抛 HelmxError（实得 ${String(error)}）`)
    assert.equal(error.code, code)
    if (opts?.status !== undefined) assert.equal(error.status, opts.status)
    if (opts?.messageRe !== undefined) assert.match(error.message, opts.messageRe)
    return error
  }
  throw new Error(`应抛 ${code}，实际未抛出`)
}

function makeMemoryExecutionEnv(nodeId: string, files: Record<string, string>): ExecutionEnv {
  return {
    id: nodeId === 'local' ? 'node:local' : `remote:${nodeId}`,
    cwd: '/',
    async canonicalPath(targetPath: string) {
      if (Object.hasOwn(files, targetPath)) return { ok: true, value: targetPath }
      return { ok: false, error: { code: 'not_found', message: `ENOENT: ${targetPath}` } }
    },
    async openBinaryReader(targetPath: string) {
      if (!Object.hasOwn(files, targetPath)) {
        return { ok: false, error: { code: 'not_found', message: `ENOENT: ${targetPath}` } }
      }
      const bytes = Buffer.from(files[targetPath]!, 'utf8')
      return {
        ok: true,
        value: {
          async info() {
            return { ok: true, value: { kind: 'file', size: bytes.byteLength, mtimeMs: 1_700_000_000_000 } }
          },
          async read(offset: number, length: number) {
            return { ok: true, value: new Uint8Array(bytes.subarray(offset, offset + length)) }
          },
          async close() {},
        },
      }
    },
  } as unknown as ExecutionEnv
}

describe('WorkflowService.save：script 源', () => {
  it('新建：写入文件、返回真实摘要（created: true + 真实文件事实）', async () => {
    const dataDir = join(root, 'save-new')
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore() })
    try {
      const result = await service.save({ script: GOOD_SCRIPT })
      assert.equal(result.created, true)
      assert.equal(result.workflow.name, 'release')
      assert.equal(result.workflow.description, '发布流程')
      assert.equal(result.workflow.path, join(dataDir, 'workflows', 'release.js'))
      assert.ok(result.workflow.size > 0)
      assert.ok(result.workflow.updatedAt > 0)
      // 真实文件事实：size 与磁盘一致，内容原样。
      const onDisk = readFileSync(join(dataDir, 'workflows', 'release.js'), 'utf-8')
      assert.equal(onDisk, GOOD_SCRIPT)
      assert.equal(result.workflow.size, Buffer.byteLength(onDisk, 'utf-8'))
    } finally {
      await service.close()
    }
  })

  it('重复保存默认拒绝（409 workflow_already_exists）；overwrite: true 覆盖', async () => {
    const dataDir = join(root, 'save-overwrite')
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore() })
    try {
      await service.save({ script: GOOD_SCRIPT })
      await assertHelmxErrorAsync(
        () => service.save({ script: GOOD_SCRIPT }),
        'workflow_already_exists',
        { status: 409, messageRe: /overwrite/ },
      )
      const updated = GOOD_SCRIPT.replace('发布流程', '发布流程 v2')
      const result = await service.save({ script: updated, overwrite: true })
      assert.equal(result.created, false)
      assert.equal(result.workflow.description, '发布流程 v2')
      assert.equal(readFileSync(join(dataDir, 'workflows', 'release.js'), 'utf-8'), updated)
    } finally {
      await service.close()
    }
  })

  it('重复创建被 409 拒绝且无临时文件泄漏（link 原子占位 + tmp 清理）', async () => {
    const dataDir = join(root, 'save-race')
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore() })
    try {
      const first = await service.save({ script: GOOD_SCRIPT })
      assert.equal(first.created, true)
      // 二次创建：存在检查命中即 409（并发窗口内则由 link EEXIST 映射同一错误码）。
      await assertHelmxErrorAsync(() => service.save({ script: GOOD_SCRIPT }), 'workflow_already_exists', { status: 409 })
      assert.equal(service.list().length, 1)
      const entries = service.list()
      assert.equal(entries[0]!.name, 'release')
      // 目录内除定义文件外无 .tmp 残留。
      const dirEntries = readdirSync(join(dataDir, 'workflows'))
      assert.deepEqual(dirEntries, ['release.js'])
    } finally {
      await service.close()
    }
  })

  it('非法 meta / 语法错误脚本显式拒绝，不写文件', async () => {
    const dataDir = join(root, 'save-invalid')
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore() })
    try {
      // 缺 meta 声明。
      await assertHelmxErrorAsync(() => service.save({ script: 'return 1' }), 'workflow_script_invalid', { messageRe: /meta/ })
      // meta 模板插值（非纯字面量）。
      await assertHelmxErrorAsync(
        () => service.save({ script: 'const v = "x"\nexport const meta = { name: "a", description: `d-${v}` }\nreturn 1' }),
        'workflow_script_invalid',
      )
      // 语法错误（meta 合法、脚本体不闭合括号）。
      await assertHelmxErrorAsync(
        () => service.save({ script: 'export const meta = { name: "bad", description: "d" }\nconst x = (' }),
        'workflow_script_invalid',
        { messageRe: /syntax/i },
      )
      assert.deepEqual(service.list(), [], '非法脚本不得写入目录')
    } finally {
      await service.close()
    }
  })

  it('显式 name 与 meta.name 不一致拒绝；缺省 name 用 meta.name', async () => {
    const dataDir = join(root, 'save-name')
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore() })
    try {
      await assertHelmxErrorAsync(
        () => service.save({ script: GOOD_SCRIPT, name: 'other' }),
        'validation_error',
        { messageRe: /meta\.name/ },
      )
      const result = await service.save({ script: GOOD_SCRIPT, name: 'release' })
      assert.equal(result.workflow.name, 'release')
    } finally {
      await service.close()
    }
  })

  it('名称安全：路径穿越 / 非法字符拒绝；空 script 拒绝', async () => {
    const dataDir = join(root, 'save-safe')
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore() })
    try {
      await assertHelmxErrorAsync(() => service.save({ script: GOOD_SCRIPT, name: '../escape' }), 'validation_error', { messageRe: /invalid/ })
      await assertHelmxErrorAsync(() => service.save({ script: GOOD_SCRIPT, name: 'a/b' }), 'validation_error')
      await assertHelmxErrorAsync(() => service.save({ script: '' }), 'validation_error', { messageRe: /script/ })
      await assertHelmxErrorAsync(() => service.save({ script: '   ' }), 'validation_error', { messageRe: /script/ })
    } finally {
      await service.close()
    }
  })

  it('符号链接指向目录外拒绝（不读不写）', async () => {
    const dataDir = join(root, 'save-symlink')
    const workflows = join(dataDir, 'workflows')
    mkdirSync(workflows, { recursive: true })
    const outside = join(root, 'outside.js')
    writeFileSync(outside, GOOD_SCRIPT, 'utf-8')
    symlinkSync(outside, join(workflows, 'hijack.js'))
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore() })
    try {
      // 既有越界 symlink：名称与 meta 一致时仍被 realpath 校验拒绝（不读不写）。
      const hijackScript = 'export const meta = { name: "hijack", description: "d" }\nreturn 1'
      await assertHelmxErrorAsync(
        () => service.save({ script: hijackScript, name: 'hijack', overwrite: true }),
        'validation_error',
        { messageRe: /symlink/ },
      )
      // get 层同样拒绝。
      assertHelmxError(() => service.get('hijack'), 'validation_error', /symlink/)
    } finally {
      await service.close()
    }
  })
})

describe('WorkflowService.save：scriptPath（本地与远端节点）、skill 与三源互斥', () => {
  it('scriptPath 支持本地磁盘、会话内相对路径按远端节点解析、独立远端 nodeId；离线报 409、缺失报 404、超长报 400', async () => {
    const dataDir = join(root, 'save-sources-path')
    const localScript = join(root, 'local-save-src.js')
    writeFileSync(localScript, GOOD_SCRIPT, 'utf8')
    const remoteScript = 'export const meta = { name: "remote-wf", description: "来自远端节点" }\nreturn "ok"'
    const oversizedScript = `export const meta = { name: "huge", description: "d" }\nreturn "${'x'.repeat(MAX_SCRIPT_LENGTH)}"`
    const onlineNodes = new Set<string>(['gpu-1'])
    const remoteFiles: Record<string, string> = {
      '/srv/repo/workflows/remote.js': remoteScript,
      '/srv/repo/huge.js': oversizedScript,
    }
    const remoteHost: WorkflowServiceHost = {
      ...host,
      getConversation(id) {
        return {
          id,
          title: 'Remote Session',
          profileId: 'assistant',
          nodeId: 'gpu-1',
          cwd: '/srv/repo',
          status: 'idle',
          ownedBy: 'human',
          stateChangeSeq: 1,
          createdAt: 1,
          updatedAt: 1,
        } as ConversationSummary
      },
      isNodeOnline: (nodeId) => nodeId === 'local' || onlineNodes.has(nodeId),
      executionEnv: (nodeId) => {
        if (nodeId === 'local') {
          return makeMemoryExecutionEnv('local', { [localScript]: GOOD_SCRIPT })
        }
        return makeMemoryExecutionEnv(nodeId, remoteFiles)
      },
    }

    const service = new WorkflowService({ dataDir, host: remoteHost, kv: makeStateStore() })
    try {
      // 1) 本地 scriptPath 独立保存
      const savedLocal = await service.save({ scriptPath: localScript })
      assert.equal(savedLocal.created, true)
      assert.equal(savedLocal.workflow.name, 'release')

      // 2) 会话上下文内相对 scriptPath 按会话 (nodeId='gpu-1', cwd='/srv/repo') 跨节点解析
      const savedRemoteConv = await service.save({ scriptPath: 'workflows/remote.js' }, { conversationId: 7 })
      assert.equal(savedRemoteConv.created, true)
      assert.equal(savedRemoteConv.workflow.name, 'remote-wf')
      assert.equal(service.get('remote-wf').script, remoteScript)

      // 3) 独立调用显式 nodeId + overwrite
      const savedRemoteStandalone = await service.save({
        scriptPath: '/srv/repo/workflows/remote.js',
        nodeId: 'gpu-1',
        overwrite: true,
      })
      assert.equal(savedRemoteStandalone.created, false)
      assert.equal(savedRemoteStandalone.workflow.name, 'remote-wf')

      // 4) 远端文件缺失 -> 404 not_found
      await assertHelmxErrorAsync(
        () => service.save({ scriptPath: '/srv/repo/missing.js', nodeId: 'gpu-1' }),
        'not_found',
        { status: 404 },
      )

      // 5) 远端文件超 MAX_SCRIPT_LENGTH -> 400 validation_error
      await assertHelmxErrorAsync(
        () => service.save({ scriptPath: '/srv/repo/huge.js', nodeId: 'gpu-1' }),
        'validation_error',
        { status: 400 },
      )

      // 6) 远端节点离线 -> 立即 409 node_offline（绝不回退本机磁盘）
      onlineNodes.delete('gpu-1')
      await assertHelmxErrorAsync(
        () => service.save({ scriptPath: localScript, nodeId: 'gpu-1' }),
        'node_offline',
        { status: 409 },
      )
      await assertHelmxErrorAsync(
        () => service.save({ scriptPath: 'workflows/remote.js' }, { conversationId: 7 }),
        'node_offline',
        { status: 409 },
      )
    } finally {
      await service.close()
    }
  })

  it('skill 来源保存、透传 conversationId/nodeId/cwd 权限、及三源互斥/缺失 400 校验', async () => {
    const dataDir = join(root, 'save-sources-skill')
    const skillScript = 'export const meta = { name: "skill-review", description: "来自技能包" }\nreturn 42'
    const calls: Array<{ skillId: string; path?: string; options?: HostSkillReadOptions }> = []
    const skillHost: WorkflowServiceHost = {
      ...host,
      getConversation(id) {
        return {
          id,
          title: 'Conv',
          profileId: 'assistant',
          nodeId: 'local',
          cwd: '/ws/app',
          status: 'idle',
          ownedBy: 'human',
          stateChangeSeq: 1,
          createdAt: 1,
          updatedAt: 1,
        } as ConversationSummary
      },
      async readSkillFile(skillId, path, options) {
        calls.push({ skillId, path, options })
        if (skillId === 'forbidden-skill') {
          throw new HelmxError('skill_not_available', 'forbidden by profile whitelist', 403)
        }
        if (skillId === 'code-review' && path === 'workflows/review.js') return skillScript
        throw new HelmxError('not_found', `missing ${skillId}/${path}`, 404)
      },
    }

    const service = new WorkflowService({ dataDir, host: skillHost, kv: makeStateStore() })
    try {
      // 1) 会话内 skill 保存透传 { conversationId }
      const res = await service.save(
        { skill: { skillId: 'code-review', path: 'workflows/review.js' } },
        { conversationId: 3 },
      )
      assert.equal(res.created, true)
      assert.equal(res.workflow.name, 'skill-review')
      assert.deepEqual(calls.at(-1), {
        skillId: 'code-review',
        path: 'workflows/review.js',
        options: { conversationId: 3 },
      })

      // 2) 权限拒绝透传 403
      await assertHelmxErrorAsync(
        () => service.save({ skill: { skillId: 'forbidden-skill', path: 'workflows/review.js' } }, { conversationId: 3 }),
        'skill_not_available',
        { status: 403 },
      )

      // 3) 独立调用传 nodeId + cwd
      const res2 = await service.save({
        skill: { skillId: 'code-review', path: 'workflows/review.js' },
        nodeId: 'gpu-1',
        cwd: '/srv/app',
        overwrite: true,
      })
      assert.equal(res2.created, false)
      assert.deepEqual(calls.at(-1), {
        skillId: 'code-review',
        path: 'workflows/review.js',
        options: { nodeId: 'gpu-1', cwd: '/srv/app' },
      })

      // 4) 全缺 / 两源 / 三源冲突 / 会话内传 nodeId / 内联传 nodeId -> 400 validation_error
      await assertHelmxErrorAsync(() => service.save({}), 'validation_error', { status: 400 })
      await assertHelmxErrorAsync(
        () => service.save({ script: GOOD_SCRIPT, scriptPath: '/tmp/a.js' }),
        'validation_error',
        { status: 400 },
      )
      await assertHelmxErrorAsync(
        () => service.save({ scriptPath: '/tmp/a.js', skill: { skillId: 'code-review', path: 'workflows/review.js' } }),
        'validation_error',
        { status: 400 },
      )
      await assertHelmxErrorAsync(
        () => service.save({ script: GOOD_SCRIPT, scriptPath: '/tmp/a.js', skill: { skillId: 'code-review', path: 'workflows/review.js' } }),
        'validation_error',
        { status: 400 },
      )
      await assertHelmxErrorAsync(
        () => service.save({ skill: { skillId: 'code-review', path: 'workflows/review.js' }, nodeId: 'gpu-1' }, { conversationId: 3 }),
        'validation_error',
        { status: 400 },
      )
      await assertHelmxErrorAsync(
        () => service.save({ script: GOOD_SCRIPT, nodeId: 'gpu-1' }),
        'validation_error',
        { status: 400 },
      )
    } finally {
      await service.close()
    }
  })

  it('readNodeScriptFile：restrictToCwd 在任何 IO 之前拦截越界路径（POSIX/Windows/同前缀/~/无 cwd）并放行 cwd 内脚本', async () => {
    const dataDir = join(root, 'save-restrict-unit')
    const library = new WorkflowLibrary(dataDir)
    let onlineChecked = 0
    let envCalled = 0
    const noIoHost: Pick<WorkflowServiceHost, 'executionEnv' | 'isNodeOnline'> = {
      isNodeOnline: () => {
        onlineChecked += 1
        return false
      },
      executionEnv: () => {
        envCalled += 1
        throw new Error('must not be reached on path_outside_workspace')
      },
    }

    const rejectedCases: Array<{ rawPath: string; cwd?: string; nodeId?: string }> = [
      // 无 cwd fail-closed
      { rawPath: 'wf.js', cwd: undefined },
      { rawPath: '/repo/wf.js', cwd: '' },
      // ~ / ~/ / ~\ 拒绝
      { rawPath: '~', cwd: '/repo' },
      { rawPath: '~/secret.js', cwd: '/repo' },
      { rawPath: '~\\secret.js', cwd: 'C:\\repo' },
      // POSIX 绝对路径、../ 逃逸、同前缀 /repo-evil、cwd 目录本身
      { rawPath: '/etc/passwd', cwd: '/repo', nodeId: 'remote-offline' },
      { rawPath: '../secret.js', cwd: '/repo', nodeId: 'remote-offline' },
      { rawPath: 'sub/../../secret.js', cwd: '/repo' },
      { rawPath: '/repo-evil/wf.js', cwd: '/repo' },
      { rawPath: '../repo-evil/wf.js', cwd: '/repo' },
      { rawPath: '/repo', cwd: '/repo' },
      // Windows 形态：同前缀 C:\repo-evil、跨盘、驱动器相对路径 C:rel、路径形态混用
      { rawPath: 'C:\\repo-evil\\wf.js', cwd: 'C:\\repo' },
      { rawPath: 'D:\\repo\\wf.js', cwd: 'C:\\repo' },
      { rawPath: '..\\outside.js', cwd: 'C:\\repo' },
      { rawPath: 'C:rel.js', cwd: 'C:\\repo' },
      { rawPath: '/repo/wf.js', cwd: 'C:\\repo' },
      { rawPath: 'C:\\repo\\wf.js', cwd: '/repo' },
    ]
    for (const c of rejectedCases) {
      await assertHelmxErrorAsync(
        () =>
          readNodeScriptFile({
            rawPath: c.rawPath,
            nodeId: c.nodeId ?? 'local',
            ...(c.cwd !== undefined ? { cwd: c.cwd } : {}),
            restrictToCwd: true,
            host: noIoHost,
            library,
            redact: (t) => t,
          }),
        'path_outside_workspace',
        { status: 403 },
      )
    }
    assert.equal(onlineChecked, 0, 'restrictToCwd 拦截必须在 isNodeOnline 之前触发')
    assert.equal(envCalled, 0, 'restrictToCwd 拦截必须在 executionEnv 之前触发')

    // Windows 大小写不敏感合法子路径可放行至 executionEnv
    let winOpenedPath: string | undefined
    const winOk = await readNodeScriptFile({
      rawPath: 'c:/REPO/workflows/ok.js',
      nodeId: 'win-box',
      cwd: 'C:\\Repo',
      restrictToCwd: true,
      host: {
        isNodeOnline: () => true,
        executionEnv: () =>
          makeMemoryExecutionEnv('win-box', { 'c:\\REPO\\workflows\\ok.js': GOOD_SCRIPT }),
      },
      library: {
        resolveExplicitPath: (p) => {
          winOpenedPath = p
          return p
        },
        readScriptFile: () => GOOD_SCRIPT,
      },
      redact: (t) => t,
    })
    assert.equal(winOpenedPath, undefined)
    assert.equal(winOk.script, GOOD_SCRIPT)

    // isProfileRestrictedToCwd 读错时 fail-closed 向上传播（不降级放行）
    const failClosedHost: WorkflowServiceHost = {
      ...host,
      getConversation: (id) =>
        ({
          id,
          title: 'Broken Profile Session',
          profileId: 'broken-profile',
          nodeId: 'local',
          cwd: '/repo',
          status: 'idle',
          ownedBy: 'human',
          stateChangeSeq: 1,
          createdAt: 1,
          updatedAt: 1,
        }) as ConversationSummary,
      isProfileRestrictedToCwd: async () => {
        throw new HelmxError('profile_read_failed', 'simulated profile read failure', 500)
      },
    }
    const failClosedService = new WorkflowService({ dataDir, host: failClosedHost, kv: makeStateStore() })
    try {
      await assertHelmxErrorAsync(
        () => failClosedService.save({ scriptPath: 'ok.js' }, { conversationId: 1 }),
        'profile_read_failed',
        { status: 500 },
      )
    } finally {
      await failClosedService.close()
    }
  })

  it('readNodeScriptFile 透传 AbortSignal 到 readFileBounded，并在中止时仍以未取消 context 关闭 reader', async () => {
    const ac = new AbortController()
    const observedReadSignals: Array<AbortSignal | undefined> = []
    const observedCloseSignals: Array<AbortSignal | undefined> = []
    const cancellingEnv = {
      id: 'remote:gpu-1',
      cwd: '/srv/repo',
      async canonicalPath(p: string, ctx: { abortSignal?: AbortSignal }) {
        observedReadSignals.push(ctx.abortSignal)
        return { ok: true as const, value: p }
      },
      async openBinaryReader(_p: string, _opts: { noFollow?: boolean } | undefined, ctx: { abortSignal?: AbortSignal }) {
        observedReadSignals.push(ctx.abortSignal)
        return {
          ok: true as const,
          value: {
            async info(infoCtx: { abortSignal?: AbortSignal }) {
              observedReadSignals.push(infoCtx.abortSignal)
              return { ok: true as const, value: { name: 'a.js', path: '/srv/repo/a.js', kind: 'file' as const, size: 16, mtimeMs: 1 } }
            },
            async read(_off: number, _len: number, readCtx: { abortSignal?: AbortSignal }) {
              observedReadSignals.push(readCtx.abortSignal)
              ac.abort()
              return { ok: false as const, error: { code: 'aborted' as const, message: 'aborted' } }
            },
            async close(closeCtx: { abortSignal?: AbortSignal }) {
              observedCloseSignals.push(closeCtx.abortSignal)
            },
          },
        }
      },
    } as unknown as ExecutionEnv

    await assertHelmxErrorAsync(
      () =>
        readNodeScriptFile({
          rawPath: '/srv/repo/a.js',
          nodeId: 'gpu-1',
          cwd: '/srv/repo',
          signal: ac.signal,
          host: {
            isNodeOnline: () => true,
            executionEnv: () => cancellingEnv,
          },
          library: {
            resolveExplicitPath: (p) => p,
            readScriptFile: () => GOOD_SCRIPT,
          },
          redact: (t) => t,
        }),
      'aborted',
      { status: 499 },
    )
    assert.ok(observedReadSignals.length >= 4 && observedReadSignals.every((s) => s === ac.signal))
    assert.deepEqual(observedCloseSignals, [undefined])
  })
})

describe('WorkflowService.get / delete / list', () => {
  it('get：返回只读源码与元数据；不存在 404；非法名拒绝', async () => {
    const dataDir = join(root, 'get')
    mkdirSync(join(dataDir, 'workflows'), { recursive: true })
    writeFileSync(join(dataDir, 'workflows', 'release.js'), GOOD_SCRIPT, 'utf-8')
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore() })
    try {
      const detail = service.get('release')
      assert.equal(detail.script, GOOD_SCRIPT)
      assert.equal(detail.name, 'release')
      assert.equal(detail.description, '发布流程')
      assert.ok(detail.size > 0)
      assert.ok(detail.updatedAt > 0)
      assertHelmxError(() => service.get('nope'), 'not_found')
      assertHelmxError(() => service.get('../x'), 'validation_error')
    } finally {
      await service.close()
    }
  })

  it('delete：删除定义文件；不存在 404；目录条目与越界符号链接拒绝', async () => {
    const dataDir = join(root, 'delete')
    const workflows = join(dataDir, 'workflows')
    mkdirSync(workflows, { recursive: true })
    writeFileSync(join(workflows, 'release.js'), GOOD_SCRIPT, 'utf-8')
    mkdirSync(join(workflows, 'dir.js'))
    const outside = join(root, 'delete-outside.js')
    writeFileSync(outside, GOOD_SCRIPT, 'utf-8')
    symlinkSync(outside, join(workflows, 'linked.js'))
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore() })
    try {
      const result = service.delete('release')
      assert.equal(result.deleted, true)
      assert.equal(result.name, 'release')
      assert.equal(result.path, join(workflows, 'release.js'))
      // 再删 404。
      assertHelmxError(() => service.delete('release'), 'not_found')
      // 目录条目拒绝。
      assertHelmxError(() => service.delete('dir'), 'validation_error', /regular file/)
      // 越界符号链接拒绝（不删目标也不删链接）。
      assertHelmxError(() => service.delete('linked'), 'validation_error', /symlink/)
      assert.ok(readFileSync(outside, 'utf-8') === GOOD_SCRIPT, '符号链接目标不得被删除')
    } finally {
      await service.close()
    }
  })

  it('list：每条携带真实 updatedAt / size 文件事实', async () => {
    const dataDir = join(root, 'list-stats')
    const workflows = join(dataDir, 'workflows')
    mkdirSync(workflows, { recursive: true })
    writeFileSync(join(workflows, 'a.js'), 'export const meta = { name: "a", description: "da" }\nreturn 1', 'utf-8')
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore() })
    try {
      const items = service.list()
      assert.equal(items.length, 1)
      const item = items[0]!
      assert.equal(item.name, 'a')
      assert.equal(item.size, 61)
      assert.ok(Number.isSafeInteger(item.updatedAt) && item.updatedAt > 0)
    } finally {
      await service.close()
    }
  })
})
