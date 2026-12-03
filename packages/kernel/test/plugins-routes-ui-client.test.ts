/**
 * PluginHost routes, UI specs & client bundle cache tests: relative HTTP routes, serializable UI specs,
 * client compile epoch guards, clientHashes precompile/reload lifecycle, and HTTP client.mjs ?hash= immutable caching.
 */
import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ProcessTokenAuthority } from '../src/shared/process-token-authority.js'
import { AccountService } from '@helmx/platform'

import { createHubHandler, type KernelHttpTarget } from '../src/http/index.js'
import { HelmxError, type PluginDefinition } from '@helmx/protocol'
import { PluginHost, type PluginConfigStore } from '../src/plugins/index.js'
import type { PluginBuildProvider } from '@helmx/protocol'
import {
  MemoryDocStore,
  assertRejectsCode,
  cleanupDir,
  createPluginManagementFor,
  deferred,
  makeTempDir,
} from './helpers.js'
import { createPluginHostFixture } from './helpers/plugins-fixture.js'

let dataDir: string
let docs: MemoryDocStore
let events: string[]
let eventPayloads: Array<{ type: string; payload: unknown }>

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

test('routing declaration relative path: host prepends plugin namespace; rejects full /api prefix, dot segments, query strings, and empty segments', { timeout: 60_000 }, async () => {
  const host = makeHost();
  await host.register({
    id: 'triggers',
    definePlugin: (ctx) => {
      ctx.route({
        method: 'POST',
        path: '/hook',
        public: true,
        handler: () => new Response('ok'),
      });
    },
  });
  const routes = host.listRoutes();
  assert.equal(routes.length, 1);
  assert.equal(routes[0]!.path, '/api/plugins/triggers/routes/hook');
  assert.equal(routes[0]!.public, true);

  // smoke number plugin id via encodeURIComponent piece together prefix; parameter segment legal
  const h2 = makeHost();
  await h2.register({
    id: 'builtin:webhook',
    definePlugin: (ctx) => {
      ctx.route({ method: 'GET', path: '/cb', handler: () => new Response('ok') });
    },
  });
  assert.equal(h2.listRoutes()[0]!.path, '/api/plugins/builtin%3Awebhook/routes/cb');
  await h2.register({
    id: 'p:params',
    definePlugin: (ctx) => {
      ctx.route({ method: 'GET', path: '/webhook/:id', handler: () => new Response('ok') });
    },
  });
  assert.ok(
    h2
      .listRoutes()
      .some((r) => r.pluginId === 'p:params' && r.path === '/api/plugins/p%3Aparams/routes/webhook/:id'),
  );

  // Reject full /api prefix (contract accepts relative paths only; host owns plugin namespace prefixing)
  await assertRejectsCode(
    () =>
      host.register({
        id: 'p:evil',
        definePlugin: (ctx) => {
          ctx.route({ method: 'GET', path: '/api/conversations', handler: () => new Response('x') });
        },
      }),
    'invalid_route_path',
  );
  await assertRejectsCode(
    () =>
      host.register({
        id: 'p:evil2',
        definePlugin: (ctx) =>
          void ctx.route({ method: 'GET', path: '/api/plugins/p%3Aevil2/routes/x', handler: () => new Response('x') }),
      }),
    'invalid_route_path',
  );
  // point segment / encode point segment / query string / fragment / empty segment / tail slash / only: relative path form illegal
  const rejectPath = async (suffix: string) => {
    const pluginId = `p:seg-${suffix.length}-${suffix.replaceAll(/[^A-Za-z0-9]/g, 'p')}`;
    await assertRejectsCode(
      () =>
        host.register({
          id: pluginId,
          definePlugin: (ctx) => {
            ctx.route({ method: 'GET', path: suffix, handler: () => new Response('x') });
          },
        }),
      'invalid_route_path',
    );
  };
  await rejectPath('/../x');
  await rejectPath('/%2E%2E/x');
  await rejectPath('/a?b=1');
  await rejectPath('/a#frag');
  await rejectPath('//x');
  await rejectPath('/x/');
  await rejectPath('/');
});

test('UI seven class ten function unify collect can serialization spec; cannot serialization spec reject', { timeout: 60_000 }, async () => {
  const host = makeHost();
  const uiClientRoot = join(dataDir, 'p-ui-client');
  mkdirSync(uiClientRoot, { recursive: true });
  writeFileSync(join(uiClientRoot, 'index.tsx'), 'export function Graph() { return null; }\n');
  await host.register({
    id: 'p:ui',
    clientRoot: uiClientRoot,
    definePlugin: (ctx) => {
      ctx.action({
        id: 'search',
        description: 'search items',
        idempotent: true,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        handler: () => ({ items: [] }),
      });
      ctx.ui.sidebarItem({ id: 'home', label: 'person assist', target: 'conversation:1' });
      ctx.ui.screen({ id: 'graph', label: 'recall graph', client: { module: 'index.tsx', export: 'Graph' } });
      ctx.ui.timelineRenderer({ id: 'report', kinds: ['worker.report'] });
      ctx.ui.markdownCodeBlock({ id: 'fence', languages: ['mermaid'], client: { module: 'index.tsx', export: 'Graph' } });
      ctx.ui.toolView({ id: 'term', toolNames: ['bash'] });
      ctx.ui.composerCompleter({ id: 'at', label: 'Mention', trigger: '@', source: { kind: 'action', actionId: 'search' } });
      ctx.ui.workbenchPanel({ id: 'panel', label: 'artifact' });
      ctx.ui.command({ id: 'cmd', title: 'run inspection', actionPluginId: 'builtin:superagent', actionId: 'patrol' });
      ctx.ui.settingsPanel({ id: 'set', label: 'settings' });
      ctx.ui.slot({ id: 'badge', target: 'p:ui/header', client: { module: 'index.tsx', export: 'Graph' } });
    },
  });
  const ui = host.listUi();
  assert.equal(ui.length, 10);
  const surfaces = new Set(ui.map((u) => u.surface));
  for (const expected of [
    'sidebar.item',
    'screen',
    'timeline.renderer',
    'markdown.codeBlock',
    'tool.view',
    'composer.completer',
    'workbench.panel',
    'commandPalette',
    'settings.panel',
    'plugin.slot',
  ]) {
    assert.ok(surfaces.has(expected), `missing ${expected}`);
  }
  const home = ui.find((u) => u.surface === 'sidebar.item')!;
  assert.deepEqual(home.spec, { id: 'home', label: 'person assist', target: 'conversation:1' });

  await assert.rejects(
    host.register({
      id: 'p:ui-bad',
      definePlugin: (ctx) => {
        // JSON-safe boundary:client of outside any spec field carry function must reject (new contract without json field).
        ctx.ui.screen({ id: 'fn', label: 'x', client: { module: 'index.tsx', export: 'X' }, cb: () => 1 } as never);
      },
    }),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError);
      assert.equal(err.code, 'invalid_ui_spec');
      return true;
    },
  );
});

test('in-flight client module compile regression: unregister then re-register same ID (epoch resets to 1) rejects stale artifact', { timeout: 60_000 }, async (t) => {
  let compileStartedResolve!: () => void;
  const compileStarted = new Promise<void>((r) => { compileStartedResolve = r; });
  let compileFinishResolve!: () => void;
  const compileFinishGate = new Promise<void>((r) => { compileFinishResolve = r; });

  const host = makeHost(undefined, {
    buildProvider: {
      compileClientModule: async () => {
        compileStartedResolve();
        await compileFinishGate;
        return {
          code: `console.log('compiled')`,
          contentHash: 'hash-v1',
          exports: [],
        };
      },
      transformBackendTs: () => {
        throw new HelmxError('not_supported', 'test stub does not provide backend transpilation', 501);
      },
    },
  });
  t.after(() => host.dispose(), { timeout: 60_000 });

  const clientDir = join(dataDir, 'client-src');
  mkdirSync(clientDir, { recursive: true });

  const def: PluginDefinition = {
    id: 'p:client-race',
    clientRoot: clientDir,
    definePlugin: () => {},
  };

  // 1. Register plugin P
  await host.register(def);

  // 2. Start compiling client module and suspend at test gate
  const compilingPromise = host.getClientModule('p:client-race', 'index.tsx');

  // Wait deterministically for compile to enter suspended state
  await compileStarted;

  // 3. Unregister P while compile is in-flight
  await host.unregister('p:client-race');

  // 4. Re-register P with identical ID (fresh PluginState with epoch=1, phase=idle)
  await host.register(def);

  // 5. Release compile gate
  compileFinishResolve();

  // 6. Verify stale in-flight compile rejects due to mismatched registration identity (409 plugin_client_unavailable)
  await assert.rejects(
    compilingPromise,
    (err: unknown) => err instanceof HelmxError && err.code === 'plugin_client_unavailable',
  );
});

test('clientHashes: precompiled on register/enable, carried in list/get/plugin.changed, cleared on disable/unregister', { timeout: 60_000 }, async (t) => {
  const host = makeHost();
  t.after(() => host.dispose(), { timeout: 60_000 });

  const changedSummaries = () =>
    eventPayloads
      .filter((e) => e.type === 'plugin.changed')
      .map((e) => (e.payload as { plugin: { id: string; enabled: boolean; status: string; clientHashes?: Record<string, string> } }).plugin);

  // 1. Plugin without client UI modules never carries clientHashes.
  await host.register({
    id: 'p:no-client-ui',
    definePlugin: (ctx) => {
      ctx.ui.sidebarItem({ id: 'home', label: 'Home', target: 'conversation:1' });
    },
  });
  assert.equal(host.get('p:no-client-ui')?.clientHashes, undefined);
  assert.equal(host.list().find((p) => p.id === 'p:no-client-ui')?.clientHashes, undefined);
  assert.equal(changedSummaries().at(-1)?.clientHashes, undefined);

  // 2. Plugin with multiple declared client modules (including duplicate moduleRef across surfaces).
  const clientRoot = join(dataDir, 'hashes-client');
  mkdirSync(join(clientRoot, 'panels'), { recursive: true });
  writeFileSync(join(clientRoot, 'index.tsx'), 'export function MainScreen() { return "v1"; }\nexport function SideWidget() { return "w1"; }\n');
  writeFileSync(join(clientRoot, 'panels', 'Extra.tsx'), 'export function ExtraPanel() { return "e1"; }\n');

  const multiUiDef: PluginDefinition = {
    id: 'p:multi-client',
    clientRoot,
    definePlugin: (ctx) => {
      ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: 'MainScreen' } });
      ctx.ui.slot({ id: 'widget', target: 'p:multi-client/side', client: { module: 'index.tsx', export: 'SideWidget' } });
      ctx.ui.workbenchPanel({ id: 'extra', label: 'Extra', client: { module: 'panels/Extra.tsx', export: 'ExtraPanel' } });
    },
  };

  // Registered disabled: must NOT precompile or expose clientHashes.
  await host.register(multiUiDef, { enabled: false });
  assert.equal(host.get('p:multi-client')?.clientHashes, undefined);
  assert.equal(changedSummaries().at(-1)?.clientHashes, undefined);

  // Enable: precompiles every declared moduleRef and publishes hashes in list/get/plugin.changed.
  await host.enable('p:multi-client');
  const mainCompiled = await host.getClientModule('p:multi-client', 'index.tsx');
  const extraCompiled = await host.getClientModule('p:multi-client', 'panels/Extra.tsx');
  const expectedHashes = {
    'index.tsx': mainCompiled.contentHash,
    'panels/Extra.tsx': extraCompiled.contentHash,
  };
  assert.deepEqual(host.get('p:multi-client')?.clientHashes, expectedHashes);
  assert.deepEqual(host.list().find((p) => p.id === 'p:multi-client')?.clientHashes, expectedHashes);
  assert.deepEqual(changedSummaries().at(-1)?.clientHashes, expectedHashes);

  // Disable: clears clientHashes immediately across get/list/plugin.changed.
  await host.disable('p:multi-client');
  assert.equal(host.get('p:multi-client')?.clientHashes, undefined);
  assert.equal(host.list().find((p) => p.id === 'p:multi-client')?.clientHashes, undefined);
  assert.equal(changedSummaries().at(-1)?.clientHashes, undefined);

  // Modify source while disabled and re-enable: updated module gets new hash.
  writeFileSync(join(clientRoot, 'index.tsx'), 'export function MainScreen() { return "v2-updated"; }\nexport function SideWidget() { return "w2"; }\n');
  await host.enable('p:multi-client');
  const mainV2 = await host.getClientModule('p:multi-client', 'index.tsx');
  assert.notEqual(mainV2.contentHash, mainCompiled.contentHash);
  assert.deepEqual(host.get('p:multi-client')?.clientHashes, {
    'index.tsx': mainV2.contentHash,
    'panels/Extra.tsx': extraCompiled.contentHash,
  });

  // Unregister: plugin.changed clears clientHashes.
  await host.unregister('p:multi-client');
  const afterUnregister = changedSummaries().at(-1)!;
  assert.equal(afterUnregister.id, 'p:multi-client');
  assert.equal(afterUnregister.enabled, false);
  assert.equal(afterUnregister.clientHashes, undefined);
});

test('clientHashes: precompile failure preserves explicit error and isolated failure diagnostic without fabricating hashes', { timeout: 60_000 }, async (t) => {
  const host = makeHost();
  t.after(() => host.dispose(), { timeout: 60_000 });

  const brokenRoot = join(dataDir, 'broken-client');
  mkdirSync(brokenRoot, { recursive: true });
  writeFileSync(join(brokenRoot, 'index.tsx'), 'export const Broken = (((\n');

  const brokenDef = (id: string): PluginDefinition => ({
    id,
    clientRoot: brokenRoot,
    definePlugin: (ctx) => {
      ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: 'Broken' } });
    },
  });

  // Non-isolated register rejects explicitly and leaves no plugin residue.
  await assert.rejects(
    host.register(brokenDef('p:broken-strict')),
    (err: unknown) => err instanceof HelmxError && err.code === 'client_compile_failed',
  );
  assert.equal(host.get('p:broken-strict'), undefined);

  // Isolated external register degrades to failed status without clientHashes.
  await host.register(brokenDef('ext-broken-isolated'), { isolateFailure: true });
  const isolated = host.get('ext-broken-isolated');
  assert.equal(isolated?.enabled, false);
  assert.equal(isolated?.status, 'failed');
  assert.equal(isolated?.error?.code, 'client_compile_failed');
  assert.equal(isolated?.clientHashes, undefined);

  // Broken source introduced while disabled makes enable() fail and roll back cleanly.
  const toggleRoot = join(dataDir, 'toggle-client');
  mkdirSync(toggleRoot, { recursive: true });
  writeFileSync(join(toggleRoot, 'index.tsx'), 'export function Ok() { return null; }\n');
  await host.register(
    {
      id: 'ext-toggle-broken',
      clientRoot: toggleRoot,
      definePlugin: (ctx) => {
        ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: 'Ok' } });
      },
    },
    { enabled: false },
  );
  writeFileSync(join(toggleRoot, 'index.tsx'), 'export const Bad = (((\n');
  await assert.rejects(
    host.enable('ext-toggle-broken'),
    (err: unknown) => err instanceof HelmxError && err.code === 'client_compile_failed',
  );
  const rolledBack = host.get('ext-toggle-broken');
  assert.equal(rolledBack?.enabled, false);
  assert.equal(rolledBack?.status, 'failed');
  assert.equal(rolledBack?.clientHashes, undefined);
});

test('pluginSummaryOf / emitPluginChanged: deactivating window and enabled+lastError never leak active status, clientHashes, or UI', { timeout: 60_000 }, async (t) => {
  const host = makeHost();
  t.after(() => host.dispose(), { timeout: 60_000 });

  const clientRoot = join(dataDir, 'deactivating-client');
  mkdirSync(clientRoot, { recursive: true });
  writeFileSync(join(clientRoot, 'index.tsx'), 'export function Main() { return "ok"; }\n');

  const stopEntered = deferred<void>();
  const stopRelease = deferred<void>();
  await host.register({
    id: 'p:deactivating-window',
    clientRoot,
    definePlugin: (ctx) => {
      ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: 'Main' } });
      ctx.action({
        id: 'ping',
        description: 'ping',
        inputSchema: { type: 'object', additionalProperties: false },
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
        handler: () => ({ ok: true }),
      });
      ctx.service({
        id: 'svc',
        start() {},
        async stop() {
          stopEntered.resolve();
          await stopRelease.promise;
        },
      });
    },
  });

  const active = host.get('p:deactivating-window')!;
  assert.equal(active.status, 'active');
  assert.ok(active.clientHashes?.['index.tsx']);
  assert.deepEqual(active.actions, ['ping']);

  const disabling = host.disable('p:deactivating-window');
  await stopEntered.promise;
  try {
    const midDisable = host.get('p:deactivating-window')!;
    assert.notEqual(midDisable.status, 'active', 'deactivating plugin must not be reported as active');
    assert.equal(midDisable.clientHashes, undefined, 'deactivating plugin must not expose clientHashes');
    assert.deepEqual(midDisable.actions, []);
    assert.deepEqual(host.listUi().filter((u) => u.pluginId === 'p:deactivating-window'), []);
  } finally {
    stopRelease.resolve();
    await disabling;
  }

  const afterDisable = host.get('p:deactivating-window')!;
  assert.equal(afterDisable.enabled, false);
  assert.equal(afterDisable.status, 'disabled');
  assert.equal(afterDisable.clientHashes, undefined);
});

test('clientHashes: hot reload recompiles and emits updated clientHashes immediately', { timeout: 60_000 }, async (t) => {
  const host = makeHost();
  t.after(() => host.dispose(), { timeout: 60_000 });
  const management = createPluginManagementFor(host, dataDir);

  const pluginDir = join(dataDir, 'installed-plugins', 'ext-hash-reload');
  mkdirSync(join(pluginDir, 'client'), { recursive: true });
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({ id: 'ext-hash-reload', main: 'index.mjs', clientRoot: './client' }),
  );
  writeFileSync(
    join(pluginDir, 'index.mjs'),
    `export default {
  id: 'ext-hash-reload',
  name: 'Ext Hash Reload',
  definePlugin(ctx) {
    ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: 'MainScreen' } });
  },
}
`,
  );
  writeFileSync(join(pluginDir, 'client', 'index.tsx'), 'export function MainScreen() { return "rel-v1"; }\n');

  const rescan = await management.rescan();
  assert.ok(rescan.registered.includes('ext-hash-reload'));
  assert.equal(host.get('ext-hash-reload')?.clientHashes, undefined);

  await host.enable('ext-hash-reload');
  const hashV1 = host.get('ext-hash-reload')?.clientHashes?.['index.tsx'];
  assert.ok(hashV1 && hashV1.length > 0);
  assert.equal(hashV1, (await host.getClientModule('ext-hash-reload', 'index.tsx')).contentHash);

  // Edit client.tsx on disk and trigger reloadExternalPlugin.
  writeFileSync(join(pluginDir, 'client', 'index.tsx'), 'export function MainScreen() { return "rel-v2"; }\n');
  eventPayloads.length = 0;
  const reloaded = await management.reload('ext-hash-reload');
  assert.equal(reloaded.wasEnabled, true);
  const hashV2 = reloaded.summary.clientHashes?.['index.tsx'];
  assert.ok(hashV2 && hashV2.length > 0);
  assert.notEqual(hashV2, hashV1);
  assert.deepEqual(host.get('ext-hash-reload')?.clientHashes, { 'index.tsx': hashV2 });
  assert.deepEqual(host.list().find((p) => p.id === 'ext-hash-reload')?.clientHashes, { 'index.tsx': hashV2 });

  const changed = eventPayloads
    .filter((e) => e.type === 'plugin.changed')
    .map((e) => (e.payload as { plugin: { id: string; enabled: boolean; clientHashes?: Record<string, string> } }).plugin)
    .filter((p) => p.id === 'ext-hash-reload');
  assert.ok(changed.some((p) => p.enabled && p.clientHashes?.['index.tsx'] === hashV2));
});

test('HTTP client.mjs main module ?hash=: immutable cache on match, 304 on ETag, 409 client_module_stale on mismatch, no-cache without hash', { timeout: 60_000 }, async (t) => {
  const auth = new AccountService(dataDir);
  const processTokens = new ProcessTokenAuthority(dataDir);
  const httpHost = makeHost();
  t.after(() => httpHost.dispose(), { timeout: 60_000 });

  const clientRoot = join(dataDir, 'http-client-hash');
  mkdirSync(clientRoot, { recursive: true });
  writeFileSync(join(clientRoot, 'index.tsx'), 'export function Screen() { return "immutable-ok"; }\n');

  await httpHost.register({
    id: 'p:http-hash',
    clientRoot,
    definePlugin: (ctx) => {
      ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: 'Screen' } });
    },
  });

  const expectedHash = httpHost.get('p:http-hash')?.clientHashes?.['index.tsx'];
  assert.ok(expectedHash && expectedHash.length > 0);

  const kernel = {
    dataDir,
    auth,
    processTokens,
    events: { response: () => new Response(null, { status: 204 }) },
    plugins: httpHost,
  } as unknown as KernelHttpTarget;
  const handler = createHubHandler(kernel);
  const setup = await handler(new Request('http://127.0.0.1:3202/api/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'pw-client-hash-test' }),
  }));
  assert.equal(setup.status, 200);
  const token = ((await setup.json()) as { token: string }).token;
  const callClient = (query: string, opts?: { method?: string; headers?: Record<string, string> }) =>
    handler(new Request(`http://127.0.0.1:3202/api/plugins/p%3Ahttp-hash/client.mjs?${query}`, {
      method: opts?.method ?? 'GET',
      headers: { authorization: `Bearer ${token}`, ...(opts?.headers ?? {}) },
    }));

  // 1. Without ?hash=: private, no-cache (200 and 304).
  const unhashed = await callClient('module=index.tsx');
  assert.equal(unhashed.status, 200);
  assert.equal(unhashed.headers.get('cache-control'), 'private, no-cache');
  assert.equal(unhashed.headers.get('etag'), `"${expectedHash}"`);
  assert.equal(unhashed.headers.get('x-helmx-client-hash'), expectedHash);
  const unhashed304 = await callClient('module=index.tsx', { headers: { 'if-none-match': `"${expectedHash}"` } });
  assert.equal(unhashed304.status, 304);
  assert.equal(unhashed304.headers.get('cache-control'), 'private, no-cache');

  // 2. With matching ?hash=: private, max-age=31536000, immutable (200, gzip, HEAD, and 304).
  const immutableRes = await callClient(`module=index.tsx&hash=${encodeURIComponent(expectedHash)}`);
  assert.equal(immutableRes.status, 200);
  assert.equal(immutableRes.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  assert.equal(immutableRes.headers.get('etag'), `"${expectedHash}"`);
  assert.equal(immutableRes.headers.get('x-helmx-client-hash'), expectedHash);
  assert.match(await immutableRes.text(), /immutable-ok/);

  const immutableHead = await callClient(`module=index.tsx&hash=${encodeURIComponent(expectedHash)}`, { method: 'HEAD' });
  assert.equal(immutableHead.status, 200);
  assert.equal(immutableHead.headers.get('cache-control'), 'private, max-age=31536000, immutable');

  const immutable304 = await callClient(`module=index.tsx&hash=${encodeURIComponent(expectedHash)}`, {
    headers: { 'if-none-match': `"${expectedHash}"` },
  });
  assert.equal(immutable304.status, 304);
  assert.equal(immutable304.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  assert.equal(immutable304.headers.get('etag'), `"${expectedHash}"`);

  // 3. With mismatched or empty ?hash= (even if If-None-Match matches the stale hash): explicit 409 client_module_stale.
  for (const staleQuery of ['module=index.tsx&hash=stale-hash-000', 'module=index.tsx&hash=']) {
    const staleRes = await callClient(staleQuery, { headers: { 'if-none-match': '"stale-hash-000"' } });
    assert.equal(staleRes.status, 409);
    assert.notEqual(staleRes.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    const staleBody = (await staleRes.json()) as { error?: { code?: string; details?: { currentHash?: string } } };
    assert.equal(staleBody.error?.code, 'client_module_stale');
    assert.equal(staleBody.error?.details?.currentHash, expectedHash);
  }

  // 4. Direct PluginHost.getClientModule also enforces 409 client_module_stale on main module hash mismatch.
  await assert.rejects(
    httpHost.getClientModule('p:http-hash', 'index.tsx', { hash: 'stale-hash-000' }),
    (err: unknown) => err instanceof HelmxError && err.code === 'client_module_stale' && err.status === 409,
  );
});
