/**
 * Unit tests for `RuntimeAgentSpawn.resolveSpawnTarget` with `<namespace>:<kind>` external runtimes:
 * - Skips local Profile lookups (`readProfile`) for any `profileId` containing `:` (zero plugin-ID hardcoding);
 * - Resolves `(nodeId, sourceCwd)` via `request > parent > default` and preserves remote platform normalization;
 * - Strictly enforces parent `Profile.restrictToCwd` cross-node and directory-escape guards for external runtimes;
 * - Preserves `404 not_found` for unregistered native (non-`:`) Profile IDs.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { rejectsCode } from './helpers/plugin-fixture.js'
import { createSpawnTargetStub } from './helpers/spawn-fixture.js'

test('resolveSpawnTarget skips readProfile for <namespace>:<kind> external runtimes and resolves worktree target', async () => {
  const { resolve, readProfileCalls } = createSpawnTargetStub({
    parent: { cwd: '/workspace/repo', nodeId: 'local', profileId: 'assistant' },
    platforms: { 'gpu-1': 'linux', 'win-build': 'win32' },
    hubPlatform: 'linux',
    restricted: false,
    defaultCwd: '/tmp/helmx-default',
  })

  const cases = [
    [
      { parentConversationId: 1, profileId: 'custom:runner' },
      { nodeId: 'local', sourceCwd: '/workspace/repo', parentCwd: '/workspace/repo' },
    ],
    [
      { parentConversationId: 1, profileId: 'acp:agy', requestNodeId: 'gpu-1', requestCwd: '/srv/project' },
      { nodeId: 'gpu-1', sourceCwd: '/srv/project', parentCwd: '/workspace/repo' },
    ],
    [
      { parentConversationId: 1, profileId: 'ext:worker', requestNodeId: 'win-build', requestCwd: '/mnt/c/work/app' },
      { nodeId: 'win-build', sourceCwd: 'C:\\work\\app', parentCwd: '/workspace/repo' },
    ],
  ] as const

  for (const [input, expected] of cases) {
    assert.deepEqual(await resolve(input), expected)
    assert.deepEqual(readProfileCalls, [])
  }

  // Native (non-colon) unregistered profile still queries readProfile and rejects 404.
  await rejectsCode(resolve({ parentConversationId: 1, profileId: 'missing-profile' }), 'not_found', 404)
  assert.deepEqual(readProfileCalls, ['missing-profile'])
})

test('resolveSpawnTarget strictly enforces parent Profile.restrictToCwd for external runtimes', async () => {
  const { resolve, readProfileCalls } = createSpawnTargetStub({
    parent: { cwd: '/workspace/repo', nodeId: 'local', profileId: 'assistant' },
    platforms: { 'gpu-1': 'linux' },
    hubPlatform: 'linux',
    restricted: true,
  })

  assert.deepEqual(
    await resolve({ parentConversationId: 1, profileId: 'acp:agy', requestNodeId: 'local', requestCwd: '/workspace/repo/packages/app' }),
    { nodeId: 'local', sourceCwd: '/workspace/repo/packages/app', parentCwd: '/workspace/repo' },
  )

  for (const denied of [
    { parentConversationId: 1, profileId: 'acp:agy', requestNodeId: 'gpu-1' },
    { parentConversationId: 1, profileId: 'custom:box', requestCwd: '/etc/passwd' },
    { parentConversationId: 1, profileId: 'custom:box', requestCwd: '../escape' },
  ]) {
    await rejectsCode(resolve(denied), 'path_outside_workspace', 403)
  }
  assert.deepEqual(readProfileCalls, [])
})

test('resolveSpawnTarget remote missing-cwd error omits Profile.cwd for external runtimes and keeps it for native profiles', async () => {
  const { resolve } = createSpawnTargetStub({
    parent: { cwd: '/workspace/repo', nodeId: 'local', profileId: 'assistant' },
    platforms: { code2: 'linux' },
    hubPlatform: 'linux',
    restricted: false,
  })

  const extErr = await rejectsCode(
    resolve({ parentConversationId: 1, profileId: 'acp:code2-agy', requestNodeId: 'code2' }),
    'validation_error',
    400,
    'runtime default cwd',
  )
  assert.equal(extErr.message.includes('Profile.cwd'), false)

  await rejectsCode(
    resolve({ parentConversationId: 1, profileId: 'assistant', requestNodeId: 'code2' }),
    'validation_error',
    400,
    'compatible Profile.cwd',
  )
})
