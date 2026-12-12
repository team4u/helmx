/**
 * @helmx/plugin-build — plugin build port (`PluginBuildProvider`) and external plugin management
 * (`PluginManagementPort`) default implementations.
 *
 * Injected explicitly by the product composition root (`@helmx/hub`): the build provider into the
 * kernel `PluginHost` (`PluginHostOptions.buildProvider`) and the management port into
 * `KernelRuntime` (`pluginManagementProvider`, bound to `PluginHost.managementHost()`). Depends only
 * on `@helmx/protocol`, `@helmx/env-io` (shared atomic writes, backend TS loader, prebuilt client
 * reader), `esbuild` (bundling) and `postcss` (stylesheet AST for build-time CSS scoping), with zero
 * reverse dependency on `kernel`, `hub`, or `web`.
 *
 * Capabilities:
 * - `compileClientModule`: compiles `client.tsx` into browser ESM (esbuild bundling: shared dependency shims,
 *   CSS bundling + PostCSS build-time scoping, controlled npm dependencies, code splitting, content-hash
 *   disk/memory cache, pre-gzip);
 * - `buildPluginClientBundleDir`: compiles client entry modules into a static `dist-client/` directory
 *   with `manifest.json`, `.mjs`/`.js` bundles, and optional `.gz` artifacts;
 * - `buildPluginStandaloneBundle`: bundles a plugin's backend (`index.mjs`), optional plaintext
 *   `dist-client/`, and slim `plugin.json` into a zero-dependency standalone directory;
 * - `scopePluginCss`: scopes plugin stylesheets under `@layer plugin-ui` and `:where([data-plugin-id="..."])`;
 * - `transformBackendTs`: synchronously transpiles external plugin backend TypeScript to ESM.
 *
 * External plugin management (drives the live host only through `PluginManagementHost`):
 * - `createPluginManagement`: `<dataDir>/installed-plugins` startup scan / rescan, controlled hot reload
 *   with doctor preflight and rollback, static 4-stage `doctorPluginDir`, and npm / git / local package
 *   install / update / remove transactions with persisted records.
 */
import { HelmxError, type PluginBuildProvider } from '@helmx/protocol';
import { transformBackendTs } from './backend-ts-transform.js';
import {
  compilePluginClientModule,
  resolveProviderCacheDir,
} from './client-compiler.js';
import { buildPluginStandaloneBundle } from './standalone-bundle.js';

export { transformBackendTs } from './backend-ts-transform.js';
export {
  compilePluginClientModule,
  clearClientCompilerMemoryCache,
  resolveDefaultBuiltinClientCacheDir,
  safeDirName,
  safeFileName,
  CLIENT_SHARED_EXTERNALS,
  CLIENT_SHARED_GLOBALS,
  type ClientCompileResult,
  type ClientNpmRoot,
} from './client-compiler.js';
export {
  assertContainedInPluginDir,
  type PluginContainmentErrorOptions,
} from './client-paths.js';
export {
  assertOutDirDoesNotEncloseRoot,
  buildPluginClientBundleDir,
  resolveOutDirReal,
} from './prebuilt-client.js';
export {
  buildPluginStandaloneBundle,
  STANDALONE_BUNDLE_SIZE_WARNING_BYTES,
} from './standalone-bundle.js';
export {
  PLUGIN_CSS_SCOPE_ATTR,
  PLUGIN_LAYER_NAME,
  scopePluginCss,
} from './plugin-css-scope.js';
// Test-only utility: installs the Node chunk bridge on `globalThis` when executing split bundles in Node.
export { installNodeChunkBridge } from './node-chunk-bridge.js';
export {
  PluginPackageManager,
  createPackageRunner,
  defaultPackageRunner,
  tailLines,
  type PackageRunner,
  type PackageRunnerOptions,
  type PluginPackageManagerOptions,
  type RunResult,
} from './package-manager.js';
export { PluginPackageManagerStore } from './package-store.js';
export { parsePluginSource } from './package-source.js';
export {
  createPluginManagement,
  doctorExternalPlugin,
  reloadExternalPluginFlow,
  type CreatePluginManagementOptions,
} from './plugin-management.js';
export { doctorPluginDir, type PluginDoctorOptions } from './plugin-doctor.js';
export {
  findSourceDirByPluginId,
  normalizeDefinition,
  reloadExternalPlugin,
  resolvePluginEntry,
  verifyDeclaredPrebuiltDir,
  assertExternalDefinition,
  importPluginDefinition,
  type ExternalPluginHost,
  type ReloadablePluginHost,
} from './external-loader.js';
export { scanExternalPlugins, rescanExternalPlugins, type ExternalPluginScanOptions } from './scan-visitor.js';
export {
  EXTERNAL_PLUGINS_DIR_NAME,
  externalPluginsDir,
} from './installed-plugins-dir.js';
export {
  MANIFEST_PLUGIN_ID_PATTERN,
  inspectPluginDirManifest,
  readManifestMeta,
  resolvePluginClientBuildPlan,
  resolvePluginEntryFromManifest,
  type InspectPluginDirManifestOptions,
  type InspectedPluginDirManifest,
  type ResolvePluginEntryOptions,
  type ResolvedPluginClientBuildPlan,
} from './plugin-manifest.js';
export {
  scanPluginClientDirUiHygiene,
  scanPluginCssUiHygiene,
  scanPluginTsxUiHygiene,
  type PluginUiHygieneRule,
  type PluginUiHygieneViolation,
} from './plugin-ui-hygiene.js';

export interface CreatePluginBuildProviderOptions {
  /**
   * Shared disk cache root for built-in plugins (`builtin:*`) in source-compile mode:
   * - `undefined` (default): automatically uses `<workspaceRoot>/node_modules/.cache/helmx-plugin-clients`
   *   when running inside a monorepo checkout and `clientRoot` resides under `packages/plugins/src`;
   * - `string`: explicitly routes `builtin:*` client compilation caches into this directory;
   * - `false`: disables shared built-in caching (always stores artifacts under `request.cacheDir`).
   */
  builtinCacheDir?: string | false;
}

/** Creates the default plugin build port (client compiler + backend TS transpiler). */
export function createPluginBuildProvider(options?: CreatePluginBuildProviderOptions): PluginBuildProvider {
  const builtinCacheDir = options?.builtinCacheDir;
  if (typeof builtinCacheDir === 'string' && builtinCacheDir.trim().length === 0) {
    throw new HelmxError(
      'invalid_plugin_definition',
      'createPluginBuildProvider builtinCacheDir must be a non-empty path or false',
      400,
    );
  }
  return {
    compileClientModule: (request) => {
      const effectiveCacheDir = resolveProviderCacheDir(
        request.pluginId,
        request.clientRoot,
        request.cacheDir,
        builtinCacheDir,
      );
      return compilePluginClientModule(request.pluginId, request.clientRoot, request.moduleRef, effectiveCacheDir, {
        ...(request.npmRoots.length > 0 ? { npmRoots: request.npmRoots } : {}),
      });
    },
    transformBackendTs,
    buildPluginStandaloneBundle,
  };
}
