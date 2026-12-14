/**
 * host-api: constructs the plugin-facing `ctx.host` facade, forwarding explicitly to backend ports
 * and grouped by the protocol capability domains (`HelmxHostApi` slices): Core / Trigger /
 * Conversation / Ask / Agent / Action / Asset / Env.
 */
import {
  HelmxError,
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
  type TurnRequestContext,
} from '@helmx/protocol';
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
    readTextTail: (relPath, opts) => run('readTextTail', () => fs.readTextTail(relPath, opts)),
    writeTextCas: (relPath, content, opts) => run('writeTextCas', () => fs.writeTextCas(relPath, content, opts)),
    updateTextCas: (relPath, updater, opts) =>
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
    editText: (relPath, edits, opts) =>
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
    createExclusive: (relPath, content, opts) => run('createExclusive', () => fs.createExclusive(relPath, content, opts)),
    writeBinary: (relPath, bytes, opts) => run('writeBinary', () => fs.writeBinary(relPath, bytes, opts)),
    openBinaryStream: (relPath, opts) => run('openBinaryStream', () => fs.openBinaryStream(relPath, opts)),
    removeFile: (relPath, opts) => run('removeFile', () => fs.removeFile(relPath, opts)),
    renameFile: (fromRelPath, toRelPath, opts) => run('renameFile', () => fs.renameFile(fromRelPath, toRelPath, opts)),
    createDir: (relPath, opts) => run('createDir', () => fs.createDir(relPath, opts)),
    renameDir: (fromRelPath, toRelPath, opts) => run('renameDir', () => fs.renameDir(fromRelPath, toRelPath, opts)),
    removeDir: (relPath, opts) => run('removeDir', () => fs.removeDir(relPath, opts)),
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

const AGENT_REPORT_OPTIONS_VALIDATOR = compileValidator(
  s.object({
    requestId: s.string({ pattern: /\S/ }),
    whenBusy: s.optional(s.enum(['followUp', 'steer'] as const)),
    meta: s.object(
      { renderer: s.string({ pattern: /\S/ }) },
      { additionalProperties: true },
    ),
  }),
);

/** Validates and normalizes `deliverAgentReport` options at both host and service boundaries. */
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
    meta: { ...opts.meta, renderer: opts.meta.renderer },
  };
}

/**
 * Validates and normalizes a plugin's `issueScopedProcessToken(scope)` request:
 * - Stamps/verifies unforgeable `principal` (`plugin:<pluginId>:<subject>` for non-builtin plugins;
 *   builtin plugins may delegate cross-plugin principals such as `plugin:builtin:swarm:<groupId>:<member>`);
 * - Enforces exact `<pluginId>.<actionId>` whitelist (no wildcards), permanent exclusion of credentials/auth/asks
 *   decisions and non-`public` actions, and self-plugin-only action scope for non-builtin plugins.
 */
function normalizeScopedTokenRequest(
  callingPluginId: string,
  scope: ProcessTokenScope,
  registeredActions: readonly ActionManifest[],
): ProcessTokenScope {
  if (typeof scope?.nodeId !== 'string' || !isValidNodeId(scope.nodeId)) {
    throw new HelmxError(
      'validation_error',
      `issueScopedProcessToken nodeId must be a valid node ID, got ${String(scope?.nodeId)}`,
      400,
    );
  }
  if (
    scope.conversationId !== undefined &&
    (typeof scope.conversationId !== 'number' ||
      !Number.isSafeInteger(scope.conversationId) ||
      scope.conversationId <= 0)
  ) {
    throw new HelmxError(
      'validation_error',
      `issueScopedProcessToken conversationId must be a positive safe integer, got ${String(scope.conversationId)}`,
      400,
    );
  }
  if (typeof scope.principal !== 'string' || !SCOPED_PRINCIPAL_RE.test(scope.principal)) {
    throw new HelmxError(
      'validation_error',
      `issueScopedProcessToken principal must match ${SCOPED_PRINCIPAL_RE.source} (no '~' or whitespace)`,
      400,
    );
  }

  const isBuiltinCaller = isBuiltinNamespace(callingPluginId);
  let resolvedPrincipal: string;
  if (scope.principal.startsWith('plugin:')) {
    const ownPrefix = `plugin:${callingPluginId}:`;
    if (!isBuiltinCaller) {
      if (!scope.principal.startsWith(ownPrefix) || scope.principal.length <= ownPrefix.length) {
        throw new HelmxError(
          'forbidden',
          `Plugin ${callingPluginId} cannot issue scoped tokens for principal '${scope.principal}'`,
          403,
          { pluginId: callingPluginId, principal: scope.principal },
        );
      }
    } else {
      const rest = scope.principal.slice('plugin:'.length);
      const sep = rest.indexOf(':');
      if (sep <= 0 || sep >= rest.length - 1) {
        throw new HelmxError(
          'validation_error',
          `Scoped process token principal '${scope.principal}' must have format plugin:<pluginId>:<subject>`,
          400,
        );
      }
    }
    resolvedPrincipal = scope.principal;
  } else {
    resolvedPrincipal = `plugin:${callingPluginId}:${scope.principal}`;
    if (!SCOPED_PRINCIPAL_RE.test(resolvedPrincipal)) {
      throw new HelmxError(
        'validation_error',
        `Resolved scoped process token principal '${resolvedPrincipal}' exceeds allowed format`,
        400,
      );
    }
  }

  if (!Array.isArray(scope.allowActions) || scope.allowActions.length === 0) {
    throw new HelmxError(
      'validation_error',
      'issueScopedProcessToken allowActions must be a non-empty array of <pluginId>.<actionId>',
      400,
    );
  }
  if (scope.allowActions.length > MAX_SCOPED_ALLOW_ACTIONS) {
    throw new HelmxError(
      'validation_error',
      `issueScopedProcessToken allowActions exceeds maximum of ${MAX_SCOPED_ALLOW_ACTIONS} entries`,
      400,
    );
  }

  const manifestByQualified = new Map<string, ActionManifest>();
  for (const manifest of registeredActions) {
    manifestByQualified.set(`${manifest.pluginId}.${manifest.id}`, manifest);
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of scope.allowActions) {
    if (typeof raw !== 'string' || raw.length === 0 || /\s/.test(raw) || raw.includes('*') || raw.includes('~')) {
      throw new HelmxError(
        'validation_error',
        `allowActions entry must be an exact <pluginId>.<actionId> without wildcards, got ${String(raw)}`,
        400,
      );
    }
    const { pluginId: targetPluginId, actionId: targetActionId } = parseQualifiedActionId(raw);
    const qualified = `${targetPluginId}.${targetActionId}`;
    if (isPermanentlyForbiddenScopedAction(targetPluginId, targetActionId)) {
      throw new HelmxError(
        'forbidden',
        `Action ${qualified} is permanently forbidden in scoped process tokens`,
        403,
        { pluginId: callingPluginId, targetPluginId, actionId: targetActionId },
      );
    }
    const manifest = manifestByQualified.get(qualified);
    if (manifest !== undefined && manifest.visibility !== 'public') {
      throw new HelmxError(
        'forbidden',
        `Action ${qualified} has visibility '${manifest.visibility}' and cannot be granted to a scoped process token`,
        403,
        { pluginId: callingPluginId, targetPluginId, actionId: targetActionId, visibility: manifest.visibility },
      );
    }
    if (!isBuiltinCaller) {
      if (targetPluginId !== callingPluginId) {
        throw new HelmxError(
          'forbidden',
          `Plugin ${callingPluginId} cannot grant scoped process token access to foreign action ${qualified}`,
          403,
          { pluginId: callingPluginId, targetPluginId, actionId: targetActionId },
        );
      }
      if (manifest === undefined) {
        throw new HelmxError(
          'forbidden',
          `Action ${qualified} is not a registered public action of plugin ${callingPluginId}`,
          403,
          { pluginId: callingPluginId, targetPluginId, actionId: targetActionId },
        );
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

/**
 * Wraps an optional object port (`kitSync`, `readOnlyGitHistory`): resolves the backend port at call time
 * (never captured at wrap time so a host may install it after registration), applies epoch guard (and task
 * tracking for async members), and rejects unwired ports with explicit 501 `not_supported`.
 */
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
    const mode = members[key];
    const what = `${prefix}.${key}`;
    const invoke = (args: unknown[]): unknown => {
      const port = getPort();
      if (port === undefined) {
        throw new HelmxError('not_supported', `Current host has not wired ${label} (${what})`, 501, details?.(...args));
      }
      const method = port[key] as unknown as (...callArgs: unknown[]) => unknown;
      return Reflect.apply(method, port, args);
    };
    wrapped[key] =
      mode === 'sync'
        ? (...args: unknown[]) => {
            guard(what);
            return invoke(args);
          }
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

const READ_ONLY_GIT_HISTORY_MEMBERS: {
  [K in keyof NonNullable<PluginHostBackend['readOnlyGitHistory']>]: OptionalPortMemberMode;
} = {
  detectRepo: 'async',
  listFileHistory: 'async',
  readFileRevision: 'async',
  initRepo: 'async',
  commitPaths: 'async',
};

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

  /**
   * Tracks a long-lived host resource (`openTunnel` / `openPipeProcess`): begins `liveTasks` before
   * opening, re-verifies the epoch guard after connect, registers an idempotent `hostReleases` handle,
   * and settles tracking on resource close/exit (or immediately after connect when `releaseTaskAfterConnect`).
   */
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
      const onSettled = (): void => {
        state.hostReleases.delete(release);
        end();
      };
      try {
        guard(opts.guardWhat);
      } catch (error) {
        opts.abortAfterGuardFail(resource);
        throw error;
      }
      state.hostReleases.add(release);
      if (opts.releaseTaskAfterConnect) {
        // Handshake finished: release liveTasks so detachable control pipes do not hard-block disable --force.
        end();
      }
      opts.attachCleanup(resource, onSettled);
      return resource;
    } catch (error) {
      end();
      throw error;
    }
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
    issueScopedProcessToken(scope: ProcessTokenScope): ScopedProcessTokenHandle {
      guard('host.issueScopedProcessToken');
      const port = backend.issueScopedProcessToken;
      if (port === undefined) {
        throw new HelmxError(
          'not_supported',
          'Current host has not wired scoped process token issuance (host.issueScopedProcessToken)',
          501,
        );
      }
      const normalizedScope = normalizeScopedTokenRequest(pluginId, scope, deps.listActions());
      const rawHandle = port(normalizedScope);
      const release = idempotentRelease(() => {
        rawHandle.dispose();
      });
      state.hostReleases.add(release);
      return {
        token: rawHandle.token,
        principal: rawHandle.principal,
        dispose: () => {
          state.hostReleases.delete(release);
          release();
        },
      };
    },
    resolveTurnRequest(signal?: AbortSignal): TurnRequestContext | undefined {
      guard('host.resolveTurnRequest');
      return backend.resolveTurnRequest?.(signal);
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
    kitSync: wrapOptionalPortGroup(
      () => backend.kitSync,
      'host.kitSync',
      'companion skill kit support',
      guard,
      tracked,
      KIT_SYNC_MEMBERS,
    ),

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
      : ((nodeId: string, target: NodeTunnelTarget, signal?: AbortSignal) =>
          trackLiveHostResource({
            guardWhat: 'host.openTunnel',
            taskWhat: `host.openTunnel:${nodeId}`,
            open: () => backend.openTunnel!(nodeId, target, signal),
            release: (duplex) => { duplex.destroy(); },
            abortAfterGuardFail: (duplex) => {
              duplex.once('error', () => undefined);
              duplex.destroy();
            },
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
      : ((nodeId: string, input: OpenPipeProcessInput, signal?: AbortSignal) =>
          trackLiveHostResource({
            guardWhat: 'host.openPipeProcess',
            taskWhat: `host.openPipeProcess:${nodeId}`,
            open: () => backend.openPipeProcess!(nodeId, input, signal),
            release: (handle) => { handle.close(); },
            abortAfterGuardFail: (handle) => {
              handle.exited.catch(() => undefined);
              handle.close();
            },
            releaseTaskAfterConnect: input?.detachable === true,
            attachCleanup: (handle, onSettled) => {
              handle.exited.then(onSettled, onSettled);
            },
          })) as HelmxHostOpenPipeProcessPort,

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
    readOnlyGitHistory: wrapOptionalPortGroup(
      () => backend.readOnlyGitHistory,
      'host.readOnlyGitHistory',
      'read-only Git history',
      guard,
      tracked,
      READ_ONLY_GIT_HISTORY_MEMBERS,
      (nodeId) => ({ nodeId }),
    ),
    inspectNodePathUsage: (input) => tracked('host.inspectNodePathUsage', () => backend.inspectNodePathUsage(input)),
  };
}
