/**
 * Shared tool execution fixtures (`makeTestToolDeps`, `makeMockToolApi`, `makeRecordingFileEnv`)
 * for `@helmx/kernel` tool unit tests.
 */
import type { Context } from '@earendil-works/chord/context'
import { LineScanner, type LineScan } from '@earendil-works/pi-durable/env'
import { createEnvFabric } from '@helmx/envfabric'
import { createProxyMock } from '@helmx/test-kit'
import type { ExecutionTargetPort } from '../../src/runtime/execution-ports.js'
import type { HelmxToolDeps } from '../../src/runtime/tool-deps.js'
import { ArtifactService, InMemoryArtifactRepository, SecretStash, ensureDataDir } from '../../src/services/index.js'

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
  const notFound = (path: string) => ({ ok: false as const, error: { code: 'not_found', message: `ENOENT: ${path}` } })

  return {
    calls,
    env: {
      id: options.id ?? 'remote:rec-file-node',
      absolutePath: async (path: string) => ({ ok: true, value: path }),
      joinPath: async (parts: string[]) => ({ ok: true, value: parts.join('/') }),
      canonicalPath: async (path: string, context: Context) => {
        record('canonicalPath', path, context)
        return { ok: true, value: canonical(path) }
      },
      exists: async (path: string, context: Context) => {
        record('exists', path, context)
        return { ok: true, value: files.has(path) }
      },
      fileInfo: async (path: string, context: Context) => {
        record('fileInfo', path, context)
        const content = files.get(path)
        if (content === undefined && options.missingFileInfoAsNotFound) return notFound(path)
        return { ok: true, value: { kind: 'file', size: content === undefined ? 16 : Buffer.byteLength(content, 'utf8') } }
      },
      readTextFile: async (path: string, context: Context) => {
        record('readTextFile', path, context)
        const content = files.get(path)
        return content === undefined ? notFound(path) : { ok: true, value: content }
      },
      openBinaryReader: async (path: string, _opts: { noFollow?: boolean } | undefined, context: Context) => {
        record('openBinaryReader', path, context)
        const content = files.get(path)
        if (content === undefined) return notFound(path)
        const bytes = Buffer.from(content, 'utf8')
        return {
          ok: true,
          value: {
            info: async () => ({ ok: true, value: { name: path, path, kind: 'file', size: bytes.length, mtimeMs: 1 } }),
            read: async (offset: number, length: number) => ({ ok: true, value: bytes.subarray(offset, offset + length) }),
            scanLines: async (scanOpts: { startLine: number; endLine?: number }): Promise<{ ok: true; value: LineScan }> => {
              const scanner = new LineScanner(scanOpts.startLine, scanOpts.endLine)
              scanner.push(bytes)
              return { ok: true, value: scanner.finish() }
            },
            close: async () => {},
          },
        }
      },
      writeFile: async (path: string, content: string, context: Context) => {
        record('writeFile', path, context)
        files.set(path, content)
        return { ok: true, value: void 0 }
      },
      createDir: async (path: string, _options: { recursive?: boolean }, context: Context) => {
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

const UNUSED_TOOL_API = async (): Promise<never> => {
  throw new Error('not used in test')
}

/** Shared minimal tool `api` stub for calling `createReadTool`/`createWriteTool`/`createEditTool`. */
export function makeMockToolApi(cwd: string, conversationId = 1) {
  return createProxyMock(
    {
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
      getTask: async () => undefined,
      conversation: async () => undefined,
    },
    () => UNUSED_TOOL_API,
  ) as never
}
