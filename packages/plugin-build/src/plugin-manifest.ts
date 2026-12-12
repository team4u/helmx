/**
 * plugin-manifest.ts: single source of truth for external plugin directory manifest inspection
 * (`plugin.json` and `package.json#helmx`), explicit entrypoint resolution, contained subpath
 * probing, and client build-plan resolution.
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
  readonly validateDependencies?: boolean;
}

export interface InspectedPluginDirManifest {
  readonly dirLabel: string;
  readonly dirAbs: string;
  readonly dirReal: string;
  readonly pluginJson?: Record<string, unknown>;
  readonly packageJson?: Record<string, unknown>;
  readonly helmxField?: Record<string, unknown>;
  readonly clientRoot?: string;
  readonly clientDist?: string;
  readonly clientDependencies: string[];
  readonly dependencies: string[];
}

export interface ResolvePluginEntryOptions {
  readonly missingStatus?: number;
  readonly readFailureCode?: 'plugin_scan_failed' | 'plugin_manifest_invalid';
  readonly readFailureStatus?: number;
  readonly dirDetailKey?: 'dirPath' | 'pluginDir';
  readonly caseAware?: boolean;
}

export interface ProbeContainedEntryOptions {
  readonly containment?: PluginContainmentErrorOptions;
  readonly inspectErrorCode?: string;
  readonly inspectErrorStatus?: number;
  readonly inspectErrorMessage?: (absPath: string, detail: string) => string;
  readonly inspectErrorDetails?: Record<string, unknown>;
}

export interface ProbedPluginEntry {
  readonly absPath: string;
  readonly realPath: string;
  readonly stats: Stats;
}

export interface ResolvedPluginClientBuildPlan {
  readonly pluginId: string;
  readonly dirReal: string;
  readonly clientRoot: string;
  readonly outDir: string;
  readonly npmRoots: PluginClientNpmRoot[];
}

type ManifestDirContext = Pick<InspectedPluginDirManifest, 'dirLabel' | 'dirAbs' | 'dirReal'>;

const describeError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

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
  dirLabel: string,
  dirDetailKey: 'dirPath' | 'pluginDir',
  source: string,
  values: unknown,
  isValid: (item: string) => boolean,
  requirement: string,
  errorCode: ManifestErrorCode,
): string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.some((v) => typeof v !== 'string' || !isValid(v))) {
    throw new HelmxError(errorCode, `External plugin ${dirLabel} ${source} must be ${requirement}`, 400, {
      [dirDetailKey]: dirLabel,
      source,
      values: Array.isArray(values) ? values.map((v) => String(v)) : String(values),
    });
  }
  return dedupePreserveOrder(values as string[]);
}

function readOptionalManifestJson(
  dir: ManifestDirContext,
  fileName: 'plugin.json' | 'package.json',
  options: Required<Pick<InspectPluginDirManifestOptions, 'dirDetailKey' | 'ioErrorCode' | 'ioErrorStatus' | 'manifestErrorCode' | 'manifestErrorStatus'>> &
    Pick<InspectPluginDirManifestOptions, 'pathDetailKey'>,
): Record<string, unknown> | undefined {
  const filePath = join(dir.dirAbs, fileName);
  const { dirDetailKey, ioErrorCode, ioErrorStatus, manifestErrorCode, manifestErrorStatus, pathDetailKey } = options;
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
    if (isMissingErrno(err)) return undefined;
    throw failIo('Cannot read external plugin', err);
  }
  try {
    assertContainedInPluginDir(dir.dirLabel, dir.dirAbs, dir.dirReal, fileName, filePath, fileName, {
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
    if (isMissingErrno(err)) return undefined;
    throw failIo('Failed to read external plugin', err);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw failManifest(`External plugin ${fileName} is not valid JSON: ${filePath} (${describeError(err)})`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw failManifest(`External plugin ${fileName} must be a JSON object: ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Inspects and normalizes `plugin.json` and `package.json#helmx` for `dirPath` in a single
 * containment-checked pass.
 */
export function inspectPluginDirManifest(
  dirPath: string,
  options: InspectPluginDirManifestOptions = {},
): InspectedPluginDirManifest {
  const dirAbs = options.dirAbs ?? resolve(dirPath);
  const dirLabel = options.dirLabel ?? dirPath;
  const readPolicy = {
    dirDetailKey: options.dirDetailKey ?? ('dirPath' as const),
    ...(options.pathDetailKey !== undefined ? { pathDetailKey: options.pathDetailKey } : {}),
    ioErrorCode: options.ioErrorCode ?? ('plugin_scan_failed' as const),
    ioErrorStatus: options.ioErrorStatus ?? 500,
    manifestErrorCode: options.manifestErrorCode ?? ('plugin_manifest_invalid' as const),
    manifestErrorStatus: options.manifestErrorStatus ?? 500,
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
        readPolicy.ioErrorCode,
        `Cannot resolve external plugin directory: ${dirAbs} (${describeError(err)})`,
        readPolicy.ioErrorStatus,
        { [readPolicy.dirDetailKey]: dirLabel, ...(code !== undefined ? { code } : {}) },
      );
    }
  }
  const dir: ManifestDirContext = { dirLabel, dirAbs, dirReal };
  const readString = (obj: Record<string, unknown> | undefined, sourceLabel: string, field: string): string | undefined => {
    const value = obj?.[field];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.length === 0) {
      throw new HelmxError(
        readPolicy.manifestErrorCode,
        `External plugin ${dir.dirLabel} ${sourceLabel}.${field} must be a non-empty string`,
        readPolicy.manifestErrorStatus,
        { [readPolicy.dirDetailKey]: dir.dirLabel, field, [field]: String(value) },
      );
    }
    return value;
  };

  const pluginJson = readOptionalManifestJson(dir, 'plugin.json', readPolicy);
  const packageJson = readOptionalManifestJson(dir, 'package.json', readPolicy);

  const helmxRaw = packageJson?.['helmx'];
  let helmxField: Record<string, unknown> | undefined;
  if (helmxRaw !== undefined) {
    if (typeof helmxRaw !== 'object' || helmxRaw === null || Array.isArray(helmxRaw)) {
      throw new HelmxError(
        readPolicy.manifestErrorCode,
        `External plugin ${dir.dirLabel} package.json helmx field must be an object`,
        readPolicy.manifestErrorStatus,
        { [readPolicy.dirDetailKey]: dir.dirLabel },
      );
    }
    helmxField = helmxRaw as Record<string, unknown>;
  }

  const clientRoot =
    readString(pluginJson, 'plugin.json', 'clientRoot') ??
    readString(helmxField, 'package.json helmx', 'clientRoot');
  const clientDist =
    readString(pluginJson, 'plugin.json', 'clientDist') ??
    readString(helmxField, 'package.json helmx', 'clientDist');

  const clientDepReq =
    "an array of npm specifiers (bare package names or subpaths; relative/absolute paths and '..' are disallowed)";
  const clientDependencies = dedupePreserveOrder([
    ...normalizeManifestStringList(dir.dirLabel, readPolicy.dirDetailKey, 'plugin.json clientDependencies', pluginJson?.['clientDependencies'], isValidClientDependencySpec, clientDepReq, readPolicy.manifestErrorCode),
    ...normalizeManifestStringList(dir.dirLabel, readPolicy.dirDetailKey, 'package.json helmx.clientDependencies', helmxField?.['clientDependencies'], isValidClientDependencySpec, clientDepReq, readPolicy.manifestErrorCode),
  ]);

  const depReq = 'an array of plugin IDs (letters, digits, :, _, - only; declare npm packages in package.json dependencies)';
  const dependencies =
    options.validateDependencies === false
      ? []
      : dedupePreserveOrder([
          ...normalizeManifestStringList(dir.dirLabel, readPolicy.dirDetailKey, 'plugin.json dependencies', pluginJson?.['dependencies'], (v) => MANIFEST_PLUGIN_ID_PATTERN.test(v), depReq, readPolicy.manifestErrorCode),
          ...normalizeManifestStringList(dir.dirLabel, readPolicy.dirDetailKey, 'package.json helmx.dependencies', helmxField?.['dependencies'], (v) => MANIFEST_PLUGIN_ID_PATTERN.test(v), depReq, readPolicy.manifestErrorCode),
        ]);

  return {
    ...dir,
    ...(pluginJson !== undefined ? { pluginJson } : {}),
    ...(packageJson !== undefined ? { packageJson } : {}),
    ...(helmxField !== undefined ? { helmxField } : {}),
    ...(clientRoot !== undefined ? { clientRoot } : {}),
    ...(clientDist !== undefined ? { clientDist } : {}),
    clientDependencies,
    dependencies,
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
  const dirKey = options.dirDetailKey ?? 'dirPath';
  if (pluginJson === undefined && helmxField === undefined) {
    throw new HelmxError(
      'plugin_manifest_missing',
      `External plugin ${dirLabel} is missing an explicit manifest (requires plugin.json or package.json#helmx with "main")`,
      400,
      { [dirKey]: dirLabel },
    );
  }
  if (pluginJson !== undefined) {
    const main = pluginJson['main'];
    if (typeof main !== 'string' || main.length === 0) {
      throw new HelmxError(
        'plugin_manifest_invalid',
        `External plugin ${dirLabel} plugin.json main must be a non-empty string`,
        400,
        { [dirKey]: dirLabel, ...(main !== undefined ? { main: String(main) } : {}) },
      );
    }
    return assertPluginEntryRegularFile(dirLabel, dirAbs, dirReal, main, 'plugin.json main', options);
  }
  const main = helmxField!['main'];
  if (typeof main !== 'string' || main.length === 0) {
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${dirLabel} package.json helmx manifest must declare a non-empty string "main" entrypoint`,
      400,
      { [dirKey]: dirLabel, ...(main !== undefined ? { main: String(main) } : {}) },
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
      return assertPluginEntryRegularFile(dirLabel, dirAbs, dirReal, tsCandidate, 'package.json helmx.main', options);
    } catch (err) {
      if (!(err instanceof HelmxError) || err.code !== 'plugin_entry_missing') throw err;
    }
  }
  return assertPluginEntryRegularFile(dirLabel, dirAbs, dirReal, main, 'package.json helmx.main', options);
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
): ProbedPluginEntry | undefined {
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
  assertContainedInPluginDir(dir.dirLabel, dir.dirAbs, dir.dirReal, relName, absPath, fieldLabel, options.containment);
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
  options: Pick<ProbeContainedEntryOptions, 'containment' | 'inspectErrorMessage' | 'inspectErrorDetails'> = {},
): string | undefined {
  if (inspected.clientDist !== undefined) {
    const resolvedDist = resolve(inspected.dirAbs, inspected.clientDist);
    assertContainedInPluginDir(
      inspected.dirLabel,
      inspected.dirAbs,
      inspected.dirReal,
      inspected.clientDist,
      resolvedDist,
      'clientDist',
      options.containment,
    );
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
 */
export function resolvePluginClientBuildPlan(
  pluginDir: string,
  options: { readonly outDir?: string } = {},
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
    validateDependencies: false,
  });

  const rawId = manifest.pluginJson?.['id'] ?? manifest.helmxField?.['id'] ?? manifest.packageJson?.['name'];
  const pluginId = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : basename(dirAbs);

  let clientRoot: string;
  if (manifest.clientRoot !== undefined) {
    clientRoot = resolve(dirAbs, manifest.clientRoot);
    assertContainedInPluginDir(pluginDir, dirAbs, dirReal, manifest.clientRoot, clientRoot, 'clientRoot', containment);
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
    const rawDist = manifest.clientDist ?? PREBUILT_CLIENT_DIR_NAME;
    const distField = manifest.clientDist !== undefined ? 'clientDist' : PREBUILT_CLIENT_DIR_NAME;
    outDir = resolve(dirAbs, rawDist);
    assertContainedInPluginDir(pluginDir, dirAbs, dirReal, rawDist, outDir, distField, containment);
  }

  const npmRoots: PluginClientNpmRoot[] =
    manifest.clientDependencies.length > 0
      ? [{ specifiers: manifest.clientDependencies, packageRoot: dirAbs }]
      : [];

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
        {
          dirDetailKey: 'dirPath',
          ioErrorCode: 'plugin_scan_failed',
          ioErrorStatus: 500,
          manifestErrorCode: 'plugin_manifest_invalid',
          manifestErrorStatus: 500,
        },
      ) ?? {}
    );
  } catch {
    return {};
  }
}
