/**
 * `@helmx/test-kit` unit tests: cover the full public contract of the isomorphic DTO factories,
 * async control utilities, Node directory and env isolation, HTTP Mock Hub, Git template
 * fixtures, and the node-side `/ws/node` WebSocket transport (`./node-ws`).
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { test, type TestContext } from 'vitest'
import { fileURLToPath } from 'node:url'
import { createBirpc } from 'birpc'
import * as ts from 'typescript'
import { WebSocket, WebSocketServer } from 'ws'
import { normalizeTargetPath } from '@helmx/protocol/browser'
import type { NodeEnvRpcFunctions, NodeHeartbeatInput, NodeRegisterInput, NodeRegisterResult, NodeUpgradeRpcInput } from '@helmx/protocol'
import {
  assertRejectsCode,
  createMemoryDoc,
  createProxyMock,
  createReactivePort,
  deferred,
  jsonResponse,
  resetDomEnvironment,
  makeConversationSummary,
  makePluginSummary,
  makeProfile,
  sleep,
  waitFor,
  withTimeout,
} from '../src/index.js'
import {
  HOST_MANAGED_HELMX_ENV_NAMES,
  PROCESS_SCAN_SUPPORTED,
  assertCleanupPlatformRejected,
  assertRejectsCode as assertRejectsCodeNode,
  assertSameDir,
  assertSiblingWorktreeDir,
  cleanupAllowingUnverifiedUsage,
  cleanupDir,
  cleanupFailClosedThenProceed,
  gitCanonicalPath,
  gitConfigExecutablePath,
  isForcedKillExit,
  makeTempDir,
  msysDriveViewToNative,
  nativePathFromShellOutput,
  registerClosableTempDir,
  removeDirSync,
  sanitizedHostEnv,
  sameFileSystemPath,
  shellQuotedFilePath,
  useTempDir,
  waitForCondition,
  type CleanupRegistrar,
} from '../src/node.js'
import { startMockHub } from '../src/http.js'
import { createGitTemplate, initGitRepo } from '../src/git.js'
import { fixtureNodeRegisterInput, openNodeWsConnection } from '../src/node-ws.js'
import {
  NoopResizeObserver,
  buttonByText,
  createMemoryStorage,
  createReactDomHarness,
  ensureHappyDom,
  getBaselineFetch,
  makeRect,
  mockMatchMedia,
  mustQuery,
  queryByText,
  resetHappyDom,
  setNativeControlValue,
  stubResizeObserver,
  withMockClipboard,
} from '../src/dom.js'
import {
  collectClassTokensInDir,
  collectDefinedCssClasses,
  extractCssVarDefs,
  extractCssVarRefs,
  listCssFiles,
  listSourceFiles,
  scanCssVarClosure,
  stripCssComments,
} from '../src/style-boundary.js'

const SRC_INDEX_PATH = fileURLToPath(new URL('../src/index.ts', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))

test('src/index.ts stays purely isomorphic: zero node:* runtime or type imports', () => {
  const sourceText = readFileSync(SRC_INDEX_PATH, 'utf8')
  const sf = ts.createSourceFile(SRC_INDEX_PATH, sourceText, ts.ScriptTarget.Latest, true)
  const specifiers: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  assert.ok(specifiers.length > 0, 'should contain at least the @helmx/protocol/browser type import')
  for (const spec of specifiers) {
    assert.ok(!spec.startsWith('node:'), `src/index.ts must not import node:* modules: ${spec}`)
    assert.equal(spec, '@helmx/protocol/browser', `src/index.ts must only import contracts from @helmx/protocol/browser: ${spec}`)
  }
})

test('check-test-hygiene rejects suite-timeout-env mutations and cross-package test helpers', () => {
  // Use a non-.test.ts suffix so concurrent test-suites.mjs / whole-repo hygiene scans never
  // treat this temporary fixture as an uncovered test file while --files still classifies it
  // under packages/web/test/.
  const fixtureDir = join(REPO_ROOT, 'packages', 'web', 'test', `.helmx-hygiene-gate-fixture-${process.pid}`)
  mkdirSync(fixtureDir, { recursive: true })
  const fixture = join(fixtureDir, 'new.fixture.ts')
  const timeoutEnvKey = ['HELMX', 'TEST', 'SUITE', 'TIMEOUT', 'MS'].join('_')
  try {
    writeFileSync(fixture, [
      "import { fixture } from '../../../kernel/test/helpers/fixture.js'",
      "import { test } from 'vitest'",
      "test('bad', () => {",
      `  process.env.${timeoutEnvKey} = '1'`,
      '  void fixture',
      '})',
      '',
    ].join('\n'), 'utf8')
    const result = spawnSync(process.execPath, [
      join(REPO_ROOT, 'scripts', 'check-test-hygiene.mjs'),
      '--files',
      fixture,
    ], { cwd: REPO_ROOT, encoding: 'utf8' })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /suite-timeout-env/)
    assert.match(result.stderr, /cross-package-test-helper/)
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true })
  }
})

test('resetDomEnvironment is safe when no browser DOM exists', () => {
  assert.doesNotThrow(() => resetDomEnvironment())
})

test('resetDomEnvironment clears DOM, storage, and history through the shared browser contract', () => {
  const removedBodyAttrs: string[] = []
  const removedDocumentAttrs: string[] = []
  let localStorageClears = 0
  let sessionStorageClears = 0
  let historyArgs: unknown[] | undefined
  const fakeDocument = {
    activeElement: null,
    body: {
      innerHTML: '<div>stale</div>',
      attributes: [{ name: 'data-stale' }],
      removeAttribute(name: string) { removedBodyAttrs.push(name) },
    },
    head: { innerHTML: '<style>stale</style>' },
    title: 'stale title',
    documentElement: {
      attributes: [{ name: 'lang' }],
      removeAttribute(name: string) { removedDocumentAttrs.push(name) },
    },
  } as unknown as Document
  const fakeWindow = {
    localStorage: { clear() { localStorageClears += 1 } },
    sessionStorage: { clear() { sessionStorageClears += 1 } },
    history: { replaceState(...args: unknown[]) { historyArgs = args } },
  } as unknown as Window
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
  try {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDocument })
    Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow })
    resetDomEnvironment()
    assert.equal(fakeDocument.body.innerHTML, '')
    assert.equal(fakeDocument.head.innerHTML, '')
    assert.equal(fakeDocument.title, '')
    assert.deepEqual(removedBodyAttrs, ['data-stale'])
    assert.deepEqual(removedDocumentAttrs, ['lang'])
    assert.equal(localStorageClears, 1)
    assert.equal(sessionStorageClears, 1)
    assert.deepEqual(historyArgs, [null, '', '/'])
  } finally {
    if (documentDescriptor) Object.defineProperty(globalThis, 'document', documentDescriptor)
    else delete (globalThis as { document?: unknown }).document
    if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor)
    else delete (globalThis as { window?: unknown }).window
  }
})

test('DTO factories: makeConversationSummary / makeProfile / makePluginSummary defaults and override semantics', () => {
  const convDefault = makeConversationSummary()
  assert.equal(convDefault.id, 1)
  assert.equal(convDefault.title, 'conv-1')
  assert.equal(convDefault.profileId, 'assistant')
  assert.deepEqual(convDefault.tags, [])
  assert.equal(convDefault.status, 'idle')

  const convCustom = makeConversationSummary({
    id: 42,
    status: 'working',
    ownedBy: 'helmx',
    tags: ['worker'],
  })
  assert.equal(convCustom.id, 42)
  assert.equal(convCustom.title, 'conv-42')
  assert.equal(convCustom.status, 'working')
  assert.equal(convCustom.ownedBy, 'helmx')
  assert.deepEqual(convCustom.tags, ['worker'])

  const convTitled = makeConversationSummary({ id: 7, title: 'main-screen conversation' })
  assert.equal(convTitled.title, 'main-screen conversation')

  const profileDefault = makeProfile()
  assert.deepEqual(profileDefault, { id: 'assistant', name: 'assistant' })
  const profileCustom = makeProfile({ id: 'coder', name: 'code assistant', model: 'openai/gpt-5' })
  assert.equal(profileCustom.id, 'coder')
  assert.equal(profileCustom.name, 'code assistant')
  assert.equal(profileCustom.model, 'openai/gpt-5')

  const pluginDefault = makePluginSummary()
  assert.equal(pluginDefault.id, 'test:plugin')
  assert.equal(pluginDefault.name, 'test:plugin')
  assert.equal(pluginDefault.enabled, true)
  assert.deepEqual(pluginDefault.hooks, [])
  assert.deepEqual(pluginDefault.actions, [])
  assert.deepEqual(pluginDefault.tools, [])

  const pluginCustom = makePluginSummary({
    id: 'builtin:workflow',
    name: 'workflow engine',
    enabled: false,
    status: 'disabled',
    tools: ['subagent'],
  })
  assert.equal(pluginCustom.id, 'builtin:workflow')
  assert.equal(pluginCustom.name, 'workflow engine')
  assert.equal(pluginCustom.enabled, false)
  assert.equal(pluginCustom.status, 'disabled')
  assert.deepEqual(pluginCustom.tools, ['subagent'])
})

test('deferred / sleep / waitFor / jsonResponse isomorphic async and response utilities', async () => {
  const okGate = deferred<string>()
  let settled = false
  void okGate.promise.then((value) => {
    if (value === 'done') settled = true
  })
  assert.equal(settled, false)
  okGate.resolve('done')
  await waitFor(() => settled)
  assert.equal(settled, true)

  const failGate = deferred<void>()
  failGate.reject(new Error('boom'))
  await assert.rejects(failGate.promise, /boom/)

  const originalError = new Error('original rejection')
  assert.equal(await withTimeout(Promise.resolve('done'), 2_000, 'deadline'), 'done')
  await assert.rejects(withTimeout(Promise.reject(originalError), 2_000, 'deadline'), (error) => error === originalError)
  await assert.rejects(withTimeout(deferred().promise, 1, 'deadline'), /deadline/)

  const t0 = Date.now()
  await sleep(15)
  assert.ok(Date.now() - t0 >= 5, 'sleep should wait at least roughly the requested milliseconds')

  let polls = 0
  await waitForCondition(async () => {
    polls += 1
    return polls >= 3
  }, { timeoutMs: 2_000, intervalMs: 5 })
  assert.ok(polls >= 3)

  await assert.rejects(
    waitFor(() => false, { timeoutMs: 30, intervalMs: 5, message: 'custom timeout note' }),
    /custom timeout note/,
  )
  await assert.rejects(
    waitFor(() => false, { timeoutMs: 0, message: 'zero timeout fails immediately' }),
    /zero timeout fails immediately/,
  )

  const res = jsonResponse({ ok: true, n: 1 }, 201, { 'x-trace': 'abc' })
  assert.equal(res.status, 201)
  assert.equal(res.headers.get('content-type'), 'application/json')
  assert.equal(res.headers.get('x-trace'), 'abc')
  assert.deepEqual(await res.json(), { ok: true, n: 1 })

  const emptyRes = jsonResponse(undefined, 204)
  assert.equal(emptyRes.status, 204)
  assert.equal(await emptyRes.text(), '')
})

test('waitFor uses fast exponential backoff by default and honors explicit intervalMs', async () => {
  const origSetTimeout = globalThis.setTimeout
  const recordedDelays: number[] = []
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    recordedDelays.push(Number(delay ?? 0))
    return origSetTimeout(fn, 0, ...args)
  }) as typeof globalThis.setTimeout
  try {
    let defaultCalls = 0
    await waitFor(() => {
      defaultCalls += 1
      return defaultCalls > 5
    }, { timeoutMs: 5_000 })
    assert.deepEqual(recordedDelays, [2, 5, 10, 25, 25], 'default polling should back off 2 -> 5 -> 10 -> 25ms and cap at 25ms')

    recordedDelays.length = 0
    let explicitCalls = 0
    await waitFor(() => {
      explicitCalls += 1
      return explicitCalls > 3
    }, { timeoutMs: 5_000, intervalMs: 12 })
    assert.deepEqual(recordedDelays, [12, 12, 12], 'explicit intervalMs should bypass backoff and poll at fixed intervals')
  } finally {
    globalThis.setTimeout = origSetTimeout
  }
})

test('assertRejectsCode is one implementation on both entries and strictly validates error code and status', async () => {
  class CodedError extends Error {
    readonly code: string
    readonly status?: number
    constructor(code: string, message: string, status?: number) {
      super(message)
      this.code = code
      this.status = status
    }
  }

  // Single source: the node entry re-exports the isomorphic helper instead of carrying a second copy with its own semantics.
  assert.ok(assertRejectsCodeNode === assertRejectsCode)

  for (const checkFn of [assertRejectsCode, assertRejectsCodeNode]) {
    const caught = await checkFn(async () => {
      throw new CodedError('plugin_in_use', 'occupied', 409)
    }, 'plugin_in_use', 409)
    assert.ok(caught instanceof CodedError)

    await checkFn(async () => {
      throw new CodedError('not_found', 'missing')
    }, 'not_found')

    await assert.rejects(
      checkFn(async () => 'ok', 'not_found'),
      /expected rejection with error code not_found/,
    )
    await assert.rejects(
      checkFn(async () => {
        throw new CodedError('other_code', 'mismatch')
      }, 'not_found'),
      /expected error code not_found, got other_code/,
    )
    await assert.rejects(
      checkFn(async () => {
        throw new CodedError('not_found', 'no status')
      }, 'not_found', 404),
      /expected error status 404, got undefined/,
    )
  }

  // Diagnostics are plain Errors (not node:assert AssertionError) so the helper stays usable from any runner.
  await assert.rejects(
    assertRejectsCodeNode(async () => 'ok', 'not_found'),
    (err: unknown) => err instanceof Error && !(err instanceof assert.AssertionError) && /resolved successfully/.test(err.message),
  )
})

test('useTempDir / makeTempDir / cleanupDir lifecycle auto-cleanup and explicit cleanup', async () => {
  const callbacks: Array<() => void | Promise<void>> = []
  const fakeContext: CleanupRegistrar = {
    onTestFinished(fn: () => void | Promise<void>) {
      callbacks.push(fn)
    },
  }
  const autoDir = useTempDir(fakeContext, 'helmx-test-kit-auto-')
  assert.ok(existsSync(autoDir))
  writeFileSync(join(autoDir, 'marker.txt'), 'ok', 'utf8')
  assert.equal(callbacks.length, 1)
  await callbacks[0]!()
  assert.equal(existsSync(autoDir), false)

  const manualDir = await makeTempDir('helmx-test-kit-manual-')
  assert.ok(existsSync(manualDir))
  writeFileSync(join(manualDir, 'a.txt'), '1', 'utf8')
  await cleanupDir(manualDir)
  assert.equal(existsSync(manualDir), false)
  // Cleaning up an already-removed dir again should stay idempotent
  await cleanupDir(manualDir)
})

test('registerClosableTempDir closes before removing, in one hook, even when close fails', async () => {
  const callbacks: Array<() => Promise<void>> = []
  const fakeContext: CleanupRegistrar = {
    onTestFinished(fn) {
      callbacks.push(fn as () => Promise<void>)
    },
  }
  const order: string[] = []
  const dir = await registerClosableTempDir(fakeContext, 'helmx-test-kit-closable-', async () => {
    order.push('close')
  })
  assert.ok(existsSync(dir))
  assert.equal(callbacks.length, 1, 'exactly one cleanup hook must be registered so close and rm cannot be split')
  writeFileSync(join(dir, 'state.sqlite'), 'x', 'utf8')
  await callbacks[0]!()
  assert.deepEqual(order, ['close'])
  assert.equal(existsSync(dir), false, 'dir removed after close')

  // A failing close must still remove the dir (try/finally), and the failure must propagate.
  const failingCallbacks: Array<() => Promise<void>> = []
  const failingContext: CleanupRegistrar = {
    onTestFinished(fn) {
      failingCallbacks.push(fn as () => Promise<void>)
    },
  }
  const failingDir = await registerClosableTempDir(
    failingContext,
    'helmx-test-kit-closable-fail-',
    async () => {
      throw new Error('close boom')
    },
  )
  await assert.rejects(() => failingCallbacks[0]!(), /close boom/)
  assert.equal(existsSync(failingDir), false, 'dir removed even when close fails')
})

test('isForcedKillExit: POSIX signal/137 always, Windows code=1 only with parent-kill or ready evidence', () => {
  assert.equal(isForcedKillExit({ code: null, signal: 'SIGKILL' }), true)
  assert.equal(isForcedKillExit({ code: 137, signal: null }), true)
  assert.equal(isForcedKillExit({ code: 0, signal: null }), false)
  assert.equal(isForcedKillExit({ code: 1, signal: null }, { killedByParent: true }), process.platform === 'win32')
  assert.equal(isForcedKillExit({ code: 1, signal: null }, { readySeen: true }), process.platform === 'win32')
  // Without evidence a code=1 exit is never accepted as a forced kill (could be a genuine crash).
  assert.equal(isForcedKillExit({ code: 1, signal: null }), false)
  assert.equal(isForcedKillExit({ code: 1, signal: null }, { killedByParent: false, readySeen: false }), false)
  assert.equal(isForcedKillExit({ code: 2, signal: null }, { killedByParent: true }), false)
})

test('sanitizedHostEnv strips host-managed vars case-insensitively and supports safe overrides', () => {
  const managedUpper = new Set(HOST_MANAGED_HELMX_ENV_NAMES.map((name) => name.toUpperCase()))
  const savedEntries = Object.entries(process.env).filter(
    ([key]) => managedUpper.has(key.toUpperCase()) || key.toUpperCase() === 'HELMX_TEST_KIT_KEEP',
  )
  try {
    for (const name of HOST_MANAGED_HELMX_ENV_NAMES) {
      if (process.platform === 'win32' && (name === 'HELMX_TOKEN' || name === 'HELMX_CWD')) {
        // On Windows, process.env keys are case-insensitive; clear uppercase first so lowercase/mixed-case keys are actually created.
        delete process.env[name]
      } else {
        process.env[name] = `host-${name}`
      }
    }
    process.env['helmx_token'] = 'lower-host-token'
    process.env['Helmx_Cwd'] = '/host/mixed-case'
    process.env['HELMX_TEST_KIT_KEEP'] = 'preserve-me'

    const clean = sanitizedHostEnv()
    for (const name of HOST_MANAGED_HELMX_ENV_NAMES) {
      assert.equal(clean[name], undefined, `should strip ${name}`)
    }
    assert.equal(clean['helmx_token'], undefined)
    assert.equal(clean['Helmx_Cwd'], undefined)
    assert.equal(clean['HELMX_TEST_KIT_KEEP'], 'preserve-me')
    assert.equal(process.env['HELMX_DATA_DIR'], 'host-HELMX_DATA_DIR', 'must not mutate global process.env')
    assert.equal(process.env['helmx_token'], 'lower-host-token', 'must not mutate global process.env')
    if (process.platform !== 'win32') {
      assert.equal(process.env['HELMX_TOKEN'], 'host-HELMX_TOKEN', 'must not mutate global process.env')
    }

    const overridden = sanitizedHostEnv({
      HELMX_HUB_URL: 'http://127.0.0.1:4444',
      HELMX_TEST_KIT_KEEP: undefined,
    })
    assert.equal(overridden['HELMX_HUB_URL'], 'http://127.0.0.1:4444')
    assert.equal(overridden['HELMX_TOKEN'], undefined)
    assert.equal('HELMX_TEST_KIT_KEEP' in overridden, false)

    // Each call hands out a distinct, independently mutable copy: writing into one result leaks
    // neither into an earlier result nor into the next call's result, nor back into process.env.
    assert.ok(clean !== overridden)
    clean['HELMX_TEST_KIT_KEEP'] = 'mutated-first-copy'
    assert.equal(clean['HELMX_TEST_KIT_KEEP'], 'mutated-first-copy')
    assert.equal('HELMX_TEST_KIT_KEEP' in overridden, false)
    const fresh = sanitizedHostEnv()
    assert.equal(fresh['HELMX_TEST_KIT_KEEP'], 'preserve-me')
    assert.equal(process.env['HELMX_TEST_KIT_KEEP'], 'preserve-me', 'mutating a returned copy must not write back into process.env')
  } finally {
    for (const key of Object.keys(process.env)) {
      if (managedUpper.has(key.toUpperCase()) || key.toUpperCase() === 'HELMX_TEST_KIT_KEEP') {
        delete process.env[key]
      }
    }
    for (const [key, value] of savedEntries) {
      if (value !== undefined) process.env[key] = value
    }
  }
})

test('cross-platform path/shell helpers: real-path directory equality, sibling worktree placement, pwd mapping, shell quoting, git config paths, platform cleanup input', (t) => {
  const root = useTempDir(t, 'helmx-test-kit-pathcmp-')
  const parent = join(root, 'shared')
  const wtDir = join(parent, '.helmx-worktrees')
  const wt = join(wtDir, 'repo-abc12345')
  mkdirSync(wt, { recursive: true })

  // Directory equality ignores separator spelling and trailing separators (identical real path).
  assert.equal(sameFileSystemPath(wt, wt), true)
  assert.equal(sameFileSystemPath(wt, `${wt}/`), true)
  assert.equal(sameFileSystemPath(wt, parent), false)
  // A missing path is never "same" (no ENOENT leak), so callers get a plain assertion failure.
  assert.equal(sameFileSystemPath(join(root, 'missing-dir'), join(root, 'missing-dir')), false)
  // On Windows the 8.3 short-name spelling of the temp root resolves to the same real directory.
  if (process.platform === 'win32' && /[~]\d/.test(root)) {
    assert.equal(sameFileSystemPath(wt, wt.replaceAll('\\', '/')), true)
  }
  assertSameDir(wt, wt, 'same dir must pass')
  assert.throws(() => assertSameDir(wt, parent, 'mismatch:'), /mismatch:/)
  assertSiblingWorktreeDir(parent, wt)

  // Sibling placement: direct parent must be exactly <parent>/.helmx-worktrees (no nesting).
  const nested = join(wtDir, '.helmx-worktrees', 'repo-nested')
  mkdirSync(nested, { recursive: true })
  assert.throws(() => assertSiblingWorktreeDir(parent, nested), /worktree should live directly under/)
  assert.throws(() => assertSiblingWorktreeDir(root, wt), /worktree should live directly under/)

  // Shell pwd -> native path: identity on POSIX; MSYS drive view maps to C:\ on Windows.
  const native = join(root, 'x', 'y')
  assert.equal(nativePathFromShellOutput(`  ${native}  `) === nativePathFromShellOutput(native), true)
  if (process.platform === 'win32') {
    const drive = /^([A-Za-z]):/.exec(root)![1]!
    const tail = root.slice(2).replaceAll('\\', '/')
    assert.equal(nativePathFromShellOutput(`/${drive.toLowerCase()}${tail}`), `${drive.toUpperCase()}:${tail.replaceAll('/', '\\')}`)
    assert.equal(shellQuotedFilePath('C:\\Users\\x y\\f.txt'), `'/c/Users/x y/f.txt'`)
    assert.equal(gitConfigExecutablePath('C:\\Users\\x\\driver.sh'), 'C:/Users/x/driver.sh')
  } else {
    assert.equal(nativePathFromShellOutput('/tmp/a b'), '/tmp/a b')
    assert.equal(shellQuotedFilePath('/tmp/a b/f.txt'), `'/tmp/a b/f.txt'`)
    // Single quotes inside the path are closed, escaped and reopened (POSIX sh quoting).
    assert.equal(shellQuotedFilePath("/tmp/o'brien/f.txt"), "'/tmp/o'\\''brien/f.txt'")
    assert.equal(gitConfigExecutablePath('/tmp/driver.sh'), '/tmp/driver.sh')
  }
  // The dependency-free MSYS mapping must agree with the protocol oracle on every host (so the
  // win32-only branch above is still proven on Linux CI): drive view, trailing slash, bare drive.
  for (const shellPath of ['/c/Users/runneradmin/Temp/x/.helmx-worktrees/repo-1', '/C/', '/d', '/c/a b/c.txt', '/e/x/']) {
    const oracle = normalizeTargetPath(shellPath, 'win32')
    assert.ok(oracle.ok, shellPath)
    assert.equal(msysDriveViewToNative(shellPath), oracle.path, shellPath)
  }
  assert.equal(msysDriveViewToNative('/mnt/c/x'), '/mnt/c/x', 'non-drive POSIX roots are returned untouched (not guessed)')

  // Cleanup input only adds the documented non-Linux exit (never on Linux, where the scan is authoritative).
  const base = { worktreeId: 'local:/x', deleteBranch: true }
  const typed = cleanupAllowingUnverifiedUsage(base)
  assert.equal('allowUnverifiedUsage' in typed, !PROCESS_SCAN_SUPPORTED)
  if (!PROCESS_SCAN_SUPPORTED) assert.equal(typed['allowUnverifiedUsage'], true)
  assert.deepEqual({ ...typed, allowUnverifiedUsage: undefined }, { ...base, allowUnverifiedUsage: undefined })
  assert.equal('allowUnverifiedUsage' in base, false, 'must not mutate the caller input')
  assert.equal(PROCESS_SCAN_SUPPORTED, process.platform === 'linux')

  // Hand-written records use git's spelling (forward slashes); an existing dir resolves identically.
  assert.equal(gitCanonicalPath(wt).includes('\\'), false)
  assert.equal(sameFileSystemPath(gitCanonicalPath(wt), wt), true)
})

test('cleanup platform helpers: fail-closed assertion shape and the real-user continue path', async () => {
  const failClosed = async (): Promise<never> => {
    throw Object.assign(new Error('节点 local（平台 win32）不支持进程占用扫描'), {
      code: 'worktree_usage_unverifiable',
      status: 501,
      details: { platform: 'win32', cause: 'path_usage_not_supported: no /proc' },
    })
  }
  // The assertion demands exactly the product's verdict: code + 501 + path_usage_not_supported cause.
  await assertCleanupPlatformRejected(failClosed)
  await assert.rejects(
    () => assertCleanupPlatformRejected(async () => { throw Object.assign(new Error('other'), { code: 'worktree_in_use', status: 409 }) }),
    /worktree_usage_unverifiable/,
  )
  await assert.rejects(
    () => assertCleanupPlatformRejected(async () => { throw Object.assign(new Error('no cause'), { code: 'worktree_usage_unverifiable', status: 501, details: {} }) }),
    /path_usage_not_supported/,
  )

  // Continue path: Linux returns the input untouched; elsewhere the fail-closed call is asserted and
  // the returned input carries the explicit override for the second (real) call.
  const calls: Array<Record<string, unknown>> = []
  const cleanup = async (input: Record<string, unknown>): Promise<{ ok: true; input: Record<string, unknown> }> => {
    calls.push(input)
    return { ok: true, input }
  }
  if (PROCESS_SCAN_SUPPORTED) {
    const input = await cleanupFailClosedThenProceed(cleanup, { worktreeId: 'x' })
    assert.deepEqual(input, { worktreeId: 'x' })
    assert.equal(calls.length, 0, 'Linux: helper never invokes cleanup itself')
  } else {
    // First call must fail closed for the helper to proceed.
    let attempt = 0
    const gated = async (input: Record<string, unknown>): Promise<{ ok: true; input: Record<string, unknown> }> => {
      attempt += 1
      if (attempt === 1) return failClosed()
      return cleanup(input)
    }
    const input = await cleanupFailClosedThenProceed(gated, { worktreeId: 'x' })
    assert.deepEqual(input, { worktreeId: 'x', allowUnverifiedUsage: true })
    assert.equal(attempt, 1, 'non-Linux: helper stops after the asserted rejection')
  }
})

test('startMockHub: default actions, multiple response shapes, hit recording, and autoRegisterCleanup', async (t) => {
  const hub = await startMockHub(
    {
      'POST /api/echo': async (body) => ({ status: 201, body: { echoed: body } }),
      'GET /api/text': () => ({ body: 'hello plain text' }),
      'GET /api/web-res': () => jsonResponse({ viaResponse: true }, 202, { 'x-custom': 'yes' }),
      'GET /api/empty': () => ({ status: 204 }),
      'GET /api/raw': (_body, _req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('event: ping\ndata: ok\n\n')
        res.end()
        return null
      },
      'GET /api/boom': () => {
        throw new Error('route crashed')
      },
    },
    {
      defaultActions: [{ pluginId: 'demo', id: 'act' }],
      autoRegisterCleanup: t,
    },
  )

  const actionsRes = await fetch(`${hub.url}/api/actions`)
  assert.equal(actionsRes.status, 200)
  assert.deepEqual(await actionsRes.json(), [{ pluginId: 'demo', id: 'act' }])

  const echoRes = await fetch(`${hub.url}/api/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer tok-1', 'x-meta': 'v' },
    body: JSON.stringify({ n: 7 }),
  })
  assert.equal(echoRes.status, 201)
  assert.deepEqual(await echoRes.json(), { echoed: { n: 7 } })

  const textRes = await fetch(`${hub.url}/api/text`, {
    method: 'POST',
  })
  assert.equal(textRes.status, 404)
  assert.equal((await textRes.json() as { error: { code: string } }).error.code, 'not_found')

  const plainRes = await fetch(`${hub.url}/api/text`)
  assert.equal(plainRes.status, 200)
  assert.match(plainRes.headers.get('content-type') ?? '', /^text\/plain/)
  assert.equal(await plainRes.text(), 'hello plain text')

  const webRes = await fetch(`${hub.url}/api/web-res`)
  assert.equal(webRes.status, 202)
  assert.equal(webRes.headers.get('x-custom'), 'yes')
  assert.deepEqual(await webRes.json(), { viaResponse: true })

  const emptyRes = await fetch(`${hub.url}/api/empty`)
  assert.equal(emptyRes.status, 204)

  const rawRes = await fetch(`${hub.url}/api/raw`)
  assert.equal(rawRes.status, 200)
  assert.equal(await rawRes.text(), 'event: ping\ndata: ok\n\n')

  const boomRes = await fetch(`${hub.url}/api/boom`)
  assert.equal(boomRes.status, 500)
  assert.equal((await boomRes.json() as { error: { code: string } }).error.code, 'mock_hub_error')

  assert.equal(hub.hits, hub.recorded.hits)
  const echoHit = hub.hits.find((h) => h.path === '/api/echo')
  assert.ok(echoHit)
  assert.equal(echoHit.method, 'POST')
  assert.deepEqual(echoHit.body, { n: 7 })
  assert.equal(echoHit.authorization, 'Bearer tok-1')
  assert.equal(echoHit.headers['x-meta'], 'v')

  // After a manual close, the autoRegisterCleanup close callback must succeed idempotently
  await hub.close()
  await hub.close()

  // Override GET /api/actions, plus Buffer responses and plain-text/binary request body recording
  const customHub = await startMockHub(
    {
      'GET /api/actions': () => ({ body: [{ pluginId: 'custom', id: 'override' }] }),
      'POST /api/blob': () => ({
        status: 200,
        body: Buffer.from([1, 2, 3, 4]),
        headers: { 'Content-Type': 'application/x-custom-bin' },
      }),
      'POST /api/plain': (body) => ({ body: { got: body } }),
    },
    { autoRegisterCleanup: t },
  )
  const customActions = await fetch(`${customHub.url}/api/actions`)
  assert.deepEqual(await customActions.json(), [{ pluginId: 'custom', id: 'override' }])

  const blobPayload = Uint8Array.from([9, 8, 7])
  const blobRes = await fetch(`${customHub.url}/api/blob`, {
    method: 'POST',
    body: blobPayload,
  })
  assert.equal(blobRes.headers.get('content-type'), 'application/x-custom-bin')
  assert.deepEqual(new Uint8Array(await blobRes.arrayBuffer()), Uint8Array.from([1, 2, 3, 4]))
  const blobHit = customHub.hits.find((h) => h.path === '/api/blob')
  assert.ok(blobHit?.rawBody)
  assert.deepEqual(new Uint8Array(blobHit.rawBody), blobPayload)

  const plainPostRes = await fetch(`${customHub.url}/api/plain`, {
    method: 'POST',
    body: 'raw-text-body',
  })
  assert.deepEqual(await plainPostRes.json(), { got: 'raw-text-body' })
})

test('initGitRepo and createGitTemplate: repository bootstrap and isolated cpSync clones', (t) => {
  const scratch = useTempDir(t, 'helmx-test-kit-git-')
  const standalone = join(scratch, 'standalone')
  initGitRepo(standalone, { 'nested/hello.txt': 'hello\n' })
  const standaloneBranch = execFileSync('git', ['branch', '--show-current'], {
    cwd: standalone,
    encoding: 'utf8',
  }).trim()
  assert.equal(standaloneBranch, 'main')
  assert.equal(readFileSync(join(standalone, 'nested/hello.txt'), 'utf8'), 'hello\n')
  // `maintenance.auto=false` 防止 `git commit` 派生的后台维护进程在 `.git/objects/` 下创建 `maintenance.lock`，
  // 与 `cloneTo` 的 `cpSync` 遍历竞争导致 ENOENT；该配置须随 `.git/config` 一并复制进模板与每个副本。
  const maintenanceAuto = (repoDir: string): string =>
    execFileSync('git', ['config', '--local', '--get', 'maintenance.auto'], { cwd: repoDir, encoding: 'utf8' }).trim()
  assert.equal(maintenanceAuto(standalone), 'false')

  const emptyRepo = join(scratch, 'empty')
  initGitRepo(emptyRepo, {})
  const emptyLog = execFileSync('git', ['log', '-1', '--pretty=%s'], {
    cwd: emptyRepo,
    encoding: 'utf8',
  }).trim()
  assert.equal(emptyLog, 'init')

  const template = createGitTemplate('helmx-test-kit-tpl-', (dir) => {
    writeFileSync(join(dir, 'base.txt'), 'base-v1\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: dir })
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'add base'], { cwd: dir })
  })
  try {
    const copyA = template.cloneTo(join(scratch, 'copy-a'))
    const copyB = template.cloneTo(join(scratch, 'copy-b'))
    assert.equal(maintenanceAuto(template.templateDir), 'false')
    assert.equal(maintenanceAuto(copyA), 'false', 'config must be copied into clones via .git/config')
    assert.equal(readFileSync(join(copyA, 'base.txt'), 'utf8'), 'base-v1\n')
    assert.equal(readFileSync(join(copyB, 'base.txt'), 'utf8'), 'base-v1\n')

    // A new commit in copyA must not affect copyB or the template
    writeFileSync(join(copyA, 'base.txt'), 'modified-in-a\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: copyA })
    execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'commit in a'], { cwd: copyA })

    assert.equal(readFileSync(join(copyB, 'base.txt'), 'utf8'), 'base-v1\n')
    assert.equal(readFileSync(join(template.templateDir, 'base.txt'), 'utf8'), 'base-v1\n')
    const statusB = execFileSync('git', ['status', '--porcelain'], { cwd: copyB, encoding: 'utf8' })
    assert.equal(statusB, '')
  } finally {
    template.cleanup()
  }
  assert.equal(existsSync(template.templateDir), false)

  // When setup throws, the temp template dir should be cleaned up automatically
  const uniquePrefix = `helmx-test-kit-fail-${Date.now()}-${Math.random().toString(36).slice(2)}-`
  assert.throws(
    () =>
      createGitTemplate(uniquePrefix, (dir) => {
        writeFileSync(join(dir, 'partial.txt'), 'temp', 'utf8')
        throw new Error('setup failed')
      }),
    /setup failed/,
  )
  assert.deepEqual(
    readdirSync(tmpdir()).filter((name) => name.startsWith(uniquePrefix)),
    [],
    'setup throwing must not leave temp template dirs behind',
  )
})

test('@helmx/test-kit/dom: idempotent happy-dom registration, baseline fetch, and full global/DOM reset', async () => {
  const fakeReact = { version: '19-test' }
  ensureHappyDom({ react: fakeReact })
  // Second registration call must be a clean no-op
  ensureHappyDom({ react: fakeReact })

  const g = globalThis as Record<string, unknown>
  assert.ok(typeof window !== 'undefined' && typeof document !== 'undefined')
  assert.ok(g.React === fakeReact)
  assert.equal(g.IS_REACT_ACT_ENVIRONMENT, true)
  assert.equal(typeof g.ResizeObserver, 'function')
  // Deleting ResizeObserver and calling ensureHappyDom installs the NoopResizeObserver fallback
  delete g.ResizeObserver
  ensureHappyDom({ react: fakeReact })
  assert.ok(g.ResizeObserver === NoopResizeObserver)
  assert.equal(
    g.IntersectionObserver,
    undefined,
    'unimplemented happy-dom IntersectionObserver stub must be removed upfront',
  )

  const baselineFetch = getBaselineFetch()
  const baselineMatchMedia = window.matchMedia
  const baselineBlob = globalThis.Blob
  const baselineCreateObjectURL = URL.createObjectURL
  const baselineRevokeObjectURL = URL.revokeObjectURL
  const baselineLang = navigator.language

  // Mutate DOM, storage, history, and baseline browser globals/descriptors
  document.title = 'mutated-title'
  document.body.innerHTML = '<div id="stale">stale</div>'
  const selection = document.getSelection()!
  const range = document.createRange()
  range.selectNodeContents(document.getElementById('stale')!)
  selection.addRange(range)
  assert.equal(selection.toString(), 'stale')
  document.body.setAttribute('data-dirty', '1')
  document.head.innerHTML = '<style>.x{}</style>'
  document.documentElement.setAttribute('data-theme', 'dark')
  window.localStorage.setItem('k', 'v')
  window.sessionStorage.setItem('s', 'v')
  window.history.replaceState(null, '', '/mutated-path#sec')

  const mockFetch = (async () => new Response('mock')) as typeof globalThis.fetch
  globalThis.fetch = mockFetch
  assert.ok(getBaselineFetch() === baselineFetch, 'getBaselineFetch must return initial baseline even while fetch is mocked')

  URL.createObjectURL = () => 'blob:mock'
  URL.revokeObjectURL = () => {}
  globalThis.Blob = class MockBlob {} as unknown as typeof globalThis.Blob
  window.matchMedia = (() => ({ matches: true })) as unknown as typeof window.matchMedia
  g.IntersectionObserver = class FakeIO {}
  g.Notification = class FakeNotification {}
  g.ResizeObserver = class FakeRO {}
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
  Object.defineProperty(navigator, 'language', { configurable: true, value: 'ja-JP' })
  Object.defineProperty(navigator, 'languages', { configurable: true, value: ['ja-JP'] })
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } })

  resetHappyDom({ react: fakeReact })

  assert.equal(selection.rangeCount, 0)
  assert.equal(document.title, '')
  assert.equal(document.body.innerHTML, '')
  assert.equal(document.body.hasAttribute('data-dirty'), false)
  assert.ok(document.head.querySelector('style') === null)
  assert.equal(document.documentElement.hasAttribute('data-theme'), false)
  assert.equal(window.localStorage.length, 0)
  assert.equal(window.sessionStorage.length, 0)
  assert.equal(window.location.pathname, '/')
  assert.ok(globalThis.fetch === baselineFetch)
  assert.ok(URL.createObjectURL === baselineCreateObjectURL)
  assert.ok(URL.revokeObjectURL === baselineRevokeObjectURL)
  assert.ok(globalThis.Blob === baselineBlob)
  assert.ok(window.matchMedia === baselineMatchMedia)
  assert.equal(g.IntersectionObserver, undefined)
  assert.equal(g.Notification, undefined)
  assert.ok(g.ResizeObserver === NoopResizeObserver)
  assert.ok(g.React === fakeReact)
  assert.equal(g.IS_REACT_ACT_ENVIRONMENT, true)
  assert.equal(navigator.language, baselineLang)
})

// ---------------------------------------------------------------------------
// @helmx/test-kit/node-ws: node-side /ws/node transport (characterization)
//
// A minimal in-process gateway (http + WebSocketServer + birpc) records register / heartbeat
// and calls the node's functions on the Hub side. Only the shared transport's own risks are
// covered here (framing, idempotent close, refused socket); upgrade choreography is exercised
// by the hub and kernel node-upgrade suites built on it.
// ---------------------------------------------------------------------------

type GatewayLocalFunctions = {
  register(input: NodeRegisterInput): Promise<NodeRegisterResult>
  heartbeat(nodeId: string, input?: NodeHeartbeatInput): Promise<boolean>
}

/** The two RPCs the transport tests implement on the node side (optional in the protocol for older daemons). */
type FixtureNodeFunctions = Required<Pick<NodeEnvRpcFunctions, 'nodeCheckUpgrade' | 'nodeUpgrade'>>

function createHubSideRpc(socket: WebSocket, local: GatewayLocalFunctions) {
  return createBirpc<FixtureNodeFunctions, GatewayLocalFunctions>(local, {
    post: (data: unknown) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data))
    },
    on: (cb: (data: unknown) => void) => {
      socket.on('message', (raw) => {
        try {
          cb(JSON.parse(String(raw)))
        } catch {
          /* ignore non-JSON frames */
        }
      })
    },
    serialize: (data: unknown) => data,
    deserialize: (data: unknown) => data,
    timeout: 10_000,
  })
}

interface GatewayConnection {
  socket: WebSocket
  rpc: ReturnType<typeof createHubSideRpc>
  /** Resolves when the node side closes this connection. */
  closed: Promise<void>
}

interface FakeGateway {
  wsUrl: string
  /** Every register input in arrival order; the i-th register belongs to the i-th connection. */
  registers: NodeRegisterInput[]
  heartbeats: Array<{ nodeId: string; input: NodeHeartbeatInput | undefined }>
  connections: GatewayConnection[]
  /** Stop listening and terminate every server-side socket. Idempotent. */
  close(): Promise<void>
}

async function startFakeGateway(t: TestContext): Promise<FakeGateway> {
  const server = http.createServer()
  const wss = new WebSocketServer({ server })
  const gateway: FakeGateway = {
    wsUrl: '',
    registers: [],
    heartbeats: [],
    connections: [],
    async close() {
      for (const connection of gateway.connections) connection.socket.terminate()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
  wss.on('connection', (socket) => {
    const rpc = createHubSideRpc(socket, {
      register: async (input) => {
        gateway.registers.push(input)
        return { ok: true, heartbeatMs: 60_000 }
      },
      heartbeat: async (nodeId, input) => {
        gateway.heartbeats.push({ nodeId, input })
        return true
      },
    })
    gateway.connections.push({ socket, rpc, closed: new Promise<void>((resolve) => socket.once('close', () => resolve())) })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address !== null && typeof address !== 'string')
  gateway.wsUrl = `ws://127.0.0.1:${address.port}`
  t.onTestFinished(() => gateway.close())
  return gateway
}

test('openNodeWsConnection: JSON birpc round-trips both ways, drops non-JSON frames, and close() is idempotent, reaches the gateway and fails later calls explicitly', async (t) => {
  const gateway = await startFakeGateway(t)
  const checkReply = { ok: true, value: { currentVersion: '1.2.3', latestVersion: '9.9.9', updateAvailable: true } }
  const connection = await openNodeWsConnection(gateway.wsUrl, 'fx-node', {
    nodeCheckUpgrade: async () => checkReply,
    nodeUpgrade: async (input: NodeUpgradeRpcInput) => ({ ok: false, error: { code: 'not_supported', message: `fixture got ${input.targetVersion}` } }),
  })
  const serverSide = gateway.connections[0]!

  // Hub -> node through the gateway.
  assert.deepEqual(await serverSide.rpc.nodeCheckUpgrade({}), checkReply)
  assert.deepEqual(await serverSide.rpc.nodeUpgrade({ targetVersion: '2.0.0', attemptId: 'a-1' }), {
    ok: false,
    error: { code: 'not_supported', message: 'fixture got 2.0.0' },
  })

  // node -> Hub: the fixture daemon identity, then a heartbeat commit.
  assert.deepEqual(
    await connection.rpc.register(
      fixtureNodeRegisterInput({ nodeId: 'fx-node', nodeToken: 'fx-node:secret', version: '1.2.3', installMode: 'release' }),
    ),
    { ok: true, heartbeatMs: 60_000 },
  )
  assert.deepEqual(gateway.registers, [
    {
      nodeId: 'fx-node',
      token: 'fx-node:secret',
      hostname: 'upgrade-fixture',
      platform: process.platform,
      version: '1.2.3',
      capabilities: { upgrades: true },
      installMode: 'release',
    },
  ])
  const commit = { attemptId: 'a-1', version: '2.0.0', previousVersion: '1.2.3', pid: 4321 }
  assert.equal(await connection.rpc.heartbeat('fx-node', { upgradeCommit: commit }), true)
  assert.deepEqual(gateway.heartbeats, [{ nodeId: 'fx-node', input: { upgradeCommit: commit } }])

  // A non-JSON frame from the gateway is dropped without breaking the channel.
  serverSide.socket.send('not json')
  assert.deepEqual(await serverSide.rpc.nodeCheckUpgrade({}), checkReply)

  // close() is idempotent, the gateway observes it (event latch, no fixed wait), and a closed
  // transport rejects further calls instead of silently dropping them.
  connection.close()
  connection.close()
  await serverSide.closed
  assert.equal(serverSide.socket.readyState, WebSocket.CLOSED)
  await assert.rejects(connection.rpc.heartbeat('fx-node'), /rpc is closed/)
})

test('openNodeWsConnection rejects when the gateway refuses the socket instead of resolving a half-open connection', async (t) => {
  const gateway = await startFakeGateway(t)
  await gateway.close()
  await assert.rejects(openNodeWsConnection(gateway.wsUrl, 'fx-dead', {}), /ECONNREFUSED/)
  assert.deepEqual(gateway.connections, [])
})

test('createProxyMock, createMemoryDoc, and createReactivePort cover generic mock/store/reactive semantics', async () => {
  const fallbackHits: string[] = []
  const mock = createProxyMock<{ known: () => number; dynamic: (x: number) => string; mut?: number }>(
    { known: () => 42 },
    (prop) => {
      fallbackHits.push(prop)
      return (x: number) => `${prop}:${x}`
    },
  )
  assert.equal(mock.known(), 42)
  assert.equal(mock.dynamic(7), 'dynamic:7')
  assert.deepEqual(fallbackHits, ['dynamic'])
  // Awaiting a proxy mock must never hang or trigger the fallback for `then`.
  assert.equal(await Promise.resolve(mock), mock)
  assert.deepEqual(fallbackHits, ['dynamic'])
  mock.mut = 99
  assert.equal(mock.mut, 99)

  const doc = createMemoryDoc({ items: ['a'] })
  assert.deepEqual(doc.get(), { items: ['a'] })
  const next = { items: ['a', 'b'] }
  doc.set(next)
  next.items.push('mutated')
  assert.deepEqual(doc.get(), { items: ['a', 'b'] })
  assert.equal(doc.setCount, 1)
  await doc.flush()
  assert.equal(doc.flushCount, 1)

  const port = createReactivePort(1)
  const seen: number[] = []
  const unsub = port.subscribe((v) => seen.push(v))
  assert.equal(port.listenerCount, 1)
  port.set(2)
  port.set((prev) => prev + 3)
  assert.deepEqual(seen, [2, 5])
  assert.equal(port.get(), 5)
  unsub()
  assert.equal(port.listenerCount, 0)
  port.set(9)
  assert.deepEqual(seen, [2, 5])
})

test('@helmx/test-kit/dom unified DOM primitives: queries, controls, stubs, storage, and adapter harness', async () => {
  resetHappyDom()
  const rect = makeRect(120, 40, { left: 10, top: 5 })
  assert.equal(rect.width, 120)
  assert.equal(rect.right, 130)
  assert.equal(rect.bottom, 45)
  assert.equal(makeRect({ width: 50, height: 20 }).right, 50)

  const storage = createMemoryStorage({ a: '1' })
  assert.equal(storage.length, 1)
  assert.equal(storage.getItem('a'), '1')
  storage.setItem('b', '2')
  assert.equal(storage.key(1), 'b')
  storage.removeItem('a')
  assert.equal(storage.getItem('a'), null)
  storage.clear()
  assert.equal(storage.length, 0)

  const rendered: unknown[] = []
  let unmounted = 0
  let actCount = 0
  const harness = createReactDomHarness({
    act: async (fn) => {
      actCount += 1
      await fn()
    },
    loadCreateRoot: async () => (container) => ({
      render(el: unknown) {
        rendered.push(el)
        container.innerHTML = `<div class="wrap"><input id="in" /><button id="btn">Save</button></div>`
      },
      unmount() {
        unmounted += 1
        container.innerHTML = ''
      },
    }),
  })

  await harness.withMountedRoot('initial', async ({ host, rerender }) => {
    const input = mustQuery<HTMLInputElement>(host, '#in')
    const btn = buttonByText(host, 'Save')
    assert.ok(queryByText(host, 'Save') === btn)
    assert.throws(() => mustQuery(host, '#missing'), /#missing/)
    assert.throws(() => buttonByText(host, 'Nope'), /Save/)

    let clicked = 0
    btn.addEventListener('click', () => { clicked += 1 })
    await harness.actClick(btn)
    assert.equal(clicked, 1)

    const events: string[] = []
    input.addEventListener('input', () => events.push(`input:${input.value}`))
    input.addEventListener('change', () => events.push(`change:${input.value}`))
    setNativeControlValue(input, 'hi', { setSelectionRange: true })
    await harness.actType(input, 'hello', { dispatchChange: true })
    assert.deepEqual(events, ['input:hi', 'input:hello', 'change:hello'])

    const keyEv = await harness.actKey(input, 'Enter', { ctrlKey: true })
    assert.equal(keyEv.key, 'Enter')
    assert.equal(keyEv.ctrlKey, true)

    await rerender('next')
    assert.deepEqual(rendered, ['initial', 'next'])
  })
  assert.equal(unmounted, 1)
  assert.ok(actCount >= 4)

  const mm = mockMatchMedia((q) => q.includes('768'), { innerWidth: 640 })
  let mmHits = 0
  const mql = window.matchMedia('(max-width: 768px)')
  assert.equal(mql.matches, true)
  mql.addEventListener('change', () => { mmHits += 1 })
  await mm.notify()
  assert.equal(mmHits, 1)
  mm.restore()

  const ro = stubResizeObserver()
  const div = document.createElement('div')
  div.getBoundingClientRect = () => makeRect(200, 80)
  const seenSizes: Array<{ width: number; height: number }> = []
  new ResizeObserver((entries) => {
    for (const e of entries) seenSizes.push({ width: e.contentRect.width, height: e.contentRect.height })
  }).observe(div)
  ro.triggerEl(div)
  ro.trigger(300, 90)
  assert.deepEqual(seenSizes, [{ width: 200, height: 80 }, { width: 300, height: 90 }])
  ro.restore()

  await withMockClipboard(async (clip) => {
    await navigator.clipboard.writeText('copied-val')
    assert.deepEqual(clip.copied, ['copied-val'])
    assert.equal(await navigator.clipboard.readText(), 'copied-val')
  })

  resetHappyDom()
})

test('@helmx/test-kit/style-boundary: AST class token extraction, CSS class/var parsing, and closure scan', (t) => {
  const root = useTempDir(t, 'helmx-test-kit-style-')
  const cssPath = join(root, 'a.css')
  const tsxPath = join(root, 'comp.tsx')
  writeFileSync(
    cssPath,
    '/* .commented-class --commented-var: 1 */\n:root { --accent: #fff; }\n.btn-primary, .card-active { color: var(--accent); border-color: var(--missing, #000); }\n',
    'utf8',
  )
  writeFileSync(
    tsxPath,
    [
      "const VARIANT_MAP = { a: 'card-active', b: 'card-muted' } as const",
      "const base = 'btn-primary'",
      "export function Demo({ extraClassName = 'extra-default', flag }: { extraClassName?: string; flag?: boolean }) {",
      "  const cls = joinClass(base, flag ? VARIANT_MAP['a'] : ['arr-cls'].filter(Boolean).join(' '))",
      '  return <div className={`${cls} prefix-${flag}-tail`} style={{ color: "var(--runtime-var)" }} />',
      '}',
    ].join('\n'),
    'utf8',
  )

  assert.equal(stripCssComments('a/*x\ny*/b').split('\n').length, 2)
  assert.deepEqual([...collectDefinedCssClasses(listCssFiles(root))].sort(), ['btn-primary', 'card-active'])
  assert.deepEqual([...extractCssVarDefs(readFileSync(cssPath, 'utf8'))], ['--accent'])
  assert.deepEqual(extractCssVarRefs('color: var(--a, var(--b));'), [{ name: '--a', line: 1 }, { name: '--b', line: 1 }])

  const scanned = collectClassTokensInDir(ts, root)
  assert.deepEqual([...scanned.tokens].sort(), ['arr-cls', 'btn-primary', 'card-active', 'card-muted', 'extra-default'])
  assert.deepEqual([...(scanned.origins.get('btn-primary') ?? [])], ['comp.tsx'])

  const closure = scanCssVarClosure({
    cssFiles: listCssFiles(root),
    sourceFiles: listSourceFiles(root),
    baseDir: root,
    allowlist: { '--runtime-var': 'inline runtime variable' },
  })
  assert.deepEqual([...closure.defined], ['--accent'])
  assert.deepEqual([...closure.referenced].sort(), ['--accent', '--missing', '--runtime-var'])
  assert.deepEqual(closure.violations, ['a.css:3: undefined CSS variable --missing'])
})
