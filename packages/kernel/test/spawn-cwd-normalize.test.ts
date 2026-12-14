/**
 * Native subagent cwd normalization (runNativeSpawn) and resolveSpawnTarget (authoritative kernel resolver
 * for workflow worktree source directories):
 * - Fresh spawn: cwd chain (request > profile > parent > Hub default) result is normalized uniformly for target node
 *   platform across SDK createConversation / child conversation mirror / onResolved / before gate;
 * - Remote node platform relies solely on TrustedNodePlatformSource (NodeRegistry registered fact injection):
 *   win32 target converts WSL/mixed separators deterministically; unmappable POSIX cwd fails explicitly without
 *   creating a child conversation (or mirror); unknown platform passes through unchanged;
 * - Resume: strictly preserves existing conversation cwd by default (semantics unchanged); explicit cwd routes through
 *   updateConversation port (same normalization chain as ConversationService);
 * - resolveSpawnTarget: normalizes sourceCwd per final node platform (entry point for builtin:workflow
 *   isolated worktree source dirs); returns parentCwd verbatim (raw parent conversation mirror state).
 *
 * Uses real SDK Harness (MemoryStorage + faux provider); host ports use in-process Maps
 * for mirrors (matching spawn-ask). envFabric uses a structural stub only to supply registry platform
 * facts (per TrustedPlatformHost in target-cwd), never mocking normalization itself.
 */
import type { ExecutionTargetPort } from '@helmx/kernel'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { Harness, createRegistry } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { HelmxError } from '@helmx/protocol'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { runNativeSpawn, type NativeSpawnDeps } from '../src/runtime/spawn.js'
import { RuntimeAgentSpawn } from '../src/runtime/runtime-agent-spawn.js'
import { resolveSpawnTargetChain, resolveSpawnTargetNodeId } from '../src/runtime/spawn-target.js'
import type { TrustedPlatformHost } from '../src/runtime/target-cwd.js'
import { ArtifactService, SecretStash } from '../src/services/index.js'
import { cleanupDir, makeFauxModels, makeTempDir } from './helpers.js'

type FauxHandle = ReturnType<typeof makeFauxModels>['faux']

interface SpawnEnv {
  harness: Harness
  deps: NativeSpawnDeps
  faux: FauxHandle
  defaultCwd: string
  dataDir: string
  mirrors: Map<number, { profileId: string; cwd: string; nodeId?: string; model: string }>
  updates: Array<{ id: number; patch: Record<string, unknown> }>
  close(): Promise<void>
}

/** Builds a platform-fact stub: remote platform comes from the port's `nodePlatformOf`; local can inject the Hub platform fact and an optional envFor probe. */
function platformHostOf(
  platforms: Record<string, string>,
  hubPlatform?: string,
  envFor?: (nodeId: string, cwd: string) => unknown,
): TrustedPlatformHost & { envFor?: (nodeId: string, cwd: string) => unknown; isOnline(nodeId: string): boolean } {
  return {
    nodePlatformOf: (nodeId: string): string | undefined => platforms[nodeId],
    hubPlatform: () => hubPlatform,
    // Online facts: local always online; remote only when the test models a reachable node (explicit envFor/remote dirs).
    isOnline: (nodeId: string) => nodeId === 'local' || (envFor !== undefined && nodeId !== 'unreachable'),
    ...(envFor !== undefined ? { envFor } : {}),
  }
}

async function openSpawnEnv(options: {
  platforms?: Record<string, string>
  hubPlatform?: string
  profiles?: Record<string, { cwd?: string; nodeId?: string }>
  remoteDirs?: ReadonlySet<string>
  envFor?: (nodeId: string, cwd: string) => unknown
} = {}): Promise<SpawnEnv> {
  const { models, faux } = makeFauxModels()
  const storage = new MemoryStorage()
  const registry = createRegistry()
  const harness = await Harness.open(storage, { models: () => models, registry }, BACKGROUND_CONTEXT)

  const stash = new SecretStash()
  const parents = new Map<number, number>()
  const profiles = new Map<string, { cwd?: string; nodeId?: string }>(
    Object.entries(options.profiles ?? { assistant: {} }),
  )
  const mirrors = new Map<number, { profileId: string; cwd: string; nodeId?: string; model: string }>()
  const updates: Array<{ id: number; patch: Record<string, unknown> }> = []
  const lastTexts = new Map<number, string>()
  const observers = new Map<number, () => void>()
  const dataDir = await makeTempDir('helmx-spawn-cwd-')
  const defaultCwd = join(dataDir, 'default-cwd')
  mkdirSync(defaultCwd, { recursive: true })

  // The execution port is always injected (production contract): local verification runs on the real in-process
  // env; remote directories come from the explicit stub, and a remote target without any substrate is offline
  // (explicit `node_offline`, never a local `fs.stat` fallback).
  const envFor =
    options.envFor ??
    ((nodeId: string, cwd: string) => {
      if (nodeId === 'local') return new NodeExecutionEnv({ cwd })
      if (options.remoteDirs !== undefined) {
        return {
          fileInfo: async (path: string) =>
            options.remoteDirs!.has(path)
              ? { ok: true as const, value: { kind: 'directory' } }
              : { ok: false as const, error: { code: 'not_found', message: `ENOENT: ${path}` } },
        }
      }
      throw new HelmxError('node_offline', `node ${nodeId} is offline; cannot verify spawn target directory`, 409, { nodeId })
    })

  const deps: NativeSpawnDeps = {
    dataDir,
    defaultCwd,
    hubUrl: 'http://127.0.0.1:3200',
    redact: (t) => stash.redact(t),
    artifacts: new ArtifactService(dataDir, { get: () => undefined, list: () => [], put: () => {}, deleteByConversation: () => {} } as never),
    // Construct platform fact stub (remote registry; local injects Hub platform explicitly).
    envFabric: platformHostOf(options.platforms ?? {}, options.hubPlatform, envFor) as unknown as ExecutionTargetPort,
    harness,
    getLastAssistantText: (id) => lastTexts.get(id),
    resolveModel: () => ({ provider: 'faux', modelId: 'faux-1' }),
    agentSessions: new Map(),
    structuredOutputSessions: new Map(),
    registerChildConversation: async ({ childId, parentId, profileId, childCwd, nodeId }) => {
      parents.set(childId, parentId)
      mirrors.set(childId, { profileId, cwd: childCwd, ...(nodeId !== undefined ? { nodeId } : {}), model: 'faux/faux-1' })
      const conv = await harness.conversation(childId as never, BACKGROUND_CONTEXT)
      if (!conv) return
      const observer = {
        advance: (call: { kind: string; value: { entries: Array<{ kind: string; id: number; model?: ReadonlyArray<{ content?: ReadonlyArray<{ type: string; text?: string }> }> }> } }) => {
          if (call.kind !== 'value') return
          const view = call.value
          for (let i = view.entries.length - 1; i >= 0; i -= 1) {
            const entry = view.entries[i]!
            if (entry.kind !== 'pi.assistant') continue
            const text = (entry.model?.[0]?.content ?? [])
              .filter((b) => b.type === 'text' && typeof b.text === 'string')
              .map((b) => b.text as string)
              .join('\n')
            if (text !== '') {
              lastTexts.set(childId, text)
              break
            }
          }
        },
        end: () => {},
      }
      const observation = await harness.observeConversation(childId as never, observer as never, BACKGROUND_CONTEXT)
      observers.set(childId, () => observation.detach())
    },
    resolveProfile: async (profileId) => {
      if (!profiles.has(profileId)) return undefined
      const p = profiles.get(profileId)!
      return { cwd: p.cwd, nodeId: p.nodeId }
    },
    getParentOfConversation: (childId) => parents.get(childId),
    getModelOverride: () => undefined,
    getConversation: (childId) => {
      const m = mirrors.get(childId)
      if (!m) return undefined
      return {
        id: childId,
        title: `subagent ${childId}`,
        profileId: m.profileId,
        tags: [],
        cwd: m.cwd,
        model: m.model,
        thinkingLevel: '',
        status: 'idle' as never,
        stateChangeSeq: 1,
        completionSeq: 0,
        unread: false,
        pinned: false,
        pendingAskCount: 0,
        createdAt: 1,
        updatedAt: 1,
        ...(m.nodeId !== undefined ? { nodeId: m.nodeId } : {}),
      }
    },
    updateConversation: async (childId, patch) => {
      updates.push({ id: childId, patch: patch as Record<string, unknown> })
      const m = mirrors.get(childId)
      if (!m) throw new HelmxError('not_found', `conversation not found: ${childId}`, 404)
      if (patch.cwd !== undefined) m.cwd = patch.cwd
      if (patch.profileId !== undefined) m.profileId = patch.profileId
      const conv = await harness.conversation(childId as never, BACKGROUND_CONTEXT)
      if (!conv) throw new HelmxError('not_found', `child conversation not found: ${childId}`, 404)
      if (patch.cwd !== undefined) await conv.configure({ cwd: patch.cwd } as never, BACKGROUND_CONTEXT)
      return deps.getConversation(childId)!
    },
    installChildExtension: (extension) => {
      registry.install(extension)
    },
  }
  return {
    harness,
    deps,
    faux,
    defaultCwd,
    dataDir,
    mirrors,
    updates,
    async close() {
      for (const detach of observers.values()) detach()
      await harness.close(BACKGROUND_CONTEXT)
      await storage.close(BACKGROUND_CONTEXT)
      await cleanupDir(dataDir)
    },
  }
}

test('fresh spawn: cwd is normalized identically across SDK create, mirror, and onResolved (local platform)', async () => {
  const env = await openSpawnEnv({ hubPlatform: process.platform })
  try {
    const wtRoot = join(env.defaultCwd, 'wt/a/c')
    mkdirSync(wtRoot, { recursive: true })
    env.faux.setResponses([fauxAssistantMessage('ok')])
    let resolved: { effectiveCwd?: string } | undefined
    await runNativeSpawn(env.deps, {
      parentConversationId: 1,
      prompt: 'dry',
      cwd: `${env.defaultCwd}/wt/a/./b/../c`,
      onResolved: (info: unknown) => {
        resolved = info as { effectiveCwd?: string }
      },
    } as never)
    assert.equal(resolved?.effectiveCwd, wtRoot, 'onResolved returns canonical cwd normalized by the local Hub platform')
    const mirror = [...env.mirrors.values()].at(-1)!
    assert.equal(mirror.cwd, wtRoot, 'child conversation mirror stores canonical cwd')
  } finally {
    await env.close()
  }
})

test('fresh spawn: remote win32 node (registered platform injected) -- deterministic WSL path conversion', async () => {
  const env = await openSpawnEnv({
    platforms: { 'win-build': 'win32' },
    profiles: { assistant: { nodeId: 'win-build' } },
    remoteDirs: new Set(['C:\\repo\\helmx']),
  })
  try {
    env.faux.setResponses([fauxAssistantMessage('ok')])
    let resolved: { nodeId?: string; effectiveCwd?: string } | undefined
    await runNativeSpawn(env.deps, {
      parentConversationId: 1,
      prompt: 'dry',
      cwd: '/mnt/c/repo/helmx',
      onResolved: (info: unknown) => {
        resolved = info as { nodeId?: string; effectiveCwd?: string }
      },
    } as never)
    assert.equal(resolved?.nodeId, 'win-build')
    assert.equal(resolved?.effectiveCwd, 'C:\\repo\\helmx')
    const mirror = [...env.mirrors.values()].at(-1)!
    assert.equal(mirror.cwd, 'C:\\repo\\helmx', 'mirror stores Windows canonical path')
    assert.equal(mirror.nodeId, 'win-build')
  } finally {
    await env.close()
  }
})

test('fresh spawn: unmappable POSIX cwd on remote win32 node fails explicitly without creating child conversation', async () => {
  const env = await openSpawnEnv({ platforms: { 'win-build': 'win32' }, profiles: { assistant: { nodeId: 'win-build' } } })
  try {
    await assert.rejects(
      runNativeSpawn(env.deps, { parentConversationId: 1, prompt: 'dry', cwd: '/home/build' } as never),
      (e: unknown) => e instanceof HelmxError && e.code === 'unmappable_posix_root',
    )
    assert.equal(env.mirrors.size, 0, 'unmappable POSIX cwd does not create child conversation mirror')
  } finally {
    await env.close()
  }
})

test('fresh spawn: remote node with unknown platform -- passes cwd through unmodified (never guesses platform)', async () => {
  const env = await openSpawnEnv({
    profiles: { assistant: { nodeId: 'mystery-node' } },
    remoteDirs: new Set(['/home/build']),
  })
  try {
    env.faux.setResponses([fauxAssistantMessage('ok')])
    await runNativeSpawn(env.deps, { parentConversationId: 1, prompt: 'dry', cwd: '/home/build' } as never)
    const mirror = [...env.mirrors.values()].at(-1)!
    assert.equal(mirror.cwd, '/home/build', 'unknown platform keeps cwd verbatim')
  } finally {
    await env.close()
  }
})

test('fresh spawn: relative cwd rejects (preserves existing absolute path contract)', async () => {
  const env = await openSpawnEnv()
  try {
    for (const bad of ['relative/ws', 'C:relative']) {
      await assert.rejects(
        runNativeSpawn(env.deps, { parentConversationId: 1, prompt: 'dry', cwd: bad } as never),
        (e: unknown) => e instanceof HelmxError && e.code === 'validation_error',
        `'${bad}' must reject`,
      )
    }
    assert.equal(env.mirrors.size, 0)
  } finally {
    await env.close()
  }
})

test('resume: preserves original conversation cwd by default (no recompute, no update)', async () => {
  // Inject POSIX Hub platform: /tmp default cwd at end of fallback chain cannot map on win32 hosts,
  // and this case asserts resume semantics rather than cross-platform normalization.
  const env = await openSpawnEnv({ hubPlatform: 'linux' })
  try {
    env.faux.setResponses([fauxAssistantMessage('first'), fauxAssistantMessage('second')])
    const first = await runNativeSpawn(env.deps, { parentConversationId: 1, prompt: 'first round' } as never)
    assert.equal(first, 'first')
    const childId = [...env.mirrors.keys()].at(-1)!
    env.updates.length = 0
    const second = await runNativeSpawn(env.deps, { parentConversationId: 1, prompt: 'resume', resume: String(childId) } as never)
    assert.equal(second, 'second')
    assert.equal(env.updates.length, 0, 'default resume triggers no config update (cwd semantics unchanged)')
    assert.equal(env.mirrors.get(childId)!.cwd, env.defaultCwd, 'default keeps original conversation cwd')
  } finally {
    await env.close()
  }
})

test('resume: explicit cwd is passed through updateConversation port (normalized identically at service layer)', async () => {
  const env = await openSpawnEnv({ hubPlatform: 'linux' })
  try {
    env.faux.setResponses([fauxAssistantMessage('first'), fauxAssistantMessage('second')])
    await runNativeSpawn(env.deps, { parentConversationId: 1, prompt: 'first round' } as never)
    const childId = [...env.mirrors.keys()].at(-1)!
    const second = await runNativeSpawn(env.deps, {
      parentConversationId: 1,
      prompt: 'resume',
      resume: String(childId),
      cwd: '/tmp/helmx/moved/dir',
    } as never)
    assert.equal(second, 'second')
    const update = env.updates.at(-1)!
    assert.equal(update.patch['cwd'], '/tmp/helmx/moved/dir', 'explicit cwd flows through updateConversation port (service-layer normalization)')
    assert.equal(env.mirrors.get(childId)!.cwd, '/tmp/helmx/moved/dir')
  } finally {
    await env.close()
  }
})

// ---------------------------------------------------------------------------
// resolveSpawnTarget (authoritative kernel entry point for builtin:workflow worktree source dirs)
// ---------------------------------------------------------------------------

/** Minimal RuntimeAgentSpawn fixture (only exercises resolveSpawnTarget; other ports throw). */
function spawnTargetResolver(options: {
  platforms: Record<string, string>
  hubPlatform?: string
  parent: { cwd?: string; nodeId?: string; profileId?: string }
  profiles?: Record<string, { cwd?: string; nodeId?: string }>
  restricted?: boolean
}) {
  const conversations = {
    readProfile: async (id: string) => options.profiles?.[id] ?? {},
  }
  const spawn = new RuntimeAgentSpawn({
    store: { getConv: () => options.parent } as never,
    toolDeps: {
      defaultCwd: '/tmp/helmx-fallback',
      ...(options.restricted !== undefined ? { restrictToCwdOf: async () => options.restricted! } : {}),
    } as never,
    harness: {} as never,
    registry: {} as never,
    tracker: {} as never,
    conversations: conversations as never,
    events: {} as never,
    envFabric: platformHostOf(options.platforms, options.hubPlatform) as unknown as ExecutionTargetPort,
    models: {} as never,
    hookBridge: {} as never,
    stashService: {} as never,
    updateConversation: (() => {
      throw new Error('unused in this test')
    }) as never,
  })
  return (input: Parameters<RuntimeAgentSpawn['resolveSpawnTarget']>[0]) =>
    spawn.resolveSpawnTarget(input)
}

test('resolveSpawnTarget: normalizes sourceCwd per resolved node platform (win32 convert / unknown passthrough / posix canonical)', async () => {
  // Remote win32: explicit requestCwd and profile/parent fallbacks all normalize per target platform.
  const resolve = spawnTargetResolver({ platforms: { 'win-build': 'win32' }, parent: { cwd: '/mnt/c/parent', nodeId: 'win-build' } })
  assert.deepEqual(
    await resolve({ parentConversationId: 1, requestCwd: '/mnt/c/req/helmx' }),
    { nodeId: 'win-build', sourceCwd: 'C:\\req\\helmx', parentCwd: '/mnt/c/parent' },
  )
  assert.equal((await resolve({ parentConversationId: 1 })).sourceCwd, 'C:\\parent', 'parent cwd fallback normalizes too')

  // Unknown platform: passes through (parent points to unregistered remote; avoids falling back to Hub local platform).
  const unknown = spawnTargetResolver({ platforms: {}, parent: { cwd: '/home/keep', nodeId: 'mystery-node' } })
  assert.equal((await unknown({ parentConversationId: 1 })).sourceCwd, '/home/keep')

  // Local POSIX: explicitly inject Hub platform to test path normalization deterministically across hosts.
  const local = spawnTargetResolver({ platforms: {}, hubPlatform: 'linux', parent: {} })
  assert.equal((await local({ parentConversationId: 1, requestCwd: '/tmp/x/./y/../z' })).sourceCwd, '/tmp/x/z')
})

test('resolveSpawnTarget: unmappable POSIX sourceCwd on remote win32 target rejects explicitly (no silent worktree dir)', async () => {
  const resolve = spawnTargetResolver({ platforms: { 'win-build': 'win32' }, parent: { nodeId: 'win-build' } })
  await assert.rejects(
    resolve({ parentConversationId: 1, requestCwd: '/home/build' }),
    (e: unknown) => e instanceof HelmxError && e.code === 'unmappable_posix_root',
  )
})

// ---------------------------------------------------------------------------
// spawnAgent entry guard: Profile.restrictToCwd confines explicit request cwd to the parent cwd
// ---------------------------------------------------------------------------

/**
 * Minimal spawnAgent fixture: store/hookBridge stubs; the sentinel proves execution passed the guard.
 * `platform` pins the Hub platform explicitly: the POSIX fixture cwds must not depend on the host
 * runner (a POSIX cwd is unmappable for a win32 local node, so the guard would defer to the later
 * unmappable_posix_root rejection instead of the path_outside_workspace under test).
 */
function spawnEntryGuard(options: {
  restricted: boolean
  parentCwd: string
  parentNodeId?: string
  platform?: 'linux' | 'win32'
  profiles?: Record<string, { nodeId?: string; cwd?: string }>
}) {
  const hubPlatform = options.platform ?? 'linux'
  const spawn = new RuntimeAgentSpawn({
    store: {
      getConv: () => ({
        id: 1,
        cwd: options.parentCwd,
        profileId: 'worker',
        ...(options.parentNodeId !== undefined ? { nodeId: options.parentNodeId } : {}),
      }),
    } as never,
    toolDeps: { defaultCwd: '/tmp/helmx-fallback', restrictToCwdOf: async () => options.restricted } as never,
    harness: {} as never,
    registry: {} as never,
    tracker: {} as never,
    conversations: (options.profiles
      ? { readProfile: async (id: string) => options.profiles?.[id] }
      : {}) as never,
    events: {} as never,
    envFabric: { hubPlatform: () => hubPlatform } as never,
    models: {} as never,
    hookBridge: {
      runHookAround: async () => {
        throw new Error('past-guard')
      },
    } as never,
    stashService: {} as never,
    updateConversation: (() => {
      throw new Error('unused in this test')
    }) as never,
  })
  return (request: Record<string, unknown>) => spawn.spawnAgent(request as never)
}

test('spawnAgent guard: restricted parent rejects explicit cwd outside the parent cwd with path_outside_workspace', async () => {
  const spawn = spawnEntryGuard({ restricted: true, parentCwd: '/tmp/helmx/repo' })
  await assert.rejects(
    spawn({ parentConversationId: 1, prompt: 'x', cwd: '/etc' }),
    (error: unknown) => {
      assert.ok(error instanceof HelmxError)
      assert.equal(error.code, 'path_outside_workspace')
      assert.equal(error.status, 403)
      assert.ok(error.message.includes('/etc'))
      return true
    },
  )
  await assert.rejects(
    spawn({ parentConversationId: 1, prompt: 'x', cwd: '../outside' }),
    (error: unknown) => {
      assert.ok(error instanceof HelmxError)
      assert.equal(error.code, 'path_outside_workspace')
      return true
    },
  )
})

test('spawnAgent guard: inside cwd / unrestricted parent / absent cwd all pass the guard', async () => {
  const restricted = spawnEntryGuard({ restricted: true, parentCwd: '/tmp/helmx/repo' })
  // Inside subdir and the cwd itself pass; execution proceeds until the hook sentinel.
  await assert.rejects(restricted({ parentConversationId: 1, prompt: 'x', cwd: '/tmp/helmx/repo/sub' }), /past-guard/)
  await assert.rejects(restricted({ parentConversationId: 1, prompt: 'x', cwd: '/tmp/helmx/repo' }), /past-guard/)
  await assert.rejects(restricted({ parentConversationId: 1, prompt: 'x', cwd: '.' }), /past-guard/)
  const unrestricted = spawnEntryGuard({ restricted: false, parentCwd: '/tmp/helmx/repo' })
  await assert.rejects(unrestricted({ parentConversationId: 1, prompt: 'x', cwd: '/etc' }), /past-guard/)
  await assert.rejects(restricted({ parentConversationId: 1, prompt: 'x' }), /past-guard/)
})

// ---------------------------------------------------------------------------
// Dynamic nodeId precedence, cross-node cwd isolation, validation, and restrictToCwd guardrails
// ---------------------------------------------------------------------------

test('resolveSpawnTargetNodeId & resolveSpawnTargetChain: requestNodeId precedence and cross-node cwd isolation', () => {
  const identity = (cwd: string) => cwd

  // 1. Explicit requestNodeId always wins, including explicit 'local' overriding remote parent/Profile and forkSameProfile.
  assert.equal(resolveSpawnTargetNodeId('node-prof', 'node-parent', false, 'node-req'), 'node-req')
  assert.equal(resolveSpawnTargetNodeId('node-prof', 'node-parent', true, 'node-req'), 'node-req')
  assert.equal(resolveSpawnTargetNodeId('node-prof', 'node-parent', false, 'local'), 'local')
  assert.equal(resolveSpawnTargetNodeId('node-prof', 'node-parent', true, 'local'), 'local')

  // 2. Local parent -> remote target without requestCwd or compatible profileCwd rejects 400 (suppresses parentCwd and defaultCwd).
  assert.throws(
    () =>
      resolveSpawnTargetChain({
        requestNodeId: 'gpu-1',
        parentNodeId: 'local',
        parentCwd: '/local/repo',
        defaultCwd: '/hub/default',
        normalize: identity,
      }),
    (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400 && (e.details as { nodeId?: string })?.nodeId === 'gpu-1',
  )

  // 3. Mismatched profile.nodeId suppresses profileCwd; mismatched parentNodeId suppresses parentCwd.
  assert.throws(
    () =>
      resolveSpawnTargetChain({
        requestNodeId: 'gpu-2',
        profileNodeId: 'gpu-1',
        profileCwd: '/gpu1/prof',
        parentNodeId: 'gpu-1',
        parentCwd: '/gpu1/parent',
        defaultCwd: '/hub/default',
        forkSameProfile: true,
        normalize: identity,
      }),
    (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
  )

  // 4. Compatible profileCwd (profileNodeId === undefined OR profileNodeId === nodeId) is eligible on remote nodes.
  assert.deepEqual(
    resolveSpawnTargetChain({
      requestNodeId: 'gpu-2',
      profileNodeId: undefined,
      profileCwd: '/portable/ws',
      parentNodeId: 'local',
      parentCwd: '/local/parent',
      defaultCwd: '/hub/default',
      normalize: identity,
    }),
    { nodeId: 'gpu-2', sourceCwd: '/portable/ws' },
  )
  assert.deepEqual(
    resolveSpawnTargetChain({
      requestNodeId: 'gpu-2',
      profileNodeId: 'gpu-2',
      profileCwd: '/gpu2/ws',
      parentNodeId: 'gpu-1',
      parentCwd: '/gpu1/parent',
      defaultCwd: '/hub/default',
      forkSameProfile: true,
      normalize: identity,
    }),
    { nodeId: 'gpu-2', sourceCwd: '/gpu2/ws' },
  )

  // 5. Explicit requestNodeId='local' overrides remote parent/Profile, suppresses foreign cwds, and falls back to defaultCwd.
  assert.deepEqual(
    resolveSpawnTargetChain({
      requestNodeId: 'local',
      profileNodeId: 'gpu-1',
      profileCwd: '/gpu1/prof',
      parentNodeId: 'gpu-1',
      parentCwd: '/gpu1/parent',
      defaultCwd: '/hub/default',
      forkSameProfile: true,
      normalize: identity,
    }),
    { nodeId: 'local', sourceCwd: '/hub/default' },
  )

  // 6. Explicit requestCwd succeeds on cross-node spawn even when forkSameProfile=true.
  assert.deepEqual(
    resolveSpawnTargetChain({
      requestNodeId: 'gpu-2',
      profileNodeId: 'gpu-1',
      profileCwd: '/gpu1/prof',
      parentNodeId: 'gpu-1',
      parentCwd: '/gpu1/parent',
      requestCwd: '/gpu2/explicit',
      defaultCwd: '/hub/default',
      forkSameProfile: true,
      normalize: identity,
    }),
    { nodeId: 'gpu-2', sourceCwd: '/gpu2/explicit' },
  )
})

test('runNativeSpawn: dynamic nodeId override, explicit local fallback, remote missing cwd 400, and resume+nodeId / invalid nodeId 400', async () => {
  const env = await openSpawnEnv({
    hubPlatform: 'linux',
    platforms: { 'win-build': 'win32' },
    remoteDirs: new Set(['C:\\work\\proj', 'C:\\prof-dir']),
    profiles: {
      assistant: {},
      'remote-win': { nodeId: 'win-build', cwd: 'C:\\prof-dir' },
    },
  })
  try {
    // 1. Dynamic remote nodeId on default local profile + WSL path normalization.
    env.faux.setResponses([fauxAssistantMessage('ok-remote')])
    let resolved: { nodeId?: string; effectiveCwd?: string; conversationId?: number } | undefined
    await runNativeSpawn(env.deps, {
      parentConversationId: 1,
      prompt: 'run on win',
      nodeId: 'win-build',
      cwd: '/mnt/c/work/proj',
      onResolved: (info: unknown) => {
        resolved = info as { nodeId?: string; effectiveCwd?: string; conversationId?: number }
      },
    })
    assert.equal(resolved?.nodeId, 'win-build')
    assert.equal(resolved?.effectiveCwd, 'C:\\work\\proj')
    const remoteChildId = resolved!.conversationId!
    assert.equal(env.mirrors.get(remoteChildId)?.nodeId, 'win-build')
    assert.equal(env.mirrors.get(remoteChildId)?.cwd, 'C:\\work\\proj')

    // 2. Explicit nodeId='local' overrides remote Profile and suppresses remote profileCwd (falls back to defaultCwd).
    env.faux.setResponses([fauxAssistantMessage('ok-local')])
    let resolvedLocal: { nodeId?: string; effectiveCwd?: string } | undefined
    await runNativeSpawn(env.deps, {
      parentConversationId: 1,
      agentType: 'remote-win',
      prompt: 'force local',
      nodeId: 'local',
      onResolved: (info: unknown) => {
        resolvedLocal = info as { nodeId?: string; effectiveCwd?: string }
      },
    })
    assert.equal(resolvedLocal?.nodeId, 'local')
    assert.equal(resolvedLocal?.effectiveCwd, env.defaultCwd)

    // 3. Remote nodeId without cwd rejects 400 validation_error without creating a conversation.
    const countBefore = env.mirrors.size
    await assert.rejects(
      runNativeSpawn(env.deps, {
        parentConversationId: 1,
        prompt: 'missing remote cwd',
        nodeId: 'win-build',
      }),
      (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
    )
    assert.equal(env.mirrors.size, countBefore)

    // 4. resume + nodeId rejects 400 validation_error (mutually exclusive).
    await assert.rejects(
      runNativeSpawn(env.deps, {
        parentConversationId: 1,
        prompt: 'switch node on resume',
        resume: String(remoteChildId),
        nodeId: 'local',
      }),
      (e: unknown) =>
        e instanceof HelmxError &&
        e.code === 'validation_error' &&
        e.status === 400 &&
        e.message.includes('nodeId and resume are mutually exclusive') &&
        (e.details as { nodeId?: string; resume?: string })?.nodeId === 'local' &&
        (e.details as { nodeId?: string; resume?: string })?.resume === String(remoteChildId),
    )

    // 5. Invalid nodeId rejects 400 validation_error.
    for (const bad of ['', '-bad', '../escape', 'a b', 123 as never]) {
      await assert.rejects(
        runNativeSpawn(env.deps, {
          parentConversationId: 1,
          prompt: 'bad node',
          nodeId: bad,
        }),
        (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
      )
    }
  } finally {
    await env.close()
  }
})

test('spawnAgent entry guard: rejects invalid nodeId, resume+nodeId, and restrictToCwd cross-node before hooks', async () => {
  const restrictedLocal = spawnEntryGuard({ restricted: true, parentCwd: '/tmp/helmx/repo' })
  // Invalid nodeId and resume+nodeId reject 400 before hooks (never reach past-guard).
  await assert.rejects(
    restrictedLocal({ parentConversationId: 1, prompt: 'x', nodeId: '../bad' }),
    (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
  )
  await assert.rejects(
    restrictedLocal({ parentConversationId: 1, prompt: 'x', resume: '2', nodeId: 'local' }),
    (e: unknown) =>
      e instanceof HelmxError &&
      e.code === 'validation_error' &&
      e.status === 400 &&
      e.message.includes('mutually exclusive'),
  )

  // restrictToCwd=true rejects cross-node request.nodeId with 403 path_outside_workspace (local -> remote).
  await assert.rejects(
    restrictedLocal({ parentConversationId: 1, prompt: 'x', nodeId: 'gpu-1' }),
    (e: unknown) =>
      e instanceof HelmxError &&
      e.code === 'path_outside_workspace' &&
      e.status === 403 &&
      (e.details as { requestedNodeId?: string; parentNodeId?: string })?.requestedNodeId === 'gpu-1' &&
      (e.details as { requestedNodeId?: string; parentNodeId?: string })?.parentNodeId === 'local',
  )
  // Same-node explicit nodeId passes guard (reaches past-guard sentinel).
  await assert.rejects(restrictedLocal({ parentConversationId: 1, prompt: 'x', nodeId: 'local' }), /past-guard/)

  // restrictToCwd=true also rejects remote -> local escape.
  const restrictedRemote = spawnEntryGuard({ restricted: true, parentCwd: '/srv/repo', parentNodeId: 'gpu-1' })
  await assert.rejects(
    restrictedRemote({ parentConversationId: 1, prompt: 'x', nodeId: 'local' }),
    (e: unknown) =>
      e instanceof HelmxError &&
      e.code === 'path_outside_workspace' &&
      e.status === 403 &&
      (e.details as { requestedNodeId?: string; parentNodeId?: string })?.requestedNodeId === 'local' &&
      (e.details as { requestedNodeId?: string; parentNodeId?: string })?.parentNodeId === 'gpu-1',
  )
  await assert.rejects(restrictedRemote({ parentConversationId: 1, prompt: 'x', nodeId: 'gpu-1' }), /past-guard/)

  // Unrestricted parent allows cross-node request.nodeId.
  const unrestricted = spawnEntryGuard({ restricted: false, parentCwd: '/tmp/helmx/repo' })
  await assert.rejects(unrestricted({ parentConversationId: 1, prompt: 'x', nodeId: 'gpu-1' }), /past-guard/)

  // Remote profile.nodeId and same-node out-of-cwd profile.cwd must also be enforced consistently at spawnAgent entry.
  const restrictedRemoteProfile = spawnEntryGuard({
    restricted: true,
    parentCwd: '/tmp/helmx/repo',
    parentNodeId: 'local',
    profiles: {
      worker: { nodeId: 'local', cwd: '/tmp/helmx/other-root' },
      'remote-gpu': { nodeId: 'gpu-1', cwd: '/srv/gpu' },
      'local-prof': { nodeId: 'local', cwd: '/tmp/helmx/repo' },
      'local-sub': { nodeId: 'local', cwd: '/tmp/helmx/repo/sub' },
      'local-outside': { nodeId: 'local', cwd: '/tmp/helmx/outside' },
    },
  })
  await assert.rejects(
    restrictedRemoteProfile({ parentConversationId: 1, prompt: 'x', agentType: 'remote-gpu' }),
    (e: unknown) => e instanceof HelmxError && e.code === 'path_outside_workspace' && e.status === 403,
  )
  // Same-node profile with outside cwd rejects even when request.cwd is omitted (and even when request.nodeId is 'local').
  await assert.rejects(
    restrictedRemoteProfile({ parentConversationId: 1, prompt: 'x', agentType: 'local-outside' }),
    (e: unknown) =>
      e instanceof HelmxError &&
      e.code === 'path_outside_workspace' &&
      e.status === 403 &&
      (e.details as { profileCwd?: string })?.profileCwd === '/tmp/helmx/outside',
  )
  await assert.rejects(
    restrictedRemoteProfile({ parentConversationId: 1, prompt: 'x', agentType: 'local-outside', nodeId: 'local' }),
    (e: unknown) =>
      e instanceof HelmxError &&
      e.code === 'path_outside_workspace' &&
      e.status === 403 &&
      (e.details as { profileCwd?: string })?.profileCwd === '/tmp/helmx/outside',
  )
  // Same-node profiles inside parent cwd pass.
  await assert.rejects(
    restrictedRemoteProfile({ parentConversationId: 1, prompt: 'x', agentType: 'local-prof' }),
    /past-guard/,
  )
  await assert.rejects(
    restrictedRemoteProfile({ parentConversationId: 1, prompt: 'x', agentType: 'local-sub' }),
    /past-guard/,
  )
  // Same-profile fork inherits parent.cwd rather than profile.cwd, so it passes assertSpawnCwdScope
  // (reaches preflightForkRequest on the minimal stub harness instead of rejecting with path_outside_workspace).
  await assert.rejects(
    restrictedRemoteProfile({ parentConversationId: 1, prompt: 'x', fork: true }),
    (e: unknown) => !(e instanceof HelmxError && e.code === 'path_outside_workspace'),
  )
  // Overriding a remote profile back to parent's own node ignores the remote profile.cwd (inherits parent.cwd) and passes.
  await assert.rejects(
    restrictedRemoteProfile({ parentConversationId: 1, prompt: 'x', agentType: 'remote-gpu', nodeId: 'local' }),
    /past-guard/,
  )
})

test('resolveSpawnTarget: validates requestNodeId and enforces restrictToCwd against cross-node (requestNodeId or remote profile) and out-of-cwd', async () => {
  const restricted = spawnTargetResolver({
    platforms: { 'gpu-1': 'linux', 'win-build': 'win32' },
    hubPlatform: 'linux',
    parent: { cwd: '/tmp/helmx/repo', nodeId: 'local', profileId: 'assistant' },
    profiles: {
      assistant: { nodeId: 'local', cwd: '/tmp/helmx/other-root' },
      'remote-prof': { nodeId: 'gpu-1', cwd: '/srv/work' },
      'outside-local': { nodeId: 'local', cwd: '/tmp/helmx/outside' },
    },
    restricted: true,
  })

  // 1. Invalid requestNodeId -> 400 validation_error.
  await assert.rejects(
    restricted({ parentConversationId: 1, requestNodeId: 'bad/node' }),
    (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
  )

  // 2. Cross-node via requestNodeId (even without requestCwd) -> 403 path_outside_workspace.
  await assert.rejects(
    restricted({ parentConversationId: 1, requestNodeId: 'gpu-1' }),
    (e: unknown) => e instanceof HelmxError && e.code === 'path_outside_workspace' && e.status === 403,
  )

  // 3. Cross-node via remote profileId (even without requestNodeId) -> 403 path_outside_workspace.
  await assert.rejects(
    restricted({ parentConversationId: 1, profileId: 'remote-prof' }),
    (e: unknown) => e instanceof HelmxError && e.code === 'path_outside_workspace' && e.status === 403,
  )

  // 3b. Same-node out-of-cwd profile.cwd (even without requestCwd) -> 403 path_outside_workspace.
  await assert.rejects(
    restricted({ parentConversationId: 1, profileId: 'outside-local' }),
    (e: unknown) =>
      e instanceof HelmxError &&
      e.code === 'path_outside_workspace' &&
      e.status === 403 &&
      (e.details as { profileCwd?: string })?.profileCwd === '/tmp/helmx/outside',
  )

  // 3c. Explicit ignoreParentCwdScope: true (human-initiated top-level handoff) resolves cross-node & out-of-cwd profiles.
  assert.deepEqual(
    await restricted({ parentConversationId: 1, profileId: 'outside-local', ignoreParentCwdScope: true }),
    { nodeId: 'local', sourceCwd: '/tmp/helmx/outside', parentCwd: '/tmp/helmx/repo' },
  )
  assert.deepEqual(
    await restricted({ parentConversationId: 1, profileId: 'remote-prof', ignoreParentCwdScope: true }),
    { nodeId: 'gpu-1', sourceCwd: '/srv/work', parentCwd: '/tmp/helmx/repo' },
  )

  // 3d. Same-profile fork inherits parent.cwd even when parent's profile.cwd points elsewhere.
  assert.deepEqual(
    await restricted({ parentConversationId: 1, fork: true }),
    { nodeId: 'local', sourceCwd: '/tmp/helmx/repo', parentCwd: '/tmp/helmx/repo' },
  )

  // 4. Same-node out-of-cwd requestCwd -> 403 path_outside_workspace.
  await assert.rejects(
    restricted({ parentConversationId: 1, requestNodeId: 'local', requestCwd: '/etc' }),
    (e: unknown) => e instanceof HelmxError && e.code === 'path_outside_workspace' && e.status === 403,
  )
  await assert.rejects(
    restricted({ parentConversationId: 1, requestCwd: '../outside' }),
    (e: unknown) => e instanceof HelmxError && e.code === 'path_outside_workspace' && e.status === 403,
  )

  // 5. Same-node inside-cwd passes.
  assert.deepEqual(
    await restricted({ parentConversationId: 1, requestNodeId: 'local', requestCwd: '/tmp/helmx/repo/sub' }),
    { nodeId: 'local', sourceCwd: '/tmp/helmx/repo/sub', parentCwd: '/tmp/helmx/repo' },
  )

  // 6. Same-node win32 WSL path escape normalizes and rejects with 403 path_outside_workspace.
  const restrictedWin = spawnTargetResolver({
    platforms: { 'win-build': 'win32' },
    parent: { cwd: 'C:\\repo', nodeId: 'win-build', profileId: 'assistant' },
    restricted: true,
  })
  await assert.rejects(
    restrictedWin({ parentConversationId: 1, requestCwd: '/mnt/c/outside' }),
    (e: unknown) => e instanceof HelmxError && e.code === 'path_outside_workspace' && e.status === 403,
  )
  assert.deepEqual(
    await restrictedWin({ parentConversationId: 1, requestCwd: '/mnt/c/repo/sub' }),
    { nodeId: 'win-build', sourceCwd: 'C:\\repo\\sub', parentCwd: 'C:\\repo' },
  )

  // 7. Unrestricted parent allows cross-node requestNodeId and explicit 'local' override.
  const unrestricted = spawnTargetResolver({
    platforms: { 'gpu-1': 'linux' },
    hubPlatform: 'linux',
    parent: { cwd: '/srv/parent', nodeId: 'gpu-1', profileId: 'remote-prof' },
    profiles: {
      'remote-prof': { nodeId: 'gpu-1', cwd: '/srv/prof' },
    },
    restricted: false,
  })
  assert.deepEqual(
    await unrestricted({ parentConversationId: 1, requestNodeId: 'local', fork: true }),
    { nodeId: 'local', sourceCwd: '/tmp/helmx-fallback', parentCwd: '/srv/parent' },
  )
})

test('runNativeSpawn: validates target (nodeId, cwd) directory existence before child creation (missing/file/symlink/remote/permission)', async () => {
  // 1) Local path through the execution port (real in-process env): missing/file -> 400 cwd_not_found + Hub/Docker hint; symlink-to-dir passes.
  const localEnv = await openSpawnEnv({ hubPlatform: 'linux' })
  try {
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
      await assert.rejects(
        runNativeSpawn(localEnv.deps, { parentConversationId: 1, prompt: 'nope', cwd: badCwd }),
        (err: unknown) =>
          err instanceof HelmxError &&
          err.code === 'cwd_not_found' &&
          err.status === 400 &&
          err.message.includes('"local" refers to the Hub process host (not the Docker host if Hub runs in a container)') &&
          (err.details as { nodeId?: string; cwd?: string })?.nodeId === 'local' &&
          (err.details as { nodeId?: string; cwd?: string })?.cwd === badCwd,
      )
    }
    assert.equal(localEnv.mirrors.size, 0, 'cwd_not_found must abort before child creation')

    localEnv.faux.setResponses([fauxAssistantMessage('symlink-ok')])
    const linkRes = await runNativeSpawn(localEnv.deps, { parentConversationId: 1, prompt: 'ok', cwd: linkDir })
    assert.equal(linkRes, 'symlink-ok')
  } finally {
    await localEnv.close()
  }

  // 2) With envFabric.envFor: symlink dir resolves via canonicalPath, remote missing -> 400 cwd_not_found, permission_denied -> 403.
  const remoteEnv = await openSpawnEnv({
    hubPlatform: 'linux',
    platforms: { 'gpu-1': 'linux' },
    envFor: (_nodeId, _cwd) => ({
      fileInfo: async (path: string) => {
        if (path === '/srv/link') return { ok: true, value: { kind: 'symlink' } }
        if (path === '/srv/real') return { ok: true, value: { kind: 'directory' } }
        if (path === '/srv/denied') return { ok: false, error: { code: 'permission_denied', message: 'EACCES' } }
        return { ok: false, error: { code: 'not_found', message: 'ENOENT' } }
      },
      canonicalPath: async (path: string) =>
        path === '/srv/link'
          ? { ok: true, value: '/srv/real' }
          : { ok: false, error: { code: 'not_found', message: 'ENOENT' } },
    }),
  })
  try {
    remoteEnv.faux.setResponses([fauxAssistantMessage('remote-link-ok')])
    assert.equal(
      await runNativeSpawn(remoteEnv.deps, { parentConversationId: 1, prompt: 'ok', nodeId: 'gpu-1', cwd: '/srv/link' }),
      'remote-link-ok',
    )
    const countAfterOk = remoteEnv.mirrors.size

    await assert.rejects(
      runNativeSpawn(remoteEnv.deps, { parentConversationId: 1, prompt: 'missing', nodeId: 'gpu-1', cwd: '/srv/missing' }),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'cwd_not_found' &&
        err.status === 400 &&
        (err.details as { nodeId?: string; cwd?: string })?.nodeId === 'gpu-1' &&
        (err.details as { nodeId?: string; cwd?: string })?.cwd === '/srv/missing',
    )

    await assert.rejects(
      runNativeSpawn(remoteEnv.deps, { parentConversationId: 1, prompt: 'denied', nodeId: 'gpu-1', cwd: '/srv/denied' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'permission_denied' && err.status === 403,
    )
    assert.equal(remoteEnv.mirrors.size, countAfterOk)
  } finally {
    await remoteEnv.close()
  }
})
