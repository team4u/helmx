/**
 * Worktrees cleanup CLI tests (dynamic plugin action command for builtin:worktree).
 *
 * Follows the same contract as cli.test.ts: spins up a temporary HTTP server mock Hub
 * (real fetch boundary + GET /api/actions manifest injection) and invokes real CLI dispatch
 * (runCli). Covers mutually exclusive selector flags (--worktree-id / --conversation-id /
 * --path [--node-id]), --current conversation context injection, --delete-branch / --force
 * passthrough, --json output, generic key-value human output (without domain-specific field
 * formatting), rejection of unknown flags / unexpected positionals, and passthrough of server
 * error messages.
 *
 * Runner: node:test; every test sets an explicit timeout: 60_000.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  makeCliEnv,
  parseCliError,
  runCliCaptured,
  startMockHub,
  useTempDir,
  type CleanupRegistrar,
  type MockHttpHit,
  type MockHubHandle,
  type MockRouteResult,
} from './helpers/cli-harness.js'

const CLEANUP_OK = { worktreeId: 'local:/wt/a', removed: true, path: '/wt/a', branch: 'helmx/spawn-x', nodeId: 'local', branchDeleted: false }

/** Minimal action manifest for builtin:worktree cleanup_worktree. */
const WT_MANIFESTS = [
  {
    pluginId: 'builtin:worktree',
    id: 'cleanup_worktree',
    description: 'Clean up managed Git worktree',
    inputSchema: {
      type: 'object',
      properties: {
        worktreeId: { type: 'string', description: 'Managed worktree registry ID (mutually exclusive with conversationId/path)' },
        conversationId: { type: 'number', description: 'Child conversation ID (mutually exclusive with worktreeId/path)' },
        path: { type: 'string', description: 'Worktree absolute path (optionally qualified by nodeId)' },
        nodeId: { type: 'string', description: 'Target node ID (only valid with path)' },
        deleteBranch: { type: 'boolean', description: 'Also delete helmx/spawn-* branch (kept by default)' },
        mergedInto: { type: 'string', description: 'Target ref for merge check (defaults to registered baseBranch, falling back to main worktree HEAD)' },
        force: { type: 'boolean', description: 'Force cleanup even with uncommitted changes (rejected by default)' },
        allowUnverifiedUsage: { type: 'boolean', description: 'Explicitly clean up without process-usage scan on unsupported platforms' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        removed: { type: 'boolean' },
        worktreeId: { type: 'string' },
        path: { type: 'string' },
        branch: { type: 'string' },
        nodeId: { type: 'string' },
        branchDeleted: { type: 'boolean' },
      },
      required: ['removed', 'worktreeId', 'path', 'branch', 'nodeId', 'branchDeleted'],
      additionalProperties: false,
    },
    cli: { command: ['worktrees', 'cleanup'], description: 'Clean up managed Git worktree' },
  },
]

/** Mock Hub serving GET /api/actions + POST /api/actions/builtin:worktree/cleanup_worktree. */
async function startWorktreesHub(
  t: CleanupRegistrar,
  respond: (body: unknown) => MockRouteResult = () => ({ body: CLEANUP_OK }),
): Promise<MockHubHandle> {
  return startMockHub(
    {
      'POST /api/actions/builtin%3Aworktree/cleanup_worktree': (body) => respond(body),
    },
    { defaultActions: WT_MANIFESTS, autoRegisterCleanup: t },
  )
}

/** Extracts the action input payload from request body ({ input, conversationId? }). */
function inputOf(hit: MockHttpHit | undefined): Record<string, unknown> {
  return ((hit?.body as { input?: Record<string, unknown> } | undefined)?.input) ?? {}
}

function contextOf(hit: MockHttpHit | undefined): Record<string, unknown> {
  const body = hit?.body as { conversationId?: unknown } | undefined
  return body !== undefined && body.conversationId !== undefined ? { conversationId: body.conversationId } : {}
}

test('mutually exclusive selectors: --worktree-id / --conversation-id / --path (--node-id) each produce valid input', async (t) => {
  const dir = useTempDir(t, 'helmx-worktrees-cli-')
  const hub = await startWorktreesHub(t)
  const env = makeCliEnv(hub.url, dir)

  const byId = await runCliCaptured(['worktrees', 'cleanup', '--worktree-id', 'wt-abc', '--json'], env)
  assert.equal(byId.code, 0, byId.err)
  assert.deepEqual(inputOf(hub.hits.at(-1)), { worktreeId: 'wt-abc' })

  const byConv = await runCliCaptured(['worktrees', 'cleanup', '--conversation-id', '7', '--json'], env)
  assert.equal(byConv.code, 0, byConv.err)
  assert.deepEqual(inputOf(hub.hits.at(-1)), { conversationId: 7 })

  const byPath = await runCliCaptured(['worktrees', 'cleanup', '--path', '/srv/.helmx-worktrees/r-1', '--json'], env)
  assert.equal(byPath.code, 0, byPath.err)
  assert.deepEqual(inputOf(hub.hits.at(-1)), { path: '/srv/.helmx-worktrees/r-1' })

  const byPathNode = await runCliCaptured(
    ['worktrees', 'cleanup', '--path', '/srv/.helmx-worktrees/r-1', '--node-id', 'build-box', '--json'],
    env,
  )
  assert.equal(byPathNode.code, 0, byPathNode.err)
  assert.deepEqual(inputOf(hub.hits.at(-1)), { path: '/srv/.helmx-worktrees/r-1', nodeId: 'build-box' })
})

test('--current reads HELMX_CONVERSATION_ID and injects action conversationId context', async (t) => {
  const dir = useTempDir(t, 'helmx-worktrees-cli-')
  const hub = await startWorktreesHub(t)
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '9' })

  const cur = await runCliCaptured(['worktrees', 'cleanup', '--current', '--json'], env)
  assert.equal(cur.code, 0, cur.err)
  assert.deepEqual(contextOf(hub.hits.at(-1)), { conversationId: 9 })
  assert.deepEqual(JSON.parse(cur.out), CLEANUP_OK)

  // Missing env var: --current fails with current_conversation_missing
  const missing = await runCliCaptured(['worktrees', 'cleanup', '--current', '--json'], makeCliEnv(hub.url, dir))
  assert.equal(missing.code, 1)
  assert.equal(parseCliError(missing).code, 'current_conversation_missing')
})

test('--delete-branch/--force pass through input; --json outputs raw JSON and human mode prints generic key-value pairs', async (t) => {
  const dir = useTempDir(t, 'helmx-worktrees-cli-')
  const hub = await startWorktreesHub(t, () => ({
    body: { worktreeId: 'local:/wt/a', removed: true, path: '/wt/a', branch: 'helmx/spawn-x', nodeId: 'local', branchDeleted: true },
  }))
  const env = makeCliEnv(hub.url, dir)

  const r = await runCliCaptured(
    ['worktrees', 'cleanup', '--conversation-id', '7', '--delete-branch', '--force', '--json'],
    env,
  )
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(inputOf(hub.hits.at(-1)), { conversationId: 7, deleteBranch: true, force: true })
  assert.deepEqual(JSON.parse(r.out), { worktreeId: 'local:/wt/a', removed: true, path: '/wt/a', branch: 'helmx/spawn-x', nodeId: 'local', branchDeleted: true })

  // Human mode: generic key-value formatting (all fields shown without domain customization)
  const human = await runCliCaptured(['worktrees', 'cleanup', '--conversation-id', '7'], env)
  assert.equal(human.code, 0, human.err)
  assert.match(human.out, /worktreeId\s+local:\/wt\/a/)
  assert.match(human.out, /removed\s+true/)
  assert.match(human.out, /branchDeleted\s+true/)

  // Idempotent result (removed: false) prints faithfully without rewriting into custom prose
  const idemHub = await startWorktreesHub(t, () => ({
    body: { worktreeId: 'local:/wt/a', removed: false, path: '/wt/a', branch: 'helmx/spawn-x', nodeId: 'local', branchDeleted: false },
  }))
  const idem = await runCliCaptured(['worktrees', 'cleanup', '--worktree-id', 'w1'], makeCliEnv(idemHub.url, dir))
  assert.equal(idem.code, 0, idem.err)
  assert.match(idem.out, /removed\s+false/)
})

test('--merged-into passes mergedInto ref; omits key when unset (server uses baseBranch precedence)', async (t) => {
  const dir = useTempDir(t, 'helmx-worktrees-cli-')
  const hub = await startWorktreesHub(t)
  const env = makeCliEnv(hub.url, dir)

  const r = await runCliCaptured(['worktrees', 'cleanup', '--conversation-id', '7', '--merged-into', 'dev', '--json'], env)
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(inputOf(hub.hits.at(-1)), { conversationId: 7, mergedInto: 'dev' })
  assert.deepEqual(JSON.parse(r.out), CLEANUP_OK)

  // Flag omitted: omit mergedInto key (server resolves mergedInto > baseBranch > main worktree HEAD)
  const bare = await runCliCaptured(['worktrees', 'cleanup', '--conversation-id', '7', '--json'], env)
  assert.equal(bare.code, 0, bare.err)
  assert.deepEqual(inputOf(hub.hits.at(-1)), { conversationId: 7 })
})

test('unknown flags, unexpected positionals, and --input conflicts reject before contacting Hub', async (t) => {
  const dir = useTempDir(t, 'helmx-worktrees-cli-')
  const hub = await startWorktreesHub(t)
  const env = makeCliEnv(hub.url, dir)
  const expectError = async (argv: string[], code: string): Promise<void> => {
    const r = await runCliCaptured(argv, env)
    assert.equal(r.code, 1, `${argv.join(' ')} should fail: ${r.out}${r.err}`)
    assert.equal(parseCliError(r).code, code)
    // Error happens client-side: only GET /api/actions reaches the Hub
    assert.equal(hub.hits.filter((h) => h.path !== '/api/actions').length, 0)
  }
  await expectError(['worktrees', 'cleanup', '--bogus', '--json'], 'unknown_flag')
  await expectError(['worktrees', 'cleanup', 'stray', '--json'], 'unexpected_positional')
  await expectError(['worktrees', 'cleanup', '--input', '{"path":"/p"}', '--force', '--json'], 'conflicting_flags')
  // Invalid numeric flag value (conversationId must be a number)
  await expectError(['worktrees', 'cleanup', '--conversation-id', 'abc', '--json'], 'invalid_flag_value')
})

test('passes through server error messages (dirty worktree 409) and lists dynamic action in help', async (t) => {
  const dir = useTempDir(t, 'helmx-worktrees-cli-')
  const hub = await startWorktreesHub(t, () => ({
    status: 409,
    body: {
      error: {
        code: 'worktree_dirty',
        message: "worktree '/wt/a' (branch: helmx/spawn-x) has uncommitted changes or unmerged commits",
        details: { path: '/wt/a', branch: 'helmx/spawn-x', dirtyFiles: ['src/x.ts'], unmergedCommits: 0 },
      },
    },
  }))
  const env = makeCliEnv(hub.url, dir)

  const r = await runCliCaptured(['worktrees', 'cleanup', '--conversation-id', '7', '--json'], env)
  assert.equal(r.code, 1)
  const err = parseCliError(r)
  assert.equal(err.code, 'worktree_dirty')
  assert.match(err.message, /uncommitted changes/)
  assert.notEqual(err.details, undefined)

  // Human mode prints the error message and exits non-zero (never fabricates success)
  const human = await runCliCaptured(['worktrees', 'cleanup', '--conversation-id', '7'], env)
  assert.equal(human.code, 1)
  assert.match(human.err, /uncommitted changes/)

  // Top-level help lists the dynamic action concisely; command help lists its flags
  const help = await runCliCaptured(['--help'], env)
  assert.equal(help.code, 0)
  assert.match(help.out, /worktrees cleanup/)

  const cmdHelp = await runCliCaptured(['worktrees', 'cleanup', '--help'], env)
  assert.equal(cmdHelp.code, 0)
  assert.match(cmdHelp.out, /--delete-branch/)
  assert.match(cmdHelp.out, /--merged-into/)
  assert.match(cmdHelp.out, /--node-id/)
  assert.match(cmdHelp.out, /--allow-unverified-usage/)
})

/** Action manifests for the current-conversation attach / detach commands (no conversationId input: context only). */
const ATTACH_DETACH_MANIFESTS = [
  {
    pluginId: 'builtin:worktree',
    id: 'worktree_attach_current',
    description: 'Allocate a managed Git worktree for the calling conversation and switch its working directory to it in place',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: {
        worktreeId: { type: 'string' },
        path: { type: 'string' },
        branch: { type: 'string' },
        baseCommit: { type: 'string' },
        nodeId: { type: 'string' },
        reused: { type: 'boolean' },
        switched: { type: 'boolean' },
        previous: { type: 'object', properties: { nodeId: { type: 'string' }, cwd: { type: 'string' } } },
      },
      required: ['worktreeId', 'path', 'branch', 'baseCommit', 'nodeId', 'reused', 'switched', 'previous'],
      additionalProperties: false,
    },
    cli: { command: ['worktrees', 'attach'], description: 'Allocate a managed Git worktree for the current conversation (--current)' },
  },
  {
    pluginId: 'builtin:worktree',
    id: 'worktree_detach_current',
    description: 'Restore the current conversation working directory and unbind its managed worktree',
    inputSchema: {
      type: 'object',
      properties: {
        cleanup: { type: 'boolean', description: 'Remove the worktree through cleanup guardrails after unbinding' },
        deleteBranch: { type: 'boolean', description: 'Also delete the helmx/spawn-* branch' },
        mergedInto: { type: 'string', description: 'Target ref already merged into' },
        force: { type: 'boolean', description: 'Bypass uncommitted/unmerged check for the cleanup step' },
        allowUnverifiedUsage: { type: 'boolean', description: 'Bypass missing process-occupancy scan on unsupported platforms' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { worktreeId: { type: 'string' }, cwdRestored: { type: 'boolean' }, worktreeRetained: { type: 'boolean' } },
      required: ['worktreeId', 'cwdRestored', 'worktreeRetained'],
      additionalProperties: false,
    },
    cli: { command: ['worktrees', 'detach'], description: 'Restore the current conversation working directory and unbind its managed worktree (--current)' },
  },
]

test('worktrees attach|detach: --current injects conversationId context, detach flags pass through, attach takes no positionals or conversation selector', async (t) => {
  const dir = useTempDir(t, 'helmx-worktrees-cli-')
  const attachOk = { worktreeId: 'local:/repo/.helmx-worktrees/r-1', path: '/repo/.helmx-worktrees/r-1', branch: 'helmx/spawn-r1', baseCommit: 'abc', nodeId: 'local', reused: false, switched: true, previous: { nodeId: 'local', cwd: '/repo' } }
  const detachOk = { worktreeId: 'local:/repo/.helmx-worktrees/r-1', path: '/repo/.helmx-worktrees/r-1', branch: 'helmx/spawn-r1', nodeId: 'local', restoredNodeId: 'local', restoredCwd: '/repo', cwdRestored: true, worktreeRetained: false, branchDeleted: true }
  const hub = await startMockHub(
    {
      // 真实服务端语义：没有会话上下文时 attach 显式 400，CLI 不得猜测会话。
      'POST /api/actions/builtin%3Aworktree/worktree_attach_current': (body) =>
        (body as { conversationId?: unknown }).conversationId === 9
          ? { body: attachOk }
          : { status: 400, body: { error: { code: 'validation_error', message: 'Missing conversation target: run inside a conversation (--current)' } } },
      'POST /api/actions/builtin%3Aworktree/worktree_detach_current': () => ({ body: detachOk }),
    },
    { defaultActions: ATTACH_DETACH_MANIFESTS, autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '9' })

  const attach = await runCliCaptured(['worktrees', 'attach', '--current', '--json'], env)
  assert.equal(attach.code, 0, attach.err)
  assert.deepEqual(hub.hits.at(-1)!.body, { input: {}, conversationId: 9 })
  assert.deepEqual(JSON.parse(attach.out), attachOk)

  const detach = await runCliCaptured(['worktrees', 'detach', '--current', '--cleanup', '--delete-branch', '--json'], env)
  assert.equal(detach.code, 0, detach.err)
  assert.deepEqual(inputOf(hub.hits.at(-1)), { cleanup: true, deleteBranch: true })
  assert.deepEqual(contextOf(hub.hits.at(-1)), { conversationId: 9 })
  assert.deepEqual(JSON.parse(detach.out), detachOk)

  // Without --current the CLI sends no conversation target and surfaces the server's 400 honestly.
  const noCtx = await runCliCaptured(['worktrees', 'attach', '--json'], makeCliEnv(hub.url, dir))
  assert.equal(noCtx.code, 1)
  assert.equal(parseCliError(noCtx).code, 'validation_error')

  // attach accepts no positionals and no conversation selector (client-side rejection before contacting the Hub).
  const actionHits = (): number => hub.hits.filter((h) => h.path !== '/api/actions').length
  const before = actionHits()
  const stray = await runCliCaptured(['worktrees', 'attach', 'stray', '--json'], env)
  assert.equal(stray.code, 1)
  assert.equal(parseCliError(stray).code, 'unexpected_positional')
  const selector = await runCliCaptured(['worktrees', 'attach', '--conversation-id', '7', '--json'], env)
  assert.equal(selector.code, 1)
  assert.equal(parseCliError(selector).code, 'unknown_flag')
  assert.equal(actionHits(), before)

  // Top-level help lists both dynamic commands; command help shows --current and the detach flags.
  const help = await runCliCaptured(['--help'], env)
  assert.equal(help.code, 0)
  assert.match(help.out, /worktrees attach/)
  assert.match(help.out, /worktrees detach/)
  const detachHelp = await runCliCaptured(['worktrees', 'detach', '--help'], env)
  assert.equal(detachHelp.code, 0)
  assert.match(detachHelp.out, /--current/)
  assert.match(detachHelp.out, /--cleanup/)
  assert.match(detachHelp.out, /--allow-unverified-usage/)
})

test('--allow-unverified-usage passes allowUnverifiedUsage and surfaces 501 worktree_usage_unverifiable', async (t) => {
  const dir = useTempDir(t, 'helmx-worktrees-cli-')
  const okHub = await startWorktreesHub(t, () => ({
    body: { ...CLEANUP_OK, branchDeleted: true, processUsage: 'unverified' },
  }))
  const okEnv = makeCliEnv(okHub.url, dir)
  const r = await runCliCaptured(
    ['worktrees', 'cleanup', '--worktree-id', 'local:/wt/a', '--delete-branch', '--allow-unverified-usage', '--json'],
    okEnv,
  )
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(inputOf(okHub.hits.at(-1)), { worktreeId: 'local:/wt/a', deleteBranch: true, allowUnverifiedUsage: true })
  assert.equal((JSON.parse(r.out) as { processUsage?: string }).processUsage, 'unverified')

  const errHub = await startWorktreesHub(t, () => ({
    status: 501,
    body: {
      error: {
        code: 'worktree_usage_unverifiable',
        message: '节点 local（平台 win32）不支持进程占用扫描',
      },
    },
  }))
  const failed = await runCliCaptured(['worktrees', 'cleanup', '--worktree-id', 'local:/wt/a', '--json'], makeCliEnv(errHub.url, dir))
  assert.equal(failed.code, 1)
  assert.equal(parseCliError(failed).code, 'worktree_usage_unverifiable')
})
