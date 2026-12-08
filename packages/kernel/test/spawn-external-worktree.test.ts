/**
 * Unit tests for `RuntimeAgentSpawn.resolveSpawnTarget` with `<namespace>:<kind>` external runtimes:
 * - Skips local Profile lookups (`readProfile`) for any `profileId` containing `:` (zero plugin-ID hardcoding);
 * - Resolves `(nodeId, sourceCwd)` via `request > parent > default` and preserves remote platform normalization;
 * - Strictly enforces parent `Profile.restrictToCwd` cross-node and directory-escape guards for external runtimes;
 * - Preserves `404 not_found` for unregistered native (non-`:`) Profile IDs.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { RuntimeAgentSpawn } from '../src/runtime/runtime-agent-spawn.js'

function makeTargetResolver(options: {
  parent: { cwd: string; nodeId?: string; profileId: string }
  profiles?: Record<string, { cwd?: string; nodeId?: string }>
  platforms?: Record<string, string>
  hubPlatform?: string
  restricted?: boolean
  defaultCwd?: string
}) {
  const profiles = new Map(Object.entries(options.profiles ?? { assistant: {} }))
  const readProfileCalls: string[] = []
  const spawn = new RuntimeAgentSpawn({
    store: {
      getConv: (id: number) => (id === 1 ? options.parent : undefined),
    } as never,
    conversations: {
      readProfile: async (id: string) => {
        readProfileCalls.push(id)
        return profiles.get(id)
      },
    } as never,
    envFabric: {
      nodePlatformOf: (nodeId: string) => options.platforms?.[nodeId],
      hubPlatform: () => options.hubPlatform ?? 'linux',
    } as never,
    toolDeps: {
      defaultCwd: options.defaultCwd ?? '/tmp/helmx-default',
      restrictToCwdOf: async () => options.restricted === true,
    } as never,
  } as never)

  return {
    readProfileCalls,
    resolve: (input: Parameters<RuntimeAgentSpawn['resolveSpawnTarget']>[0]) =>
      spawn.resolveSpawnTarget(input),
  }
}

test('resolveSpawnTarget skips readProfile for <namespace>:<kind> external runtimes and resolves worktree target', async () => {
  const { resolve, readProfileCalls } = makeTargetResolver({
    parent: { cwd: '/workspace/repo', nodeId: 'local', profileId: 'assistant' },
    platforms: { 'gpu-1': 'linux', 'win-build': 'win32' },
    hubPlatform: 'linux',
    restricted: false,
  })

  // Generic external runtime (arbitrary namespace, zero plugin hardcoding): inherits parent nodeId and cwd.
  const inherited = await resolve({
    parentConversationId: 1,
    profileId: 'custom:runner',
  })
  assert.deepEqual(inherited, {
    nodeId: 'local',
    sourceCwd: '/workspace/repo',
    parentCwd: '/workspace/repo',
  })
  assert.deepEqual(readProfileCalls, [])

  // External runtime overriding nodeId and cwd (e.g. agent defaultNodeId filled pre-worktree).
  const remote = await resolve({
    parentConversationId: 1,
    profileId: 'acp:agy',
    requestNodeId: 'gpu-1',
    requestCwd: '/srv/project',
  })
  assert.deepEqual(remote, {
    nodeId: 'gpu-1',
    sourceCwd: '/srv/project',
    parentCwd: '/workspace/repo',
  })
  assert.deepEqual(readProfileCalls, [])

  // Remote win32 target normalizes WSL-style requestCwd cleanly without touching readProfile.
  const winRemote = await resolve({
    parentConversationId: 1,
    profileId: 'ext:worker',
    requestNodeId: 'win-build',
    requestCwd: '/mnt/c/work/app',
  })
  assert.deepEqual(winRemote, {
    nodeId: 'win-build',
    sourceCwd: 'C:\\work\\app',
    parentCwd: '/workspace/repo',
  })
  assert.deepEqual(readProfileCalls, [])

  // Native (non-colon) unregistered profile still queries readProfile and rejects with 404 not_found.
  await assert.rejects(
    resolve({ parentConversationId: 1, profileId: 'missing-profile' }),
    (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404,
  )
  assert.deepEqual(readProfileCalls, ['missing-profile'])
})

test('resolveSpawnTarget strictly enforces parent Profile.restrictToCwd for external runtimes', async () => {
  const { resolve, readProfileCalls } = makeTargetResolver({
    parent: { cwd: '/workspace/repo', nodeId: 'local', profileId: 'assistant' },
    platforms: { 'gpu-1': 'linux' },
    hubPlatform: 'linux',
    restricted: true,
  })

  // Same-node subdirectory passes without reading any local profile.
  const inside = await resolve({
    parentConversationId: 1,
    profileId: 'acp:agy',
    requestNodeId: 'local',
    requestCwd: '/workspace/repo/packages/app',
  })
  assert.deepEqual(inside, {
    nodeId: 'local',
    sourceCwd: '/workspace/repo/packages/app',
    parentCwd: '/workspace/repo',
  })
  assert.deepEqual(readProfileCalls, [])

  // Cross-node requestNodeId rejected with 403 path_outside_workspace.
  await assert.rejects(
    resolve({
      parentConversationId: 1,
      profileId: 'acp:agy',
      requestNodeId: 'gpu-1',
    }),
    (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403,
  )

  // Out-of-cwd requestCwd rejected with 403 path_outside_workspace.
  await assert.rejects(
    resolve({
      parentConversationId: 1,
      profileId: 'custom:box',
      requestCwd: '/etc/passwd',
    }),
    (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403,
  )
  await assert.rejects(
    resolve({
      parentConversationId: 1,
      profileId: 'custom:box',
      requestCwd: '../escape',
    }),
    (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403,
  )
  assert.deepEqual(readProfileCalls, [])
})

test('resolveSpawnTarget remote missing-cwd error omits Profile.cwd for external runtimes and keeps it for native profiles', async () => {
  const { resolve } = makeTargetResolver({
    parent: { cwd: '/workspace/repo', nodeId: 'local', profileId: 'assistant' },
    platforms: { code2: 'linux' },
    hubPlatform: 'linux',
    restricted: false,
  })

  await assert.rejects(
    resolve({
      parentConversationId: 1,
      profileId: 'acp:code2-agy',
      requestNodeId: 'code2',
    }),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError)
      assert.equal(err.code, 'validation_error')
      assert.equal(err.status, 400)
      assert.ok(err.message.includes('runtime default cwd'))
      assert.equal(err.message.includes('Profile.cwd'), false)
      return true
    },
  )

  await assert.rejects(
    resolve({
      parentConversationId: 1,
      profileId: 'assistant',
      requestNodeId: 'code2',
    }),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError)
      assert.equal(err.code, 'validation_error')
      assert.equal(err.status, 400)
      assert.ok(err.message.includes('compatible Profile.cwd'))
      return true
    },
  )
})
