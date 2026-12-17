/**
 * RuntimeHostBackend: adapts `KernelRuntime` to `PluginHostBackend` plus durable plugin doc/kv/session-doc stores.
 */
import { FileNotFoundError, atomicWriteFile, withFileLock } from '@helmx/env-io'
import { HelmxError, isValidProfileId, type HelmxHostKitSyncApi, type KitSyncScope, type SkillSummary } from '@helmx/protocol'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { PluginSecretStore } from '../platform-ports.js'
import type { PluginHostBackend, PluginKvStore, PluginSessionDocStore } from '../plugins/index.js'
import type { RuntimeHostBackendSource } from './runtime-types.js'
import type { HelmxStore } from './store.js'
import { profileDirectoryHelper } from './target-cwd.js'

function resolveLocalSkillDirOf(runtime: RuntimeHostBackendSource, skill: SkillSummary, scope: KitSyncScope): string | undefined {
  if (skill.source === undefined || skill.source === 'data') return join(runtime.dataDir, 'skills', skill.id)
  if (skill.source === 'agents') {
    for (const root of runtime.externalSkillRoots) {
      const candidate = join(root, skill.id)
      try { lstatSync(candidate); return candidate }
      catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; throw err }
    }
    return undefined
  }
  if (skill.source === 'node' && (scope.nodeId ?? 'local') === 'local' && scope.cwd) {
    return join(scope.cwd, '.helmx', 'skills', skill.id)
  }
  return undefined
}

function kitSyncPort(runtime: RuntimeHostBackendSource): HelmxHostKitSyncApi {
  return {
    getKitsStatePath: () => join(runtime.dataDir, 'kits-state.json'),
    getStagingRoot: () => join(runtime.dataDir, '.staging'),
    getInstalledPluginsDir: () => join(runtime.dataDir, 'installed-plugins'),
    resolveLocalSkillDir: (skill, scope) => resolveLocalSkillDirOf(runtime, skill, scope),
    listSkills: async (scope) => {
      if (scope.nodeId === undefined) return runtime.skills.list()
      return (await runtime.scopedSkills.listCatalog({ nodeId: scope.nodeId, ...(scope.cwd !== undefined ? { cwd: scope.cwd } : {}) })).skills
    },
    readRemoteSkillFile: async (skillId, relPath, scope) => {
      if (scope.nodeId === undefined) {
        throw new HelmxError('validation_error', `remote skill file reads require an explicit nodeId (skill '${skillId}')`, 400, { skillId })
      }
      return (await runtime.scopedSkills.readScoped({ skillId, path: relPath, nodeId: scope.nodeId, ...(scope.cwd !== undefined ? { cwd: scope.cwd } : {}) })).text
    },
    listTemplates: () => runtime.templates.list(),
    containsSecret: (text) => runtime.stash.containsSecret(text),
    assertWritable: () => runtime.assertStorageWritable(),
    getRegisteredTiers: () => runtime.models.getRegisteredTiers(),
    isModelDisabled: (providerId, modelId) => runtime.models.isModelDisabled(providerId, modelId),
    getManagedPluginRecord: (pluginId) => runtime.pluginManagement?.getRecord(pluginId),
    resolvePluginSourceDir: async (pluginId) => runtime.pluginManagement?.findSourceDir(pluginId),
    doctorPluginDir: async (dir) => runtime.pluginManagement?.doctor({ dir }),
    buildPluginStandaloneBundle: async (options) => runtime.plugins.getBuildProvider()?.buildPluginStandaloneBundle?.(options),
  }
}

export function createPluginHostBackend(runtime: RuntimeHostBackendSource, pluginSecrets: PluginSecretStore): PluginHostBackend {
  const { conversations, asks, models, envFabric, agentSpawn, ownership } = runtime
  return {
    isClosing: () => runtime.isClosing,
    redact: (text) => runtime.stash.redact(text),
    completeText: (input) => conversations.completeConversationText(input),
    refreshModels: (options) => models.refreshModels(options),
    listModels: () => models.listModels(),
    onEvent: ((type: string, listener: (payload: unknown) => void | Promise<void>) => runtime.onEvent(type, listener)) as PluginHostBackend['onEvent'],
    emitEvent: ((type: string, payload: unknown, options?: { broadcast?: boolean }) => runtime.emitHostEvent(type, payload, options)) as PluginHostBackend['emitEvent'],
    issueScopedProcessToken: (scope) => {
      const handle = runtime.processTokens.createScopedProcessToken(scope)
      const releaseRedaction = runtime.stash.addRedaction(handle.token)
      let disposed = false
      return {
        token: handle.token,
        principal: handle.principal,
        dispose: () => { if (!disposed) { disposed = true; handle.dispose(); releaseRedaction() } },
      }
    },
    resolveTurnRequest: (signal) => runtime.resolveTurnRequest(signal),
    dispatchTrigger: (event) => runtime.triggers.dispatchTrigger(event),

    deliverAgentReport: async (id, text, opts) => { await conversations.deliverAgentReport(id, text, opts) },
    submitInputGuarded: async (id, text, opts, guard) => { await conversations.submitInputGuarded(id, text, opts, guard) },
    createConversation: (init) => conversations.createConversation(init),
    forkConversation: (id, opts) => conversations.forkConversation(id, opts),
    listConversations: (filter) => conversations.listConversations(filter),
    searchConversations: (query, options) => conversations.search(query, options),
    getConversation: (id) => conversations.getConversation(id),
    getConversationDetail: (id, options) => conversations.getConversationDetail(id, options),
    getConversationSubmission: (id, requestId) => conversations.getConversationSubmission(id, requestId),
    updateConversation: (id, patch) => conversations.updateConversation(id, patch),
    updateConversationGuarded: (id, patch, guard) => conversations.updateConversationGuarded(id, patch, guard),
    setConversationRuntimeModel: (id, target) => conversations.setConversationRuntimeModel(id, target),
    abortConversationGuarded: (id, guard) => conversations.abortConversationGuarded(id, guard),
    deleteConversationGuarded: (id, guard, opts) => conversations.deleteConversationGuarded(id, guard, opts),
    resetConversationGuarded: (id, opts, guard) => conversations.resetConversationGuarded(id, opts, guard),
    compactConversationGuarded: (id, opts, guard) => conversations.compactConversationGuarded(id, opts, guard),
    getConversationOwnership: (id) => ownership.getOwnership(id),
    manageConversation: (id, pluginId) => ownership.manage(id, pluginId),
    markConversationOwnership: (id, owner) => ownership.markOwnership(id, owner),

    createAsk: (spec) => asks.createAsk(spec),
    cancelAsk: async (askId, reason) => { await asks.cancelAsk(askId, reason) },

    spawnAgent: (req) => agentSpawn.spawnAgent(req),
    runGate: (cmd, opts) => agentSpawn.runGate(cmd, opts),
    execEnv: async (req, opts) => {
      const res = await runtime.nodes.execEnv(req, undefined, opts?.signal)
      return { ...res, output: runtime.stash.redact(res.output) }
    },
    resolveSpawnTarget: (input) => agentSpawn.resolveSpawnTarget(input),
    listActiveSpawnExecutions: () => agentSpawn.listActiveSpawnExecutions(),

    profiles: {
      list: () => runtime.profiles.list(),
      get: (id) =>
        runtime.profiles.get(id).catch((err: unknown) => {
          throw isValidProfileId(id) ? err : new HelmxError('validation_error', `Invalid Profile ID: ${String(id)}`, 400, { profileId: id })
        }),
      getSystem: async (id) => {
        try { return await runtime.profiles.getSystem(id) }
        catch (err) {
          if (err instanceof FileNotFoundError) throw new HelmxError('not_found', `SYSTEM.md not found for Profile '${id}'`, 404, { profileId: id })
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
    createArtifact: (conversationId, input) => conversations.createArtifact(conversationId, input),
    readArtifact: (conversationId, artifactId, options) => conversations.readAuthorizedArtifact(conversationId, artifactId, options),
    kitSync: kitSyncPort(runtime),

    nodeIpc: {
      isOnline: (nodeId) => envFabric.isOnline(nodeId),
      getNodeHubUrl: (nodeId) => envFabric.getNodeHubUrl(nodeId),
      nodePlatform: (nodeId) => envFabric.nodePlatformOf(nodeId),
      listNodes: () => structuredClone(runtime.nodes.listNodesSync()),
    },
    openTunnel: (nodeId, target, signal) => envFabric.openTunnel(nodeId, target, signal),
    openPipeProcess: (nodeId, input, signal) => envFabric.openPipeProcess(nodeId, input, signal),
    executionEnv: (nodeId, cwd) => envFabric.envFor(nodeId, cwd),
    withFileLock: <T>(path: string, fn: () => Promise<T>, opts?: { signal?: AbortSignal }) =>
      withFileLock(path, async () => { opts?.signal?.throwIfAborted(); return fn() }),
    atomicWriteFile: (path, content) => atomicWriteFile(path, content),
    withTargetLock: (target, fn, opts) => envFabric.withTargetLock(target, fn, opts),
    scanNodeTree: (nodeId, rootPath, opts, signal) => envFabric.scanTree(nodeId, rootPath, opts, signal),
    scopedFs: (target) => envFabric.scopedFs(target),
    readOnlyGitHistory: envFabric.readOnlyGitHistory,
    inspectNodePathUsage: (input) => agentSpawn.inspectNodePathUsage(input),

    humanChannel: {
      submitInput: (id, text, opts) => conversations.submitInput(id, text, { ...opts, origin: 'human' }),
      waitForInput: (id, submissionId, signal) => conversations.waitForInput(id, submissionId, signal),
      withdrawQueuedInput: (id, opts, assertBeforeCommit) => conversations.withdrawQueuedInput(id, opts, { assertBeforeCommit }),
      continueConversation: (id, assertBeforeCommit) => conversations.continueConversation(id, { assertBeforeCommit }),
      abortConversation: (id, assertBeforeCommit) => conversations.abortConversation(id, { assertBeforeCommit }),
      resetConversation: (id, opts, assertBeforeCommit) => conversations.resetConversation(id, opts, { assertBeforeCommit }),
      compactConversation: (id, opts, assertBeforeCommit) => conversations.compactConversation(id, opts, { assertBeforeCommit }),
      createConversation: (init) => conversations.createConversation(init),
      forkConversation: (id, opts) => conversations.forkConversation(id, opts),
      updateConversation: (id, patch, assertBeforeCommit) => conversations.updateConversation(id, patch, { assertBeforeCommit }),
      listAsks: (conversationId, status) => asks.listAsks({ conversationId, ...(status !== undefined ? { status } : {}) }),
      getAsk: (askId) => asks.getAsk(askId),
      answerAsk: async (askId, answers, expectedStateSeq) => { await asks.answerAsk(askId, answers, expectedStateSeq) },
    },
  }
}

export function createGlobalDocumentStore(store: HelmxStore): {
  get<T>(key: string, initial: T): T
  set<T>(key: string, value: T): void
  getJson(key: string): string | undefined
  setJson(key: string, valueJson: string): void
  deletePlugin(pluginId: string): void
  flush(): Promise<void>
} {
  return {
    get: <T>(key: string, initial: T): T => {
      const raw = store.getPluginDoc('__global', key)
      return raw === undefined ? initial : (JSON.parse(raw) as T)
    },
    set: <T>(key: string, value: T): void => { store.putPluginDoc('__global', key, JSON.stringify(value), { prevalidated: true }) },
    getJson: (key) => store.getPluginDoc('__global', key),
    setJson: (key: string, valueJson: string): void => { store.putPluginDoc('__global', key, valueJson, { prevalidated: true }) },
    deletePlugin: (pluginId: string): void => { store.deleteGlobalPluginDocs(pluginId) },
    flush: () => store.flushPublic(),
  }
}

export function createPluginSessionDocStore(store: HelmxStore): PluginSessionDocStore {
  return {
    get: (pluginId, name, conversationId) => store.getPluginSessionDoc(pluginId, name, conversationId),
    put: (pluginId, name, conversationId, valueJson) => store.putPluginSessionDoc(pluginId, name, conversationId, valueJson, { prevalidated: true }),
    delete: (pluginId, name, conversationId) => store.deletePluginSessionDoc(pluginId, name, conversationId),
    deletePlugin: (pluginId) => store.deletePluginSessionDocs(pluginId),
    listConversationIds: (pluginId, name) => store.listPluginSessionDocConversations(pluginId, name),
    flush: () => store.flushPublic(),
  }
}

export function createPluginKvStore(store: HelmxStore): PluginKvStore {
  return {
    get: (pluginId, namespace, key) => store.getPluginKv(pluginId, namespace, key),
    put: (pluginId, namespace, key, valueJson) => store.putPluginKv(pluginId, namespace, key, valueJson, { prevalidated: true }),
    delete: (pluginId, namespace, key) => store.deletePluginKvKey(pluginId, namespace, key),
    list: (pluginId, namespace, opts) => store.listPluginKv(pluginId, namespace, opts),
    clearNamespace: (pluginId, namespace) => store.clearPluginKvNamespace(pluginId, namespace),
    deletePlugin: (pluginId) => store.deletePluginKv(pluginId),
    flush: () => store.flushPublic(),
  }
}
