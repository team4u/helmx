/**
 * host-api: constructs the plugin-facing `ctx.host` facade, descriptor-driving uniform pass-through
 * ports while keeping explicit security wrappers for callback-bearing methods, `STOP_WINDOW_HOST_CALLS`,
 * `callerPluginId` stamping, and `redactJsonValue`.
 */
import {
  HelmxError,
  SCHEMA_PRIMITIVES,
  REQUEST_SCHEMAS,
  pickDefinedFields,
  compileValidator,
  formatValidationIssues,
  isBuiltinNamespace,
  isValidNodeId,
  redactJsonValue,
  s,
  type ActionManifest,
  type HelmxAgentReportOptions,
  type HelmxHostApi,
  type HelmxHostOpenPipeProcessPort,
  type HelmxHostOpenTunnelPort,
  type MaybePromise,
  type NodeTunnelTarget,
  type OpenPipeProcessInput,
  type PluginActionContext,
  type PluginSummary,
  type PluginUiContribution,
  type ProcessTokenScope,
  type ResourceDelegation,
  type ScopedNodeFs,
  type ScopedProcessTokenHandle,
  type TargetPathRef,
} from '@helmx/protocol';
import { withAbortSignal } from '@earendil-works/chord/context';
import { FileError, type ExecutionEnv } from '@earendil-works/pi-durable/env';
import type { BoundedFileReaderEnv } from '@helmx/env-io';
import { nodeResource, pluginSpawnRequest } from '../shared/node-resource.js';
import {
  MAX_SCOPED_ALLOW_ACTIONS,
  SCOPED_PRINCIPAL_RE,
  isPermanentlyForbiddenScopedAction,
} from '../shared/process-token-authority.js';
import { parseQualifiedActionId } from './capability-registry/action-registry.js';
import { trackHostRelease } from './shared.js';
import { holdTask, type PluginTaskTracker } from './tracking.js';
import {
  STOP_WINDOW_HOST_CALLS,
  type PluginHostBackend,
  type PluginHostOptionalFunctionPort,
  type PluginHostOptions,
  type PluginState,
} from './types.js';

export interface HostApiDependencies {
  isCurrent(): boolean;
  backend: PluginHostBackend;
  tracker: PluginTaskTracker;
  options: Pick<PluginHostOptions, 'redactText' | 'sessionDocs'>;
  inStopWindow(): boolean;
  withConversationQuery<T>(operation: () => T): T;
  list(): PluginSummary[];
  listUi(): PluginUiContribution[];
  listActions(): ActionManifest[];
  assertResourceAccess: HelmxHostApi['assertResourceAccess'];
  assertConversationRead(id: number): void;
  captureDelegation: HelmxHostApi['captureDelegation'];
  withDelegation: HelmxHostApi['withDelegation'];
  guardConversationAccess: HelmxHostApi['guardConversationAccess'];
  invokeAction(targetPluginId: string, actionId: string, input: unknown, context?: PluginActionContext): Promise<unknown>;
  prepareAction: HelmxHostApi['prepareAction'];
  assertReceiptAccess: HelmxHostApi['assertReceiptAccess'];
  assertContextUsable(what: string): void;
}

function watchLifetime(state: PluginState, parent?: AbortSignal) {
  const lifetime = new AbortController();
  const release = () => lifetime.abort();
  const signal = parent ? AbortSignal.any([parent, lifetime.signal]) : lifetime.signal;
  const forget = () => {
    state.hostReleases.delete(release);
    signal.removeEventListener('abort', forget);
  };
  state.hostReleases.add(release);
  signal.addEventListener('abort', forget, { once: true });
  return { signal, forget, release };
}

type NodeTick = 'read' | 'write' | 'run';

function assertNodeAccess(deps: HostApiDependencies, nodeId: string, tick: NodeTick, id?: number, ceiling?: ResourceDelegation) {
  if (tick !== 'read' && (ceiling?.query || deps.captureDelegation().query)) {
    throw new HelmxError('action_not_read_only', 'A query cannot mutate a node or execute commands', 403);
  }
  deps.assertResourceAccess([nodeResource(nodeId)], tick, id, ceiling);
}

// Only explicitly read-only methods qualify. Extensions such as writeFileCas
// and future filesystem methods must never acquire write access through read.
const ENV_READS = new Set<string>([
  'absolutePath', 'joinPath', 'readTextFile', 'openTextLineReader', 'readTextLines', 'readBinaryFile', 'openBinaryReader',
  'fileInfo', 'listDir', 'listFiles', 'openFileSearch', 'openDirReader', 'canonicalPath', 'exists', 'readScopedFile',
] satisfies (keyof ExecutionEnv | keyof BoundedFileReaderEnv<unknown>)[]);

function createControlledExecutionEnv(
  state: PluginState,
  nodeId: string,
  env: ExecutionEnv,
  deps: HostApiDependencies,
): ExecutionEnv {
  const pluginId = state.definition.id;
  const ceiling = deps.captureDelegation();
  const check = (tick: NodeTick) => assertNodeAccess(deps, nodeId, tick, undefined, ceiling);
  return new Proxy(env, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (prop === 'watch') {
        const watch: ExecutionEnv['watch'] = async (targets, listener, context) => {
          deps.assertContextUsable('host.executionEnv.watch');
          check('read');
          const { signal, forget, release } = watchLifetime(state, context.abortSignal);
          try {
            const opened = await deps.tracker.withTask(pluginId, 'host.executionEnv.watch', () => target.watch(targets, event => {
              if (signal.aborted) return;
              deps.assertContextUsable('host.executionEnv.watch.onChange');
              try { check('read'); } catch {
                release();
                listener({ kind: 'failed', error: new FileError('permission_denied', 'Node watch access denied') });
                return;
              }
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
        deps.assertContextUsable(`host.executionEnv.${name}`);
        check(name === 'exec' ? 'run' : ENV_READS.has(name) ? 'read' : 'write');
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        return result instanceof Promise ? deps.tracker.withTask(pluginId, `host.executionEnv.${name}`, () => result) : result;
      };
      Object.defineProperty(wrapped, 'name', { value: name, configurable: true });
      return wrapped;
    },
  });
}

const SCOPED_FS_READS = new Set<string>([
  'canonicalRoot', 'stat', 'readText', 'readTextTail', 'openBinaryStream', 'listDir', 'scanTree', 'watch',
] satisfies (keyof ScopedNodeFs)[]);

const SCOPED_FS_PASSTHROUGH = [
  'canonicalRoot', 'stat', 'readText', 'readTextTail', 'writeTextCas', 'createExclusive',
  'writeBinary', 'openBinaryStream', 'removeFile', 'renameFile', 'createDir', 'renameDir',
  'removeDir', 'listDir', 'scanTree',
] as const;

function createControlledScopedNodeFs(
  state: PluginState,
  fs: ScopedNodeFs,
  deps: HostApiDependencies,
): ScopedNodeFs {
  const pluginId = state.definition.id;
  const ceiling = deps.captureDelegation();
  const check = (tick: NodeTick) => assertNodeAccess(deps, fs.nodeId, tick, undefined, ceiling);
  const run = <T>(name: string, op: () => Promise<T>): Promise<T> => {
    deps.assertContextUsable(`host.scopedFs.${name}`);
    return deps.tracker.withTask(pluginId, `host.scopedFs.${name}`, () => {
      check(SCOPED_FS_READS.has(name) ? 'read' : 'write');
      return op();
    });
  };
  const callbacks: Omit<ScopedNodeFs, typeof SCOPED_FS_PASSTHROUGH[number]> = {
    nodeId: fs.nodeId,
    rootPath: fs.rootPath,
    watch: (target, onChange, signal) => run('watch', async () => {
      const { signal: combined, forget, release } = watchLifetime(state, signal);
      try {
        const watcher = await fs.watch(target, (event) => {
          if (combined.aborted) return;
          if (event.kind === 'failed') forget();
          deps.assertContextUsable('host.scopedFs.watch.onChange');
          try { check('read'); } catch {
            release();
            onChange({ kind: 'failed', error: { code: 'permission_denied', message: 'Node watch access denied' } });
            return;
          }
          onChange(event);
        }, combined);
        return { get mode() { return watcher.mode; }, stop() { forget(); return watcher.stop(); } };
      } catch (error) { forget(); throw error; }
    }),
    // Explicit callback security wrappers: re-verify plugin epoch inside user callbacks.
    updateTextCas: (path, updater, opts) => run('updateTextCas', () =>
      fs.updateTextCas(path, async snapshot => {
        deps.assertContextUsable('host.scopedFs.updateTextCas.updater');
        check('write');
        const content = await updater(snapshot);
        check('write');
        return content;
      }, opts)),
    editText: (path, edits, opts) => run('editText', () => fs.editText(path, edits,
      opts?.transformContent === undefined ? opts : {
        ...opts,
        transformContent: content => {
          deps.assertContextUsable('host.scopedFs.editText.transformContent');
          check('write');
          const transformed = opts.transformContent!(content);
          check('write');
          return transformed;
        },
      })),
  };
  const out = callbacks as ScopedNodeFs;
  for (const name of SCOPED_FS_PASSTHROUGH) {
    const fn = fs[name] as (...args: unknown[]) => Promise<unknown>;
    Object.assign(out, { [name]: (...args: unknown[]) => run(name, () => fn.apply(fs, args)) });
  }
  return out;
}

const inputFields = REQUEST_SCHEMAS.conversationInput.properties
const AGENT_REPORT_OPTIONS_VALIDATOR = compileValidator(
  s.object({
    quiet: s.optional(s.boolean()),
    quietCompletion: s.optional(s.boolean()),
    preserveTitle: s.optional(s.boolean()),
    attachments: inputFields.attachments,
    references: inputFields.references,
    model: inputFields.model,
    thinkingLevel: inputFields.thinkingLevel,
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
): HelmxAgentReportOptions {
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
    throw new HelmxError('validation_error', `invalid conversationId: ${String(conversationId)}`, 400);
  }
  if (typeof text !== 'string') {
    throw new HelmxError('validation_error', 'deliverAgentReport text must be a string', 400);
  }
  const { assertBeforeCommit, ...payload } = opts ?? {};
  if (assertBeforeCommit !== undefined && typeof assertBeforeCommit !== 'function') {
    throw new HelmxError('validation_error', 'deliverAgentReport requires a synchronous commit check', 400);
  }
  if (!AGENT_REPORT_OPTIONS_VALIDATOR.check(payload)) {
    const detail = formatValidationIssues(AGENT_REPORT_OPTIONS_VALIDATOR.errors(payload)) || 'invalid options';
    throw new HelmxError('validation_error', `deliverAgentReport ${detail}`, 400);
  }
  return {
    ...pickDefinedFields(opts, 'attachments', 'references', 'model', 'thinkingLevel', 'quiet', 'quietCompletion',
      'preserveTitle', 'assertBeforeCommit', 'whenBusy', 'whenPendingAsk', 'expectedStateSeq'),
    requestId: opts.requestId,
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
  const seen = new Set<string>();
  for (const raw of scope.allowActions) {
    if (typeof raw !== 'string' || raw.length === 0 || /\s/.test(raw) || raw.includes('*') || raw.includes('~')) {
      throw new HelmxError('validation_error', `allowActions entry must be an exact <pluginId>.<actionId> without wildcards, got ${String(raw)}`, 400);
    }
    const { pluginId: targetPluginId, actionId: targetActionId } = parseQualifiedActionId(raw);
    const qualified = `${targetPluginId}.${targetActionId}`;
    const details = { pluginId: callingPluginId, targetPluginId, actionId: targetActionId };
    if (isPermanentlyForbiddenScopedAction(targetPluginId, targetActionId)) {
      throw new HelmxError('forbidden', `Action ${qualified} is permanently forbidden in scoped process tokens`, 403, details);
    }
    const manifest = manifestByQualified.get(qualified);
    if (manifest !== undefined && manifest.visibility !== 'public') {
      throw new HelmxError('forbidden', `Action ${qualified} has visibility '${manifest.visibility}' and cannot be granted to a scoped process token`, 403, {
        ...details,
        visibility: manifest.visibility,
      });
    }
    if (!isBuiltinCaller) {
      if (targetPluginId !== callingPluginId) {
        throw new HelmxError('forbidden', `Plugin ${callingPluginId} cannot grant scoped process token access to foreign action ${qualified}`, 403, details);
      }
      if (manifest === undefined) {
        throw new HelmxError('forbidden', `Action ${qualified} is not a registered public action of plugin ${callingPluginId}`, 403, details);
      }
    }
    seen.add(qualified);
  }

  return {
    nodeId: scope.nodeId,
    ...(scope.conversationId !== undefined ? { conversationId: scope.conversationId } : {}),
    principal: resolvedPrincipal,
    allowActions: [...seen],
  };
}

const BACKEND_PORTS = {
  redact: 'sync',
  emitEvent: 'sync',
  listConversations: 'sync',
  visitConversations: 'sync',
  waitForInput: 'async',
  isConversationBusy: 'sync',
  getConversationOwnership: 'sync',
  markConversationOwnership: 'sync',
  listActiveSpawnExecutions: 'sync',
  completeText: 'async',
  refreshModels: 'async',
  dispatchTrigger: 'async',
  forkConversation: 'async',
  getConversationDetail: 'async',
  updateConversation: 'async',
  createAsk: 'async',
  cancelAsk: 'async',
  resolveSpawnTarget: 'async',
  listArtifacts: 'async',
} as const;

type PortDetails = (...args: unknown[]) => Record<string, unknown>;
type OptionalPort = [label: string, details?: PortDetails];
const convDetails: PortDetails = (id) => ({ conversationId: id });
const OPTIONAL_BACKEND_PORTS: Record<PluginHostOptionalFunctionPort, OptionalPort> = {
  listModels: ['model catalog reading'],
  submitInputGuarded: ['guarded input submission', convDetails],
  searchConversations: ['conversation search'],
  getConversationSubmission: ['durable submission lookup', convDetails],
  updateConversationGuarded: ['guarded conversation update', convDetails],
  setConversationRuntimeModel: ['runtime model switching', convDetails],
  abortAgentSubmission: ['isolated submission abort', convDetails],
  abortConversationGuarded: ['guarded abort', convDetails],
  deleteConversationGuarded: ['guarded conversation deletion', convDetails],
  resetConversationGuarded: ['guarded context reset', convDetails],
  compactConversationGuarded: ['guarded manual compaction', convDetails],
  createArtifact: ['artifact creation', convDetails],
  readArtifact: ['artifact reading', (conversationId, artifactId) => ({ conversationId, artifactId })],
};

export function wrapHostApi(state: PluginState, deps: HostApiDependencies): HelmxHostApi {
  const pluginId = state.definition.id;
  const backend = deps.backend;

  const guard = (what: string): void => {
    if (deps.inStopWindow() && STOP_WINDOW_HOST_CALLS.has(what)) return;
    deps.assertContextUsable(what);
  };

  const tracked = <T>(what: string, op: () => Promise<T>): Promise<T> => {
    guard(what);
    return deps.tracker.withTask(pluginId, what, op);
  };

  const acquire = (what: string) => (acquireFn: () => () => void): (() => void) => {
    guard(what);
    return trackHostRelease(state.hostReleases, acquireFn());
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
    const end = holdTask(deps.tracker, pluginId, opts.taskWhat);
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
  function forward<T extends object, K extends keyof T & string>(
    getPort: () => T | undefined,
    prefix: string,
    members: { [P in K]: undefined extends T[P] ? OptionalPort : T[P] extends (...args: never[]) => Promise<unknown> ? 'async' : 'sync' },
    label = prefix,
    details?: PortDetails,
    beforeCall?: (key: K, args: unknown[]) => void,
  ): Required<Pick<T, K>> {
    const wrapped: Record<string, unknown> = {};
    for (const key of Object.keys(members) as K[]) {
      const what = `${prefix}.${key}`;
      const mode = members[key];
      const optional = Array.isArray(mode);
      const [feature, info] = optional ? mode : [label, details];
      const invoke = (args: unknown[]) => {
        const port = getPort();
        const method = port?.[key];
        if (port === undefined || (optional && method === undefined)) {
          throw new HelmxError('not_supported', `Current host has not wired ${feature} (${what})`, 501, info?.(...args));
        }
        beforeCall?.(key, args);
        const call = () => Reflect.apply(method as (...a: unknown[]) => unknown, port, args);
        // Individual optional ports report missing wiring synchronously, before task admission.
        return optional ? deps.tracker.withTask(pluginId, what, () => Promise.resolve(call())) : call();
      };
      wrapped[key] = mode === 'async'
        ? (...args: unknown[]) => tracked(what, () => Promise.resolve(invoke(args)))
        : (...args: unknown[]) => { guard(what); return invoke(args); };
    }
    return wrapped as Required<Pick<T, K>>;
  }

  const checkCommand = ({ nodeId, conversationId }: { nodeId?: string; conversationId?: number }) => {
    const target = nodeId ?? (conversationId === undefined ? undefined : backend.getConversation(conversationId).nodeId);
    assertNodeAccess(deps, target ?? 'local', 'run', conversationId);
  };
  const api = forward(() => backend, 'host', { ...BACKEND_PORTS, ...OPTIONAL_BACKEND_PORTS });
  const { listConversations, visitConversations, searchConversations } = api;
  // Explicit security / lifecycle / callback / custom-501 wrappers.
  Object.defineProperty(api, 'isClosing', { get: () => backend.isClosing(), enumerable: true });
  return Object.assign(api as typeof api & Pick<HelmxHostApi, 'isClosing'>, {
    listConversations: (...args: Parameters<typeof listConversations>) => deps.withConversationQuery(() => listConversations(...args)),
    visitConversations: (...args: Parameters<typeof visitConversations>) => deps.withConversationQuery(() => visitConversations(...args)),
    searchConversations: (...args: Parameters<typeof searchConversations>) => deps.withConversationQuery(() => searchConversations(...args)),
    getConversation(id: number) {
      guard('host.getConversation');
      deps.assertConversationRead(id);
      return backend.getConversation(id);
    },
    onEvent(type: string, listener: (payload: unknown) => MaybePromise<void>): () => void {
      return acquire(`host.onEvent:${type}`)(() => {
        let subscribed = true;
        const unsubscribe = backend.onEvent(type, (payload: unknown) => {
          // Dispatch snapshots listeners before awaiting each one. Teardown can win between callbacks.
          if (!subscribed || !deps.isCurrent()) return;
          // A synchronous filter that ignored an unrelated event must release its hold before the next disable.
          const release = holdTask(deps.tracker, pluginId, `event:${type}`);
          try {
            const pending = listener(payload);
            if (pending) return Promise.resolve(pending).finally(release);
            release();
          } catch (error) { release(); throw error; }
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
      const dispose = trackHostRelease(state.hostReleases, () => { rawHandle.dispose(); });
      return {
        token: rawHandle.token,
        principal: rawHandle.principal,
        dispose,
      };
    },
    resolveTurnRequest: (signal?: AbortSignal) => {
      guard('host.resolveTurnRequest');
      return backend.resolveTurnRequest?.(signal);
    },
    // During hot enable, a service may bootstrap its own managed conversations before public activation.
    createConversation: (init: Parameters<HelmxHostApi['createConversation']>[0]) =>
      tracked('host.createConversation', () => backend.createConversation(init,
        state.startWindow ? () => state.startWindow && deps.isCurrent() ? pluginId : undefined : undefined)),
    deliverAgentReport: (id: number, text: string, opts: HelmxAgentReportOptions) =>
      tracked('host.deliverAgentReport', async () => {
        await backend.deliverAgentReport(id, text, normalizeAgentReportOptions(id, text, opts), pluginId);
      }),
    manageConversation: (id: number, options?: Parameters<HelmxHostApi['manageConversation']>[1]) =>
      acquire('host.manageConversation')(() => backend.manageConversation(id, pluginId, options)),

    prepareAction: (targetPluginId: string, actionId: string, input: unknown, context?: PluginActionContext) => {
      guard('host.prepareAction');
      return deps.prepareAction(targetPluginId, actionId, input, context);
    },
    invokeAction: async (targetPluginId: string, actionId: string, input: unknown, context?: PluginActionContext) => {
      guard('host.invokeAction');
      const sink = context?.onCommitted;
      if (sink && !isBuiltinNamespace(pluginId)) throw new HelmxError('forbidden', 'Only built-in services may record action receipts', 403);
      const onCommitted: PluginActionContext['onCommitted'] = sink && ((value, reads) =>
        sink(deps.options.redactText ? redactJsonValue(value, deps.options.redactText) : value, reads));
      const call = onCommitted ? { ...context, onCommitted } : context;
      const raw = await deps.tracker.withTask(pluginId, `host.invokeAction:${targetPluginId}.${actionId}`, () =>
        Promise.resolve(deps.invokeAction(targetPluginId, actionId, input, call)),
      );
      return deps.options.redactText ? redactJsonValue(raw, deps.options.redactText) : raw;
    },
    hasStoredSessionDoc(owner: string, name: string, conversationId: number) {
      guard('host.hasStoredSessionDoc');
      const store = deps.options.sessionDocs;
      return store && store.get(owner, name, conversationId) !== undefined;
    },
    listActions: () => { guard('host.listActions'); return deps.listActions(); },
    captureDelegation: () => { guard('host.captureDelegation'); return deps.captureDelegation(); },
    withDelegation: <T>(delegation: ReturnType<HelmxHostApi['captureDelegation']>, operation: () => T) => {
      guard('host.withDelegation');
      if (!delegation) throw new HelmxError('resource_forbidden', 'Missing delegation', 403);
      return deps.withDelegation(delegation, operation);
    },
    guardConversationAccess: (...args: Parameters<HelmxHostApi['guardConversationAccess']>) => {
      guard('host.guardConversationAccess');
      const recheck = deps.guardConversationAccess(...args);
      return () => { guard('host.guardConversationAccess'); recheck(); };
    },
    assertReceiptAccess: (...args: Parameters<HelmxHostApi['assertReceiptAccess']>) => {
      guard('host.assertReceiptAccess');
      if (!isBuiltinNamespace(pluginId)) throw new HelmxError('forbidden', 'A receipt requires a trusted journal', 403);
      deps.assertReceiptAccess(...args);
    },
    assertResourceAccess: (...args: Parameters<HelmxHostApi['assertResourceAccess']>) => {
      guard('host.assertResourceAccess');
      deps.assertResourceAccess(...args);
    },
    listPlugins: () => { guard('host.listPlugins'); return deps.list(); },
    listUi: () => { guard('host.listUi'); return deps.listUi(); },

    profiles: forward(() => backend.profiles, 'host.profiles', {
      list: 'async', get: 'async', getSystem: 'async', save: 'async', directory: 'async',
    }),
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
    assetSources: forward(() => backend.assetSources, 'host.assetSources', {
      getHubDataDir: 'sync',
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
    }, 'asset sources'),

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

    spawnAgent: (request) => tracked('host.spawnAgent', () => {
      if (deps.captureDelegation().query) throw new HelmxError('action_not_read_only', 'A query cannot spawn an agent', 403);
      return backend.spawnAgent(pluginSpawnRequest(request, pluginId));
    }),
    execEnv: (req, opts) => tracked('host.execEnv', () => {
      checkCommand(req);
      return backend.execEnv(req, opts);
    }),
    runGate: (command, opts) => tracked('host.runGate', () => {
      checkCommand(opts ?? {});
      return backend.runGate(command, opts);
    }),
    atomicWriteFile: (path, content) => tracked('host.atomicWriteFile', () => {
      assertNodeAccess(deps, 'local', 'write');
      return backend.atomicWriteFile(path, content);
    }),
    inspectNodePathUsage: (input) => tracked('host.inspectNodePathUsage', () => {
      assertNodeAccess(deps, input.nodeId, 'read');
      return backend.inspectNodePathUsage(input);
    }),
    openTunnel: backend.openTunnel === undefined
      ? ((nodeId: string): Promise<never> => {
          guard('host.openTunnel');
          throw new HelmxError('node_tunnel_not_supported', `Current host has not wired the node tunnel port (host.openTunnel(${nodeId}) unavailable)`, 501, { nodeId });
        })
      : ((nodeId: string, target: NodeTunnelTarget, signal?: AbortSignal) =>
          trackLiveHostResource({
            guardWhat: 'host.openTunnel',
            taskWhat: `host.openTunnel:${nodeId}`,
            open: () => {
              // Disposal closes PluginHost before calling stop(). Cleanup tunnels
              // still require the live policy for every captured subject.
              if (deps.inStopWindow()) {
                const { subjects, query } = deps.captureDelegation();
                if (query || !subjects.length) throw new HelmxError('resource_forbidden', 'Cleanup tunnel denied', 403);
                for (const subject of subjects) backend.resourceAccess.assertAccess(subject, [nodeResource(nodeId)], 'run');
              } else assertNodeAccess(deps, nodeId, 'run');
              return backend.openTunnel!(nodeId, target, signal);
            },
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
            open: () => {
              assertNodeAccess(deps, nodeId, 'run');
              return backend.openPipeProcess!(nodeId, input, signal);
            },
            release: (handle) => { handle.close(); },
            abortAfterGuardFail: (handle) => { handle.exited.catch(() => undefined); handle.close(); },
            releaseTaskAfterConnect: input?.detachable === true,
            attachCleanup: (handle, onSettled) => { handle.exited.then(onSettled, onSettled); },
          })) as HelmxHostOpenPipeProcessPort,

    executionEnv: (nodeId: string, cwd: string) => {
      guard('host.executionEnv');
      assertNodeAccess(deps, nodeId, 'read');
      return createControlledExecutionEnv(state, nodeId, backend.executionEnv(nodeId, cwd), deps);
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
        assertNodeAccess(deps, nodeId, 'read');
        return port(nodeId, rootPath, opts, signal);
      }),
    scopedFs: (target: Parameters<NonNullable<PluginHostBackend['scopedFs']>>[0]) => {
      guard('host.scopedFs');
      const port = backend.scopedFs;
      if (port === undefined) {
        throw new HelmxError('not_supported', 'Current host has not wired scoped cross-node filesystem (host.scopedFs)', 501, { nodeId: target.nodeId });
      }
      assertNodeAccess(deps, target.nodeId, 'read');
      return createControlledScopedNodeFs(state, port(target), deps);
    },
    readOnlyGitHistory: forward(() => backend.readOnlyGitHistory, 'host.readOnlyGitHistory', {
      detectRepo: 'async',
      listFileHistory: 'async',
      readFileRevision: 'async',
      initRepo: 'async',
    }, 'read-only Git history', (nodeId) => ({ nodeId }),
      (key, [nodeId]) => assertNodeAccess(deps, nodeId as string, key === 'initRepo' ? 'write' : 'read')),
  } satisfies Partial<HelmxHostApi>);
}
