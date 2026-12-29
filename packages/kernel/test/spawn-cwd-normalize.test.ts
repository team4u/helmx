/**
 * Native subagent cwd normalization (`runNativeSpawn`), `resolveSpawnTarget`, `resolveSpawnTargetChain`,
 * and `spawnAgent` `Profile.restrictToCwd` + target-directory existence validation contracts.
 */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { resolveSpawnTargetChain } from '../src/runtime/spawn-target.js'
import { createSpawnTargetStub, useNativeSpawnEnv } from './helpers/spawn-fixture.js'

test('fresh spawn: local canonical, remote win32 WSL, unmappable POSIX reject, unknown passthrough, relative reject', async (t) => {
  // 1. Local platform canonicalizes across SDK create, mirror, and onResolved.
  const localEnv = await useNativeSpawnEnv(t, { hubPlatform: process.platform, prefix: 'helmx-spawn-cwd-' })
  const wtRoot = join(localEnv.defaultCwd, 'wt/a/c')
  mkdirSync(wtRoot, { recursive: true })
  localEnv.faux.setResponses([fauxAssistantMessage('ok')])
  const resolved = await localEnv.resolve({ prompt: 'dry', cwd: `${localEnv.defaultCwd}/wt/a/./b/../c` })
  assert.equal(resolved.effectiveCwd, wtRoot)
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
    remoteDirs: new Set(['C:\\repo\\helmx']),
    prefix: 'helmx-spawn-cwd-',
  })
  winEnv.faux.setResponses([fauxAssistantMessage('ok')])
  const winResolved = await winEnv.resolve({ prompt: 'dry', nodeId: 'win-build', cwd: '/mnt/c/repo/helmx' })
  assert.deepEqual({ nodeId: winResolved.nodeId, effectiveCwd: winResolved.effectiveCwd }, { nodeId: 'win-build', effectiveCwd: 'C:\\repo\\helmx' })
  const winMirror = [...winEnv.mirrors.values()].at(-1)!
  assert.deepEqual({ cwd: winMirror.cwd, nodeId: winMirror.nodeId }, { cwd: 'C:\\repo\\helmx', nodeId: 'win-build' })

  const winCountBefore = winEnv.mirrors.size
  await rejectsCode(winEnv.run({ parentConversationId: 1, prompt: 'dry', nodeId: 'win-build', cwd: '/home/build' }), 'unmappable_posix_root')
  assert.equal(winEnv.mirrors.size, winCountBefore)

  // 4. Unknown remote platform passes cwd through verbatim.
  const unkEnv = await useNativeSpawnEnv(t, {
    remoteDirs: new Set(['/home/build']),
    prefix: 'helmx-spawn-cwd-',
  })
  unkEnv.faux.setResponses([fauxAssistantMessage('ok')])
  await unkEnv.run({ parentConversationId: 1, prompt: 'dry', nodeId: 'mystery-node', cwd: '/home/build' })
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
  })
  assert.equal((await unknown.resolve({ parentConversationId: 1 })).sourceCwd, '/home/keep')

  const local = createSpawnTargetStub({
    platforms: {},
    hubPlatform: 'linux',
    parent: {},
  })
  assert.equal((await local.resolve({ parentConversationId: 1, requestCwd: '/tmp/x/./y/../z' })).sourceCwd, '/tmp/x/z')
})

test('resolveSpawnTargetChain: requestNodeId precedence and cross-node cwd isolation', () => {
  const base = { defaultCwd: '/hub/default', normalize: (cwd: string) => cwd }
  const localParent = { ...base, parentNodeId: 'local', parentCwd: '/local/parent' }
  const remoteFork = { ...base, parentNodeId: 'gpu-1', parentCwd: '/gpu1/parent' }
  assert.deepEqual(resolveSpawnTargetChain(remoteFork), { nodeId: 'gpu-1', sourceCwd: '/gpu1/parent' })
  for (const [parent, requestNodeId] of [[localParent, 'gpu-1'], [remoteFork, 'gpu-2']] as const) {
    const err = throwsCode(() => resolveSpawnTargetChain({ ...parent, requestNodeId }), 'validation_error', 400)
    assert.equal((err.details as { nodeId?: string })?.nodeId, requestNodeId)
  }
  for (const [input, nodeId, sourceCwd] of [
    [localParent, 'local', '/local/parent'],
    [remoteFork, 'gpu-1', '/gpu1/parent'],
    [remoteFork, 'local', '/hub/default'],
    [{ ...remoteFork, requestCwd: '/gpu2/explicit' }, 'gpu-2', '/gpu2/explicit'],
  ] as const) {
    assert.deepEqual(resolveSpawnTargetChain({ ...input, requestNodeId: nodeId }), { nodeId, sourceCwd })
  }
})

test('runNativeSpawn: dynamic nodeId override, explicit local fallback, remote missing cwd, resume+nodeId & invalid nodeId 400', async (t) => {
  const env = await useNativeSpawnEnv(t, {
    hubPlatform: 'linux',
    platforms: { 'win-build': 'win32' },
    remoteDirs: new Set(['C:\\work\\proj']),
    prefix: 'helmx-spawn-cwd-',
  })

  // 1. Explicit remote node + WSL path normalization.
  env.faux.setResponses([fauxAssistantMessage('ok-remote')])
  const resolved = await env.resolve({ prompt: 'run on win', nodeId: 'win-build', cwd: '/mnt/c/work/proj' })
  assert.equal(resolved.nodeId, 'win-build')
  assert.equal(resolved.effectiveCwd, 'C:\\work\\proj')
  const remoteChildId = resolved.conversationId!
  assert.deepEqual({ nodeId: env.mirrors.get(remoteChildId)?.nodeId, cwd: env.mirrors.get(remoteChildId)?.cwd }, { nodeId: 'win-build', cwd: 'C:\\work\\proj' })

  // 2. Explicit local target uses the host default when the parent is remote.
  env.faux.setResponses([fauxAssistantMessage('ok-local')])
  await env.run({ parentConversationId: remoteChildId, prompt: 'force local', nodeId: 'local' })
  const localChild = [...env.mirrors.values()].at(-1)!
  assert.deepEqual([localChild.nodeId, localChild.cwd], ['local', env.defaultCwd])

  // 3. Remote nodeId without cwd rejects 400 without creating conversation.
  const countBefore = env.mirrors.size
  await rejectsCode(env.run({ parentConversationId: remoteChildId, prompt: 'missing', nodeId: 'another-remote' }), 'validation_error', 400)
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

test('spawnAgent entry guard: cwd scope, invalid nodeId, resume+nodeId and cross-node requests', async () => {
  const local = { id: 1, cwd: '/tmp/helmx/repo', profileId: 'worker' }
  const remote = { id: 1, cwd: '/srv/repo', nodeId: 'gpu-1', profileId: 'worker' }
  const request = { parentConversationId: 1, prompt: 'x' }
  const restrictedLocal = createSpawnTargetStub({ parent: local, restricted: true, hookSentinel: true })
  const restrictedRemote = createSpawnTargetStub({ parent: remote, restricted: true, hookSentinel: true })
  for (const [env, parentNodeId, requestedNodeId] of [
    [restrictedLocal, 'local', 'gpu-1'], [restrictedRemote, 'gpu-1', 'local'],
  ] as const) {
    const err = await rejectsCode(env.spawnAgent({ ...request, nodeId: requestedNodeId }), 'path_outside_workspace', 403)
    const details = err.details as Record<string, unknown>
    assert.deepEqual([details.requestedNodeId, details.parentNodeId], [requestedNodeId, parentNodeId])
    await assert.rejects(env.spawnAgent({ ...request, nodeId: parentNodeId }), /past-guard/)
  }
  for (const [fields, code, status, hint] of [
    [{ cwd: '/etc' }, 'path_outside_workspace', 403, '/etc'],
    [{ cwd: '../outside' }, 'path_outside_workspace', 403],
    [{ nodeId: '../bad' }, 'validation_error', 400],
    [{ resume: '2', nodeId: 'local' }, 'validation_error', 400, 'mutually exclusive'],
  ] as const) await rejectsCode(restrictedLocal.spawnAgent({ ...request, ...fields }), code, status, hint)
  for (const fields of [{ cwd: '/tmp/helmx/repo/sub' }, { cwd: '/tmp/helmx/repo' }, { cwd: '.' }, {}]) {
    await assert.rejects(restrictedLocal.spawnAgent({ ...request, ...fields }), /past-guard/)
  }
  const unrestricted = createSpawnTargetStub({ parent: local, restricted: false, hookSentinel: true })
  for (const fields of [{ cwd: '/etc' }, { nodeId: 'gpu-1' }]) {
    await assert.rejects(unrestricted.spawnAgent({ ...request, ...fields }), /past-guard/)
  }

  await assert.rejects(restrictedLocal.spawnAgent({ ...request, agentType: 'reviewer' }), /past-guard/)
  assert.deepEqual(restrictedLocal.readProfileCalls, [])
})

test('resolveSpawnTarget: validates requestNodeId and enforces restrictToCwd across local, remote, profile, and win32', async () => {
  const restricted = createSpawnTargetStub({
    platforms: { 'gpu-1': 'linux', 'win-build': 'win32' },
    hubPlatform: 'linux',
    parent: { cwd: '/tmp/helmx/repo', nodeId: 'local', profileId: 'assistant' },
    profiles: { assistant: {}, reviewer: {} },
    restricted: true,
  })

  await rejectsCode(restricted.resolve({ parentConversationId: 1, requestNodeId: 'bad/node' }), 'validation_error', 400)
  for (const denied of [
    { parentConversationId: 1, requestNodeId: 'gpu-1' },
    { parentConversationId: 1, topLevel: true },
    { parentConversationId: 1, profileId: 'reviewer', requestCwd: '/etc' },
    { parentConversationId: 1, requestNodeId: 'local', requestCwd: '/etc' },
    { parentConversationId: 1, requestCwd: '../outside' },
  ]) {
    await rejectsCode(restricted.resolve(denied), 'path_outside_workspace', 403)
  }

  for (const [fields, nodeId, sourceCwd] of [
    [{ requestCwd: '/tmp/helmx/outside', ignoreParentCwdScope: true }, 'local', '/tmp/helmx/outside'],
    [{ requestNodeId: 'gpu-1', requestCwd: '/srv/work', ignoreParentCwdScope: true }, 'gpu-1', '/srv/work'],
    [{ profileId: 'reviewer', fork: true }, 'local', '/tmp/helmx/repo'],
    [{ fork: true }, 'local', '/tmp/helmx/repo'],
    [{ requestNodeId: 'local', requestCwd: '/tmp/helmx/repo/sub' }, 'local', '/tmp/helmx/repo/sub'],
  ] as const) {
    const target = await restricted.resolve({ parentConversationId: 1, ...fields })
    assert.deepEqual(target, { nodeId, sourceCwd, parentCwd: '/tmp/helmx/repo' })
  }

  // Win32 WSL escape rejects 403; inside normalizes.
  const restrictedWin = createSpawnTargetStub({
    platforms: { 'win-build': 'win32' },
    parent: { cwd: 'C:\\repo', nodeId: 'win-build', profileId: 'assistant' },
    restricted: true,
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
    profiles: { 'remote-prof': {}, assistant: {} },
    defaultCwd: '/system',
    restricted: false,
  })
  assert.deepEqual(await unrestricted.resolve({ parentConversationId: 1, topLevel: true }), {
    nodeId: 'local', sourceCwd: '/system', parentCwd: '/srv/parent',
  })
  await rejectsCode(unrestricted.resolve({ parentConversationId: 1, topLevel: true, requestNodeId: 'gpu-1' }), 'validation_error', 400)
  assert.deepEqual(
    await unrestricted.resolve({ parentConversationId: 1, requestNodeId: 'local', fork: true }),
    { nodeId: 'local', sourceCwd: '/system', parentCwd: '/srv/parent' },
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
