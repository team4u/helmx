/**
 * Shared KernelRuntime faux-provider fixtures for `packages/kernel/test/runtime*.test.ts`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@earendil-works/chord/context'
import { LineScanner, type LineScan } from '@earendil-works/pi-durable/env'
import { HelmxError } from '@helmx/protocol'
import { KernelRuntime, type KernelRuntimeOptions } from '../../src/runtime/index.js'
import { openHelmxDatabase, type HelmxDatabase } from '../../src/runtime/sqlite.js'
import { HelmxStore } from '../../src/runtime/store.js'
import type { ExecutionTargetPort } from '../../src/runtime/execution-ports.js'
import type { HelmxToolDeps } from '../../src/runtime/tool-deps.js'
import { ArtifactService, InMemoryArtifactRepository, SecretStash, ensureDataDir } from '../../src/services/index.js'
import { createPlatform } from '@helmx/platform'
import { cleanupDir, makeFauxModels, makeTempDir, type CleanupRegistrar } from '../helpers.js'
import { createEnvFabric, type EnvFabric } from '@helmx/envfabric'

export type FauxHandle = ReturnType<typeof makeFauxModels>['faux']
export type TestRuntime = KernelRuntime & { __faux: FauxHandle; __fabric: EnvFabric }

export interface OpenRuntimeOpts extends Omit<Partial<KernelRuntimeOptions>, 'dataDir'> {
  /** Set `false` to skip injecting faux provider/models (keeps default model unset unless `model` is passed). */
  useFaux?: boolean
  fauxOptions?: Parameters<typeof makeFauxModels>[0]
}

/**
 * Faux provider binding: KernelRuntime.open lets options.models inject test Models
 * directly (explicitly for testing); when injected, reloadModels skips overwriting them.
 */
export async function openRuntime(dir: string, opts: OpenRuntimeOpts = {}): Promise<TestRuntime> {
  const { useFaux = true, fauxOptions, execution, platform, cwd, model, models: customModels, ...rest } = opts
  const fauxBundle = useFaux && customModels === undefined ? makeFauxModels(fauxOptions) : undefined
  // Capture the one fabric the kernel creates (tests that need diagnostics / registry reach it through here).
  let createdFabric: EnvFabric | undefined
  const executionFactory =
    execution ??
    ((ports) => {
      const fabric = createEnvFabric(ports)
      createdFabric = fabric
      return fabric
    })
  const resolvedModel = model !== undefined ? model : fauxBundle !== undefined ? 'faux/faux-1' : undefined
  const runtime = await KernelRuntime.open({
    ...rest,
    execution: executionFactory,
    platform: platform ?? createPlatform,
    dataDir: dir,
    cwd: cwd ?? dir,
    ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
    ...(customModels !== undefined
      ? { models: customModels }
      : fauxBundle !== undefined
        ? { models: fauxBundle.models }
        : {}),
  })
  if (execution === undefined && createdFabric === undefined) {
    throw new Error('openRuntime: kernel did not create its EnvFabric')
  }
  return Object.assign(runtime, {
    __faux: fauxBundle?.faux as FauxHandle,
    __fabric: createdFabric as EnvFabric,
  })
}

/**
 * Creates a fresh temp directory and registers `t.onTestFinished` to remove it after the test.
 */
export async function createTempDir(t: CleanupRegistrar, prefix = 'helmx-test-'): Promise<string> {
  const dir = await makeTempDir(prefix)
  t.onTestFinished(() => cleanupDir(dir))
  return dir
}

/**
 * Opens a `KernelRuntime` against `opts.dir` or a fresh auto-cleaned temp directory, registering
 * a single `t.onTestFinished` callback that closes the runtime before removing the temp directory.
 */
export async function openTestRuntime(
  t: CleanupRegistrar,
  opts: OpenRuntimeOpts & { dir?: string; prefix?: string } = {},
): Promise<TestRuntime> {
  const { dir: explicitDir, prefix, ...runtimeOpts } = opts
  const ownedDir = explicitDir === undefined
  const dir = explicitDir ?? (await makeTempDir(prefix ?? 'helmx-rt-'))
  let runtime: TestRuntime
  try {
    runtime = await openRuntime(dir, runtimeOpts)
  } catch (err) {
    if (ownedDir) await cleanupDir(dir).catch(() => {})
    throw err
  }
  t.onTestFinished(async () => {
    await runtime.close().catch(() => {})
    if (ownedDir) await cleanupDir(dir)
  })
  return runtime
}

/**
 * Opens a temporary SQLite `HelmxStore` and registers `t.onTestFinished` to close all opened
 * databases (including any `reopen()` handles) and clean up the temp directory.
 */
export async function openTestStore(
  t: CleanupRegistrar,
  options: { parentDir?: string; prefix?: string } = {},
): Promise<{
  dir: string
  store: HelmxStore
  database: HelmxDatabase
  reopen: () => Promise<{ store: HelmxStore; database: HelmxDatabase }>
}> {
  const dir = await mkdtemp(join(options.parentDir ?? tmpdir(), options.prefix ?? 'helmx-store-'))
  const openDbs: HelmxDatabase[] = []
  const open = async () => {
    const opened = await openStoreAt(dir)
    openDbs.push(opened.database)
    return opened
  }
  t.onTestFinished(async () => {
    for (const db of openDbs.reverse()) {
      await db.close().catch(() => {})
    }
    await cleanupDir(dir)
  })
  const initial = await open()
  return { dir, store: initial.store, database: initial.database, reopen: open }
}

/** Writes a profile (profile.json) under dataDir. */
export function writeProfile(dataDir: string, id: string, fields: Record<string, unknown>): void {
  const dir = join(dataDir, 'profiles', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ id, ...fields }, null, 2))
}

/** Synchronous throw assertion (for markConversationOwnership / setHubUrl synchronous validation). */
export async function assertThrowsSync(fn: () => unknown, code: string): Promise<void> {
  try {
    fn()
  } catch (err) {
    assert.ok(err instanceof HelmxError && err.code === code, `expected ${code}, got ${String(err)}`)
    return
  }
  assert.fail(`expected synchronous throw ${code}, but did not throw`)
}

/** Opens a real SQLite-backed `HelmxStore` at `dir` and loads its snapshot. */
export async function openStoreAt(dir: string): Promise<{ store: HelmxStore; database: HelmxDatabase }> {
  const database = await openHelmxDatabase(dir)
  const store = new HelmxStore(database)
  await store.load()
  return { store, database }
}

/**
 * Runs `fn` against a fresh temporary SQLite `HelmxStore` (under `parentDir` or OS tmpdir),
 * automatically closing any open databases and cleaning up the temp directory in `finally`.
 */
export async function withTempStore<T>(
  fn: (ctx: {
    dir: string
    store: HelmxStore
    database: HelmxDatabase
    reopen: () => Promise<{ store: HelmxStore; database: HelmxDatabase }>
  }) => Promise<T>,
  options: { parentDir?: string; prefix?: string } = {},
): Promise<T> {
  const dir = await mkdtemp(join(options.parentDir ?? tmpdir(), options.prefix ?? 'helmx-store-'))
  const openDbs: HelmxDatabase[] = []
  const open = async () => {
    const opened = await openStoreAt(dir)
    openDbs.push(opened.database)
    return opened
  }
  const initial = await open()
  try {
    return await fn({ dir, store: initial.store, database: initial.database, reopen: open })
  } finally {
    for (const db of openDbs.reverse()) {
      await db.close().catch(() => {})
    }
    await rm(dir, { recursive: true, force: true })
  }
}

/** Writes `SKILL.md` plus optional reference files into `join(root, id)` and returns the skill directory. */
export function makeSkillFixtureDir(
  root: string,
  id: string,
  skillMd: string,
  references: Record<string, string> = {},
): string {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), skillMd)
  for (const [rel, content] of Object.entries(references)) {
    const target = join(dir, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  return dir
}

/** Recording ExecutionEnv call record (shared across path-normalization tool tests). */
export interface RecordedFileEnvCall {
  method: string
  path: string
  context: Context
}

/** Controlled file `ExecutionEnv` double recording exact paths & contexts for remote file tool tests. */
export function makeRecordingFileEnv(options: {
  id?: string
  files?: Map<string, string>
  canonical?: (path: string) => string
  missingFileInfoAsNotFound?: boolean
} = {}): {
  env: Record<string, unknown>
  calls: RecordedFileEnvCall[]
} {
  const calls: RecordedFileEnvCall[] = []
  const files = options.files ?? new Map<string, string>()
  const canonical = options.canonical ?? ((p: string) => p)
  const record = (method: string, path: string, context: Context): void => {
    calls.push({ method, path, context })
  }
  return {
    calls,
    env: {
      id: options.id ?? 'remote:rec-file-node',
      async absolutePath(path: string) {
        return { ok: true, value: path }
      },
      async joinPath(parts: string[]) {
        return { ok: true, value: parts.join('/') }
      },
      async canonicalPath(path: string, context: Context) {
        record('canonicalPath', path, context)
        return { ok: true, value: canonical(path) }
      },
      async exists(path: string, context: Context) {
        record('exists', path, context)
        return { ok: true, value: files.has(path) }
      },
      async fileInfo(path: string, context: Context) {
        record('fileInfo', path, context)
        const content = files.get(path)
        if (content === undefined && options.missingFileInfoAsNotFound) {
          return { ok: false, error: { code: 'not_found', message: `ENOENT: ${path}` } }
        }
        return { ok: true, value: { kind: 'file', size: content === undefined ? 16 : Buffer.byteLength(content, 'utf8') } }
      },
      async readTextFile(path: string, context: Context) {
        record('readTextFile', path, context)
        const content = files.get(path)
        if (content === undefined) {
          return { ok: false, error: { code: 'not_found', message: `ENOENT: ${path}` } }
        }
        return { ok: true, value: content }
      },
      async openBinaryReader(path: string, _opts: { noFollow?: boolean } | undefined, context: Context) {
        record('openBinaryReader', path, context)
        const content = files.get(path)
        if (content === undefined) {
          return { ok: false, error: { code: 'not_found', message: `ENOENT: ${path}` } }
        }
        const bytes = Buffer.from(content, 'utf8')
        return {
          ok: true,
          value: {
            async info() {
              return { ok: true, value: { name: path, path, kind: 'file', size: bytes.length, mtimeMs: 1 } }
            },
            async read(offset: number, length: number) {
              return { ok: true, value: bytes.subarray(offset, offset + length) }
            },
            async scanLines(scanOpts: { startLine: number; endLine?: number }): Promise<{ ok: true; value: LineScan }> {
              const scanner = new LineScanner(scanOpts.startLine, scanOpts.endLine)
              scanner.push(bytes)
              return { ok: true, value: scanner.finish() }
            },
            async close() {},
          },
        }
      },
      async writeFile(path: string, content: string, context: Context) {
        record('writeFile', path, context)
        files.set(path, content)
        return { ok: true, value: void 0 }
      },
      async createDir(path: string, _options: { recursive?: boolean }, context: Context) {
        record('createDir', path, context)
        return { ok: true, value: void 0 }
      },
    },
  }
}

const sharedLocalExecution = createEnvFabric({}).execution

/** Shared minimal `HelmxToolDeps` builder for unit tests. */
export async function makeTestToolDeps(
  dir: string,
  options: { envFabric?: ExecutionTargetPort; nodeIdOf?: (id: number) => string } = {},
): Promise<HelmxToolDeps> {
  await ensureDataDir(dir)
  const stash = new SecretStash()
  const artifacts = new ArtifactService(dir, new InMemoryArtifactRepository(), stash)
  return {
    dataDir: dir,
    defaultCwd: dir,
    hubUrl: 'http://127.0.0.1:3202',
    redact: (t) => stash.redact(t),
    artifacts,
    envFabric: options.envFabric ?? sharedLocalExecution,
    ...(options.nodeIdOf !== undefined ? { nodeIdOf: options.nodeIdOf } : {}),
  }
}

/** Shared minimal tool `api` stub for calling `createReadTool`/`createWriteTool`/`createEditTool`. */
export function makeMockToolApi(cwd: string, conversationId = 1) {
  return {
    taskId: 'test-task',
    conversationId,
    callId: 'call-test-1',
    registry: { tools: [] },
    agent: async () => ({ cwd }),
    models: {},
    env: undefined,
    now: () => Date.now(),
    output: () => {},
    outputWindow: undefined,
    retainedOutput: () => ({ text: '', truncated: false }),
    diagnostic: () => {},
    details: async () => undefined,
    commit: async (change: () => unknown) => change(),
    memo: async () => undefined,
    createTask: async () => {
      throw new Error('not used in test')
    },
    getTask: async () => undefined,
    waitForTask: async () => {
      throw new Error('not used in test')
    },
    conversation: async () => undefined,
    executeTool: async () => {
      throw new Error('not used in test')
    },
  } as never
}
