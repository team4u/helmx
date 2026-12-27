import type { Provider } from '@earendil-works/pi-ai';
import {
  HelmxError, MODEL_EXECUTION_MODES, errorMessageOf, isPlainObject,
  type ModelTurnTraceSource, type PluginProviderOptions, type PluginProviderTurnTraceOptions,
} from '@helmx/protocol';
import { toJsonSafeError, type JsonSafeErrorInfo } from './shared.js';
import type { PluginProviderPort, PluginState, ProviderEntry } from './types.js';

const ERROR_CODE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function assertValidProviderShape(pluginId: string, provider: Provider): void {
  function fail(detail: string): never { throw new HelmxError('invalid_provider_spec', `Plugin ${pluginId} declared provider ${detail}`, 400, { pluginId }); }
  if (!isPlainObject(provider)) fail('must be a plain object');
  const { id, name, auth } = provider as { id?: unknown; name?: unknown; auth?: unknown };
  if (typeof id !== 'string' || !id) fail('missing non-empty string id');
  if (typeof name !== 'string' || !name) fail(`(${id}) missing non-empty string name`);
  if (!isPlainObject(auth)) fail(`(${id}) auth must be a plain object`);
  if (auth['apiKey'] === undefined && auth['oauth'] === undefined) fail(`(${id}) auth must declare apiKey or oauth (pi-ai ProviderAuth contract)`);
  for (const fn of ['getModels', 'stream', 'streamSimple'] as const) {
    if (typeof (provider as Record<string, unknown>)[fn] !== 'function') fail(`(${id}) is missing ${fn} function`);
  }
}

export function normalizePluginProviderOptions(ownerLabel: string, providerId: string, options: PluginProviderOptions | undefined): PluginProviderOptions | undefined {
  if (options === undefined) return undefined;
  function fail(detail: string): never { throw new HelmxError('invalid_provider_spec', `${ownerLabel} declared provider (${providerId}) options ${detail}`, 400, { providerId }); }
  if (!isPlainObject(options)) fail('must be a plain object');
  const { executionMode, disableAutoCompaction, statelessCompletionErrorCode, turnTrace } = options;
  const out: { -readonly [K in keyof PluginProviderOptions]: PluginProviderOptions[K] } = {};
  if (executionMode !== undefined) {
    const mode = MODEL_EXECUTION_MODES.find(value => value === executionMode);
    if (!mode) fail(`executionMode must be one of ${MODEL_EXECUTION_MODES.join(' | ')}`);
    out.executionMode = mode;
  }
  if (disableAutoCompaction !== undefined) {
    if (typeof disableAutoCompaction !== 'boolean') fail('disableAutoCompaction must be a boolean');
    out.disableAutoCompaction = disableAutoCompaction;
  }
  if (statelessCompletionErrorCode !== undefined) {
    if (typeof statelessCompletionErrorCode !== 'string' || !ERROR_CODE_PATTERN.test(statelessCompletionErrorCode)) fail(`statelessCompletionErrorCode must match ${ERROR_CODE_PATTERN.source}`);
    out.statelessCompletionErrorCode = statelessCompletionErrorCode;
  }
  if (turnTrace !== undefined) {
    if (!isPlainObject(turnTrace)) fail('turnTrace must be a plain object');
    const { liveDoc, archiveDoc } = turnTrace;
    if (typeof liveDoc !== 'string' || !liveDoc.trim()) fail('turnTrace.liveDoc must be a non-empty string');
    if (typeof archiveDoc !== 'string' || !archiveDoc.trim()) fail('turnTrace.archiveDoc must be a non-empty string');
    out.turnTrace = Object.freeze({ liveDoc: liveDoc.trim(), archiveDoc: archiveDoc.trim() });
  }
  return Object.keys(out).length > 0 ? Object.freeze(out) : undefined;
}

export function stampProviderTurnTrace(pluginId: string | undefined, providerId: string, turnTrace: PluginProviderTurnTraceOptions | undefined): ModelTurnTraceSource | undefined {
  if (!turnTrace) return undefined;
  if (typeof pluginId !== 'string' || !pluginId.trim()) {
    throw new HelmxError('invalid_provider_spec', `Runtime provider (${providerId}) declared options.turnTrace without an owning pluginId`, 400, { providerId });
  }
  return Object.freeze({ pluginId: pluginId.trim(), liveDoc: turnTrace.liveDoc, archiveDoc: turnTrace.archiveDoc });
}

export async function unregisterProviders(entries: readonly ProviderEntry[]): Promise<Array<{ providerId: string; error: JsonSafeErrorInfo }>> {
  const errors: Array<{ providerId: string; error: JsonSafeErrorInfo }> = [];
  for (const entry of [...entries].reverse()) {
    const unreg = entry.unregister;
    entry.unregister = null;
    if (!unreg) continue;
    try { await unreg(); } catch (err) { errors.push({ providerId: entry.provider.id, error: toJsonSafeError(err) }); }
  }
  return errors;
}

export async function registerProviders(state: PluginState, port?: PluginProviderPort): Promise<void> {
  if (state.providers.length === 0) return;
  const pluginId = state.definition.id;
  if (!port) {
    throw new HelmxError('provider_port_unavailable', `Plugin ${pluginId} declared providers, but PluginHost has no provider mount port wired (runtime missing)`, 501, {
      pluginId, providers: state.providers.map((p) => p.provider.id),
    });
  }
  try {
    for (const entry of state.providers) {
      entry.unregister = await port.register(entry.provider, pluginId, entry.options);
    }
  } catch (err) {
    const unregisterErrors = await unregisterProviders(state.providers);
    if (err instanceof HelmxError) {
      throw unregisterErrors.length > 0 ? new HelmxError(err.code, err.message, err.status, { ...((err.details as object) ?? {}), unregisterErrors }) : err;
    }
    throw new HelmxError('plugin_provider_register_failed', `Plugin ${pluginId} failed to register provider: ${errorMessageOf(err)}`, 500, { pluginId, unregisterErrors });
  }
}

export function assertProviderAvailable(state: PluginState | undefined, pluginId: string): void {
  if (state && (state.phase === 'deactivating' || (!state.enabled && state.phase === 'idle'))) {
    throw new HelmxError('plugin_disabled', `Plugin ${pluginId} is deactivating or disabled`, 409);
  }
}
