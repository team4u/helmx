/**
 * Shared CLI test fixtures and execution helpers (`packages/cli/test/helpers/cli-harness.ts`).
 * Reuses Mock Hub, auto-cleaned temp directories, and DTO factories from `@helmx/test-kit`
 * to avoid duplicating `startHub / makeEnv / run / tempDir` boilerplate across CLI test files.
 */

import assert from 'node:assert/strict'
import { ACTION_CATALOG_HEADERS, type ActionManifest } from '@helmx/protocol'
import { runCli } from '../../src/index.js'
import { buildIo, type RunCliOptions, type StdinSource } from '../../src/options.js'
import type { CommandContext } from '../../src/commands/shared.js'
import { useTempDir as makeDir, type CleanupRegistrar } from '@helmx/test-kit/node'
import { startMockHub, type MockHttpHit, type MockRouteHandler, type StartMockHubOptions } from '@helmx/test-kit/http'

export { deferred, jsonResponse, makeConversationSummary, makePluginSummary, sleep, waitFor } from '@helmx/test-kit'
export { useTempDir, type CleanupRegistrar } from '@helmx/test-kit/node'
export type { MockHttpHit, MockRouteHandler } from '@helmx/test-kit/http'

type RunCliCapturedOptions = Pick<RunCliOptions, 'stdin' | 'cwd' | 'fetch'> & {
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

export const pipedStdin = (text: string): StdinSource => ({ isTTY: false, readAll: async () => text })

/** Direct command and renderer tests bypass CLI dispatch and must inject their own Hub. */
export function captureCommand(overrides: Partial<CommandContext> = {}) {
  let out = ''
  const env = overrides.env ?? {}
  const ctx: CommandContext = {
    io: buildIo({ env, stdin: pipedStdin(''), stdout: text => { out += text }, stderr: () => {} }),
    env, json: false, flags: new Map(), positionals: [], dataDir: '/nonexistent', cwd: '/nonexistent',
    hub: async () => { throw new Error('unexpected hub client call') },
    ...overrides,
  }
  return { ctx, read: () => out }
}

/**
 * Execute `runCli` with captured output, returning `{ out, err, code }` without touching process stdio.
 */
export async function runCliCaptured(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  options: RunCliCapturedOptions = {},
) {
  let out = ''
  let err = ''
  const code = await runCli(argv, {
    env, stdin: options.stdin, cwd: options.cwd, fetch: options.fetch,
    stdout: (text) => {
      out += text
      options.onStdout?.(text)
    },
    stderr: (text) => { err += text },
  })
  return { out, err, code }
}

/**
 * Parse the `error` object emitted on stderr by CLI `--json` mode. Non-fatal `{ warning }` lines may
 * precede the error (e.g. skipped plugin action manifests), so the last non-empty stderr line is the error envelope.
 */
export function parseCliError<TDetails = Record<string, unknown>>(result: { err: string }) {
  const lines = result.err.split('\n').filter(line => line.trim() !== '')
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

export function makeActionManifest(overrides: Partial<ActionManifest> = {}): ActionManifest {
  return {
    pluginId: 'builtin:gadget',
    id: 'deploy',
    description: 'Deploy gadget',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: { type: 'object' },
    ...overrides,
  }
}

function bindRunner(dir: string, hubUrl: string, options: OpenMockHubCliOptions) {
  const env = makeCliEnv(hubUrl, dir, options.env)
  function run(argv: readonly string[], opts?: CliRunOpts) {
    const merged = opts?.extraEnv ? makeCliEnv(hubUrl, dir, { ...options.env, ...opts.extraEnv }) : env
    return runCliCaptured(argv, opts?.env ?? merged, { ...options.defaultRunOptions, ...opts })
  }
  async function ok(argv: readonly string[], opts?: CliRunOpts) {
    const result = await run(argv, opts)
    assert.equal(result.code, 0, `${argv.join(' ')}: ${result.err}`)
    return result
  }
  async function json<T = unknown>(argv: readonly string[], opts?: CliRunOpts): Promise<T> {
    return JSON.parse((await ok(withJsonFlag(argv), opts)).out) as T
  }
  async function fail<TDetails = Record<string, unknown>>(
    argv: readonly string[], expectedCode: string, opts?: CliRunOpts & { exitCode?: number; match?: RegExp },
  ) {
    const res = await run(withJsonFlag(argv), opts)
    const label = argv.join(' ')
    assert.equal(res.code, opts?.exitCode ?? 1, label)
    const err = parseCliError<TDetails>(res)
    assert.equal(err.code, expectedCode, label)
    if (opts?.match) assert.match(err.message, opts.match, label)
    return { res, err }
  }
  async function humanError(argv: readonly string[], match: RegExp, opts?: CliRunOpts) {
    const res = await run(argv, opts)
    assert.equal(res.code, 1, argv.join(' '))
    assert.match(res.err, match)
    return res
  }
  return { dir, env, run, ok, json, fail, humanError }
}

export function openOfflineCli(t: CleanupRegistrar, options: Omit<OpenMockHubCliOptions, 'hub'> = {}) {
  return bindRunner(makeDir(t, options.prefix ?? 'helmx-cli-'), 'http://127.0.0.1:1', options)
}

type Args = readonly string[]
type Rejection = readonly [args: Args, code: string, options?: CliRunOpts & { match?: RegExp }]
type WriteCase = readonly [args: Args, body: unknown, options?: CliRunOpts]

export async function openMockHubCli(
  t: CleanupRegistrar, routes: Record<string, MockRouteHandler>, options: OpenMockHubCliOptions = {},
) {
  const dir = makeDir(t, options.prefix ?? 'helmx-cli-')
  const hub = await startMockHub({
    'GET /api/actions': () => ({ body: options.hub?.defaultActions ?? [], headers: ACTION_CATALOG_HEADERS }),
    ...routes,
  }, { ...options.hub, autoRegisterCleanup: t })
  const runner = bindRunner(dir, hub.url, options)
  const { hits, url } = hub
  const lastHit = (pred?: (hit: MockHttpHit) => boolean) => pred ? hits.findLast(pred) : hits.at(-1)
  async function jsonHit<T>(argv: readonly string[], opts?: CliRunOpts) {
    const before = hits.length
    const result = await runner.json<T>(argv, opts)
    const hit = lastHit()
    assert.ok(hit && hits.length > before, `no HTTP request for ${argv.join(' ')}`)
    return { result, hit }
  }
  async function jsonRequest<T = unknown>(
    argv: readonly string[], expected: Pick<MockHttpHit, 'method' | 'path' | 'body'>, opts?: CliRunOpts,
  ) {
    const { result, hit } = await jsonHit<T>(argv, opts)
    assert.deepEqual({ method: hit.method, path: hit.path, body: hit.body }, { body: undefined, ...expected }, argv.join(' '))
    return result
  }
  async function requestBody(argv: readonly string[], opts?: CliRunOpts) {
    return (await jsonHit(argv, opts)).hit.body
  }
  async function writes(prefix: Args, method: 'POST' | 'PUT' | 'PATCH', path: string, cases: readonly WriteCase[]) {
    for (const [args, body, opts] of cases) {
      const argv = [...prefix, ...args]
      const before = hits.length
      await jsonRequest(argv, { method, path, body }, opts)
      assert.equal(hits.slice(before).filter(hit => hit.method !== 'GET').length, 1, argv.join(' '))
    }
  }
  async function rejectJson(prefix: Args, cases: readonly Rejection[], allowDiscovery = false) {
    for (const [args, code, opts] of cases) {
      const argv = [...prefix, ...args]
      const before = hits.length
      await runner.fail(argv, code, opts)
      const sent = hits.slice(before).filter(hit => !(allowDiscovery && hit.method === 'GET' && hit.path === '/api/actions'))
      assert.deepEqual(sent, [], argv.join(' '))
    }
  }
  async function rejectLocal(cases: readonly (readonly [Args, RegExp, NodeJS.ProcessEnv?])[], prefix: Args = []) {
    const before = hits.length
    for (const [argv, match, extraEnv] of cases) await runner.humanError([...prefix, ...argv], match, { extraEnv })
    assert.equal(hits.length, before)
  }
  return { ...runner, hub, hits, url, lastHit, jsonRequest, requestBody, writes, rejectLocal, rejectJson }
}

/** The expected GET path doubles as the only accepted route. Verify the wire request and raw
 * JSON independently of the optional human display, including the absence of discovery calls. */
export async function checkQueries(t: CleanupRegistrar, prefix: Args, cases: readonly (readonly [
  args: Args, path: `/api/${string}`, response: unknown,
  opts?: CliRunOpts & { human?: readonly (RegExp | string)[]; omit?: readonly (RegExp | string)[] },
])[]) {
  const routes = Object.fromEntries(cases.map(([, path, body]) => [`GET ${path}`, () => ({ body })]))
  const cli = await openMockHubCli(t, routes)
  for (const [args, path, response, opts] of cases) {
    const argv = [...prefix, ...args]
    const before = cli.hits.length
    assert.deepEqual(await cli.jsonRequest(argv, { method: 'GET', path }, opts), response, argv.join(' '))
    assert.equal(cli.hits.length, before + 1, argv.join(' '))
    if (opts?.human) {
      const { out } = await cli.ok(argv, opts)
      assertMatches(out, opts.human, argv.join(' '))
      assertNotMatches(out, opts.omit ?? [], argv.join(' '))
      assert.equal(cli.lastHit()?.path, path)
    }
  }
  return cli
}
