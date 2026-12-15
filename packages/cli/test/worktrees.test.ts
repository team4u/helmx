/**
 * Worktrees CLI tests (dynamic plugin action commands for `builtin:worktree`: cleanup/attach/detach).
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  assertMatches,
  makeActionManifest,
  openMockHubCli,
  type MockHttpHit,
} from './helpers/cli-harness.js'

const CLEANUP_OK = { worktreeId: 'local:/wt/a', removed: true, path: '/wt/a', branch: 'helmx/spawn-x', nodeId: 'local', branchDeleted: false }

const WT_MANIFESTS = [
  makeActionManifest({
    pluginId: 'builtin:worktree', id: 'cleanup_worktree', description: 'Clean up managed Git worktree',
    inputSchema: {
      type: 'object',
      properties: {
        worktreeId: { type: 'string' }, conversationId: { type: 'number' }, path: { type: 'string' }, nodeId: { type: 'string' },
        deleteBranch: { type: 'boolean' }, mergedInto: { type: 'string' }, force: { type: 'boolean' }, allowUnverifiedUsage: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    cli: { command: ['worktrees', 'cleanup'], description: 'Clean up managed Git worktree' },
  }),
  makeActionManifest({
    pluginId: 'builtin:worktree', id: 'worktree_attach_current', description: 'Attach worktree',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    cli: { command: ['worktrees', 'attach'], description: 'Allocate a managed Git worktree for the current conversation (--current)' },
  }),
  makeActionManifest({
    pluginId: 'builtin:worktree', id: 'worktree_detach_current', description: 'Detach worktree',
    inputSchema: {
      type: 'object',
      properties: { cleanup: { type: 'boolean' }, deleteBranch: { type: 'boolean' }, mergedInto: { type: 'string' }, force: { type: 'boolean' }, allowUnverifiedUsage: { type: 'boolean' } },
      additionalProperties: false,
    },
    cli: { command: ['worktrees', 'detach'], description: 'Restore the current conversation working directory and unbind its managed worktree (--current)' },
  }),
]

const inputOf = (hit: MockHttpHit | undefined) => ((hit?.body as { input?: Record<string, unknown> } | undefined)?.input) ?? {}

test('worktrees cleanup: selectors, --current, --delete-branch/--force/--merged-into/--allow-unverified-usage, guards, and server errors', async (t) => {
  let cleanupReply: { status?: number; body: unknown } = { body: CLEANUP_OK }
  const { hub, ok, json, fail, run, lastHit } = await openMockHubCli(t, {
    'POST /api/actions/builtin%3Aworktree/cleanup_worktree': () => cleanupReply,
  }, { hub: { defaultActions: WT_MANIFESTS } })

  // Selectors & flags
  for (const [argv, expectedInput] of [
    [['worktrees', 'cleanup', '--worktree-id', 'wt-abc'], { worktreeId: 'wt-abc' }],
    [['worktrees', 'cleanup', '--conversation-id', '7'], { conversationId: 7 }],
    [['worktrees', 'cleanup', '--path', '/srv/.helmx-worktrees/r-1'], { path: '/srv/.helmx-worktrees/r-1' }],
    [['worktrees', 'cleanup', '--path', '/srv/.helmx-worktrees/r-1', '--node-id', 'build-box'], { path: '/srv/.helmx-worktrees/r-1', nodeId: 'build-box' }],
    [['worktrees', 'cleanup', '--conversation-id', '7', '--merged-into', 'dev'], { conversationId: 7, mergedInto: 'dev' }],
  ] as const) {
    assert.deepEqual(await json(argv), CLEANUP_OK)
    assert.deepEqual(inputOf(lastHit()), expectedInput)
  }

  // --current context injection & missing env rejection
  assert.deepEqual(await json(['worktrees', 'cleanup', '--current'], { extraEnv: { HELMX_CONVERSATION_ID: '9' } }), CLEANUP_OK)
  assert.equal((lastHit()?.body as { conversationId?: number }).conversationId, 9)
  await fail(['worktrees', 'cleanup', '--current'], 'current_conversation_missing')

  // --delete-branch / --force / human generic k-v / idempotent removed:false / --allow-unverified-usage
  cleanupReply = { body: { ...CLEANUP_OK, branchDeleted: true } }
  assert.deepEqual(await json(['worktrees', 'cleanup', '--conversation-id', '7', '--delete-branch', '--force']), { ...CLEANUP_OK, branchDeleted: true })
  assert.deepEqual(inputOf(lastHit()), { conversationId: 7, deleteBranch: true, force: true })
  assertMatches((await ok(['worktrees', 'cleanup', '--conversation-id', '7'])).out, [/worktreeId\s+local:\/wt\/a/, /removed\s+true/, /branchDeleted\s+true/])

  cleanupReply = { body: { ...CLEANUP_OK, removed: false } }
  assert.match((await ok(['worktrees', 'cleanup', '--worktree-id', 'w1'])).out, /removed\s+false/)

  cleanupReply = { body: { ...CLEANUP_OK, branchDeleted: true, processUsage: 'unverified' } }
  assert.equal((await json<{ processUsage?: string }>(['worktrees', 'cleanup', '--worktree-id', 'local:/wt/a', '--delete-branch', '--allow-unverified-usage'])).processUsage, 'unverified')
  assert.deepEqual(inputOf(lastHit()), { worktreeId: 'local:/wt/a', deleteBranch: true, allowUnverifiedUsage: true })

  // Client-side validation (no action POST)
  const actionHitsBefore = hub.hits.filter((h) => h.path !== '/api/actions').length
  for (const [argv, code] of [
    [['worktrees', 'cleanup', '--bogus'], 'unknown_flag'],
    [['worktrees', 'cleanup', 'stray'], 'unexpected_positional'],
    [['worktrees', 'cleanup', '--input', '{"path":"/p"}', '--force'], 'conflicting_flags'],
    [['worktrees', 'cleanup', '--conversation-id', 'abc'], 'invalid_flag_value'],
  ] as const) await fail(argv, code)
  assert.equal(hub.hits.filter((h) => h.path !== '/api/actions').length, actionHitsBefore)

  // Server 409 worktree_dirty & 501 worktree_usage_unverifiable
  cleanupReply = {
    status: 409,
    body: { error: { code: 'worktree_dirty', message: "worktree '/wt/a' has uncommitted changes", details: { path: '/wt/a', dirtyFiles: ['src/x.ts'] } } },
  }
  const { err: dirtyErr } = await fail(['worktrees', 'cleanup', '--conversation-id', '7'], 'worktree_dirty', { match: /uncommitted changes/ })
  assert.notEqual(dirtyErr.details, undefined)
  const dirtyHuman = await run(['worktrees', 'cleanup', '--conversation-id', '7'])
  assert.equal(dirtyHuman.code, 1)
  assert.match(dirtyHuman.err, /uncommitted changes/)

  cleanupReply = { status: 501, body: { error: { code: 'worktree_usage_unverifiable', message: '节点 local 不支持进程占用扫描' } } }
  await fail(['worktrees', 'cleanup', '--worktree-id', 'local:/wt/a'], 'worktree_usage_unverifiable')

  assertMatches((await ok(['--help'])).out, [/worktrees cleanup/, /worktrees attach/, /worktrees detach/])
  assertMatches((await ok(['worktrees', 'cleanup', '--help'])).out, [/--delete-branch/, /--merged-into/, /--node-id/, /--allow-unverified-usage/])
})

test('worktrees attach & detach: --current context, detach flags, server 400 without context, and client guards', async (t) => {
  const attachOk = { worktreeId: 'local:/repo/.helmx-worktrees/r-1', path: '/repo/.helmx-worktrees/r-1', branch: 'helmx/spawn-r1', baseCommit: 'abc', nodeId: 'local', reused: false, switched: true, previous: { nodeId: 'local', cwd: '/repo' } }
  const detachOk = { worktreeId: 'local:/repo/.helmx-worktrees/r-1', path: '/repo/.helmx-worktrees/r-1', branch: 'helmx/spawn-r1', nodeId: 'local', restoredNodeId: 'local', restoredCwd: '/repo', cwdRestored: true, worktreeRetained: false, branchDeleted: true }
  const { hub, ok, json, fail, lastHit } = await openMockHubCli(t, {
    'POST /api/actions/builtin%3Aworktree/worktree_attach_current': (body) =>
      (body as { conversationId?: unknown }).conversationId === 9
        ? { body: attachOk }
        : { status: 400, body: { error: { code: 'validation_error', message: 'Missing conversation target' } } },
    'POST /api/actions/builtin%3Aworktree/worktree_detach_current': () => ({ body: detachOk }),
  }, { env: { HELMX_CONVERSATION_ID: '9' }, hub: { defaultActions: WT_MANIFESTS } })

  assert.deepEqual(await json(['worktrees', 'attach', '--current']), attachOk)
  assert.deepEqual(lastHit()?.body, { input: {}, conversationId: 9 })

  assert.deepEqual(await json(['worktrees', 'detach', '--current', '--cleanup', '--delete-branch']), detachOk)
  assert.deepEqual(lastHit()?.body, { input: { cleanup: true, deleteBranch: true }, conversationId: 9 })

  await fail(['worktrees', 'attach'], 'validation_error', { extraEnv: { HELMX_CONVERSATION_ID: undefined } })

  const before = hub.hits.filter((h) => h.path !== '/api/actions').length
  await fail(['worktrees', 'attach', 'stray'], 'unexpected_positional')
  await fail(['worktrees', 'attach', '--conversation-id', '7'], 'unknown_flag')
  assert.equal(hub.hits.filter((h) => h.path !== '/api/actions').length, before)

  assertMatches((await ok(['worktrees', 'detach', '--help'])).out, [/--current/, /--cleanup/, /--allow-unverified-usage/])
})
