/**
 * RuntimeHostBackend: adapts `KernelRuntime` to `PluginHostBackend` plus durable plugin doc/kv/session-doc stores.
 */
import { FileNotFoundError, atomicWriteFile, withFileLock } from '@helmx/env-io'
import { HelmxError, isValidProfileId, pickDefinedFields, type HelmxHostAssetSources, type SkillSummary } from '@helmx/protocol'
import { join } from 'node:path'
import type { PluginSecretStore } from '../platform-ports.js'
import type { PluginDocStore, PluginHostBackend, PluginKvStore, PluginSessionDocStore } from '../plugins/index.js'
import { createConversationReader } from './conversation-service/resource-access.js'
import { nodeHubUrl } from './tools/managed-env.js'
import type { RuntimeHostBackendSource } from './runtime-types.js'
import type { HelmxStore } from './store.js'
import { profileDirectoryHelper } from './target-cwd.js'

function assetSourcesPort(runtime: RuntimeHostBackendSource): HelmxHostAssetSources {
  // Associate each catalog result with its resolved directory for the lifetime of that result.
  const resolved = new WeakMap<SkillSummary, { directory?: string; readRemoteFile?: (path: string) => Promise<string> }>()
  return {
    getHubDataDir: () => runtime.dataDir,
    getStagingRoot: () => join(runtime.dataDir, '.staging'),
    getInstalledPluginsDir: () => join(runtime.dataDir, 'installed-plugins'),
    resolveLocalSkillDir: (skill) => resolved.get(skill)?.directory,
    listSkills: async (scope, conversationId) => (await runtime.scopedSkills.listSkillSources(scope, conversationId)).map((entry) => {
      resolved.set(entry.summary, entry)
      return entry.summary
    }),
    readRemoteSkillFile: async (skill, relPath) => {
      const read = resolved.get(skill)?.readRemoteFile
      if (read === undefined) throw new HelmxError('validation_error', `skill '${skill.id}' was not resolved as a remote skill`, 400)
      return read(relPath)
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

export function createPluginHostBackend(runtime: RuntimeHostBackendSource, pluginSecrets: PluginSecretStore, resourceAccess: PluginHostBackend['resourceAccess']): PluginHostBackend {
  const { conversations, asks, models, envFabric, agentSpawn, ownership } = runtime
  const read = createConversationReader(conversations)
  return {
    resourceAccess,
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

    waitForInput: (id, submissionId, signal) => conversations.waitForInput(id, submissionId, signal),
    deliverAgentReport: async (id, text, opts, pluginId) => { await conversations.deliverAgentReport(id, text, opts, pluginId) },
    submitInputGuarded: async (id, text, opts, guard) => {
      const input = pickDefinedFields(opts ?? {}, 'attachments', 'references', 'model', 'thinkingLevel', 'whenBusy', 'whenIdle', 'meta', 'requestId')
      await conversations.submitInputGuarded(id, text, { ...input, origin: 'agent' }, guard)
    },
    createConversation: (init, startingOwner) => conversations.createConversation(init, 'agent', startingOwner),
    forkConversation: (id, opts) => conversations.forkConversation(id, opts),
    listConversations: (filter) => conversations.listConversations(filter),
    visitConversations: (options) => conversations.visitConversations(options),
    searchConversations: (query, options) => conversations.search(query, options),
    getConversation: (id) => conversations.getConversation(id),
    isConversationBusy: (id) => {
      conversations.guardConversationRead(id)
      return conversations.deletingModeOf(id) !== undefined || conversations.isConversationBusy(id)
    },
    getConversationDetail: (id, options) => read(id, () => conversations.getConversationDetail(id, options)),
    getConversationSubmission: (id, requestId) => read(id, () => conversations.getConversationSubmission(id, requestId)),
    updateConversation: (id, patch) => conversations.updateConversation(id, patch),
    updateConversationGuarded: (id, patch, guard) => conversations.updateConversationGuarded(id, patch, guard),
    setConversationRuntimeModel: (id, target) => conversations.setConversationRuntimeModel(id, target),
    abortAgentSubmission: (id, requestId, seq) => conversations.abortAgentSubmission(id, requestId, seq),
    abortConversationGuarded: (id, guard) => conversations.abortConversationGuarded(id, guard),
    deleteConversationGuarded: (id, guard, opts) => conversations.deleteConversationGuarded(id, guard, opts),
    resetConversationGuarded: (id, opts, guard) => conversations.resetConversationGuarded(id, opts, guard),
    compactConversationGuarded: (id, opts, guard) => conversations.compactConversationGuarded(id, opts, guard),
    getConversationOwnership: (id) => {
      conversations.guardConversationRead(id)
      return ownership.getOwnership(id)
    },
    manageConversation: (id, pluginId, options) => ownership.manage(id, pluginId, options),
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
      list: () => runtime.scopedSkills.listHub(),
      readFile: (skillId, path, options) => runtime.scopedSkills.readForHost(skillId, path, options),
      ensureSkill: (asset, pluginId) => runtime.ensurePluginSkill(asset, pluginId),
      forgetManagedOwner: (pluginId) => runtime.skills.forgetManagedOwner(pluginId),
    },
    secrets: {
      get: (pluginId, key) => pluginSecrets.getPluginSecret(pluginId, key),
      set: (pluginId, key, value) => pluginSecrets.setPluginSecret(pluginId, key, value),
      delete: (pluginId, key) => pluginSecrets.deletePluginSecret(pluginId, key),
      addRedaction: (value) => runtime.stash.addRedaction(value),
    },
    listArtifacts: (id) => read(id, () => runtime.artifacts.list(id)),
    createArtifact: (conversationId, input) => conversations.createArtifact(conversationId, input),
    readArtifact: (conversationId, artifactId, options) => conversations.readAuthorizedArtifact(conversationId, artifactId, options),
    assetSources: assetSourcesPort(runtime),

    nodeIpc: {
      isOnline: (nodeId) => envFabric.isOnline(nodeId),
      getNodeHubUrl: (nodeId) => nodeHubUrl(runtime, nodeId),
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
      answerAsk: async (askId, response) => { await asks.answerAsk(askId, response) },
    },
  }
}

export function createGlobalDocumentStore(store: HelmxStore): Required<PluginDocStore> {
  const getJson = (key: string) => store.getPluginDoc('__global', key)
  const setJson = (key: string, value: string) => { store.putPluginDoc('__global', key, value, { prevalidated: true }) }
  return {
    get: <T>(key: string, initial: T): T => {
      const raw = getJson(key)
      return raw === undefined ? initial : (JSON.parse(raw) as T)
    },
    set: (key, value) => setJson(key, JSON.stringify(value)),
    getJson,
    setJson,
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
