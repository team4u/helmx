/**
 * Disposable doctor host: an ephemeral `PluginHost` over in-memory stores whose every runtime
 * `ctx.host.*` port rejects with 501 `unsupported`. The static doctor (`@helmx/plugin-build`
 * `doctorPluginDir`) uses it for its real registration dry-run; it is the one host factory the
 * external plugin management side needs from the kernel and never a live registry.
 */
import { HelmxError, type PluginBuildProvider, type PluginDoctorHost } from '@helmx/protocol';
import { compareCodeUnit } from '@helmx/protocol';
import { PluginHost } from './plugin-host.js';
import type { PluginHostBackend, PluginKvStore, PluginSessionDocStore } from './types.js';
import type { PluginDocStore } from './doc-registry.js';

/** Ephemeral in-memory doc store used during `doctor` registration checks (touches no durable storage). */
class DoctorDocStore implements PluginDocStore {
  private values = new Map<string, unknown>();
  get<T>(key: string, initial: T): T {
    return this.values.has(key) ? (structuredClone(this.values.get(key)) as T) : initial;
  }
  set<T>(key: string, value: T): void {
    this.values.set(key, structuredClone(value));
  }
  deletePlugin(pluginId: string): void {
    const prefix = `${pluginId}:`;
    for (const key of [...this.values.keys()]) {
      if (key.startsWith(prefix) && !key.slice(prefix.length).includes(':')) this.values.delete(key);
    }
  }
  async flush(): Promise<void> {}
}

/** Ephemeral in-memory sessionDoc store used during `doctor` registration checks (touches no durable storage). */
class DoctorSessionDocStore implements PluginSessionDocStore {
  private values = new Map<string, Map<string, Map<number, string>>>();
  get(pluginId: string, name: string, conversationId: number): string | undefined {
    return this.values.get(pluginId)?.get(name)?.get(conversationId);
  }
  put(pluginId: string, name: string, conversationId: number, valueJson: string): void {
    let byName = this.values.get(pluginId);
    if (!byName) {
      byName = new Map();
      this.values.set(pluginId, byName);
    }
    let byConv = byName.get(name);
    if (!byConv) {
      byConv = new Map();
      byName.set(name, byConv);
    }
    byConv.set(conversationId, valueJson);
  }
  delete(pluginId: string, name: string, conversationId: number): void {
    const byName = this.values.get(pluginId);
    const byConv = byName?.get(name);
    if (!byName || !byConv) return;
    byConv.delete(conversationId);
    if (byConv.size === 0) byName.delete(name);
    if (byName.size === 0) this.values.delete(pluginId);
  }
  deletePlugin(pluginId: string): void {
    this.values.delete(pluginId);
  }
  listConversationIds(pluginId: string, name: string): number[] {
    const byConv = this.values.get(pluginId)?.get(name);
    return byConv ? [...byConv.keys()].sort((a, b) => a - b) : [];
  }
  async flush(): Promise<void> {}
}

/** Ephemeral in-memory KV store used during `doctor` registration checks (touches no durable storage). */
class DoctorKvStore implements PluginKvStore {
  private values = new Map<string, Map<string, Map<string, { valueJson: string; updatedAt: number }>>>();
  get(pluginId: string, namespace: string, key: string) {
    const entry = this.values.get(pluginId)?.get(namespace)?.get(key);
    return entry ? { ...entry } : undefined;
  }
  put(pluginId: string, namespace: string, key: string, valueJson: string): number {
    let byNs = this.values.get(pluginId);
    if (!byNs) {
      byNs = new Map();
      this.values.set(pluginId, byNs);
    }
    let byKey = byNs.get(namespace);
    if (!byKey) {
      byKey = new Map();
      byNs.set(namespace, byKey);
    }
    const updatedAt = Date.now();
    byKey.set(key, { valueJson, updatedAt });
    return updatedAt;
  }
  delete(pluginId: string, namespace: string, key: string): boolean {
    return this.values.get(pluginId)?.get(namespace)?.delete(key) ?? false;
  }
  list(pluginId: string, namespace: string, opts?: { prefix?: string; limit?: number; cursor?: string }) {
    const byKey = this.values.get(pluginId)?.get(namespace);
    if (!byKey) return { items: [] };
    const keys = [...byKey.keys()]
      .filter((k) => (opts?.prefix === undefined || k.startsWith(opts.prefix)) && (opts?.cursor === undefined || compareCodeUnit(k, opts.cursor) > 0))
      .sort(compareCodeUnit);
    const hasMore = opts?.limit !== undefined && keys.length > opts.limit;
    const pageKeys = hasMore ? keys.slice(0, opts.limit) : keys;
    const items: Array<{ key: string; valueJson: string; updatedAt: number }> = [];
    for (const key of pageKeys) {
      const entry = byKey.get(key);
      if (entry !== undefined) items.push({ key, ...entry });
    }
    const lastItem = items[items.length - 1];
    return { items, ...(hasMore && lastItem !== undefined ? { nextCursor: lastItem.key } : {}) };
  }
  clearNamespace(pluginId: string, namespace: string): void {
    this.values.get(pluginId)?.delete(namespace);
  }
  deletePlugin(pluginId: string): void {
    this.values.delete(pluginId);
  }
  async flush(): Promise<void> {}
}

/**
 * Typed Doctor host backend stub: every runtime `ctx.host.*` capability throws 501 `unsupported`
 * explicitly (no `Proxy`, no `as unknown as` casts, never mocks data). Only structural primitives needed
 * during dry-run registration (`isClosing`, identity `redact`, no-op `onEvent`/`emitEvent`, `withFileLock`,
 * and empty `listActiveSpawnExecutions`) are active.
 */
function doctorBackend(): PluginHostBackend {
  const unavailable = (what: string): never => {
    throw new HelmxError(
      'unsupported',
      `Doctor static check does not provide host runtime capability '${what}' (plugins must not invoke host ports at top level of definePlugin)`,
      501,
    );
  };
  return {
    isClosing: () => false,
    redact: (text: string) => text,
    listActiveSpawnExecutions: () => [],
    onEvent: () => () => {},
    emitEvent: () => {},
    issueScopedProcessToken: () => unavailable('host.issueScopedProcessToken'),
    resolveTurnRequest: () => unavailable('host.resolveTurnRequest'),
    withFileLock: <T,>(_path: string, fn: () => Promise<T>): Promise<T> => fn(),
    nodeIpc: undefined,
    openTunnel: undefined,
    openPipeProcess: undefined,
    profiles: {
      list: () => unavailable('host.profiles.list'),
      get: () => unavailable('host.profiles.get'),
      getSystem: () => unavailable('host.profiles.getSystem'),
      save: () => unavailable('host.profiles.save'),
      directory: () => unavailable('host.profiles.directory'),
    },
    skills: {
      list: () => unavailable('host.skills.list'),
      readFile: () => unavailable('host.skills.readFile'),
      ensureSkill: () => unavailable('host.skills.ensureSkill'),
    },
    secrets: {
      get: () => unavailable('host.secrets.get'),
      set: () => unavailable('host.secrets.set'),
      delete: () => unavailable('host.secrets.delete'),
      addRedaction: () => unavailable('host.secrets.addRedaction'),
    },
    dispatchTrigger: () => unavailable('host.dispatchTrigger'),
    deliverAgentReport: () => unavailable('host.deliverAgentReport'),
    submitInputGuarded: () => unavailable('host.submitInputGuarded'),
    createConversation: () => unavailable('host.createConversation'),
    forkConversation: () => unavailable('host.forkConversation'),
    listConversations: () => unavailable('host.listConversations'),
    searchConversations: () => unavailable('host.searchConversations'),
    getConversation: () => unavailable('host.getConversation'),
    getConversationDetail: () => unavailable('host.getConversationDetail'),
    getConversationSubmission: () => unavailable('host.getConversationSubmission'),
    updateConversation: () => unavailable('host.updateConversation'),
    updateConversationGuarded: () => unavailable('host.updateConversationGuarded'),
    setConversationRuntimeModel: () => unavailable('host.setConversationRuntimeModel'),
    abortConversationGuarded: () => unavailable('host.abortConversationGuarded'),
    deleteConversationGuarded: () => unavailable('host.deleteConversationGuarded'),
    resetConversationGuarded: () => unavailable('host.resetConversationGuarded'),
    compactConversationGuarded: () => unavailable('host.compactConversationGuarded'),
    humanChannel: {
      submitInput: () => unavailable('channel.submitInput'),
      waitForInput: () => unavailable('channel.waitForInput'),
      withdrawQueuedInput: () => unavailable('channel.withdrawQueuedInput'),
      continueConversation: () => unavailable('channel.continueConversation'),
      abortConversation: () => unavailable('channel.abortConversation'),
      resetConversation: () => unavailable('channel.resetConversation'),
      compactConversation: () => unavailable('channel.compactConversation'),
      createConversation: () => unavailable('channel.createConversation'),
      forkConversation: () => unavailable('channel.forkConversation'),
      updateConversation: () => unavailable('channel.updateConversation'),
      listAsks: () => unavailable('channel.listAsks'),
      getAsk: () => unavailable('channel.getAsk'),
      answerAsk: () => unavailable('channel.answerAsk'),
    },
    getConversationOwnership: () => unavailable('host.getConversationOwnership'),
    markConversationOwnership: () => unavailable('host.markConversationOwnership'),
    spawnAgent: () => unavailable('host.spawnAgent'),
    runGate: () => unavailable('host.runGate'),
    resolveSpawnTarget: () => unavailable('host.resolveSpawnTarget'),
    inspectNodePathUsage: () => unavailable('host.inspectNodePathUsage'),
    atomicWriteFile: () => unavailable('host.atomicWriteFile'),
    withTargetLock: () => unavailable('host.withTargetLock'),
    scanNodeTree: () => unavailable('host.scanNodeTree'),
    scopedFs: () => unavailable('host.scopedFs'),
    readOnlyGitHistory: {
      detectRepo: () => unavailable('host.readOnlyGitHistory.detectRepo'),
      listFileHistory: () => unavailable('host.readOnlyGitHistory.listFileHistory'),
      readFileRevision: () => unavailable('host.readOnlyGitHistory.readFileRevision'),
      initRepo: () => unavailable('host.readOnlyGitHistory.initRepo'),
      commitPaths: () => unavailable('host.readOnlyGitHistory.commitPaths'),
    },
    refreshModels: () => unavailable('host.refreshModels'),
    listModels: () => unavailable('host.listModels'),
    completeText: () => unavailable('host.completeText'),
    executionEnv: () => unavailable('host.executionEnv'),
    execEnv: () => unavailable('host.execEnv'),
    listArtifacts: () => unavailable('host.listArtifacts'),
    createArtifact: () => unavailable('host.createArtifact'),
    readArtifact: () => unavailable('host.readArtifact'),
    createAsk: () => unavailable('host.createAsk'),
    cancelAsk: () => unavailable('host.cancelAsk'),
    manageConversation: () => unavailable('host.manageConversation'),
  };
}


/**
 * Creates an ephemeral dry-run host rooted at `dataDir` (a caller-owned scratch directory): real
 * `register` / `list` / `dispose` semantics with no durable storage and no runtime host ports.
 */
export function createPluginDoctorHost(
  dataDir: string,
  buildProvider?: PluginBuildProvider,
): PluginDoctorHost {
  return new PluginHost({
    dataDir,
    host: doctorBackend(),
    docs: new DoctorDocStore(),
    sessionDocs: new DoctorSessionDocStore(),
    kv: new DoctorKvStore(),
    deferServices: true,
    ...(buildProvider !== undefined ? { buildProvider } : {}),
  });
}
