/**
 * UiRegistry: collects/validates frontend UI declarations across `UI_SURFACES`, resolves
 * source-compiled and prebuilt client bundles with lifecycle/epoch verification, and enforces
 * cross-plugin `commandPalette` slash/shortcut uniqueness.
 */
import { assertPrebuiltEntryIntegrity, materializePrebuiltBundle, readPrebuiltClientManifest, type VerifiedPrebuiltEntry } from '@helmx/env-io';
import {
  HelmxError,
  UI_CLIENT_REF_FIELDS,
  UI_SURFACES,
  assertModuleRefShape,
  clientNpmRootsOf,
  isPlainObject,
  parseNonEmptyLocalizedText,
  pluginShortcutConflictKey,
  type ClientComponentRef,
  type PluginBuildProvider,
  type PluginClientBundle,
  type PluginUiContribution,
  type PrebuiltClientManifest,
  type UiSurfaceMethodName,
  type UiSurfaceName,
} from '@helmx/protocol';
import { assertConversationScope, jsonClone } from './shared.js';
import {
  commandShortcutScopesOverlap,
  resolveCommandShortcutScopes,
  validateUiSpecEarly,
  validateUiSpecLate,
  type UiSpecContext,
} from './ui-spec-validators.js';

interface PluginClientAssetsLookup {
  clientEntries?: readonly ClientComponentRef[];
  clientRoot?: string;
  prebuiltClientDir?: string;
  epoch?: number;
}

interface ClientModuleOptions {
  chunk?: string;
  hash?: string;
  metadataOnly?: boolean;
  getPluginLifecycle: (pluginId: string) => {
    identity: unknown;
    enabled: boolean;
    phase: string;
    epoch: number;
    clientRoot?: string;
    prebuiltClientDir?: string;
    npmDependencies?: Readonly<Record<string, string>>;
  } | undefined;
  dataDir: string;
  isDisposed: () => boolean;
}

export type ClientLifecycleLookup = Pick<ClientModuleOptions, 'getPluginLifecycle' | 'dataDir' | 'isDisposed'>;

interface CachedPrebuiltPlugin {
  epoch: number | undefined;
  prebuiltClientDir: string;
  rootReal: string;
  manifest: PrebuiltClientManifest;
  verifiedEntries: Map<string, VerifiedPrebuiltEntry>;
  bundles: Map<string, PluginClientBundle>;
}

export class UiRegistry {
  private ui = new Map<string, PluginUiContribution[]>();
  private clientHashes = new Map<string, Map<string, string>>();
  private prebuiltCache = new Map<string, CachedPrebuiltPlugin>();

  constructor(
    private readonly buildProvider?: PluginBuildProvider,
    private readonly getPluginAssets?: (pluginId: string) => PluginClientAssetsLookup | undefined,
  ) {}

  registerUi(pluginId: string, surface: UiSurfaceName, spec: unknown, clientAssets?: string | PluginClientAssetsLookup): void {
    const fnName: UiSurfaceMethodName = UI_SURFACES[surface].method;
    if (!isPlainObject(spec)) throw new HelmxError('invalid_ui_spec', `plugin ${pluginId} ui.${fnName} spec must be a plain object`, 400);
    const id = spec.id;
    if (typeof id !== 'string' || !id) throw new HelmxError('invalid_ui_spec', `plugin ${pluginId} ui.${fnName} declaration is missing id`, 400);

    let list = this.ui.get(pluginId);
    if (!list) this.ui.set(pluginId, (list = []));
    if (list.some((u) => u.surface === surface && (u.spec as { id?: string }).id === id)) {
      throw new HelmxError('duplicate_ui', `plugin ${pluginId} already declared id ${id} in ${surface}`, 409);
    }

    for (const field of ['priority', 'order'] as const) {
      const value = spec[field];
      if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value))) {
        throw new HelmxError('invalid_ui_spec', `plugin ${pluginId} ui.${fnName} ${field} must be a safe integer (actual: ${String(value)})`, 400, { pluginId, id, field });
      }
    }
    for (const field of ['label', 'title', 'description'] as const) {
      if (spec[field] !== undefined && parseNonEmptyLocalizedText(spec[field]) === undefined) {
        throw new HelmxError('invalid_ui_spec', `plugin ${pluginId} ui.${fnName}  ${field} must be display copy (non-empty string or { en, 'zh-CN' } map with non-blank values)`, 400, { pluginId, id, field });
      }
    }

    const lifecycleAssets = this.getPluginAssets?.(pluginId);
    const clientRoot = typeof clientAssets === 'string' ? clientAssets : (clientAssets?.clientRoot ?? lifecycleAssets?.clientRoot);
    const prebuiltClientDir = typeof clientAssets === 'object' && clientAssets !== null
      ? (clientAssets.prebuiltClientDir ?? lifecycleAssets?.prebuiltClientDir)
      : lifecycleAssets?.prebuiltClientDir;

    const ctx: UiSpecContext = {
      pluginId,
      fnName,
      surface,
      clientRoot: clientRoot ?? prebuiltClientDir,
      hasBuildProvider: this.buildProvider !== undefined || prebuiltClientDir !== undefined,
      siblings: list,
    };
    validateUiSpecEarly(surface, spec, id, ctx);
    assertConversationScope(pluginId, `Plugin ${pluginId} ui.${fnName}`, spec.scope);

    if (surface !== 'tool.view' && spec.detailClient !== undefined) {
      throw new HelmxError('invalid_ui_spec', `Plugin ${pluginId} ui.${fnName} does not support detailClient`, 400, { pluginId, id });
    }
    for (const field of UI_CLIENT_REF_FIELDS) {
      const client = spec[field];
      if (client === undefined) continue;
      if (clientRoot === undefined && prebuiltClientDir === undefined) {
        throw new HelmxError('invalid_ui_spec', `Plugin ${pluginId} ui.${fnName} declared a client reference, but definition did not provide clientRoot or prebuiltClientDir`, 400, { pluginId });
      }
      if (!isPlainObject(client) || typeof client.module !== 'string' || Object.keys(client).some((k) => k !== 'module' && k !== 'export')) {
        throw new HelmxError('invalid_ui_spec', `Plugin ${pluginId} ui.${fnName} ${field} may only contain { module, export }`, 400);
      }
      const moduleRef = client.module;
      assertModuleRefShape(pluginId, moduleRef);
      if (typeof client.export !== 'string' || !/^[A-Za-z0-9_$]+$/.test(client.export)) {
        throw new HelmxError('invalid_ui_spec', `Plugin ${pluginId} ui.${fnName} ${field}.export must be a valid non-empty export identifier`, 400);
      }
      if (prebuiltClientDir !== undefined) {
        const { entry } = this.getOrVerifyPrebuiltEntry(pluginId, lifecycleAssets?.epoch, prebuiltClientDir, moduleRef).verified;
        if (!entry.exports.includes(client.export)) {
          throw new HelmxError('invalid_client_export', `Plugin ${pluginId} ui.${fnName} prebuilt module ${moduleRef} does not export "${client.export}" (exports: ${entry.exports.join(', ') || 'none'})`, 422, {
            pluginId, fnName, module: moduleRef, export: client.export, exports: entry.exports,
          });
        }
      } else if (!this.buildProvider) {
        throw new HelmxError('unsupported_client_build', `Plugin ${pluginId} ui.${fnName} declared a client reference, but host has no build port (PluginHostOptions.buildProvider) to compile client modules`, 501, {
          pluginId, fnName, module: moduleRef,
        });
      }
    }

    validateUiSpecLate(surface, spec, id, ctx);
    let normalized: unknown;
    try {
      normalized = jsonClone(spec);
    } catch (err) {
      throw new HelmxError(
        'invalid_ui_spec',
        `plugin ${pluginId} ui.${fnName} declaration spec must can JSON serialization (client.tsx reference please use client field):${err instanceof Error ? err.message : String(err)}`,
        400,
      );
    }
    list.push({ pluginId, surface, spec: normalized });
  }

  assertCrossPluginUnique(pluginId: string, activePluginIds: Iterable<string>): void {
    const slashOwners = new Map<string, string>();
    const shortcutOwners = new Map<string, Array<{ pluginId: string; scopes: ReadonlySet<string> | null }>>();
    const sweep = (ownerId: string): void => {
      for (const u of this.ui.get(ownerId) ?? []) {
        if (u.surface !== 'commandPalette') continue;
        const spec = u.spec as { slash?: unknown; shortcut?: unknown; screenIds?: unknown };
        if (typeof spec.slash === 'string') {
          const prev = slashOwners.get(spec.slash);
          if (prev !== undefined) {
            throw new HelmxError('duplicate_command_slash', `plugin ${ownerId} declaration command slash trigger term /${spec.slash} already by plugin ${prev} occupy`, 409, {
              pluginId: ownerId, slash: spec.slash, ownerPluginId: prev,
            });
          }
          slashOwners.set(spec.slash, ownerId);
        }
        if (typeof spec.shortcut === 'string') {
          const scopes = resolveCommandShortcutScopes(ownerId, spec.screenIds);
          const key = pluginShortcutConflictKey(spec.shortcut, { allowBareKey: scopes !== null });
          if (key === null) continue;
          const entries = shortcutOwners.get(key);
          if (entries) {
            const collision = entries.find((e) => commandShortcutScopesOverlap(e.scopes, scopes));
            if (collision) {
              throw new HelmxError('duplicate_command_shortcut', `plugin ${ownerId} declaration command shortcut ${spec.shortcut} already by plugin ${collision.pluginId} occupy`, 409, {
                pluginId: ownerId, shortcut: spec.shortcut, ownerPluginId: collision.pluginId,
              });
            }
            entries.push({ pluginId: ownerId, scopes });
          } else {
            shortcutOwners.set(key, [{ pluginId: ownerId, scopes }]);
          }
        }
      }
    };
    for (const activeId of activePluginIds) if (activeId !== pluginId) sweep(activeId);
    sweep(pluginId);
  }

  listUi(activePluginIds?: Iterable<string>): PluginUiContribution[] {
    const lists = activePluginIds ? [...activePluginIds].map((id) => this.ui.get(id)).filter((l): l is PluginUiContribution[] => Boolean(l)) : [...this.ui.values()];
    return lists.flatMap((list) => list.map((u) => ({ ...u, spec: structuredClone(u.spec) })));
  }

  getUiByPlugin(pluginId: string): PluginUiContribution[] {
    return (this.ui.get(pluginId) ?? []).map((u) => ({ ...u, spec: structuredClone(u.spec) }));
  }

  getDeclaredClientModules(pluginId: string): string[] {
    const seen = new Set(this.getPluginAssets?.(pluginId)?.clientEntries?.map((ref) => ref.module));
    for (const c of this.ui.get(pluginId) ?? []) {
      const spec = c.spec as Partial<Record<(typeof UI_CLIENT_REF_FIELDS)[number], { module: string }>>;
      for (const field of UI_CLIENT_REF_FIELDS) {
        const ref = spec[field];
        if (ref !== undefined) seen.add(ref.module);
      }
    }
    return [...seen];
  }

  getClientHashes(pluginId: string): Record<string, string> | undefined {
    const hashes = this.clientHashes.get(pluginId);
    return hashes && hashes.size > 0 ? Object.fromEntries(hashes) : undefined;
  }

  async precompileClientModules(pluginId: string, options: ClientLifecycleLookup): Promise<void> {
    if (options.isDisposed()) throw new HelmxError('plugin_host_disposed', 'PluginHost has already been disposed', 409);
    const modules = this.getDeclaredClientModules(pluginId);
    if (modules.length === 0) { this.clientHashes.delete(pluginId); return; }
    const entries = this.getPluginAssets?.(pluginId)?.clientEntries ?? [];
    const compiled = await Promise.all(modules.map(async (module) => {
      const bundle = await this.compileModuleChecked(pluginId, module, options, 'defining-or-idle', true);
      for (const ref of entries) {
        if (ref.module === module && !bundle.exports.includes(ref.export)) {
          throw new HelmxError('invalid_client_export', `Plugin ${pluginId} module ${module} does not export "${ref.export}"`, 422, { pluginId, module, export: ref.export });
        }
      }
      return [module, bundle.contentHash] as const;
    }));
    if (options.isDisposed()) throw new HelmxError('plugin_host_disposed', 'PluginHost has already been disposed', 409);
    this.clientHashes.set(pluginId, new Map(compiled));
  }

  private assertClientPhase(pluginId: string, moduleRef: string, options: ClientLifecycleLookup, allowed: 'idle-only' | 'defining-or-idle') {
    if (options.isDisposed()) throw new HelmxError('plugin_host_disposed', 'PluginHost has already been disposed', 409);
    const info = options.getPluginLifecycle(pluginId);
    if (!info || !((info.enabled && info.phase === 'idle') || (allowed === 'defining-or-idle' && info.phase === 'defining'))) {
      throw new HelmxError('plugin_client_unavailable', `Plugin ${pluginId} is not enabled; client module unavailable`, 409, { pluginId, module: moduleRef });
    }
    return info;
  }

  private getOrVerifyPrebuiltEntry(pluginId: string, epoch: number | undefined, prebuiltClientDir: string, moduleRef: string) {
    let state = this.prebuiltCache.get(pluginId);
    if (!state || state.prebuiltClientDir !== prebuiltClientDir || (state.epoch !== epoch && state.epoch !== undefined)) {
      const { rootReal, manifest } = readPrebuiltClientManifest(prebuiltClientDir, pluginId);
      state = { epoch, prebuiltClientDir, rootReal, manifest, verifiedEntries: new Map(), bundles: new Map() };
      this.prebuiltCache.set(pluginId, state);
    } else if (state.epoch === undefined && epoch !== undefined) {
      state.epoch = epoch;
    }
    let verified = state.verifiedEntries.get(moduleRef);
    if (!verified) {
      verified = assertPrebuiltEntryIntegrity(state.rootReal, prebuiltClientDir, moduleRef, state.manifest, pluginId);
      state.verifiedEntries.set(moduleRef, verified);
    }
    return { state, verified };
  }

  private async compileModuleChecked(
    pluginId: string,
    moduleRef: string,
    options: ClientLifecycleLookup,
    allowed: 'idle-only' | 'defining-or-idle',
    metadataOnly = false,
  ): Promise<PluginClientBundle> {
    assertModuleRefShape(pluginId, moduleRef);
    const info = this.assertClientPhase(pluginId, moduleRef, options, allowed);
    if (info.prebuiltClientDir !== undefined) {
      const { state, verified } = this.getOrVerifyPrebuiltEntry(pluginId, info.epoch, info.prebuiltClientDir, moduleRef);
      if (metadataOnly) return { code: '', contentHash: verified.entry.contentHash, exports: [...verified.entry.exports] };
      const cacheKey = `${moduleRef}\0`;
      let bundle = state.bundles.get(cacheKey);
      if (!bundle) state.bundles.set(cacheKey, (bundle = materializePrebuiltBundle(info.prebuiltClientDir, moduleRef, verified, undefined, pluginId)));
      return bundle;
    }
    if (!info.clientRoot) throw new HelmxError('plugin_client_unavailable', `Plugin ${pluginId} did not declare clientRoot`, 404, { pluginId });
    if (!this.buildProvider) {
      throw new HelmxError('unsupported_client_build', `Host has not wired plugin build port (PluginHostOptions.buildProvider): cannot serve client module ${moduleRef} for plugin ${pluginId}`, 501, { pluginId, module: moduleRef });
    }
    const result = await this.buildProvider.compileClientModule({
      pluginId,
      clientRoot: info.clientRoot,
      moduleRef,
      cacheDir: options.dataDir,
      npmRoots: clientNpmRootsOf(info.npmDependencies),
    });
    const cur = options.getPluginLifecycle(pluginId);
    const curOk = cur !== undefined && ((cur.enabled && cur.phase === 'idle') || (allowed === 'defining-or-idle' && cur.phase === 'defining'));
    if (options.isDisposed() || !curOk || cur.identity !== info.identity || cur.epoch !== info.epoch) {
      throw new HelmxError('plugin_client_unavailable', `plugin ${pluginId} was deactivated or entered a new enable cycle before client module compilation completed; discarding artifact`, 409, { pluginId, module: moduleRef });
    }
    if (typeof result.contentHash !== 'string' || !result.contentHash) {
      throw new HelmxError('client_compile_failed', `plugin ${pluginId} client module ${moduleRef} produced invalid empty contentHash`, 500, { pluginId, module: moduleRef });
    }
    return result;
  }

  private assertHashMatches(pluginId: string, moduleRef: string, actualHash: string, requestedHash: string | undefined, chunk: string | undefined): void {
    if (requestedHash === undefined || (requestedHash.length > 0 && requestedHash === actualHash)) return;
    if (chunk !== undefined) {
      throw new HelmxError('client_chunk_stale', `plugin ${pluginId} requested chunk hash (${requestedHash}) does not match current artifact hash (${actualHash})`, 409, {
        pluginId, module: moduleRef, chunk, hash: requestedHash, currentHash: actualHash,
      });
    }
    throw new HelmxError('client_module_stale', `plugin ${pluginId} requested client module hash (${requestedHash}) does not match current artifact hash (${actualHash})`, 409, {
      pluginId, module: moduleRef, hash: requestedHash, currentHash: actualHash,
    });
  }

  async getClientModule(pluginId: string, moduleRef: string, options: ClientModuleOptions): Promise<PluginClientBundle> {
    if (options.isDisposed()) throw new HelmxError('plugin_host_disposed', 'PluginHost is already disposed', 409);
    assertModuleRefShape(pluginId, moduleRef);
    if (options.chunk !== undefined && (typeof options.chunk !== 'string' || !/^[A-Za-z0-9._-]+\.js$/.test(options.chunk) || options.chunk.includes('..'))) {
      throw new HelmxError('invalid_client_module', `plugin ${pluginId} invalid chunk module name (must match /^[A-Za-z0-9._-]+\\.js$/ and exclude ..): ${String(options.chunk)}`, 400, {
        pluginId, chunk: String(options.chunk),
      });
    }
    const info = this.assertClientPhase(pluginId, moduleRef, options, 'idle-only');
    if (info.prebuiltClientDir !== undefined) {
      const { state, verified } = this.getOrVerifyPrebuiltEntry(pluginId, info.epoch, info.prebuiltClientDir, moduleRef);
      if (this.clientHashes.get(pluginId)?.has(moduleRef)) this.clientHashes.get(pluginId)!.set(moduleRef, verified.entry.contentHash);
      this.assertHashMatches(pluginId, moduleRef, verified.entry.contentHash, options.hash, options.chunk);
      if (options.chunk !== undefined && !verified.chunkPaths.has(options.chunk)) {
        throw new HelmxError('client_chunk_not_found', `plugin ${pluginId} module ${moduleRef} did not generate chunk: ${options.chunk}`, 404, {
          pluginId, prebuiltDir: info.prebuiltClientDir, module: moduleRef, chunk: options.chunk,
        });
      }
      if (options.metadataOnly) return { code: '', contentHash: verified.entry.contentHash, exports: options.chunk !== undefined ? [] : [...verified.entry.exports] };
      const cacheKey = `${moduleRef}\0${options.chunk ?? ''}`;
      let bundle = state.bundles.get(cacheKey);
      if (!bundle) state.bundles.set(cacheKey, (bundle = materializePrebuiltBundle(info.prebuiltClientDir, moduleRef, verified, options.chunk, pluginId)));
      return bundle;
    }
    const result = await this.compileModuleChecked(pluginId, moduleRef, options, 'idle-only');
    if (this.clientHashes.get(pluginId)?.has(moduleRef)) this.clientHashes.get(pluginId)!.set(moduleRef, result.contentHash);
    this.assertHashMatches(pluginId, moduleRef, result.contentHash, options.hash, options.chunk);
    if (options.chunk !== undefined) {
      const chunkData = result.chunks?.[options.chunk];
      if (!chunkData) {
        throw new HelmxError('client_chunk_not_found', `plugin ${pluginId} module ${moduleRef} did not generate chunk: ${options.chunk}`, 404, {
          pluginId, module: moduleRef, chunk: options.chunk,
        });
      }
      return { code: chunkData.code, contentHash: result.contentHash, gzipped: chunkData.gzipped, exports: [] };
    }
    return result;
  }

  clear(pluginId: string): void {
    const list = this.ui.get(pluginId);
    if (list) list.length = 0;
    this.clientHashes.delete(pluginId);
    this.prebuiltCache.delete(pluginId);
  }

  removePlugin(pluginId: string): void {
    this.ui.delete(pluginId);
    this.clientHashes.delete(pluginId);
    this.prebuiltCache.delete(pluginId);
  }
}
