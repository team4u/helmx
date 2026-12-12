/**
 * Shared CLI test fixtures and execution helpers (`packages/cli/test/helpers/cli-harness.ts`).
 * Reuses Mock Hub, auto-cleaned temp directories, and DTO factories from `@helmx/test-kit`
 * to avoid duplicating `startHub / makeEnv / run / tempDir` boilerplate across CLI test files.
 */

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

export interface MockHubCliFixture {
  readonly dir: string
  readonly hub: MockHubHandle
  readonly hits: MockHttpHit[]
  readonly url: string
  readonly env: NodeJS.ProcessEnv
  run(
    argv: readonly string[],
    options?: RunCliCapturedOptions & { env?: NodeJS.ProcessEnv; extraEnv?: NodeJS.ProcessEnv },
  ): Promise<CliCapturedResult>
}

export interface OpenMockHubCliOptions {
  prefix?: string
  env?: NodeJS.ProcessEnv
  hub?: Omit<StartMockHubOptions, 'autoRegisterCleanup'>
  defaultRunOptions?: RunCliCapturedOptions
}

/**
 * Allocate an auto-cleaned temp `HELMX_DATA_DIR`, start a mock Hub with auto-cleanup registered on `t`,
 * and bind a preconfigured `run(argv)` helper so CLI tests avoid repeating `useTempDir + startMockHub + makeCliEnv`.
 */
export async function openMockHubCli(
  t: CleanupRegistrar,
  routes: Record<string, MockRouteHandler>,
  options: OpenMockHubCliOptions = {},
): Promise<MockHubCliFixture> {
  const dir = makeDir(t, options.prefix ?? 'helmx-cli-')
  const hub = await startMockHub(routes, { ...options.hub, autoRegisterCleanup: t })
  const env = makeCliEnv(hub.url, dir, options.env)
  return {
    dir,
    hub,
    hits: hub.hits,
    url: hub.url,
    env,
    run(argv, runOpts) {
      const mergedEnv =
        runOpts?.env ?? (runOpts?.extraEnv !== undefined ? makeCliEnv(hub.url, dir, { ...options.env, ...runOpts.extraEnv }) : env)
      const mergedRunOpts: RunCliCapturedOptions = {
        ...options.defaultRunOptions,
        ...runOpts,
      }
      return runCliCaptured(argv, mergedEnv, mergedRunOpts)
    },
  }
}
