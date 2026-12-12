/**
 * PluginHost lifecycle tests: in-flight live-task protection, service rollback/stop ordering,
 * disable->enable epoch isolation, async lifecycle races, stop-failure plugin.changed & HTTP bridge,
 * and redacted rollback diagnostics.
 */
import { test, beforeEach, afterEach } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { SecretStash } from '../src/services/index.js'
import { ProcessTokenAuthority } from '../src/shared/process-token-authority.js'

import { createHubHandler, type KernelHttpTarget } from '@helmx/hub-http'
import { KernelRuntime, createDiagnosticEmitter, type KernelDiagnosticEvent } from '../src/runtime/index.js'
import { AccountService, createPlatform } from '@helmx/platform'
import { HelmxError, type PluginDefinition } from '@helmx/protocol'
import { PluginHost, type PluginConfigStore, type PluginHostBackend } from '../src/plugins/index.js'
import { pluginDataDirName } from '../src/plugins/plugin-dir-name.js'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import type { PluginBuildProvider } from '@helmx/protocol'
import {
  MemoryDocStore,
  assertRejectsCode,
  cleanupDir,
  deferred,
  makeFauxModels,
  makeTempDir,
} from './helpers.js'
import { changedPayloadsOf, createPluginHostFixture, fullPlugin, makeHostApi as createPluginHostApi, makeInput, throwsCode } from './helpers/plugins-fixture.js'
import { createEnvFabric } from '@helmx/envfabric'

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

function changedPayloads(): Array<{ plugin: { id: string; enabled: boolean }; ui: unknown[] }> {
  return changedPayloadsOf(eventPayloads)
}

beforeEach(async () => {
  dataDir = await makeTempDir('helmx-plugins-test-')
  docs = new MemoryDocStore()
  events = []
  eventPayloads = []
})

afterEach(async () => {
  await cleanupDir(dataDir)
})

test('disable encounter in-flight action / tool / suspended spawn one rule 409, after end can deactivate', async () => {
  const host = makeHost();
  let release!: () => void;
  const gate = new Promise<void>((res) => (release = res));
  await host.register({
    id: 'p:busy',
    definePlugin: (ctx) => {
      ctx.action({
        id: 'slow',
        description: 'slow action',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        handler: async () => {
          await gate;
          return { done: true };
        },
      });
    },
  });

  const running = host.invokeAction('p:busy', 'slow', {});
  await new Promise((r) => setTimeout(r, 20));
  await assertRejectsCode(() => host.disable('p:busy'), 'plugin_has_live_tasks', 409);

  release();
  assert.deepEqual(await running, { done: true });
  await host.disable('p:busy');
  assert.equal(host.list().find((p) => p.id === 'p:busy')!.enabled, false);
});

test('suspended agent_spawn and self define task also count in-flight protect', async () => {
  const host = makeHost();
  await host.register({
    id: 'p:spawner',
    definePlugin: (ctx) => {
      void ctx;
    },
  });
  host.beginSpawnTask('p:spawner', 'spawn-1');
  await assertRejectsCode(() => host.disable('p:spawner'), 'plugin_has_live_tasks');
  host.endSpawnTask('p:spawner', 'spawn-1');

  const task = host.withTask('p:spawner', 'custom', async () => {
    await new Promise((r) => setTimeout(r, 30));
    return 1;
  });
  await assertRejectsCode(() => host.disable('p:spawner'), 'plugin_has_live_tasks');
  assert.equal(await task, 1);
  await host.disable('p:spawner');
});

test('runHook execute during disable by reject (hook in-flight count is task)', async () => {
  const host = makeHost();
  let release!: () => void;
  const gate = new Promise<void>((res) => (release = res));
  await host.register({
    id: 'p:hooky',
    definePlugin: (ctx) => {
      ctx.hook.onInput(async () => {
        await gate;
        return { action: 'continue' };
      });
    },
  });
  const running = host.runHook('input', makeInput());
  await new Promise((r) => setTimeout(r, 20));
  await assertRejectsCode(() => host.disable('p:hooky'), 'plugin_has_live_tasks');
  release();
  await running;
  await host.disable('p:hooky');
});

test('service start failed: already start inverse to stop, register whole rollback', async () => {
  const host = makeHost();
  const events: string[] = [];
  await assert.rejects(
    host.register({
      id: 'p:svc-fail',
      definePlugin: (ctx) => {
        ctx.service({
          id: 'a',
          start: () => {
            events.push('a:start');
          },
          stop: () => {
            events.push('a:stop');
          },
        });
        ctx.service({
          id: 'b',
          start: () => {
            events.push('b:start');
            throw new Error('b start crash');
          },
          stop: () => {
            events.push('b:stop');
          },
        });
        ctx.action({
          id: 'never',
          description: 'x',
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object' },
          handler: () => ({}),
        });
      },
    }),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError);
      assert.equal(err.code, 'plugin_service_start_failed');
      assert.equal(err.status, 500);
      return true;
    },
  );
  assert.deepEqual(events, ['a:start', 'b:start', 'a:stop']);
  // rollback after plugin missing, action invisible
  assert.equal(host.list().length, 0);
  assert.equal(host.listActions().length, 0);
});

test('normal disable: service by register inverse order stop', async () => {
  const host = makeHost();
  const stops: string[] = [];
  await host.register({
    id: 'p:svc-ok',
    definePlugin: (ctx) => {
      ctx.service({ id: 'first', start: () => {}, stop: () => { stops.push('first'); } });
      ctx.service({ id: 'second', start: () => {}, stop: () => { stops.push('second'); } });
    },
  });
  await host.disable('p:svc-ok');
  assert.deepEqual(stops, ['second', 'first']);
  // again enable: service re- start
  await host.enable('p:svc-ok');
  assert.equal(host.list().find((p) => p.id === 'p:svc-ok')!.enabled, true);
});

test('dispose inverse order deactivate all plugin;dispose after invoke explicit errors', async () => {
  const host = makeHost();
  const stops: string[] = [];
  await host.register({
    id: 'p:first',
    definePlugin: (ctx) => {
      ctx.service({ id: 's', start: () => {}, stop: () => { stops.push('first'); } });
    },
  });
  await host.register({
    id: 'p:second',
    definePlugin: (ctx) => {
      ctx.service({ id: 's2', start: () => {}, stop: () => { stops.push('second'); } });
    },
  });
  await host.dispose();
  assert.deepEqual(stops, ['second', 'first']);
  throwsCode(() => host.listActions(), 'plugin_host_disposed');
  await assertRejectsCode(() => host.register({ id: 'p:x', definePlugin: () => {} }), 'plugin_host_disposed');
  await host.dispose(); // idempotent
});

test('duplicate register / unknown plugin / not enabled plugin action invoke all explicit errors', async () => {
  const host = makeHost();
  const def: PluginDefinition = { id: 'p:dup', definePlugin: () => {} };
  await host.register(def);
  await assertRejectsCode(() => host.register(def), 'plugin_already_registered');

  await assertRejectsCode(() => host.disable('p:none'), 'unknown_plugin');
  await assertRejectsCode(() => host.invokeAction('p:none', 'a', {}), 'unknown_plugin');

  await host.register({ id: 'p:off', definePlugin: () => {} });
  await host.disable('p:off');
  await assertRejectsCode(() => host.invokeAction('p:off', 'x', {}), 'plugin_disabled');
});

test('disable→enable rebuild complete register cycle: duplicate ctx.doc / configSchema no longer throw duplicate, durable data keep', async () => {
  const host = makeHost();
  await host.register({
    id: 'p:cycle',
    definePlugin: (ctx) => {
      const doc = ctx.doc('state', { n: 0 });
      doc.set({ n: doc.get().n + 1 }); // each cycle +1
      ctx.configSchema({ token: { type: 'string', secret: true } });
      ctx.action({
        id: 'ping',
        description: 'x',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        handler: () => ({ pong: true }),
      });
      ctx.hook.onInput(() => undefined);
    },
  });
  await host.disable('p:cycle');
  await host.enable('p:cycle'); // old implement this where throw duplicate_doc
  await host.enable('p:cycle'); // again come one round also do not throw duplicate_config_schema

  // doc durable data across cycle keep: two cycle each +1
  const seen = docs.get('p:cycle:state', { n: -1 });
  assert.equal(seen.n, 2);
  // action/hook/schema all rebuild
  assert.deepEqual(await host.invokeAction('p:cycle', 'ping', {}), { pong: true });
  assert.equal(host.getConfigSchema('p:cycle').token?.type, 'string');
  assert.deepEqual(host.list().find((p) => p.id === 'p:cycle')!.hooks, ['input']);
});

test('old context in disable after disallows continue register/modify:epoch make handle i.e. moment expires', async () => {
  const host = makeHost();
  let stolen: Parameters<NonNullable<PluginDefinition['definePlugin']>>[0] | undefined;
  let stolenDoc: ReturnType<Parameters<NonNullable<PluginDefinition['definePlugin']>>[0]['doc']> | undefined;
  await host.register({
    id: 'p:steal',
    definePlugin: (ctx) => {
      stolen = ctx;
      stolenDoc = ctx.doc('k', { n: 0 });
      stolenDoc.set({ n: 0 }); // cycle inside write base allow value, verify after continue expires reject produces no new write
    },
  });
  await host.disable('p:steal');

  // old context: everything register method reject
  throwsCode(() => stolen!.action({ id: 'x', description: 'x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({}) }), 'plugin_context_closed');
  throwsCode(() => stolen!.hook.onInput(() => undefined), 'plugin_context_closed');
  throwsCode(() => stolen!.configSchema({ a: { type: 'string' } }), 'plugin_context_closed');
  throwsCode(() => stolen!.route({ method: 'GET', path: '/x', handler: () => new Response('x') }), 'plugin_context_closed');
  // old doc handle: read write reject, and not pollute durable layer (still is cycle inside write 0)
  throwsCode(() => stolenDoc!.set({ n: 1 }), 'plugin_context_expired');
  throwsCode(() => stolenDoc!.get(), 'plugin_context_expired');
  assert.equal(docs.get('p:steal:k', { n: -1 }).n, 0);

  // new cycle re- gets doc handle restore normal (re- register after write verify durable layer)
  await host.unregister('p:steal');
  await host.register({
    id: 'p:steal',
    definePlugin: (ctx) => {
      const fresh = ctx.doc('k', { n: 0 });
      fresh.set({ n: 5 });
    },
  });
  assert.equal(docs.get('p:steal:k', { n: -1 }).n, 5);
  void stolen;
});

test('ctx.dataDir is dedicated plugin subdirectory join(root, plugins, id) and created eagerly', async () => {
  const host = makeHost();
  let seen: string | undefined;
  await host.register({
    id: 'builtin:sub',
    definePlugin: (ctx) => {
      seen = ctx.dataDir;
    },
  });
  // Escape `:` as `%3A` (Windows NTFS alternate data stream rule) via pluginDataDirName.
  assert.equal(seen, join(dataDir, 'plugins', pluginDataDirName('builtin:sub')));
  assert.ok(existsSync(seen!), 'plugin data directory should be created at registration');
});

test('disable awaits stop while gating invokeAction/executeTool/runHook; stop failure leaves no fake enabled state', async () => {
  const host = makeHost();
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((res) => (releaseStop = res));
  let stopStarted = false;
  await host.register({
    id: 'p:race',
    definePlugin: (ctx) => {
      ctx.service({
        id: 'svc',
        start: () => {},
        stop: () => {
          stopStarted = true;
          return stopGate;
        },
      });
      ctx.action({
        id: 'ping',
        description: 'x',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        handler: () => ({}),
      });
      ctx.hook.onInput(() => undefined);
    },
  });

  const disabling = host.disable('p:race');
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(stopStarted, 'stop should already have started before await settles');
  // While stopping, new invocations reject and hooks skip the disabling plugin's handlers.
  await assertRejectsCode(() => host.invokeAction('p:race', 'ping', {}), 'plugin_disabled');
  await assertRejectsCode(() => host.executeTool('nope', {}, { conversationId: 1 }), 'unknown_tool');
  const hookResult = await host.runHook('input', makeInput());
  assert.equal(hookResult.action, 'continue');
  releaseStop();
  await disabling;
  assert.equal(host.list().find((p) => p.id === 'p:race')!.enabled, false);
});

test('runHook in disable await during do not by execute: not enabled plugin handler never invoke', async () => {
  const host = makeHost();
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((res) => (releaseStop = res));
  let hookRan = false;
  await host.register({
    id: 'p:dying',
    definePlugin: (ctx) => {
      ctx.service({ id: 'svc', start: () => {}, stop: () => stopGate });
      ctx.hook.onInput(() => {
        hookRan = true;
        return { action: 'continue' };
      });
    },
  });
  const disabling = host.disable('p:dying');
  await new Promise((r) => setTimeout(r, 20));
  // stop await in (enabled still true but phase=deactivating):handler do not execute
  const r = await host.runHook('input', makeInput());
  assert.equal(r.action, 'continue');
  assert.equal(hookRan, false);
  releaseStop();
  await disabling;
});

test('teardown phase hides plugin from action listings immediately even while enabled remains true', async () => {
  const host = makeHost();
  try {
    const stopGate = deferred<void>();
    await host.register({
      id: 'p:tearing-down',
      definePlugin: (ctx) => {
        ctx.service({
          id: 'svc',
          start() {},
          // Pause stop to hold open the teardown window (enabled still true, phase=deactivating)
          stop: () => stopGate.promise,
        });
        ctx.action({
          id: 'ping',
          description: 'probe action',
          inputSchema: { type: 'object', additionalProperties: false },
          outputSchema: { type: 'object', properties: { pong: { type: 'boolean' } }, required: ['pong'], additionalProperties: false },
          handler: () => ({ pong: true }),
        });
      },
    }, { enabled: true });

    assert.equal(host.listActions().filter((a) => a.pluginId === 'p:tearing-down').length, 1);
    const disabling = host.disable('p:tearing-down', { force: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Inside teardown window: enabled stays true while stop finishes, yet listings clear immediately so stopping services receive no new calls
    assert.equal(host.get('p:tearing-down')?.enabled, true, 'enabled stays true during teardown window');
    assert.deepEqual(host.listActions().filter((a) => a.pluginId === 'p:tearing-down'), [], 'listings clear immediately on teardown entry');
    stopGate.resolve();
    await disabling;
    assert.equal(host.get('p:tearing-down')?.enabled, false);
  } finally {
    await host.dispose();
  }
});

test('register route in (definePlugin await suspended)runHook do not execute not enabled plugin handler', async () => {
  const host = makeHost();
  let releaseDefine!: () => void;
  const defineGate = new Promise<void>((res) => (releaseDefine = res));
  let hookRan = false;
  const registering = host.register({
    id: 'p:defining',
    definePlugin: async (ctx) => {
      ctx.hook.onInput(() => {
        hookRan = true;
        return { action: 'continue' };
      });
      await defineGate;
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  const r = await host.runHook('input', makeInput());
  assert.equal(r.action, 'continue');
  assert.equal(hookRan, false);
  releaseDefine();
  await registering;
  // register after completion can execute
  const r2 = await host.runHook('input', makeInput());
  assert.equal(r2.action, 'transform');
  assert.equal(hookRan, true);
});

test('same plugin enable/disable serial: concurrency invoke do not hand over wrong execute', async () => {
  const host = makeHost();
  const order: string[] = [];
  let gateA!: () => void;
  const g = new Promise<void>((r) => (gateA = r));
  await host.register({
    id: 'p:serial',
    definePlugin: (ctx) => {
      void ctx;
    },
  });
  await host.disable('p:serial');

  const enabling = host.enable('p:serial').then(() => order.push('enable-done'));
  const disabling = host.disable('p:serial').then(() => order.push('disable-done'));
  await Promise.all([enabling, disabling]);
  // serial chain guarantee enable-done first at disable-done(after to wait for before)
  assert.deepEqual(order, ['enable-done', 'disable-done']);
  assert.equal(host.list().find((p) => p.id === 'p:serial')!.enabled, false);
  void gateA;
});

test('disable encounter stop failed: state deactivated (do not fake enabled=true) and error such as on throw', async () => {
  const host = makeHost();
  await host.register({
    id: 'p:stopfail',
    definePlugin: (ctx) => {
      ctx.service({ id: 'svc', start: () => {}, stop: () => { throw new Error('stop crash'); } });
    },
  });
  await assertRejectsCode(() => host.disable('p:stopfail'), 'plugin_service_stop_failed');
  // key: do not dimension hold enabled=true but register already empty fake state
  const summary = host.list().find((p) => p.id === 'p:stopfail')!;
  assert.equal(summary.enabled, false);
  assert.deepEqual(summary.actions, []);
  // again disable idempotent succeeded (deactivated directly return)
  await host.disable('p:stopfail');
});

test('disable stop failure: already deactivated, still emits plugin.changed(enabled:false, ui:[]), rethrows original error, expires capabilities', async () => {
  const host = makeHost();
  await host.register(fullPlugin('p:dfail', () => { throw new Error('svc blast'); }));
  assert.equal(host.listUi().length, 2);
  assert.equal(host.listTools().length, 2);
  assert.ok(events.includes('manage:p:dfail:7'));

  const changedBefore = changedPayloads().length;
  let disableDiag: HelmxError | undefined;
  await assert.rejects(host.disable('p:dfail'), (err: unknown) => {
    assert.ok(err instanceof HelmxError, `expected HelmxError, got: ${String(err)}`);
    assert.equal(err.code, 'plugin_service_stop_failed');
    // Diagnostics are JSON-safe: service ID and stop error message survive HTTP serialization.
    const details = err.details as { pluginId: string; stopErrors: Array<{ serviceId: string; error: { message: string } }> };
    assert.equal(details.pluginId, 'p:dfail');
    assert.deepEqual(
      details.stopErrors.map((e) => [e.serviceId, e.error.message]),
      [['svc', 'svc blast']],
    );
    assert.doesNotThrow(() => JSON.stringify(err.details));
    disableDiag = err;
    return true;
  });
  assert.ok(disableDiag instanceof HelmxError);

  // plugin.changed exactly once,enabled:false,ui:[](do not rely reconnect snapshot only then remove UI)
  const changed = changedPayloads();
  assert.equal(changed.length, changedBefore + 1);
  assert.equal(changed.at(-1)!.plugin.id, 'p:dfail');
  assert.equal(changed.at(-1)!.plugin.enabled, false);
  assert.deepEqual(changed.at(-1)!.ui, []);

  // actual state:list/listUi/listTools/action/tool all expires
  assert.deepEqual(host.listUi(), []);
  assert.deepEqual(host.listTools(), []);
  const summary = host.list().find((p) => p.id === 'p:dfail')!;
  assert.equal(summary.enabled, false);
  assert.deepEqual(summary.actions, []);
  assert.deepEqual(summary.tools, []);
  assert.deepEqual(summary.hooks, []);
  await assertRejectsCode(() => host.invokeAction('p:dfail', 'act', {}), 'plugin_disabled');
  await assertRejectsCode(() => host.executeTool('direct_tool', {}, { conversationId: 1 }), 'unknown_tool');

  // host hosting asset in stop failed path same by release
  assert.ok(events.includes('release:p:dfail:7'));

  // again away unregister(deactivated path): per real remove event (enabled:false / ui:[])
  const beforeUnregister = changedPayloads().length;
  await host.unregister('p:dfail');
  assert.equal(changedPayloads().length, beforeUnregister + 1);
  const removed = changedPayloads().at(-1)!;
  assert.equal(removed.plugin.id, 'p:dfail');
  assert.equal(removed.plugin.enabled, false);
  assert.deepEqual(removed.ui, []);
  assert.equal(host.list().find((p) => p.id === 'p:dfail'), undefined);
});

test('unregister stop failure: plugin removed, still emits plugin.changed(enabled:false, ui:[]), rethrows original error', async () => {
  const host = makeHost();
  await host.register(fullPlugin('p:ufail', () => { throw new Error('svc crash'); }));
  assert.equal(host.listUi().length, 2);

  const changedBefore = changedPayloads().length;
  await assert.rejects(host.unregister('p:ufail'), (err: unknown) => {
    assert.ok(err instanceof HelmxError && err.code === 'plugin_service_stop_failed');
    const details = err.details as { stopErrors: Array<{ serviceId: string; error: { message: string } }> };
    assert.deepEqual(
      details.stopErrors.map((e) => [e.serviceId, e.error.message]),
      [['svc', 'svc crash']],
    );
    assert.doesNotThrow(() => JSON.stringify(err.details));
    return true;
  });

  const changed = changedPayloads();
  assert.equal(changed.length, changedBefore + 1);
  assert.equal(changed.at(-1)!.plugin.id, 'p:ufail');
  assert.equal(changed.at(-1)!.plugin.enabled, false);
  assert.deepEqual(changed.at(-1)!.ui, []);

  // Registry entry is already removed
  assert.equal(host.list().find((p) => p.id === 'p:ufail'), undefined);
  assert.deepEqual(host.listUi(), []);
  assert.deepEqual(host.listTools(), []);
  assert.ok(events.includes('release:p:ufail:7'));
});

test('stop and event publish both fail: preserves stop diagnostics (adds eventError) without masking root cause', async () => {
  const stopErr = new Error('stop diagnose');
  // Throw on `plugin.changed` in emitEvent while forwarding other events normally.
  const backend = makeHostApi(events);
  const originalEmit = backend.emitEvent;
  let emitBroken = false;
  backend.emitEvent = (type: string, payload: unknown) => {
    if (emitBroken && type === 'plugin.changed') throw new Error('event pipeline crash');
    originalEmit.call(backend, type, payload);
  };
  const host = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: backend, docs });
  await host.register(fullPlugin('p:double', () => { throw stopErr; }));
  emitBroken = true;

  // Teardown failure stays `HelmxError(plugin_service_stop_failed)` with JSON-safe diagnostics.
  await assert.rejects(host.disable('p:double'), (err: unknown) => {
    assert.ok(err instanceof HelmxError, `expected HelmxError, got: ${String(err)}`);
    assert.equal(err.code, 'plugin_service_stop_failed');
    const details = err.details as {
      stopErrors?: Array<{ serviceId: string; error: { name: string; message: string } }>;
      eventError?: { name: string; message: string };
    };
    const stopDiag = details.stopErrors?.find((e) => e.serviceId === 'svc')?.error;
    assert.equal(stopDiag?.message, 'stop diagnose', 'stop diagnostic preserves original message in details.stopErrors');
    assert.equal(stopDiag?.name, 'Error');
    assert.equal(details.eventError?.message, 'event pipeline crash', 'event publish error aggregate in details.eventError(original message)');
    assert.equal(details.eventError?.name, 'Error');
    // the whole details must can serialization (HTTP error message seal out station hard rule)
    assert.doesNotThrow(() => JSON.stringify(details));
    return true;
  });
  // actual state still: deactivated (event failed do not rollback state, also do not fake report succeeded)
  assert.equal(host.list().find((p) => p.id === 'p:double')!.enabled, false);
});

test('real HTTP bridge:stop failed disable error message seal can serialization can redaction (500 plugin_service_stop_failed),UI event still reach', async () => {
  // real platform AccountService + SecretStash + createHubHandler: verify error message seal truly out obtain remove
  // (redactJsonValue strictly reject Error- - if diagnose not in produce where archive one, this in will change 500 invalid_json_value)
  const auth = new AccountService(dataDir);
  const processTokens = new ProcessTokenAuthority(dataDir);
  const stash = new SecretStash();
  const secretValue = 'sk-stopfail-supersecret';
  stash.addRedaction(secretValue);
  const httpHost = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: makeHostApi(events), docs });
  await httpHost.register(fullPlugin('p:http', () => { throw new Error(`stop failed contains secret ${secretValue}`); }));

  const kernel = {
    dataDir,
    auth,
    processTokens,
    events: { response: () => new Response(null, { status: 500 }) },
    plugins: httpHost,
    stash,
  } as unknown as KernelHttpTarget;
  const handler = createHubHandler(kernel);

  const setup = await handler(new Request('http://127.0.0.1:3202/api/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'pw-stopfail-test' }),
  }));
  assert.equal(setup.status, 200);
  const token = ((await setup.json()) as { token: string }).token;
  const authed = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const changedBefore = changedPayloads().length;
  // POST /api/plugins/:id/disable:500 plugin_service_stop_failed, message seal real serialization succeeded
  const res = await handler(new Request('http://127.0.0.1:3202/api/plugins/p:http/disable', { method: 'POST', headers: authed }));
  assert.equal(res.status, 500);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  const body = (await res.json()) as {
    error: {
      code: string;
      message: string;
      details: { pluginId: string; stopErrors: Array<{ serviceId: string; error: { name: string; message: string } }> };
    };
  };
  assert.equal(body.error.code, 'plugin_service_stop_failed');
  assert.equal(body.error.details.pluginId, 'p:http');
  assert.deepEqual(
    body.error.details.stopErrors.map((e) => [e.serviceId, e.error.name, e.error.message]),
    [['svc', 'Error', 'stop failed contains secret [REDACTED]']],
    'service ID and original stop message keep, secret one by one value redaction',
  );

  // state deactivated and plugin.changed event in error before already reach (enabled:false / ui:[])
  assert.equal(httpHost.list().find((p) => p.id === 'p:http')!.enabled, false);
  assert.equal(changedPayloads().length, changedBefore + 1);
  assert.deepEqual(changedPayloads().at(-1)!.ui, []);
});

test('real HTTP bridge: double failed (stop + event publish) message seal same can serialization and keep double diagnose', async () => {
  const auth = new AccountService(dataDir);
  const processTokens = new ProcessTokenAuthority(dataDir);
  const backend = makeHostApi(events);
  // event pipeline crash:emitEvent in plugin.changed when throws, and stop failed stack add
  const originalEmit = backend.emitEvent;
  let emitBroken = false;
  backend.emitEvent = (type: string, payload: unknown) => {
    if (emitBroken && type === 'plugin.changed') throw new Error('event pipeline crash');
    originalEmit.call(backend, type, payload);
  };
  const httpHost = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: backend, docs });
  await httpHost.register(fullPlugin('p:dbl', () => { throw new Error('stop double failed diagnose'); }));
  emitBroken = true;

  const kernel = {
    dataDir,
    auth,
    processTokens,
    events: { response: () => new Response(null, { status: 500 }) },
    plugins: httpHost,
  } as unknown as KernelHttpTarget;
  const handler = createHubHandler(kernel);
  const setup = await handler(new Request('http://127.0.0.1:3202/api/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'pw-dbl-test' }),
  }));
  const token = ((await setup.json()) as { token: string }).token;

  const res = await handler(new Request('http://127.0.0.1:3202/api/plugins/p:dbl/disable', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  }));
  assert.equal(res.status, 500);
  const body = (await res.json()) as {
    error: {
      code: string;
      details: {
        stopErrors: Array<{ serviceId: string; error: { message: string } }>;
        eventError: { name: string; message: string };
      };
    };
  };
  // main error still is stop failed (do not mask), double diagnose all can serialization and keep original message
  assert.equal(body.error.code, 'plugin_service_stop_failed');
  assert.deepEqual(
    body.error.details.stopErrors.map((e) => [e.serviceId, e.error.message]),
    [['svc', 'stop double failed diagnose']],
  );
  assert.deepEqual(body.error.details.eventError, { name: 'Error', message: 'event pipeline crash' });
  // state still deactivated
  assert.equal(httpHost.list().find((p) => p.id === 'p:dbl')!.enabled, false);
});

test('register/enable/disable/unregister after success plugin.changed event; without state change reject do not', async () => {
  const host = makeHost();
  const changed = () => events.filter((e) => e === 'event:plugin.changed').length;
  await host.register({ id: 'p:ev', definePlugin: () => {} });
  assert.equal(changed(), 1);
  await host.disable('p:ev');
  assert.equal(changed(), 2);
  await host.enable('p:ev');
  assert.equal(changed(), 3);
  await host.unregister('p:ev');
  assert.equal(changed(), 4);

  // reject without state change (missing plugin) does not fabricate change event
  const h2 = makeHost();
  const before = events.length;
  await assertRejectsCode(() => h2.disable('p:none'), 'unknown_plugin');
  await assertRejectsCode(() => h2.unregister('p:none'), 'unknown_plugin');
  assert.equal(events.length, before); // reject not new increase event
});

test('plugin.changed carry ui contribution: enable contains all declaration, deactivate/unload is empty array', async () => {
  const host = makeHost();
  await host.register({
    id: 'p:ui-sync',
    definePlugin: (ctx) => {
      ctx.ui.screen({ id: 'graph', label: 'graph' });
      ctx.ui.sidebarItem({ id: 'home', label: 'main page' });
    },
  });
  const changedEvents = () =>
    eventPayloads
      .filter((e) => e.type === 'plugin.changed')
      .map((e) => e.payload as { plugin: { id: string }; ui: Array<{ surface: string; spec: { id?: string } }> });

  // register (enable) event:ui contains the plugin all contribution
  const registered = changedEvents().at(-1)!;
  assert.equal(registered.plugin.id, 'p:ui-sync');
  assert.deepEqual(
    registered.ui.map((u) => `${u.surface}:${String(u.spec.id)}`).sort(),
    ['screen:graph', 'sidebar.item:home'],
  );

  // deactivate:ui is empty array (frontend rely on single frame remove the plugin all UI, do not rely polling/reconnect)
  await host.disable('p:ui-sync');
  const disabled = changedEvents().at(-1)!;
  assert.equal(disabled.plugin.id, 'p:ui-sync');
  assert.deepEqual(disabled.ui, []);

  // re- enable:ui restore all contribution
  await host.enable('p:ui-sync');
  const enabled = changedEvents().at(-1)!;
  assert.equal(enabled.ui.length, 2);

  // unload:ui again is empty
  await host.unregister('p:ui-sync');
  const unregistered = changedEvents().at(-1)!;
  assert.deepEqual(unregistered.ui, []);

  // only carry this plugin contribution: another plugin event excludes other person UI
  await host.register({
    id: 'p:other',
    definePlugin: (ctx) => {
      ctx.ui.screen({ id: 'other-screen', label: 'another' });
    },
  });
  const other = changedEvents().at(-1)!;
  assert.equal(other.plugin.id, 'p:other');
  assert.ok(other.ui.every((u) => String(u.spec.id) === 'other-screen'));
});

test('rollbackIsolatedPlugin reports isolated enable + teardown failure via redacted emitDiagnostic (standalone and KernelRuntime)', async () => {
  const secret = 'sk-rollback-secret-999';
  const makeBrokenExternal = (id: string): PluginDefinition => ({
    id,
    definePlugin: (ctx) => {
      ctx.service({
        id: `svc-${secret}`,
        start() {},
        reconcile() {
          throw new Error('enable reconcile boom');
        },
        stop() {
          throw new Error(`rollback teardown failed: ${secret}`);
        },
      });
    },
  });

  // 1. Standalone PluginHost wired with redacted emitDiagnostic.
  const standaloneDiagnostics: KernelDiagnosticEvent[] = [];
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: {
      ...makeHostApi(events),
      redact: (text) => text.replaceAll(secret, '[REDACTED]'),
    },
    docs,
    deferServices: true,
    emitDiagnostic: createDiagnosticEmitter({
      sink: (event) => standaloneDiagnostics.push(event),
      redact: (text) => text.replaceAll(secret, '[REDACTED]'),
    }),
  });

  // 2. Full KernelRuntime wires emitDiagnostic into PluginHost with SecretStash redaction.
  const runtimeDir = join(dataDir, 'rt-rollback-diag');
  const runtimeDiagnostics: KernelDiagnosticEvent[] = [];
  const runtime = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    dataDir: runtimeDir,
    cwd: runtimeDir,
    model: 'faux/faux-1',
    models: makeFauxModels().models,
    autoResume: false,
    externalSkillRoots: [],
    onDiagnostic: (event) => runtimeDiagnostics.push(event),
  });

  // Both hosts are closed in `finally`, not via `t.after`: node:test runs the suite's `afterEach` (dataDir cleanup)
  // BEFORE a test's `t.after` hooks, and Windows refuses to unlink state.sqlite while KernelRuntime still holds it
  // open (EBUSY) -- POSIX merely unlinks the open file and hides the leak.
  try {
    await host.register(makeBrokenExternal('ext-rollback-standalone'), { isolateFailure: true });
    await host.start();
    await host.reconcile();

    const summary = host.get('ext-rollback-standalone');
    assert.equal(summary?.enabled, false);
    assert.equal(summary?.status, 'failed');
    assert.equal(summary?.error?.stage, 'enable');

    const standaloneDiag = standaloneDiagnostics.find((d) => d.source === 'plugins.rollback');
    assert.ok(standaloneDiag, 'standalone PluginHost must route rollback teardown error to emitDiagnostic');
    assert.equal(standaloneDiag.level, 'error');
    assert.equal(standaloneDiag.message, 'isolated teardown failed for ext-rollback-standalone');
    assert.ok(standaloneDiag.error?.includes('[REDACTED]'), 'rollback diagnostic error must redact secret');
    assert.equal(standaloneDiag.error?.includes(secret), false, 'secret must not leak in rollback diagnostic error');

    runtime.stash.addRedaction(secret);
    await runtime.plugins.register(makeBrokenExternal('ext-rollback-runtime'), { isolateFailure: true });
    await runtime.start();

    const runtimeDiag = runtimeDiagnostics.find((d) => d.source === 'plugins.rollback');
    assert.ok(runtimeDiag, 'KernelRuntime must route isolated plugin rollback failure through onDiagnostic');
    assert.equal(runtimeDiag.level, 'error');
    assert.equal(runtimeDiag.message, 'isolated teardown failed for ext-rollback-runtime');
    assert.ok(runtimeDiag.error?.includes('[REDACTED]'), 'KernelRuntime rollback diagnostic error must be redacted');
    assert.equal(runtimeDiag.error?.includes(secret), false, 'secret must not leak through KernelRuntime diagnostic sink');
  } finally {
    try {
      await runtime.close();
    } finally {
      await host.dispose();
    }
  }
});

test('pluginDataDirName escapes colons, excludes Windows reserved chars, and preserves colon-free IDs', () => {
  assert.equal(pluginDataDirName('builtin:mentions'), 'builtin%3Amentions');
  assert.equal(pluginDataDirName('builtin:workflow'), 'builtin%3Aworkflow');
  for (const id of ['builtin:mentions', 'builtin:herdr', 'builtin:json-render']) {
    assert.doesNotMatch(pluginDataDirName(id), /[:/\\*?"<>|]/, `${id} directory name contains invalid character`);
  }
  assert.equal(new Set(['builtin:mentions', 'builtin:workflow', 'builtin:memory'].map(pluginDataDirName)).size, 3);
  for (const id of ['demo-external', 'my.plugin-1', 'Some_Plugin']) {
    assert.equal(pluginDataDirName(id), id);
  }
  for (const id of ['test:probe', 'remote:stub-node', 'builtin:herdr']) {
    assert.doesNotMatch(pluginDataDirName(id), /:/, `${id} directory name still contains a colon`);
  }
});
