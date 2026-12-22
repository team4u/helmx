/**
 * Static 4-stage doctor diagnostics for external plugin directories:
 * 1. Manifest & entry resolution; 2. Isolated backend import; 3. Dry-run registration;
 * 4. Client module compilation/prebuilt verification, export check, and UI/CSS hygiene scan.
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HelmxError,
  UI_CLIENT_REF_FIELDS,
  clientNpmRootsOf,
  type PluginBuildProvider,
  type PluginDefinition,
  type PluginDoctorCheck,
  type PluginDoctorHostFactory,
  type PluginDoctorReport,
  type PluginManifestProjection,
  type PluginSummary,
} from '@helmx/protocol';
import { nextPluginGeneration, readPrebuiltClientBundle, registerPluginTsRoot, verifyPrebuiltClientDir } from '@helmx/env-io';
import { describeError } from './client-paths.js';
import { importPluginDefinition, normalizeDefinition, resolvePluginEntry } from './external-loader.js';
import { scanPluginClientDirUiHygiene } from './plugin-ui-hygiene.js';

export interface PluginDoctorOptions {
  buildProvider?: PluginBuildProvider;
  createDoctorHost: PluginDoctorHostFactory;
}

const toErrorInfo = (err: unknown) =>
  err instanceof HelmxError
    ? { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) }
    : { code: 'doctor_check_failed', message: describeError(err) };

async function withDoctorScratch<T>(fn: (scratch: string) => Promise<T>): Promise<T> {
  const scratch = mkdtempSync(join(tmpdir(), 'helmx-doctor-'));
  try {
    return await fn(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function verifyClientExports(
  pluginId: string,
  refs: ReadonlyArray<{ module: string; export: string }>,
  loadExports: (moduleRef: string) => Promise<ReadonlyArray<string>> | ReadonlyArray<string>,
): Promise<void> {
  const seen = new Set<string>();
  for (const ref of refs) {
    const key = `${ref.module}#${ref.export}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const exports = await loadExports(ref.module);
    if (!exports.includes(ref.export)) {
      throw new HelmxError(
        'invalid_client_export',
        `Plugin ${pluginId} client reference ${ref.module}#${ref.export} is dangling: module exports [${exports.join(', ') || 'none'}]`,
        422,
        { pluginId, module: ref.module, export: ref.export, exports: [...exports] },
      );
    }
  }
}

function assertClientDirUiHygiene(pluginId: string, pluginDir: string, clientRoot: string | undefined): void {
  if (!clientRoot) return;
  const violations = scanPluginClientDirUiHygiene(pluginDir, clientRoot);
  if (!violations.length) return;
  throw new HelmxError(
    'plugin_client_ui_hygiene_failed',
    `Plugin ${pluginId} client UI hygiene failed (${violations.length} violation(s)): ${violations.map((v) => `${v.file}:${v.line}:${v.rule} (${v.message})`).join('; ')}`,
    422,
    { pluginId, violations: violations.map((v) => ({ ...v, location: `${v.file}:${v.line}:${v.rule}` })) },
  );
}

export async function doctorPluginDir(dir: string, options: PluginDoctorOptions): Promise<PluginDoctorReport> {
  let releaseTsRoot: (() => void) | undefined;
  try {
    if (statSync(dir).isDirectory()) releaseTsRoot = registerPluginTsRoot(dir, { transform: options.buildProvider?.transformBackendTs });
  } catch {
    // Surfaced as structured checks during entry inspection below.
  }
  try {
    const checks: PluginDoctorCheck[] = [];
    const buildReport = (pluginId?: string, summary?: PluginSummary, screens?: string[], manifest?: PluginManifestProjection): PluginDoctorReport => ({
      dir,
      ...(pluginId !== undefined ? { pluginId } : {}),
      ok: checks.every((c) => c.error === undefined),
      checks,
      ...(summary !== undefined ? { summary } : {}),
      ...(screens !== undefined ? { screens: [...screens] } : {}),
      ...(manifest !== undefined ? { manifest } : {}),
    });
    const push = async (id: string, label: string, run: () => void | Promise<void>): Promise<boolean> => {
      try {
        await run();
        checks.push({ id, label });
        return true;
      } catch (err) {
        checks.push({ id, label, error: toErrorInfo(err) });
        return false;
      }
    };

    let entryPath: string | undefined;
    if (!(await push('manifest', 'manifest and entry resolution', async () => { entryPath = await resolvePluginEntry(dir); })) || !entryPath) {
      return buildReport();
    }

    let def: PluginDefinition | undefined;
    if (!(await push('backend', 'backend module isolated import', async () => { def = normalizeDefinition(await importPluginDefinition(dir, entryPath!, { generation: nextPluginGeneration(dir) }), dir); })) || !def) {
      return buildReport();
    }
    const resolvedDef = def;

    const clientRefs: Array<{ module: string; export: string }> = [];
    const screenIds: string[] = [];
    let summary: PluginSummary | undefined;
    let manifest: PluginManifestProjection | undefined;
    const wrappedDef: PluginDefinition = {
      ...resolvedDef,
      async definePlugin(ctx) {
        const uiProxy = new Proxy(ctx.ui, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) => {
              const spec = args[0] as Record<string, unknown> | undefined;
              for (const field of UI_CLIENT_REF_FIELDS) {
                const ref = spec?.[field] as { module?: unknown; export?: unknown } | undefined;
                if (typeof ref?.module === 'string' && typeof ref.export === 'string') {
                  clientRefs.push({ module: ref.module, export: ref.export });
                }
              }
              if (prop === 'screen' && typeof spec?.id === 'string') screenIds.push(spec.id);
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          },
        }) as typeof ctx.ui;
        return resolvedDef.definePlugin({ ...ctx, ui: uiProxy });
      },
    };

    const registerOk = await withDoctorScratch((scratch) =>
      push('register', 'real registration dry-run', async () => {
        const host = options.createDoctorHost(scratch);
        try {
          await host.register(wrappedDef, { enabled: false, onManifestProjected: (p) => { manifest = p; } });
          summary = host.list().find((s) => s.id === resolvedDef.id);
          if (!summary) {
            throw new HelmxError('invalid_plugin_definition', `Plugin ${resolvedDef.id} not found in host summary after registration (inconsistent doctor state)`, 500, {
              dir,
              pluginId: resolvedDef.id,
            });
          }
        } finally {
          await host.dispose().catch(() => {});
        }
      }),
    );
    if (!registerOk) return buildReport(resolvedDef.id);

    await withDoctorScratch((scratch) =>
      push('client', 'frontend module compilation and export validation', async () => {
        if (resolvedDef.prebuiltClientDir !== undefined) {
          verifyPrebuiltClientDir(resolvedDef.prebuiltClientDir, resolvedDef.id);
          await verifyClientExports(resolvedDef.id, clientRefs, (m) => readPrebuiltClientBundle(resolvedDef.prebuiltClientDir!, m, undefined, resolvedDef.id).exports);
          return assertClientDirUiHygiene(resolvedDef.id, dir, resolvedDef.clientRoot);
        }
        if (clientRefs.length > 0 && !options.buildProvider) {
          throw new HelmxError('unsupported_client_build', 'Plugin declared client module references, but host has no buildProvider wired to compile client modules', 501, { dir });
        }
        const clientRoot = resolvedDef.clientRoot;
        if (!options.buildProvider) return assertClientDirUiHygiene(resolvedDef.id, dir, clientRoot);
        if (!clientRoot) {
          if (clientRefs.length > 0) {
            throw new HelmxError('invalid_plugin_definition', `Plugin ${resolvedDef.id} declared client references without a resolved clientRoot`, 400, { pluginId: resolvedDef.id, dir });
          }
          return;
        }
        const npmRoots = clientNpmRootsOf(resolvedDef.npmDependencies);
        await verifyClientExports(resolvedDef.id, clientRefs, async (moduleRef) =>
          (await options.buildProvider!.compileClientModule({ pluginId: resolvedDef.id, clientRoot, moduleRef, cacheDir: scratch, npmRoots })).exports,
        );
        assertClientDirUiHygiene(resolvedDef.id, dir, clientRoot);
      }),
    );

    return buildReport(resolvedDef.id, summary, screenIds, manifest);
  } finally {
    releaseTsRoot?.();
  }
}
