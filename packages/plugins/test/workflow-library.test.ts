/** 工作流库契约回归：WorkflowService.get / save / delete / list 与 readNodeScriptFile 边界。 */
import { strict as assert } from 'node:assert'
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it, type TestContext } from 'vitest'
import { HelmxError, type HostSkillReadOptions } from '@helmx/protocol'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import {
  createMemoryKvStore,
  readNodeScriptFile,
  WorkflowLibrary,
  WorkflowService,
  type WorkflowServiceHost,
} from '../src/workflow/runs/index.js'
import { MAX_SCRIPT_LENGTH } from '../src/workflow/dsl/index.js'
import { assertRejectsCode, cleanupDir, makeConversationSummary, makeTempDir } from './helpers/plugin-test-env.js'
import { makeWorkflowServiceHost } from './helpers/workflow-plugin-host-harness.js'

const GOOD_SCRIPT = 'export const meta = { name: "release", description: "发布流程" }\nreturn 1'
const baseHost: WorkflowServiceHost = makeWorkflowServiceHost({
  getConversation: () => { throw new Error('no conversations in this suite') },
})

let root: string
beforeAll(async () => { root = await makeTempDir('helmx-wf-library-') })
afterAll(async () => { await cleanupDir(root) })

function openSvc(t: TestContext, sub: string, host: WorkflowServiceHost = baseHost) {
  const dataDir = join(root, sub)
  const service = new WorkflowService({ dataDir, host, kv: createMemoryKvStore() })
  t.onTestFinished(() => service.close())
  return { dataDir, service }
}

function assertHelmxSync(fn: () => unknown, code: string, messageRe?: RegExp) {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof HelmxError && err.code === code, `expected ${code}, got ${String(err)}`)
    if (messageRe) assert.match(err.message, messageRe)
    return true
  })
}

function makeMemoryEnv(nodeId: string, files: Record<string, string>, directories: Record<string, string> = {}): ExecutionEnv {
  return {
    id: nodeId === 'local' ? 'node:local' : `remote:${nodeId}`,
    cwd: '/',
    async canonicalPath(p: string) {
      if (Object.hasOwn(directories, p)) return { ok: true, value: directories[p] }
      return Object.hasOwn(files, p) ? { ok: true, value: p } : { ok: false, error: { code: 'not_found', message: `ENOENT: ${p}` } }
    },
    async openBinaryReader(p: string) {
      if (!Object.hasOwn(files, p)) return { ok: false, error: { code: 'not_found', message: `ENOENT: ${p}` } }
      const bytes = Buffer.from(files[p]!, 'utf8')
      return {
        ok: true,
        value: {
          info: async () => ({ ok: true, value: { kind: 'file', size: bytes.byteLength, mtimeMs: 1_700_000_000_000 } }),
          read: async (off: number, len: number) => ({ ok: true, value: new Uint8Array(bytes.subarray(off, off + len)) }),
          close: async () => {},
        },
      }
    },
  } as unknown as ExecutionEnv
}

describe('WorkflowService.save：script 源', () => {
  it('新建、409 重复拒绝无 tmp 泄漏、overwrite 覆盖与文件事实', async (t) => {
    const { dataDir, service } = openSvc(t, 'save-crud')
    const created = await service.save({ script: GOOD_SCRIPT })
    const expectedPath = join(dataDir, 'workflows', 'release.js')
    assert.equal(created.created, true)
    assert.deepEqual([created.workflow.name, created.workflow.description, created.workflow.path], ['release', '发布流程', expectedPath])
    assert.ok(created.workflow.size > 0 && created.workflow.updatedAt > 0)
    const onDisk = readFileSync(expectedPath, 'utf8')
    assert.equal(onDisk, GOOD_SCRIPT)
    assert.equal(created.workflow.size, Buffer.byteLength(onDisk, 'utf8'))

    await assertRejectsCode(() => service.save({ script: GOOD_SCRIPT }), 'workflow_already_exists', 409, /overwrite/)
    assert.equal(service.list().length, 1)
    assert.equal(service.list()[0]!.name, 'release')
    assert.deepEqual(readdirSync(join(dataDir, 'workflows')), ['release.js'])

    const updated = GOOD_SCRIPT.replace('发布流程', '发布流程 v2')
    const over = await service.save({ script: updated, overwrite: true })
    assert.equal(over.created, false)
    assert.equal(over.workflow.description, '发布流程 v2')
    assert.equal(readFileSync(expectedPath, 'utf8'), updated)
  })

  it('非法 meta / 语法错误 / 名称不一致 / 路径穿越 / 空 script 显式拒绝且不落盘', async (t) => {
    const { service } = openSvc(t, 'save-invalid')
    const cases: Array<[Parameters<WorkflowService['save']>[0], string, RegExp?]> = [
      [{ script: 'return 1' }, 'workflow_script_invalid', /meta/],
      [{ script: 'const v = "x"\nexport const meta = { name: "a", description: `d-${v}` }\nreturn 1' }, 'workflow_script_invalid'],
      [{ script: 'export const meta = { name: "bad", description: "d" }\nconst x = (' }, 'workflow_script_invalid', /syntax/i],
      [{ script: GOOD_SCRIPT, name: 'other' }, 'validation_error', /meta\.name/],
      [{ script: GOOD_SCRIPT, name: '../escape' }, 'validation_error', /invalid/],
      [{ script: GOOD_SCRIPT, name: 'a/b' }, 'validation_error'],
      [{ script: '' }, 'validation_error', /script/],
      [{ script: '   ' }, 'validation_error', /script/],
    ]
    for (const [input, code, re] of cases) await assertRejectsCode(() => service.save(input), code, re)
    assert.deepEqual(service.list(), [], '非法脚本不得写入目录')

    const ok = await service.save({ script: GOOD_SCRIPT, name: 'release' })
    assert.equal(ok.workflow.name, 'release')
  })

  it('符号链接指向目录外拒绝（save 与 get 均不读不写）', async (t) => {
    const { dataDir, service } = openSvc(t, 'save-symlink')
    const workflows = join(dataDir, 'workflows')
    mkdirSync(workflows, { recursive: true })
    const outside = join(root, 'outside.js')
    writeFileSync(outside, GOOD_SCRIPT, 'utf8')
    symlinkSync(outside, join(workflows, 'hijack.js'))

    const hijackScript = 'export const meta = { name: "hijack", description: "d" }\nreturn 1'
    await assertRejectsCode(() => service.save({ script: hijackScript, name: 'hijack', overwrite: true }), 'validation_error', /symlink/)
    assertHelmxSync(() => service.get('hijack'), 'validation_error', /symlink/)
  })
})

describe('WorkflowService.save：scriptPath（本地与远端节点）、skill 与三源互斥', () => {
  it('scriptPath 支持本地、会话远端相对路径、独立远端 nodeId；缺失 404、超长 400、离线 409', async (t) => {
    const localScript = join(root, 'local-save-src.js')
    writeFileSync(localScript, GOOD_SCRIPT, 'utf8')
    const remoteScript = 'export const meta = { name: "remote-wf", description: "来自远端节点" }\nreturn "ok"'
    const oversizedScript = `export const meta = { name: "huge", description: "d" }\nreturn "${'x'.repeat(MAX_SCRIPT_LENGTH)}"`
    const onlineNodes = new Set<string>(['gpu-1'])
    const remoteFiles = { '/srv/repo/workflows/remote.js': remoteScript, '/srv/repo/huge.js': oversizedScript }
    const { service } = openSvc(t, 'save-sources-path', {
      ...baseHost,
      getConversation: (id) => makeConversationSummary({ id, title: 'Remote Session', nodeId: 'gpu-1', cwd: '/srv/repo' }),
      isNodeOnline: (nodeId) => nodeId === 'local' || onlineNodes.has(nodeId),
      executionEnv: (nodeId) => makeMemoryEnv(nodeId, nodeId === 'local' ? { [localScript]: GOOD_SCRIPT } : remoteFiles),
    })

    const savedLocal = await service.save({ scriptPath: localScript })
    assert.deepEqual([savedLocal.created, savedLocal.workflow.name], [true, 'release'])

    const savedRemoteConv = await service.save({ scriptPath: 'workflows/remote.js' }, { conversationId: 7 })
    assert.deepEqual([savedRemoteConv.created, savedRemoteConv.workflow.name], [true, 'remote-wf'])
    assert.equal(service.get('remote-wf').script, remoteScript)

    const savedRemoteStandalone = await service.save({ scriptPath: '/srv/repo/workflows/remote.js', nodeId: 'gpu-1', overwrite: true })
    assert.deepEqual([savedRemoteStandalone.created, savedRemoteStandalone.workflow.name], [false, 'remote-wf'])

    await assertRejectsCode(() => service.save({ scriptPath: '/srv/repo/missing.js', nodeId: 'gpu-1' }), 'not_found', 404)
    await assertRejectsCode(() => service.save({ scriptPath: '/srv/repo/huge.js', nodeId: 'gpu-1' }), 'validation_error', 400)

    onlineNodes.delete('gpu-1')
    await assertRejectsCode(() => service.save({ scriptPath: localScript, nodeId: 'gpu-1' }), 'node_offline', 409)
    await assertRejectsCode(() => service.save({ scriptPath: 'workflows/remote.js' }, { conversationId: 7 }), 'node_offline', 409)
  })

  it('skill 来源保存、权限透传与三源互斥/缺失 400 校验', async (t) => {
    const skillScript = 'export const meta = { name: "skill-review", description: "来自技能包" }\nreturn 42'
    const calls: Array<{ skillId: string; path?: string; options?: HostSkillReadOptions }> = []
    const { service } = openSvc(t, 'save-sources-skill', {
      ...baseHost,
      getConversation: (id) => makeConversationSummary({ id, title: 'Conv', cwd: '/ws/app' }),
      async readSkillFile(skillId, path, options) {
        calls.push({ skillId, path, options })
        if (skillId === 'forbidden-skill') throw new HelmxError('skill_not_available', 'forbidden by profile whitelist', 403)
        if (skillId === 'code-review' && path === 'workflows/review.js') return skillScript
        throw new HelmxError('not_found', `missing ${skillId}/${path}`, 404)
      },
    })

    const skill = { skillId: 'code-review', path: 'workflows/review.js' }
    const res = await service.save({ skill }, { conversationId: 3 })
    assert.deepEqual([res.created, res.workflow.name], [true, 'skill-review'])
    assert.deepEqual(calls.at(-1), { skillId: 'code-review', path: 'workflows/review.js', options: { conversationId: 3 } })

    await assertRejectsCode(
      () => service.save({ skill: { skillId: 'forbidden-skill', path: 'workflows/review.js' } }, { conversationId: 3 }),
      'skill_not_available', 403,
    )

    const res2 = await service.save({ skill, nodeId: 'gpu-1', cwd: '/srv/app', overwrite: true })
    assert.equal(res2.created, false)
    assert.deepEqual(calls.at(-1), { skillId: 'code-review', path: 'workflows/review.js', options: { nodeId: 'gpu-1', cwd: '/srv/app' } })

    const invalidCombos: Array<[Parameters<WorkflowService['save']>[0], { conversationId?: number }?]> = [
      [{}],
      [{ script: GOOD_SCRIPT, scriptPath: '/tmp/a.js' }],
      [{ scriptPath: '/tmp/a.js', skill }],
      [{ script: GOOD_SCRIPT, scriptPath: '/tmp/a.js', skill }],
      [{ skill, nodeId: 'gpu-1' }, { conversationId: 3 }],
      [{ script: GOOD_SCRIPT, nodeId: 'gpu-1' }],
    ]
    for (const [input, ctx] of invalidCombos) {
      await assertRejectsCode(() => service.save(input, ctx), 'validation_error', 400)
    }
  })

  it('readNodeScriptFile：restrictToCwd 在任何 IO 之前拦截越界路径并放行 cwd 内脚本；profile 读错 fail-closed', async (t) => {
    const library = new WorkflowLibrary(join(root, 'save-restrict-unit'))
    let onlineChecked = 0
    let envCalled = 0
    const noIoHost: Pick<WorkflowServiceHost, 'executionEnv' | 'isNodeOnline'> = {
      isNodeOnline: () => { onlineChecked += 1; return false },
      executionEnv: () => { envCalled += 1; throw new Error('must not be reached on path_outside_workspace') },
    }
    const rejected: Array<[string, string | undefined, string?]> = [
      ['wf.js', undefined], ['/repo/wf.js', ''],
      ['~', '/repo'], ['~/secret.js', '/repo'], ['~\\secret.js', 'C:\\repo'],
      ['/etc/passwd', '/repo', 'remote-offline'], ['../secret.js', '/repo', 'remote-offline'],
      ['sub/../../secret.js', '/repo'], ['/repo-evil/wf.js', '/repo'], ['../repo-evil/wf.js', '/repo'], ['/repo', '/repo'],
      ['C:\\repo-evil\\wf.js', 'C:\\repo'], ['D:\\repo\\wf.js', 'C:\\repo'], ['..\\outside.js', 'C:\\repo'],
      ['C:rel.js', 'C:\\repo'], ['/repo/wf.js', 'C:\\repo'], ['C:\\repo\\wf.js', '/repo'],
    ]
    for (const [rawPath, cwd, nodeId] of rejected) {
      await assertRejectsCode(() => readNodeScriptFile({
        rawPath, nodeId: nodeId ?? 'local', ...(cwd !== undefined ? { cwd } : {}),
        restrictToCwd: true, host: noIoHost, library, redact: (s) => s,
      }), 'path_outside_workspace', 403)
    }
    assert.deepEqual([onlineChecked, envCalled], [0, 0])

    let winOpenedPath: string | undefined
    const winOk = await readNodeScriptFile({
      rawPath: 'c:/REPO/workflows/ok.js', nodeId: 'win-box', cwd: 'C:\\Repo', restrictToCwd: true,
      host: { isNodeOnline: () => true, executionEnv: () => makeMemoryEnv('win-box', { 'c:\\REPO\\workflows\\ok.js': GOOD_SCRIPT }, { 'C:\\Repo': 'C:\\Repo' }) },
      library: { resolveExplicitPath: (p) => { winOpenedPath = p; return p }, readScriptFile: () => GOOD_SCRIPT },
      redact: (s) => s,
    })
    assert.deepEqual([winOpenedPath, winOk.script], [undefined, GOOD_SCRIPT])
    const winLink = 'C:\\Repo\\linked\\escape.js'
    await assertRejectsCode(() => readNodeScriptFile({
      rawPath: winLink, nodeId: 'win-box', cwd: 'C:\\Repo', restrictToCwd: true,
      host: { isNodeOnline: () => true, executionEnv: () => makeMemoryEnv('win-box', {}, {
        'C:\\Repo': 'C:\\Repo', [winLink]: 'C:\\Outside\\escape.js',
      }) },
      library, redact: (s) => s,
    }), 'path_outside_workspace', 403)

    const { service: failClosed } = openSvc(t, 'save-restrict-fail-closed', {
      ...baseHost,
      getConversation: (id) => makeConversationSummary({ id, profileId: 'broken-profile', cwd: '/repo' }),
      isProfileRestrictedToCwd: async () => { throw new HelmxError('profile_read_failed', 'simulated profile read failure', 500) },
    })
    await assertRejectsCode(() => failClosed.save({ scriptPath: 'ok.js' }, { conversationId: 1 }), 'profile_read_failed', 500)
  })

  it('readNodeScriptFile 透传 AbortSignal 到 readFileBounded，并在中止时仍以未取消 context 关闭 reader', async () => {
    const ac = new AbortController()
    const readSignals: Array<AbortSignal | undefined> = []
    const closeSignals: Array<AbortSignal | undefined> = []
    const env = {
      id: 'remote:gpu-1', cwd: '/srv/repo',
      async canonicalPath(p: string, ctx: { abortSignal?: AbortSignal }) {
        readSignals.push(ctx.abortSignal); return { ok: true as const, value: p }
      },
      async openBinaryReader(_p: string, _opts: { noFollow?: boolean } | undefined, ctx: { abortSignal?: AbortSignal }) {
        readSignals.push(ctx.abortSignal)
        return {
          ok: true as const,
          value: {
            async info(c: { abortSignal?: AbortSignal }) {
              readSignals.push(c.abortSignal)
              return { ok: true as const, value: { name: 'a.js', path: '/srv/repo/a.js', kind: 'file' as const, size: 16, mtimeMs: 1 } }
            },
            async read(_off: number, _len: number, c: { abortSignal?: AbortSignal }) {
              readSignals.push(c.abortSignal); ac.abort()
              return { ok: false as const, error: { code: 'aborted' as const, message: 'aborted' } }
            },
            async close(c: { abortSignal?: AbortSignal }) { closeSignals.push(c.abortSignal) },
          },
        }
      },
    } as unknown as ExecutionEnv

    await assertRejectsCode(() => readNodeScriptFile({
      rawPath: '/srv/repo/a.js', nodeId: 'gpu-1', cwd: '/srv/repo', signal: ac.signal,
      host: { isNodeOnline: () => true, executionEnv: () => env },
      library: { resolveExplicitPath: (p) => p, readScriptFile: () => GOOD_SCRIPT },
      redact: (s) => s,
    }), 'aborted', 499)
    assert.ok(readSignals.length >= 4 && readSignals.every((s) => s === ac.signal))
    assert.deepEqual(closeSignals, [undefined])
  })
})

describe('WorkflowService.get / delete / list', () => {
  it('canRunWithoutArgs 与无参启动同源：metadataError 恒 false、无 inputSchema 恒 true、根级 dependentRequired/minProperties 阻止一键运行，list/get/save 一致投影', async (t) => {
    const { dataDir, service } = openSvc(t, 'can-run-without-args')
    const workflows = join(dataDir, 'workflows')
    mkdirSync(workflows, { recursive: true })
    writeFileSync(join(workflows, 'no-schema.js'), 'export const meta = { name: "no-schema", description: "d" }\nreturn 1', 'utf8')
    writeFileSync(join(workflows, 'broken.js'), 'export const meta = { name: "broken", description: "d", inputSchema: { type: "string" } }\nreturn 1', 'utf8')
    writeFileSync(join(workflows, 'dep-required.js'), 'export const meta = { name: "dep-required", description: "d", inputSchema: { type: "object", dependentRequired: { mode: ["tag"] }, properties: { mode: { type: "string", default: "fast" }, tag: { type: "string" } } } }\nreturn args', 'utf8')
    const listed = service.list().sort((a, b) => a.name.localeCompare(b.name))
    assert.deepEqual(
      listed.map((w) => [w.name, w.canRunWithoutArgs, w.metadataError !== undefined]),
      [['broken', false, true], ['dep-required', false, false], ['no-schema', true, false]],
    )
    assert.equal(service.get('no-schema').canRunWithoutArgs, true)
    assert.equal(service.get('broken').canRunWithoutArgs, false)

    const saved = await service.save({ script: 'export const meta = { name: "min-props", description: "d", inputSchema: { type: "object", minProperties: 1, properties: { mode: { type: "string" } } } }\nreturn args' })
    assert.deepEqual([saved.workflow.name, saved.workflow.canRunWithoutArgs], ['min-props', false])

    // 投影与实际无参启动一致
    const okRun = await service.run({ name: 'no-schema' })
    await service.wait(okRun.id)
    assert.equal(service.getRun(okRun.id).status, 'completed')
    for (const name of ['dep-required', 'min-props']) await assertRejectsCode(() => service.run({ name }), 'validation_error', 400, /do not match meta\.inputSchema/)
    // metadataError 条目仍可发起运行（读取时不拦截），但脚本校验失败不会完成，与 canRunWithoutArgs=false 一致
    const brokenRun = await service.run({ name: 'broken' })
    await service.wait(brokenRun.id)
    assert.equal(service.getRun(brokenRun.id).status, 'failed')
  })

  it('get 返回只读源码与元数据、delete 拒绝目录与越界符号链接、list 携带真实文件事实', async (t) => {
    const { dataDir, service } = openSvc(t, 'get-delete-list')
    const workflows = join(dataDir, 'workflows')
    mkdirSync(workflows, { recursive: true })
    writeFileSync(join(workflows, 'release.js'), GOOD_SCRIPT, 'utf8')
    writeFileSync(join(workflows, 'a.js'), 'export const meta = { name: "a", description: "da" }\nreturn 1', 'utf8')

    const aItem = service.list().find((i) => i.name === 'a')!
    assert.equal(aItem.size, 61)
    assert.ok(Number.isSafeInteger(aItem.updatedAt) && aItem.updatedAt > 0)

    mkdirSync(join(workflows, 'dir.js'))
    const outside = join(root, 'delete-outside.js')
    writeFileSync(outside, GOOD_SCRIPT, 'utf8')
    symlinkSync(outside, join(workflows, 'linked.js'))

    const detail = service.get('release')
    assert.deepEqual([detail.script, detail.name, detail.description], [GOOD_SCRIPT, 'release', '发布流程'])
    assert.ok(detail.size > 0 && detail.updatedAt > 0)
    assertHelmxSync(() => service.get('nope'), 'not_found')
    assertHelmxSync(() => service.get('../x'), 'validation_error')

    assert.deepEqual(service.delete('release'), { deleted: true, name: 'release', path: join(workflows, 'release.js') })
    assertHelmxSync(() => service.delete('release'), 'not_found')
    assertHelmxSync(() => service.delete('dir'), 'validation_error', /regular file/)
    assertHelmxSync(() => service.delete('linked'), 'validation_error', /symlink/)
    assert.equal(readFileSync(outside, 'utf8'), GOOD_SCRIPT, '符号链接目标不得被删除')
  })
})
