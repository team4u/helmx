/**
 * plugin-manifest.ts: single source of truth for external plugin directory manifest reading
 * (`plugin.json` and `package.json#helmx`), stage-scoped field normalization, explicit entrypoint
 * resolution, contained subpath probing, and CLI client build-plan resolution.
 *
 * IO discipline: only ENOENT/ENOTDIR indicate missing files; EACCES and other IO failures throw explicitly.
 */
import { lstatSync, readFileSync, statSync, type Stats } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { HelmxError, PREBUILT_CLIENT_DIR_NAME, type PluginClientNpmRoot } from '@helmx/protocol';
import {
  assertContainedInPluginDir,
  assertPluginEntryRegularFile,
  isLexicallyOutsideDir,
  isMissingErrno,
  nativeRealpathSync,
  type PluginContainmentErrorOptions,
} from './client-paths.js';

/** Allowed characters for plugin IDs (`[A-Za-z0-9:_-]+`). */
export const MANIFEST_PLUGIN_ID_PATTERN = /^[A-Za-z0-9:_-]+$/;

export type ManifestErrorCode = 'plugin_manifest_invalid' | 'invalid_plugin_manifest';
export type ManifestIoErrorCode = 'plugin_scan_failed' | 'plugin_manifest_invalid' | 'read_failed';

export interface InspectPluginDirManifestOptions {
  readonly dirAbs?: string;
  readonly dirReal?: string;
  readonly dirLabel?: string;
  readonly dirDetailKey?: 'dirPath' | 'pluginDir';
  readonly pathDetailKey?: string;
  readonly ioErrorCode?: ManifestIoErrorCode;
  readonly ioErrorStatus?: number;
  readonly manifestErrorCode?: ManifestErrorCode;
  readonly manifestErrorStatus?: number;
  readonly readPackageJson?: 'always' | 'when-no-plugin-json';
  readonly allowNonObjectPackageJson?: boolean;
}

export interface InspectedPluginDirManifest {
  readonly dirLabel: string;
  readonly dirAbs: string;
  readonly dirReal: string;
  readonly dirDetailKey: 'dirPath' | 'pluginDir';
  readonly manifestErrorCode: ManifestErrorCode;
  readonly manifestErrorStatus: number;
  readonly pluginJson?: Record<string, unknown>;
  readonly packageJson?: Record<string, unknown>;
  readonly packageJsonNonObject?: boolean;
  readonly helmxField?: Record<string, unknown>;
}

export interface ResolvePluginEntryOptions {
  readonly missingStatus?: number;
  readonly readFailureCode?: 'plugin_scan_failed' | 'plugin_manifest_invalid';
  readonly readFailureStatus?: number;
  readonly dirDetailKey?: 'dirPath' | 'pluginDir';
  readonly caseAware?: boolean;
  readonly pluginJsonMainMode?: 'loader' | 'standalone';
}

export interface ProbeContainedEntryOptions {
  readonly containment?: PluginContainmentErrorOptions;
  readonly inspectErrorCode?: string;
  readonly inspectErrorStatus?: number;
  readonly inspectErrorMessage?: (absPath: string, detail: string) => string;
  readonly inspectErrorDetails?: Record<string, unknown>;
}

export interface ResolvedPluginClientBuildPlan {
  readonly pluginId: string;
  readonly dirReal: string;
  readonly clientRoot: string;
  readonly outDir: string;
  readonly npmRoots: PluginClientNpmRoot[];
}

interface ManifestReadPolicy {
  readonly dirDetailKey: 'dirPath' | 'pluginDir';
  readonly pathDetailKey?: string;
  readonly ioErrorCode: ManifestIoErrorCode;
  readonly ioErrorStatus: number;
  readonly manifestErrorCode: ManifestErrorCode;
  readonly manifestErrorStatus: number;
  readonly allowNonObjectPackageJson: boolean;
}

type ManifestDirContext = Pick<InspectedPluginDirManifest, 'dirLabel' | 'dirAbs' | 'dirReal'>;

const DEFAULT_READ_POLICY: ManifestReadPolicy = {
  dirDetailKey: 'dirPath',
  ioErrorCode: 'plugin_scan_failed',
  ioErrorStatus: 500,
  manifestErrorCode: 'plugin_manifest_invalid',
  manifestErrorStatus: 500,
  allowNonObjectPackageJson: true,
};

const describeError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const assertContained = (
  dir: ManifestDirContext,
  rawPath: string,
  resolvedPath: string,
  fieldLabel: string,
  options?: PluginContainmentErrorOptions,
): void => assertContainedInPluginDir(dir.dirLabel, dir.dirAbs, dir.dirReal, rawPath, resolvedPath, fieldLabel, options);

function nativeRealpathOrFallback(dirAbs: string): string {
  try {
    return nativeRealpathSync(dirAbs);
  } catch (err) {
    if (isMissingErrno(err)) return dirAbs;
    throw err;
  }
}

/** Deduplicates strings while preserving first-seen order. */
export function dedupePreserveOrder(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

/** Validates managed frontend npm specifiers (bare names or subpaths; no relative/absolute paths or `..`). */
function isValidClientDependencySpec(spec: string): boolean {
  if (spec.length === 0 || spec.length > 214) return false;
  if (spec.startsWith('.') || spec.startsWith('/') || spec.includes('\\')) return false;
  if (/\s/.test(spec) || spec.split('/').includes('..')) return false;
  return /^(@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._~-]+)*$/.test(spec);
}

function normalizeManifestStringList(
  manifest: InspectedPluginDirManifest,
  source: string,
  values: unknown,
  isValid: (item: string) => boolean,
  requirement: string,
): string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.some((v) => typeof v !== 'string' || !isValid(v))) {
    throw new HelmxError(manifest.manifestErrorCode, `External plugin ${manifest.dirLabel} ${source} must be ${requirement}`, 400, {
      [manifest.dirDetailKey]: manifest.dirLabel,
      source,
      values: Array.isArray(values) ? values.map((v) => String(v)) : String(values),
    });
  }
  return dedupePreserveOrder(values as string[]);
}

function readOptionalManifestJson(
  dir: ManifestDirContext,
  fileName: 'plugin.json' | 'package.json',
  policy: ManifestReadPolicy,
): { readonly obj?: Record<string, unknown>; readonly nonObject?: boolean } {
  const filePath = join(dir.dirAbs, fileName);
  const { dirDetailKey, ioErrorCode, ioErrorStatus, manifestErrorCode, manifestErrorStatus, pathDetailKey } = policy;
  const baseDetails = { [dirDetailKey]: dir.dirLabel, fileName };
  const failManifest = (message: string): HelmxError =>
    new HelmxError(manifestErrorCode, message, manifestErrorStatus, baseDetails);
  const failIo = (prefix: string, err: unknown): HelmxError => {
    const code = (err as NodeJS.ErrnoException).code;
    return new HelmxError(ioErrorCode, `${prefix} ${fileName}: ${filePath} (${describeError(err)})`, ioErrorStatus, {
      ...baseDetails,
      ...(code !== undefined ? { code } : {}),
    });
  };
  try {
    lstatSync(filePath);
  } catch (err) {
    if (isMissingErrno(err)) return {};
    throw failIo('Cannot read external plugin', err);
  }
  try {
    assertContained(dir, fileName, filePath, fileName, {
      errorCode: 'plugin_manifest_invalid',
      accessErrorCode: 'read_failed',
      dirDetailKey,
      ...(pathDetailKey !== undefined ? { pathDetailKey } : {}),
    });
  } catch (err) {
    if (err instanceof HelmxError) {
      if (err.code === 'plugin_manifest_invalid' && manifestErrorCode !== 'plugin_manifest_invalid') {
        throw new HelmxError(manifestErrorCode, err.message, err.status, err.details);
      }
      if (err.code === 'read_failed' && ioErrorCode !== 'read_failed') {
        throw new HelmxError(ioErrorCode, err.message, ioErrorStatus, err.details);
      }
    }
    throw err;
  }
  let raw: string;
  try {
    if (!statSync(filePath).isFile()) throw failManifest(`External plugin ${dir.dirLabel} ${fileName} is not a regular file`);
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err instanceof HelmxError) throw err;
    if (isMissingErrno(err)) return {};
    throw failIo('Failed to read external plugin', err);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw failManifest(`External plugin ${fileName} is not valid JSON: ${filePath} (${describeError(err)})`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    if (fileName === 'package.json' && policy.allowNonObjectPackageJson) return { nonObject: true };
    throw failManifest(`External plugin ${fileName} must be a JSON object: ${filePath}`);
  }
  return { obj: parsed as Record<string, unknown> };
}

/**
 * Reads `plugin.json` and `package.json#helmx` for `dirPath` in a single containment-checked pass.
 * Field validation (`main`, `clientRoot`, `clientDist`, `clientDependencies`, `dependencies`) is
 * deferred to the consuming helpers so each stage reports diagnostics in its own precedence order.
 */
export function inspectPluginDirManifest(
  dirPath: string,
  options: InspectPluginDirManifestOptions = {},
): InspectedPluginDirManifest {
  const dirAbs = options.dirAbs ?? resolve(dirPath);
  const dirLabel = options.dirLabel ?? dirPath;
  const policy: ManifestReadPolicy = {
    dirDetailKey: options.dirDetailKey ?? DEFAULT_READ_POLICY.dirDetailKey,
    ...(options.pathDetailKey !== undefined ? { pathDetailKey: options.pathDetailKey } : {}),
    ioErrorCode: options.ioErrorCode ?? DEFAULT_READ_POLICY.ioErrorCode,
    ioErrorStatus: options.ioErrorStatus ?? DEFAULT_READ_POLICY.ioErrorStatus,
    manifestErrorCode: options.manifestErrorCode ?? DEFAULT_READ_POLICY.manifestErrorCode,
    manifestErrorStatus: options.manifestErrorStatus ?? DEFAULT_READ_POLICY.manifestErrorStatus,
    allowNonObjectPackageJson: options.allowNonObjectPackageJson ?? DEFAULT_READ_POLICY.allowNonObjectPackageJson,
  };
  let dirReal: string;
  if (options.dirReal !== undefined) {
    dirReal = options.dirReal;
  } else {
    try {
      dirReal = nativeRealpathOrFallback(dirAbs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw new HelmxError(
        policy.ioErrorCode,
        `Cannot resolve external plugin directory: ${dirAbs} (${describeError(err)})`,
        policy.ioErrorStatus,
        { [policy.dirDetailKey]: dirLabel, ...(code !== undefined ? { code } : {}) },
      );
    }
  }
  const dir: ManifestDirContext = { dirLabel, dirAbs, dirReal };
  const pluginJson = readOptionalManifestJson(dir, 'plugin.json', policy).obj;
  const pkgResult =
    options.readPackageJson === 'when-no-plugin-json' && pluginJson !== undefined
      ? {}
      : readOptionalManifestJson(dir, 'package.json', policy);
  const packageJson = pkgResult.obj;

  const helmxRaw = packageJson?.['helmx'];
  if (helmxRaw !== undefined && (typeof helmxRaw !== 'object' || helmxRaw === null || Array.isArray(helmxRaw))) {
    throw new HelmxError(
      policy.manifestErrorCode,
      `External plugin ${dir.dirLabel} package.json helmx field must be an object`,
      policy.manifestErrorStatus,
      { [policy.dirDetailKey]: dir.dirLabel },
    );
  }
  const helmxField = helmxRaw as Record<string, unknown> | undefined;

  return {
    ...dir,
    dirDetailKey: policy.dirDetailKey,
    manifestErrorCode: policy.manifestErrorCode,
    manifestErrorStatus: policy.manifestErrorStatus,
    ...(pluginJson !== undefined ? { pluginJson } : {}),
    ...(packageJson !== undefined ? { packageJson } : {}),
    ...(pkgResult.nonObject ? { packageJsonNonObject: true } : {}),
    ...(helmxField !== undefined ? { helmxField } : {}),
  };
}

function readStrictStringFrom(
  manifest: InspectedPluginDirManifest,
  obj: Record<string, unknown> | undefined,
  sourceLabel: string,
  field: string,
): string | undefined {
  const value = obj?.[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new HelmxError(
      manifest.manifestErrorCode,
      `External plugin ${manifest.dirLabel} ${sourceLabel}.${field} must be a non-empty string`,
      manifest.manifestErrorStatus,
      { [manifest.dirDetailKey]: manifest.dirLabel, field, [field]: String(value) },
    );
  }
  return value;
}

/** Reads `clientRoot` or `clientDist` (`plugin.json` overrides `package.json#helmx`). */
export function readManifestStringField(
  manifest: InspectedPluginDirManifest,
  field: 'clientRoot' | 'clientDist',
  mode: 'strict' | 'lenient' = 'strict',
): string | undefined {
  if (mode === 'lenient') {
    if (typeof manifest.pluginJson?.[field] === 'string') return manifest.pluginJson[field] as string;
    if (typeof manifest.helmxField?.[field] === 'string') return manifest.helmxField[field] as string;
    return undefined;
  }
  return (
    readStrictStringFrom(manifest, manifest.pluginJson, 'plugin.json', field) ??
    readStrictStringFrom(manifest, manifest.helmxField, 'package.json helmx', field)
  );
}

const CLIENT_DEP_REQUIREMENT =
  "an array of npm specifiers (bare package names or subpaths; relative/absolute paths and '..' are disallowed)";
const PLUGIN_DEP_REQUIREMENT =
  'an array of plugin IDs (letters, digits, :, _, - only; declare npm packages in package.json dependencies)';

/** Reads and deduplicates `clientDependencies` (`strict` enforces npm specifiers; `cli-trim` trims non-empty strings). */
export function readManifestClientDependencies(
  manifest: InspectedPluginDirManifest,
  mode: 'strict' | 'cli-trim' = 'strict',
): string[] {
  if (mode === 'cli-trim') {
    const specs: string[] = [];
    for (const list of [manifest.pluginJson?.['clientDependencies'], manifest.helmxField?.['clientDependencies']]) {
      if (list === undefined) continue;
      if (!Array.isArray(list) || list.some((v) => typeof v !== 'string' || v.trim().length === 0)) {
        throw new HelmxError(
          manifest.manifestErrorCode,
          `clientDependencies in ${manifest.dirLabel} must be an array of non-empty strings`,
          400,
          { [manifest.dirDetailKey]: manifest.dirLabel },
        );
      }
      for (const spec of list as string[]) specs.push(spec.trim());
    }
    return dedupePreserveOrder(specs);
  }
  return dedupePreserveOrder([
    ...normalizeManifestStringList(manifest, 'plugin.json clientDependencies', manifest.pluginJson?.['clientDependencies'], isValidClientDependencySpec, CLIENT_DEP_REQUIREMENT),
    ...normalizeManifestStringList(manifest, 'package.json helmx.clientDependencies', manifest.helmxField?.['clientDependencies'], isValidClientDependencySpec, CLIENT_DEP_REQUIREMENT),
  ]);
}

/** Reads and validates inter-plugin `dependencies` from `plugin.json` and `package.json#helmx`. */
export function readManifestDependencies(manifest: InspectedPluginDirManifest): string[] {
  return dedupePreserveOrder([
    ...normalizeManifestStringList(manifest, 'plugin.json dependencies', manifest.pluginJson?.['dependencies'], (v) => MANIFEST_PLUGIN_ID_PATTERN.test(v), PLUGIN_DEP_REQUIREMENT),
    ...normalizeManifestStringList(manifest, 'package.json helmx.dependencies', manifest.helmxField?.['dependencies'], (v) => MANIFEST_PLUGIN_ID_PATTERN.test(v), PLUGIN_DEP_REQUIREMENT),
  ]);
}

/** Validates the full `package.json#helmx` object in loader order (`main` -> `clientRoot` -> `clientDist` -> `clientDependencies` -> `dependencies`). */
export function validateHelmxManifestObject(manifest: InspectedPluginDirManifest): {
  readonly clientDependencies: string[];
  readonly dependencies: string[];
} {
  const helmx = manifest.helmxField;
  if (helmx === undefined) return { clientDependencies: [], dependencies: [] };
  for (const field of ['main', 'clientRoot', 'clientDist'] as const) {
    readStrictStringFrom(manifest, helmx, 'package.json helmx', field);
  }
  return {
    clientDependencies: normalizeManifestStringList(manifest, 'package.json helmx.clientDependencies', helmx['clientDependencies'], isValidClientDependencySpec, CLIENT_DEP_REQUIREMENT),
    dependencies: normalizeManifestStringList(manifest, 'package.json helmx.dependencies', helmx['dependencies'], (v) => MANIFEST_PLUGIN_ID_PATTERN.test(v), PLUGIN_DEP_REQUIREMENT),
  };
}

/** Validates `plugin.json` optional lists and the full `package.json#helmx` object in loader precedence order. */
export function readLoaderManifestLists(manifest: InspectedPluginDirManifest): {
  readonly clientDependencies: string[];
  readonly dependencies: string[];
} {
  const pluginClientDeps = normalizeManifestStringList(manifest, 'plugin.json clientDependencies', manifest.pluginJson?.['clientDependencies'], isValidClientDependencySpec, CLIENT_DEP_REQUIREMENT);
  const pluginDeps = normalizeManifestStringList(manifest, 'plugin.json dependencies', manifest.pluginJson?.['dependencies'], (v) => MANIFEST_PLUGIN_ID_PATTERN.test(v), PLUGIN_DEP_REQUIREMENT);
  const helmx = validateHelmxManifestObject(manifest);
  return {
    clientDependencies: dedupePreserveOrder([...pluginClientDeps, ...helmx.clientDependencies]),
    dependencies: dedupePreserveOrder([...pluginDeps, ...helmx.dependencies]),
  };
}

/**
 * Resolves a plugin directory's explicit entrypoint (`plugin.json#main` or `package.json#helmx.main`,
 * with `.js/.mjs/.cjs -> .ts/.mts/.cts` source preference for `package.json#helmx.main`).
 */
export function resolvePluginEntryFromManifest(
  inspected: InspectedPluginDirManifest,
  options: ResolvePluginEntryOptions = {},
): string {
  const { dirLabel, dirAbs, dirReal, pluginJson, helmxField } = inspected;
  const dirKey = options.dirDetailKey ?? inspected.dirDetailKey;
  const resolveEntry = (spec: string, label: string): string =>
    assertPluginEntryRegularFile(dirLabel, dirAbs, dirReal, spec, label, options);
  if (pluginJson === undefined && helmxField === undefined) {
    throw new HelmxError(
      'plugin_manifest_missing',
      `External plugin ${dirLabel} is missing an explicit manifest (requires plugin.json or package.json#helmx with "main")`,
      400,
      { [dirKey]: dirLabel },
    );
  }
  if (pluginJson !== undefined) {
    const rawMain = pluginJson['main'];
    if (typeof rawMain !== 'string' || rawMain.length === 0) {
      const standalone = options.pluginJsonMainMode === 'standalone';
      const message = !standalone
        ? `External plugin ${dirLabel} plugin.json main must be a non-empty string`
        : rawMain === undefined
          ? `External plugin ${dirLabel} plugin.json must declare a non-empty string "main" entrypoint`
          : `External plugin ${dirLabel} plugin.json.main must be a non-empty string`;
      throw new HelmxError('plugin_manifest_invalid', message, 400, {
        [dirKey]: dirLabel,
        ...(rawMain !== undefined ? { ...(standalone ? { field: 'main' } : {}), main: String(rawMain) } : {}),
      });
    }
    return resolveEntry(rawMain, 'plugin.json main');
  }
  if (options.pluginJsonMainMode !== 'standalone') {
    validateHelmxManifestObject(inspected);
  }
  const main = readStrictStringFrom(inspected, helmxField, 'package.json helmx', 'main');
  if (main === undefined) {
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${dirLabel} package.json helmx manifest must declare a non-empty string "main" entrypoint`,
      400,
      { [dirKey]: dirLabel },
    );
  }
  // Check lexical containment before probing matching TS sources for compiled `.js`/`.mjs`/`.cjs` declarations.
  if (isLexicallyOutsideDir(dirAbs, dirReal, main, resolve(dirAbs, main), { caseAware: options.caseAware ?? true })) {
    throw new HelmxError('plugin_manifest_invalid', `External plugin ${dirLabel} package.json helmx.main escapes plugin directory: ${main}`, 400, {
      [dirKey]: dirLabel,
      main,
    });
  }
  const tsCandidate = main.replace(/\.js$/, '.ts').replace(/\.mjs$/, '.mts').replace(/\.cjs$/, '.cts');
  if (tsCandidate !== main) {
    try {
      return resolveEntry(tsCandidate, 'package.json helmx.main');
    } catch (err) {
      if (!(err instanceof HelmxError) || err.code !== 'plugin_entry_missing') throw err;
    }
  }
  return resolveEntry(main, 'package.json helmx.main');
}

/**
 * Probes an optional conventional path inside a plugin directory (`client`, `dist-client`, `client.tsx`):
 * returns `undefined` when absent, enforces containment, and surfaces non-missing IO errors via caller policy.
 */
export function probeContainedPluginEntry(
  dir: ManifestDirContext,
  relName: string,
  fieldLabel: string,
  options: ProbeContainedEntryOptions = {},
): { readonly absPath: string; readonly realPath: string; readonly stats: Stats } | undefined {
  const absPath = join(dir.dirAbs, relName);
  const failInspect = (err: unknown): HelmxError => {
    const detail = describeError(err);
    return new HelmxError(
      options.inspectErrorCode ?? 'plugin_scan_failed',
      options.inspectErrorMessage?.(absPath, detail) ?? `External plugin ${dir.dirLabel} ${fieldLabel} cannot be accessed: ${detail}`,
      options.inspectErrorStatus ?? 400,
      options.inspectErrorDetails ?? { [options.containment?.dirDetailKey ?? 'dirPath']: dir.dirLabel, [fieldLabel]: absPath },
    );
  };
  try {
    lstatSync(absPath);
  } catch (err) {
    if (isMissingErrno(err)) return undefined;
    throw failInspect(err);
  }
  assertContained(dir, relName, absPath, fieldLabel, options.containment);
  try {
    return { absPath, realPath: nativeRealpathSync(absPath), stats: statSync(absPath) };
  } catch (err) {
    if (isMissingErrno(err)) return undefined;
    throw failInspect(err);
  }
}

/** Resolves manifest-declared `clientDist` or conventional `dist-client/` with containment checks. */
export function resolveDeclaredPrebuiltClientPath(
  inspected: InspectedPluginDirManifest,
  options: Pick<ProbeContainedEntryOptions, 'containment' | 'inspectErrorMessage' | 'inspectErrorDetails'> & {
    readonly validateHelmxFallback?: boolean;
  } = {},
): string | undefined {
  const pluginClientDist = readStrictStringFrom(inspected, inspected.pluginJson, 'plugin.json', 'clientDist');
  let clientDist = pluginClientDist;
  if (clientDist === undefined && inspected.helmxField !== undefined) {
    if (options.validateHelmxFallback) validateHelmxManifestObject(inspected);
    clientDist = readStrictStringFrom(inspected, inspected.helmxField, 'package.json helmx', 'clientDist');
  }
  if (clientDist !== undefined) {
    const resolvedDist = resolve(inspected.dirAbs, clientDist);
    assertContained(inspected, clientDist, resolvedDist, 'clientDist', options.containment);
    return resolvedDist;
  }
  return probeContainedPluginEntry(inspected, PREBUILT_CLIENT_DIR_NAME, PREBUILT_CLIENT_DIR_NAME, {
    ...options,
    inspectErrorCode: 'prebuilt_client_invalid',
    inspectErrorStatus: 400,
  })?.absPath;
}

/**
 * Resolves a plugin directory's local client build plan (`pluginId`, contained `clientRoot`,
 * default/override `outDir`, and managed `npmRoots`) for `helmx plugins build`.
 * Optional `validateOutDir` runs before normalizing `clientDependencies` so dangerous output
 * paths fail before dependency-list errors while reusing the single manifest read.
 */
export function resolvePluginClientBuildPlan(
  pluginDir: string,
  options: {
    readonly outDir?: string;
    readonly validateOutDir?: (plan: {
      readonly pluginId: string;
      readonly dirReal: string;
      readonly clientRoot: string;
      readonly outDir: string;
    }) => void;
  } = {},
): ResolvedPluginClientBuildPlan {
  const dirAbs = resolve(pluginDir);
  const dirReal = nativeRealpathSync(dirAbs);
  const containment: PluginContainmentErrorOptions = {
    subjectPrefix: 'plugin',
    accessErrorCode: 'read_failed',
    dirDetailKey: 'pluginDir',
  };
  const manifest = inspectPluginDirManifest(pluginDir, {
    dirAbs,
    dirReal,
    dirDetailKey: 'pluginDir',
    ioErrorCode: 'read_failed',
    ioErrorStatus: 400,
    manifestErrorCode: 'invalid_plugin_manifest',
    manifestErrorStatus: 400,
    allowNonObjectPackageJson: false,
  });

  const rawId = manifest.pluginJson?.['id'] ?? manifest.helmxField?.['id'] ?? manifest.packageJson?.['name'];
  const pluginId = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : basename(dirAbs);

  const manifestClientRoot = readManifestStringField(manifest, 'clientRoot', 'lenient');
  let clientRoot: string;
  if (manifestClientRoot !== undefined && manifestClientRoot.length > 0) {
    clientRoot = resolve(dirAbs, manifestClientRoot);
    assertContained(manifest, manifestClientRoot, clientRoot, 'clientRoot', containment);
  } else {
    const probed = probeContainedPluginEntry(manifest, 'client', 'clientRoot', {
      containment,
      inspectErrorCode: 'read_failed',
      inspectErrorMessage: (absPath, detail) => `failed to inspect default client directory (${absPath}): ${detail}`,
    });
    clientRoot = probed?.stats.isDirectory() ? probed.absPath : dirAbs;
  }

  let outDir: string;
  if (options.outDir !== undefined) {
    outDir = options.outDir;
  } else {
    const manifestDist = readManifestStringField(manifest, 'clientDist', 'lenient');
    const hasManifestDist = manifestDist !== undefined && manifestDist.length > 0;
    const rawDist = hasManifestDist ? manifestDist : PREBUILT_CLIENT_DIR_NAME;
    outDir = resolve(dirAbs, rawDist);
    assertContained(manifest, rawDist, outDir, hasManifestDist ? 'clientDist' : PREBUILT_CLIENT_DIR_NAME, containment);
  }

  options.validateOutDir?.({ pluginId, dirReal, clientRoot, outDir });

  const clientDeps = readManifestClientDependencies(manifest, 'cli-trim');
  const npmRoots: PluginClientNpmRoot[] =
    clientDeps.length > 0 ? [{ specifiers: clientDeps, packageRoot: dirAbs }] : [];

  return { pluginId, dirReal, clientRoot, outDir, npmRoots };
}

/** Reads optional metadata (`id/name/description/version`) from `plugin.json` or `package.json` for hints/placeholders (returns `{}` if missing/corrupt). */
export function readManifestMeta(
  dirPath: string,
  fileName: 'plugin.json' | 'package.json' = 'plugin.json',
): Record<string, unknown> {
  try {
    const dirAbs = resolve(dirPath);
    return (
      readOptionalManifestJson(
        { dirLabel: dirPath, dirAbs, dirReal: nativeRealpathOrFallback(dirAbs) },
        fileName,
        DEFAULT_READ_POLICY,
      ).obj ?? {}
    );
  } catch {
    return {};
  }
}
