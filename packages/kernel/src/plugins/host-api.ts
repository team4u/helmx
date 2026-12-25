/**
 * host-api: constructs the plugin-facing `ctx.host` facade, descriptor-driving uniform pass-through
 * ports while keeping explicit security wrappers for callback-bearing methods, `STOP_WINDOW_HOST_CALLS`,
 * `callerPluginId` stamping, and `redactJsonValue`.
 */
import {
  HelmxError,
  SCHEMA_PRIMITIVES,
  compileValidator,
  formatValidationIssues,
  isBuiltinNamespace,
  isValidNodeId,
  redactJsonValue,
  s,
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
  type ProcessTokenScope,
  type ScopedNodeFs,
  type ScopedProcessTokenHandle,
  type TargetPathRef,
  type WhenBusy,
} from '@helmx/protocol';
import { withAbortSignal } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import {
  MAX_SCOPED_ALLOW_ACTIONS,
  SCOPED_PRINCIPAL_RE,
  isPermanentlyForbiddenScopedAction,
} from '../shared/process-token-authority.js';
import { parseQualifiedActionId } from './capability-registry/action-registry.js';
import { idempotentRelease } from './shared.js';
import type { PluginTaskTracker } from './tracking.js';
import {
  STOP_WINDOW_HOST_CALLS,
  type PluginHostBackend,
  type PluginHostOptionalFunctionPort,
  type PluginHostOptions,
  type PluginState,
} from './types.js';

export interface HostApiDependencies {
  acceptsEvents(): boolean;
  backend: PluginHostBackend;
  tracker: PluginTaskTracker;
  options: Pick<PluginHostOptions, 'redactText' | 'sessionDocs'>;
  plugins: Map<string, PluginState>;
  list(): PluginSummary[];
  listUi(): PluginUiContribution[];
  listActions(): ActionManifest[];
  invokeAction(targetPluginId: string, actionId: string, input: unknown, context?: PluginActionContext): Promise<unknown>;
  prepareAction(targetPluginId: string, actionId: string, input: unknown, context?: PluginActionContext): { idempotent: boolean; readOnly: boolean };
  assertContextUsable(state: PluginState, epoch: number, what: string): void;
}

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
      if (prop === 'watch') {
        const watch: ExecutionEnv['watch'] = async (targets, listener, context) => {
          deps.assertContextUsable(state, epoch, 'host.executionEnv.watch');
          const lifetime = new AbortController();
          const release = () => lifetime.abort();
          const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, lifetime.signal]) : lifetime.signal;
          const forget = () => { state.hostReleases.delete(release); signal.removeEventListener('abort', forget); };
          state.hostReleases.add(release);
          signal.addEventListener('abort', forget, { once: true });
          try {
            const opened = await deps.tracker.withTask(pluginId, 'host.executionEnv.watch', () => target.watch(targets, event => {
              if (signal.aborted) return;
              deps.assertContextUsable(state, epoch, 'host.executionEnv.watch.onChange');
              if (event.kind === 'failed') forget();
              listener(event);
            }, withAbortSignal(signal, context)));
            if (!opened.ok) { forget(); return opened; }
            const raw = opened.value;
            return { ok: true, value: { get mode() { return raw.mode; }, stop(ctx) { forget(); return raw.stop(ctx); } } };
          } catch (error) { forget(); throw error; }
        };
        return watch;
      }
      const name = String(prop);
      const wrapped = (...args: unknown[]): unknown => {
        deps.assertContextUsable(state, epoch, `host.executionEnv.${name}`);
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        return result instanceof Promise ? deps.tracker.withTask(pluginId, `host.executionEnv.${name}`, () => result) : result;
      };
      Object.defineProperty(wrapped, 'name', { value: name, configurable: true });
      return wrapped;
    },
  });
}

const SCOPED_FS_PASSTHROUGH = [
  'canonicalRoot', 'stat', 'readText', 'readTextTail', 'writeTextCas', 'createExclusive',
  'writeBinary', 'openBinaryStream', 'removeFile', 'renameFile', 'createDir', 'renameDir',
  'removeDir', 'listDir', 'scanTree',
] as const;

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
  const out: Record<string, unknown> = {
    nodeId: fs.nodeId,
    rootPath: fs.rootPath,
    watch: (...[target, onChange, signal]: Parameters<ScopedNodeFs['watch']>) => run('watch', async () => {
      const lifetime = new AbortController();
      const release = () => lifetime.abort();
      const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      const forget = () => { state.hostReleases.delete(release); combined.removeEventListener('abort', forget); };
      state.hostReleases.add(release);
      combined.addEventListener('abort', forget, { once: true });
      try {
        const watcher = await fs.watch(target, (event) => {
          if (combined.aborted) return;
          if (event.kind === 'failed') forget();
          deps.assertContextUsable(state, epoch, 'host.scopedFs.watch.onChange');
          onChange(event);
        }, combined);
        return { get mode() { return watcher.mode; }, stop() { forget(); return watcher.stop(); } };
      } catch (error) { forget(); throw error; }
    }),
    // Explicit callback security wrappers: re-verify plugin epoch inside user callbacks.
    updateTextCas: (relPath: string, updater: Parameters<ScopedNodeFs['updateTextCas']>[1], opts?: Parameters<ScopedNodeFs['updateTextCas']>[2]) =>
      run('updateTextCas', () =>
        fs.updateTextCas(
          relPath,
          (snapshot) => {
            deps.assertContextUsable(state, epoch, 'host.scopedFs.updateTextCas.updater');
            return updater(snapshot);
          },
          opts,
        ),
      ),
    editText: (relPath: string, edits: Parameters<ScopedNodeFs['editText']>[1], opts?: Parameters<ScopedNodeFs['editText']>[2]) =>
      run('editText', () =>
        fs.editText(
          relPath,
          edits,
          opts?.transformContent !== undefined
            ? {
                ...opts,
                transformContent: (content) => {
                  deps.assertContextUsable(state, epoch, 'host.scopedFs.editText.transformContent');
                  return opts.transformContent!(content);
                },
              }
            : opts,
        ),
      ),
  };
  for (const name of SCOPED_FS_PASSTHROUGH) {
    const fn = fs[name] as (...args: unknown[]) => Promise<unknown>;
    out[name] = (...args: unknown[]) => run(name, () => fn.apply(fs, args));
  }
  return out as unknown as ScopedNodeFs;
}

export type NormalizedAgentReportOptions = Readonly<HelmxAgentReportOptions & { whenBusy: WhenBusy }>;

const AGENT_REPORT_OPTIONS_VALIDATOR = compileValidator(
  s.object({
    requestId: s.string({ pattern: /\S/ }),
    whenBusy: s.optional(s.enum(['followUp', 'steer', 'reject'] as const)),
    whenPendingAsk: s.optional(s.literal('reject')),
    expectedStateSeq: s.optional(SCHEMA_PRIMITIVES.safeNonNegativeInt),
    meta: s.object({ renderer: s.string({ pattern: /\S/ }) }, { additionalProperties: true }),
  }),
);

export function normalizeAgentReportOptions(
  conversationId: number,
  text: string,
  opts: HelmxAgentReportOptions,
): NormalizedAgentReportOptions {
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
    throw new HelmxError('validation_error', `invalid conversationId: ${String(conversationId)}`, 400);
  }
  if (typeof text !== 'string') {
    throw new HelmxError('validation_error', 'deliverAgentReport text must be a string', 400);
  }
  if (!AGENT_REPORT_OPTIONS_VALIDATOR.check(opts)) {
    const detail = formatValidationIssues(AGENT_REPORT_OPTIONS_VALIDATOR.errors(opts)) || 'invalid options';
    throw new HelmxError('validation_error', `deliverAgentReport ${detail}`, 400);
  }
  return {
    requestId: opts.requestId,
    whenBusy: opts.whenBusy ?? 'followUp',
    ...(opts.whenPendingAsk !== undefined ? { whenPendingAsk: opts.whenPendingAsk } : {}),
    ...(opts.expectedStateSeq !== undefined ? { expectedStateSeq: opts.expectedStateSeq } : {}),
    meta: { ...opts.meta, renderer: opts.meta.renderer },
  };
}

function normalizeScopedTokenRequest(
  callingPluginId: string,
  scope: ProcessTokenScope,
  registeredActions: readonly ActionManifest[],
): ProcessTokenScope {
  if (typeof scope?.nodeId !== 'string' || !isValidNodeId(scope.nodeId)) {
    throw new HelmxError('validation_error', `issueScopedProcessToken nodeId must be a valid node ID, got ${String(scope?.nodeId)}`, 400);
  }
  if (scope.conversationId !== undefined && (typeof scope.conversationId !== 'number' || !Number.isSafeInteger(scope.conversationId) || scope.conversationId <= 0)) {
    throw new HelmxError('validation_error', `issueScopedProcessToken conversationId must be a positive safe integer, got ${String(scope.conversationId)}`, 400);
  }
  if (typeof scope.principal !== 'string' || !SCOPED_PRINCIPAL_RE.test(scope.principal)) {
    throw new HelmxError('validation_error', `issueScopedProcessToken principal must match ${SCOPED_PRINCIPAL_RE.source} (no '~' or whitespace)`, 400);
  }

  const isBuiltinCaller = isBuiltinNamespace(callingPluginId);
  let resolvedPrincipal: string;
  if (scope.principal.startsWith('plugin:')) {
    const ownPrefix = `plugin:${callingPluginId}:`;
    if (!isBuiltinCaller) {
      if (!scope.principal.startsWith(ownPrefix) || scope.principal.length <= ownPrefix.length) {
        throw new HelmxError('forbidden', `Plugin ${callingPluginId} cannot issue scoped tokens for principal '${scope.principal}'`, 403, {
          pluginId: callingPluginId,
          principal: scope.principal,
        });
      }
    } else {
      const rest = scope.principal.slice('plugin:'.length);
      const sep = rest.indexOf(':');
      if (sep <= 0 || sep >= rest.length - 1) {
        throw new HelmxError('validation_error', `Scoped process token principal '${scope.principal}' must have format plugin:<pluginId>:<subject>`, 400);
      }
    }
    resolvedPrincipal = scope.principal;
  } else {
    resolvedPrincipal = `plugin:${callingPluginId}:${scope.principal}`;
    if (!SCOPED_PRINCIPAL_RE.test(resolvedPrincipal)) {
      throw new HelmxError('validation_error', `Resolved scoped process token principal '${resolvedPrincipal}' exceeds allowed format`, 400);
    }
  }

  if (!Array.isArray(scope.allowActions) || scope.allowActions.length === 0) {
    throw new HelmxError('validation_error', 'issueScopedProcessToken allowActions must be a non-empty array of <pluginId>.<actionId>', 400);
  }
  if (scope.allowActions.length > MAX_SCOPED_ALLOW_ACTIONS) {
    throw new HelmxError('validation_error', `issueScopedProcessToken allowActions exceeds maximum of ${MAX_SCOPED_ALLOW_ACTIONS} entries`, 400);
  }

  const manifestByQualified = new Map(registeredActions.map((m) => [`${m.pluginId}.${m.id}`, m]));
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of scope.allowActions) {
    if (typeof raw !== 'string' || raw.length === 0 || /\s/.test(raw) || raw.includes('*') || raw.includes('~')) {
      throw new HelmxError('validation_error', `allowActions entry must be an exact <pluginId>.<actionId> without wildcards, got ${String(raw)}`, 400);
    }
    const { pluginId: targetPluginId, actionId: targetActionId } = parseQualifiedActionId(raw);
    const qualified = `${targetPluginId}.${targetActionId}`;
    if (isPermanentlyForbiddenScopedAction(targetPluginId, targetActionId)) {
      throw new HelmxError('forbidden', `Action ${qualified} is permanently forbidden in scoped process tokens`, 403, {
        pluginId: callingPluginId,
        targetPluginId,
        actionId: targetActionId,
      });
    }
    const manifest = manifestByQualified.get(qualified);
    if (manifest !== undefined && manifest.visibility !== 'public') {
      throw new HelmxError('forbidden', `Action ${qualified} has visibility '${manifest.visibility}' and cannot be granted to a scoped process token`, 403, {
        pluginId: callingPluginId,
        targetPluginId,
        actionId: targetActionId,
        visibility: manifest.visibility,
      });
    }
    if (!isBuiltinCaller) {
      if (targetPluginId !== callingPluginId) {
        throw new HelmxError('forbidden', `Plugin ${callingPluginId} cannot grant scoped process token access to foreign action ${qualified}`, 403, {
          pluginId: callingPluginId,
          targetPluginId,
          actionId: targetActionId,
        });
      }
      if (manifest === undefined) {
        throw new HelmxError('forbidden', `Action ${qualified} is not a registered public action of plugin ${callingPluginId}`, 403, {
          pluginId: callingPluginId,
          targetPluginId,
          actionId: targetActionId,
        });
      }
    }
    if (!seen.has(qualified)) {
      seen.add(qualified);
      deduped.push(qualified);
    }
  }

  return {
    nodeId: scope.nodeId,
    ...(scope.conversationId !== undefined ? { conversationId: scope.conversationId } : {}),
    principal: resolvedPrincipal,
    allowActions: deduped,
  };
}

type OptionalPortMemberMode = 'sync' | 'async';

function wrapOptionalPortGroup<TPort extends object>(
  getPort: () => TPort | undefined,
  prefix: string,
  label: string,
  guard: (what: string) => void,
  tracked: <T>(what: string, op: () => Promise<T>) => Promise<T>,
  members: { [K in keyof TPort]: OptionalPortMemberMode },
  details?: (...args: unknown[]) => Record<string, unknown>,
): TPort {
  const wrapped: Record<string, unknown> = {};
  for (const key of Object.keys(members) as Array<keyof TPort & string>) {
    const what = `${prefix}.${key}`;
    const invoke = (args: unknown[]): unknown => {
      const port = getPort();
      if (port === undefined) {
        throw new HelmxError('not_supported', `Current host has not wired ${label} (${what})`, 501, details?.(...args));
      }
      return Reflect.apply(port[key] as unknown as (...a: unknown[]) => unknown, port, args);
    };
    wrapped[key] =
      members[key] === 'sync'
        ? (...args: unknown[]) => { guard(what); return invoke(args); }
        : (...args: unknown[]) => tracked(what, () => Promise.resolve(invoke(args)));
  }
  return wrapped as TPort;
}

const KIT_SYNC_MEMBERS: { [K in keyof HelmxHostKitSyncApi]: OptionalPortMemberMode } = {
  getKitsStatePath: 'sync',
  getStagingRoot: 'sync',
  getInstalledPluginsDir: 'sync',
  resolveLocalSkillDir: 'sync',
  listSkills: 'async',
  readRemoteSkillFile: 'async',
  listTemplates: 'async',
  containsSecret: 'sync',
  assertWritable: 'sync',
  getRegisteredTiers: 'sync',
  isModelDisabled: 'sync',
  getManagedPluginRecord: 'sync',
  resolvePluginSourceDir: 'async',
  doctorPluginDir: 'async',
  buildPluginStandaloneBundle: 'async',
};

const READ_ONLY_GIT_HISTORY_MEMBERS: { [K in keyof NonNullable<PluginHostBackend['readOnlyGitHistory']>]: OptionalPortMemberMode } = {
  detectRepo: 'async',
  listFileHistory: 'async',
  readFileRevision: 'async',
  initRepo: 'async',
};

const SYNC_BACKEND_PORTS = [
  'redact', 'emitEvent', 'listConversations', 'getConversation', 'isConversationBusy',
  'getConversationOwnership', 'markConversationOwnership', 'listActiveSpawnExecutions',
] as const;

const ASYNC_BACKEND_PORTS = [
  'completeText', 'refreshModels', 'dispatchTrigger', 'createConversation', 'forkConversation',
  'getConversationDetail', 'updateConversation', 'createAsk', 'cancelAsk', 'spawnAgent',
  'runGate', 'execEnv', 'resolveSpawnTarget', 'listArtifacts', 'atomicWriteFile', 'inspectNodePathUsage',
] as const;

const convDetails = (id: unknown): Record<string, unknown> => ({ conversationId: id });
const OPTIONAL_BACKEND_PORTS: ReadonlyArray<
  readonly [PluginHostOptionalFunctionPort, string, ((...args: unknown[]) => Record<string, unknown>)?]
> = [
  ['listModels', 'model catalog reading'],
  ['submitInputGuarded', 'guarded input submission', convDetails],
  ['searchConversations', 'conversation search'],
  ['getConversationSubmission', 'durable submission lookup', convDetails],
  ['updateConversationGuarded', 'guarded conversation update', convDetails],
  ['setConversationRuntimeModel', 'runtime model switching', convDetails],
  ['abortConversationGuarded', 'guarded abort', convDetails],
  ['deleteConversationGuarded', 'guarded conversation deletion', convDetails],
  ['resetConversationGuarded', 'guarded context reset', convDetails],
  ['compactConversationGuarded', 'guarded manual compaction', convDetails],
  ['createArtifact', 'artifact creation', convDetails],
  ['readArtifact', 'artifact reading', (conversationId, artifactId) => ({ conversationId, artifactId })],
];

const PROFILE_PORTS = ['list', 'get', 'getSystem', 'save', 'directory'] as const;

export function wrapHostApi(state: PluginState, epoch: number, deps: HostApiDependencies): HelmxHostApi {
  const pluginId = state.definition.id;
  const backend = deps.backend;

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

  const tracked = <T>(what: string, op: () => Promise<T>): Promise<T> => {
    guard(what);
    return deps.tracker.withTask(pluginId, what, op);
  };

  const acquire = (what: string) => (acquireFn: () => () => void): (() => void) => {
    guard(what);
    const release = idempotentRelease(acquireFn());
    state.hostReleases.add(release);
    return () => {
      state.hostReleases.delete(release);
      release();
    };
  };

  const trackLiveHostResource = async <T>(opts: {
    guardWhat: string;
    taskWhat: string;
    open: () => Promise<T>;
    release: (resource: T) => void;
    abortAfterGuardFail: (resource: T) => void;
    releaseTaskAfterConnect?: boolean;
    attachCleanup: (resource: T, onSettled: () => void) => void;
  }): Promise<T> => {
    guard(opts.guardWhat);
    deps.tracker.begin(pluginId, opts.taskWhat);
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      deps.tracker.end(pluginId, opts.taskWhat);
    };
    try {
      const resource = await opts.open();
      const release = (): void => { opts.release(resource); };
      const onSettled = (): void => { state.hostReleases.delete(release); end(); };
      try {
        guard(opts.guardWhat);
      } catch (error) {
        opts.abortAfterGuardFail(resource);
        throw error;
      }
      state.hostReleases.add(release);
      if (opts.releaseTaskAfterConnect) end();
      opts.attachCleanup(resource, onSettled);
      return resource;
    } catch (error) {
      end();
      throw error;
    }
  };

  // Descriptor-driven pass-through ports (sync, async, optional, profiles).
  const api: Record<string, unknown> = {};
  for (const name of SYNC_BACKEND_PORTS) {
    const what = `host.${name}`;
    api[name] = (...args: unknown[]) => {
      guard(what);
      return Reflect.apply(backend[name] as (...a: unknown[]) => unknown, backend, args);
    };
  }
  for (const name of ASYNC_BACKEND_PORTS) {
    const what = `host.${name}`;
    api[name] = (...args: unknown[]) =>
      tracked(what, () => Promise.resolve(Reflect.apply(backend[name] as (...a: unknown[]) => unknown, backend, args)));
  }
  for (const [name, label, details] of OPTIONAL_BACKEND_PORTS) {
    const what = `host.${name}`;
    api[name] = (...args: unknown[]) => {
      guard(what);
      const port = backend[name];
      if (port === undefined) {
        throw new HelmxError('not_supported', `Current host has not wired ${label} (${what})`, 501, details?.(...args));
      }
      return deps.tracker.withTask(pluginId, what, () => Promise.resolve(Reflect.apply(port, backend, args)));
    };
  }

  const profiles: Record<string, unknown> = {};
  for (const key of PROFILE_PORTS) {
    profiles[key] = (...args: unknown[]) =>
      tracked(`host.profiles.${key}`, () =>
        Promise.resolve(Reflect.apply(backend.profiles[key] as (...a: unknown[]) => unknown, backend.profiles, args)),
      );
  }

  // Explicit security / lifecycle / callback / custom-501 wrappers.
  Object.defineProperty(api, 'isClosing', { get: () => backend.isClosing(), enumerable: true });
  Object.assign(api, {
    onEvent(type: string, listener: (payload: unknown) => MaybePromise<void>): () => void {
      return acquire(`host.onEvent:${type}`)(() => {
        let subscribed = true;
        const unsubscribe = backend.onEvent(type, (payload: unknown) => {
          // Dispatch snapshots listeners before awaiting each one. Teardown can win between callbacks.
          if (!subscribed || !deps.acceptsEvents()) return;
          return deps.tracker.withTask(pluginId, `event:${type}`, async () => { await listener(payload); });
        });
        return () => { subscribed = false; unsubscribe(); };
      });
    },
    issueScopedProcessToken(scope: ProcessTokenScope): ScopedProcessTokenHandle {
      guard('host.issueScopedProcessToken');
      const port = backend.issueScopedProcessToken;
      if (port === undefined) {
        throw new HelmxError('not_supported', 'Current host has not wired scoped process token issuance (host.issueScopedProcessToken)', 501);
      }
      const rawHandle = port(normalizeScopedTokenRequest(pluginId, scope, deps.listActions()));
      const release = idempotentRelease(() => { rawHandle.dispose(); });
      state.hostReleases.add(release);
      return {
        token: rawHandle.token,
        principal: rawHandle.principal,
        dispose: () => { state.hostReleases.delete(release); release(); },
      };
    },
    resolveTurnRequest: (signal?: AbortSignal) => {
      guard('host.resolveTurnRequest');
      return backend.resolveTurnRequest?.(signal);
    },
    deliverAgentReport: (id: number, text: string, opts: HelmxAgentReportOptions) =>
      tracked('host.deliverAgentReport', async () => {
        await backend.deliverAgentReport(id, text, normalizeAgentReportOptions(id, text, opts));
      }),
    manageConversation: (id: number) => acquire('host.manageConversation')(() => backend.manageConversation(id, pluginId)),

    prepareAction: (targetPluginId: string, actionId: string, input: unknown, context?: PluginActionContext) => {
      guard('host.prepareAction');
      return deps.prepareAction(targetPluginId, actionId, input, context);
    },
    invokeAction: async (targetPluginId: string, actionId: string, input: unknown, context?: PluginActionContext) => {
      guard('host.invokeAction');
      const raw = await deps.tracker.withTask(pluginId, `host.invokeAction:${targetPluginId}.${actionId}`, () =>
        Promise.resolve(deps.invokeAction(targetPluginId, actionId, input, context)),
      );
      return deps.options.redactText ? redactJsonValue(raw, deps.options.redactText) : raw;
    },
    hasStoredSessionDoc(owner: string, name: string, conversationId: number) {
      guard('host.hasStoredSessionDoc');
      const store = deps.options.sessionDocs;
      return store && store.get(owner, name, conversationId) !== undefined;
    },
    listActions: () => { guard('host.listActions'); return deps.listActions(); },
    listPlugins: () => { guard('host.listPlugins'); return deps.list(); },
    listUi: () => { guard('host.listUi'); return deps.listUi(); },

    profiles,
    skills: {
      list: () => tracked('host.skills.list', () => backend.skills.list()),
      readFile: (skillId: string, path?: string, options?: Parameters<PluginHostBackend['skills']['readFile']>[2]) =>
        tracked('host.skills.readFile', () => backend.skills.readFile(skillId, path, options)),
      ensureSkill: (asset: Parameters<PluginHostBackend['skills']['ensureSkill']>[0]) =>
        tracked('host.skills.ensureSkill', () => backend.skills.ensureSkill(asset, pluginId)),
    },
    secrets: {
      get: (key: string) => tracked('host.secrets.get', () => backend.secrets.get(pluginId, key)),
      set: (key: string, value: string) => tracked('host.secrets.set', () => backend.secrets.set(pluginId, key, value)),
      delete: (key: string) => tracked('host.secrets.delete', () => backend.secrets.delete(pluginId, key)),
      addRedaction: (value: string) => acquire('host.secrets.addRedaction')(() => backend.secrets.addRedaction(value)),
    },
    kitSync: wrapOptionalPortGroup(() => backend.kitSync, 'host.kitSync', 'companion skill kit support', guard, tracked, KIT_SYNC_MEMBERS),

    nodeIpc: backend.nodeIpc === undefined
      ? {
          isOnline: () => {
            guard('host.nodeIpc.isOnline');
            throw new HelmxError('node_ipc_unavailable', 'Host does not provide a node IPC channel (EnvFabric not wired)', 501);
          },
        }
      : {
          isOnline: (nodeId: string) => { guard('host.nodeIpc.isOnline'); return backend.nodeIpc!.isOnline(nodeId); },
          ...(backend.nodeIpc.getNodeHubUrl !== undefined
            ? { getNodeHubUrl: (nodeId: string) => { guard('host.nodeIpc.getNodeHubUrl'); return backend.nodeIpc!.getNodeHubUrl?.(nodeId); } }
            : {}),
          ...(backend.nodeIpc.nodePlatform !== undefined
            ? { nodePlatform: (nodeId: string) => { guard('host.nodeIpc.nodePlatform'); return backend.nodeIpc!.nodePlatform?.(nodeId); } }
            : {}),
          ...(backend.nodeIpc.listNodes !== undefined
            ? { listNodes: () => { guard('host.nodeIpc.listNodes'); return structuredClone(backend.nodeIpc!.listNodes!()); } }
            : {}),
        },

    openTunnel: backend.openTunnel === undefined
      ? ((nodeId: string): Promise<never> => {
          guard('host.openTunnel');
          throw new HelmxError('node_tunnel_not_supported', `Current host has not wired the node tunnel port (host.openTunnel(${nodeId}) unavailable)`, 501, { nodeId });
        })
      : ((nodeId: string, target: NodeTunnelTarget, signal?: AbortSignal) =>
          trackLiveHostResource({
            guardWhat: 'host.openTunnel',
            taskWhat: `host.openTunnel:${nodeId}`,
            open: () => backend.openTunnel!(nodeId, target, signal),
            release: (duplex) => { duplex.destroy(); },
            abortAfterGuardFail: (duplex) => { duplex.once('error', () => undefined); duplex.destroy(); },
            attachCleanup: (duplex, onSettled) => {
              const onClosed = (): void => {
                duplex.removeListener('close', onClosed);
                duplex.removeListener('error', onClosed);
                onSettled();
              };
              duplex.once('close', onClosed);
              duplex.once('error', onClosed);
              if (duplex.destroyed) onClosed();
            },
          })) as HelmxHostOpenTunnelPort,

    openPipeProcess: backend.openPipeProcess === undefined
      ? ((nodeId: string): Promise<never> => {
          guard('host.openPipeProcess');
          throw new HelmxError('node_capability_unsupported', `Current host has not wired the node pipe process port (host.openPipeProcess(${nodeId}) unavailable)`, 501, { nodeId, capability: 'pipeProcess' });
        })
      : ((nodeId: string, input: OpenPipeProcessInput, signal?: AbortSignal) =>
          trackLiveHostResource({
            guardWhat: 'host.openPipeProcess',
            taskWhat: `host.openPipeProcess:${nodeId}`,
            open: () => backend.openPipeProcess!(nodeId, input, signal),
            release: (handle) => { handle.close(); },
            abortAfterGuardFail: (handle) => { handle.exited.catch(() => undefined); handle.close(); },
            releaseTaskAfterConnect: input?.detachable === true,
            attachCleanup: (handle, onSettled) => { handle.exited.then(onSettled, onSettled); },
          })) as HelmxHostOpenPipeProcessPort,

    executionEnv: (nodeId: string, cwd: string) => {
      guard('host.executionEnv');
      return createControlledExecutionEnv(state, epoch, backend.executionEnv(nodeId, cwd), deps);
    },
    withFileLock: <T,>(path: string, fn: () => Promise<T>, opts?: { signal?: AbortSignal }) => {
      guard('host.withFileLock');
      return deps.tracker.withTask(pluginId, 'host.withFileLock', () =>
        backend.withFileLock(path, async () => { guard('host.withFileLock.fn'); return fn(); }, opts),
      );
    },
    withTargetLock: <T,>(target: TargetPathRef, fn: () => Promise<T>, opts?: { signal?: AbortSignal }) => {
      guard('host.withTargetLock');
      const port = backend.withTargetLock;
      if (port === undefined) {
        throw new HelmxError('not_supported', 'Current host has not wired cross-node target locking (host.withTargetLock)', 501, { nodeId: target.nodeId });
      }
      return deps.tracker.withTask(pluginId, 'host.withTargetLock', () =>
        port(target, async () => { guard('host.withTargetLock.fn'); return fn(); }, opts),
      );
    },
    scanNodeTree: (nodeId: string, rootPath: string, opts?: Parameters<NonNullable<PluginHostBackend['scanNodeTree']>>[2], signal?: AbortSignal) =>
      tracked('host.scanNodeTree', () => {
        const port = backend.scanNodeTree;
        if (port === undefined) {
          throw new HelmxError('not_supported', 'Current host has not wired node tree scanning (host.scanNodeTree)', 501, { nodeId });
        }
        return port(nodeId, rootPath, opts, signal);
      }),
    scopedFs: (target: Parameters<NonNullable<PluginHostBackend['scopedFs']>>[0]) => {
      guard('host.scopedFs');
      const port = backend.scopedFs;
      if (port === undefined) {
        throw new HelmxError('not_supported', 'Current host has not wired scoped cross-node filesystem (host.scopedFs)', 501, { nodeId: target.nodeId });
      }
      return createControlledScopedNodeFs(state, epoch, port(target), deps);
    },
    readOnlyGitHistory: wrapOptionalPortGroup(
      () => backend.readOnlyGitHistory,
      'host.readOnlyGitHistory',
      'read-only Git history',
      guard,
      tracked,
      READ_ONLY_GIT_HISTORY_MEMBERS,
      (nodeId) => ({ nodeId }),
    ),
  });

  return api as unknown as HelmxHostApi;
}
