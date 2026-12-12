/**
 * Coordinates mounting, unmounting, and lifecycle guards for plugin model `Provider`s.
 */
import type { Provider } from '@earendil-works/pi-ai';
import {
  HelmxError,
  MODEL_EXECUTION_MODES,
  isPlainObject,
  type ModelExecutionMode,
  type ModelTurnTraceSource,
  type PluginProviderOptions,
  type PluginProviderTurnTraceOptions,
} from '@helmx/protocol';
import {
  toJsonSafeError,
  type JsonSafeErrorInfo,
} from './shared.js'
import type {
  PluginProviderPort,
  PluginState,
  ProviderEntry,
} from './types.js';

/**
 * Validates `Provider` shape at registration time (minimum pi-ai `Provider` contract):
 * non-empty `id`/`name`, plain `auth` object declaring `apiKey` and/or `oauth`, and
 * `getModels`/`stream`/`streamSimple` functions. Invalid providers fail loudly at boundary.
 */
export function assertValidProviderShape(pluginId: string, provider: Provider): void {
  const fail = (detail: string): HelmxError =>
    new HelmxError('invalid_provider_spec', `Plugin ${pluginId} declared provider ${detail}`, 400, { pluginId });
  if (!isPlainObject(provider)) throw fail('must be a plain object');
  const { id, name, auth } = provider as { id?: unknown; name?: unknown; auth?: unknown };
  if (typeof id !== 'string' || id.length === 0) throw fail('missing non-empty string id');
  if (typeof name !== 'string' || name.length === 0) throw fail(`(${id}) missing non-empty string name`);
  if (!isPlainObject(auth)) throw fail(`(${id}) auth must be a plain object`);
  if (auth['apiKey'] === undefined && auth['oauth'] === undefined) {
    throw fail(`(${id}) auth must declare apiKey or oauth (pi-ai ProviderAuth contract)`);
  }
  for (const fn of ['getModels', 'stream', 'streamSimple'] as const) {
    if (typeof (provider as Record<string, unknown>)[fn] !== 'function') {
      throw fail(`(${id}) is missing ${fn} function`);
    }
  }
}

const VALID_EXECUTION_MODES: ReadonlySet<string> = new Set<string>(MODEL_EXECUTION_MODES);
const ERROR_CODE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * Validates and normalizes optional `PluginProviderOptions` declared via `ctx.provider(provider, options?)`
 * or `ModelRegistry.registerRuntimeProvider(provider, pluginId, options?)`.
 */
export function normalizePluginProviderOptions(
  ownerLabel: string,
  providerId: string,
  options: PluginProviderOptions | undefined,
): PluginProviderOptions | undefined {
  if (options === undefined) return undefined;
  const fail = (detail: string): HelmxError =>
    new HelmxError(
      'invalid_provider_spec',
      `${ownerLabel} declared provider (${providerId}) options ${detail}`,
      400,
      { providerId },
    );
  if (!isPlainObject(options)) throw fail('must be a plain object');
  const rawMode = (options as Record<string, unknown>)['executionMode'];
  let executionMode: ModelExecutionMode | undefined;
  if (rawMode !== undefined) {
    if (typeof rawMode !== 'string' || !VALID_EXECUTION_MODES.has(rawMode)) {
      throw fail(`executionMode must be one of ${MODEL_EXECUTION_MODES.join(' | ')}`);
    }
    executionMode = rawMode as ModelExecutionMode;
  }
  const rawDisable = (options as Record<string, unknown>)['disableAutoCompaction'];
  let disableAutoCompaction: boolean | undefined;
  if (rawDisable !== undefined) {
    if (typeof rawDisable !== 'boolean') {
      throw fail('disableAutoCompaction must be a boolean');
    }
    disableAutoCompaction = rawDisable;
  }
  const rawErrorCode = (options as Record<string, unknown>)['statelessCompletionErrorCode'];
  let statelessCompletionErrorCode: string | undefined;
  if (rawErrorCode !== undefined) {
    if (typeof rawErrorCode !== 'string' || !ERROR_CODE_PATTERN.test(rawErrorCode)) {
      throw fail(`statelessCompletionErrorCode must match ${ERROR_CODE_PATTERN.source}`);
    }
    statelessCompletionErrorCode = rawErrorCode;
  }
  const rawTurnTrace = (options as Record<string, unknown>)['turnTrace'];
  let turnTrace: PluginProviderTurnTraceOptions | undefined;
  if (rawTurnTrace !== undefined) {
    if (!isPlainObject(rawTurnTrace)) {
      throw fail('turnTrace must be a plain object');
    }
    const rawLiveDoc = rawTurnTrace['liveDoc'];
    const rawArchiveDoc = rawTurnTrace['archiveDoc'];
    if (typeof rawLiveDoc !== 'string' || rawLiveDoc.trim().length === 0) {
      throw fail('turnTrace.liveDoc must be a non-empty string');
    }
    if (typeof rawArchiveDoc !== 'string' || rawArchiveDoc.trim().length === 0) {
      throw fail('turnTrace.archiveDoc must be a non-empty string');
    }
    turnTrace = Object.freeze({
      liveDoc: rawLiveDoc.trim(),
      archiveDoc: rawArchiveDoc.trim(),
    });
  }
  if (
    executionMode === undefined &&
    disableAutoCompaction === undefined &&
    statelessCompletionErrorCode === undefined &&
    turnTrace === undefined
  ) {
    return undefined;
  }
  return Object.freeze({
    ...(executionMode !== undefined ? { executionMode } : {}),
    ...(disableAutoCompaction !== undefined ? { disableAutoCompaction } : {}),
    ...(statelessCompletionErrorCode !== undefined ? { statelessCompletionErrorCode } : {}),
    ...(turnTrace !== undefined ? { turnTrace } : {}),
  });
}

/**
 * Stamps the registering plugin's own ID onto a normalized `PluginProviderTurnTraceOptions`
 * to build an immutable `ModelTurnTraceSource` (never trusts any caller-supplied `pluginId`).
 */
export function stampProviderTurnTrace(
  pluginId: string | undefined,
  providerId: string,
  turnTrace: PluginProviderTurnTraceOptions | undefined,
): ModelTurnTraceSource | undefined {
  if (turnTrace === undefined) return undefined;
  if (typeof pluginId !== 'string' || pluginId.trim().length === 0) {
    throw new HelmxError(
      'invalid_provider_spec',
      `Runtime provider (${providerId}) declared options.turnTrace without an owning pluginId`,
      400,
      { providerId },
    );
  }
  return Object.freeze({
    pluginId: pluginId.trim(),
    liveDoc: turnTrace.liveDoc,
    archiveDoc: turnTrace.archiveDoc,
  });
}

/**
 * Unregisters entries in reverse mount order (shared by registration rollback and normal teardown): each handle is
 * nullified before awaiting so an entry can never be unmounted twice, and every failure is collected as JSON-safe info.
 */
async function unregisterReverse(entries: readonly ProviderEntry[]): Promise<Array<{ providerId: string; error: JsonSafeErrorInfo }>> {
  const errors: Array<{ providerId: string; error: JsonSafeErrorInfo }> = [];
  for (const entry of [...entries].reverse()) {
    const unregister = entry.unregister;
    entry.unregister = null;
    if (!unregister) continue;
    try {
      await unregister();
    } catch (err) {
      errors.push({ providerId: entry.provider.id, error: toJsonSafeError(err) });
    }
  }
  return errors;
}

/**
 * Mounts all providers declared in this enable cycle before service startup:
 * - Throws 501 if `port` is missing while providers are declared (never silently drops);
 * - Rolls back mounted providers in reverse order on failure and aggregates unregister errors.
 */
export async function registerProviders(state: PluginState, port?: PluginProviderPort): Promise<void> {
  if (state.providers.length === 0) return;
  if (!port) {
    throw new HelmxError(
      'provider_port_unavailable',
      `Plugin ${state.definition.id} declared providers, but PluginHost has no provider mount port wired (runtime missing)`,
      501,
      { pluginId: state.definition.id, providers: state.providers.map((p) => p.provider.id) },
    );
  }
  const pluginId = state.definition.id;
  const mounted: ProviderEntry[] = [];
  try {
    for (const entry of state.providers) {
      entry.unregister = await port.register(entry.provider, pluginId, entry.options);
      mounted.push(entry);
    }
  } catch (err) {
    const rollbackErrors = await unregisterReverse(mounted);
    if (err instanceof HelmxError) {
      throw rollbackErrors.length > 0
        ? new HelmxError(err.code, err.message, err.status, {
            ...((err.details as object) ?? {}),
            unregisterErrors: rollbackErrors,
          })
        : err;
    }
    throw new HelmxError(
      'plugin_provider_register_failed',
      `Plugin ${pluginId} failed to register provider: ${err instanceof Error ? err.message : String(err)}`,
      500,
      { pluginId, unregisterErrors: rollbackErrors },
    );
  }
}

/**
 * Unregisters mounted providers in reverse order (called after services stop). Nullifies handles before
 * unregistering to prevent duplicate unmounts and aggregates all failures explicitly.
 */
export async function unregisterProviders(state: PluginState): Promise<void> {
  const errors = await unregisterReverse(state.providers);
  if (errors.length > 0) {
    throw new HelmxError(
      'plugin_provider_unregister_failed',
      `Plugin ${state.definition.id} failed to unregister providers: ${errors.map((e) => e.providerId).join(', ')}`,
      500,
      { pluginId: state.definition.id, unregisterErrors: errors },
    );
  }
}

/** Pre-disable/unregister check: rejects if the provider port still has active streams/refreshes. */
export function assertProvidersIdle(
  pluginId: string,
  state: PluginState | undefined,
  port?: PluginProviderPort,
): void {
  if (!state || state.providers.length === 0) return;
  try {
    port?.assertIdle?.(pluginId);
  } catch (err) {
    if (err instanceof HelmxError) throw err;
    throw new HelmxError(
      'plugin_has_live_tasks',
      `Plugin ${pluginId} provider port reported active in-flight tasks: ${err instanceof Error ? err.message : String(err)}`,
      409,
      { pluginId, providerIdleCheckError: toJsonSafeError(err) },
    );
  }
}

/** Re-checks plugin lifecycle at model request/refresh start to close preflight teardown races. */
export function assertProviderAvailable(state: PluginState | undefined, pluginId: string): void {
  if (state && (state.phase === 'deactivating' || (!state.enabled && state.phase === 'idle'))) {
    throw new HelmxError('plugin_disabled', `Plugin ${pluginId} is deactivating or disabled`, 409);
  }
}
