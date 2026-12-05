/**
 * host-api: constructs the plugin-facing `ctx.host` facade, forwarding explicitly to backend ports
 * and grouped by the protocol capability domains (`HelmxHostApi` slices): Core / Trigger /
 * Conversation / Ask / Agent / Action / Asset / Env.
 */
import {
  HelmxError,
  type ActionManifest,
  type HelmxAgentReportOptions,
  type HelmxHostApi,
  type HelmxHostKitSyncApi,
  type HelmxHostOpenPipeProcessPort,
  type HelmxHostOpenTunnelPort,
  type MaybePromise,
  type NodeTunnelTarget,
  type OpenPipeProcessInput,
  type PluginActionContext,
  type PluginSummary,
  type PluginUiContribution,
  type ScopedNodeFs,
  type TargetPathRef,
} from '@helmx/protocol';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { redactJsonValue } from '@helmx/protocol';
import { idempotentRelease } from './shared.js';
import type { PluginTaskTracker } from './tracking.js';
import {
  STOP_WINDOW_HOST_CALLS,
  type PluginHostBackend,
  type PluginHostOptionalFunctionPort,
  type PluginHostOptionalFunctionPortCall,
  type PluginHostOptions,
  type PluginState,
} from './types.js';

export interface HostApiDependencies {
  backend: PluginHostBackend;
  tracker: PluginTaskTracker;
  /** Only `redactText` is consumed here (applied to `ctx.host.invokeAction` outputs). */
  options: Pick<PluginHostOptions, 'redactText'>;
  plugins: Map<string, PluginState>;
  list(): PluginSummary[];
  listUi(): PluginUiContribution[];
  listActions(): ActionManifest[];
  invokeAction(
    targetPluginId: string,
    actionId: string,
    input: unknown,
    context?: PluginActionContext,
  ): Promise<unknown>;
  prepareAction(
    targetPluginId: string,
    actionId: string,
    input: unknown,
    context?: PluginActionContext,
  ): { idempotent: boolean };
  assertContextUsable(state: PluginState, epoch: number, what: string): void;
}

/**
 * Controlled `ExecutionEnv` proxy: validates epoch on every method call (invalidated on disable/re-enable)
 * and tracks async calls via `PluginTaskTracker`, preserving full `ExecutionEnv` method signatures.
 */
function createControlledExecutionEnv(
  state: PluginState,
  epoch: number,
  env: ExecutionEnv,
  deps: Pick<HostApiDependencies, 'assertContextUsable' | 'tracker'>,
): ExecutionEnv {
  const pluginId = state.definition.id;
  return new Proxy(env, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      const name = String(prop);
      const fn = value as (...args: unknown[]) => unknown;
      const wrapped = (...args: unknown[]): unknown => {
        deps.assertContextUsable(state, epoch, `host.executionEnv.${name}`);
        const result = fn.apply(target, args);
        if (result instanceof Promise) {
          return deps.tracker.withTask(pluginId, `host.executionEnv.${name}`, () => result);
        }
        return result;
      };
      Object.defineProperty(wrapped, 'name', { value: name, configurable: true });
      return wrapped;
    },
  });
}

function createControlledScopedNodeFs(
  state: PluginState,
  epoch: number,
  fs: ScopedNodeFs,
  deps: Pick<HostApiDependencies, 'assertContextUsable' | 'tracker'>,
): ScopedNodeFs {
  const pluginId = state.definition.id;
  const run = <T>(name: string, op: () => Promise<T>): Promise<T> => {
    deps.assertContextUsable(state, epoch, `host.scopedFs.${name}`);
    return deps.tracker.withTask(pluginId, `host.scopedFs.${name}`, op);
  };
  return {
    nodeId: fs.nodeId,
    rootPath: fs.rootPath,
    canonicalRoot: (signal) => run('canonicalRoot', () => fs.canonicalRoot(signal)),
    stat: (relPath, signal) => run('stat', () => fs.stat(relPath, signal)),
    readText: (relPath, opts) => run('readText', () => fs.readText(relPath, opts)),
    writeTextCas: (relPath, content, opts) => run('writeTextCas', () => fs.writeTextCas(relPath, content, opts)),
    createExclusive: (relPath, content, opts) => run('createExclusive', () => fs.createExclusive(relPath, content, opts)),
    writeBinary: (relPath, bytes, opts) => run('writeBinary', () => fs.writeBinary(relPath, bytes, opts)),
    openBinaryStream: (relPath, opts) => run('openBinaryStream', () => fs.openBinaryStream(relPath, opts)),
    removeFile: (relPath, opts) => run('removeFile', () => fs.removeFile(relPath, opts)),
    listDir: (relDirPath, signal) => run('listDir', () => fs.listDir(relDirPath, signal)),
    scanTree: (opts, signal) => run('scanTree', () => fs.scanTree(opts, signal)),
  };
}

/**
 * Constructs `ctx.host`: forwards every method to backend ports, wraps lifecycle resources
 * (`manageConversation` / `onEvent` / `secrets.addRedaction`) with epoch guards and idempotent release,
 * and tracks in-flight calls in `PluginTaskTracker`. Optional backend function ports are produced by
 * `optionalPort` (late-bound, explicit 501); `nodeIpc` / `openTunnel` keep their bespoke 501 codes.
 */
export interface NormalizedAgentReportOptions {
  readonly requestId: string
  readonly whenBusy: 'followUp' | 'steer'
  readonly meta: {
    readonly renderer: string
    readonly [key: string]: unknown
  }
}

/** Validates and normalizes `deliverAgentReport` options at both host and service boundaries. */
export function normalizeAgentReportOptions(
  conversationId: number,
  text: string,
  opts: HelmxAgentReportOptions,
): NormalizedAgentReportOptions {
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
    throw new HelmxError(
      'validation_error',
      `invalid conversationId: ${String(conversationId)}`,
      400,
    )
  }
  if (typeof text !== 'string') {
    throw new HelmxError('validation_error', 'deliverAgentReport text must be a string', 400)
  }
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new HelmxError(
      'validation_error',
      'deliverAgentReport requires an options object',
      400,
    )
  }
  const raw = opts as unknown as Record<string, unknown>
  if (raw.replaceFromEntryId !== undefined) {
    throw new HelmxError(
      'validation_error',
      'deliverAgentReport does not support replaceFromEntryId',
      400,
    )
  }
  if (raw.attachments !== undefined) {
    throw new HelmxError(
      'validation_error',
      'deliverAgentReport does not support attachments',
      400,
    )
  }
  if (raw.origin !== undefined) {
    throw new HelmxError(
      'validation_error',
      'deliverAgentReport locks origin to agent and rejects caller-supplied origin',
      400,
    )
  }
  if (typeof raw.requestId !== 'string' || raw.requestId.trim().length === 0) {
    throw new HelmxError(
      'validation_error',
      'deliverAgentReport requires a non-empty string requestId',
      400,
    )
  }
  let whenBusy: 'followUp' | 'steer' = 'followUp'
  if (raw.whenBusy !== undefined) {
    if (raw.whenBusy !== 'followUp' && raw.whenBusy !== 'steer') {
      throw new HelmxError(
        'validation_error',
        "deliverAgentReport whenBusy only accepts 'followUp' or 'steer'",
        400,
      )
    }
    whenBusy = raw.whenBusy
  }
  const rawMeta = raw.meta
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) {
    throw new HelmxError(
      'validation_error',
      'deliverAgentReport requires a meta object',
      400,
    )
  }
  const metaRecord = rawMeta as Record<string, unknown>
  if (typeof metaRecord.renderer !== 'string' || metaRecord.renderer.trim().length === 0) {
    throw new HelmxError(
      'validation_error',
      'deliverAgentReport requires a non-empty string meta.renderer',
      400,
    )
  }
  return {
    requestId: raw.requestId,
    whenBusy,
    meta: {
      ...metaRecord,
      renderer: metaRecord.renderer,
    },
  }
}

/**
 * Wraps the companion skill kit port: every member is guarded (and tracked when async) per call. The backend
 * port is resolved at call time (never captured at wrap time) so a host may install it after registration;
 * an unwired port rejects every member with explicit 501 `not_supported` — never a silent fallback.
 */
function wrapKitSyncPort(
  backend: PluginHostBackend,
  guard: (what: string) => void,
  tracked: <T>(what: string, op: () => Promise<T>) => Promise<T>,
): HelmxHostKitSyncApi {
  const what = (member: string): string => `host.kitSync.${member}`
  const sync = <Args extends unknown[], T>(member: string, fn: (port: HelmxHostKitSyncApi, ...args: Args) => T) =>
    ((...args: Args): T => {
      guard(what(member))
      const port = backend.kitSync
      if (port === undefined) {
        throw new HelmxError('not_supported', `Current host has not wired companion skill kit support (${what(member)})`, 501)
      }
      return fn(port, ...args)
    }) as (...args: Args) => T
  const asyncMember = <Args extends unknown[], T>(
    member: string,
    fn: (port: HelmxHostKitSyncApi, ...args: Args) => Promise<T>,
  ) =>
    ((...args: Args): Promise<T> =>
      tracked(what(member), () => {
        const port = backend.kitSync
        if (port === undefined) {
          throw new HelmxError('not_supported', `Current host has not wired companion skill kit support (${what(member)})`, 501)
        }
        return fn(port, ...args)
      })) as (...args: Args) => Promise<T>
  return {
    getKitsStatePath: sync('getKitsStatePath', (port) => port.getKitsStatePath()),
    getStagingRoot: sync('getStagingRoot', (port) => port.getStagingRoot()),
    getInstalledPluginsDir: sync('getInstalledPluginsDir', (port) => port.getInstalledPluginsDir()),
    resolveLocalSkillDir: sync('resolveLocalSkillDir', (port, skill, scope) => port.resolveLocalSkillDir(skill, scope)),
    listSkills: asyncMember('listSkills', (port, scope) => port.listSkills(scope)),
    readRemoteSkillFile: asyncMember('readRemoteSkillFile', (port, skillId, relPath, scope) =>
      port.readRemoteSkillFile(skillId, relPath, scope),
    ),
    listTemplates: asyncMember('listTemplates', (port) => port.listTemplates()),
    containsSecret: sync('containsSecret', (port, text) => port.containsSecret(text)),
    assertWritable: sync('assertWritable', (port) => port.assertWritable()),
    getRegisteredTiers: sync('getRegisteredTiers', (port) => port.getRegisteredTiers()),
    isModelDisabled: sync('isModelDisabled', (port, providerId, modelId) => port.isModelDisabled(providerId, modelId)),
    getManagedPluginRecord: sync('getManagedPluginRecord', (port, pluginId) => port.getManagedPluginRecord(pluginId)),
    resolvePluginSourceDir: asyncMember('resolvePluginSourceDir', (port, pluginId) => port.resolvePluginSourceDir(pluginId)),
    doctorPluginDir: asyncMember('doctorPluginDir', (port, dir) => port.doctorPluginDir(dir)),
    buildPluginStandaloneBundle: asyncMember('buildPluginStandaloneBundle', (port, options) =>
      port.buildPluginStandaloneBundle(options),
    ),
  }
}

export function wrapHostApi(
  state: PluginState,
  epoch: number,
  deps: HostApiDependencies,
): HelmxHostApi {
  const pluginId = state.definition.id;
  const backend = deps.backend;

  /**
   * Epoch/lifecycle guard per host call.
   * During `stopWindow`, only `STOP_WINDOW_HOST_CALLS` (reads, cancellations, cleanup IPC, final events)
   * are allowed through — including during host `dispose`; all new-work entry points are rejected.
   */
  const guard = (what: string): void => {
    if (
      state.stopWindow &&
      STOP_WINDOW_HOST_CALLS.has(what) &&
      deps.plugins.get(pluginId) === state &&
      state.epoch === epoch
    ) {
      return;
    }
    deps.assertContextUsable(state, epoch, what);
  };

  /** Wraps async host calls with lifecycle guard + `PluginTaskTracker` tracking. */
  const tracked = <T>(what: string, op: () => Promise<T>): Promise<T> => {
    guard(what);
    return deps.tracker.withTask(pluginId, what, op);
  };

  const acquire =
    (what: string) =>
    (acquireFn: () => () => void): (() => void) => {
      guard(what);
      const release = idempotentRelease(acquireFn());
      state.hostReleases.add(release);
      return () => {
        state.hostReleases.delete(release);
        release();
      };
    };

  /** 501 diagnostics for conversation-scoped optional ports: report the target conversation. */
  const conversationScope = (id: number): Record<string, unknown> => ({ conversationId: id });

  /**
   * Optional backend function port (`PluginHostOptionalFunctionPort`): resolved from the backend at
   * call time (never captured at wrap time, so a backend may install the port after registration) and
   * invoked bound to it. An unwired port rejects with explicit 501 `not_supported` — never a silent
   * fallback to a sibling port. Every call passes the lifecycle guard and task tracking.
   */
  const optionalPort = <K extends PluginHostOptionalFunctionPort>(
    name: K,
    label: string,
    details?: (...args: Parameters<PluginHostOptionalFunctionPortCall<K>>) => Record<string, unknown>,
  ): HelmxHostApi[K] => {
    const what = `host.${name}`;
    return ((...args: Parameters<PluginHostOptionalFunctionPortCall<K>>) => {
      guard(what);
      const port = backend[name];
      if (port === undefined) {
        throw new HelmxError('not_supported', `Current host has not wired ${label} (${what})`, 501, details?.(...args));
      }
      return deps.tracker.withTask(pluginId, what, () => Promise.resolve(Reflect.apply(port, backend, args)));
    }) as HelmxHostApi[K];
  };

  // Members are grouped by the protocol capability domains (`HelmxHostApi` slices); the flat shape of
  // `ctx.host` is unchanged. Required ports forward inline; optional ports go through `optionalPort`.
  return {
    // Core
    get isClosing() {
      return backend.isClosing();
    },
    redact: (text) => {
      guard('host.redact');
      return backend.redact(text);
    },
    completeText: (input) => tracked('host.completeText', () => backend.completeText(input)),
    refreshModels: (options) => tracked('host.refreshModels', () => backend.refreshModels(options)),
    listModels: optionalPort('listModels', 'model catalog reading'),
    onEvent(type: string, listener: (payload: unknown) => MaybePromise<void>): () => void {
      return acquire(`host.onEvent:${type}`)(() =>
        backend.onEvent(type, (payload: unknown) =>
          deps.tracker.withTask(pluginId, `event:${type}`, async () => {
            await listener(payload);
          }),
        ),
      );
    },
    emitEvent(type: string, payload: unknown, options?: { broadcast?: boolean }): MaybePromise<void> {
      guard('host.emitEvent');
      return backend.emitEvent(type, payload, options);
    },

    // Trigger
    dispatchTrigger: (event) => {
      guard('host.dispatchTrigger');
      return deps.tracker.withTask(pluginId, 'host.dispatchTrigger', () =>
        Promise.resolve(backend.dispatchTrigger(event)),
      );
    },

    // Conversation (guarded mutation ports stay kernel-enforced for internal background GC: unwired -> explicit 501)
    deliverAgentReport: (id, text, opts) =>
      tracked('host.deliverAgentReport', async () => {
        const normalized = normalizeAgentReportOptions(id, text, opts);
        await backend.deliverAgentReport(id, text, normalized);
      }),
    submitInputGuarded: optionalPort('submitInputGuarded', 'guarded input submission', conversationScope),
    createConversation: (init) =>
      tracked('host.createConversation', () => backend.createConversation(init)),
    forkConversation: (id, opts) =>
      tracked('host.forkConversation', () => backend.forkConversation(id, opts)),
    listConversations: (filter) => {
      guard('host.listConversations');
      return backend.listConversations(filter);
    },
    searchConversations: optionalPort('searchConversations', 'conversation search'),
    getConversation: (id) => {
      guard('host.getConversation');
      return backend.getConversation(id);
    },
    getConversationDetail: (id, options) =>
      tracked('host.getConversationDetail', () => backend.getConversationDetail(id, options)),
    getConversationSubmission: optionalPort('getConversationSubmission', 'durable submission lookup', conversationScope),
    updateConversation: (id, patch) =>
      tracked('host.updateConversation', () => backend.updateConversation(id, patch)),
    updateConversationGuarded: optionalPort('updateConversationGuarded', 'guarded conversation update', conversationScope),
    setConversationRuntimeModel: optionalPort(
      'setConversationRuntimeModel',
      'runtime model switching',
      conversationScope,
    ),
    abortConversationGuarded: optionalPort('abortConversationGuarded', 'guarded abort', conversationScope),
    deleteConversationGuarded: optionalPort('deleteConversationGuarded', 'guarded conversation deletion', conversationScope),
    resetConversationGuarded: optionalPort('resetConversationGuarded', 'guarded context reset', conversationScope),
    compactConversationGuarded: optionalPort('compactConversationGuarded', 'guarded manual compaction', conversationScope),
    getConversationOwnership: (id) => {
      guard('host.getConversationOwnership');
      return backend.getConversationOwnership(id);
    },
    manageConversation: (id) =>
      acquire('host.manageConversation')(() => backend.manageConversation(id, pluginId)),
    markConversationOwnership: (id, owner) => {
      guard('host.markConversationOwnership');
      backend.markConversationOwnership(id, owner);
    },

    // Ask
    createAsk: (spec) => tracked('host.createAsk', () => backend.createAsk(spec)),
    cancelAsk: (askId, reason) => tracked('host.cancelAsk', () => backend.cancelAsk(askId, reason)),

    // Agent
    spawnAgent: (request) => {
      guard('host.spawnAgent');
      return deps.tracker.withTask(pluginId, 'host.spawnAgent', () =>
        Promise.resolve(backend.spawnAgent(request)),
      );
    },
    runGate: (command, options) => tracked('host.runGate', () => backend.runGate(command, options)),
    execEnv: async (req, opts) => {
      guard('host.execEnv');
      return deps.tracker.withTask(pluginId, 'host.execEnv', () =>
        Promise.resolve(backend.execEnv(req, opts)),
      );
    },
    resolveSpawnTarget: (input) => tracked('host.resolveSpawnTarget', () => backend.resolveSpawnTarget(input)),
    listActiveSpawnExecutions: () => {
      guard('host.listActiveSpawnExecutions');
      return backend.listActiveSpawnExecutions();
    },

    // Action (served by PluginHost itself; never forwarded to the backend)
    prepareAction: (targetPluginId, actionId, input, context) => {
      guard('host.prepareAction');
      return deps.prepareAction(targetPluginId, actionId, input, context);
    },
    invokeAction: async (targetPluginId, actionId, input, context) => {
      guard('host.invokeAction');
      const raw = await deps.tracker.withTask(pluginId, `host.invokeAction:${targetPluginId}.${actionId}`, () =>
        Promise.resolve(deps.invokeAction(targetPluginId, actionId, input, context)),
      );
      const redactText = deps.options.redactText;
      return redactText ? redactJsonValue(raw, redactText) : raw;
    },
    listActions: () => {
      guard('host.listActions');
      return deps.listActions();
    },
    listPlugins: () => {
      guard('host.listPlugins');
      return deps.list();
    },
    listUi: () => {
      guard('host.listUi');
      return deps.listUi();
    },

    // Asset
    profiles: {
      list: () => tracked('host.profiles.list', () => backend.profiles.list()),
      get: (id) => tracked('host.profiles.get', () => backend.profiles.get(id)),
      getSystem: (id) => tracked('host.profiles.getSystem', () => backend.profiles.getSystem(id)),
      save: (profile) => tracked('host.profiles.save', () => backend.profiles.save(profile)),
      directory: (id) => tracked('host.profiles.directory', () => backend.profiles.directory(id)),
    },
    skills: {
      list: () => tracked('host.skills.list', () => backend.skills.list()),
      readFile: (skillId, path, options) =>
        tracked('host.skills.readFile', () => backend.skills.readFile(skillId, path, options)),
      ensureSkill: (asset) => tracked('host.skills.ensureSkill', () => backend.skills.ensureSkill(asset, pluginId)),
    },
    secrets: {
      get: (key) => tracked('host.secrets.get', () => backend.secrets.get(pluginId, key)),
      set: (key, value) => tracked('host.secrets.set', () => backend.secrets.set(pluginId, key, value)),
      delete: (key) => tracked('host.secrets.delete', () => backend.secrets.delete(pluginId, key)),
      addRedaction: (value) =>
        acquire('host.secrets.addRedaction')(() => backend.secrets.addRedaction(value)),
    },
    listArtifacts: (conversationId) => tracked('host.listArtifacts', () => backend.listArtifacts(conversationId)),
    createArtifact: optionalPort('createArtifact', 'artifact creation', conversationScope),
    readArtifact: optionalPort('readArtifact', 'artifact reading', (conversationId, artifactId) => ({
      conversationId,
      artifactId,
    })),
    // Asset: companion skill kit port (kernel-owned coordinates + service facts consumed by `builtin:skill-kits`).
    // Synchronous members only pass the lifecycle guard; async members are tracked like every other host call.
    kitSync: wrapKitSyncPort(backend, guard, tracked),

    // Env: nodeIpc (read-only node reachability/metadata; `nodePlatform` comes from the execution port and is undefined when offline/unreported).
    // An unwired port keeps only `isOnline`, which rejects with its own 501 code.
    nodeIpc: backend.nodeIpc === undefined
      ? {
          isOnline: () => {
            guard('host.nodeIpc.isOnline');
            throw new HelmxError('node_ipc_unavailable', 'Host does not provide a node IPC channel (EnvFabric not wired)', 501);
          },
        }
      : {
          isOnline: (nodeId) => {
            guard('host.nodeIpc.isOnline');
            return backend.nodeIpc!.isOnline(nodeId);
          },
          ...(backend.nodeIpc.getNodeHubUrl !== undefined
            ? {
                getNodeHubUrl: (nodeId: string) => {
                  guard('host.nodeIpc.getNodeHubUrl');
                  return backend.nodeIpc!.getNodeHubUrl?.(nodeId);
                },
              }
            : {}),
          ...(backend.nodeIpc.nodePlatform !== undefined
            ? {
                nodePlatform: (nodeId: string): string | undefined => {
                  guard('host.nodeIpc.nodePlatform');
                  return backend.nodeIpc!.nodePlatform?.(nodeId);
                },
              }
            : {}),
          ...(backend.nodeIpc.listNodes !== undefined
            ? {
                listNodes: () => {
                  guard('host.nodeIpc.listNodes');
                  return structuredClone(backend.nodeIpc!.listNodes!());
                },
              }
            : {}),
        },

    // Env: openTunnel tracks active TCP Duplex tunnels until close/error/destroy (`disable` rejects with 409);
    // unwired -> its own 501 code, so it is not routed through `optionalPort`.
    openTunnel: backend.openTunnel === undefined
      ? ((nodeId: string): Promise<never> => {
          guard('host.openTunnel');
          throw new HelmxError(
            'node_tunnel_not_supported',
            `Current host has not wired the node tunnel port (host.openTunnel(${nodeId}) unavailable)`,
            501,
            { nodeId },
          );
        })
      : (async (nodeId: string, target: NodeTunnelTarget, signal?: AbortSignal) => {
          guard('host.openTunnel');
          const what = `host.openTunnel:${nodeId}`;
          // Begin tracking before dialing rather than around the connect promise so liveTasks covers the Duplex lifetime.
          deps.tracker.begin(pluginId, what);
          let ended = false;
          const end = (): void => {
            if (ended) return;
            ended = true;
            deps.tracker.end(pluginId, what);
          };
          try {
            const duplex = await backend.openTunnel!(nodeId, target, signal);
            const release = (): void => { duplex.destroy(); };
            const onClosed = (): void => {
              duplex.removeListener('close', onClosed);
              duplex.removeListener('error', onClosed);
              state.hostReleases.delete(release);
              end();
            };
            duplex.once('close', onClosed);
            duplex.once('error', onClosed);
            try {
              guard('host.openTunnel');
            } catch (error) {
              duplex.destroy();
              throw error;
            }
            state.hostReleases.add(release);
            if (duplex.destroyed) onClosed();
            return duplex;
          } catch (error) {
            end();
            throw error;
          }
        }) as HelmxHostOpenTunnelPort,

    // Env: openPipeProcess tracks handshake in liveTasks for all pipes; non-detachable pipes remain in liveTasks
    // until exit (matching openTunnel), while detachable pipes release liveTasks after connect so plugins govern
    // soft blocking via `inUse()` and `disable --force` enters `stop()` cleanly. Both register `hostReleases`.
    openPipeProcess: backend.openPipeProcess === undefined
      ? ((nodeId: string): Promise<never> => {
          guard('host.openPipeProcess');
          throw new HelmxError(
            'node_capability_unsupported',
            `Current host has not wired the node pipe process port (host.openPipeProcess(${nodeId}) unavailable)`,
            501,
            { nodeId, capability: 'pipeProcess' },
          );
        })
      : (async (nodeId: string, input: OpenPipeProcessInput, signal?: AbortSignal) => {
          guard('host.openPipeProcess');
          const what = `host.openPipeProcess:${nodeId}`;
          const detachable = input?.detachable === true;
          deps.tracker.begin(pluginId, what);
          let ended = false;
          const end = (): void => {
            if (ended) return;
            ended = true;
            deps.tracker.end(pluginId, what);
          };
          try {
            const handle = await backend.openPipeProcess!(nodeId, input, signal);
            const release = (): void => { handle.close(); };
            try {
              guard('host.openPipeProcess');
            } catch (error) {
              handle.exited.catch(() => undefined);
              handle.close();
              throw error;
            }
            state.hostReleases.add(release);
            if (detachable) {
              // Handshake finished: release liveTasks so detachable control pipes do not hard-block disable --force.
              end();
            }
            const onSettled = (): void => {
              state.hostReleases.delete(release);
              end();
            };
            handle.exited.then(onSettled, onSettled);
            return handle;
          } catch (error) {
            end();
            throw error;
          }
        }) as HelmxHostOpenPipeProcessPort,

    executionEnv: (nodeId, cwd) => {
      guard('host.executionEnv');
      return createControlledExecutionEnv(state, epoch, backend.executionEnv(nodeId, cwd), deps);
    },
    withFileLock: <T,>(path: string, fn: () => Promise<T>, opts?: { signal?: AbortSignal }) => {
      guard('host.withFileLock');
      return deps.tracker.withTask(pluginId, 'host.withFileLock', () =>
        backend.withFileLock(path, async () => {
          guard('host.withFileLock.fn');
          return fn();
        }, opts),
      );
    },
    atomicWriteFile: (path, content) => tracked('host.atomicWriteFile', () => backend.atomicWriteFile(path, content)),
    withTargetLock: <T,>(target: TargetPathRef, fn: () => Promise<T>, opts?: { signal?: AbortSignal }) => {
      guard('host.withTargetLock');
      const port = backend.withTargetLock;
      if (port === undefined) {
        throw new HelmxError(
          'not_supported',
          'Current host has not wired cross-node target locking (host.withTargetLock)',
          501,
          { nodeId: target.nodeId },
        );
      }
      return deps.tracker.withTask(pluginId, 'host.withTargetLock', () =>
        port(target, async () => {
          guard('host.withTargetLock.fn');
          return fn();
        }, opts),
      );
    },
    scanNodeTree: (nodeId, rootPath, opts, signal) =>
      tracked('host.scanNodeTree', () => {
        const port = backend.scanNodeTree;
        if (port === undefined) {
          throw new HelmxError(
            'not_supported',
            'Current host has not wired node tree scanning (host.scanNodeTree)',
            501,
            { nodeId },
          );
        }
        return port(nodeId, rootPath, opts, signal);
      }),
    scopedFs: (target) => {
      guard('host.scopedFs');
      const port = backend.scopedFs;
      if (port === undefined) {
        throw new HelmxError(
          'not_supported',
          'Current host has not wired scoped cross-node filesystem (host.scopedFs)',
          501,
          { nodeId: target.nodeId },
        );
      }
      return createControlledScopedNodeFs(state, epoch, port(target), deps);
    },
    readOnlyGitHistory: {
      detectRepo: (nodeId, rootPath, signal) =>
        tracked('host.readOnlyGitHistory.detectRepo', () => {
          const port = backend.readOnlyGitHistory;
          if (port === undefined) {
            throw new HelmxError(
              'not_supported',
              'Current host has not wired read-only Git history (host.readOnlyGitHistory.detectRepo)',
              501,
              { nodeId },
            );
          }
          return port.detectRepo(nodeId, rootPath, signal);
        }),
      listFileHistory: (nodeId, rootPath, relPath, opts) =>
        tracked('host.readOnlyGitHistory.listFileHistory', () => {
          const port = backend.readOnlyGitHistory;
          if (port === undefined) {
            throw new HelmxError(
              'not_supported',
              'Current host has not wired read-only Git history (host.readOnlyGitHistory.listFileHistory)',
              501,
              { nodeId },
            );
          }
          return port.listFileHistory(nodeId, rootPath, relPath, opts);
        }),
      readFileRevision: (nodeId, rootPath, relPath, rev, opts) =>
        tracked('host.readOnlyGitHistory.readFileRevision', () => {
          const port = backend.readOnlyGitHistory;
          if (port === undefined) {
            throw new HelmxError(
              'not_supported',
              'Current host has not wired read-only Git history (host.readOnlyGitHistory.readFileRevision)',
              501,
              { nodeId },
            );
          }
          return port.readFileRevision(nodeId, rootPath, relPath, rev, opts);
        }),
      initRepo: (nodeId, rootPath, signal) =>
        tracked('host.readOnlyGitHistory.initRepo', () => {
          const port = backend.readOnlyGitHistory;
          if (port === undefined) {
            throw new HelmxError(
              'not_supported',
              'Current host has not wired read-only Git history (host.readOnlyGitHistory.initRepo)',
              501,
              { nodeId },
            );
          }
          return port.initRepo(nodeId, rootPath, signal);
        }),
      commitPaths: (nodeId, rootPath, relPaths, message, opts) =>
        tracked('host.readOnlyGitHistory.commitPaths', () => {
          const port = backend.readOnlyGitHistory;
          if (port === undefined) {
            throw new HelmxError(
              'not_supported',
              'Current host has not wired read-only Git history (host.readOnlyGitHistory.commitPaths)',
              501,
              { nodeId },
            );
          }
          return port.commitPaths(nodeId, rootPath, relPaths, message, opts);
        }),
    },
    inspectNodePathUsage: (input) => tracked('host.inspectNodePathUsage', () => backend.inspectNodePathUsage(input)),
  };
}
