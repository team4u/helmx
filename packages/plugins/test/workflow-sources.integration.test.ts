import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { describe, it, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createEnvFabric, type EnvFabric } from '@helmx/envfabric'
import { testRegistryOf, withLocalSkillHome } from '@helmx/envfabric/testing'
import type { KernelRuntime, EnvFabricFactory } from '@helmx/kernel'
import { HelmxError, NODE_RPC_OFFER, type BoundedFileReadResult, type NodeEnvRpcFunctions, type RpcResult, type ScopedFileReadOptions } from '@helmx/protocol'
import { WORKFLOW_PLUGIN_ID, type WorkflowRunSummary, type WorkflowSaveResult } from '../src/contracts.js'
import { createSkillKitsPlugin, type SkillKitsStatusResponse } from '../src/skill-kits.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { MAX_SCRIPT_LENGTH } from '../src/workflow/dsl/index.js'
import {
  assertRejectsCode, createTempDir, deferred, fauxToolMsg, openMinimalRuntime, waitFor, type FauxProviderHandle,
} from './helpers/plugin-test-env.js'

const fabricByKernel = new WeakMap<KernelRuntime, EnvFabric>()

function writeSkillFiles(baseDir: string, skillId: string, files: Record<string, string>): void {
  const dir = join(baseDir, skillId)
  mkdirSync(dir, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
}

const skillMd = (name: string, extra = '') => `---\nname: ${name}\ndescription: test skill${extra ? `\n${extra}` : ''}\n---\n\n# ${name}\n`
const wfSave = (k: KernelRuntime, input: Record<string, unknown>, ctx?: { conversationId?: number }) =>
  k.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', input, ctx) as Promise<WorkflowSaveResult>
const wfRun = (k: KernelRuntime, input: Record<string, unknown>) =>
  (k.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', input) as Promise<{ run: WorkflowRunSummary }>).then((r) => r.run)
const wfInspect = (k: KernelRuntime, runId: string) =>
  (k.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'inspect', { runId }) as Promise<{ run: WorkflowRunSummary }>).then((r) => r.run)

async function runWorkflowToolTurn(k: KernelRuntime, faux: FauxProviderHandle, convId: number, toolArgs: Record<string, unknown>, prompt: string, reply: string): Promise<string> {
  faux.setResponses([fauxToolMsg('SubagentWorkflow', toolArgs), fauxAssistantMessage(reply)])
  await k.conversations.submitInput(convId, prompt)
  await k.conversations.waitForIdle(convId)
  const detail = await k.conversations.getConversationDetail(convId, { limit: 50 })
  const entry = [...detail.entries].reverse().find(
    (e) => e.kind === 'pi.tool-result' && (e.model?.[0] as { toolName?: string } | undefined)?.toolName === 'SubagentWorkflow',
  )
  assert.ok(entry, 'expected pi.tool-result entry for SubagentWorkflow')
  const content = (entry.model?.[0] as { content?: Array<{ type: string; text?: string }> } | undefined)?.content ?? []
  return content.filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text!).join('\n')
}

function parseRunId(text: string): string | undefined {
  try {
    const p = JSON.parse(text) as { id?: unknown; runId?: unknown }
    if (typeof p.id === 'string') return p.id
    if (typeof p.runId === 'string') return p.runId
  } catch { /* non-JSON fallback */ }
  return /\b(?:runId|id)[=:]\s*"?(wf_[a-z0-9_-]+)/i.exec(text)?.[1]
}

async function registerVirtualRemoteNode(
  kernel: KernelRuntime,
  nodeId: string,
  initialFiles: Record<string, string>,
  options: { homeDir?: string; dirs?: string[] } = {},
) {
  const files = new Map(Object.entries(initialFiles))
  const homeDir = options.homeDir ?? '/remote-home'
  const readPaths: string[] = []
  let closed = false
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const fakeSocket = {
    OPEN: 1, CLOSED: 3, get readyState() { return closed ? 3 : 1 },
    once(ev: string, fn: (...args: unknown[]) => void) { (listeners.get(ev) ?? (listeners.set(ev, []), listeners.get(ev)!)).push(fn); return this },
    close() { if (closed) return; closed = true; for (const fn of listeners.get('close') ?? []) fn(); listeners.clear() },
  }
  const computeDirs = () => {
    const set = new Set<string>(['/'])
    for (const dir of [homeDir, ...(options.dirs ?? []), ...[...files.keys()].map((path) => posix.dirname(path))]) {
      for (let cur = dir; !set.has(cur); cur = posix.dirname(cur)) set.add(cur)
    }
    return set
  }
  const resPath = (raw: string, cwd?: string) => {
    let p = raw === '~' ? homeDir : raw.startsWith('~/') ? posix.join(homeDir, raw.slice(2)) : raw
    if (!p.startsWith('/')) p = posix.resolve(cwd?.startsWith('/') ? cwd : '/', p)
    return posix.normalize(p)
  }
  const notFound = (path: string) => ({ ok: false as const, error: { code: 'not_found' as const, message: `ENOENT: ${path}` } })
  const statEntry = (path: string, kind: 'file' | 'directory', size = 0, name = posix.basename(path) || '/') => ({ name, path, kind, size, mtimeMs: 1_700_000_000_000 })

  let nextReaderId = 1
  const readers = new Map<string, { path: string; bytes: Buffer }>()
  const issued = await kernel.nodes.issueNodeToken(nodeId)
  const fabric = fabricByKernel.get(kernel)
  assert.ok(fabric, 'kernel did not create its EnvFabric')
  const reg = await testRegistryOf(fabric).register(
    fakeSocket as never,
    { ...NODE_RPC_OFFER, nodeId, token: issued.token, hostname: `${nodeId}.test`, platform: 'linux' },
    () => ({
      envAbsolutePath: async ({ path, cwd }) => ({ ok: true, value: resPath(path, cwd) }),
      envCanonicalPath: async (r: { path: string; cwd?: string }) => { const p = resPath(r.path, r.cwd); return files.has(p) || computeDirs().has(p) ? { ok: true as const, value: p } : notFound(p) },
      envExists: async (r: { path: string; cwd?: string }) => { const p = resPath(r.path, r.cwd); return { ok: true as const, value: files.has(p) || computeDirs().has(p) } },
      envFileInfo: async (r: { path: string; cwd?: string }) => {
        const p = resPath(r.path, r.cwd); const c = files.get(p)
        return c !== undefined ? { ok: true as const, value: statEntry(p, 'file', Buffer.byteLength(c, 'utf8')) } : computeDirs().has(p) ? { ok: true as const, value: statEntry(p, 'directory') } : notFound(p)
      },
      envListDir: async (r: { path: string; cwd?: string }) => {
        const p = resPath(r.path, r.cwd), dirs = computeDirs()
        if (!dirs.has(p)) return notFound(p)
        return { ok: true as const, value: [
          ...[...dirs].filter((dir) => dir !== p && posix.dirname(dir) === p).map((dir) => statEntry(dir, 'directory')),
          ...[...files].filter(([file]) => posix.dirname(file) === p).map(([file, text]) => statEntry(file, 'file', Buffer.byteLength(text, 'utf8'))),
        ] }
      },
      envReadScopedFile: async (r: ScopedFileReadOptions & { path: string }): Promise<RpcResult<BoundedFileReadResult>> => {
        const p = resPath(r.path)
        const parent = posix.relative(resPath(r.withinDir), p)
        if (parent === '..' || parent.startsWith('../')) return { ok: true, value: { kind: 'refused', failure: { stage: 'outside_dir' } } }
        readPaths.push(p)
        const text = files.get(p)
        if (text === undefined) return { ok: true, value: computeDirs().has(p)
          ? { kind: 'refused', failure: { stage: 'not_regular_file', fileKind: 'directory' } }
          : { kind: 'absent' } }
        const size = Buffer.byteLength(text, 'utf8')
        return size <= r.maxBytes
          ? { ok: true, value: { kind: 'content', text } }
          : { ok: true, value: { kind: 'refused', failure: { stage: 'size_exceeded', size, maxBytes: r.maxBytes } } }
      },
      envOpenBinaryReader: async (r: { path: string; cwd?: string }) => {
        const p = resPath(r.path, r.cwd); readPaths.push(p); const c = files.get(p)
        if (c === undefined) return computeDirs().has(p) ? { ok: false as const, error: { code: 'is_directory' as const, message: `EISDIR: ${p}` } } : notFound(p)
        const readerId = `vr-${nextReaderId++}`
        readers.set(readerId, { path: p, bytes: Buffer.from(c, 'utf8') })
        return { ok: true as const, value: { readerId } }
      },
      envBinaryReaderInfo: async (r: { readerId: string }) => { const e = readers.get(r.readerId); return e ? { ok: true as const, value: statEntry(e.path, 'file', e.bytes.length) } : notFound(r.readerId) },
      envBinaryReaderRead: async ({ readerId, offset, length }) => {
        const entry = readers.get(readerId)
        if (!entry) return notFound(readerId)
        const chunk = entry.bytes.subarray(offset, offset + length)
        return { ok: true, value: { base64: chunk.toString('base64'), byteLength: chunk.byteLength } }
      },
      envBinaryReaderClose: async ({ readerId }) => { readers.delete(readerId); return { ok: true, value: null } },
      $close: () => readers.clear(),
    } satisfies Partial<NodeEnvRpcFunctions> & { $close(): void }) as never,
  )
  assert.equal(reg.accepted, true)
  assert.equal(kernel.envFabric.isOnline(nodeId), true)
  return { disconnect: () => fakeSocket.close(), files, readPaths }
}

async function openTestKernel(t: TestContext, prefix: string, cwdDirName = 'ws') {
  const root = createTempDir(t, prefix)
  const dataDir = join(root, 'data'), cwd = join(root, cwdDirName)
  mkdirSync(dataDir, { recursive: true }); mkdirSync(cwd, { recursive: true })
  const open = async (plugins: Parameters<typeof openMinimalRuntime>[0], autoStart: boolean) => {
    let fabric: EnvFabric | undefined
    const execution: EnvFabricFactory = (ports) => (fabric = withLocalSkillHome(createEnvFabric(ports), dataDir))
    const runtime = await openMinimalRuntime(plugins, { t, dataDir, cwd, execution, autoStart })
    assert.ok(fabric)
    fabricByKernel.set(runtime.kernel, fabric)
    return runtime
  }
  const { kernel, faux, close } = await open([createWorkflowPlugin()], true)
  return { kernel, faux, root, dataDir, cwd, close, reopen: async () => (await open([], false)).kernel }
}

it('最小内核夹具传播关闭失败、清理自管目录并保留原始启动错误', async () => {
  const shutdownError = new HelmxError('teardown_failed', 'test close failure', 500)
  const startupError = new Error('test startup failure')
  const injectCloseFailure = (kernel: KernelRuntime) => {
    const close = kernel.close.bind(kernel)
    kernel.close = async () => {
      await close()
      throw shutdownError
    }
  }
  let cleanup: (() => void | Promise<void>) | undefined
  const runtime = await openMinimalRuntime([], {
    autoStart: false,
    t: { onTestFinished: (fn) => { cleanup = fn } },
    beforeStart: injectCloseFailure,
  })
  assert.ok(cleanup)
  const isShutdownError = (error: unknown) => error === shutdownError
  await assert.rejects(runtime.close(), isShutdownError)
  assert.ok(existsSync(runtime.dataDir))
  const dispose = cleanup
  await assert.rejects(async () => { await dispose() }, isShutdownError)
  assert.equal(existsSync(runtime.dataDir), false)

  let rolledBackDir: string | undefined
  await assert.rejects(() => openMinimalRuntime([], {
    autoStart: false,
    beforeStart(kernel) {
      rolledBackDir = kernel.dataDir
      injectCloseFailure(kernel)
      throw startupError
    },
  }), (error) => error === startupError)
  assert.ok(rolledBackDir)
  assert.equal(existsSync(rolledBackDir), false)
})

it('lead 与 workflow 独立授权、共同启停，只有显式技能命令才展开正文', async (t) => {
  const { kernel, faux } = await openTestKernel(t, 'helmx-lead-')
  const conv = await kernel.conversations.createConversation({})
  const visible = async () => (await kernel.scopedSkills.listAvailableForConversation(conv.profileId, conv))
    .available.filter((skill) => skill.managedByPlugin === WORKFLOW_PLUGIN_ID).map((skill) => skill.id).sort()
  assert.deepEqual(await visible(), ['lead', 'workflow'])
  const { text } = await kernel.scopedSkills.loadSkillForConversation(conv.id, { skillId: 'lead' })
  const prompts: string[] = []
  for (const input of ['添加取消功能', '/skill:lead 添加取消功能']) {
    faux.setResponses([(ctx) => {
      const user = ctx.messages.filter((m) => m.role === 'user').at(-1)
      const content = user?.content ?? ''
      prompts.push(typeof content === 'string' ? content : content.map((part) => part.type === 'text' ? part.text : '').join(''))
      return fauxAssistantMessage('ok')
    }])
    await kernel.conversations.submitInput(conv.id, input)
    await kernel.conversations.waitForIdle(conv.id)
  }
  assert.equal(prompts[0], '添加取消功能')
  assert.equal(prompts[1], `<skill id="lead">\n${text}\n</skill>\n\n添加取消功能`)

  await kernel.profiles.save({ id: 'workflow-only', name: 'Workflow only', skills: ['workflow'] })
  const restricted = await kernel.conversations.createConversation({ profileId: 'workflow-only' })
  const submit = (id: number) => kernel.conversations.submitInput(id, '/skill:lead 添加取消功能')
  await assertRejectsCode(() => submit(restricted.id), 'skill_not_available', 403)
  await kernel.plugins.disable(WORKFLOW_PLUGIN_ID)
  assert.deepEqual(await visible(), [])
  await assertRejectsCode(() => submit(conv.id), 'skill_not_available', 403)
  await kernel.plugins.enable(WORKFLOW_PLUGIN_ID)
  assert.deepEqual(await visible(), ['lead', 'workflow'])
  assert.equal((await kernel.scopedSkills.loadSkillForConversation(conv.id, { skillId: 'lead' })).text, text)
})

describe('Skill × Workflow 伴生脚本直连与统一脚本来源集成', () => {
  it('workflows.save 支持三源互斥（script / 本地与远端 scriptPath / skill）、权限边界与离线 409', async (t) => {
    const { kernel, dataDir, cwd, root } = await openTestKernel(t, 'helmx-wf-sources-save-')
    await kernel.plugins.register({ id: 'test:disabled-owner', name: 'Disabled Owner', definePlugin() {} })
    await kernel.plugins.disable('test:disabled-owner')

    writeSkillFiles(join(dataDir, 'skills'), 'review-pack', {
      'SKILL.md': skillMd('Review Pack'),
      'workflows/review.js': 'export const meta = { name: "skill-review", description: "from skill" }\nreturn "reviewed"',
    })
    writeSkillFiles(join(dataDir, 'skills'), 'disabled-pack', {
      'SKILL.md': skillMd('Disabled Pack', 'managedByPlugin: test:disabled-owner'),
      'workflows/hidden.js': 'export const meta = { name: "hidden-wf", description: "disabled" }\nreturn 1',
    })
    const localScriptPath = join(cwd, 'local-save.js')
    const hubTrapPath = join(root, 'hub-only-trap.js')
    writeFileSync(localScriptPath, 'export const meta = { name: "local-file", description: "from local disk" }\nreturn "local"', 'utf8')
    writeFileSync(hubTrapPath, 'export const meta = { name: "trap", description: "must never be read for offline remote" }\nreturn "trap"', 'utf8')

    writeSkillFiles(join(dataDir, 'skills'), 'remote-kit', {
      'SKILL.md': skillMd('Hub copy'),
      'helmx/kit.json': JSON.stringify({ schemaVersion: 1, version: '3.0.0' }),
      'workflows/sync.js': 'export const meta = { name: "hub-skill-wf", description: "from Hub skill" }\nreturn "hub"',
      'workflows/hub-only.js': 'export const meta = { name: "hub-only", description: "from Hub skill" }\nreturn "hub"',
    })
    const remote = await registerVirtualRemoteNode(kernel, 'remote-box', {
      '/remote-only/repo/.git': 'gitdir: /remote-only/git-meta',
      '/remote-home/.helmx/skills/remote-kit/SKILL.md': skillMd('Machine copy'),
      '/remote-home/.helmx/skills/remote-kit/helmx/kit.json': JSON.stringify({ schemaVersion: 1, version: '2.0.0' }),
      '/remote-home/.helmx/skills/remote-kit/workflows/sync.js': 'export const meta = { name: "machine-skill-wf", description: "from machine skill" }\nreturn "machine"',
      '/remote-only/repo/scripts/deploy.js': 'export const meta = { name: "remote-deploy", description: "from remote node" }\nreturn "remote"',
      '/remote-only/repo/scripts/huge.js': 'export const meta = { name: "huge" }\n//' + 'x'.repeat(MAX_SCRIPT_LENGTH + 50),
      '/remote-only/repo/.helmx/skills/remote-kit/SKILL.md': skillMd('Remote Kit'),
      '/remote-only/repo/.helmx/skills/remote-kit/helmx/kit.json': JSON.stringify({ schemaVersion: 1, version: '1.0.0' }),
      '/remote-only/repo/.helmx/skills/remote-kit/workflows/sync.js': 'export const meta = { name: "remote-skill-wf", description: "from remote ws skill" }\nreturn "rskill"',
    }, { dirs: ['/remote-only/repo'] })

    await kernel.profiles.save({ id: 'limited', name: 'Limited', skills: ['other-skill'] })
    const localConv = await kernel.conversations.createConversation({ title: 'Local Conv', cwd })
    const limitedConv = await kernel.conversations.createConversation({ title: 'Limited Conv', cwd, profileId: 'limited' })
    const remoteConv = await kernel.conversations.createConversation({ title: 'Remote Conv', nodeId: 'remote-box', cwd: '/remote-only/repo' })

    const savedInline = await wfSave(kernel, { script: 'export const meta = { name: "inline-one", description: "inline" }\nreturn 1' })
    assert.deepEqual({ created: savedInline.created, name: savedInline.workflow.name }, { created: true, name: 'inline-one' })
    for (const [input, conversationId, expectedName] of [
      [{ scriptPath: 'local-save.js' }, localConv.id, 'local-file'],
      [{ scriptPath: 'scripts/deploy.js' }, remoteConv.id, 'remote-deploy'],
      [{ skill: { skillId: 'review-pack', path: 'workflows/review.js' } }, localConv.id, 'skill-review'],
      [{ skill: { skillId: 'remote-kit', path: 'workflows/sync.js' } }, remoteConv.id, 'remote-skill-wf'],
    ] as const) {
      assert.equal((await wfSave(kernel, input, { conversationId })).workflow.name, expectedName)
    }
    assert.ok(remote.readPaths.includes('/remote-only/repo/scripts/deploy.js'))
    const catalog = await kernel.scopedSkills.listCatalog({ conversationId: remoteConv.id })
    const skill = catalog.skills.find(({ id }) => id === 'remote-kit')!
    assert.equal(skill.origin?.kind, 'project')
    assert.deepEqual(skill.shadowed?.map(({ kind }) => kind), ['machine', 'hub-custom'])
    assert.equal((await wfSave(kernel, { nodeId: 'remote-box', skill: { skillId: 'remote-kit', path: 'workflows/sync.js' } })).workflow.name, 'machine-skill-wf')
    await assertRejectsCode(() => wfSave(kernel, { skill: { skillId: 'remote-kit', path: 'workflows/hub-only.js' } }, { conversationId: remoteConv.id }), 'not_found', 404)
    await kernel.plugins.register(createSkillKitsPlugin())
    for (const [scope, version] of [[{ conversationId: remoteConv.id }, '1.0.0'], [{ nodeId: 'remote-box' }, '2.0.0'], [{}, '3.0.0']] as const) {
      const { kits } = await kernel.plugins.invokeAction('builtin:skill-kits', 'status', scope) as SkillKitsStatusResponse
      assert.equal(kits.find(({ skillId }) => skillId === 'remote-kit')?.version, version)
    }
    const caller = { conversationId: localConv.id }
    const savedRemoteStandalone = await wfSave(kernel, { scriptPath: 'scripts/deploy.js', nodeId: 'remote-box', cwd: '/remote-only/repo', overwrite: true }, caller)
    assert.equal((await wfSave(kernel, { conversationId: remoteConv.id, scriptPath: 'scripts/deploy.js', overwrite: true }, caller)).workflow.name, 'remote-deploy')
    await assertRejectsCode(() => wfSave(kernel, { profileId: 'limited', skill: { skillId: 'review-pack', path: 'workflows/review.js' } }, caller), 'skill_not_available', 403)
    assert.deepEqual({ created: savedRemoteStandalone.created, name: savedRemoteStandalone.workflow.name }, { created: false, name: 'remote-deploy' })

    for (const [input, context, code, status] of [
      [{ scriptPath: '/remote-only/repo/scripts/missing.js', nodeId: 'remote-box' }, undefined, 'not_found', 404],
      [{ scriptPath: '/remote-only/repo/scripts/huge.js', nodeId: 'remote-box' }, undefined, 'validation_error', 400],
      [{ skill: { skillId: 'review-pack', path: 'workflows/review.js' } }, { conversationId: limitedConv.id }, 'skill_not_available', 403],
      [{ skill: { skillId: 'disabled-pack', path: 'workflows/hidden.js' } }, undefined, 'skill_not_available', 403],
    ] as const) {
      await assertRejectsCode(() => wfSave(kernel, input, context), code, status)
    }

    remote.disconnect()
    assert.equal(kernel.envFabric.isOnline('remote-box'), false)
    await assertRejectsCode(() => wfSave(kernel, { scriptPath: hubTrapPath, nodeId: 'remote-box' }), 'node_offline', 409)

    for (const invalid of [
      {},
      { script: 'export const meta = { name: "x" }\nreturn 1', scriptPath: localScriptPath },
      { scriptPath: localScriptPath, skill: { skillId: 'review-pack', path: 'workflows/review.js' } },
      { script: 'export const meta = { name: "x" }\nreturn 1', nodeId: 'local' },
    ]) {
      await assertRejectsCode(() => wfSave(kernel, invalid), 'validation_error', 400)
    }
  })

  it('workflows.run 支持 skill 直连：meta.inputSchema 校验、展示名回退、优先级、Profile.skills 403、断点续跑与重启恢复', async (t) => {
    const { kernel, dataDir, cwd, close, reopen } = await openTestKernel(t, 'helmx-wf-sources-skill-run-')
    writeSkillFiles(join(dataDir, 'skills'), 'pr-review', {
      'SKILL.md': skillMd('PR Review'),
      'workflows/review.js': 'export const meta = { name: "PR Review Flow", description: "Review", inputSchema: { type: "object", required: ["branch"], properties: { branch: { type: "string" }, strict: { type: "boolean", default: true } } } }\nreturn { source: "hub", branch: args.branch, strict: args.strict }',
      'workflows/bare.js': 'return "bare-ok"',
      'workflows/restartable.js': 'export const meta = { name: "Restartable Skill", description: "restart" }\nreturn await action("test:gate.hold", {}, { idempotent: true })',
      'workflows/flaky.js': 'export const meta = { name: "Flaky Skill Flow", description: "resume" }\nconst r = await action("env.exec", { command: ["node", "-e", "process.stdout.write(String(40 + 2))"] })\nif (args?.fail) throw new Error("intentional step 2 failure")\nreturn { execOut: r.output }',
    })
    writeSkillFiles(join(cwd, '.helmx', 'skills'), 'pr-review', {
      'SKILL.md': skillMd('Workspace Review'),
      'workflows/review.js': 'export const meta = { name: "Workspace Review", description: "from project", inputSchema: { type: "object", required: ["branch"], properties: { branch: { type: "string" }, strict: { type: "boolean", default: true } } } }\nreturn { source: "project", branch: args.branch, strict: args.strict }',
    })

    await kernel.profiles.save({ id: 'restricted', name: 'Restricted', skills: ['unrelated'] })
    const conv = await kernel.conversations.createConversation({ title: 'Skill Run Conv', cwd })
    const restrictedConv = await kernel.conversations.createConversation({ title: 'Restricted Skill Conv', cwd, profileId: 'restricted' })

    await assertRejectsCode(() => wfRun(kernel, { conversationId: conv.id, skill: { skillId: 'pr-review', path: 'workflows/review.js' }, args: {}, wait: true }), 'validation_error', 400)

    const run = await wfRun(kernel, { conversationId: conv.id, skill: { skillId: 'pr-review', path: 'workflows/review.js' }, args: { branch: 'main' }, wait: true })
    assert.deepEqual({ status: run.status, name: run.name, skillSource: run.skillSource, result: run.result }, {
      status: 'completed', name: 'Workspace Review', skillSource: { skillId: 'pr-review', path: 'workflows/review.js' }, result: { source: 'project', branch: 'main', strict: true },
    })

    const bareErr = await assertRejectsCode(() => wfRun(kernel, { skill: { skillId: 'pr-review', path: 'workflows/bare.js' }, wait: true }), 'workflow_failed', 500, /export const meta/)
    const bareRunId = String((bareErr.details as { runId?: unknown } | undefined)?.runId ?? '')
    assert.ok(bareRunId.startsWith('wf_'))
    const bareInspected = await wfInspect(kernel, bareRunId)
    assert.equal(bareInspected.name, 'pr-review/workflows/bare.js')
    assert.deepEqual(bareInspected.skillSource, { skillId: 'pr-review', path: 'workflows/bare.js' })

    for (const target of [{ conversationId: restrictedConv.id }, { profileId: 'restricted' }]) {
      await assertRejectsCode(() => wfRun(kernel, { ...target, skill: { skillId: 'pr-review', path: 'workflows/restartable.js' }, wait: true }), 'skill_not_available', 403)
    }

    await assertRejectsCode(() => wfRun(kernel, { skill: { skillId: 'pr-review', path: 'workflows/flaky.js' }, cwd, wait: true }), 'not_found', 404)
    const failedErr = await assertRejectsCode(() => wfRun(kernel, { skill: { skillId: 'pr-review', path: 'workflows/flaky.js' }, args: { fail: true }, wait: true }), 'workflow_failed', 500, /intentional step 2 failure/)
    const failedRun = await wfInspect(kernel, String((failedErr.details as { runId?: unknown } | undefined)?.runId ?? ''))
    assert.deepEqual({ status: failedRun.status, resumable: failedRun.resumable, skillSource: failedRun.skillSource }, {
      status: 'failed', resumable: true, skillSource: { skillId: 'pr-review', path: 'workflows/flaky.js' },
    })
    rmSync(join(dataDir, 'skills', 'pr-review', 'workflows', 'flaky.js'))
    const resumedRun = await wfRun(kernel, { resumeFromRunId: failedRun.id, args: { fail: false }, wait: true })
    assert.deepEqual({ status: resumedRun.status, replayedFrom: resumedRun.replayedFrom, skillSource: resumedRun.skillSource, result: resumedRun.result }, {
      status: 'completed', replayedFrom: failedRun.id, skillSource: { skillId: 'pr-review', path: 'workflows/flaky.js' }, result: { execOut: '42' },
    })

    // 真实重启恢复：优雅停机挂起 -> 删除源文件 -> 重启后从 detail.script 快照恢复完成
    const enteredGate = deferred<void>()
    const registerGate = (k: KernelRuntime, hold: boolean) => k.plugins.register({
      id: 'test:gate', name: 'Test Gate',
      definePlugin(ctx) {
        ctx.action({
          id: 'hold', description: 'gate', inputSchema: { type: 'object', properties: {} }, outputSchema: { type: 'string' }, idempotent: true,
          handler: hold
            ? (_i, actionCtx) => new Promise<string>(resolve => {
                enteredGate.resolve()
                // An accepted operation may complete while shutdown drains the receipt sink.
                const finish = () => resolve('restarted-ok')
                if (actionCtx.signal?.aborted) finish(); else actionCtx.signal?.addEventListener('abort', finish, { once: true })
              })
            : async () => { throw new Error('Already committed') },
        })
      },
    })
    await registerGate(kernel, true)
    const inFlight = await wfRun(kernel, { skill: { skillId: 'pr-review', path: 'workflows/restartable.js' } })
    await enteredGate.promise
    assert.deepEqual(inFlight.skillSource, { skillId: 'pr-review', path: 'workflows/restartable.js' })
    const persisted = JSON.parse(readFileSync(join(dataDir, 'plugins', 'builtin%3Aworkflow', 'runs', `${inFlight.id}.detail.json`), 'utf8')) as Record<string, unknown>
    assert.equal(typeof persisted['script'], 'string')

    await close()
    rmSync(join(dataDir, 'skills', 'pr-review', 'workflows', 'restartable.js'))
    const reopened = await reopen()
    await registerGate(reopened, false)
    await reopened.plugins.register(createWorkflowPlugin())
    await reopened.start()

    let recovered: WorkflowRunSummary | undefined
    await waitFor(async () => { recovered = await wfInspect(reopened, inFlight.id); return recovered.status !== 'running' }, { timeoutMs: 10_000, intervalMs: 25 })
    assert.equal(recovered?.nodes?.[0]?.cached, true, recovered?.error)
    assert.deepEqual({ status: recovered?.status, result: recovered?.result, skillSource: recovered?.skillSource }, {
      status: 'completed', result: 'restarted-ok', skillSource: { skillId: 'pr-review', path: 'workflows/restartable.js' },
    })
  })

  it('远端节点 scriptPath 经 EnvFabric 读取、离线 409 不回退本机磁盘，且断点续跑依赖快照', async (t) => {
    const { kernel, cwd } = await openTestKernel(t, 'helmx-wf-sources-remote-run-')
    const hubTrapPath = join(cwd, 'exists-on-hub.js')
    writeFileSync(hubTrapPath, 'export const meta = { name: "hub-trap" }\nreturn "LEAKED_FROM_HUB"', 'utf8')
    const remote = await registerVirtualRemoteNode(kernel, 'remote-box', {
      '/remote-only/repo/workflows/check.js': 'export const meta = { name: "Remote Check", description: "only on remote" }\nif (args?.fail) throw new Error("remote step fail")\nreturn { from: "remote-rpc", tag: args?.tag ?? "v1" }',
      '/remote-only/repo/workflows/oversize.js': 'return "' + 'a'.repeat(MAX_SCRIPT_LENGTH + 20) + '"',
    }, { dirs: ['/remote-only/repo'] })
    const remoteConv = await kernel.conversations.createConversation({ title: 'Remote Script Conv', nodeId: 'remote-box', cwd: '/remote-only/repo' })

    const convRun = await wfRun(kernel, { conversationId: remoteConv.id, scriptPath: 'workflows/check.js', args: { tag: 'v2' }, wait: true })
    assert.deepEqual({ status: convRun.status, name: convRun.name, result: convRun.result }, { status: 'completed', name: 'Remote Check', result: { from: 'remote-rpc', tag: 'v2' } })
    assert.ok(remote.readPaths.includes('/remote-only/repo/workflows/check.js'))

    const failedErr = await assertRejectsCode(() => wfRun(kernel, { scriptPath: '/remote-only/repo/workflows/check.js', nodeId: 'remote-box', args: { fail: true }, wait: true }), 'workflow_failed', 500, /remote step fail/)
    const failedRemote = await wfInspect(kernel, String((failedErr.details as { runId?: unknown } | undefined)?.runId ?? ''))
    assert.deepEqual({ status: failedRemote.status, resumable: failedRemote.resumable }, { status: 'failed', resumable: true })

    await assertRejectsCode(() => wfRun(kernel, { scriptPath: '/remote-only/repo/workflows/nope.js', nodeId: 'remote-box', wait: true }), 'not_found', 404)
    await assertRejectsCode(() => wfRun(kernel, { scriptPath: '/remote-only/repo/workflows/oversize.js', nodeId: 'remote-box', wait: true }), 'validation_error', 400)

    remote.disconnect()
    await assertRejectsCode(() => wfRun(kernel, { scriptPath: hubTrapPath, nodeId: 'remote-box', wait: true }), 'node_offline', 409)

    const resumedRemote = await wfRun(kernel, { resumeFromRunId: failedRemote.id, args: { fail: false, tag: 'resumed' }, wait: true })
    assert.deepEqual({ status: resumedRemote.status, replayedFrom: resumedRemote.replayedFrom, result: resumedRemote.result }, {
      status: 'completed', replayedFrom: failedRemote.id, result: { from: 'remote-rpc', tag: 'resumed' },
    })
  })

  it('SubagentWorkflow 工具支持 skill 直连与远端 scriptPath，并诚实报告权限与互斥错误', async (t) => {
    const { kernel, faux, dataDir, cwd } = await openTestKernel(t, 'helmx-wf-sources-tool-')
    writeSkillFiles(join(dataDir, 'skills'), 'reviewer', {
      'SKILL.md': skillMd('Reviewer'),
      'workflows/pr-check.js': 'export const meta = { name: "Tool PR Check", description: "Check PR", inputSchema: { type: "object", required: ["target"], properties: { target: { type: "string" }, mode: { type: "string", default: "fast" } } } }\nreturn { checked: args.target, mode: args.mode }',
    })
    await registerVirtualRemoteNode(kernel, 'remote-box', {
      '/remote-only/repo/workflows/remote-tool.js': 'export const meta = { name: "Remote Tool WF", description: "remote" }\nreturn { ok: true, where: "remote-box" }',
    }, { dirs: ['/remote-only/repo'] })
    await kernel.profiles.save({ id: 'no-reviewer', name: 'No Reviewer', skills: ['other'] })
    const normalConv = await kernel.conversations.createConversation({ title: 'Tool Normal', cwd })
    const restrictedConv = await kernel.conversations.createConversation({ title: 'Tool Restricted', cwd, profileId: 'no-reviewer' })
    const remoteConv = await kernel.conversations.createConversation({ title: 'Tool Remote', nodeId: 'remote-box', cwd: '/remote-only/repo' })

    const runIdOk = parseRunId(await runWorkflowToolTurn(kernel, faux, normalConv.id, { skill: { skillId: 'reviewer', path: 'workflows/pr-check.js' }, args: { target: 'main' }, background: false }, '用 skill 跑评审', '完成评审'))
    assert.ok(runIdOk)
    const ok = await wfInspect(kernel, runIdOk)
    assert.deepEqual({ name: ok.name, skillSource: ok.skillSource, result: ok.result }, {
      name: 'Tool PR Check', skillSource: { skillId: 'reviewer', path: 'workflows/pr-check.js' }, result: { checked: 'main', mode: 'fast' },
    })

    const textDenied = await runWorkflowToolTurn(kernel, faux, restrictedConv.id, { skill: { skillId: 'reviewer', path: 'workflows/pr-check.js' }, args: { target: 'main' }, background: false }, '受限 skill', '已拒绝')
    assert.match(textDenied, /workflow_failed/)
    assert.match(textDenied, /unavailable|skill_not_available|whitelist/i)

    const textConflict = await runWorkflowToolTurn(kernel, faux, normalConv.id, { skill: { skillId: 'reviewer', path: 'workflows/pr-check.js' }, script: 'return 1', background: false }, '互斥', '已处理')
    assert.match(textConflict, /workflow_failed/)
    assert.match(textConflict, /exactly one of/)

    const runIdRemote = parseRunId(await runWorkflowToolTurn(kernel, faux, remoteConv.id, { scriptPath: 'workflows/remote-tool.js', background: false }, '远端脚本', '完成'))
    assert.ok(runIdRemote)
    assert.deepEqual((await wfInspect(kernel, runIdRemote)).result, { ok: true, where: 'remote-box' })
  })

  it('DSL 嵌套 workflow() 支持 { script }、{ skill }（含 inputSchema 与权限）和远端 { scriptPath }（含离线 409）', async (t) => {
    const { kernel, dataDir, cwd } = await openTestKernel(t, 'helmx-wf-sources-nested-')
    writeSkillFiles(join(dataDir, 'skills'), 'nest-skill', {
      'SKILL.md': skillMd('Nest Skill'),
      'workflows/child.js': 'export const meta = { name: "Nested Skill Child", description: "child", inputSchema: { type: "object", required: ["n"], properties: { n: { type: "integer" }, mul: { type: "integer", default: 10 } } } }\nreturn args.n * args.mul',
    })
    const remote = await registerVirtualRemoteNode(kernel, 'remote-box', {
      '/remote-only/repo/sub/child-remote.js': 'export const meta = { name: "Remote Child", description: "remote" }\nreturn `remote:${args.msg}`',
    }, { dirs: ['/remote-only/repo'] })
    await kernel.profiles.save({ id: 'deny-nest', name: 'Deny Nest', skills: ['none'] })
    const remoteConv = await kernel.conversations.createConversation({ title: 'Nested Remote', nodeId: 'remote-box', cwd: '/remote-only/repo' })
    const deniedConv = await kernel.conversations.createConversation({ title: 'Nested Denied', cwd, profileId: 'deny-nest' })

    const run = await wfRun(kernel, {
      conversationId: remoteConv.id, wait: true,
      script: [
        'export const meta = { name: "Parent All Sources", description: "parent" }',
        'const a = await workflow({ script: "export const meta = { name: \\"Inline Child\\", description: \\"inline\\" }\\nreturn args.x + 1" }, { x: 4 })',
        'const b = await workflow({ skill: { skillId: "nest-skill", path: "workflows/child.js" } }, { n: 3 })',
        'const c = await workflow({ scriptPath: "sub/child-remote.js" }, { msg: "ok" })',
        'return { a, b, c }',
      ].join('\n'),
    })
    assert.equal(run.status, 'completed', run.error)
    assert.deepEqual(run.result, { a: 5, b: 30, c: 'remote:ok' })

    await assertRejectsCode(() => wfRun(kernel, { conversationId: remoteConv.id, script: 'export const meta = { name: "Bad", description: "t" }\nreturn await workflow({ skill: { skillId: "nest-skill", path: "workflows/child.js" } }, {})', wait: true }), 'workflow_failed', 500, /inputSchema|required|n/i)
    await assertRejectsCode(() => wfRun(kernel, { conversationId: deniedConv.id, script: 'export const meta = { name: "Denied", description: "t" }\nreturn await workflow({ skill: { skillId: "nest-skill", path: "workflows/child.js" } }, { n: 2 })', wait: true }), 'workflow_failed', 500, /unavailable|whitelist|skill_not_available/i)
    remote.disconnect()
    await assertRejectsCode(() => wfRun(kernel, { conversationId: remoteConv.id, script: 'export const meta = { name: "Offline", description: "t" }\nreturn await workflow({ scriptPath: "sub/child-remote.js" }, { msg: "late" })', wait: true }), 'workflow_failed', 500, /离线|offline/i)
  })

  it('Profile.restrictToCwd: true 严守 scriptPath 边界（save / run / SubagentWorkflow / 嵌套 workflow），同时放行 cwd 内脚本、已保存 name 与可见 skill', async (t) => {
    const { kernel, faux, dataDir, root, cwd: ws } = await openTestKernel(t, 'helmx-wf-sources-restrict-', 'repo')
    const siblingPrefixDir = join(root, 'repo-evil')
    mkdirSync(join(ws, 'workflows'), { recursive: true }); mkdirSync(siblingPrefixDir, { recursive: true })
    const outsideAbs = join(root, 'outside.js'), siblingAbs = join(siblingPrefixDir, 'evil.js')
    writeFileSync(join(ws, 'workflows', 'inside.js'), 'export const meta = { name: "inside-wf", description: "inside" }\nreturn "inside-ok"', 'utf8')
    writeFileSync(outsideAbs, 'export const meta = { name: "outside-wf", description: "outside" }\nreturn "LEAKED"', 'utf8')
    writeFileSync(siblingAbs, 'export const meta = { name: "outside-wf", description: "outside" }\nreturn "LEAKED"', 'utf8')

    await wfSave(kernel, { script: 'export const meta = { name: "saved-shared", description: "saved" }\nreturn "saved-ok"' })
    writeSkillFiles(join(dataDir, 'skills'), 'allowed-skill', { 'SKILL.md': skillMd('Allowed Skill'), 'workflows/ok.js': 'export const meta = { name: "skill-ok", description: "skill" }\nreturn "skill-ok"' })
    await kernel.profiles.save({ id: 'sandboxed', name: 'Sandboxed', restrictToCwd: true, skills: ['allowed-skill'] })
    const conv = await kernel.conversations.createConversation({ title: 'Sandboxed Conv', cwd: ws, profileId: 'sandboxed' })

    for (const badPath of [outsideAbs, '../outside.js', siblingAbs, '../repo-evil/evil.js', '~/secret.js']) {
      await assertRejectsCode(() => wfSave(kernel, { scriptPath: badPath }, { conversationId: conv.id }), 'path_outside_workspace', 403)
    }
    assert.equal((await wfSave(kernel, { scriptPath: 'workflows/inside.js' }, { conversationId: conv.id })).workflow.name, 'inside-wf')
    assert.equal((await wfSave(kernel, { skill: { skillId: 'allowed-skill', path: 'workflows/ok.js' } }, { conversationId: conv.id })).workflow.name, 'skill-ok')

    for (const input of [
      ...[outsideAbs, '../outside.js', siblingAbs, '~/secret.js'].map((scriptPath) => ({ conversationId: conv.id, scriptPath })),
      { profileId: 'sandboxed', scriptPath: outsideAbs },
      { profileId: 'sandboxed', cwd: ws, scriptPath: '../repo-evil/evil.js' },
      { profileId: 'sandboxed', nodeId: 'remote-offline-box', cwd: '/remote/repo', scriptPath: '../repo-evil/evil.js' },
    ]) {
      await assertRejectsCode(() => wfRun(kernel, { ...input, wait: true }), 'path_outside_workspace', 403)
    }
    assert.equal((await wfRun(kernel, { conversationId: conv.id, scriptPath: 'workflows/inside.js', wait: true })).result, 'inside-ok')
    assert.equal((await wfRun(kernel, { profileId: 'sandboxed', cwd: ws, scriptPath: 'workflows/inside.js', wait: true })).result, 'inside-ok')
    assert.equal((await wfRun(kernel, { conversationId: conv.id, name: 'saved-shared', wait: true })).result, 'saved-ok')
    assert.equal((await wfRun(kernel, { conversationId: conv.id, skill: { skillId: 'allowed-skill', path: 'workflows/ok.js' }, wait: true })).result, 'skill-ok')

    const deniedText = await runWorkflowToolTurn(kernel, faux, conv.id, { scriptPath: '../outside.js', background: false }, '越界', '已拦截')
    assert.match(deniedText, /workflow_failed/)
    assert.match(deniedText, /path_outside_workspace/)
    const okRunId = parseRunId(await runWorkflowToolTurn(kernel, faux, conv.id, { scriptPath: 'workflows/inside.js', background: false }, '工作区内', '完成'))
    assert.ok(okRunId)
    assert.equal((await wfInspect(kernel, okRunId)).result, 'inside-ok')

    for (const input of [
      { conversationId: conv.id, script: 'export const meta = { name: "Nested Escape", description: "t" }\nreturn await workflow({ scriptPath: "../repo-evil/evil.js" })' },
      { profileId: 'sandboxed', cwd: ws, script: 'export const meta = { name: "Standalone Nested Escape", description: "t" }\nreturn await workflow({ scriptPath: "../outside.js" })' },
    ]) {
      await assertRejectsCode(() => wfRun(kernel, { ...input, wait: true }), 'workflow_failed', 500, /path_outside_workspace/)
    }
    const nestedAllowed = await wfRun(kernel, {
      conversationId: conv.id, wait: true,
      script: 'export const meta = { name: "Nested Allowed", description: "t" }\nreturn { a: await workflow({ scriptPath: "workflows/inside.js" }), b: await workflow({ name: "saved-shared" }), c: await workflow({ skill: { skillId: "allowed-skill", path: "workflows/ok.js" } }) }',
    })
    assert.deepEqual(nestedAllowed.result, { a: 'inside-ok', b: 'saved-ok', c: 'skill-ok' })
  })
})
