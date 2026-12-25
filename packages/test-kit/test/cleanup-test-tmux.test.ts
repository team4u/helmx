// @test-isolation: process
/**
 * `cleanupTestTmuxServer(s)` against real tmux and Unix sockets: a live server is stopped and its stranded
 * socket file removed, a socket left behind by a dead server is removed, repeated calls are idempotent, a
 * server that survives `kill-server` keeps its socket and fails loudly, and one failing socket neither
 * skips the others nor hides the failure. Runs in its own process because it points `TMUX_TMPDIR` at a
 * private directory so it never touches the host's real tmux socket directory.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import process from 'node:process'
import { test, type TestContext } from 'vitest'
import {
  cleanupTestTmuxServer,
  cleanupTestTmuxServers,
  tmuxTestSocketPath,
  useTempDir,
  waitFor,
  type CleanupRegistrar,
} from '@helmx/test-kit/node'

const TMUX_AVAILABLE = process.platform !== 'win32' && spawnSync('tmux', ['-V'], { encoding: 'utf8', stdio: 'ignore' }).status === 0
const requireTmux = (t: TestContext) => { if (!TMUX_AVAILABLE) t.skip('requires a POSIX host with real tmux installed') }

const uniqueName = (prefix: string) => `${prefix}${randomBytes(4).toString('hex')}`
const tmux = (args: string[]) => spawnSync('tmux', args, { encoding: 'utf8' })
const startTmuxServer = (name: string) =>
  assert.equal(tmux(['-L', name, '-f', '/dev/null', 'new-session', '-d', '-s', 'main', '--', '/bin/sh']).status, 0)
const tmuxServerAlive = (name: string) => tmux(['-L', name, 'list-sessions']).status === 0

/**
 * Point `TMUX_TMPDIR` at a private temp dir (restored afterwards) and pre-create `tmux-<uid>/` the way
 * tmux itself does (0700): real tmux servers and the fake listeners below both bind inside it.
 */
function usePrivateTmuxSocketDir(t: CleanupRegistrar): string {
  const dir = useTempDir(t, 'helmx-cleanup-tmux-')
  const previous = process.env.TMUX_TMPDIR
  process.env.TMUX_TMPDIR = dir
  mkdirSync(join(dir, `tmux-${process.getuid?.()}`), { mode: 0o700 })
  t.onTestFinished(() => {
    if (previous === undefined) delete process.env.TMUX_TMPDIR
    else process.env.TMUX_TMPDIR = previous
  })
  return dir
}

/**
 * Spawn a non-tmux Unix socket listener that `tmux kill-server` cannot stop: it accepts a connection and
 * drops it immediately, so the tmux client fails fast instead of hanging. The caller owns the child; a
 * `SIGKILL` leaves the socket file behind exactly like a crashed server would.
 */
function spawnUnstoppableListener(path: string) {
  return spawn(process.execPath, ['-e', "require('node:net').createServer((c) => c.destroy()).listen(process.argv[1])", path], { stdio: 'ignore' })
}

async function stopListener(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill('SIGKILL')
  await exited
}

const connects = (path: string) =>
  new Promise<boolean>((resolve) => {
    const socket = createConnection(path)
    const settle = (ok: boolean) => { socket.destroy(); resolve(ok) }
    socket.once('connect', () => settle(true))
    socket.once('error', () => settle(false))
  })

test('cleanupTestTmuxServer: stops a live server and its socket file is gone; repeated calls are idempotent', async (t) => {
  requireTmux(t)
  usePrivateTmuxSocketDir(t)
  const name = uniqueName('helmx-cleanup-live-')
  const path = tmuxTestSocketPath(name)
  assert.equal(await cleanupTestTmuxServer(name), 'absent', 'nothing to do before the server ever existed')

  startTmuxServer(name)
  assert.ok(tmuxServerAlive(name) && existsSync(path))
  // `removed` when tmux stranded the file and the helper unlinked it; `absent` on hosts whose tmux unlinks it itself.
  assert.ok(['removed', 'absent'].includes(await cleanupTestTmuxServer(name)))
  assert.equal(tmuxServerAlive(name), false)
  assert.equal(existsSync(path), false, 'the socket file must not outlive the server')

  assert.equal(await cleanupTestTmuxServer(name), 'absent', 'a second cleanup is a no-op')
})

test('cleanupTestTmuxServer: removes the socket a dead server left behind and refuses a non-socket file', async (t) => {
  requireTmux(t)
  usePrivateTmuxSocketDir(t)

  // A listener killed with SIGKILL dies without unlinking its socket: nothing listens, the file remains.
  const dead = uniqueName('helmx-cleanup-dead-')
  const deadPath = tmuxTestSocketPath(dead)
  const child = spawnUnstoppableListener(deadPath)
  t.onTestFinished(() => stopListener(child))
  await waitFor(() => existsSync(deadPath))
  await stopListener(child)
  assert.ok(existsSync(deadPath) && !(await connects(deadPath)), 'stale socket: file present, nobody listening')
  const previousPath = process.env.PATH
  process.env.PATH = join(deadPath, 'missing-bin')
  try {
    assert.equal(await cleanupTestTmuxServer(dead), 'removed')
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
  }
  assert.equal(existsSync(deadPath), false)

  // Whatever sits at the socket path but is not a socket is never removed.
  const regular = uniqueName('helmx-cleanup-file-')
  const regularPath = tmuxTestSocketPath(regular)
  writeFileSync(regularPath, 'not a socket')
  await assert.rejects(cleanupTestTmuxServer(regular), /exists but is not a socket/)
  assert.ok(existsSync(regularPath))
})

test('cleanupTestTmuxServer: a server that survives kill-server keeps its socket and the failure is loud', async (t) => {
  requireTmux(t)
  usePrivateTmuxSocketDir(t)
  const name = uniqueName('helmx-cleanup-stubborn-')
  const path = tmuxTestSocketPath(name)
  const child = spawnUnstoppableListener(path)
  t.onTestFinished(() => stopListener(child))
  await waitFor(() => existsSync(path))

  await assert.rejects(cleanupTestTmuxServer(name), (err: unknown) => {
    assert.ok(err instanceof Error, String(err))
    assert.match(err.message, new RegExp(`^test tmux server on ${path.replaceAll('.', '\\.')} is still listening after kill-server \\(tmux kill-server status=`))
    return true
  })
  assert.ok(existsSync(path) && (await connects(path)), 'a live server must stay reachable: socket kept')

  // Once the real listener is gone the same call recovers the stranded file.
  await stopListener(child)
  assert.equal(await cleanupTestTmuxServer(name), 'removed')
})

test('cleanupTestTmuxServers: one failing socket neither skips the others nor hides the failure', async (t) => {
  requireTmux(t)
  usePrivateTmuxSocketDir(t)
  const live = uniqueName('helmx-cleanup-ok-')
  const stubborn = uniqueName('helmx-cleanup-failing-')
  const stubbornPath = tmuxTestSocketPath(stubborn)
  startTmuxServer(live)
  const child = spawnUnstoppableListener(stubbornPath)
  t.onTestFinished(() => stopListener(child))
  await waitFor(() => existsSync(stubbornPath))

  await assert.rejects(cleanupTestTmuxServers([live, stubborn]), (err: unknown) => {
    assert.ok(err instanceof AggregateError, String(err))
    assert.equal(err.errors.length, 1, `only the stubborn socket may fail; got:\n${err.errors.map((e) => String((e as Error)?.message ?? e)).join('\n')}`)
    assert.match(String((err.errors[0] as Error).message), /is still listening after kill-server/)
    return true
  })
  assert.equal(tmuxServerAlive(live), false, 'the healthy server is still cleaned up')
  assert.equal(existsSync(tmuxTestSocketPath(live)), false)
  assert.ok(existsSync(stubbornPath), 'the surviving server keeps its socket')
})

test('cleanupTestTmuxServer: accepts only an exact single socket basename', async () => {
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'x\0y']) {
    await assert.rejects(cleanupTestTmuxServer(bad), /expects a single socket basename/)
  }
})
