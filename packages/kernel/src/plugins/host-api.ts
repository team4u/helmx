/**
 * host-api: constructs the plugin-facing `ctx.host` facade, forwarding explicitly to backend ports
 * and grouped by the protocol capability domains (`HelmxHostApi` slices): Core / Trigger /
 * Conversation / Ask / Agent / Action / Asset / Env.
 */
import {
  HelmxError,
  isBuiltinNamespace,
  type ActionManifest,
  type HelmxAgentReportOptions,
  type HelmxHostApi,
  type HelmxHostOpenTunnelPort,
  type MaybePromise,
  type NodeTunnelTarget,
  type PluginActionContext,
  type PluginSummary,
  type PluginUiContribution,
} from '@helmx/protocol';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { redactJsonValue } from '../redact.js';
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

const HUMAN_CONVERSATION_ALLOWED_BUILTIN_PATCH_KEYS = new Set(['title', 'tags']);

function collectDisallowedHumanPatchKeys(patch: unknown): string[] | null {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return null;
  }
  const disallowed: string[] = [];
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value !== undefined && !HUMAN_CONVERSATION_ALLOWED_BUILTIN_PATCH_KEYS.has(key)) {
      disallowed.push(key);
    }
  }
  return disallowed;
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

    // Conversation (guarded mutation ports stay kernel-enforced: unwired -> explicit 501, never a fallback)
    deliverAgentReport: (id, text, opts) =>
      tracked('host.deliverAgentReport', async () => {
        if (!isBuiltinNamespace(pluginId)) {
          throw new HelmxError(
            'forbidden',
            `Plugin ${pluginId} cannot call host.deliverAgentReport: restricted to builtin:* plugins`,
            403,
            { pluginId },
          );
        }
        const normalized = normalizeAgentReportOptions(id, text, opts);
        await backend.deliverAgentReport(id, text, normalized);
      }),
    submitInputGuarded: optionalPort('submitInputGuarded', 'guarded input submission', conversationScope),
    createConversation: (init) =>
      tracked('host.createConversation', () => {
        if (init === undefined) {
          return backend.createConversation({ ownedBy: 'helmx' });
        }
        if (init !== null && typeof init === 'object' && !Array.isArray(init)) {
          const rawOwnedBy = (init as Record<string, unknown>)['ownedBy'];
          if (rawOwnedBy === 'human') {
            throw new HelmxError(
              'ownership_violation',
              `Plugin ${pluginId} cannot create human-owned conversations via host.createConversation; use ctx.humanChannel(spec)`,
              403,
              { pluginId, requestedOwnership: 'human' },
            );
          }
          if (rawOwnedBy === undefined) {
            return backend.createConversation({ ...init, ownedBy: 'helmx' });
          }
        }
        return backend.createConversation(init);
      }),
    forkConversation: (id, opts) =>
      tracked('host.forkConversation', () => {
        if (opts === undefined) {
          return backend.forkConversation(id, { ownedBy: 'helmx' });
        }
        if (opts !== null && typeof opts === 'object' && !Array.isArray(opts)) {
          const rawOwnedBy = (opts as Record<string, unknown>)['ownedBy'];
          if (rawOwnedBy === 'human') {
            throw new HelmxError(
              'ownership_violation',
              `Plugin ${pluginId} cannot fork into a human-owned conversation via host.forkConversation; use ctx.humanChannel(spec)`,
              403,
              { pluginId, conversationId: id, requestedOwnership: 'human' },
            );
          }
          if (rawOwnedBy === undefined) {
            return backend.forkConversation(id, { ...opts, ownedBy: 'helmx' });
          }
        }
        return backend.forkConversation(id, opts);
      }),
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
      tracked('host.updateConversation', () => {
        const currentOwnership = backend.getConversationOwnership(id);
        if (currentOwnership !== 'helmx') {
          if (!isBuiltinNamespace(pluginId)) {
            throw new HelmxError(
              'ownership_conflict',
              `Plugin ${pluginId} cannot call host.updateConversation on ${currentOwnership}-owned conversation ${id}`,
              409,
              {
                pluginId,
                conversationId: id,
                currentOwnership,
                expectedOwnership: 'helmx',
              },
            );
          }
          const disallowedKeys = collectDisallowedHumanPatchKeys(patch);
          if (disallowedKeys === null || disallowedKeys.length > 0) {
            throw new HelmxError(
              'ownership_conflict',
              `Builtin plugin ${pluginId} can only update title/tags via host.updateConversation on ${currentOwnership}-owned conversation ${id}`,
              409,
              {
                pluginId,
                conversationId: id,
                currentOwnership,
                expectedOwnership: 'helmx',
                ...(disallowedKeys !== null ? { disallowedKeys } : {}),
              },
            );
          }
          return backend.updateConversation(id, patch);
        }
        if (backend.updateConversationGuarded !== undefined) {
          return backend.updateConversationGuarded(id, patch, { expectedOwnership: 'helmx' });
        }
        return backend.updateConversation(id, patch);
      }),
    updateConversationGuarded: optionalPort('updateConversationGuarded', 'guarded conversation update', conversationScope),
    setConversationRuntimeModel: (id, target) => {
      guard('host.setConversationRuntimeModel');
      const port = backend.setConversationRuntimeModel;
      if (port === undefined) {
        throw new HelmxError(
          'not_supported',
          'Current host has not wired runtime model switching (host.setConversationRuntimeModel)',
          501,
          conversationScope(id),
        );
      }
      return deps.tracker.withTask(pluginId, 'host.setConversationRuntimeModel', () => {
        if (!isBuiltinNamespace(pluginId)) {
          const currentOwnership = backend.getConversationOwnership(id);
          if (currentOwnership !== 'helmx') {
            throw new HelmxError(
              'ownership_conflict',
              `Plugin ${pluginId} cannot call host.setConversationRuntimeModel on ${currentOwnership}-owned conversation ${id}`,
              409,
              {
                pluginId,
                conversationId: id,
                currentOwnership,
                expectedOwnership: 'helmx',
              },
            );
          }
        }
        return Promise.resolve(port(id, target));
      });
    },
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
      if (!isBuiltinNamespace(pluginId)) {
        throw new HelmxError(
          'forbidden',
          `Plugin ${pluginId} cannot call host.markConversationOwnership: restricted to builtin:* plugins`,
          403,
          { pluginId },
        );
      }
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

    // Env: nodeIpc (read-only node reachability/metadata; `nodePlatform` is reported by NodeRegistry or undefined when offline/unreported).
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
    inspectNodePathUsage: (input) => tracked('host.inspectNodePathUsage', () => backend.inspectNodePathUsage(input)),
  };
}
