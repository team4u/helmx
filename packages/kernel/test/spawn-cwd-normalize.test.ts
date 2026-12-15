/**
 * Native subagent cwd normalization (`runNativeSpawn`), `resolveSpawnTarget`, `resolveSpawnTargetChain`,
 * and `spawnAgent` `Profile.restrictToCwd` + target-directory existence validation contracts.
 */
import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { resolveSpawnTargetChain, resolveSpawnTargetNodeId } from '../src/runtime/spawn-target.js'
import { rejectsCode, throwsCode } from './helpers/plugin-fixture.js'
import { createSpawnTargetStub, useNativeSpawnEnv } from './helpers/spawn-fixture.js'

test('fresh spawn: local canonical, remote win32 WSL, unmappable POSIX reject, unknown passthrough, relative reject', async (t) => {
  // 1. Local platform canonicalizes across SDK create, mirror, and onResolved.
  const localEnv = await useNativeSpawnEnv(t, { hubPlatform: process.platform, prefix: 'helmx-spawn-cwd-' })
  const wtRoot = join(localEnv.defaultCwd, 'wt/a/c')
  mkdirSync(wtRoot, { recursive: true })
  localEnv.faux.setResponses([fauxAssistantMessage('ok')])
  let resolved: { effectiveCwd?: string; nodeId?: string } | undefined
  await localEnv.run({
    parentConversationId: 1,
    prompt: 'dry',
    cwd: `${localEnv.defaultCwd}/wt/a/./b/../c`,
    onResolved: (info: { effectiveCwd?: string; nodeId?: string }) => { resolved = info },
  })
  assert.equal(resolved?.effectiveCwd, wtRoot)
  assert.equal([...localEnv.mirrors.values()].at(-1)!.cwd, wtRoot)

  // 2. Relative cwd rejects without creating child mirror.
  const countBeforeRel = localEnv.mirrors.size
  for (const bad of ['relative/ws', 'C:relative']) {
    await rejectsCode(localEnv.run({ parentConversationId: 1, prompt: 'dry', cwd: bad }), 'validation_error')
  }
  assert.equal(localEnv.mirrors.size, countBeforeRel)

  // 3. Remote win32: WSL path converts deterministically; unmappable POSIX rejects without mirror.
  const winEnv = await useNativeSpawnEnv(t, {
    platforms: { 'win-build': 'win32' },
    profiles: { assistant: { nodeId: 'win-build' } },
    remoteDirs: new Set(['C:\\repo\\helmx']),
    prefix: 'helmx-spawn-cwd-',
  })
  winEnv.faux.setResponses([fauxAssistantMessage('ok')])
  let winResolved: { nodeId?: string; effectiveCwd?: string } | undefined
  await winEnv.run({
    parentConversationId: 1,
    prompt: 'dry',
    cwd: '/mnt/c/repo/helmx',
    onResolved: (info: { nodeId?: string; effectiveCwd?: string }) => { winResolved = info },
  })
  assert.deepEqual({ nodeId: winResolved?.nodeId, effectiveCwd: winResolved?.effectiveCwd }, { nodeId: 'win-build', effectiveCwd: 'C:\\repo\\helmx' })
  const winMirror = [...winEnv.mirrors.values()].at(-1)!
  assert.deepEqual({ cwd: winMirror.cwd, nodeId: winMirror.nodeId }, { cwd: 'C:\\repo\\helmx', nodeId: 'win-build' })

  const winCountBefore = winEnv.mirrors.size
  await rejectsCode(winEnv.run({ parentConversationId: 1, prompt: 'dry', cwd: '/home/build' }), 'unmappable_posix_root')
  assert.equal(winEnv.mirrors.size, winCountBefore)

  // 4. Unknown remote platform passes cwd through verbatim.
  const unkEnv = await useNativeSpawnEnv(t, {
    profiles: { assistant: { nodeId: 'mystery-node' } },
    remoteDirs: new Set(['/home/build']),
    prefix: 'helmx-spawn-cwd-',
  })
  unkEnv.faux.setResponses([fauxAssistantMessage('ok')])
  await unkEnv.run({ parentConversationId: 1, prompt: 'dry', cwd: '/home/build' })
  assert.equal([...unkEnv.mirrors.values()].at(-1)!.cwd, '/home/build')
})

test('resume: preserves original cwd by default; explicit cwd routes through updateConversation', async (t) => {
  const env = await useNativeSpawnEnv(t, { hubPlatform: 'linux', prefix: 'helmx-spawn-cwd-' })
  env.faux.setResponses([fauxAssistantMessage('first'), fauxAssistantMessage('second'), fauxAssistantMessage('third')])
  assert.equal(await env.run({ parentConversationId: 1, prompt: 'first round' }), 'first')
  const childId = [...env.mirrors.keys()].at(-1)!
  env.updates.length = 0

  assert.equal(await env.run({ parentConversationId: 1, prompt: 'resume', resume: String(childId) }), 'second')
  assert.equal(env.updates.length, 0)
  assert.equal(env.mirrors.get(childId)!.cwd, env.defaultCwd)

  assert.equal(await env.run({ parentConversationId: 1, prompt: 'resume', resume: String(childId), cwd: '/tmp/helmx/moved/dir' }), 'third')
  assert.equal(env.updates.at(-1)!.patch['cwd'], '/tmp/helmx/moved/dir')
  assert.equal(env.mirrors.get(childId)!.cwd, '/tmp/helmx/moved/dir')
})

test('resolveSpawnTarget: normalizes per node platform and rejects unmappable POSIX on win32', async () => {
  const win = createSpawnTargetStub({
    platforms: { 'win-build': 'win32' },
    parent: { cwd: '/mnt/c/parent', nodeId: 'win-build' },
    fallbackMissingProfileToEmpty: true,
  })
  assert.deepEqual(
    await win.resolve({ parentConversationId: 1, requestCwd: '/mnt/c/req/helmx' }),
    { nodeId: 'win-build', sourceCwd: 'C:\\req\\helmx', parentCwd: '/mnt/c/parent' },
  )
  assert.equal((await win.resolve({ parentConversationId: 1 })).sourceCwd, 'C:\\parent')
  await rejectsCode(win.resolve({ parentConversationId: 1, requestCwd: '/home/build' }), 'unmappable_posix_root')

  const unknown = createSpawnTargetStub({
    platforms: {},
    parent: { cwd: '/home/keep', nodeId: 'mystery-node' },
    fallbackMissingProfileToEmpty: true,
  })
  assert.equal((await unknown.resolve({ parentConversationId: 1 })).sourceCwd, '/home/keep')

  const local = createSpawnTargetStub({
    platforms: {},
    hubPlatform: 'linux',
    parent: {},
    fallbackMissingProfileToEmpty: true,
  })
  assert.equal((await local.resolve({ parentConversationId: 1, requestCwd: '/tmp/x/./y/../z' })).sourceCwd, '/tmp/x/z')
})

test('resolveSpawnTargetNodeId & resolveSpawnTargetChain: requestNodeId precedence and cross-node cwd isolation', () => {
  const identity = (cwd: string) => cwd

  // 1. Explicit requestNodeId always wins (including explicit 'local' under forkSameProfile).
  for (const [fork, req, exp] of [
    [false, 'node-req', 'node-req'],
    [true, 'node-req', 'node-req'],
    [false, 'local', 'local'],
    [true, 'local', 'local'],
  ] as const) {
    assert.equal(resolveSpawnTargetNodeId('node-prof', 'node-parent', fork, req), exp)
  }

  // 2. Local parent -> remote target without compatible cwd rejects 400 with nodeId detail.
  const missingErr = throwsCode(
    () => resolveSpawnTargetChain({ requestNodeId: 'gpu-1', parentNodeId: 'local', parentCwd: '/local/repo', defaultCwd: '/hub/default', normalize: identity }),
    'validation_error',
    400,
  )
  assert.equal((missingErr.details as { nodeId?: string })?.nodeId, 'gpu-1')

  // 3. Mismatched profile.nodeId & parentNodeId suppress foreign cwds -> 400.
  throwsCode(
    () => resolveSpawnTargetChain({
      requestNodeId: 'gpu-2', profileNodeId: 'gpu-1', profileCwd: '/gpu1/prof',
      parentNodeId: 'gpu-1', parentCwd: '/gpu1/parent', defaultCwd: '/hub/default',
      forkSameProfile: true, normalize: identity,
    }),
    'validation_error',
    400,
  )

  // 4-6. Compatible profileCwd, explicit 'local' fallback to defaultCwd, and explicit requestCwd cross-node.
  const okCases = [
    [
      { requestNodeId: 'gpu-2', profileNodeId: undefined, profileCwd: '/portable/ws', parentNodeId: 'local', parentCwd: '/local/parent', defaultCwd: '/hub/default', normalize: identity },
      { nodeId: 'gpu-2', sourceCwd: '/portable/ws' },
    ],
    [
      { requestNodeId: 'gpu-2', profileNodeId: 'gpu-2', profileCwd: '/gpu2/ws', parentNodeId: 'gpu-1', parentCwd: '/gpu1/parent', defaultCwd: '/hub/default', forkSameProfile: true, normalize: identity },
      { nodeId: 'gpu-2', sourceCwd: '/gpu2/ws' },
    ],
    [
      { requestNodeId: 'local', profileNodeId: 'gpu-1', profileCwd: '/gpu1/prof', parentNodeId: 'gpu-1', parentCwd: '/gpu1/parent', defaultCwd: '/hub/default', forkSameProfile: true, normalize: identity },
      { nodeId: 'local', sourceCwd: '/hub/default' },
    ],
    [
      { requestNodeId: 'gpu-2', profileNodeId: 'gpu-1', profileCwd: '/gpu1/prof', parentNodeId: 'gpu-1', parentCwd: '/gpu1/parent', requestCwd: '/gpu2/explicit', defaultCwd: '/hub/default', forkSameProfile: true, normalize: identity },
      { nodeId: 'gpu-2', sourceCwd: '/gpu2/explicit' },
    ],
  ] as const
  for (const [input, expected] of okCases) {
    assert.deepEqual(resolveSpawnTargetChain(input), expected)
  }
})

test('runNativeSpawn: dynamic nodeId override, explicit local fallback, remote missing cwd, resume+nodeId & invalid nodeId 400', async (t) => {
  const env = await useNativeSpawnEnv(t, {
    hubPlatform: 'linux',
    platforms: { 'win-build': 'win32' },
    remoteDirs: new Set(['C:\\work\\proj', 'C:\\prof-dir']),
    profiles: { assistant: {}, 'remote-win': { nodeId: 'win-build', cwd: 'C:\\prof-dir' } },
    prefix: 'helmx-spawn-cwd-',
  })

  // 1. Dynamic remote nodeId on local profile + WSL path normalization.
  env.faux.setResponses([fauxAssistantMessage('ok-remote')])
  let resolved: { nodeId?: string; effectiveCwd?: string; conversationId?: number } | undefined
  await env.run({
    parentConversationId: 1, prompt: 'run on win', nodeId: 'win-build', cwd: '/mnt/c/work/proj',
    onResolved: (info: { nodeId?: string; effectiveCwd?: string; conversationId?: number }) => { resolved = info },
  })
  assert.equal(resolved?.nodeId, 'win-build')
  assert.equal(resolved?.effectiveCwd, 'C:\\work\\proj')
  const remoteChildId = resolved!.conversationId!
  assert.deepEqual({ nodeId: env.mirrors.get(remoteChildId)?.nodeId, cwd: env.mirrors.get(remoteChildId)?.cwd }, { nodeId: 'win-build', cwd: 'C:\\work\\proj' })

  // 2. Explicit nodeId='local' overrides remote Profile and falls back to defaultCwd.
  env.faux.setResponses([fauxAssistantMessage('ok-local')])
  let resolvedLocal: { nodeId?: string; effectiveCwd?: string } | undefined
  await env.run({
    parentConversationId: 1, agentType: 'remote-win', prompt: 'force local', nodeId: 'local',
    onResolved: (info: { nodeId?: string; effectiveCwd?: string }) => { resolvedLocal = info },
  })
  assert.deepEqual(resolvedLocal && { nodeId: resolvedLocal.nodeId, effectiveCwd: resolvedLocal.effectiveCwd }, { nodeId: 'local', effectiveCwd: env.defaultCwd })

  // 3. Remote nodeId without cwd rejects 400 without creating conversation.
  const countBefore = env.mirrors.size
  await rejectsCode(env.run({ parentConversationId: 1, prompt: 'missing', nodeId: 'win-build' }), 'validation_error', 400)
  assert.equal(env.mirrors.size, countBefore)

  // 4. resume + nodeId mutually exclusive 400 with details.
  const exclErr = await rejectsCode(
    env.run({ parentConversationId: 1, prompt: 'switch', resume: String(remoteChildId), nodeId: 'local' }),
    'validation_error',
    400,
    'nodeId and resume are mutually exclusive',
  )
  assert.deepEqual(exclErr.details, { nodeId: 'local', resume: String(remoteChildId) })

  // 5. Invalid nodeIds reject 400.
  for (const bad of ['', '-bad', '../escape', 'a b', 123 as never]) {
    await rejectsCode(env.run({ parentConversationId: 1, prompt: 'bad node', nodeId: bad }), 'validation_error', 400)
  }
})

test('spawnAgent entry guard: cwd scope, invalid nodeId, resume+nodeId, cross-node and profile cwd enforcement', async () => {
  const restrictedLocal = createSpawnTargetStub({
    parent: { id: 1, cwd: '/tmp/helmx/repo', profileId: 'worker' },
    restricted: true,
    hookSentinel: true,
  })
  // Explicit outside cwd -> 403.
  await rejectsCode(restrictedLocal.spawnAgent({ parentConversationId: 1, prompt: 'x', cwd: '/etc' }), 'path_outside_workspace', 403, '/etc')
  await rejectsCode(restrictedLocal.spawnAgent({ parentConversationId: 1, prompt: 'x', cwd: '../outside' }), 'path_outside_workspace', 403)
  // Invalid nodeId & resume+nodeId -> 400 before hooks.
  await rejectsCode(restrictedLocal.spawnAgent({ parentConversationId: 1, prompt: 'x', nodeId: '../bad' }), 'validation_error', 400)
  await rejectsCode(restrictedLocal.spawnAgent({ parentConversationId: 1, prompt: 'x', resume: '2', nodeId: 'local' }), 'validation_error', 400, 'mutually exclusive')
  // Cross-node local -> remote -> 403 with node details.
  const crossLocal = await rejectsCode(restrictedLocal.spawnAgent({ parentConversationId: 1, prompt: 'x', nodeId: 'gpu-1' }), 'path_outside_workspace', 403)
  assert.deepEqual(
    { requestedNodeId: (crossLocal.details as Record<string, unknown>)?.requestedNodeId, parentNodeId: (crossLocal.details as Record<string, unknown>)?.parentNodeId },
    { requestedNodeId: 'gpu-1', parentNodeId: 'local' },
  )
  // Allowed inside / absent / same-node pass through to past-guard.
  for (const req of [
    { parentConversationId: 1, prompt: 'x', cwd: '/tmp/helmx/repo/sub' },
    { parentConversationId: 1, prompt: 'x', cwd: '/tmp/helmx/repo' },
    { parentConversationId: 1, prompt: 'x', cwd: '.' },
    { parentConversationId: 1, prompt: 'x' },
    { parentConversationId: 1, prompt: 'x', nodeId: 'local' },
  ]) {
    await assert.rejects(restrictedLocal.spawnAgent(req), /past-guard/)
  }

  // Unrestricted parent allows outside cwd and cross-node.
  const unrestricted = createSpawnTargetStub({
    parent: { id: 1, cwd: '/tmp/helmx/repo', profileId: 'worker' },
    restricted: false,
    hookSentinel: true,
  })
  await assert.rejects(unrestricted.spawnAgent({ parentConversationId: 1, prompt: 'x', cwd: '/etc' }), /past-guard/)
  await assert.rejects(unrestricted.spawnAgent({ parentConversationId: 1, prompt: 'x', nodeId: 'gpu-1' }), /past-guard/)

  // Remote restricted parent rejects remote -> local escape, allows same-node.
  const restrictedRemote = createSpawnTargetStub({
    parent: { id: 1, cwd: '/srv/repo', nodeId: 'gpu-1', profileId: 'worker' },
    restricted: true,
    hookSentinel: true,
  })
  const crossRemote = await rejectsCode(restrictedRemote.spawnAgent({ parentConversationId: 1, prompt: 'x', nodeId: 'local' }), 'path_outside_workspace', 403)
  assert.deepEqual(
    { requestedNodeId: (crossRemote.details as Record<string, unknown>)?.requestedNodeId, parentNodeId: (crossRemote.details as Record<string, unknown>)?.parentNodeId },
    { requestedNodeId: 'local', parentNodeId: 'gpu-1' },
  )
  await assert.rejects(restrictedRemote.spawnAgent({ parentConversationId: 1, prompt: 'x', nodeId: 'gpu-1' }), /past-guard/)

  // Profile nodeId and same-node out-of-cwd profile.cwd enforcement at spawnAgent entry.
  const restrictedProfiles = createSpawnTargetStub({
    parent: { id: 1, cwd: '/tmp/helmx/repo', nodeId: 'local', profileId: 'worker' },
    restricted: true,
    hookSentinel: true,
    profiles: {
      worker: { nodeId: 'local', cwd: '/tmp/helmx/other-root' },
      'remote-gpu': { nodeId: 'gpu-1', cwd: '/srv/gpu' },
      'local-prof': { nodeId: 'local', cwd: '/tmp/helmx/repo' },
      'local-sub': { nodeId: 'local', cwd: '/tmp/helmx/repo/sub' },
      'local-outside': { nodeId: 'local', cwd: '/tmp/helmx/outside' },
    },
  })
  await rejectsCode(restrictedProfiles.spawnAgent({ parentConversationId: 1, prompt: 'x', agentType: 'remote-gpu' }), 'path_outside_workspace', 403)
  for (const req of [
    { parentConversationId: 1, prompt: 'x', agentType: 'local-outside' },
    { parentConversationId: 1, prompt: 'x', agentType: 'local-outside', nodeId: 'local' },
  ]) {
    const err = await rejectsCode(restrictedProfiles.spawnAgent(req), 'path_outside_workspace', 403)
    assert.equal((err.details as { profileCwd?: string })?.profileCwd, '/tmp/helmx/outside')
  }
  for (const req of [
    { parentConversationId: 1, prompt: 'x', agentType: 'local-prof' },
    { parentConversationId: 1, prompt: 'x', agentType: 'local-sub' },
    { parentConversationId: 1, prompt: 'x', agentType: 'remote-gpu', nodeId: 'local' },
  ]) {
    await assert.rejects(restrictedProfiles.spawnAgent(req), /past-guard/)
  }
  // Same-profile fork inherits parent.cwd rather than profile.cwd (never throws path_outside_workspace).
  await assert.rejects(
    restrictedProfiles.spawnAgent({ parentConversationId: 1, prompt: 'x', fork: true }),
    (e: unknown) => !(e instanceof Error && 'code' in e && (e as { code?: string }).code === 'path_outside_workspace'),
  )
})

test('resolveSpawnTarget: validates requestNodeId and enforces restrictToCwd across local, remote, profile, and win32', async () => {
  const restricted = createSpawnTargetStub({
    platforms: { 'gpu-1': 'linux', 'win-build': 'win32' },
    hubPlatform: 'linux',
    parent: { cwd: '/tmp/helmx/repo', nodeId: 'local', profileId: 'assistant' },
    profiles: {
      assistant: { nodeId: 'local', cwd: '/tmp/helmx/other-root' },
      'remote-prof': { nodeId: 'gpu-1', cwd: '/srv/work' },
      'outside-local': { nodeId: 'local', cwd: '/tmp/helmx/outside' },
    },
    restricted: true,
    fallbackMissingProfileToEmpty: true,
  })

  await rejectsCode(restricted.resolve({ parentConversationId: 1, requestNodeId: 'bad/node' }), 'validation_error', 400)
  for (const denied of [
    { parentConversationId: 1, requestNodeId: 'gpu-1' },
    { parentConversationId: 1, profileId: 'remote-prof' },
    { parentConversationId: 1, requestNodeId: 'local', requestCwd: '/etc' },
    { parentConversationId: 1, requestCwd: '../outside' },
  ]) {
    await rejectsCode(restricted.resolve(denied), 'path_outside_workspace', 403)
  }
  const profOutErr = await rejectsCode(restricted.resolve({ parentConversationId: 1, profileId: 'outside-local' }), 'path_outside_workspace', 403)
  assert.equal((profOutErr.details as { profileCwd?: string })?.profileCwd, '/tmp/helmx/outside')

  // ignoreParentCwdScope, same-profile fork, and inside subdir all succeed.
  assert.deepEqual(
    await restricted.resolve({ parentConversationId: 1, profileId: 'outside-local', ignoreParentCwdScope: true }),
    { nodeId: 'local', sourceCwd: '/tmp/helmx/outside', parentCwd: '/tmp/helmx/repo' },
  )
  assert.deepEqual(
    await restricted.resolve({ parentConversationId: 1, profileId: 'remote-prof', ignoreParentCwdScope: true }),
    { nodeId: 'gpu-1', sourceCwd: '/srv/work', parentCwd: '/tmp/helmx/repo' },
  )
  assert.deepEqual(
    await restricted.resolve({ parentConversationId: 1, fork: true }),
    { nodeId: 'local', sourceCwd: '/tmp/helmx/repo', parentCwd: '/tmp/helmx/repo' },
  )
  assert.deepEqual(
    await restricted.resolve({ parentConversationId: 1, requestNodeId: 'local', requestCwd: '/tmp/helmx/repo/sub' }),
    { nodeId: 'local', sourceCwd: '/tmp/helmx/repo/sub', parentCwd: '/tmp/helmx/repo' },
  )

  // Win32 WSL escape rejects 403; inside normalizes.
  const restrictedWin = createSpawnTargetStub({
    platforms: { 'win-build': 'win32' },
    parent: { cwd: 'C:\\repo', nodeId: 'win-build', profileId: 'assistant' },
    restricted: true,
    fallbackMissingProfileToEmpty: true,
  })
  await rejectsCode(restrictedWin.resolve({ parentConversationId: 1, requestCwd: '/mnt/c/outside' }), 'path_outside_workspace', 403)
  assert.deepEqual(
    await restrictedWin.resolve({ parentConversationId: 1, requestCwd: '/mnt/c/repo/sub' }),
    { nodeId: 'win-build', sourceCwd: 'C:\\repo\\sub', parentCwd: 'C:\\repo' },
  )

  // Unrestricted parent allows explicit 'local' override with fork: true -> defaultCwd.
  const unrestricted = createSpawnTargetStub({
    platforms: { 'gpu-1': 'linux' },
    hubPlatform: 'linux',
    parent: { cwd: '/srv/parent', nodeId: 'gpu-1', profileId: 'remote-prof' },
    profiles: { 'remote-prof': { nodeId: 'gpu-1', cwd: '/srv/prof' } },
    restricted: false,
    fallbackMissingProfileToEmpty: true,
  })
  assert.deepEqual(
    await unrestricted.resolve({ parentConversationId: 1, requestNodeId: 'local', fork: true }),
    { nodeId: 'local', sourceCwd: '/tmp/helmx-fallback', parentCwd: '/srv/parent' },
  )
})

test('runNativeSpawn: validates target (nodeId, cwd) directory existence before child creation (missing/file/symlink/remote/permission)', async (t) => {
  // 1. Local path through execution port: missing/file/link-to-file -> 400 cwd_not_found + Hub/Docker hint; symlink-to-dir passes.
  const localEnv = await useNativeSpawnEnv(t, { hubPlatform: 'linux', prefix: 'helmx-spawn-cwd-' })
  const realDir = join(localEnv.dataDir, 'real-ws')
  const linkDir = join(localEnv.dataDir, 'link-ws')
  const filePath = join(localEnv.dataDir, 'not-a-dir.txt')
  const linkFile = join(localEnv.dataDir, 'link-file')
  const missingDir = join(localEnv.dataDir, 'missing-ws')
  mkdirSync(realDir, { recursive: true })
  writeFileSync(filePath, 'hello')
  symlinkSync(realDir, linkDir)
  symlinkSync(filePath, linkFile)

  for (const badCwd of [missingDir, filePath, linkFile]) {
    const err = await rejectsCode(
      localEnv.run({ parentConversationId: 1, prompt: 'nope', cwd: badCwd }),
      'cwd_not_found',
      400,
      '"local" refers to the Hub process host (not the Docker host if Hub runs in a container)',
    )
    assert.deepEqual(err.details, { nodeId: 'local', cwd: badCwd })
  }
  assert.equal(localEnv.mirrors.size, 0)
  localEnv.faux.setResponses([fauxAssistantMessage('symlink-ok')])
  assert.equal(await localEnv.run({ parentConversationId: 1, prompt: 'ok', cwd: linkDir }), 'symlink-ok')

  // 2. Remote envFabric.envFor: symlink resolves via canonicalPath, missing -> 400 cwd_not_found, denied -> 403 permission_denied.
  const remoteEnv = await useNativeSpawnEnv(t, {
    hubPlatform: 'linux',
    platforms: { 'gpu-1': 'linux' },
    prefix: 'helmx-spawn-cwd-',
    envFor: () => ({
      fileInfo: async (p: string) =>
        p === '/srv/link' ? { ok: true, value: { kind: 'symlink' } }
        : p === '/srv/real' ? { ok: true, value: { kind: 'directory' } }
        : p === '/srv/denied' ? { ok: false, error: { code: 'permission_denied', message: 'EACCES' } }
        : { ok: false, error: { code: 'not_found', message: 'ENOENT' } },
      canonicalPath: async (p: string) =>
        p === '/srv/link' ? { ok: true, value: '/srv/real' } : { ok: false, error: { code: 'not_found', message: 'ENOENT' } },
    }),
  })
  remoteEnv.faux.setResponses([fauxAssistantMessage('remote-link-ok')])
  assert.equal(await remoteEnv.run({ parentConversationId: 1, prompt: 'ok', nodeId: 'gpu-1', cwd: '/srv/link' }), 'remote-link-ok')
  const countAfterOk = remoteEnv.mirrors.size

  const missingRemote = await rejectsCode(
    remoteEnv.run({ parentConversationId: 1, prompt: 'missing', nodeId: 'gpu-1', cwd: '/srv/missing' }),
    'cwd_not_found',
    400,
  )
  assert.deepEqual(missingRemote.details, { nodeId: 'gpu-1', cwd: '/srv/missing' })
  await rejectsCode(remoteEnv.run({ parentConversationId: 1, prompt: 'denied', nodeId: 'gpu-1', cwd: '/srv/denied' }), 'permission_denied', 403)
  assert.equal(remoteEnv.mirrors.size, countAfterOk)
})
