/**
 * PluginHost docs & config tests: doc namespace isolation, JSON-safe boundaries, doc epoch guards,
 * transient ctx.doc/ctx.sessionDoc (durable: false), 2 MiB single-pass writes, ctx.getConfig(), and publicConfig redaction.
 */
import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  HelmxError,
  type PluginDocHandle,
  type PluginSessionDocHandle,
  type PluginSummary,
} from '@helmx/protocol'
import {
  PluginHost,
  type PluginConfigStore,
  type PluginDocStore,
  type PluginHostBackend,
  type PluginSessionDocStore,
} from '../src/plugins/index.js'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import type { PluginBuildProvider } from '@helmx/protocol'
import {
  MemoryConfigStore,
  MemoryDocStore,
  assertRejectsCode,
  cleanupDir,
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

test('doc namespace isolation pluginId:name; get returns clone preventing unpersisted mutations', { timeout: 60_000 }, async () => {
  const host = makeHost();
  await host.register({
    id: 'p:docs',
    definePlugin: (ctx) => {
      const doc = ctx.doc('counter', { n: 0, items: [] as string[] });
      doc.update((s) => ({ ...s, n: s.n + 1 }));
      doc.set({ n: 99, items: ['a'] });
      // get returns a clone: in-place push must not pollute the store
      doc.get().items.push('MUTANT');
    },
  });
  await host.register({
    id: 'p:docs2',
    definePlugin: (ctx) => {
      const doc = ctx.doc('counter', { n: 0, items: [] as string[] });
      doc.update((s) => ({ ...s, n: s.n + 5 }));
    },
  });

  const a = docs.get('p:docs:counter', { n: -1, items: [] as string[] });
  const b = docs.get('p:docs2:counter', { n: -1, items: [] as string[] });
  assert.equal(a.n, 99);
  assert.deepEqual(a.items, ['a']); // MUTANT does not leak into store
  assert.equal(b.n, 5); // namespace isolated per plugin
});

test('setConfig explicitly rejects with 501 when ConfigStore is absent; persists when provided', { timeout: 60_000 }, async () => {
  const noStore = makeHost();
  await noStore.register({ id: 'p:cfg', definePlugin: () => {} });
  await assert.rejects(noStore.setConfig('p:cfg', { k: 1 }), (err: unknown) => {
    assert.ok(err instanceof HelmxError);
    assert.equal(err.code, 'config_store_unavailable');
    assert.equal(err.status, 501);
    return true;
  });

  const store = new MemoryConfigStore();
  const withStore = makeHost(store);
  await withStore.register({
    id: 'p:cfg2',
    definePlugin: (ctx) => {
      ctx.configSchema({ token: { type: 'string', secret: true } });
    },
  });
  await withStore.setConfig('p:cfg2', { token: 'abc' });
  assert.deepEqual(store.get('p:cfg2'), { token: 'abc' });
  assert.equal(withStore.getConfigSchema('p:cfg2').token?.type, 'string');
});

test('ui spec boundary refuse Map/Date/BigInt/loop/undefined:structuredClone will let through but JSON must lose data', { timeout: 60_000 }, async () => {
  const host = makeHost();
  const bad: Array<[string, unknown]> = [
    ['Map', { id: 'x', json: { m: new Map([[1, 2]]) } }],
    ['Set', { id: 'x', json: { s: new Set([1]) } }],
    ['Date', { id: 'x', json: { d: new Date(0) } }],
    ['BigInt', { id: 'x', json: { b: 10n } }],
    ['undefined', { id: 'x', json: { u: undefined } }],
    ['NaN', { id: 'x', json: { n: NaN } }],
    ['fn', { id: 'x', cb: () => 1 }],
    ['cycle', (() => { const o: Record<string, unknown> = { id: 'x' }; o.self = o; return o; })()],
  ];
  for (const [label, spec] of bad) {
    await assert.rejects(
      host.register({ id: `p:ui-json-${label}`, definePlugin: (ctx) => void ctx.ui.screen(spec as never) }),
      (err: unknown) => {
        assert.ok(err instanceof HelmxError, `${label} should refuse`);
        assert.equal(err.code, 'invalid_ui_spec', `${label} should invalid_ui_spec`);
        return true;
      },
    );
  }
  // legal spec(finite number array + null + pure object) accept
  await host.register({
    id: 'p:ui-ok',
    definePlugin: (ctx) => {
      ctx.ui.screen({ id: 'fine', label: 'Fine', nums: [1, 2.5], nil: null, s: 'x' } as never);
    },
  });
  const ui = host.listUi();
  assert.equal(ui.length, 1);
  // artifact itself can without loss JSON serialization
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(ui)));
});

test('doc initial value/set/update boundary refuse non- JSON value; legal pure object/finite number array/null accept', { timeout: 60_000 }, async () => {
  const host = makeHost();
  // initial value contains Map: register failed rollback (invalid_json_value is HelmxError, original on throw)
  await assert.rejects(
    host.register({
      id: 'p:doc-bad-init',
      definePlugin: (ctx) => {
        ctx.doc('m', { m: new Map() } as never);
      },
    }),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError);
      assert.equal(err.code, 'invalid_json_value');
      return true;
    },
  );
  assert.equal(host.list().length, 0);

  let doc: PluginDocHandle<{ n: number; items: string[] }> | undefined;
  await host.register({
    id: 'p:doc',
    definePlugin: (ctx) => {
      doc = ctx.doc('k', { n: 0, items: [] });
    },
  });
  doc!.set({ n: 1, items: ['a'] }); // legal set do not throw
  assert.equal(docs.get('p:doc:k', { n: -1, items: [] }).n, 1);
  throwsCode(() => doc!.set({ n: NaN, items: [] } as never), 'invalid_json_value');
  throwsCode(() => doc!.set({ n: 1, items: ['a'], d: new Date() } as never), 'invalid_json_value');
  // Reject undefined fields rather than silently stripping them
  throwsCode(() => doc!.set({ n: 1, items: [], extra: undefined } as never), 'invalid_json_value');
  // Rejected updates likewise leave storage clean
  throwsCode(
    () =>
      doc!.update(() => ({ n: 1, items: [10n as unknown as string] })),
    'invalid_json_value',
  );
  // Backing store stays untouched
  const cur = docs.get('p:doc:k', { n: -1, items: [] });
  assert.equal(cur.n, 1);
  assert.deepEqual(cur.items, ['a']);
  // get returns a JSON-safe clone
  const got = doc!.get();
  assert.deepEqual(got, { n: 1, items: ['a'] });
  got.items.push('MUT');
  assert.deepEqual(docs.get('p:doc:k', { n: -1, items: [] }).items, ['a']);
});

test('action output with Map/undefined/cycles fails explicitly at boundary without silent data loss', { timeout: 60_000 }, async () => {
  const host = makeHost();
  await host.register({
    id: 'p:out',
    definePlugin: (ctx) => {
      ctx.action({
        id: 'map-out',
        description: 'x',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        handler: () => ({ m: new Map([[1, 2]]) }) as never,
      });
      ctx.action({
        id: 'undef-out',
        description: 'x',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        handler: () => ({ a: 1, b: undefined }),
      });
    },
  });
  await assertRejectsCode(() => host.invokeAction('p:out', 'map-out', {}), 'invalid_json_value');
  await assertRejectsCode(() => host.invokeAction('p:out', 'undef-out', {}), 'invalid_json_value');
});

test('doc lifecycle regression: same ID unload after re- register (epoch reset is 1), old doc handle all reject and no side effects, new handle available', { timeout: 60_000 }, async () => {
  const host = makeHost();
  let oldHandle: PluginDocHandle<{ count: number }> | undefined;
  let newHandle: PluginDocHandle<{ count: number }> | undefined;

  // 1. register plugin P and get old doc handle (initial epoch is 1)
  await host.register({
    id: 'p:doc-lifecycle',
    definePlugin: (ctx) => {
      oldHandle = ctx.doc('state', { count: 10 }, { public: true });
    },
  });

  assert.ok(oldHandle);
  assert.deepEqual(oldHandle.get(), { count: 10 });
  oldHandle.set({ count: 20 });
  assert.deepEqual(oldHandle.get(), { count: 20 });

  // 2. cancel register P
  await host.unregister('p:doc-lifecycle');

  // empty event history with convenient precise allow assertion after continue no side effects
  eventPayloads.length = 0;
  const storeBefore = (docs as unknown as { get: (k: string, init: unknown) => unknown }).get('p:doc-lifecycle:state', null);

  // 3. again with identical ID register P(all new PluginState,epoch re- is 1)
  await host.register({
    id: 'p:doc-lifecycle',
    definePlugin: (ctx) => {
      newHandle = ctx.doc('state', { count: 100 }, { public: true });
    },
  });

  assert.ok(newHandle);
  // New handle reads persisted value
  assert.deepEqual(newHandle.get(), { count: 20 });

  // 4. Old handle get / set / update / flush all reject with plugin_context_expired
  throwsCode(() => oldHandle!.get(), 'plugin_context_expired');
  throwsCode(() => oldHandle!.set({ count: 999 }), 'plugin_context_expired');
  throwsCode(() => oldHandle!.update((s) => ({ count: s.count + 1 })), 'plugin_context_expired');
  await assert.rejects(
    async () => {
      await oldHandle!.flush();
    },
    (err: unknown) => err instanceof HelmxError && err.code === 'plugin_context_expired',
  );

  // 5. Rejected old handle produces no store mutation or event side effects
  assert.deepEqual((docs as unknown as { get: (k: string, init: unknown) => unknown }).get('p:doc-lifecycle:state', null), storeBefore);
  const docUpdatedEvents = eventPayloads.filter((e) => e.type === 'plugin.doc.updated');
  assert.equal(docUpdatedEvents.length, 0, 'rejected operations on expired doc handle must not emit plugin.doc.updated');

  // 6. New handle remains fully operational
  newHandle.set({ count: 42 });
  assert.deepEqual(newHandle.get(), { count: 42 });
  await newHandle.flush();
  assert.deepEqual((docs as unknown as { get: (k: string, init: unknown) => unknown }).get('p:doc-lifecycle:state', null), { count: 42 });
});

test('ctx.doc durable: false keeps state strictly in memory (zero store I/O, clone, 2 MiB limit, public SSE/snapshot, eviction on disable)', { timeout: 60_000 }, async (t) => {
  const ops: string[] = [];
  const spyDocs: PluginDocStore = {
    get: (key, initial) => {
      ops.push(`get:${key}`);
      return docs.get(key, initial);
    },
    set: (key, value) => {
      ops.push(`set:${key}`);
      docs.set(key, value);
    },
    deletePlugin: (pluginId) => {
      ops.push(`deletePlugin:${pluginId}`);
      docs.deletePlugin(pluginId);
    },
    flush: async () => {
      ops.push('flush');
    },
  };
  const host = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: makeHostApi(events), docs: spyDocs });
  t.after(() => host.dispose(), { timeout: 60_000 });

  let privDoc!: PluginDocHandle<{ count: number }>;
  let pubDoc!: PluginDocHandle<{ phase: string; items: string[] }>;

  await host.register({
    id: 'p:transient-global',
    definePlugin: (ctx) => {
      privDoc = ctx.doc('priv', { count: 0 }, { durable: false });
      pubDoc = ctx.doc('pub', { phase: 'idle', items: [] as string[] }, { public: true, durable: false });
    },
  });

  // Invalid `durable` option rejects cleanly at declaration time.
  await assertRejectsCode(
    () =>
      host.register({
        id: 'p:bad-durable',
        definePlugin: (ctx) => {
          ctx.doc('bad', {}, { durable: 'yes' as never });
        },
      }),
    'invalid_doc_spec',
  );

  privDoc.set({ count: 7 });
  pubDoc.update((prev) => ({ ...prev, phase: 'active', items: ['x'] }));
  // Returned handle clone must not mutate internal transient memory.
  pubDoc.get().items.push('MUTATED');
  assert.deepEqual(pubDoc.get(), { phase: 'active', items: ['x'] });
  assert.deepEqual(privDoc.get(), { count: 7 });

  // Public doc snapshot & events work identically to durable docs.
  assert.deepEqual(host.getPublicDoc('p:transient-global', 'pub').value, { phase: 'active', items: ['x'] });
  assert.ok(host.listPublicDocs().some((d) => d.pluginId === 'p:transient-global' && d.name === 'pub'));
  const docEvents = eventPayloads.filter((e) => e.type === 'plugin.doc.updated');
  assert.equal(docEvents.length, 1);

  // Enforce JSON value & 2 MiB size limit even in transient mode.
  throwsCode(() => pubDoc.set({ phase: 'bad', items: [undefined as never] }), 'invalid_json_value');
  throwsCode(() => pubDoc.set({ phase: 'huge', items: ['a'.repeat(2 * 1024 * 1024 + 100)] }), 'plugin_doc_too_large');

  // flush() resolves immediately without hitting persistent doc store.
  await pubDoc.flush();
  assert.deepEqual(ops.filter((op) => !op.startsWith('flush')), [], 'durable: false 绝不触发 PluginDocStore get/set/delete');

  // Disable clears transient docs immediately; re-enabling starts fresh from initial.
  await host.disable('p:transient-global');
  throwsCode(() => host.getPublicDoc('p:transient-global', 'pub'), 'plugin_doc_not_found');

  await host.enable('p:transient-global');
  assert.deepEqual(host.getPublicDoc('p:transient-global', 'pub').value, { phase: 'idle', items: [] });
  assert.deepEqual(ops.filter((op) => op.startsWith('get:') || op.startsWith('set:')), []);
});

test('ctx.sessionDoc durable: false works without sessionDocs store, performs zero SQLite/store I/O, and cleans up on conversation.deleted & disable', { timeout: 60_000 }, async (t) => {
  const sessionOps: string[] = [];
  const backing = new Map<string, string>();
  const spySessionDocs: PluginSessionDocStore = {
    get: (pluginId, name, conversationId) => {
      sessionOps.push(`get:${pluginId}:${name}:${conversationId}`);
      return backing.get(`${pluginId}:${name}:${conversationId}`);
    },
    put: (pluginId, name, conversationId, valueJson) => {
      sessionOps.push(`put:${pluginId}:${name}:${conversationId}`);
      backing.set(`${pluginId}:${name}:${conversationId}`, valueJson);
    },
    delete: (pluginId, name, conversationId) => {
      sessionOps.push(`delete:${pluginId}:${name}:${conversationId}`);
      backing.delete(`${pluginId}:${name}:${conversationId}`);
    },
    deletePlugin: (pluginId) => {
      sessionOps.push(`deletePlugin:${pluginId}`);
    },
    listConversationIds: (pluginId, name) => {
      sessionOps.push(`list:${pluginId}:${name}`);
      return [];
    },
    flush: async () => {
      sessionOps.push('flush');
    },
  };

  const deletedListeners = new Set<(payload: unknown) => void>();
  const baseHost = makeHostApi(events);
  const hostApi: PluginHostBackend = {
    ...baseHost,
    onEvent(type: string, listener: (payload: unknown) => void | Promise<void>) {
      if (type === 'conversation.deleted') {
        deletedListeners.add(listener as (payload: unknown) => void);
        return () => {
          deletedListeners.delete(listener as (payload: unknown) => void);
        };
      }
      return baseHost.onEvent(type, listener);
    },
  };

  // Pre-seed stale durable row to verify transient mode ignores durable backing store completely.
  backing.set('p:transient-sess:speed:1', JSON.stringify({ tps: 999 }));

  // 1. Works even with sessionDocs omitted completely.
  const noStoreHost = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: hostApi, docs });
  t.after(() => noStoreHost.dispose(), { timeout: 60_000 });
  await noStoreHost.register({
    id: 'p:transient-no-store',
    definePlugin: (ctx) => {
      const s = ctx.sessionDoc('s', { n: 0 }, { public: true, durable: false });
      s.set(1, { n: 5 });
    },
  });
  assert.deepEqual(noStoreHost.getPublicSessionDoc('p:transient-no-store', 's', 1).value, { n: 5 });

  // 2. With spy sessionDocs store present, zero durable reads/writes happen.
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: hostApi,
    docs,
    sessionDocs: spySessionDocs,
  });
  t.after(() => host.dispose(), { timeout: 60_000 });

  let transientHandle!: PluginSessionDocHandle<{ tps: number } | null>;
  await host.register({
    id: 'p:transient-sess',
    definePlugin: (ctx) => {
      transientHandle = ctx.sessionDoc<{ tps: number } | null>('speed', null, { public: true, durable: false });
    },
  });
  transientHandle.set(1, { tps: 42 });
  transientHandle.set(2, { tps: 84 });

  // Never reads pre-seeded stale durable row; reads in-memory values only.
  assert.deepEqual(host.getPublicSessionDoc('p:transient-sess', 'speed', 1).value, { tps: 42 });
  assert.deepEqual(sessionOps, [], '注册并写入瞬态 sessionDoc 全程零持久存储访问');

  // conversation.deleted event automatically evicts transient sessionDoc entry for conversation 1.
  for (const listener of deletedListeners) listener({ type: 'conversation.deleted', conversationId: 1 });
  assert.equal(host.getPublicSessionDoc('p:transient-sess', 'speed', 1).value, null, 'conversation.deleted 自动清理瞬态会话文档');
  assert.deepEqual(host.getPublicSessionDoc('p:transient-sess', 'speed', 2).value, { tps: 84 });

  // Disable immediately clears all remaining transient session entries (conv 2).
  await host.disable('p:transient-sess');
  throwsCode(() => host.getPublicSessionDoc('p:transient-sess', 'speed', 2), 'plugin_doc_not_found');
  await host.enable('p:transient-sess');
  assert.equal(host.getPublicSessionDoc('p:transient-sess', 'speed', 2).value, null);
  assert.deepEqual(sessionOps.filter((op) => op !== 'flush'), []);
});

test('PluginSummary.publicConfig filters secret fields, merges defaults, redacts secrets, and updates via plugin.changed', { timeout: 60_000 }, async (t) => {
  const cfgStore = new MemoryConfigStore();
  cfgStore.set('p:cfg-mixed', {
    apiKey: 'sk-live-secret',
    note: 'token is sk-live-secret',
    windowMs: 2_000,
    undeclaredKey: 'ignored',
  });

  const baseBackend = makeHostApi(events);
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: baseBackend,
    docs,
    config: cfgStore,
    redactText: (text) => text.replaceAll('sk-live-secret', '[REDACTED]'),
  });
  t.after(() => host.dispose(), { timeout: 60_000 });

  await host.register({
    id: 'p:cfg-no-schema',
    definePlugin: () => {},
  });
  await host.register({
    id: 'p:cfg-secret-only',
    definePlugin: (ctx) => {
      ctx.configSchema({
        token: { type: 'string', secret: true, default: 's1' },
      });
    },
  });
  await host.register({
    id: 'p:cfg-mixed',
    definePlugin: (ctx) => {
      ctx.configSchema({
        windowMs: { type: 'number', default: 1_000 },
        label: { type: 'string', default: 'fast' },
        note: { type: 'string' },
        apiKey: { type: 'string', secret: true, default: 'sk-default' },
      });
    },
  });

  assert.equal(host.get('p:cfg-no-schema')?.publicConfig, undefined);
  assert.equal(host.get('p:cfg-secret-only')?.publicConfig, undefined);
  assert.deepEqual(host.get('p:cfg-mixed')?.publicConfig, {
    windowMs: 2_000,
    label: 'fast',
    note: 'token is [REDACTED]',
  });
  assert.equal('apiKey' in (host.get('p:cfg-mixed')?.publicConfig ?? {}), false);
  assert.equal('undeclaredKey' in (host.get('p:cfg-mixed')?.publicConfig ?? {}), false);

  const changedStart = eventPayloads.filter((e) => e.type === 'plugin.changed').length;
  await host.setConfig('p:cfg-mixed', { windowMs: 3_500, apiKey: 'sk-live-secret', note: null });
  const updated = host.get('p:cfg-mixed')!;
  assert.deepEqual(updated.publicConfig, { windowMs: 3_500, label: 'fast' });

  const afterHostSet = eventPayloads.filter((e) => e.type === 'plugin.changed').slice(changedStart);
  assert.equal(afterHostSet.length, 1);
  assert.deepEqual((afterHostSet[0]!.payload as { plugin: PluginSummary }).plugin.publicConfig, {
    windowMs: 3_500,
    label: 'fast',
  });

  await host.setConfig('p:cfg-mixed', { windowMs: 4_000, label: 'turbo', apiKey: 'another-secret' });
  const lastChanged = eventPayloads.filter((e) => e.type === 'plugin.changed').at(-1)!.payload as { plugin: PluginSummary };
  assert.deepEqual(lastChanged.plugin.publicConfig, { windowMs: 4_000, label: 'turbo' });
  assert.equal('apiKey' in (lastChanged.plugin.publicConfig ?? {}), false);
});

test('ctx.doc.set uses single-pass serialization via store.setJson and enforces 2 MiB limit before writing', { timeout: 60_000 }, async () => {
  const setJsonCalls: Array<{ key: string; json: string }> = [];
  let fallbackSetCalls = 0;
  const raw = new Map<string, string>();
  const fastStore: PluginDocStore = {
    get: <T>(key: string, initial: T): T => (raw.has(key) ? (JSON.parse(raw.get(key)!) as T) : initial),
    set: () => {
      fallbackSetCalls += 1;
    },
    setJson: (key: string, valueJson: string) => {
      setJsonCalls.push({ key, json: valueJson });
      raw.set(key, valueJson);
    },
    deletePlugin: () => {},
    flush: async () => {},
  };
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: makeHostApi(events),
    docs: fastStore,
  });
  try {
    let handle!: PluginDocHandle<{ items: number[]; pad?: string }>;
    await host.register({
      id: 'p:fast-doc',
      definePlugin: (ctx) => {
        handle = ctx.doc('board', { items: [] }, { public: true });
      },
    });
    const input = { items: [1, 2, 3] };
    handle.set(input);
    // Mutating caller object after set must not corrupt emitted/stored data.
    input.items.push(999);
    assert.equal(fallbackSetCalls, 0, 'store.set should be bypassed when store.setJson is available');
    assert.equal(setJsonCalls.length, 1);
    assert.equal(setJsonCalls[0]!.key, 'p:fast-doc:board');
    assert.equal(setJsonCalls[0]!.json, JSON.stringify({ items: [1, 2, 3] }));
    assert.deepEqual(handle.get(), { items: [1, 2, 3] });
    const docEvents = eventPayloads.filter((e) => e.type === 'plugin.doc.updated');
    assert.equal(docEvents.length, 1);
    assert.deepEqual((docEvents[0]!.payload as { doc: { value: unknown } }).doc.value, { items: [1, 2, 3] });

    // Oversized payload (> 2 MiB) is rejected with 413 before writing to store or emitting events.
    const huge = 'x'.repeat(2 * 1024 * 1024 + 64);
    throwsCode(() => handle.set({ items: [], pad: huge }), 'plugin_doc_too_large');
    assert.equal(setJsonCalls.length, 1, 'oversized write must not touch store.setJson');
    assert.deepEqual(handle.get(), { items: [1, 2, 3] });
  } finally {
    await host.dispose();
  }
});

test('ctx.getConfig(): merges configSchema defaults, clones non-secret values, allows defining/idle/stopWindow, and rejects with plugin_context_closed after disable/epoch advance', { timeout: 60_000 }, async () => {
  const store = new MemoryConfigStore();
  store.set('p:cfg-ctx', { custom: 'persisted', retries: 5, unsetKey: undefined });
  const host = makeHost(store);
  let defineCfg: Record<string, unknown> | undefined;
  let stopCfg: Record<string, unknown> | undefined;
  let capturedGetConfig!: () => Record<string, unknown>;

  try {
    await host.register({
      id: 'p:cfg-ctx',
      definePlugin(ctx) {
        capturedGetConfig = () => ctx.getConfig();
        ctx.configSchema({
          mode: { type: 'string', default: 'fast' },
          retries: { type: 'number', default: 2 },
          tags: { type: 'string[]', default: ['alpha'] },
          unsetKey: { type: 'string', default: 'fallback' },
          apiKey: { type: 'string', secret: true, default: 'sec-default' },
        });
        defineCfg = ctx.getConfig();
        ctx.action({
          id: 'read_cfg',
          description: 'Read effective config at runtime',
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object' },
          handler: () => ctx.getConfig(),
        });
        ctx.service({
          id: 'svc',
          start() {},
          stop() {
            stopCfg = ctx.getConfig();
          },
        });
      },
    });

    // 1. definePlugin saw schema defaults merged with persisted overrides (explicit undefined did not erase default)
    assert.deepEqual(defineCfg, {
      mode: 'fast',
      retries: 5,
      tags: ['alpha'],
      unsetKey: 'fallback',
      apiKey: 'sec-default',
      custom: 'persisted',
    });

    // 2. Runtime ctx.getConfig matches PluginHost.getConfig and safely clones non-secret array defaults
    const runtimeCfg = capturedGetConfig();
    assert.deepEqual(runtimeCfg, host.getConfig('p:cfg-ctx'));
    (runtimeCfg['tags'] as string[]).push('mutated');
    assert.deepEqual(capturedGetConfig()['tags'], ['alpha']);
    assert.deepEqual(host.getConfig('p:cfg-ctx')['tags'], ['alpha']);

    // Persisted updates are reflected live on ctx.getConfig()
    await host.setConfig('p:cfg-ctx', { mode: 'deep', tags: ['beta'] });
    const afterSet = (await host.invokeAction('p:cfg-ctx', 'read_cfg', {})) as Record<string, unknown>;
    assert.equal(afterSet['mode'], 'deep');
    assert.deepEqual(afterSet['tags'], ['beta']);

    // 3. Works during service.stop() stopWindow, then rejects with 409 plugin_context_closed after disable
    const staleGetConfig = capturedGetConfig;
    await host.disable('p:cfg-ctx');
    assert.equal(stopCfg?.['mode'], 'deep');
    assert.throws(
      () => staleGetConfig(),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_context_closed' && err.status === 409,
    );

    // 4. After re-enable (epoch advance), old ctx.getConfig still rejects while new cycle works
    await host.enable('p:cfg-ctx');
    assert.throws(
      () => staleGetConfig(),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_context_closed' && err.status === 409,
    );
    assert.equal(capturedGetConfig()['mode'], 'deep');

    // 5. Registering with enabled: false allows getConfig in definePlugin, then rejects with plugin_context_closed once idle+disabled
    let disabledDefCfg: Record<string, unknown> | undefined;
    let disabledStaleGet!: () => Record<string, unknown>;
    await host.register(
      {
        id: 'p:cfg-disabled',
        definePlugin(ctx) {
          ctx.configSchema({ level: { type: 'string', default: 'info' } });
          disabledDefCfg = ctx.getConfig();
          disabledStaleGet = () => ctx.getConfig();
        },
      },
      { enabled: false },
    );
    assert.deepEqual(disabledDefCfg, { level: 'info' });
    assert.throws(
      () => disabledStaleGet(),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_context_closed' && err.status === 409,
    );
  } finally {
    await host.dispose();
  }
});
