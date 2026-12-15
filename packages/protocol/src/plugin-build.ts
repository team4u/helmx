/** Plugin build port and prebuilt client bundle contracts (browser-safe). */
import { HelmxError } from './error.js'
import { isPlainObject } from './utils.js'

export interface PluginClientNpmRoot {
  specifiers: ReadonlyArray<string>
  packageRoot: string
}

export interface PluginClientBundle {
  code: string
  contentHash: string
  gzipped?: Uint8Array
  exports: string[]
  chunks?: Record<string, { code: string; gzipped?: Uint8Array }>
}

export interface PluginClientCompileRequest {
  pluginId: string
  clientRoot: string
  moduleRef: string
  cacheDir: string
  npmRoots: ReadonlyArray<PluginClientNpmRoot>
}

export interface PluginBackendTsTransform {
  source: string
  file: string
  kind: 'ts' | 'tsx'
}

export interface PluginBuildProvider {
  compileClientModule(request: PluginClientCompileRequest): Promise<PluginClientBundle>
  transformBackendTs(transform: PluginBackendTsTransform): string
  readonly buildPluginStandaloneBundle?: (options: BuildPluginStandaloneBundleOptions) => Promise<BuildPluginStandaloneBundleResult>
}

const MODULE_REF_PATTERN = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\.(ts|tsx)$/
const PREBUILT_CHUNK_NAME_PATTERN = /^[A-Za-z0-9._-]+\.js$/
const PREBUILT_REL_FILE_PATTERN = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/

export const PREBUILT_CLIENT_MANIFEST_VERSION = 1 as const
export const PREBUILT_CLIENT_DIR_NAME = 'dist-client'
export const PREBUILT_CLIENT_MANIFEST_FILE = 'manifest.json'

export interface PrebuiltClientModuleEntry {
  entryFile: string
  contentHash: string
  exports: string[]
  chunks?: string[]
}

export interface PrebuiltClientManifest {
  version: typeof PREBUILT_CLIENT_MANIFEST_VERSION
  modules: Record<string, PrebuiltClientModuleEntry>
}

export interface BuildPluginClientBundleDirOptions {
  pluginId: string
  clientRoot: string
  outDir: string
  modules?: ReadonlyArray<string>
  npmRoots?: ReadonlyArray<PluginClientNpmRoot>
  readonly emitGzip?: boolean
}

export interface BuildPluginClientBundleDirResult {
  pluginId: string
  clientRoot: string
  outDir: string
  manifestPath: string
  manifest: PrebuiltClientManifest
  totalBytes: number
}

export interface BuildPluginStandaloneBundleOptions {
  readonly pluginDir: string
  readonly outDir: string
  readonly pluginId?: string
  readonly emitGzip?: boolean
  readonly verifyDir?: (stagedDir: string) => Promise<void>
}

export interface BuildPluginStandaloneBundleResult {
  readonly pluginId: string
  readonly outDir: string
  readonly files: readonly string[]
  readonly totalBytes: number
  readonly hasClient: boolean
  readonly sizeWarning?: string
}

const isUnsafeRelPath = (p: string): boolean =>
  p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\') || p.includes('\\') || p.split('/').some((s) => s === '.' || s === '..')

/** Validate relative `.ts`/`.tsx` `ClientComponentRef.module` shape inside `clientRoot`. */
export function assertModuleRefShape(pluginId: string, moduleRef: string): void {
  if (typeof moduleRef !== 'string' || isUnsafeRelPath(moduleRef) || !MODULE_REF_PATTERN.test(moduleRef)) {
    throw new HelmxError(
      'invalid_client_module',
      `client module reference of plugin ${pluginId} is invalid (must be a relative .ts/.tsx path inside clientRoot; absolute paths / '.' or '..' segments / backslashes forbidden): ${String(moduleRef)}`,
      400,
      { pluginId, module: String(moduleRef) },
    )
  }
}

/** Group plugin `npmDependencies` (`specifier -> packageRoot`) into compiler-validatable roots. */
export function clientNpmRootsOf(npmDependencies: Readonly<Record<string, string>> | undefined): PluginClientNpmRoot[] {
  const npmByRoot = new Map<string, string[]>()
  for (const [spec, packageRoot] of Object.entries(npmDependencies ?? {})) {
    const list = npmByRoot.get(packageRoot) ?? []
    list.push(spec)
    npmByRoot.set(packageRoot, list)
  }
  return [...npmByRoot.entries()].map(([packageRoot, specifiers]) => ({ packageRoot, specifiers }))
}

export function assertPrebuiltChunkName(pluginId: string, chunk: string): void {
  if (typeof chunk !== 'string' || !PREBUILT_CHUNK_NAME_PATTERN.test(chunk) || chunk.includes('..')) {
    throw new HelmxError(
      'invalid_client_module',
      `plugin ${pluginId} invalid chunk module name (must match /^[A-Za-z0-9._-]+\\.js$/ and exclude ..): ${String(chunk)}`,
      400,
      { pluginId, chunk: String(chunk) },
    )
  }
}

export function prebuiltChunkFileName(entryFile: string, chunkName: string, pluginId = 'prebuilt'): string {
  assertPrebuiltChunkName(pluginId, chunkName)
  return `${entryFile.endsWith('.mjs') ? entryFile.slice(0, -4) : entryFile}.chunk.${chunkName}`
}

export function assertPrebuiltRelativeFile(prebuiltDir: string, relPath: unknown, label: string): string {
  if (typeof relPath !== 'string' || relPath.length === 0 || isUnsafeRelPath(relPath) || !PREBUILT_REL_FILE_PATTERN.test(relPath)) {
    throw new HelmxError(
      'prebuilt_client_invalid',
      `Prebuilt client ${label} in ${prebuiltDir} must be a safe relative path without '..' or absolute prefixes: ${String(relPath)}`,
      400,
      { prebuiltDir, label, path: String(relPath) },
    )
  }
  return relPath
}

/** Validate and normalize a parsed `dist-client/manifest.json` (pure, zero I/O). */
export function assertPrebuiltClientManifest(raw: unknown, prebuiltDir: string): PrebuiltClientManifest {
  function fail(msg: string, extra: Record<string, unknown> = {}): never {
    throw new HelmxError('prebuilt_client_invalid', msg, 400, { prebuiltDir, ...extra })
  }
  if (!isPlainObject(raw)) fail(`Prebuilt client manifest in ${prebuiltDir} must be a JSON object`)
  if (raw['version'] !== PREBUILT_CLIENT_MANIFEST_VERSION) {
    fail(`Prebuilt client manifest in ${prebuiltDir} has unsupported version ${String(raw['version'])} (expected ${PREBUILT_CLIENT_MANIFEST_VERSION})`, { version: raw['version'] })
  }
  const rawModules = raw['modules']
  if (!isPlainObject(rawModules)) fail(`Prebuilt client manifest in ${prebuiltDir} must declare a modules object`)

  const modules: Record<string, PrebuiltClientModuleEntry> = {}
  for (const [moduleRef, rawEntry] of Object.entries(rawModules)) {
    assertModuleRefShape('prebuilt', moduleRef)
    if (!isPlainObject(rawEntry)) fail(`Prebuilt client manifest entry for ${moduleRef} in ${prebuiltDir} must be an object`, { module: moduleRef })
    const entryFile = assertPrebuiltRelativeFile(prebuiltDir, rawEntry['entryFile'], `modules[${moduleRef}].entryFile`)
    const contentHash = rawEntry['contentHash']
    if (typeof contentHash !== 'string' || contentHash.trim().length === 0 || /[\s/\\]/.test(contentHash)) {
      fail(`Prebuilt client manifest entry for ${moduleRef} in ${prebuiltDir} has invalid contentHash`, { module: moduleRef })
    }
    const rawExports = rawEntry['exports']
    if (!Array.isArray(rawExports) || rawExports.some((e) => typeof e !== 'string' || e.length === 0)) {
      fail(`Prebuilt client manifest entry for ${moduleRef} in ${prebuiltDir} must declare exports as a string array`, { module: moduleRef })
    }
    let chunks: string[] | undefined
    if (rawEntry['chunks'] !== undefined) {
      const rawChunks = rawEntry['chunks']
      if (!Array.isArray(rawChunks)) fail(`Prebuilt client manifest entry for ${moduleRef} in ${prebuiltDir} must declare chunks as an array`, { module: moduleRef })
      const seen = new Set<string>()
      chunks = []
      for (const chunkName of rawChunks) {
        assertPrebuiltChunkName('prebuilt', chunkName as string)
        if (seen.has(chunkName as string)) {
          fail(`Prebuilt client manifest entry for ${moduleRef} in ${prebuiltDir} contains duplicate chunk: ${String(chunkName)}`, { module: moduleRef, chunk: String(chunkName) })
        }
        seen.add(chunkName as string)
        chunks.push(chunkName as string)
      }
    }
    modules[moduleRef] = {
      entryFile,
      contentHash,
      exports: [...(rawExports as string[])],
      ...(chunks && chunks.length > 0 ? { chunks } : {}),
    }
  }
  return { version: PREBUILT_CLIENT_MANIFEST_VERSION, modules }
}
