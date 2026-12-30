/**
 * Disposable doctor host: ephemeral `PluginHost` over in-memory stores whose every runtime
 * `ctx.host.*` port rejects with 501 `unsupported`.
 */
import { HelmxError, type PluginBuildProvider } from '@helmx/protocol';
import { EphemeralDocStore, EphemeralKvStore, EphemeralSessionDocStore } from './ephemeral-stores.js';
import type { PluginHostBackend, PluginHostOptions } from './types.js';

function unavailable(what: string): never {
  throw new HelmxError(
    'unsupported',
    `Doctor static check does not provide host runtime capability '${what}' (plugins must not invoke host ports at top level of definePlugin)`,
    501,
  );
}

function unavailableGroup(prefix: string): Record<string, () => never> {
  return new Proxy<Record<string, () => never>>({}, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      return () => unavailable(`${prefix}.${prop}`);
    },
  });
}

function doctorBackend(): PluginHostBackend {
  const fixed: Record<string, unknown> = {
    resourceAccess: { revision: 0, withReadSnapshot: () => unavailable('resourceAccess'), assertAccess: () => unavailable('resourceAccess') },
    isClosing: () => false,
    redact: (text: string) => text,
    listActiveSpawnExecutions: () => [],
    onEvent: () => () => {},
    emitEvent: () => {},
    withFileLock: <T,>(_path: string, fn: () => Promise<T>): Promise<T> => fn(),
    nodeIpc: undefined,
    openTunnel: undefined,
    openPipeProcess: undefined,
    assetSources: undefined,
    profiles: unavailableGroup('host.profiles'),
    skills: unavailableGroup('host.skills'),
    secrets: unavailableGroup('host.secrets'),
    humanChannel: unavailableGroup('channel'),
    readOnlyGitHistory: unavailableGroup('host.readOnlyGitHistory'),
  };
  return new Proxy(fixed, {
    get(target, prop) {
      if (typeof prop !== 'string') return undefined;
      if (Object.hasOwn(target, prop)) return target[prop];
      return () => unavailable(`host.${prop}`);
    },
  }) as unknown as PluginHostBackend;
}

export function doctorHostOptions(dataDir: string, buildProvider?: PluginBuildProvider): PluginHostOptions {
  return {
    dataDir,
    host: doctorBackend(),
    docs: new EphemeralDocStore(),
    sessionDocs: new EphemeralSessionDocStore(),
    kv: new EphemeralKvStore(),
    deferServices: true,
    ...(buildProvider !== undefined ? { buildProvider } : {}),
  };
}
