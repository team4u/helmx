/**
 * PluginHost manifest, doctor & host-port boundary tests: getManifest/listManifests projections,
 * doctorPluginDir dry-run validation & Proxy guards, ctx.host.invokeAction visibility, execEnv, and prepareAction.
 */
import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HelmxError, type PluginManifestProjection } from '@helmx/protocol'
import {
  PluginHost,
  actionToolAlias,
  type PluginConfigStore,
  type PluginHostBackend,
} from '../src/plugins/index.js'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import type { PluginBuildProvider } from '@helmx/protocol'
import {
  MemoryConfigStore,
  MemoryDocStore,
  assertRejectsCode,
  cleanupDir,
  doctorPluginDir,
  makeTempDir,
} from './helpers.js'
import { createPluginHostFixture, makeHostApi as createPluginHostApi, throwsCode } from './helpers/plugins-fixture.js'

let dataDir: string
let docs: MemoryDocStore
let events: string[]
let eventPayloads: Array<{ type: string; payload: unknown }>

function makeHostApi(ev: string[] = []): PluginHostBackend {
  return createPluginHostApi(ev, eventPayloads)
}

function makeHost(config?: PluginConfigStore, extra?: { buildProvider?: PluginBuildProvider }): PluginHost {
  return createPluginHostFixture({ dataDir, docs, events, eventPayloads, config, buildProvider: extra?.buildProvider })
}

beforeEach(async () => {
  dataDir = await makeTempDir('helmx-plugins-test-')
  docs = new MemoryDocStore()
  events = []
  eventPayloads = []
}, { timeout: 60_000 })

afterEach(async () => {
  await cleanupDir(dataDir)
}, { timeout: 60_000 })

test('ctx.host.execEnv: real invoke backend(required port)+ in-flight task protect (withTask) block stop disable', { timeout: 60_000 }, async () => {
  let finishExec!: (res: { ok: boolean; exitCode: number; output: string; timedOut: boolean }) => void;
  const execPromise = new Promise<{ ok: boolean; exitCode: number; output: string; timedOut: boolean }>((resolve) => {
    finishExec = resolve;
  });

  const backend: PluginHostBackend = {
    ...makeHostApi(events),
    execEnv: async () => {
      return execPromise;
    },
  };
  const host = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: backend, docs });

  let actionPromise!: Promise<unknown>;
  await host.register({
    id: 'p:exec-live',
    definePlugin: (ctx) => {
      ctx.action({
        id: 'run-cmd',
        description: 'run',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        async handler() {
          const res = await ctx.host.execEnv({ command: 'long-job' });
          return { out: res.output };
        },
      });
    },
  });

  // start action, card in execEnv in
  actionPromise = host.invokeAction('p:exec-live', 'run-cmd', {});
  await new Promise((r) => setTimeout(r, 20));

  // now in-flight has host.execEnv and action:p:exec-live.run-cmd,disable must by 409 reject
  await assertRejectsCode(() => host.disable('p:exec-live'), 'plugin_has_live_tasks', 409);

  // let through execEnv
  finishExec({ ok: true, exitCode: 0, output: 'finished', timedOut: false });
  const actionRes = (await actionPromise) as { out: string };
  assert.equal(actionRes.out, 'finished');

  // in-flight task empty after, can succeeded disable
  await host.disable('p:exec-live');
  assert.equal(host.list().find((p) => p.id === 'p:exec-live')!.enabled, false);
});

test('ctx.action idempotent: register phase validate and manifest reverse reflect', { timeout: 60_000 }, async () => {
  const host = makeHost();
  // must be boolean
  await assert.rejects(
    host.register({
      id: 'p:bad-idempotent',
      definePlugin: (ctx) => {
        ctx.action({
          id: 'act',
          description: 'x',
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object' },
          idempotent: 'yes' as never,
          handler: () => ({}),
        });
      },
    }),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError);
      assert.equal(err.code, 'validation_error');
      return true;
    },
  );

  await host.register({
    id: 'p:good-idempotent',
    definePlugin: (ctx) => {
      ctx.action({
        id: 'read-act',
        description: 'x',
        idempotent: true,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        handler: () => ({}),
      });
      ctx.action({
        id: 'write-act',
        description: 'x',
        idempotent: false,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        handler: () => ({}),
      });
    },
  });

  const manifests = host.listActions();
  const readM = manifests.find((m) => m.id === 'read-act');
  const writeM = manifests.find((m) => m.id === 'write-act');
  assert.equal(readM?.idempotent, true);
  assert.equal(writeM?.idempotent, false);
});

test('prepareAction:Pre-flight pre- validate state,scope and inputSchema and return idempotent', { timeout: 60_000 }, async () => {
  const host = makeHost();
  await host.register({
    id: 'p:prep',
    definePlugin: (ctx) => {
      ctx.action({
        id: 'safe-read',
        description: 'x',
        idempotent: true,
        inputSchema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
          additionalProperties: false,
        },
        outputSchema: { type: 'object' },
        handler: () => ({}),
      });
    },
  });

  // 1) validate via, return define end idempotent: true
  const prepOk = host.prepareAction('p:prep', 'safe-read', { name: 'helmx' });
  assert.equal(prepOk.idempotent, true);

  // 2) unknown action -> 404
  throwsCode(() => host.prepareAction('p:prep', 'non-existent', {}), 'unknown_action');

  // 3) inputSchema validation failed -> 400 validation_error
  throwsCode(() => host.prepareAction('p:prep', 'safe-read', { name: 123 }), 'validation_error');

  // 4) plugin not enabled -> 409 plugin_disabled
  await host.disable('p:prep');
  throwsCode(() => host.prepareAction('p:prep', 'safe-read', { name: 'helmx' }), 'plugin_disabled');
});

test('PluginHost.getManifest / listManifests: stably sorted read-only projection without provider execution or secret/private leaks', { timeout: 60_000 }, async (t) => {
  const testDataDir = await makeTempDir('helmx-manifest-host-');
  t.after(() => cleanupDir(testDataDir), { timeout: 60_000 });
  const clientRoot = join(testDataDir, 'client-src');
  mkdirSync(join(clientRoot, 'panels'), { recursive: true });
  writeFileSync(join(clientRoot, 'index.tsx'), 'export function MainView() { return "ok"; }\n');
  writeFileSync(join(clientRoot, 'panels', 'Side.tsx'), 'export function SideView() { return "side"; }\n');

  const cfgStore = new MemoryConfigStore();
  cfgStore.set('z:full', { apiKey: 'LIVE_SECRET_XYZ', endpoint: 'https://runtime.internal' });
  const localEvents: string[] = [];
  const baseBackend = makeHostApi(localEvents);

  let providerCallbackCalls = 0;
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir: testDataDir,
    host: {
      ...baseBackend,
      redact: (text) => text.replaceAll('TOP_SECRET_MARKER', '[HOST_REDACTED]'),
    },
    docs: new MemoryDocStore(),
    config: cfgStore,
    providers: {
      register: async () => async () => {},
    },
    redactText: (text) => text.replaceAll('PLUGIN_SECRET_MARKER', '[REDACTED]'),
  });
  t.after(() => host.dispose(), { timeout: 60_000 });

  await host.register({
    id: 'a:dep',
    name: 'Dep Plugin',
    definePlugin: () => {},
  });

  await host.register({
    id: 'z:full',
    name: { en: 'Full Plugin', 'zh-CN': '全量插件' },
    description: 'Contains TOP_SECRET_MARKER and PLUGIN_SECRET_MARKER',
    icon: 'layers',
    version: '2.0.0',
    dependencies: ['a:dep'],
    clientRoot,
    definePlugin: (ctx) => {
      ctx.configSchema({
        endpoint: { type: 'string', default: 'https://default.example', label: 'Endpoint' },
        apiKey: { type: 'string', secret: true, required: true, default: 'hardcoded-secret-default' },
      });
      // Register in deliberately non-sorted order to verify deterministic sorting.
      ctx.hook.onTurnSettled(() => {});
      ctx.hook.onInput(() => {});
      ctx.hook.onBeforeTurn(() => {});

      ctx.action({
        id: 'zeta',
        description: 'Zeta action',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        idempotent: true,
        handler: () => ({ ok: true }),
      });
      ctx.action({
        id: 'alpha',
        description: 'Alpha exposed action',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        exposeAsTool: true,
        presentationMetaSchema: { type: 'object', properties: { badge: { type: 'string' } }, additionalProperties: false },
        projectPresentationMeta: () => ({ badge: 'alpha' }),
        scope: { profileIds: ['assistant'] },
        handler: () => ({ ok: true }),
      });

      ctx.tool({
        name: 'zebra_tool',
        description: 'Direct tool',
        inputSchema: { type: 'object' },
        structuredOutputSchema: { type: 'object' },
        presentationMetaSchema: { type: 'object', properties: { count: { type: 'integer' } }, additionalProperties: false },
        replay: 'safe',
        scope: { tags: ['ops'] },
        execute: () => ({ ok: true }),
      });

      ctx.ui.workbenchPanel({
        id: 'panel-b',
        label: 'Panel B',
        client: { module: 'panels/Side.tsx', export: 'SideView' },
      });
      ctx.ui.screen({
        id: 'main',
        label: 'Main',
        client: { module: 'index.tsx', export: 'MainView' },
      });

      ctx.route({ method: 'POST', path: '/items', handler: () => new Response('ok') });
      ctx.route({ method: 'GET', path: '/health', public: true, handler: () => new Response('ok') });

      ctx.doc('private_state', { secret: 'never-projected' });
      ctx.doc('public_board', { count: 7 }, { public: true });
      ctx.sessionDoc('live_stream', { n: 0 }, { public: true, durable: false });
      ctx.sessionDoc('private_sess', { n: 1 }, { public: false, durable: false });

      ctx.service({ id: 'svc-z', start: () => {}, stop: () => {} });
      ctx.service({ id: 'svc-a', start: () => {}, stop: () => {} });

      ctx.provider({
        id: 'prov-b',
        name: 'Provider B',
        auth: {
          apiKey: {
            name: 'prov-b key',
            resolve: async () => {
              providerCallbackCalls += 1;
              return undefined;
            },
          },
        },
        getModels: () => {
          providerCallbackCalls += 1;
          return [];
        },
        stream: () => {
          providerCallbackCalls += 1;
          throw new Error('should never execute stream');
        },
        streamSimple: () => {
          providerCallbackCalls += 1;
          throw new Error('should never execute streamSimple');
        },
      });
    },
  });

  // Fail-isolated external plugin to inspect failed projection state.
  await host.register(
    {
      id: 'm:broken',
      name: 'Broken Plugin',
      definePlugin: () => {
        throw new HelmxError('boom_define', 'broken TOP_SECRET_MARKER', 500, { extra: undefined, nested: 'x' });
      },
    },
    { isolateFailure: true },
  );

  const manifests = host.listManifests();
  assert.deepEqual(manifests.map((m) => m.id), ['a:dep', 'm:broken', 'z:full']);

  const full: PluginManifestProjection = host.getManifest('z:full');
  assert.equal(full.status, 'active');
  assert.equal(full.enabled, true);
  assert.equal(full.description, 'Contains [HOST_REDACTED] and [REDACTED]');
  assert.deepEqual(full.dependencies, ['a:dep']);
  // Canonical PLUGIN_HOOK_NAMES order regardless of registration order
  assert.deepEqual(full.hooks, ['input', 'before_turn', 'turn_settled']);
  assert.deepEqual(full.actions.map((a) => a.id), ['alpha', 'zeta']);
  assert.equal(full.actions[0]!.toolName, actionToolAlias('z:full', 'alpha'));
  assert.equal(full.actions[1]!.toolName, undefined);
  assert.deepEqual(full.tools.map((tool) => tool.name), [actionToolAlias('z:full', 'alpha'), 'zebra_tool']);
  assert.deepEqual(full.tools[0]!.scope, { profileIds: ['assistant'] });
  assert.deepEqual(full.tools[0]!.structuredOutputSchema, { type: 'object' });
  assert.deepEqual(full.tools[0]!.presentationMetaSchema, {
    type: 'object',
    properties: { badge: { type: 'string' } },
    additionalProperties: false,
  });
  assert.deepEqual(full.tools[1]!.scope, { tags: ['ops'] });
  assert.deepEqual(full.tools[1]!.structuredOutputSchema, { type: 'object' });
  assert.deepEqual(full.tools[1]!.presentationMetaSchema, {
    type: 'object',
    properties: { count: { type: 'integer' } },
    additionalProperties: false,
  });
  assert.equal(full.tools[1]!.replay, 'safe');
  assert.deepEqual(full.ui.map((u) => `${u.surface}:${u.id}`), ['screen:main', 'workbench.panel:panel-b']);
  assert.deepEqual(full.routes, [
    { method: 'GET', path: '/api/plugins/z%3Afull/routes/health', public: true },
    { method: 'POST', path: '/api/plugins/z%3Afull/routes/items', public: false },
  ]);
  assert.deepEqual(full.docs, [
    { name: 'public_board', kind: 'doc', public: true, durable: true },
    { name: 'live_stream', kind: 'sessionDoc', public: true, durable: false },
  ]);
  assert.deepEqual(full.configFields, [
    { key: 'apiKey', type: 'string', secret: true, required: true },
    { key: 'endpoint', type: 'string', secret: false, required: false, label: 'Endpoint', default: 'https://default.example' },
  ]);
  assert.deepEqual(full.providers, [{ id: 'prov-b', name: 'Provider B' }]);
  assert.deepEqual(full.services, ['svc-a', 'svc-z']);
  assert.deepEqual(full.clientModules.map((c) => c.module), ['index.tsx', 'panels/Side.tsx']);
  assert.ok(full.clientModules.every((c) => typeof c.contentHash === 'string' && c.contentHash.length > 0));

  const serialized = JSON.stringify(full);
  assert.ok(!serialized.includes('LIVE_SECRET_XYZ'), 'runtime config values must never appear in manifest');
  assert.ok(!serialized.includes('https://runtime.internal'), 'runtime config values must never appear in manifest');
  assert.ok(!serialized.includes('hardcoded-secret-default'), 'secret field default must never appear in manifest');
  assert.ok(!serialized.includes('private_state'), 'private doc descriptors must never appear in manifest');
  assert.ok(!serialized.includes('private_sess'), 'private sessionDoc descriptors must never appear in manifest');
  assert.ok(!serialized.includes('never-projected'), 'doc values must never appear in manifest');
  assert.ok(!serialized.includes('TOP_SECRET_MARKER'), 'host redactor must scrub projected text');
  assert.ok(!serialized.includes('PLUGIN_SECRET_MARKER'), 'redactText must scrub projected text');
  assert.equal(providerCallbackCalls, 0, 'manifest introspection must never invoke provider callbacks');

  const broken = host.getManifest('m:broken');
  assert.equal(broken.status, 'failed');
  assert.equal(broken.enabled, false);
  assert.equal(broken.error?.code, 'boom_define');
  assert.equal(broken.error?.message, 'broken [HOST_REDACTED]');
  assert.deepEqual(broken.actions, []);

  // Disabling removes live capabilities immediately while keeping config schema (without secret defaults) & dependencies
  await host.disable('z:full');
  const disabled = host.getManifest('z:full');
  assert.equal(disabled.status, 'disabled');
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.hooks, []);
  assert.deepEqual(disabled.actions, []);
  assert.deepEqual(disabled.tools, []);
  assert.deepEqual(disabled.ui, []);
  assert.deepEqual(disabled.routes, []);
  assert.deepEqual(disabled.docs, []);
  assert.deepEqual(disabled.providers, []);
  assert.deepEqual(disabled.services, []);
  assert.deepEqual(disabled.clientModules, []);
  assert.deepEqual(disabled.dependencies, ['a:dep']);
  assert.equal(disabled.configFields.length, 2);

  throwsCode(() => host.getManifest('no:such-plugin'), 'unknown_plugin');
  await host.dispose();
  throwsCode(() => host.getManifest('a:dep'), 'plugin_host_disposed');
  throwsCode(() => host.listManifests(), 'plugin_host_disposed');
});

test('doctorPluginDir captures validated PluginManifestProjection during dry-run and rejects intra-plugin tool conflicts', { timeout: 60_000 }, async (t) => {
  const baseDir = await makeTempDir('helmx-doctor-manifest-');
  t.after(() => cleanupDir(baseDir), { timeout: 60_000 });
  const buildProvider = createPluginBuildProvider();

  // 1. Healthy plugin with capabilities -> report.manifest carries full dry-run capabilities before teardown
  const okDir = join(baseDir, 'healthy-ext');
  mkdirSync(join(okDir, 'client'), { recursive: true });
  writeFileSync(
    join(okDir, 'plugin.json'),
    JSON.stringify({ id: 'ext-doc-manifest', name: 'Healthy Ext', main: 'index.ts', clientRoot: './client' }),
  );
  writeFileSync(join(okDir, 'client', 'index.tsx'), 'export function MainScreen() { return "hi"; }\n');
  writeFileSync(
    join(okDir, 'index.ts'),
    `export default {
  id: 'ext-doc-manifest',
  name: 'Healthy Ext',
  definePlugin(ctx: any) {
    ctx.configSchema({ token: { type: 'string', secret: true, default: 'leak-nope' } });
    ctx.action({
      id: 'ping',
      description: 'Ping',
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      exposeAsTool: true,
      handler: () => ({ ok: true }),
    });
    ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: 'MainScreen' } });
    ctx.route({ method: 'GET', path: '/status', handler: () => new Response('ok') });
    ctx.doc('priv', { secret: 1 });
    ctx.doc('pub', { count: 1 }, { public: true });
  },
};\n`,
  );

  const okReport = await doctorPluginDir(okDir, { buildProvider });
  assert.equal(okReport.ok, true);
  assert.ok(okReport.manifest, 'doctor report should carry manifest when register succeeds');
  assert.equal(okReport.manifest.id, 'ext-doc-manifest');
  assert.deepEqual(okReport.manifest.actions.map((a) => a.id), ['ping']);
  assert.deepEqual(okReport.manifest.tools.map((tool) => tool.sourceKind), ['action']);
  assert.deepEqual(okReport.manifest.ui.map((u) => u.id), ['main']);
  assert.deepEqual(okReport.manifest.docs, [{ name: 'pub', kind: 'doc', public: true, durable: true }]);
  assert.deepEqual(okReport.manifest.configFields, [{ key: 'token', type: 'string', secret: true, required: false }]);
  assert.deepEqual(okReport.manifest.clientModules, [{ module: 'index.tsx' }]);
  assert.equal('default' in okReport.manifest.configFields[0]!, false);

  // 2. Intra-plugin tool collision between ctx.tool and exposeAsTool alias fails in register stage without manifest
  const collideAlias = actionToolAlias('ext-doc-collide', 'ping');
  const collideDir = join(baseDir, 'collide-ext');
  mkdirSync(collideDir, { recursive: true });
  writeFileSync(
    join(collideDir, 'plugin.json'),
    JSON.stringify({ id: 'ext-doc-collide', main: 'index.ts' }),
  );
  writeFileSync(
    join(collideDir, 'index.ts'),
    `export default {
  id: 'ext-doc-collide',
  definePlugin(ctx: any) {
    ctx.action({
      id: 'ping',
      description: 'Ping',
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      exposeAsTool: true,
      handler: () => ({ ok: true }),
    });
    ctx.tool({
      name: ${JSON.stringify(collideAlias)},
      description: 'Colliding tool',
      inputSchema: { type: 'object' },
      execute: () => ({ ok: true }),
    });
  },
};\n`,
  );
  const badReport = await doctorPluginDir(collideDir, { buildProvider });
  assert.equal(badReport.ok, false);
  const regCheck = badReport.checks.find((c) => c.id === 'register');
  assert.equal(regCheck?.error?.code, 'duplicate_tool_name');
  assert.equal(badReport.manifest, undefined, 'failed register must not emit partial manifest');
});

test('PluginHost: ctx.host.invokeAction stamps unforgeable callerPluginId and enforces action visibility', { timeout: 60_000 }, async () => {
  const host = makeHost();
  try {
    await host.register({
      id: 'sec:provider',
      definePlugin(ctx) {
        ctx.action({
          id: 'internal_op',
          description: 'Plugin-internal operation',
          visibility: 'internal',
          inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
          outputSchema: {
            type: 'object',
            properties: { caller: { type: 'string' }, tag: { type: 'string' } },
            required: ['caller', 'tag'],
          },
          handler(input: { tag: string }, actionCtx) {
            if (!actionCtx.callerPluginId) {
              throw new HelmxError('missing_caller', 'callerPluginId missing', 500);
            }
            return { caller: actionCtx.callerPluginId, tag: input.tag };
          },
        });
        ctx.action({
          id: 'ui_op',
          description: 'UI-facing operation',
          visibility: 'ui',
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object', properties: { caller: { type: ['string', 'null'] } }, required: ['caller'] },
          handler(_input, actionCtx) {
            return { caller: actionCtx.callerPluginId ?? null };
          },
        });
      },
    });

    await host.register({
      id: 'sec:consumer',
      definePlugin(ctx) {
        ctx.action({
          id: 'delegate_internal',
          description: 'Delegates to sec:provider.internal_op via ctx.host.invokeAction',
          inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
          outputSchema: {
            type: 'object',
            properties: { caller: { type: 'string' }, tag: { type: 'string' } },
            required: ['caller', 'tag'],
          },
          async handler(input: { tag: string }) {
            // Even attempting to forge callerPluginId in context is ignored by PluginHost
            return (await ctx.host.invokeAction('sec:provider', 'internal_op', input, {
              callerPluginId: 'evil:spoof',
            } as never)) as { caller: string; tag: string };
          },
        });
      },
    });

    // Manifest projection carries visibility
    const manifest = host.getManifest('sec:provider');
    assert.equal(manifest.actions.find((a) => a.id === 'internal_op')?.visibility, 'internal');
    assert.equal(manifest.actions.find((a) => a.id === 'ui_op')?.visibility, 'ui');

    // Direct host.invokeAction (defaults to surface: 'http') rejects internal even with spoofed context
    await assertRejectsCode(
      () =>
        host.invokeAction(
          'sec:provider',
          'internal_op',
          { tag: 'direct' },
          { callerPluginId: 'sec:consumer' } as never,
        ),
      'action_visibility_forbidden',
    );
    await assertRejectsCode(
      () => host.invokeAction('sec:provider', 'internal_op', { tag: 'ra' }, {}, { surface: 'run_action' }),
      'action_visibility_forbidden',
    );

    // Real plugin-to-plugin invocation via ctx.host.invokeAction succeeds and stamps genuine callerPluginId
    const delegated = (await host.invokeAction('sec:consumer', 'delegate_internal', { tag: 'ok' })) as {
      caller: string;
      tag: string;
    };
    assert.deepEqual(delegated, { caller: 'sec:consumer', tag: 'ok' });

    // UI action allowed on HTTP (callerPluginId=null), rejected on run_action
    assert.deepEqual(await host.invokeAction('sec:provider', 'ui_op', {}), { caller: null });
    await assertRejectsCode(
      () => host.invokeAction('sec:provider', 'ui_op', {}, {}, { surface: 'run_action' }),
      'action_visibility_forbidden',
    );
  } finally {
    await host.dispose();
  }
});

test('doctorPluginDir rejects arbitrary top-level ctx.host.* and nested sub-port calls via Proxy with 501 unsupported', { timeout: 60_000 }, async (t) => {
  const baseDir = await makeTempDir('helmx-doctor-proxy-');
  t.after(() => cleanupDir(baseDir), { timeout: 60_000 });
  const buildProvider = createPluginBuildProvider();

  for (const [slug, callExpr] of [
    ['direct-host', 'ctx.host.createConversation({})'],
    ['nested-profiles', 'ctx.host.profiles.list()'],
    ['nested-secrets', 'ctx.host.secrets.get("k")'],
  ] as const) {
    const dir = join(baseDir, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ id: `ext-proxy-${slug}`, main: 'index.ts' }));
    writeFileSync(
      join(dir, 'index.ts'),
      `export default {\n  id: 'ext-proxy-${slug}',\n  async definePlugin(ctx: any) {\n    await ${callExpr};\n  },\n};\n`,
    );
    const report = await doctorPluginDir(dir, { buildProvider });
    assert.equal(report.ok, false, `${slug} should fail doctor`);
    const reg = report.checks.find((c) => c.id === 'register');
    assert.equal(reg?.error?.code, 'unsupported', `${slug} should fail with 501 unsupported`);
  }
});

test('doctorPluginDir supports durable/transient ctx.sessionDoc and top-level ctx.host.onEvent while still rejecting runtime conversation reads', { timeout: 60_000 }, async (t) => {
  const baseDir = await makeTempDir('helmx-doctor-parity-');
  t.after(() => cleanupDir(baseDir), { timeout: 60_000 });
  const buildProvider = createPluginBuildProvider();

  // 1. External plugin declaring durable + transient sessionDocs and top-level host.onEvent passes doctor cleanly
  const okDir = join(baseDir, 'parity-ok');
  mkdirSync(okDir, { recursive: true });
  writeFileSync(join(okDir, 'plugin.json'), JSON.stringify({ id: 'ext-parity-ok', main: 'index.ts' }));
  writeFileSync(
    join(okDir, 'index.ts'),
    `export default {
  id: 'ext-parity-ok',
  definePlugin(ctx: any) {
    ctx.sessionDoc('runs', { items: [] }, { public: true });
    ctx.sessionDoc('live', { status: 'idle' }, { public: true, durable: false });
    ctx.host.onEvent('conversation.deleted', () => {});
  },
};\n`,
  );
  const okReport = await doctorPluginDir(okDir, { buildProvider });
  assert.equal(okReport.ok, true, `expected doctor ok, got checks: ${JSON.stringify(okReport.checks)}`);
  assert.ok(okReport.manifest, 'doctor must produce manifest projection');
  assert.deepEqual(okReport.manifest.docs, [
    { name: 'live', kind: 'sessionDoc', public: true, durable: false },
    { name: 'runs', kind: 'sessionDoc', public: true, durable: true },
  ]);

  // 2. Top-level sessionDoc tuple read still fails honestly with 501 unsupported (never fabricates conversations)
  const badDir = join(baseDir, 'parity-runtime-read');
  mkdirSync(badDir, { recursive: true });
  writeFileSync(join(badDir, 'plugin.json'), JSON.stringify({ id: 'ext-parity-bad', main: 'index.ts' }));
  writeFileSync(
    join(badDir, 'index.ts'),
    `export default {
  id: 'ext-parity-bad',
  definePlugin(ctx: any) {
    const runs = ctx.sessionDoc('runs', { items: [] }, { public: true });
    runs.get(1);
  },
};\n`,
  );
  const badReport = await doctorPluginDir(badDir, { buildProvider });
  assert.equal(badReport.ok, false);
  const regCheck = badReport.checks.find((c) => c.id === 'register');
  assert.equal(regCheck?.error?.code, 'unsupported');
});
