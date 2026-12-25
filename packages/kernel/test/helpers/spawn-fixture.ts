/**
 * Shared spawn test fixtures for `packages/kernel/test/spawn-*.test.ts`.
 * Consolidates in-memory `Harness` + `NativeSpawnDeps`, `RuntimeAgentSpawn` target/guard stubs,
 * and faux message inspection helpers.
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { TranscriptContext } from '@earendil-works/pi-ai'
import { Harness, createRegistry } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { createEnvFabric } from '@helmx/envfabric'
import type { ExecutionTargetPort } from '@helmx/kernel'
import { HelmxError, type AgentSpawnRequest, type ConversationSummary } from '@helmx/protocol'
import type { KernelRuntime } from '../../src/runtime/index.js'
import { RuntimeAgentSpawn } from '../../src/runtime/runtime-agent-spawn.js'
import { runNativeSpawn, type NativeSpawnDeps } from '../../src/runtime/spawn.js'
import type { TrustedPlatformHost } from '../../src/runtime/target-cwd.js'
import { ArtifactService, SecretStash } from '../../src/services/index.js'
import { cleanupDir, makeConversationSummary, makeFauxModels, makeTempDir, type CleanupRegistrar } from '../helpers.js'

export type SpawnFauxHandle = ReturnType<typeof makeFauxModels>['faux']

export interface SpawnMirrorRecord {
  profileId: string
  cwd: string
  nodeId?: string
  model: string
  modelOverride?: string
}

export interface NativeSpawnEnv {
  harness: Harness
  deps: NativeSpawnDeps
  faux: SpawnFauxHandle
  defaultCwd: string
  dataDir: string
  mirrors: Map<number, SpawnMirrorRecord>
  updates: Array<{ id: number; patch: Record<string, unknown> }>
  run(request: Record<string, unknown>): Promise<unknown>
  close(): Promise<void>
}

export interface NativeSpawnEnvOptions {
  platforms?: Record<string, string>
  hubPlatform?: string
  profiles?: Record<string, { model?: string; cwd?: string; nodeId?: string; runtime?: { kind: string; agent: string } }>
  remoteDirs?: ReadonlySet<string>
  envFor?: (nodeId: string, cwd: string) => unknown
  prefix?: string
}

/** Platform-fact stub matching `TrustedPlatformHost` (never mocks normalization itself). */
export function platformHostOf(
  platforms: Record<string, string>,
  hubPlatform?: string,
  envFor?: (nodeId: string, cwd: string) => unknown,
): TrustedPlatformHost & { envFor?: (nodeId: string, cwd: string) => unknown; isOnline(nodeId: string): boolean } {
  return {
    nodePlatformOf: (nodeId: string): string | undefined => platforms[nodeId],
    hubPlatform: () => hubPlatform,
    isOnline: (nodeId: string) => nodeId === 'local' || (envFor !== undefined && nodeId !== 'unreachable'),
    ...(envFor !== undefined ? { envFor } : {}),
  }
}

/** Opens a real SDK `Harness` (MemoryStorage) + faux provider + `NativeSpawnDeps` fixture. */
export async function openNativeSpawnEnv(options: NativeSpawnEnvOptions = {}): Promise<NativeSpawnEnv> {
  const { models, faux } = makeFauxModels()
  const storage = new MemoryStorage()
  const registry = createRegistry()
  const harness = await Harness.open(storage, { models: () => models, registry }, BACKGROUND_CONTEXT)
  const stash = new SecretStash()
  const parents = new Map<number, number>()
  const profiles = new Map(Object.entries(options.profiles ?? { assistant: {} }))
  const mirrors = new Map<number, SpawnMirrorRecord>()
  const updates: Array<{ id: number; patch: Record<string, unknown> }> = []
  const lastTexts = new Map<number, string>()
  const observers = new Map<number, () => void>()
  const dataDir = await makeTempDir(options.prefix ?? 'helmx-spawn-')
  const defaultCwd = join(dataDir, 'default-cwd')
  mkdirSync(defaultCwd, { recursive: true })

  const usePlatformStub =
    options.platforms !== undefined ||
    options.hubPlatform !== undefined ||
    options.remoteDirs !== undefined ||
    options.envFor !== undefined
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
  const envFabric: ExecutionTargetPort = usePlatformStub
    ? (platformHostOf(options.platforms ?? {}, options.hubPlatform, envFor) as unknown as ExecutionTargetPort)
    : createEnvFabric({}).execution

  const deps: NativeSpawnDeps = {
    dataDir,
    defaultCwd,
    hubUrl: 'http://127.0.0.1:3200',
    redact: (t) => stash.redact(t),
    artifacts: new ArtifactService(dataDir, { get: () => undefined, list: () => [], put: () => {}, deleteByConversation: () => {} } as never),
    envFabric,
    harness,
    getLastAssistantText: (id) => lastTexts.get(id),
    resolveModel: () => ({ provider: 'faux', modelId: 'faux-1' }),
    agentSessions: new Map(),
    structuredOutputSessions: new Map(),
    registerChildConversation: async ({ childId, parentId, profileId, childCwd, nodeId, modelMirror }) => {
      parents.set(childId, parentId)
      mirrors.set(childId, {
        profileId,
        cwd: childCwd,
        ...(nodeId !== undefined ? { nodeId } : {}),
        model: modelMirror || 'faux/faux-1',
      })
      const conv = await harness.conversation(childId as never, BACKGROUND_CONTEXT)
      if (!conv) return
      const observer = {
        advance: (call: { kind: string; value: { entries: Array<{ kind: string; model?: ReadonlyArray<{ content?: ReadonlyArray<{ type: string; text?: string }> }> }> } }) => {
          if (call.kind !== 'value') return
          for (let i = call.value.entries.length - 1; i >= 0; i -= 1) {
            const entry = call.value.entries[i]!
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
      const p = profiles.get(profileId)
      return p ? { model: p.model, cwd: p.cwd, nodeId: p.nodeId, runtime: p.runtime as never } : undefined
    },
    getParentOfConversation: (childId) => parents.get(childId),
    getModelOverride: (childId) => mirrors.get(childId)?.modelOverride,
    getConversation: (childId) => {
      const m = mirrors.get(childId)
      if (!m) return undefined
      return makeConversationSummary({
        id: childId,
        title: `subagent ${childId}`,
        profileId: m.profileId,
        cwd: m.cwd,
        model: m.model,
        thinkingLevel: '',
        ...(m.nodeId !== undefined ? { nodeId: m.nodeId } : {}),
      })
    },
    updateConversation: async (childId, patch) => {
      updates.push({ id: childId, patch: patch as Record<string, unknown> })
      const m = mirrors.get(childId)
      if (!m) throw new HelmxError('not_found', `conversation not found: ${childId}`, 404)
      if (patch.cwd !== undefined) m.cwd = patch.cwd
      if (patch.profileId !== undefined) m.profileId = patch.profileId
      if (patch.model !== undefined) m.modelOverride = patch.model ?? undefined
      m.model = m.modelOverride ?? profiles.get(m.profileId)?.model ?? 'faux/faux-1'
      const conv = await harness.conversation(childId as never, BACKGROUND_CONTEXT)
      if (!conv) throw new HelmxError('not_found', `child conversation not found: ${childId}`, 404)
      const slash = m.model.indexOf('/')
      await conv.configure(
        {
          ...(patch.cwd !== undefined ? { cwd: patch.cwd } : {}),
          ...(slash > 0 ? { model: { provider: m.model.slice(0, slash), modelId: m.model.slice(slash + 1) } } : {}),
        } as never,
        BACKGROUND_CONTEXT,
      )
      return deps.getConversation(childId)!
    },
    installChildExtension: (extension) => registry.install(extension),
  }

  return {
    harness,
    deps,
    faux,
    defaultCwd,
    dataDir,
    mirrors,
    updates,
    run: (request) => runNativeSpawn(deps, request as never),
    async close() {
      for (const detach of observers.values()) detach()
      await harness.close(BACKGROUND_CONTEXT)
      await storage.close(BACKGROUND_CONTEXT)
      await cleanupDir(dataDir)
    },
  }
}

/** Auto-cleaned `openNativeSpawnEnv` bound to `t.onTestFinished`. */
export async function useNativeSpawnEnv(
  t: CleanupRegistrar,
  options: NativeSpawnEnvOptions = {},
): Promise<NativeSpawnEnv> {
  const env = await openNativeSpawnEnv(options)
  t.onTestFinished(() => env.close())
  return env
}

/** Minimal `RuntimeAgentSpawn` stub for `resolveSpawnTarget` and entry-guard unit tests. */
export function createSpawnTargetStub(options: {
  parent: { id?: number; cwd?: string; nodeId?: string; profileId?: string }
  profiles?: Record<string, { cwd?: string; nodeId?: string }>
  fallbackMissingProfileToEmpty?: boolean
  platforms?: Record<string, string>
  hubPlatform?: string
  restricted?: boolean
  defaultCwd?: string
  hookSentinel?: boolean
}) {
  const profiles = new Map(Object.entries(options.profiles ?? { assistant: {} }))
  const readProfileCalls: string[] = []
  const spawn = new RuntimeAgentSpawn({
    store: { getConv: (id: number) => (id === 1 ? options.parent : undefined) } as never,
    conversations: {
      readProfile: async (id: string) => {
        readProfileCalls.push(id)
        return profiles.get(id) ?? (options.fallbackMissingProfileToEmpty ? {} : undefined)
      },
    } as never,
    envFabric: platformHostOf(options.platforms ?? {}, options.hubPlatform ?? 'linux') as unknown as ExecutionTargetPort,
    toolDeps: {
      defaultCwd: options.defaultCwd ?? '/tmp/helmx-fallback',
      ...(options.restricted !== undefined ? { restrictToCwdOf: async () => options.restricted! } : {}),
    } as never,
    harness: {} as never,
    registry: {} as never,
    tracker: {} as never,
    events: {} as never,
    models: {} as never,
    hookBridge: options.hookSentinel
      ? ({ runHookAround: async () => { throw new Error('past-guard') } } as never)
      : ({} as never),
    stashService: {} as never,
    updateConversation: (() => { throw new Error('unused in this test') }) as never,
  })
  return {
    readProfileCalls,
    resolve: (input: Parameters<RuntimeAgentSpawn['resolveSpawnTarget']>[0]) => spawn.resolveSpawnTarget(input),
    spawnAgent: (request: Record<string, unknown>) => spawn.spawnAgent(request as never),
  }
}

/** Capture the ID reported by the native spawn path, including when the result is plain text. */
export async function spawnChild(kernel: KernelRuntime, request: Omit<AgentSpawnRequest, 'parentConversationId' | 'onResolved'>) {
  let childId = 0
  const result = await kernel.agentSpawn.spawnAgent({
    parentConversationId: 1, ...request, onResolved: (info) => { childId = info.conversationId ?? 0 },
  })
  assert.ok(childId > 0)
  return { childId, result }
}

/** Tracks newly spawned child conversations under `parentId` and returns each new child one by one. */
export function createChildPicker(runtime: KernelRuntime, parentId: number): () => ConversationSummary {
  const seen = new Set(runtime.conversations.listConversations({ parentConversationId: parentId }).map((c) => c.id))
  return () => {
    const added = runtime.conversations.listConversations({ parentConversationId: parentId }).filter((c) => !seen.has(c.id))
    assert.equal(added.length, 1)
    seen.add(added[0]!.id)
    return added[0]!
  }
}

export function assertNoDanglingToolCalls(
  messages: ReadonlyArray<{ role?: string; content?: unknown; toolCallId?: string }>,
): void {
  const callIds = new Set<string>()
  const resolvedIds = new Set<string>()
  for (const m of messages) {
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b && typeof b === 'object' && (b as { type?: unknown }).type === 'toolCall') {
          const id = (b as { id?: unknown }).id
          if (typeof id === 'string') callIds.add(id)
        }
      }
    } else if (m.role === 'toolResult' && typeof m.toolCallId === 'string') {
      resolvedIds.add(m.toolCallId)
    }
  }
  for (const id of callIds) {
    assert.ok(resolvedIds.has(id), `fork context must never contain an unclosed toolCall (${id})`)
  }
}

export function userMessageTexts(messages: ReadonlyArray<{ role?: string; content?: unknown }>): string[] {
  const texts: string[] = []
  for (const m of messages) {
    if (m.role !== 'user') continue
    if (typeof m.content === 'string') texts.push(m.content)
    else if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string') {
          texts.push((b as { text: string }).text)
        }
      }
    }
  }
  return texts
}

export function collectToolResultTexts(
  context: TranscriptContext | undefined,
): Array<{ text: string; isError: boolean }> {
  if (!context) return []
  const out: Array<{ text: string; isError: boolean }> = []
  for (const msg of context.messages) {
    if (msg.role !== 'toolResult') continue
    const text = msg.content
      .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
      .map((c) => c.text)
      .join('\n')
    out.push({ text, isError: msg.isError })
  }
  return out
}
