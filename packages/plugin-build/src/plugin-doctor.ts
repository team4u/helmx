/**
 * Static doctor diagnostics for external plugin directories: executes real load + real registration
 * checks rather than a separate approximate validator. Part of `@helmx/plugin-build`; the
 * registration dry-run runs on a disposable host supplied by the caller (`createDoctorHost`: the
 * kernel `PluginHost` dry-run factory), so this module never imports `@helmx/kernel`.
 *
 * Pipeline:
 * 1. Manifest & entry resolution (`resolvePluginEntry`);
 * 2. Backend isolation import (`importPluginDefinition`);
 * 3. Temporary host dry-run registration (`definePlugin` checks with a typed `doctorBackend` whose
 *    runtime ports throw 501 explicitly, capturing manifest projection via explicit callback);
 * 4. Client module compilation & export check for all captured `ctx.ui.*` client refs.
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  HelmxError,
  clientNpmRootsOf,
  type PluginBuildProvider,
  type PluginDefinition,
  type PluginDoctorCheck,
  type PluginDoctorHostFactory,
  type PluginDoctorReport,
  type PluginManifestProjection,
  type PluginSummary,
} from '@helmx/protocol';
import { nextPluginGeneration, registerPluginTsRoot } from '@helmx/env-io';
import { readPrebuiltClientBundle, verifyPrebuiltClientDir } from '@helmx/env-io';
import {
  importPluginDefinition,
  normalizeDefinition,
  resolvePluginEntry,
} from './external-loader.js';
import { scanPluginClientDirUiHygiene } from './plugin-ui-hygiene.js';

/** Options of `doctorPluginDir`: the optional build port and the required dry-run host factory. */
export interface PluginDoctorOptions {
  /** Client compiler / backend TS transpiler; TS or client-compiling plugins reject explicitly when unwired. */
  buildProvider?: PluginBuildProvider;
  /**
   * Disposable dry-run host factory (kernel `PluginHost` based). Required: a real registration
   * check is the doctor's third stage, never an approximate static validator.
   */
  createDoctorHost: PluginDoctorHostFactory;
}

/** Normalizes a thrown error into a serializable doctor diagnostic object. */
function toErrorInfo(err: unknown): { code: string; message: string; details?: unknown } {
  if (err instanceof HelmxError) {
    return {
      code: err.code,
      message: err.message,
      ...(err.details !== undefined ? { details: err.details } : {}),
    };
  }
  return {
    code: 'doctor_check_failed',
    message: err instanceof Error ? err.message : String(err),
  };
}

/**
 * Runs static diagnostics on an external plugin directory (real load + registration + client compile).
 * Only rejects if the doctor harness itself fails (e.g., temp directory creation); plugin defects are
 * returned inside `checks`.
 */
export async function doctorPluginDir(dir: string, options: PluginDoctorOptions): Promise<PluginDoctorReport> {
  let releaseTsRoot: (() => void) | undefined;
  try {
    if (statSync(dir).isDirectory()) {
      releaseTsRoot = registerPluginTsRoot(dir, {
        transform: options.buildProvider?.transformBackendTs,
      });
    }
  } catch {
    // Directory readability issues are surfaced as structured checks during entry inspection below.
  }
  try {
    return await doctorPluginDirInternal(dir, options);
  } finally {
    releaseTsRoot?.();
  }
}

async function doctorPluginDirInternal(
  dir: string,
  options: PluginDoctorOptions,
): Promise<PluginDoctorReport> {
  const createHost = options.createDoctorHost;
  const checks: PluginDoctorCheck[] = [];
  const push = (id: string, label: string, run: () => void | Promise<void>): Promise<boolean> =>
    (async () => {
      try {
        await run();
        checks.push({ id, label });
        return true;
      } catch (err) {
        checks.push({ id, label, error: toErrorInfo(err) });
        return false;
      }
    })();

  let entryPath: string | undefined;
  const entryOk = await push('manifest', 'manifest and entry resolution', async () => {
    entryPath = await resolvePluginEntry(dir);
  });
  const resolvedEntryPath = entryPath;
  if (!entryOk || resolvedEntryPath === undefined) return report(dir, undefined, checks, undefined);

  let definition: PluginDefinition | undefined;
  const backendOk = await push('backend', 'backend module isolated import', async () => {
    const generation = nextPluginGeneration(dir);
    definition = normalizeDefinition(await importPluginDefinition(dir, resolvedEntryPath, { generation }), dir);
  });
  const resolvedDef = definition;
  if (!backendOk || resolvedDef === undefined) return report(dir, undefined, checks, undefined);

  const clientRefs: Array<{ module: string; export: string }> = [];
  const screenIds: string[] = [];
  let summary: PluginSummary | undefined;
  let manifest: PluginManifestProjection | undefined;
  // Isolate registration and compilation checks inside a temporary scratch dir to avoid mutating host data.
  const registerOk = await withDoctorScratch(async (scratch) =>
    push('register', 'real registration dry-run', async () => {
      let host: ReturnType<PluginDoctorHostFactory> | undefined;
      const wrapped = withClientCapture(resolvedDef, clientRefs, screenIds);
      try {
        host = createHost(scratch);
        await host.register(wrapped, {
          enabled: false,
          onManifestProjected: (projected) => {
            manifest = projected;
          },
        });
        const found = host.list().find((s) => s.id === resolvedDef.id);
        if (!found) {
          throw new HelmxError(
            'invalid_plugin_definition',
            `Plugin ${resolvedDef.id} not found in host summary after registration (inconsistent doctor state)`,
            500,
            { dir, pluginId: resolvedDef.id },
          );
        }
        summary = found;
      } finally {
        await host?.dispose().catch(() => {});
      }
    }),
  );
  if (!registerOk) return report(dir, resolvedDef.id, checks, undefined);

  await withDoctorScratch(async (scratch) =>
    push('client', 'frontend module compilation and export validation', async () => {
      if (resolvedDef.prebuiltClientDir !== undefined) {
        verifyPrebuiltClientDir(resolvedDef.prebuiltClientDir, resolvedDef.id);
        const seen = new Set<string>();
        for (const ref of clientRefs) {
          const key = `${ref.module}#${ref.export}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const prebuilt = readPrebuiltClientBundle(
            resolvedDef.prebuiltClientDir,
            ref.module,
            undefined,
            resolvedDef.id,
          );
          if (!prebuilt.exports.includes(ref.export)) {
            throw new HelmxError(
              'invalid_client_export',
              `Plugin ${resolvedDef.id} client reference ${ref.module}#${ref.export} is dangling: module exports [${prebuilt.exports.join(', ') || 'none'}]`,
              422,
              { pluginId: resolvedDef.id, module: ref.module, export: ref.export, exports: prebuilt.exports },
            );
          }
        }
        assertClientDirUiHygiene(resolvedDef.id, dir, resolvedDef.clientRoot);
        return;
      }
      if (clientRefs.length > 0 && options.buildProvider === undefined) {
        throw new HelmxError(
          'unsupported_client_build',
          'Plugin declared client module references, but host has no buildProvider wired to compile client modules',
          501,
          { dir },
        );
      }
      const clientRoot = resolvedDef.clientRoot;
      if (options.buildProvider === undefined) {
        assertClientDirUiHygiene(resolvedDef.id, dir, clientRoot);
        return;
      }
      if (clientRoot === undefined) {
        if (clientRefs.length > 0) {
          throw new HelmxError(
            'invalid_plugin_definition',
            `Plugin ${resolvedDef.id} declared client references without a resolved clientRoot`,
            400,
            { pluginId: resolvedDef.id, dir },
          );
        }
        return;
      }
      const npmRoots = clientNpmRootsOf(resolvedDef.npmDependencies);
      const seen = new Set<string>();
      for (const ref of clientRefs) {
        const key = `${ref.module}#${ref.export}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const compiled = await options.buildProvider.compileClientModule({
          pluginId: resolvedDef.id,
          clientRoot,
          moduleRef: ref.module,
          cacheDir: scratch,
          npmRoots,
        });
        if (!compiled.exports.includes(ref.export)) {
          throw new HelmxError(
            'invalid_client_export',
            `Plugin ${resolvedDef.id} client reference ${ref.module}#${ref.export} is dangling: module exports [${compiled.exports.join(', ') || 'none'}]`,
            422,
            { pluginId: resolvedDef.id, module: ref.module, export: ref.export, exports: compiled.exports },
          );
        }
      }
      assertClientDirUiHygiene(resolvedDef.id, dir, clientRoot);
    }),
  );

  return report(dir, resolvedDef.id, checks, summary, screenIds, manifest);
}

/** Runs static UI/CSS hygiene checks on `clientRoot` and throws `plugin_client_ui_hygiene_failed` on violations. */
function assertClientDirUiHygiene(pluginId: string, pluginDir: string, clientRoot: string | undefined): void {
  if (clientRoot === undefined) return;
  const violations = scanPluginClientDirUiHygiene(pluginDir, clientRoot);
  if (violations.length === 0) return;
  const formatted = violations.map((v) => `${v.file}:${v.line}:${v.rule} (${v.message})`);
  throw new HelmxError(
    'plugin_client_ui_hygiene_failed',
    `Plugin ${pluginId} client UI hygiene failed (${violations.length} violation(s)): ${formatted.join('; ')}`,
    422,
    {
      pluginId,
      violations: violations.map((v) => ({
        file: v.file,
        line: v.line,
        rule: v.rule,
        message: v.message,
        location: `${v.file}:${v.line}:${v.rule}`,
      })),
    },
  );
}

function report(
  dir: string,
  pluginId: string | undefined,
  checks: PluginDoctorCheck[],
  summary: PluginSummary | undefined,
  screenIds?: string[],
  manifest?: PluginManifestProjection,
): PluginDoctorReport {
  return {
    dir,
    ...(pluginId !== undefined ? { pluginId } : {}),
    ok: checks.every((c) => c.error === undefined),
    checks,
    ...(summary !== undefined ? { summary } : {}),
    ...(screenIds !== undefined ? { screens: [...screenIds] } : {}),
    ...(manifest !== undefined ? { manifest } : {}),
  };
}

/** Captures `client` references and `ui.screen` IDs via a non-mutating proxy around `ctx.ui`. */
function withClientCapture(
  definition: PluginDefinition,
  sink: Array<{ module: string; export: string }>,
  screenIds: string[],
): PluginDefinition {
  const original = definition.definePlugin;
  return {
    ...definition,
    async definePlugin(ctx) {
      const uiProxy = new Proxy(ctx.ui, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            const spec = args[0] as { client?: { module?: unknown; export?: unknown } } | undefined;
            const client = spec?.client;
            if (
              client !== undefined &&
              typeof client === 'object' &&
              typeof (client as { module?: unknown }).module === 'string' &&
              typeof (client as { export?: unknown }).export === 'string'
            ) {
              sink.push({
                module: (client as { module: string }).module,
                export: (client as { export: string }).export,
              });
            }
            if (prop === 'screen' && spec !== undefined && typeof (spec as { id?: unknown }).id === 'string') {
              screenIds.push((spec as { id: string }).id);
            }
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      }) as typeof ctx.ui;
      return original({ ...ctx, ui: uiProxy });
    },
  };
}

/** Runs `fn` inside a temporary scratch directory and deletes it on exit. */
async function withDoctorScratch<T>(fn: (scratch: string) => Promise<T>): Promise<T> {
  const scratch = mkdtempSync(join(tmpdir(), 'helmx-doctor-'));
  try {
    return await fn(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
