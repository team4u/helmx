/**
 * RuntimeHostBackend: host adapter factory for `PluginHost` (extracted from `KernelRuntime`).
 *
 * Responsibilities:
 * - Adapt `KernelRuntime` capabilities into the strongly-typed `PluginHostBackend` interface required
 *   by `PluginHost`, one adapter per capability domain (Core / Trigger / Conversation / Ask / Agent /
 *   Asset / Env; the Action domain is served by `PluginHost` itself);
 * - Construct the `PluginDocStore` and `PluginSessionDocStore` durable persistence layers (single-pass JSON writes);
 * - Normalize boundary errors consistently (e.g., `normalizeProfileBoundaryError`, `FileNotFoundError -> 404 not_found`).
 */

import {
  HelmxError,
  isValidProfileId,
  type HelmxHostKitSyncApi,
  type KitSyncScope,
  type MaybePromise,
  type SkillSummary,
} from '@helmx/protocol'
import { FileNotFoundError, atomicWriteFile, withFileLock } from '@helmx/env-io'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { PluginHostBackend, PluginKvStore, PluginSessionDocStore } from '../plugins/index.js'
import type {
  PluginHostAgentBackend,
  PluginHostAskBackend,
  PluginHostAssetBackend,
  PluginHostConversationBackend,
  PluginHostCoreBackend,
  PluginHostEnvBackend,
  PluginHostHumanChannelBackend,
  PluginHostTriggerBackend,
} from '../plugins/types.js'
import type { PluginSecretStore } from '../platform-ports.js'
import type { HelmxStore } from './store.js'
import type { RuntimeHostBackendSource } from './runtime-types.js'
import { profileDirectoryHelper } from './target-cwd.js'

/** Boundary normalization for `profiles.get/directory`: invalid id -> `400 validation_error`; rethrows all other errors as-is. */
function normalizeProfileBoundaryError(id: string, err: unknown): unknown {
  if (isValidProfileId(id)) return err
  return new HelmxError('validation_error', `Invalid Profile ID: ${String(id)}`, 400, { profileId: id })
}

/**
 * Core domain: redaction, text completion, model catalog and the host event bus.
 */
function coreBackend(runtime: RuntimeHostBackendSource): PluginHostCoreBackend {
  return {
    isClosing: () => runtime.isClosing,
    redact: (text) => runtime.stash.redact(text),
    completeText: (input) => runtime.conversations.completeConversationText(input),
    refreshModels: (options) => runtime.models.refreshModels(options),
    listModels: () => runtime.models.listModels(),
    onEvent(type: string, listener: (payload: unknown) => MaybePromise<void>): () => void {
      return runtime.onEvent(type, listener)
    },
    emitEvent(type: string, payload: unknown, options?: { broadcast?: boolean }): MaybePromise<void> {
      return runtime.emitHostEvent(type, payload, options)
    },
    issueScopedProcessToken: (scope) => {
      const handle = runtime.processTokens.createScopedProcessToken(scope)
      const releaseRedaction = runtime.stash.addRedaction(handle.token)
      let disposed = false
      return {
        token: handle.token,
        principal: handle.principal,
        dispose: () => {
          if (disposed) return
          disposed = true
          handle.dispose()
          releaseRedaction()
        },
      }
    },
    resolveTurnRequest: (signal) => runtime.resolveTurnRequest(signal),
  }
}

/**
 * Trigger domain: external trigger envelopes (target resolution stays in the dispatcher).
 */
function triggerBackend(runtime: RuntimeHostBackendSource): PluginHostTriggerBackend {
  return {
    dispatchTrigger: (event) => runtime.triggers.dispatchTrigger(event),
  }
}

/**
 * Conversation domain: submissions (plain + guarded), queries, maintenance and ownership.
 */
function conversationBackend(runtime: RuntimeHostBackendSource): PluginHostConversationBackend {
  return {
    deliverAgentReport: async (id, text, opts) => {
      await runtime.conversations.deliverAgentReport(id, text, opts)
    },
    submitInputGuarded: async (id, text, opts, guard) => {
      await runtime.conversations.submitInputGuarded(id, text, opts, guard)
    },
    createConversation: (init) => runtime.conversations.createConversation(init),
    forkConversation: (id, opts) => runtime.conversations.forkConversation(id, opts),
    listConversations: (filter) => runtime.conversations.listConversations(filter),
    searchConversations: (query, options) => runtime.conversations.search(query, options),
    getConversation: (id) => runtime.conversations.getConversation(id),
    getConversationDetail: (id, options) => runtime.conversations.getConversationDetail(id, options),
    getConversationSubmission: (id, requestId) => runtime.conversations.getConversationSubmission(id, requestId),
    updateConversation: (id, patch) => runtime.conversations.updateConversation(id, patch),
    updateConversationGuarded: (id, patch, guard) => runtime.conversations.updateConversationGuarded(id, patch, guard),
    setConversationRuntimeModel: (id, target) => runtime.conversations.setConversationRuntimeModel(id, target),
    abortConversationGuarded: (id, guard) => runtime.conversations.abortConversationGuarded(id, guard),
    deleteConversationGuarded: (id, guard, opts) => runtime.conversations.deleteConversationGuarded(id, guard, opts),
    resetConversationGuarded: (id, opts, guard) => runtime.conversations.resetConversationGuarded(id, opts, guard),
    compactConversationGuarded: (id, opts, guard) => runtime.conversations.compactConversationGuarded(id, opts, guard),
    getConversationOwnership: (id) => runtime.ownership.getOwnership(id),
    manageConversation: (id, pluginId) => runtime.ownership.manage(id, pluginId),
    markConversationOwnership: (id, owner) => runtime.ownership.markOwnership(id, owner),
  }
}

/**
 * Ask domain: AskDoc creation and cancellation.
 */
function askBackend(runtime: RuntimeHostBackendSource): PluginHostAskBackend {
  return {
    createAsk: (spec) => runtime.asks.createAsk(spec),
    cancelAsk: async (askId, reason) => {
      await runtime.asks.cancelAsk(askId, reason)
    },
  }
}

/**
 * Agent domain: sub-agent spawn, gates, cross-node command execution and spawn target resolution.
 */
function agentBackend(runtime: RuntimeHostBackendSource): PluginHostAgentBackend {
  return {
    spawnAgent: (request) => runtime.agentSpawn.spawnAgent(request),
    runGate: (command, options) => runtime.agentSpawn.runGate(command, options),
    execEnv: async (req, opts) => {
      const res = await runtime.nodes.execEnv(req, undefined, opts?.signal)
      return {
        ...res,
        output: runtime.stash.redact(res.output),
      }
    },
    resolveSpawnTarget: (input) => runtime.agentSpawn.resolveSpawnTarget(input),
    listActiveSpawnExecutions: () => runtime.agentSpawn.listActiveSpawnExecutions(),
  }
}

/**
 * On-host directory of a skill summary for companion kit readers: Hub (`<dataDir>/skills/<id>`), the first
 * machine shared root holding `<root>/<id>`, or a local-node workspace (`<cwd>/.helmx/skills/<id>`);
 * `undefined` when the skill is only reachable remotely (node / remote workspace).
 */
function resolveLocalSkillDirOf(
  runtime: RuntimeHostBackendSource,
  skill: SkillSummary,
  scope: KitSyncScope,
): string | undefined {
  if (skill.source === undefined || skill.source === 'data') {
    return join(runtime.dataDir, 'skills', skill.id)
  }
  if (skill.source === 'agents') {
    for (const root of runtime.externalSkillRoots) {
      const candidate = join(root, skill.id)
      try {
        lstatSync(candidate)
        return candidate
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw err
      }
    }
    return undefined
  }
  if (skill.source === 'node') {
    if ((scope.nodeId ?? 'local') === 'local' && scope.cwd !== undefined && scope.cwd !== '') {
      return join(scope.cwd, '.helmx', 'skills', skill.id)
    }
    return undefined
  }
  return undefined
}

/**
 * Companion skill kit port (`ctx.host.kitSync`): kernel-owned coordinates plus narrow proxies to existing
 * kernel services. No kit policy lives here — manifest rules, reconciliation, the `kits-state.json` format
 * and export sanitization belong to `builtin:skill-kits`. Management / build members resolve lazily so the
 * port reflects the management provider attached during `initialize()` and report absence explicitly.
 */
function kitSyncPort(runtime: RuntimeHostBackendSource): HelmxHostKitSyncApi {
  return {
    getKitsStatePath: () => join(runtime.dataDir, 'kits-state.json'),
    getStagingRoot: () => join(runtime.dataDir, '.staging'),
    getInstalledPluginsDir: () => join(runtime.dataDir, 'installed-plugins'),
    resolveLocalSkillDir: (skill, scope) => resolveLocalSkillDirOf(runtime, skill, scope),
    listSkills: async (scope) => {
      if (scope.nodeId === undefined) return runtime.skills.list()
      const catalog = await runtime.scopedSkills.listCatalog({
        nodeId: scope.nodeId,
        ...(scope.cwd !== undefined ? { cwd: scope.cwd } : {}),
      })
      return catalog.skills
    },
    readRemoteSkillFile: async (skillId, relPath, scope) => {
      if (scope.nodeId === undefined) {
        throw new HelmxError(
          'validation_error',
          `remote skill file reads require an explicit nodeId (skill '${skillId}')`,
          400,
          { skillId },
        )
      }
      const res = await runtime.scopedSkills.readScoped({
        skillId,
        path: relPath,
        nodeId: scope.nodeId,
        ...(scope.cwd !== undefined ? { cwd: scope.cwd } : {}),
      })
      return res.text
    },
    listTemplates: () => runtime.templates.list(),
    containsSecret: (text) => runtime.stash.containsSecret(text),
    assertWritable: () => runtime.assertStorageWritable(),
    getRegisteredTiers: () => runtime.models.getRegisteredTiers(),
    isModelDisabled: (providerId, modelId) => runtime.models.isModelDisabled(providerId, modelId),
    // Management / build members resolve their port on every call (the management provider attaches during
    // `initialize()`); an unwired port yields `undefined`, which the plugin surfaces as an explicit failure.
    getManagedPluginRecord: (pluginId) => runtime.pluginManagement?.getRecord(pluginId),
    resolvePluginSourceDir: async (pluginId) => runtime.pluginManagement?.findSourceDir(pluginId),
    doctorPluginDir: async (dir) => runtime.pluginManagement?.doctor({ dir }),
    buildPluginStandaloneBundle: async (options) =>
      runtime.plugins.getBuildProvider()?.buildPluginStandaloneBundle?.(options),
  }
}

/**
 * Asset domain: Profile / skill / secret ports, conversation artifacts, and the companion skill kit port.
 */
function assetBackend(runtime: RuntimeHostBackendSource, pluginSecrets: PluginSecretStore): PluginHostAssetBackend {
  return {
    profiles: {
      list: () => runtime.profiles.list(),
      get: (id) =>
        runtime.profiles.get(id).catch((err: unknown) => {
          throw normalizeProfileBoundaryError(id, err)
        }),
      getSystem: async (id) => {
        try {
          return await runtime.profiles.getSystem(id)
        } catch (err) {
          if (err instanceof FileNotFoundError) {
            throw new HelmxError('not_found', `SYSTEM.md not found for Profile '${id}'`, 404, { profileId: id })
          }
          throw err
        }
      },
      save: (profile) => runtime.profiles.save(profile),
      directory: async (id) => profileDirectoryHelper(runtime.dataDir, id),
    },
    skills: {
      list: () => runtime.skills.list(),
      readFile: (skillId, path, options) => runtime.scopedSkills.readForHost(skillId, path, options),
      ensureSkill: (asset, pluginId) => runtime.ensurePluginSkill(asset, pluginId),
    },
    secrets: {
      get: (pluginId, key) => pluginSecrets.getPluginSecret(pluginId, key),
      set: (pluginId, key, value) => pluginSecrets.setPluginSecret(pluginId, key, value),
      delete: (pluginId, key) => pluginSecrets.deletePluginSecret(pluginId, key),
      addRedaction: (value) => runtime.stash.addRedaction(value),
    },
    listArtifacts: (conversationId) => Promise.resolve(runtime.artifacts.list(conversationId)),
    createArtifact: (conversationId, input) => runtime.conversations.createArtifact(conversationId, input),
    readArtifact: (conversationId, artifactId, options) =>
      runtime.conversations.readAuthorizedArtifact(conversationId, artifactId, options),
    kitSync: kitSyncPort(runtime),
  }
}

/**
 * Env domain: node status/tunnels, execution environments and file mechanisms.
 */
function envBackend(runtime: RuntimeHostBackendSource): PluginHostEnvBackend {
  return {
    nodeIpc: {
      isOnline: (nodeId) => runtime.envFabric.isOnline(nodeId),
      getNodeHubUrl: (nodeId) => runtime.envFabric.getNodeHubUrl(nodeId),
      nodePlatform: (nodeId) => runtime.envFabric.nodePlatformOf(nodeId),
      listNodes: () => structuredClone(runtime.nodes.listNodesSync()),
    },
    openTunnel: (nodeId, target, signal) => runtime.envFabric.openTunnel(nodeId, target, signal),
    openPipeProcess: (nodeId, input, signal) => runtime.envFabric.openPipeProcess(nodeId, input, signal),
    executionEnv: (nodeId, cwd) => runtime.envFabric.envFor(nodeId, cwd),
    withFileLock: <T>(path: string, fn: () => Promise<T>, opts?: { signal?: AbortSignal }) =>
      withFileLock(path, async () => {
        opts?.signal?.throwIfAborted()
        return fn()
      }),
    atomicWriteFile: (path, content) => atomicWriteFile(path, content),
    withTargetLock: (target, fn, opts) => runtime.envFabric.withTargetLock(target, fn, opts),
    scanNodeTree: (nodeId, rootPath, opts, signal) =>
      runtime.envFabric.scanTree(nodeId, rootPath, opts, signal),
    scopedFs: (target) => runtime.envFabric.scopedFs(target),
    readOnlyGitHistory: runtime.envFabric.readOnlyGitHistory,
    inspectNodePathUsage: (input) => runtime.agentSpawn.inspectNodePathUsage(input),
  }
}

/**
 * Human Channel domain: first-class interactive human-owned conversation port.
 */
function humanChannelBackend(runtime: RuntimeHostBackendSource): PluginHostHumanChannelBackend {
  return {
    submitInput: (conversationId, text, opts) =>
      runtime.conversations.submitInput(conversationId, text, {
        ...opts,
        origin: 'human',
      }),
    waitForInput: (conversationId, submissionId, signal) =>
      runtime.conversations.waitForInput(conversationId, submissionId, signal),
    withdrawQueuedInput: (conversationId, opts, assertBeforeCommit) =>
      runtime.conversations.withdrawQueuedInput(conversationId, opts, { assertBeforeCommit }),
    continueConversation: (conversationId, assertBeforeCommit) =>
      runtime.conversations.continueConversation(conversationId, { assertBeforeCommit }),
    abortConversation: (conversationId, assertBeforeCommit) =>
      runtime.conversations.abortConversation(conversationId, { assertBeforeCommit }),
    resetConversation: (conversationId, opts, assertBeforeCommit) =>
      runtime.conversations.resetConversation(conversationId, opts, { assertBeforeCommit }),
    compactConversation: (conversationId, opts, assertBeforeCommit) =>
      runtime.conversations.compactConversation(conversationId, opts, { assertBeforeCommit }),
    createConversation: (init) => runtime.conversations.createConversation(init),
    forkConversation: (id, opts) => runtime.conversations.forkConversation(id, opts),
    updateConversation: (conversationId, patch, assertBeforeCommit) =>
      runtime.conversations.updateConversation(conversationId, patch, { assertBeforeCommit }),
    listAsks: (conversationId, status) =>
      runtime.asks.listAsks({
        conversationId,
        ...(status !== undefined ? { status } : {}),
      }),
    getAsk: (askId) => runtime.asks.getAsk(askId),
    answerAsk: async (askId, answers, expectedStateSeq) => {
      await runtime.asks.answerAsk(askId, answers, expectedStateSeq)
    },
  }
}

/**
 * Construct the host backend interface required by `PluginHost` (`PluginHostBackend`): one adapter
 * per capability domain, composed into the flat backend shape.
 */
/**
 * Plugin-private secrets are handed in explicitly (never through the runtime facade) so no public surface
 * exposes a plaintext-capable secret store.
 */
export function createPluginHostBackend(runtime: RuntimeHostBackendSource, pluginSecrets: PluginSecretStore): PluginHostBackend {
  return {
    ...coreBackend(runtime),
    ...triggerBackend(runtime),
    ...conversationBackend(runtime),
    ...askBackend(runtime),
    ...agentBackend(runtime),
    ...assetBackend(runtime, pluginSecrets),
    ...envBackend(runtime),
    humanChannel: humanChannelBackend(runtime),
  }
}

/**
 * Construct the global durable document store port (shared by `PluginHost` docs).
 */
export function createGlobalDocumentStore(store: HelmxStore): {
  get<T>(key: string, initial: T): T
  set<T>(key: string, value: T): void
  setJson(key: string, valueJson: string): void
  deletePlugin(pluginId: string): void
  flush(): Promise<void>
} {
  return {
    get: <T>(key: string, initial: T): T => {
      const raw = store.getPluginDoc('__global', key)
      if (raw === undefined) return initial
      return JSON.parse(raw) as T
    },
    set: <T>(key: string, value: T): void => {
      store.putPluginDoc('__global', key, JSON.stringify(value), { prevalidated: true })
    },
    setJson: (key: string, valueJson: string): void => {
      store.putPluginDoc('__global', key, valueJson, { prevalidated: true })
    },
    deletePlugin: (pluginId: string): void => {
      store.deleteGlobalPluginDocs(pluginId)
    },
    flush: () => store.flushPublic(),
  }
}

/**
 * Construct the per-conversation durable storage layer required by `PluginHost` (`PluginSessionDocStore`).
 */
export function createPluginSessionDocStore(store: HelmxStore): PluginSessionDocStore {
  return {
    get: (pluginId, name, conversationId) =>
      store.getPluginSessionDoc(pluginId, name, conversationId),
    put: (pluginId, name, conversationId, valueJson) =>
      store.putPluginSessionDoc(pluginId, name, conversationId, valueJson, { prevalidated: true }),
    delete: (pluginId, name, conversationId) =>
      store.deletePluginSessionDoc(pluginId, name, conversationId),
    deletePlugin: (pluginId) => store.deletePluginSessionDocs(pluginId),
    listConversationIds: (pluginId, name) =>
      store.listPluginSessionDocConversations(pluginId, name),
    flush: () => store.flushPublic(),
  }
}

/**
 * Construct the per-plugin keyed KV storage layer required by `PluginHost` (`PluginKvStore`).
 */
export function createPluginKvStore(store: HelmxStore): PluginKvStore {
  return {
    get: (pluginId, namespace, key) => store.getPluginKv(pluginId, namespace, key),
    put: (pluginId, namespace, key, valueJson) =>
      store.putPluginKv(pluginId, namespace, key, valueJson, { prevalidated: true }),
    delete: (pluginId, namespace, key) => store.deletePluginKvKey(pluginId, namespace, key),
    list: (pluginId, namespace, opts) => store.listPluginKv(pluginId, namespace, opts),
    clearNamespace: (pluginId, namespace) => store.clearPluginKvNamespace(pluginId, namespace),
    deletePlugin: (pluginId) => store.deletePluginKv(pluginId),
    flush: () => store.flushPublic(),
  }
}
