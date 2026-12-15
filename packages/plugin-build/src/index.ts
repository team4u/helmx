/**
 * @helmx/plugin-build — plugin build port (`PluginBuildProvider`) and external plugin management
 * (`PluginManagementPort`) default implementations.
 */
import { HelmxError, type PluginBuildProvider } from '@helmx/protocol';
import { transformBackendTs } from './backend-ts-transform.js';
import { compilePluginClientModule, resolveProviderCacheDir } from './client-compiler.js';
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
export { assertContainedInPluginDir, type PluginContainmentErrorOptions } from './client-paths.js';
export { assertOutDirDoesNotEncloseRoot, buildPluginClientBundleDir, resolveOutDirReal } from './prebuilt-client.js';
export { buildPluginStandaloneBundle, STANDALONE_BUNDLE_SIZE_WARNING_BYTES } from './standalone-bundle.js';
export { PLUGIN_CSS_SCOPE_ATTR, PLUGIN_LAYER_NAME, scopePluginCss } from './plugin-css-scope.js';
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
export { EXTERNAL_PLUGINS_DIR_NAME, externalPluginsDir } from './installed-plugins-dir.js';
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
  builtinCacheDir?: string | false;
}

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
      const effectiveCacheDir = resolveProviderCacheDir(request.pluginId, request.clientRoot, request.cacheDir, builtinCacheDir);
      return compilePluginClientModule(request.pluginId, request.clientRoot, request.moduleRef, effectiveCacheDir, {
        ...(request.npmRoots.length > 0 ? { npmRoots: request.npmRoots } : {}),
      });
    },
    transformBackendTs,
    buildPluginStandaloneBundle,
  };
}
