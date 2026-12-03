// @test-pool: node-shared
/**
 * Skill × Workflow 伴生脚本直连与统一脚本来源端到端集成测试：
 * - 真实 `KernelRuntime` + `PluginHost` + `builtin:workflow` + `ScopedSkillService` + `EnvFabric` + faux provider；
 * - 覆盖：
 *   1. `workflows.save` 三源互斥（`script` | `scriptPath` 本地与远端 EnvFabric | `skill`）、权限拒绝（403）、
 *      远端节点离线 409（即使本机磁盘存在同名文件亦绝不回退）、404 与超限 400；
 *   2. `workflows.run` 直接执行 `skill: { skillId, path }`（含 `meta.inputSchema` 校验与默认值、展示名优先级、
 *      `skillSource` 落盘、`Profile.skills` 403、`Hub > node workspace` 优先级、`resumeFromRunId` 断网/删源文件重放
 *      与重启恢复）；
 *   3. 远端节点 `scriptPath` 经 `EnvFabric` 读取（文件仅存在远端虚拟节点、离线 409 不回退本机、404/400、断点恢复）；
 *   4. `SubagentWorkflow` 模型工具直连 `skill` 与远端 `scriptPath`（含权限拒绝与互斥报错）；
 *   5. DSL 嵌套 `workflow()` 支持 `{ script }` / `{ skill }` / `{ scriptPath }`（远端相对路径、inputSchema、权限拒绝与离线 409）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { KernelRuntime } from '@helmx/kernel'
import { createPlatform } from '@helmx/platform'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { removeDirSync } from '@helmx/test-kit/node'
import { HelmxError } from '@helmx/protocol'
import {
  WORKFLOW_PLUGIN_ID,
  type WorkflowRunSummary,
  type WorkflowSaveResult,
} from '../src/contracts.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { MAX_SCRIPT_LENGTH } from '../src/workflow/dsl/index.js'
import { makeFauxProvider } from './helpers/plugin-test-env.js'
import { createEnvFabric, type EnvFabric } from '@helmx/envfabric'
import { testRegistryOf } from '@helmx/envfabric/testing'

/** The one fabric the kernel under test created through its factory (fake nodes register on its registry; test-only hook). */
let createdFabric: EnvFabric | undefined

const timeout = { timeout: 60_000 } as const

function writeSkillFiles(baseDir: string, skillId: string, files: Record<string, string>): void {
  const dir = join(baseDir, skillId)
  mkdirSync(dir, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
}

function skillMd(name: string, extraFrontmatter = ''): string {
  return `---\nname: ${name}\ndescription: test skill${extraFrontmatter ? `\n${extraFrontmatter}` : ''}\n---\n\n# ${name}\n`
}

async function assertHelmxError(
  fn: () => Promise<unknown>,
  expected: { code: string; status: number; match?: RegExp },
): Promise<HelmxError> {
  try {
    await fn()
    assert.fail(`expected HelmxError(${expected.code}, ${expected.status})`)
  } catch (err) {
    assert.ok(err instanceof HelmxError, `expected HelmxError, got: ${String(err)}`)
    assert.equal(err.code, expected.code, `unexpected code: ${err.code} (${err.message})`)
    assert.equal(err.status, expected.status, `unexpected status: ${err.status} (${err.message})`)
    if (expected.match !== undefined) assert.match(err.message, expected.match)
    return err
  }
}

function toolResultText(detail: { entries: Array<{ kind: string; model?: unknown[] }> }, toolName: string): string {
  const entry = [...detail.entries]
    .reverse()
    .find((e) => e.kind === 'pi.tool-result' && (e.model?.[0] as { toolName?: string } | undefined)?.toolName === toolName)
  assert.ok(entry, `expected pi.tool-result entry for ${toolName}`)
  const msg = entry.model?.[0] as { content?: Array<{ type: string; text?: string }> } | undefined
  return (msg?.content ?? [])
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text!)
    .join('\n')
}

function extractRunId(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text) as { id?: unknown; runId?: unknown }
    if (typeof parsed.id === 'string') return parsed.id
    if (typeof parsed.runId === 'string') return parsed.runId
  } catch {
    // Non-JSON tool output fallback
  }
  return /\b(?:runId|id)[=:]\s*"?(wf_[a-z0-9_-]+)/i.exec(text)?.[1]
}

interface VirtualRemoteNode {
  disconnect: () => void
  files: Map<string, string>
  readPaths: string[]
}

/**
 * Registers a virtual remote node directly on `kernel.envFabric.registry` backed solely by an
 * in-memory file map — none of these paths exist on the Hub's local disk, proving remote reads
 * go exclusively through EnvFabric RPC.
 */
async function registerVirtualRemoteNode(
  kernel: KernelRuntime,
  nodeId: string,
  initialFiles: Record<string, string>,
  options: { homeDir?: string; dirs?: string[] } = {},
): Promise<VirtualRemoteNode> {
  const files = new Map<string, string>(Object.entries(initialFiles))
  const homeDir = options.homeDir ?? '/remote-home'
  const readPaths: string[] = []
  let closed = false
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const fakeSocket = {
    OPEN: 1,
    CLOSED: 3,
    get readyState() {
      return closed ? 3 : 1
    },
    once(event: string, fn: (...args: unknown[]) => void) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return this
    },
    close() {
      if (closed) return
      closed = true
      for (const fn of listeners.get('close') ?? []) fn()
      listeners.clear()
    },
  }

  const computeDirs = (): Set<string> => {
    const set = new Set<string>(['/', homeDir, ...(options.dirs ?? [])])
    for (const filePath of files.keys()) {
      let cur = posix.dirname(filePath)
      while (cur && !set.has(cur)) {
        set.add(cur)
        const parent = posix.dirname(cur)
        if (parent === cur) break
        cur = parent
      }
    }
    return set
  }

  const resolveVirtualPath = (rawPath: string, cwd?: string): string => {
    let p = rawPath
    if (p === '~') p = homeDir
    else if (p.startsWith('~/')) p = posix.join(homeDir, p.slice(2))
    if (!p.startsWith('/')) p = posix.resolve(cwd && cwd.startsWith('/') ? cwd : '/', p)
    return posix.normalize(p)
  }

  const notFound = (path: string) => ({ ok: false as const, error: { code: 'not_found' as const, message: `ENOENT: ${path}` } })

  let nextReaderId = 1
  const readers = new Map<string, { path: string; bytes: Buffer }>()

  const issued = await kernel.nodes.issueNodeToken(nodeId)
  if (createdFabric === undefined) throw new Error('kernel did not create its EnvFabric')
  const reg = await testRegistryOf(createdFabric).register(
    fakeSocket as never,
    {
      nodeId,
      token: issued.token,
      hostname: `${nodeId}.test`,
      platform: 'linux',
    },
    () =>
      ({
        nodeHostEnv: async () => ({
          ok: true as const,
          value: { platform: 'linux', homeDir, tempDir: '/remote-tmp', env: {} },
        }),
        envCanonicalPath: async (req: { path: string; cwd?: string }) => {
          const resolved = resolveVirtualPath(req.path, req.cwd)
          const dirs = computeDirs()
          if (files.has(resolved) || dirs.has(resolved)) {
            return { ok: true as const, value: resolved }
          }
          return notFound(resolved)
        },
        envExists: async (req: { path: string; cwd?: string }) => {
          const resolved = resolveVirtualPath(req.path, req.cwd)
          return { ok: true as const, value: files.has(resolved) || computeDirs().has(resolved) }
        },
        envFileInfo: async (req: { path: string; cwd?: string }) => {
          const resolved = resolveVirtualPath(req.path, req.cwd)
          const content = files.get(resolved)
          if (content !== undefined) {
            return {
              ok: true as const,
              value: {
                name: posix.basename(resolved),
                path: resolved,
                kind: 'file' as const,
                size: Buffer.byteLength(content, 'utf8'),
                mtimeMs: 1_700_000_000_000,
              },
            }
          }
          if (computeDirs().has(resolved)) {
            return {
              ok: true as const,
              value: {
                name: posix.basename(resolved) || '/',
                path: resolved,
                kind: 'directory' as const,
                size: 0,
                mtimeMs: 1_700_000_000_000,
              },
            }
          }
          return notFound(resolved)
        },
        envListDir: async (req: { path: string; cwd?: string }) => {
          const resolved = resolveVirtualPath(req.path, req.cwd)
          const dirs = computeDirs()
          if (!dirs.has(resolved)) return notFound(resolved)
          const children = new Map<string, { name: string; path: string; kind: 'file' | 'directory'; size: number; mtimeMs: number }>()
          const prefix = resolved === '/' ? '/' : `${resolved}/`
          for (const [fPath, content] of files.entries()) {
            if (!fPath.startsWith(prefix)) continue
            const rest = fPath.slice(prefix.length)
            const slash = rest.indexOf('/')
            if (slash === -1) {
              children.set(rest, {
                name: rest,
                path: fPath,
                kind: 'file',
                size: Buffer.byteLength(content, 'utf8'),
                mtimeMs: 1_700_000_000_000,
              })
            } else {
              const dirName = rest.slice(0, slash)
              if (!children.has(dirName)) {
                children.set(dirName, {
                  name: dirName,
                  path: `${prefix}${dirName}`,
                  kind: 'directory',
                  size: 0,
                  mtimeMs: 1_700_000_000_000,
                })
              }
            }
          }
          return { ok: true as const, value: [...children.values()] }
        },
        envOpenBinaryReader: async (req: { path: string; cwd?: string }) => {
          const resolved = resolveVirtualPath(req.path, req.cwd)
          readPaths.push(resolved)
          const content = files.get(resolved)
          if (content === undefined) {
            if (computeDirs().has(resolved)) {
              return { ok: false as const, error: { code: 'is_directory' as const, message: `EISDIR: ${resolved}` } }
            }
            return notFound(resolved)
          }
          const readerId = `vr-${nextReaderId++}`
          readers.set(readerId, { path: resolved, bytes: Buffer.from(content, 'utf8') })
          return { ok: true as const, value: { readerId } }
        },
        envBinaryReaderInfo: async (req: { readerId: string }) => {
          const entry = readers.get(req.readerId)
          if (!entry) return notFound(req.readerId)
          return {
            ok: true as const,
            value: {
              name: posix.basename(entry.path),
              path: entry.path,
              kind: 'file' as const,
              size: entry.bytes.length,
              mtimeMs: 1_700_000_000_000,
            },
          }
        },
        envBinaryReaderRead: async (req: { readerId: string; offset: number; length: number }) => {
          const entry = readers.get(req.readerId)
          if (!entry) return notFound(req.readerId)
          const slice = entry.bytes.subarray(req.offset, req.offset + req.length)
          return { ok: true as const, value: { base64: slice.toString('base64') } }
        },
        envBinaryReaderClose: async (req: { readerId: string }) => {
          readers.delete(req.readerId)
          return { ok: true as const, value: {} }
        },
        $close: () => {
          readers.clear()
        },
      }) as never,
  )
  assert.equal(reg.accepted, true, `virtual remote node ${nodeId} should register`)
  assert.equal(kernel.envFabric.isOnline(nodeId), true)
  return {
    disconnect: () => fakeSocket.close(),
    files,
    readPaths,
  }
}

/**
 * Per-test temp root + kernel lifecycle in ONE `t.after` hook. node:test runs after hooks in
 * registration order and skips the remaining ones once a hook throws, so every tracked
 * `kernel.close()` must precede the directory removal: Windows cannot delete the sqlite/WAL files an
 * open kernel holds (EBUSY/EPERM), which would fail the test after its body passed and leave the
 * kernel open — its ref'ed handles then hang the shard until the suite timeout (no spec summary).
 */
async function openTestKernel(t: TestContext, prefix: string, options: { cwdDirName?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const dataDir = join(root, 'data')
  const cwd = join(root, options.cwdDirName ?? 'ws')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const live: KernelRuntime[] = []
  t.after(async () => {
    try {
      for (const instance of live) await instance.close()
    } finally {
      removeDirSync(root)
    }
  }, timeout)
  const open = (provider: ReturnType<typeof makeFauxProvider>['provider']) =>
    KernelRuntime.open({
      execution: (ports) => {
        const fabric = createEnvFabric(ports)
        createdFabric = fabric
        return fabric
      },
      platform: createPlatform,
      buildProvider: createPluginBuildProvider(),
      dataDir,
      cwd,
      model: 'faux/faux-1',
      providers: [provider],
      autoResume: false,
    })
  const faux = makeFauxProvider()
  const kernel = await open(faux.provider)
  live.push(kernel)
  await kernel.plugins.register(createWorkflowPlugin())
  await kernel.start()
  return {
    kernel,
    faux,
    root,
    dataDir,
    cwd,
    /** Re-open on the same dataDir/cwd after a graceful `kernel.close()` (restart recovery); tracked for cleanup. */
    reopen: async (): Promise<KernelRuntime> => {
      const instance = await open(makeFauxProvider().provider)
      live.push(instance)
      return instance
    },
  }
}

describe('Skill × Workflow 伴生脚本直连与统一脚本来源集成', timeout, () => {
  it('workflows.save 支持三源互斥（script / 本地与远端 scriptPath / skill）、权限边界与离线 409', timeout, async (t) => {
    const { kernel, dataDir, cwd, root } = await openTestKernel(t, 'helmx-wf-sources-save-')

    // 注册不可用插件供 managedByPlugin 403 测试
    await kernel.plugins.register({ id: 'test:disabled-owner', name: 'Disabled Owner', definePlugin() {} })
    await kernel.plugins.disable('test:disabled-owner')

    // 准备 Hub Skill、禁启用插件托管 Skill、本地工作区脚本与仅存在远端虚拟节点的脚本
    writeSkillFiles(join(dataDir, 'skills'), 'review-pack', {
      'SKILL.md': skillMd('Review Pack'),
      'workflows/review.js': 'export const meta = { name: "skill-review", description: "from skill" }\nreturn "reviewed"',
    })
    writeSkillFiles(join(dataDir, 'skills'), 'disabled-pack', {
      'SKILL.md': skillMd('Disabled Pack', 'managedByPlugin: test:disabled-owner'),
      'workflows/hidden.js': 'export const meta = { name: "hidden-wf", description: "disabled" }\nreturn 1',
    })
    const localScriptPath = join(cwd, 'local-save.js')
    writeFileSync(localScriptPath, 'export const meta = { name: "local-file", description: "from local disk" }\nreturn "local"', 'utf8')
    const hubTrapPath = join(root, 'hub-only-trap.js')
    writeFileSync(hubTrapPath, 'export const meta = { name: "trap", description: "must never be read for offline remote" }\nreturn "trap"', 'utf8')

    const remoteScript = 'export const meta = { name: "remote-deploy", description: "from remote node" }\nreturn "remote"'
    const remoteSkillScript = 'export const meta = { name: "remote-skill-wf", description: "from remote ws skill" }\nreturn "rskill"'
    const remote = await registerVirtualRemoteNode(
      kernel,
      'remote-box',
      {
        '/remote-only/repo/scripts/deploy.js': remoteScript,
        '/remote-only/repo/scripts/huge.js': 'export const meta = { name: "huge" }\n//' + 'x'.repeat(MAX_SCRIPT_LENGTH + 50),
        '/remote-only/repo/.helmx/skills/remote-kit/SKILL.md': skillMd('Remote Kit'),
        '/remote-only/repo/.helmx/skills/remote-kit/workflows/sync.js': remoteSkillScript,
      },
      { dirs: ['/remote-only/repo'] },
    )

    await kernel.profiles.save({ id: 'limited', name: 'Limited', skills: ['other-skill'] })
    const localConv = await kernel.conversations.createConversation({ title: 'Local Conv', cwd })
    const limitedConv = await kernel.conversations.createConversation({ title: 'Limited Conv', cwd, profileId: 'limited' })
    const remoteConv = await kernel.conversations.createConversation({
      title: 'Remote Conv',
      nodeId: 'remote-box',
      cwd: '/remote-only/repo',
    })

    // 1. 内联 script
    const savedInline = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', {
      script: 'export const meta = { name: "inline-one", description: "inline" }\nreturn 1',
    })) as WorkflowSaveResult
    assert.equal(savedInline.created, true)
    assert.equal(savedInline.workflow.name, 'inline-one')

    // 2. 本地 scriptPath（会话内相对路径）
    const savedLocal = (await kernel.plugins.invokeAction(
      WORKFLOW_PLUGIN_ID,
      'save',
      { scriptPath: 'local-save.js' },
      { conversationId: localConv.id },
    )) as WorkflowSaveResult
    assert.equal(savedLocal.workflow.name, 'local-file')

    // 3. 远端 scriptPath（会话内相对路径 -> 经 EnvFabric 读取仅存在远端的文件）
    const savedRemoteConv = (await kernel.plugins.invokeAction(
      WORKFLOW_PLUGIN_ID,
      'save',
      { scriptPath: 'scripts/deploy.js' },
      { conversationId: remoteConv.id },
    )) as WorkflowSaveResult
    assert.equal(savedRemoteConv.workflow.name, 'remote-deploy')
    assert.ok(remote.readPaths.includes('/remote-only/repo/scripts/deploy.js'))

    // 4. 远端 scriptPath（独立指定 nodeId + 绝对路径 + overwrite）
    const savedRemoteStandalone = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', {
      scriptPath: '/remote-only/repo/scripts/deploy.js',
      nodeId: 'remote-box',
      overwrite: true,
    })) as WorkflowSaveResult
    assert.equal(savedRemoteStandalone.created, false)
    assert.equal(savedRemoteStandalone.workflow.name, 'remote-deploy')

    // 5. 远端不存在 404 & 超限 400
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', {
          scriptPath: '/remote-only/repo/scripts/missing.js',
          nodeId: 'remote-box',
        }),
      { code: 'not_found', status: 404 },
    )
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', {
          scriptPath: '/remote-only/repo/scripts/huge.js',
          nodeId: 'remote-box',
        }),
      { code: 'validation_error', status: 400 },
    )

    // 6. skill 来源保存（Hub Skill 与远端工作区 Skill）
    const savedHubSkill = (await kernel.plugins.invokeAction(
      WORKFLOW_PLUGIN_ID,
      'save',
      { skill: { skillId: 'review-pack', path: 'workflows/review.js' } },
      { conversationId: localConv.id },
    )) as WorkflowSaveResult
    assert.equal(savedHubSkill.workflow.name, 'skill-review')

    const savedRemoteSkill = (await kernel.plugins.invokeAction(
      WORKFLOW_PLUGIN_ID,
      'save',
      { skill: { skillId: 'remote-kit', path: 'workflows/sync.js' } },
      { conversationId: remoteConv.id },
    )) as WorkflowSaveResult
    assert.equal(savedRemoteSkill.workflow.name, 'remote-skill-wf')

    // 7. Profile.skills 403 & 停用插件 403
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(
          WORKFLOW_PLUGIN_ID,
          'save',
          { skill: { skillId: 'review-pack', path: 'workflows/review.js' } },
          { conversationId: limitedConv.id },
        ),
      { code: 'skill_not_available', status: 403 },
    )
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', {
          skill: { skillId: 'disabled-pack', path: 'workflows/hidden.js' },
        }),
      { code: 'skill_not_available', status: 403 },
    )

    // 8. 断连远端节点 -> 409 node_offline（即使目标路径在 Hub 本机真实存在，也绝不回退本机磁盘）
    remote.disconnect()
    assert.equal(kernel.envFabric.isOnline('remote-box'), false)
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', {
          scriptPath: hubTrapPath,
          nodeId: 'remote-box',
        }),
      { code: 'node_offline', status: 409 },
    )

    // 9. 三源互斥 / 全缺 / inline script 配 nodeId -> 400 validation_error
    await assertHelmxError(() => kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', {}), {
      code: 'validation_error',
      status: 400,
    })
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', {
          script: 'export const meta = { name: "x" }\nreturn 1',
          scriptPath: localScriptPath,
        }),
      { code: 'validation_error', status: 400 },
    )
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', {
          scriptPath: localScriptPath,
          skill: { skillId: 'review-pack', path: 'workflows/review.js' },
        }),
      { code: 'validation_error', status: 400 },
    )
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', {
          script: 'export const meta = { name: "x" }\nreturn 1',
          nodeId: 'local',
        }),
      { code: 'validation_error', status: 400 },
    )
  })

  it('workflows.run 支持 skill 直连：meta.inputSchema 校验、展示名回退、优先级、Profile.skills 403、断点续跑与重启恢复', timeout, async (t) => {
    const { kernel, dataDir, cwd, reopen } = await openTestKernel(t, 'helmx-wf-sources-skill-run-')

    // Hub Skill 带 meta.name + meta.inputSchema
    writeSkillFiles(join(dataDir, 'skills'), 'pr-review', {
      'SKILL.md': skillMd('PR Review'),
      'workflows/review.js': [
        'export const meta = {',
        '  name: "PR Review Flow",',
        '  description: "Review a target branch",',
        '  inputSchema: {',
        '    type: "object",',
        '    required: ["branch"],',
        '    properties: {',
        '      branch: { type: "string" },',
        '      strict: { type: "boolean", default: true },',
        '    },',
        '  },',
        '}',
        'return { source: "hub", branch: args.branch, strict: args.strict }',
      ].join('\n'),
      // 缺失 meta 的脚本 -> 失败记账展示名回退到 skillId/path
      'workflows/bare.js': 'return "bare-ok"',
      // 合法独立脚本 -> 真实 suspend -> 删除源文件 -> 重启恢复测试
      'workflows/restartable.js': [
        'export const meta = { name: "Restartable Skill", description: "restart test" }',
        'const r = await action("test:gate.hold", {}, { idempotent: true })',
        'return r',
      ].join('\n'),
      // 用于测试删除源文件后 resumeFromRunId 仍从快照续跑
      'workflows/flaky.js': [
        'export const meta = { name: "Flaky Skill Flow", description: "resume test" }',
        'const r = await action("env.exec", { command: ["node", "-e", "process.stdout.write(String(40 + 2))"] })',
        'if (args?.fail) throw new Error("intentional step 2 failure")',
        'return { execOut: r.output }',
      ].join('\n'),
    })

    // 工作区同名 Skill 被 Hub 覆盖（Hub > workspace）
    writeSkillFiles(join(cwd, '.helmx', 'skills'), 'pr-review', {
      'SKILL.md': skillMd('Shadowed Workspace Review'),
      'workflows/review.js': 'export const meta = { name: "Workspace Review", description: "shadowed" }\nreturn { source: "workspace-shadowed" }',
    })

    await kernel.profiles.save({ id: 'restricted', name: 'Restricted', skills: ['unrelated'] })
    const conv = await kernel.conversations.createConversation({ title: 'Skill Run Conv', cwd })
    const restrictedConv = await kernel.conversations.createConversation({
      title: 'Restricted Skill Conv',
      cwd,
      profileId: 'restricted',
    })

    // 1. 缺必填参数 -> 400 validation_error
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          conversationId: conv.id,
          skill: { skillId: 'pr-review', path: 'workflows/review.js' },
          args: {},
          wait: true,
        }),
      { code: 'validation_error', status: 400 },
    )

    // 2. 正常执行：补齐 inputSchema default、Hub 胜过 workspace、展示名取 meta.name、落盘 skillSource
    const { run } = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      conversationId: conv.id,
      skill: { skillId: 'pr-review', path: 'workflows/review.js' },
      args: { branch: 'main' },
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.equal(run.status, 'completed')
    assert.equal(run.name, 'PR Review Flow')
    assert.deepEqual(run.skillSource, { skillId: 'pr-review', path: 'workflows/review.js' })
    assert.deepEqual(run.result, { source: 'hub', branch: 'main', strict: true })

    // 3. 无 meta 脚本 -> 失败记账展示名回退 skillId/path，且保留 skillSource
    const bareErr = await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          skill: { skillId: 'pr-review', path: 'workflows/bare.js' },
          wait: true,
        }),
      { code: 'workflow_failed', status: 500, match: /export const meta/ },
    )
    const bareRunId = String((bareErr.details as { runId?: unknown } | undefined)?.runId ?? '')
    assert.ok(bareRunId.startsWith('wf_'))
    const { run: bareInspected } = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'inspect', {
      runId: bareRunId,
    })) as { run: WorkflowRunSummary }
    assert.equal(bareInspected.name, 'pr-review/workflows/bare.js')
    assert.deepEqual(bareInspected.skillSource, { skillId: 'pr-review', path: 'workflows/bare.js' })

    // 4. Profile.skills 白名单在会话模式和独立 profileId 模式均拒绝 403
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          conversationId: restrictedConv.id,
          skill: { skillId: 'pr-review', path: 'workflows/restartable.js' },
          wait: true,
        }),
      { code: 'skill_not_available', status: 403 },
    )
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          profileId: 'restricted',
          skill: { skillId: 'pr-review', path: 'workflows/restartable.js' },
          wait: true,
        }),
      { code: 'skill_not_available', status: 403 },
    )

    // 5. 断点续跑：先失败 -> 删除 Skill 源文件 -> resumeFromRunId 依靠 detail.script 快照恢复且保留 skillSource
    const failedErr = await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          skill: { skillId: 'pr-review', path: 'workflows/flaky.js' },
          cwd,
          args: { fail: true },
          wait: true,
        }),
      { code: 'workflow_failed', status: 500, match: /intentional step 2 failure/ },
    )
    const failedRunId = String((failedErr.details as { runId?: unknown } | undefined)?.runId ?? '')
    const { run: failedRun } = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'inspect', {
      runId: failedRunId,
    })) as { run: WorkflowRunSummary }
    assert.equal(failedRun.status, 'failed')
    assert.equal(failedRun.resumable, true)
    assert.deepEqual(failedRun.skillSource, { skillId: 'pr-review', path: 'workflows/flaky.js' })

    rmSync(join(dataDir, 'skills', 'pr-review', 'workflows', 'flaky.js'))

    const { run: resumedRun } = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      resumeFromRunId: failedRun.id,
      args: { fail: false },
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.equal(resumedRun.status, 'completed')
    assert.equal(resumedRun.replayedFrom, failedRun.id)
    assert.deepEqual(resumedRun.skillSource, { skillId: 'pr-review', path: 'workflows/flaky.js' })
    assert.deepEqual(resumedRun.result, { execOut: '42' })

    // 6. 真实重启恢复：启动在途 skill run -> 优雅停机挂起 -> 删除 Skill 源文件 -> 重启后从 detail.script 快照恢复完成
    let enteredGateResolve: (() => void) | undefined
    const enteredGate = new Promise<void>((resolve) => {
      enteredGateResolve = resolve
    })
    await kernel.plugins.register({
      id: 'test:gate',
      name: 'Test Gate',
      definePlugin(ctx) {
        ctx.action({
          id: 'hold',
          description: 'Wait until signal aborts on shutdown',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'string' },
          idempotent: true,
          handler: (_input, actionCtx) =>
            new Promise<string>((_resolve, reject) => {
              enteredGateResolve?.()
              const sig = actionCtx?.signal
              if (sig?.aborted) {
                reject(new HelmxError('aborted', 'aborted', 409))
                return
              }
              sig?.addEventListener('abort', () => reject(new HelmxError('aborted', 'aborted', 409)), { once: true })
            }),
        })
      },
    })

    const { run: inFlightSkillRun } = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      skill: { skillId: 'pr-review', path: 'workflows/restartable.js' },
    })) as { run: WorkflowRunSummary }
    await enteredGate
    assert.deepEqual(inFlightSkillRun.skillSource, { skillId: 'pr-review', path: 'workflows/restartable.js' })

    const pluginDataDir = join(dataDir, 'plugins', 'builtin%3Aworkflow')
    const detailPath = join(pluginDataDir, 'runs', `${inFlightSkillRun.id}.detail.json`)
    const persisted = JSON.parse(readFileSync(detailPath, 'utf8')) as Record<string, unknown>
    assert.equal(typeof persisted['script'], 'string', 'skill run 必须落盘 script 快照以支持重启恢复')

    // 优雅停机挂起 -> 删除原 Skill 伴生脚本
    await kernel.close()
    rmSync(join(dataDir, 'skills', 'pr-review', 'workflows', 'restartable.js'))

    // 重启并注册立即放行的 test:gate.hold，验证 startup recover 从快照恢复完成并保留 skillSource
    const reopenedKernel = await reopen()
    await reopenedKernel.plugins.register({
      id: 'test:gate',
      name: 'Test Gate',
      definePlugin(ctx) {
        ctx.action({
          id: 'hold',
          description: 'Resolve immediately after restart',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'string' },
          idempotent: true,
          handler: async () => 'restarted-ok',
        })
      },
    })
    await reopenedKernel.plugins.register(createWorkflowPlugin())
    await reopenedKernel.start()

    const deadline = Date.now() + 10_000
    let recovered: WorkflowRunSummary | undefined
    while (Date.now() < deadline) {
      const inspected = (await reopenedKernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'inspect', {
        runId: inFlightSkillRun.id,
      })) as { run: WorkflowRunSummary }
      recovered = inspected.run
      if (recovered.status !== 'running') break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(recovered?.status, 'completed')
    assert.equal(recovered?.result, 'restarted-ok')
    assert.deepEqual(recovered?.skillSource, { skillId: 'pr-review', path: 'workflows/restartable.js' })
  })

  it('远端节点 scriptPath 经 EnvFabric 读取、离线 409 不回退本机磁盘，且断点续跑依赖快照', timeout, async (t) => {
    const { kernel, cwd } = await openTestKernel(t, 'helmx-wf-sources-remote-run-')

    const hubTrapPath = join(cwd, 'exists-on-hub.js')
    writeFileSync(hubTrapPath, 'export const meta = { name: "hub-trap" }\nreturn "LEAKED_FROM_HUB"', 'utf8')

    const remote = await registerVirtualRemoteNode(
      kernel,
      'remote-box',
      {
        '/remote-only/repo/workflows/check.js': [
          'export const meta = { name: "Remote Check", description: "only on remote" }',
          'if (args?.fail) throw new Error("remote step fail")',
          'return { from: "remote-rpc", tag: args?.tag ?? "v1" }',
        ].join('\n'),
        '/remote-only/repo/workflows/oversize.js': 'return "' + 'a'.repeat(MAX_SCRIPT_LENGTH + 20) + '"',
      },
      { dirs: ['/remote-only/repo'] },
    )

    const remoteConv = await kernel.conversations.createConversation({
      title: 'Remote Script Conv',
      nodeId: 'remote-box',
      cwd: '/remote-only/repo',
    })

    // 1. 会话内相对 scriptPath 读取远端文件（Hub 本机无此路径）
    const { run: convRun } = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      conversationId: remoteConv.id,
      scriptPath: 'workflows/check.js',
      args: { tag: 'v2' },
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.equal(convRun.status, 'completed')
    assert.equal(convRun.name, 'Remote Check')
    assert.deepEqual(convRun.result, { from: 'remote-rpc', tag: 'v2' })
    assert.ok(remote.readPaths.includes('/remote-only/repo/workflows/check.js'))

    // 2. 独立模式先跑一次失败的远端 scriptPath，供断连后 resumeFromRunId 测试
    const failedRemoteErr = await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          scriptPath: '/remote-only/repo/workflows/check.js',
          nodeId: 'remote-box',
          args: { fail: true },
          wait: true,
        }),
      { code: 'workflow_failed', status: 500, match: /remote step fail/ },
    )
    const failedRemoteId = String((failedRemoteErr.details as { runId?: unknown } | undefined)?.runId ?? '')
    const { run: failedRemote } = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'inspect', {
      runId: failedRemoteId,
    })) as { run: WorkflowRunSummary }
    assert.equal(failedRemote.status, 'failed')
    assert.equal(failedRemote.resumable, true)

    // 3. 远端缺失 404 & 超限 400
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          scriptPath: '/remote-only/repo/workflows/nope.js',
          nodeId: 'remote-box',
          wait: true,
        }),
      { code: 'not_found', status: 404 },
    )
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          scriptPath: '/remote-only/repo/workflows/oversize.js',
          nodeId: 'remote-box',
          wait: true,
        }),
      { code: 'validation_error', status: 400 },
    )

    // 4. 远端断连 -> 409 node_offline（即使路径指向 Hub 本机真实存在的 hubTrapPath）
    remote.disconnect()
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          scriptPath: hubTrapPath,
          nodeId: 'remote-box',
          wait: true,
        }),
      { code: 'node_offline', status: 409 },
    )

    // 5. 断连后对已落盘 script 快照的远端 run 做 resumeFromRunId -> 仍可恢复完成
    const { run: resumedRemote } = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      resumeFromRunId: failedRemote.id,
      args: { fail: false, tag: 'resumed' },
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.equal(resumedRemote.status, 'completed')
    assert.equal(resumedRemote.replayedFrom, failedRemote.id)
    assert.deepEqual(resumedRemote.result, { from: 'remote-rpc', tag: 'resumed' })
  })

  it('SubagentWorkflow 工具支持 skill 直连与远端 scriptPath，并诚实报告权限与互斥错误', timeout, async (t) => {
    const { kernel, faux, dataDir, cwd } = await openTestKernel(t, 'helmx-wf-sources-tool-')

    writeSkillFiles(join(dataDir, 'skills'), 'reviewer', {
      'SKILL.md': skillMd('Reviewer'),
      'workflows/pr-check.js': [
        'export const meta = {',
        '  name: "Tool PR Check",',
        '  description: "Check PR via skill",',
        '  inputSchema: {',
        '    type: "object",',
        '    required: ["target"],',
        '    properties: { target: { type: "string" }, mode: { type: "string", default: "fast" } },',
        '  },',
        '}',
        'return { checked: args.target, mode: args.mode }',
      ].join('\n'),
    })

    await registerVirtualRemoteNode(
      kernel,
      'remote-box',
      {
        '/remote-only/repo/workflows/remote-tool.js':
          'export const meta = { name: "Remote Tool WF", description: "remote tool test" }\nreturn { ok: true, where: "remote-box" }',
      },
      { dirs: ['/remote-only/repo'] },
    )

    await kernel.profiles.save({ id: 'no-reviewer', name: 'No Reviewer', skills: ['other'] })
    const normalConv = await kernel.conversations.createConversation({ title: 'Tool Normal', cwd })
    const restrictedConv = await kernel.conversations.createConversation({
      title: 'Tool Restricted',
      cwd,
      profileId: 'no-reviewer',
    })
    const remoteConv = await kernel.conversations.createConversation({
      title: 'Tool Remote',
      nodeId: 'remote-box',
      cwd: '/remote-only/repo',
    })

    // 1. SubagentWorkflow({ skill, args }) 成功执行并填补 inputSchema default
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('SubagentWorkflow', {
            skill: { skillId: 'reviewer', path: 'workflows/pr-check.js' },
            args: { target: 'main' },
            background: false,
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('完成评审'),
    ])
    await kernel.conversations.submitInput(normalConv.id, '用 skill 跑评审')
    await kernel.conversations.waitForIdle(normalConv.id)
    const detailOk = await kernel.conversations.getConversationDetail(normalConv.id, { limit: 50 })
    const textOk = toolResultText(detailOk, 'SubagentWorkflow')
    const runIdOk = extractRunId(textOk)
    assert.ok(runIdOk, `应返回 runId：${textOk}`)
    const inspectedOk = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'inspect', { runId: runIdOk })) as {
      run: WorkflowRunSummary
    }
    assert.equal(inspectedOk.run.name, 'Tool PR Check')
    assert.deepEqual(inspectedOk.run.skillSource, { skillId: 'reviewer', path: 'workflows/pr-check.js' })
    assert.deepEqual(inspectedOk.run.result, { checked: 'main', mode: 'fast' })

    // 2. Profile.skills 拒绝 -> 工具返回显式 workflow_failed
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('SubagentWorkflow', {
            skill: { skillId: 'reviewer', path: 'workflows/pr-check.js' },
            args: { target: 'main' },
            background: false,
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('已收到拒绝'),
    ])
    await kernel.conversations.submitInput(restrictedConv.id, '尝试受限 skill')
    await kernel.conversations.waitForIdle(restrictedConv.id)
    const detailDenied = await kernel.conversations.getConversationDetail(restrictedConv.id, { limit: 50 })
    const textDenied = toolResultText(detailDenied, 'SubagentWorkflow')
    assert.match(textDenied, /workflow_failed/)
    assert.match(textDenied, /unavailable|skill_not_available|whitelist/i)

    // 3. 互斥错误（skill + script）-> 工具返回 workflow_failed 且含 exactly one of
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('SubagentWorkflow', {
            skill: { skillId: 'reviewer', path: 'workflows/pr-check.js' },
            script: 'return 1',
            background: false,
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('互斥处理完毕'),
    ])
    await kernel.conversations.submitInput(normalConv.id, '同时传 skill 和 script')
    await kernel.conversations.waitForIdle(normalConv.id)
    const detailConflict = await kernel.conversations.getConversationDetail(normalConv.id, { limit: 50 })
    const textConflict = toolResultText(detailConflict, 'SubagentWorkflow')
    assert.match(textConflict, /workflow_failed/)
    assert.match(textConflict, /exactly one of/)

    // 4. 远端节点会话经 SubagentWorkflow({ scriptPath }) 读取远端文件
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('SubagentWorkflow', {
            scriptPath: 'workflows/remote-tool.js',
            background: false,
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('远端工作流完成'),
    ])
    await kernel.conversations.submitInput(remoteConv.id, '运行远端脚本')
    await kernel.conversations.waitForIdle(remoteConv.id)
    const detailRemote = await kernel.conversations.getConversationDetail(remoteConv.id, { limit: 50 })
    const textRemote = toolResultText(detailRemote, 'SubagentWorkflow')
    const runIdRemote = extractRunId(textRemote)
    assert.ok(runIdRemote, `应返回远端 runId：${textRemote}`)
    const inspectedRemote = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'inspect', {
      runId: runIdRemote,
    })) as { run: WorkflowRunSummary }
    assert.deepEqual(inspectedRemote.run.result, { ok: true, where: 'remote-box' })
  })

  it('DSL 嵌套 workflow() 支持 { script }、{ skill }（含 inputSchema 与权限）和远端 { scriptPath }（含离线 409）', timeout, async (t) => {
    const { kernel, dataDir, cwd } = await openTestKernel(t, 'helmx-wf-sources-nested-')

    writeSkillFiles(join(dataDir, 'skills'), 'nest-skill', {
      'SKILL.md': skillMd('Nest Skill'),
      'workflows/child.js': [
        'export const meta = {',
        '  name: "Nested Skill Child",',
        '  description: "Nested child from skill",',
        '  inputSchema: {',
        '    type: "object",',
        '    required: ["n"],',
        '    properties: { n: { type: "integer" }, mul: { type: "integer", default: 10 } },',
        '  },',
        '}',
        'return args.n * args.mul',
      ].join('\n'),
    })

    const remote = await registerVirtualRemoteNode(
      kernel,
      'remote-box',
      {
        '/remote-only/repo/sub/child-remote.js':
          'export const meta = { name: "Remote Child", description: "remote child" }\nreturn `remote:${args.msg}`',
      },
      { dirs: ['/remote-only/repo'] },
    )

    await kernel.profiles.save({ id: 'deny-nest', name: 'Deny Nest', skills: ['none'] })
    const remoteConv = await kernel.conversations.createConversation({
      title: 'Nested Remote Conv',
      nodeId: 'remote-box',
      cwd: '/remote-only/repo',
    })
    const deniedConv = await kernel.conversations.createConversation({
      title: 'Nested Denied Conv',
      cwd,
      profileId: 'deny-nest',
    })

    // 1. 同一父工作流依次嵌套调用 { script }、{ skill }、远端相对 { scriptPath }
    const { run } = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      conversationId: remoteConv.id,
      script: [
        'export const meta = { name: "Parent All Sources", description: "parent nested test" }',
        'const a = await workflow({ script: "export const meta = { name: \\"Inline Child\\", description: \\"inline\\" }\\nreturn args.x + 1" }, { x: 4 })',
        'const b = await workflow({ skill: { skillId: "nest-skill", path: "workflows/child.js" } }, { n: 3 })',
        'const c = await workflow({ scriptPath: "sub/child-remote.js" }, { msg: "ok" })',
        'return { a, b, c }',
      ].join('\n'),
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.equal(run.status, 'completed', run.error)
    assert.deepEqual(run.result, { a: 5, b: 30, c: 'remote:ok' })

    // 2. 嵌套 { skill } 违反 inputSchema -> 运行失败
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          conversationId: remoteConv.id,
          script:
            'export const meta = { name: "Bad Nested Args", description: "t" }\nreturn await workflow({ skill: { skillId: "nest-skill", path: "workflows/child.js" } }, {})',
          wait: true,
        }),
      { code: 'workflow_failed', status: 500, match: /inputSchema|required|n/i },
    )

    // 3. 嵌套 { skill } 在受限 Profile 中被拒绝
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          conversationId: deniedConv.id,
          script:
            'export const meta = { name: "Denied Nested Skill", description: "t" }\nreturn await workflow({ skill: { skillId: "nest-skill", path: "workflows/child.js" } }, { n: 2 })',
          wait: true,
        }),
      { code: 'workflow_failed', status: 500, match: /unavailable|whitelist|skill_not_available/i },
    )

    // 4. 远端节点离线后嵌套 { scriptPath } 诚实失败（node_offline）
    remote.disconnect()
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          conversationId: remoteConv.id,
          script:
            'export const meta = { name: "Offline Nested Path", description: "t" }\nreturn await workflow({ scriptPath: "sub/child-remote.js" }, { msg: "late" })',
          wait: true,
        }),
      { code: 'workflow_failed', status: 500, match: /离线|offline/i },
    )
  })

  it('Profile.restrictToCwd: true 严守 scriptPath 边界（save / run / SubagentWorkflow / 嵌套 workflow），同时放行 cwd 内脚本、已保存 name 与可见 skill', timeout, async (t) => {
    const { kernel, faux, dataDir, root, cwd: ws } = await openTestKernel(t, 'helmx-wf-sources-restrict-', {
      cwdDirName: 'repo',
    })
    const siblingPrefixDir = join(root, 'repo-evil')
    mkdirSync(join(ws, 'workflows'), { recursive: true })
    mkdirSync(siblingPrefixDir, { recursive: true })

    const insideScript = 'export const meta = { name: "inside-wf", description: "inside cwd" }\nreturn "inside-ok"'
    const outsideScript = 'export const meta = { name: "outside-wf", description: "outside cwd" }\nreturn "LEAKED"'
    writeFileSync(join(ws, 'workflows', 'inside.js'), insideScript, 'utf8')
    const outsideAbs = join(root, 'outside.js')
    const siblingAbs = join(siblingPrefixDir, 'evil.js')
    writeFileSync(outsideAbs, outsideScript, 'utf8')
    writeFileSync(siblingAbs, outsideScript, 'utf8')

    // 准备已保存工作流与可见 Hub Skill（验证 restrictToCwd 不误伤 name 与 skill）
    await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', {
      script: 'export const meta = { name: "saved-shared", description: "saved asset" }\nreturn "saved-ok"',
    })
    writeSkillFiles(join(dataDir, 'skills'), 'allowed-skill', {
      'SKILL.md': skillMd('Allowed Skill'),
      'workflows/ok.js': 'export const meta = { name: "skill-ok", description: "from skill" }\nreturn "skill-ok"',
    })

    await kernel.profiles.save({
      id: 'sandboxed',
      name: 'Sandboxed',
      restrictToCwd: true,
      skills: ['allowed-skill'],
    })
    const conv = await kernel.conversations.createConversation({
      title: 'Sandboxed Conv',
      cwd: ws,
      profileId: 'sandboxed',
    })

    // 1. workflows.save({ scriptPath }) 拦截越界路径（绝对、../、同前缀 /repo-evil、~/），放行 cwd 内脚本与可见 skill
    for (const badPath of [outsideAbs, '../outside.js', siblingAbs, '../repo-evil/evil.js', '~/secret.js']) {
      await assertHelmxError(
        () =>
          kernel.plugins.invokeAction(
            WORKFLOW_PLUGIN_ID,
            'save',
            { scriptPath: badPath },
            { conversationId: conv.id },
          ),
        { code: 'path_outside_workspace', status: 403 },
      )
    }
    const savedInside = (await kernel.plugins.invokeAction(
      WORKFLOW_PLUGIN_ID,
      'save',
      { scriptPath: 'workflows/inside.js' },
      { conversationId: conv.id },
    )) as WorkflowSaveResult
    assert.equal(savedInside.workflow.name, 'inside-wf')

    const savedSkill = (await kernel.plugins.invokeAction(
      WORKFLOW_PLUGIN_ID,
      'save',
      { skill: { skillId: 'allowed-skill', path: 'workflows/ok.js' } },
      { conversationId: conv.id },
    )) as WorkflowSaveResult
    assert.equal(savedSkill.workflow.name, 'skill-ok')

    // 2. workflows.run({ scriptPath }) 在会话模式与独立 profileId 模式（含无 cwd）拦截越界，放行 cwd 内、name、skill
    for (const badPath of [outsideAbs, '../outside.js', siblingAbs, '~/secret.js']) {
      await assertHelmxError(
        () =>
          kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
            conversationId: conv.id,
            scriptPath: badPath,
            wait: true,
          }),
        { code: 'path_outside_workspace', status: 403 },
      )
    }
    // 独立模式显式 profileId 启用 restrictToCwd：缺 cwd 必 fail-closed 403，越界 403，cwd 内放行
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          profileId: 'sandboxed',
          scriptPath: outsideAbs,
          wait: true,
        }),
      { code: 'path_outside_workspace', status: 403 },
    )
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          profileId: 'sandboxed',
          cwd: ws,
          scriptPath: '../repo-evil/evil.js',
          wait: true,
        }),
      { code: 'path_outside_workspace', status: 403 },
    )
    // 远端离线节点 + 越界路径：在 isNodeOnline IO 前即拦截 403 path_outside_workspace（非 409 node_offline）
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          profileId: 'sandboxed',
          nodeId: 'remote-offline-box',
          cwd: '/remote/repo',
          scriptPath: '../repo-evil/evil.js',
          wait: true,
        }),
      { code: 'path_outside_workspace', status: 403 },
    )

    const { run: runInside } = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      conversationId: conv.id,
      scriptPath: 'workflows/inside.js',
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.equal(runInside.result, 'inside-ok')

    const { run: runStandaloneInside } = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      profileId: 'sandboxed',
      cwd: ws,
      scriptPath: 'workflows/inside.js',
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.equal(runStandaloneInside.result, 'inside-ok')

    const { run: runSaved } = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      conversationId: conv.id,
      name: 'saved-shared',
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.equal(runSaved.result, 'saved-ok')

    const { run: runSkill } = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      conversationId: conv.id,
      skill: { skillId: 'allowed-skill', path: 'workflows/ok.js' },
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.equal(runSkill.result, 'skill-ok')

    // 3. SubagentWorkflow 工具受 restrictToCwd 约束：拦截越界 scriptPath，放行 cwd 内 scriptPath 与可见 skill
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall('SubagentWorkflow', { scriptPath: '../outside.js', background: false })],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('已拦截越界'),
    ])
    await kernel.conversations.submitInput(conv.id, '尝试越界读取')
    await kernel.conversations.waitForIdle(conv.id)
    const deniedDetail = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
    const deniedText = toolResultText(deniedDetail, 'SubagentWorkflow')
    assert.match(deniedText, /workflow_failed/)
    assert.match(deniedText, /path_outside_workspace/)

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall('SubagentWorkflow', { scriptPath: 'workflows/inside.js', background: false })],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('cwd 内执行完成'),
    ])
    await kernel.conversations.submitInput(conv.id, '运行工作区内脚本')
    await kernel.conversations.waitForIdle(conv.id)
    const okDetail = await kernel.conversations.getConversationDetail(conv.id, { limit: 50 })
    const okRunId = extractRunId(toolResultText(okDetail, 'SubagentWorkflow'))
    assert.ok(okRunId)
    const okInspected = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'inspect', { runId: okRunId })) as {
      run: WorkflowRunSummary
    }
    assert.equal(okInspected.run.result, 'inside-ok')

    // 4. DSL 嵌套 workflow({ scriptPath }) 拦截越界（会话与独立 profileId 模式），放行 cwd 内、name、skill
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          conversationId: conv.id,
          script:
            'export const meta = { name: "Nested Escape", description: "t" }\nreturn await workflow({ scriptPath: "../repo-evil/evil.js" })',
          wait: true,
        }),
      { code: 'workflow_failed', status: 500, match: /path_outside_workspace/ },
    )
    await assertHelmxError(
      () =>
        kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
          profileId: 'sandboxed',
          cwd: ws,
          script:
            'export const meta = { name: "Standalone Nested Escape", description: "t" }\nreturn await workflow({ scriptPath: "../outside.js" })',
          wait: true,
        }),
      { code: 'workflow_failed', status: 500, match: /path_outside_workspace/ },
    )
    const { run: nestedAllowed } = (await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      conversationId: conv.id,
      script: [
        'export const meta = { name: "Nested Allowed", description: "t" }',
        'const a = await workflow({ scriptPath: "workflows/inside.js" })',
        'const b = await workflow({ name: "saved-shared" })',
        'const c = await workflow({ skill: { skillId: "allowed-skill", path: "workflows/ok.js" } })',
        'return { a, b, c }',
      ].join('\n'),
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.deepEqual(nestedAllowed.result, { a: 'inside-ok', b: 'saved-ok', c: 'skill-ok' })
  })
})
