/**
 * Shared CLI test fixtures and execution helpers (`packages/cli/test/helpers/cli-harness.ts`).
 * Reuses Mock Hub, auto-cleaned temp directories, and DTO factories from `@helmx/test-kit`
 * to avoid duplicating `startHub / makeEnv / run / tempDir` boilerplate across CLI test files.
 */

import assert from 'node:assert/strict'
import { runCli } from '../../src/index.js'
import type { StdinSource } from '../../src/options.js'
import { useTempDir, type CleanupRegistrar } from '@helmx/test-kit/node'
import {
  startMockHub,
  type MockHttpHit,
  type MockHubHandle,
  type MockRouteHandler,
  type StartMockHubOptions,
} from '@helmx/test-kit/http'

const makeDir = useTempDir

export {
  deferred,
  jsonResponse,
  makeConversationSummary,
  makePluginSummary,
  makeProfile,
  sleep,
  waitFor,
} from '@helmx/test-kit'
export type { Deferred, WaitForOptions } from '@helmx/test-kit'

export {
  cleanupDir,
  makeTempDir,
  sanitizedHostEnv,
  useTempDir,
} from '@helmx/test-kit/node'
export type { CleanupRegistrar } from '@helmx/test-kit/node'

export {
  startMockHub,
  startMockHub as startCliMockHub,
} from '@helmx/test-kit/http'
export type {
  MockHttpHit,
  MockHubHandle,
  MockRouteHandler,
  MockRouteResult,
  StartMockHubOptions,
} from '@helmx/test-kit/http'

/** Snapshot of stdout, stderr, and exit code returned by `runCliCaptured`. */
export interface CliCapturedResult {
  out: string
  err: string
  code: number
}

/** Optional injections for `runCliCaptured` (stdin / cwd / fetch / onStdout). */
export interface RunCliCapturedOptions {
  stdin?: StdinSource
  cwd?: string
  fetch?: typeof fetch
  onStdout?: (text: string) => void
}

/**
 * Build isolated CLI test environment variables (injecting test `HELMX_HUB_URL`, `HELMX_DATA_DIR`, and `HELMX_TOKEN` by default).
 * Any key explicitly set to `undefined` in `extra` is deleted from the returned env object.
 */
export function makeCliEnv(
  hubUrl: string,
  dataDir: string,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HELMX_HUB_URL: hubUrl,
    HELMX_DATA_DIR: dataDir,
    HELMX_TOKEN: 't-test',
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

/**
 * Execute `runCli` with captured output, returning `{ out, err, code }` without touching process stdio.
 */
export async function runCliCaptured(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  options: RunCliCapturedOptions = {},
): Promise<CliCapturedResult> {
  let out = ''
  let err = ''
  const code = await runCli(argv, {
    env,
    stdout: (text) => {
      out += text
      options.onStdout?.(text)
    },
    stderr: (text) => {
      err += text
    },
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
  })
  return { out, err, code }
}

/**
 * Parse the `error` object emitted on stderr by CLI `--json` mode. Non-fatal `{ warning }` lines may
 * precede the error (e.g. skipped plugin action manifests), so the last non-empty stderr line is the error envelope.
 */
export function parseCliError<TDetails = Record<string, unknown>>(result: {
  err: string
}): { code: string; message: string; details?: TDetails } {
  const lines = result.err.split('\n').filter((line) => line.trim() !== '')
  const parsed = JSON.parse(lines.at(-1) ?? '') as {
    error: { code: string; message: string; details?: TDetails }
  }
  return parsed.error
}

/** Parse every stderr line as JSON (warnings and the error envelope); fails if any line is not a JSON object. */
export function parseCliStderrLines<T = Record<string, unknown>>(result: { err: string }): T[] {
  return result.err
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as T)
}

export type CliRunOpts = RunCliCapturedOptions & {
  env?: NodeJS.ProcessEnv
  extraEnv?: NodeJS.ProcessEnv
}

export interface CliBoundRunner {
  readonly dir: string
  readonly env: NodeJS.ProcessEnv
  run(argv: readonly string[], options?: CliRunOpts): Promise<CliCapturedResult>
  ok(argv: readonly string[], options?: CliRunOpts): Promise<CliCapturedResult>
  json<T = any>(argv: readonly string[], options?: CliRunOpts): Promise<T>
  fail<TDetails = Record<string, unknown>>(
    argv: readonly string[],
    expectedCode: string,
    options?: CliRunOpts & { exitCode?: number; match?: RegExp },
  ): Promise<{ res: CliCapturedResult; err: { code: string; message: string; details?: TDetails } }>
}

export interface MockHubCliFixture extends CliBoundRunner {
  readonly hub: MockHubHandle
  readonly hits: MockHttpHit[]
  readonly url: string
  lastHit(pred?: (hit: MockHttpHit) => boolean): MockHttpHit | undefined
  jsonRequest<T = unknown>(
    argv: readonly string[], expected: Pick<MockHttpHit, 'method' | 'path' | 'body'>, options?: CliRunOpts,
  ): Promise<T>
}

export interface OpenMockHubCliOptions {
  prefix?: string
  env?: NodeJS.ProcessEnv
  hub?: Omit<StartMockHubOptions, 'autoRegisterCleanup'>
  defaultRunOptions?: RunCliCapturedOptions
}

function withJsonFlag(argv: readonly string[]): readonly string[] {
  const dashIdx = argv.indexOf('--')
  const head = dashIdx === -1 ? argv : argv.slice(0, dashIdx)
  if (head.includes('--json')) return argv
  return dashIdx === -1 ? [...argv, '--json'] : [...head, '--json', ...argv.slice(dashIdx)]
}

export function assertCliOk(res: CliCapturedResult, label?: string): CliCapturedResult {
  assert.equal(res.code, 0, label ? `${label}: ${res.err}` : res.err)
  return res
}

export function assertCliJson<T = any>(res: CliCapturedResult, label?: string): T {
  assertCliOk(res, label)
  return JSON.parse(res.out) as T
}

export function assertCliError<TDetails = Record<string, unknown>>(
  res: CliCapturedResult,
  expectedCode: string,
  options: { exitCode?: number; match?: RegExp; label?: string } = {},
): { code: string; message: string; details?: TDetails } {
  if (options.exitCode !== undefined) assert.equal(res.code, options.exitCode, options.label ?? res.err)
  else assert.notEqual(res.code, 0, options.label ?? `expected non-zero exit for ${expectedCode}`)
  const err = parseCliError<TDetails>(res)
  assert.equal(err.code, expectedCode, options.label ?? err.message)
  if (options.match) assert.match(err.message, options.match, options.label)
  return err
}

export function assertMatches(text: string, patterns: readonly (RegExp | string)[], label?: string): void {
  for (const p of patterns) {
    if (typeof p === 'string') assert.ok(text.includes(p), label ?? `expected ${JSON.stringify(p)} in:\n${text}`)
    else assert.match(text, p, label)
  }
}

export function assertNotMatches(text: string, patterns: readonly (RegExp | string)[], label?: string): void {
  for (const p of patterns) {
    if (typeof p === 'string') assert.ok(!text.includes(p), label ?? `unexpected ${JSON.stringify(p)} in:\n${text}`)
    else assert.doesNotMatch(text, p, label)
  }
}

export function sseRoute(send: (res: Parameters<MockRouteHandler>[2]) => void): MockRouteHandler {
  return (_body, _request, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    send(res)
    return null
  }
}

export function ndjsonRoute(
  frames: readonly unknown[],
  options: { delayLastMs?: number; onBody?: (body: unknown) => void } = {},
): MockRouteHandler {
  return (body, _req, res) => {
    options.onBody?.(body)
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    const lines = frames.map((f) => `${JSON.stringify(f)}\n`)
    if (options.delayLastMs && lines.length > 1) {
      for (const line of lines.slice(0, -1)) res.write(line)
      setTimeout(() => res.end(lines.at(-1)!), options.delayLastMs)
    } else {
      res.end(lines.join(''))
    }
    return null
  }
}

export function makeActionManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pluginId: 'builtin:gadget',
    id: 'deploy',
    description: 'Deploy gadget',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: { type: 'object' },
    ...overrides,
  }
}

function bindRunner(
  dir: string,
  hubUrl: string,
  baseEnv: NodeJS.ProcessEnv | undefined,
  defaultRunOptions?: RunCliCapturedOptions,
): CliBoundRunner {
  const env = makeCliEnv(hubUrl, dir, baseEnv)
  const run: CliBoundRunner['run'] = (argv, runOpts) => {
    const mergedEnv =
      runOpts?.env ??
      (runOpts?.extraEnv !== undefined ? makeCliEnv(hubUrl, dir, { ...baseEnv, ...runOpts.extraEnv }) : env)
    return runCliCaptured(argv, mergedEnv, { ...defaultRunOptions, ...runOpts })
  }
  return {
    dir,
    env,
    run,
    async ok(argv, opts) {
      return assertCliOk(await run(argv, opts), argv.join(' '))
    },
    async json<T = any>(argv: readonly string[], opts?: CliRunOpts) {
      return assertCliJson<T>(await run(withJsonFlag(argv), opts), argv.join(' '))
    },
    async fail<TDetails = Record<string, unknown>>(
      argv: readonly string[],
      expectedCode: string,
      opts?: CliRunOpts & { exitCode?: number; match?: RegExp },
    ) {
      const res = await run(withJsonFlag(argv), opts)
      const err = assertCliError<TDetails>(res, expectedCode, {
        exitCode: opts?.exitCode ?? 1,
        match: opts?.match,
        label: argv.join(' '),
      })
      return { res, err }
    },
  }
}

export function openOfflineCli(
  t: CleanupRegistrar,
  options: { prefix?: string; env?: NodeJS.ProcessEnv; defaultRunOptions?: RunCliCapturedOptions } = {},
): CliBoundRunner {
  const dir = makeDir(t, options.prefix ?? 'helmx-cli-')
  return bindRunner(dir, 'http://127.0.0.1:1', options.env, options.defaultRunOptions)
}

/**
 * Allocate an auto-cleaned temp `HELMX_DATA_DIR`, start a mock Hub with auto-cleanup registered on `t`,
 * and bind preconfigured `run/ok/json/fail` helpers.
 */
export async function openMockHubCli(
  t: CleanupRegistrar,
  routes: Record<string, MockRouteHandler>,
  options: OpenMockHubCliOptions = {},
): Promise<MockHubCliFixture> {
  const dir = makeDir(t, options.prefix ?? 'helmx-cli-')
  const hub = await startMockHub(routes, { ...options.hub, autoRegisterCleanup: t })
  const runner = bindRunner(dir, hub.url, options.env, options.defaultRunOptions)
  return {
    ...runner,
    hub,
    hits: hub.hits,
    url: hub.url,
    lastHit: (pred) => (pred ? hub.hits.filter(pred).at(-1) : hub.hits.at(-1)),
    async jsonRequest<T>(argv: readonly string[], expected: Pick<MockHttpHit, 'method' | 'path' | 'body'>, opts?: CliRunOpts) {
      const before = hub.hits.length
      const result = await runner.json<T>(argv, opts)
      const hit = hub.hits.at(-1)
      const label = argv.join(' ')
      assert.ok(hit && hub.hits.length > before, `no HTTP request for ${label}`)
      assert.deepEqual({ method: hit.method, path: hit.path, body: hit.body }, { body: undefined, ...expected }, label)
      return result
    },
  }
}
