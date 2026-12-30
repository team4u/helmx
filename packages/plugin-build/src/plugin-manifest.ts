/**
 * External plugin directory manifest reader (`plugin.json` and `package.json#helmx`),
 * stage-scoped field normalization, entrypoint resolution, contained probing, and CLI build-plan resolution.
 */
import { lstatSync, readFileSync, statSync, type Stats } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { HelmxError, isPlainObject, PLUGIN_SDK_VERSION, PREBUILT_CLIENT_DIR_NAME, type PluginClientNpmRoot, type PluginSdkRange } from '@helmx/protocol';
import {
  assertContainedInPluginDir,
  assertPluginEntryRegularFile,
  describeError,
  isLexicallyOutsideDir,
  isMissingErrno,
  nativeRealpathSync,
  tryFs,
  type PluginContainmentErrorOptions,
  type PluginEntryFileOptions,
} from './client-paths.js';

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

export interface ResolvePluginEntryOptions extends PluginEntryFileOptions {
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

type ManifestDirContext = Pick<InspectedPluginDirManifest, 'dirLabel' | 'dirAbs' | 'dirReal'>;
type ResolvedReadPolicy = Required<Pick<InspectPluginDirManifestOptions, 'dirDetailKey' | 'ioErrorCode' | 'ioErrorStatus' | 'manifestErrorCode' | 'manifestErrorStatus' | 'allowNonObjectPackageJson'>> & {
  readonly pathDetailKey?: string;
};

const DEFAULT_READ_POLICY: ResolvedReadPolicy = {
  dirDetailKey: 'dirPath',
  ioErrorCode: 'plugin_scan_failed',
  ioErrorStatus: 500,
  manifestErrorCode: 'plugin_manifest_invalid',
  manifestErrorStatus: 500,
  allowNonObjectPackageJson: true,
};

const LIST_RULES = {
  clientDependencies: {
    isValid: (s: string) =>
      s.length > 0 && s.length <= 214 && !/^[./]/.test(s) && !s.includes('\\') && !/\s/.test(s) && !s.split('/').includes('..') &&
      /^(@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._~-]+)*$/.test(s),
    requirement: "an array of npm specifiers (bare package names or subpaths; relative/absolute paths and '..' are disallowed)",
  },
  dependencies: {
    isValid: (v: string) => MANIFEST_PLUGIN_ID_PATTERN.test(v),
    requirement: 'an array of plugin IDs (letters, digits, :, _, - only; declare npm packages in package.json dependencies)',
  },
} as const;

export const dedupePreserveOrder = (items: readonly string[]): string[] => [...new Set(items)];
const assertContained = (d: ManifestDirContext, raw: string, resolved: string, label: string, opts?: PluginContainmentErrorOptions) =>
  assertContainedInPluginDir(d.dirLabel, d.dirAbs, d.dirReal, raw, resolved, label, opts);

const nativeRealpathOrFallback = (dirAbs: string) => tryFs(() => nativeRealpathSync(dirAbs)) ?? dirAbs;

function readListField(m: InspectedPluginDirManifest, obj: Record<string, unknown> | undefined, src: string, field: keyof typeof LIST_RULES): string[] {
  const values = obj?.[field];
  if (values === undefined) return [];
  const { isValid, requirement } = LIST_RULES[field];
  if (!Array.isArray(values) || values.some((v) => typeof v !== 'string' || !isValid(v))) {
    throw new HelmxError(m.manifestErrorCode, `External plugin ${m.dirLabel} ${src} ${field} must be ${requirement}`, 400, {
      [m.dirDetailKey]: m.dirLabel,
      source: `${src} ${field}`,
      values: Array.isArray(values) ? values.map(String) : String(values),
    });
  }
  return dedupePreserveOrder(values as string[]);
}

function readOptionalManifestJson(
  dir: ManifestDirContext,
  fileName: 'plugin.json' | 'package.json',
  policy: ResolvedReadPolicy,
): { readonly obj?: Record<string, unknown>; readonly nonObject?: boolean } {
  const filePath = join(dir.dirAbs, fileName);
  const { dirDetailKey, ioErrorCode, ioErrorStatus, manifestErrorCode, manifestErrorStatus, pathDetailKey } = policy;
  const baseDetails = { [dirDetailKey]: dir.dirLabel, fileName };
  const failManifest = (msg: string) => new HelmxError(manifestErrorCode, msg, manifestErrorStatus, baseDetails);
  const failIo = (prefix: string, err: unknown) => {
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
      if (err.code === 'plugin_manifest_invalid' && manifestErrorCode !== 'plugin_manifest_invalid') throw new HelmxError(manifestErrorCode, err.message, err.status, err.details);
      if (err.code === 'read_failed' && ioErrorCode !== 'read_failed') throw new HelmxError(ioErrorCode, err.message, ioErrorStatus, err.details);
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

export function inspectPluginDirManifest(dirPath: string, options: InspectPluginDirManifestOptions = {}): InspectedPluginDirManifest {
  const dirAbs = options.dirAbs ?? resolve(dirPath);
  const dirLabel = options.dirLabel ?? dirPath;
  const policy: ResolvedReadPolicy = {
    dirDetailKey: options.dirDetailKey ?? DEFAULT_READ_POLICY.dirDetailKey,
    ...(options.pathDetailKey !== undefined ? { pathDetailKey: options.pathDetailKey } : {}),
    ioErrorCode: options.ioErrorCode ?? DEFAULT_READ_POLICY.ioErrorCode,
    ioErrorStatus: options.ioErrorStatus ?? DEFAULT_READ_POLICY.ioErrorStatus,
    manifestErrorCode: options.manifestErrorCode ?? DEFAULT_READ_POLICY.manifestErrorCode,
    manifestErrorStatus: options.manifestErrorStatus ?? DEFAULT_READ_POLICY.manifestErrorStatus,
    allowNonObjectPackageJson: options.allowNonObjectPackageJson ?? DEFAULT_READ_POLICY.allowNonObjectPackageJson,
  };
  let dirReal: string;
  try {
    dirReal = options.dirReal !== undefined ? options.dirReal : nativeRealpathOrFallback(dirAbs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new HelmxError(policy.ioErrorCode, `Cannot resolve external plugin directory: ${dirAbs} (${describeError(err)})`, policy.ioErrorStatus, {
      [policy.dirDetailKey]: dirLabel,
      ...(code !== undefined ? { code } : {}),
    });
  }
  const dir: ManifestDirContext = { dirLabel, dirAbs, dirReal };
  const pluginJson = readOptionalManifestJson(dir, 'plugin.json', policy).obj;
  const pkgResult = readOptionalManifestJson(dir, 'package.json', policy);
  const helmxRaw = pkgResult.obj?.['helmx'];
  if (helmxRaw !== undefined && (typeof helmxRaw !== 'object' || helmxRaw === null || Array.isArray(helmxRaw))) {
    throw new HelmxError(policy.manifestErrorCode, `External plugin ${dir.dirLabel} package.json helmx field must be an object`, policy.manifestErrorStatus, {
      [policy.dirDetailKey]: dir.dirLabel,
    });
  }
  return {
    ...dir,
    dirDetailKey: policy.dirDetailKey,
    manifestErrorCode: policy.manifestErrorCode,
    manifestErrorStatus: policy.manifestErrorStatus,
    ...(pluginJson ? { pluginJson } : {}),
    ...(pkgResult.obj ? { packageJson: pkgResult.obj } : {}),
    ...(pkgResult.nonObject ? { packageJsonNonObject: true } : {}),
    ...(helmxRaw ? { helmxField: helmxRaw as Record<string, unknown> } : {}),
  };
}

/** Preserve SDK diagnostics through source lookup and reload, including invalid manifest ranges. */
export class PluginSdkError extends HelmxError {}

export function requirePluginSdk(m: InspectedPluginDirManifest): PluginSdkRange {
  const manifest = m.pluginJson ?? m.helmxField;
  if (!manifest) {
    throw new HelmxError('plugin_manifest_missing', `External plugin ${m.dirLabel} is missing an explicit manifest (requires plugin.json or package.json#helmx with "main" and "sdk")`, 400, {
      [m.dirDetailKey]: m.dirLabel,
    });
  }
  const source = m.pluginJson ? 'plugin.json' : 'package.json#helmx';
  const details = { [m.dirDetailKey]: m.dirLabel, source, field: 'sdk', hostSdkVersion: PLUGIN_SDK_VERSION };
  const sdk = manifest['sdk'];
  const invalid = (reason: string) => new PluginSdkError(m.manifestErrorCode, `External plugin ${m.dirLabel} ${source}.sdk ${reason} (host SDK v${PLUGIN_SDK_VERSION})`, 400, details);
  if (m.pluginJson && m.helmxField?.['sdk'] !== undefined) throw invalid('must be declared only in plugin.json when it supplies main');
  if (!isPlainObject(sdk)) throw invalid('must declare an inclusive range { min, max }');
  const { min, max } = sdk;
  if (Object.keys(sdk).length !== 2 || typeof min !== 'number' || typeof max !== 'number' ||
      !Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 1 || max < min) {
    throw invalid('requires exactly two positive safe integers with min <= max');
  }
  if (PLUGIN_SDK_VERSION < min || PLUGIN_SDK_VERSION > max) {
    throw new PluginSdkError('plugin_sdk_incompatible',
      `External plugin ${m.dirLabel} requires SDK v${min}..v${max}, host provides v${PLUGIN_SDK_VERSION}. Install a compatible plugin or host release.`,
      422, { ...details, sdk: { min, max } });
  }
  return { min, max };
}

function readStrictStringFrom(m: InspectedPluginDirManifest, obj: Record<string, unknown> | undefined, src: string, field: string): string | undefined {
  const value = obj?.[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value) {
    throw new HelmxError(m.manifestErrorCode, `External plugin ${m.dirLabel} ${src}.${field} must be a non-empty string`, m.manifestErrorStatus, {
      [m.dirDetailKey]: m.dirLabel,
      field,
      [field]: String(value),
    });
  }
  return value;
}

export function readManifestStringField(m: InspectedPluginDirManifest, field: 'clientRoot' | 'clientDist', mode: 'strict' | 'lenient' = 'strict'): string | undefined {
  if (mode === 'lenient') {
    return typeof m.pluginJson?.[field] === 'string'
      ? (m.pluginJson[field] as string)
      : typeof m.helmxField?.[field] === 'string'
        ? (m.helmxField[field] as string)
        : undefined;
  }
  return readStrictStringFrom(m, m.pluginJson, 'plugin.json', field) ?? readStrictStringFrom(m, m.helmxField, 'package.json helmx', field);
}

export function readManifestClientDependencies(m: InspectedPluginDirManifest, mode: 'strict' | 'cli-trim' = 'strict'): string[] {
  if (mode === 'cli-trim') {
    const specs: string[] = [];
    for (const list of [m.pluginJson?.['clientDependencies'], m.helmxField?.['clientDependencies']]) {
      if (list === undefined) continue;
      if (!Array.isArray(list) || list.some((v) => typeof v !== 'string' || !v.trim())) {
        throw new HelmxError(m.manifestErrorCode, `clientDependencies in ${m.dirLabel} must be an array of non-empty strings`, 400, { [m.dirDetailKey]: m.dirLabel });
      }
      for (const s of list as string[]) specs.push(s.trim());
    }
    return dedupePreserveOrder(specs);
  }
  return dedupePreserveOrder([
    ...readListField(m, m.pluginJson, 'plugin.json', 'clientDependencies'),
    ...readListField(m, m.helmxField, 'package.json helmx.', 'clientDependencies'),
  ]);
}

export const readManifestDependencies = (m: InspectedPluginDirManifest): string[] =>
  dedupePreserveOrder([...readListField(m, m.pluginJson, 'plugin.json', 'dependencies'), ...readListField(m, m.helmxField, 'package.json helmx.', 'dependencies')]);

export function validateHelmxManifestObject(m: InspectedPluginDirManifest): { readonly clientDependencies: string[]; readonly dependencies: string[] } {
  const helmx = m.helmxField;
  if (!helmx) return { clientDependencies: [], dependencies: [] };
  for (const field of ['main', 'clientRoot', 'clientDist'] as const) readStrictStringFrom(m, helmx, 'package.json helmx', field);
  return {
    clientDependencies: readListField(m, helmx, 'package.json helmx.', 'clientDependencies'),
    dependencies: readListField(m, helmx, 'package.json helmx.', 'dependencies'),
  };
}

export function readLoaderManifestLists(m: InspectedPluginDirManifest): { readonly clientDependencies: string[]; readonly dependencies: string[] } {
  const pClient = readListField(m, m.pluginJson, 'plugin.json', 'clientDependencies');
  const pDeps = readListField(m, m.pluginJson, 'plugin.json', 'dependencies');
  const helmx = validateHelmxManifestObject(m);
  return { clientDependencies: dedupePreserveOrder([...pClient, ...helmx.clientDependencies]), dependencies: dedupePreserveOrder([...pDeps, ...helmx.dependencies]) };
}

export function resolvePluginEntryFromManifest(inspected: InspectedPluginDirManifest, options: ResolvePluginEntryOptions = {}): string {
  return resolvePluginManifest(inspected, options).entryPath;
}

export function resolvePluginManifest(inspected: InspectedPluginDirManifest, options: ResolvePluginEntryOptions = {}) {
  const sdk = requirePluginSdk(inspected);
  return { sdk, entryPath: resolveEntryPath(inspected, options) };
}

function resolveEntryPath(inspected: InspectedPluginDirManifest, options: ResolvePluginEntryOptions): string {
  const { dirLabel, dirAbs, dirReal, pluginJson, helmxField } = inspected;
  const dirKey = options.dirDetailKey ?? inspected.dirDetailKey;
  const resolveEntry = (spec: string, label: string) => assertPluginEntryRegularFile(dirLabel, dirAbs, dirReal, spec, label, options);

  if (pluginJson) {
    const rawMain = pluginJson['main'];
    if (typeof rawMain !== 'string' || !rawMain) {
      const standalone = options.pluginJsonMainMode === 'standalone';
      const msg = !standalone
        ? `External plugin ${dirLabel} plugin.json main must be a non-empty string`
        : rawMain === undefined
          ? `External plugin ${dirLabel} plugin.json must declare a non-empty string "main" entrypoint`
          : `External plugin ${dirLabel} plugin.json.main must be a non-empty string`;
      throw new HelmxError('plugin_manifest_invalid', msg, 400, {
        [dirKey]: dirLabel,
        ...(rawMain !== undefined ? { ...(standalone ? { field: 'main' } : {}), main: String(rawMain) } : {}),
      });
    }
    return resolveEntry(rawMain, 'plugin.json main');
  }
  if (options.pluginJsonMainMode !== 'standalone') validateHelmxManifestObject(inspected);
  const main = readStrictStringFrom(inspected, helmxField, 'package.json helmx', 'main');
  if (main === undefined) {
    throw new HelmxError('plugin_manifest_invalid', `External plugin ${dirLabel} package.json helmx manifest must declare a non-empty string "main" entrypoint`, 400, { [dirKey]: dirLabel });
  }
  if (isLexicallyOutsideDir(dirAbs, dirReal, main, resolve(dirAbs, main), { caseAware: options.caseAware ?? true })) {
    throw new HelmxError('plugin_manifest_invalid', `External plugin ${dirLabel} package.json helmx.main escapes plugin directory: ${main}`, 400, { [dirKey]: dirLabel, main });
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

export function probeContainedPluginEntry(
  dir: ManifestDirContext,
  relName: string,
  fieldLabel: string,
  options: ProbeContainedEntryOptions = {},
): { readonly absPath: string; readonly realPath: string; readonly stats: Stats } | undefined {
  const absPath = join(dir.dirAbs, relName);
  const failInspect = (err: unknown) =>
    new HelmxError(
      options.inspectErrorCode ?? 'plugin_scan_failed',
      options.inspectErrorMessage?.(absPath, describeError(err)) ?? `External plugin ${dir.dirLabel} ${fieldLabel} cannot be accessed: ${describeError(err)}`,
      options.inspectErrorStatus ?? 400,
      options.inspectErrorDetails ?? { [options.containment?.dirDetailKey ?? 'dirPath']: dir.dirLabel, [fieldLabel]: absPath },
    );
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

export function resolveDeclaredPrebuiltClientPath(
  inspected: InspectedPluginDirManifest,
  options: Pick<ProbeContainedEntryOptions, 'containment' | 'inspectErrorMessage' | 'inspectErrorDetails'> & { readonly validateHelmxFallback?: boolean } = {},
): string | undefined {
  let clientDist = readStrictStringFrom(inspected, inspected.pluginJson, 'plugin.json', 'clientDist');
  if (clientDist === undefined && inspected.helmxField) {
    if (options.validateHelmxFallback) validateHelmxManifestObject(inspected);
    clientDist = readStrictStringFrom(inspected, inspected.helmxField, 'package.json helmx', 'clientDist');
  }
  if (clientDist !== undefined) {
    const resolvedDist = resolve(inspected.dirAbs, clientDist);
    assertContained(inspected, clientDist, resolvedDist, 'clientDist', options.containment);
    return resolvedDist;
  }
  return probeContainedPluginEntry(inspected, PREBUILT_CLIENT_DIR_NAME, PREBUILT_CLIENT_DIR_NAME, { ...options, inspectErrorCode: 'prebuilt_client_invalid', inspectErrorStatus: 400 })?.absPath;
}

export function resolvePluginClientBuildPlan(
  pluginDir: string,
  options: {
    readonly outDir?: string;
    readonly validateOutDir?: (plan: Omit<ResolvedPluginClientBuildPlan, 'npmRoots'>) => void;
  } = {},
): ResolvedPluginClientBuildPlan {
  const dirAbs = resolve(pluginDir);
  const dirReal = nativeRealpathSync(dirAbs);
  const containment: PluginContainmentErrorOptions = { subjectPrefix: 'plugin', accessErrorCode: 'read_failed', dirDetailKey: 'pluginDir' };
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
  if (manifest.pluginJson || manifest.helmxField) requirePluginSdk(manifest);
  const rawId = manifest.pluginJson?.['id'] ?? manifest.helmxField?.['id'] ?? manifest.packageJson?.['name'];
  const pluginId = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : basename(dirAbs);

  const manifestClientRoot = readManifestStringField(manifest, 'clientRoot', 'lenient');
  let clientRoot: string;
  if (manifestClientRoot) {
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

  let outDir = options.outDir;
  if (outDir === undefined) {
    const manifestDist = readManifestStringField(manifest, 'clientDist', 'lenient');
    const rawDist = manifestDist || PREBUILT_CLIENT_DIR_NAME;
    outDir = resolve(dirAbs, rawDist);
    assertContained(manifest, rawDist, outDir, manifestDist ? 'clientDist' : PREBUILT_CLIENT_DIR_NAME, containment);
  }

  options.validateOutDir?.({ pluginId, dirReal, clientRoot, outDir });
  const clientDeps = readManifestClientDependencies(manifest, 'cli-trim');
  return { pluginId, dirReal, clientRoot, outDir, npmRoots: clientDeps.length ? [{ specifiers: clientDeps, packageRoot: dirAbs }] : [] };
}

export function readManifestMeta(dirPath: string, fileName: 'plugin.json' | 'package.json' = 'plugin.json'): Record<string, unknown> {
  try {
    const dirAbs = resolve(dirPath);
    return readOptionalManifestJson({ dirLabel: dirPath, dirAbs, dirReal: nativeRealpathOrFallback(dirAbs) }, fileName, DEFAULT_READ_POLICY).obj ?? {};
  } catch {
    return {};
  }
}
