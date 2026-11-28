/**
 * PluginHost tool, CLI command & core-action tests: cli.command semantic paths, provider-safe tool names,
 * cross-plugin tool/CLI collision guards, concurrent register/enable races, and reserved core:* actions.
 */
import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { HelmxError, type PluginDefinition } from '@helmx/protocol'
import { PluginHost, actionToolAlias, type PluginConfigStore } from '../src/plugins/index.js'
import type { PluginBuildProvider } from '@helmx/protocol'
import {
  MemoryDocStore,
  assertRejectsCode,
  cleanupDir,
  deferred,
  makeTempDir,
} from './helpers.js'
import { createPluginHostFixture, throwsCode } from './helpers/plugins-fixture.js'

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

test('cli.command semantic path: valid declarations propagate to manifest; action id forbids dots', { timeout: 60_000 }, async () => {
  const host = makeHost();
  await host.register({
    id: 'builtin:triggers',
    definePlugin: (ctx) => {
      ctx.action({
        id: 'cron_create',
        description: 'create cron job',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        cli: { command: ['cron', 'create'] },
        handler: () => ({}),
      });
    },
  });
  const manifest = host.listActions().find((a) => a.id === 'cron_create')!;
  assert.deepEqual(manifest.cli?.command, ['cron', 'create']);

  // action id forbids dots because CLI resolution splits qualified names on the first '.'
  const hDot = makeHost();
  await assertRejectsCode(
    () =>
      hDot.register({
        id: 'p:dot-action',
        definePlugin: (ctx) => {
          ctx.action({
            id: 'cron.create',
            description: 'x',
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' },
            handler: () => ({}),
          });
        },
      }),
    'invalid_action_spec',
  );
  assert.equal(hDot.list().length, 0);
  // doc id and service id still permit dots (dot restriction applies only to action ids)
  await hDot.register({
    id: 'p:dot-ok',
    definePlugin: (ctx) => {
      ctx.doc('cron.create', { n: 0 });
      ctx.service({ id: 'tick.keep', start: () => {}, stop: () => {} });
    },
  });
  assert.equal(hDot.list().length, 1);

  const h2 = makeHost();
  await assertRejectsCode(
    () =>
      h2.register({
        id: 'p:bad-cli',
        definePlugin: (ctx) => {
          ctx.action({
            id: 'x',
            description: 'x',
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' },
            cli: { command: [] },
            handler: () => ({}),
          });
        },
      }),
    'invalid_action_spec',
  );
  await assertRejectsCode(
    () =>
      h2.register({
        id: 'p:bad-cli2',
        definePlugin: (ctx) => {
          ctx.action({
            id: 'x',
            description: 'x',
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' },
            cli: { command: ['ok', ''] },
            handler: () => ({}),
          });
        },
      }),
    'invalid_action_spec',
  );
});

test('exposeAsTool derive tool name provider-safe: simulated provider request tool name regex all via', { timeout: 60_000 }, async () => {
  const host = makeHost();
  await host.register({
    id: 'builtin:test',
    definePlugin: (ctx) => {
      ctx.action({
        id: 'do_thing',
        description: 'underscore action',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        exposeAsTool: true,
        handler: () => ({ ok: true }),
      });
      ctx.tool({
        name: 'plain_tool',
        description: 'x',
        inputSchema: { type: 'object' },
        execute: () => 'ok',
      });
    },
  });
  const tools = host.listTools();
  // OpenAI function name constraint:^[a-zA-Z0-9_-]{1,64}$(real provider will reject the rest form)
  const providerToolNameRegex = /^[a-zA-Z0-9_-]{1,64}$/;
  for (const t of tools) {
    assert.match(t.name, providerToolNameRegex, `tool name ${t.name} not via provider regex`);
  }
  const derived = tools.find((t) => t.sourceKind === 'action')!;
  assert.equal(derived.qualifiedId, 'builtin:test.do_thing');
  // alias stable (across host instance same name same id same hash)
  assert.equal(derived.name, actionToolAlias('builtin:test', 'do_thing'));
  // manifest still use original ID:run_action / HTTP / CLI do not subject to alias affect
  assert.equal(host.listActions().find((a) => a.id === 'do_thing')!.pluginId, 'builtin:test');
  // executeTool alias mapping back original action and via schema validate
  assert.deepEqual(await host.executeTool(derived.name, {}, { conversationId: 1 }), { ok: true });
  // all limit set name still can parse
  assert.deepEqual(await host.executeTool('builtin:test.do_thing', {}, { conversationId: 1 }), { ok: true });
});

test('ctx.tool name provider-safe validate: point/over long reject; different long id alias do not collision', { timeout: 60_000 }, async () => {
  const host = makeHost();
  // point and over long can through use id validate but however provider-safe validate
  for (const [i, name] of ['has.dot', 'a'.repeat(65)].entries()) {
    await assertRejectsCode(
      () =>
        host.register({
          id: `p:tn-${i}`,
          definePlugin: (ctx) =>
            void ctx.tool({ name, description: 'x', inputSchema: { type: 'object' }, execute: () => 'ok' }),
        }),
      'invalid_tool_spec',
    );
  }
  // smoke number/space/empty name in through use id validate i.e. refuse (invalid_identifier), same rollback
  for (const [i, name] of ['has:colon', 'has space', ''].entries()) {
    await assertRejectsCode(
      () =>
        host.register({
          id: `p:tn2-${i}`,
          definePlugin: (ctx) =>
            void ctx.tool({ name, description: 'x', inputSchema: { type: 'object' }, execute: () => 'ok' }),
        }),
      'invalid_identifier',
    );
  }
  // legal name normal register (64 cap boundary)
  await host.register({
    id: 'p:tn-ok',
    definePlugin: (ctx) => {
      ctx.tool({ name: 'a'.repeat(64), description: 'x', inputSchema: { type: 'object' }, execute: () => 'ok' });
      ctx.tool({ name: 'ab-01_XY', description: 'x', inputSchema: { type: 'object' }, execute: () => 'ok' });
    },
  });
  assert.equal(host.listTools().length, 2);

  // alias do not collision: two plugin same action id, same plugin different action, cleanse after prefix identical also do not conflict
  const h2 = makeHost();
  await h2.register({
    id: 'p:one',
    definePlugin: (ctx) => {
      ctx.action({ id: 'run', description: 'x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, exposeAsTool: true, handler: () => ({}) });
      ctx.action({ id: 'run_x', description: 'x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, exposeAsTool: true, handler: () => ({}) });
    },
  });
  await h2.register({
    id: 'p:on-e',
    definePlugin: (ctx) => {
      ctx.action({ id: 'run', description: 'x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, exposeAsTool: true, handler: () => ({}) });
    },
  });
  const names = h2.listTools().map((t) => t.name);
  assert.equal(new Set(names).size, names.length); // three alias mutual do not identical
});

test('tool & CLI command uniqueness: rejects kernel/core/intra-plugin collisions at registration and cross-plugin collisions at enable commit', { timeout: 60_000 }, async () => {
  const host = makeHost();
  const emptySchema = { type: 'object', properties: {} } as const;
  try {
    // 1. Kernel tool name collision rejected at registration (ctx.tool and exposeAsTool)
    await assertRejectsCode(
      () =>
        host.register({
          id: 'p:kernel-tool',
          definePlugin(ctx) {
            ctx.tool({ name: 'bash', description: 'shadow bash', inputSchema: emptySchema, execute: () => 'x' });
          },
        }),
      'duplicate_tool_name',
      409,
    );
    await assertRejectsCode(
      () =>
        host.register({
          id: 'p:kernel-action-tool',
          definePlugin(ctx) {
            ctx.action({
              id: 'shadow',
              description: 'shadow run_action',
              inputSchema: emptySchema,
              outputSchema: emptySchema,
              exposeAsTool: { name: 'run_action' },
              handler: () => ({}),
            });
          },
        }),
      'duplicate_tool_name',
      409,
    );

    // 2. Intra-plugin tool collisions (tool+tool, tool+exposeAsTool, exposeAsTool+tool, exposeAsTool+exposeAsTool)
    await assertRejectsCode(
      () =>
        host.register({
          id: 'p:intra-t-t',
          definePlugin(ctx) {
            ctx.tool({ name: 'dup_local', description: 'a', inputSchema: emptySchema, execute: () => 'a' });
            ctx.tool({ name: 'dup_local', description: 'b', inputSchema: emptySchema, execute: () => 'b' });
          },
        }),
      'duplicate_tool_name',
      409,
    );
    await assertRejectsCode(
      () =>
        host.register({
          id: 'p:intra-t-a',
          definePlugin(ctx) {
            ctx.tool({ name: 'shared_fn', description: 'a', inputSchema: emptySchema, execute: () => 'a' });
            ctx.action({
              id: 'op',
              description: 'b',
              inputSchema: emptySchema,
              outputSchema: emptySchema,
              exposeAsTool: { name: 'shared_fn' },
              handler: () => ({}),
            });
          },
        }),
      'duplicate_tool_name',
      409,
    );
    await assertRejectsCode(
      () =>
        host.register({
          id: 'p:intra-a-a',
          definePlugin(ctx) {
            ctx.action({
              id: 'op1',
              description: 'a',
              inputSchema: emptySchema,
              outputSchema: emptySchema,
              exposeAsTool: { name: 'same_exposed' },
              handler: () => ({}),
            });
            ctx.action({
              id: 'op2',
              description: 'b',
              inputSchema: emptySchema,
              outputSchema: emptySchema,
              exposeAsTool: { name: 'same_exposed' },
              handler: () => ({}),
            });
          },
        }),
      'duplicate_tool_name',
      409,
    );

    // 3. Core CLI command collisions (exact, prefix-of-core, subcommand-under-core, default path)
    for (const [slug, pluginId, actionId, command] of [
      ['exact-two', 'p:cli-1', 'a', ['plugins', 'list']],
      ['exact-one', 'p:cli-2', 'a', ['search']],
      ['prefix-core', 'p:cli-3', 'a', ['plugins']],
      ['under-core-two', 'p:cli-4', 'a', ['plugins', 'list', 'all']],
      ['under-core-one', 'p:cli-5', 'a', ['status', 'detail']],
      ['default-path', 'builtin:plugins', 'list', undefined],
    ] as const) {
      await assertRejectsCode(
        () =>
          host.register({
            id: pluginId,
            definePlugin(ctx) {
              ctx.action({
                id: actionId,
                description: slug,
                inputSchema: emptySchema,
                outputSchema: emptySchema,
                ...(command !== undefined ? { cli: { command: [...command] } } : {}),
                handler: () => ({}),
              });
            },
          }),
        'duplicate_cli_command',
        409,
      );
    }

    // 4. Intra-plugin CLI collisions (exact and prefix in both orders)
    await assertRejectsCode(
      () =>
        host.register({
          id: 'p:cli-intra-exact',
          definePlugin(ctx) {
            ctx.action({ id: 'a1', description: 'a1', cli: { command: ['alpha', 'run'] }, inputSchema: emptySchema, outputSchema: emptySchema, handler: () => ({}) });
            ctx.action({ id: 'a2', description: 'a2', cli: { command: ['alpha', 'run'] }, inputSchema: emptySchema, outputSchema: emptySchema, handler: () => ({}) });
          },
        }),
      'duplicate_cli_command',
      409,
    );
    await assertRejectsCode(
      () =>
        host.register({
          id: 'p:cli-intra-prefix',
          definePlugin(ctx) {
            ctx.action({ id: 'a1', description: 'a1', cli: { command: ['alpha', 'run'] }, inputSchema: emptySchema, outputSchema: emptySchema, handler: () => ({}) });
            ctx.action({ id: 'a2', description: 'a2', cli: { command: ['alpha'] }, inputSchema: emptySchema, outputSchema: emptySchema, handler: () => ({}) });
          },
        }),
      'duplicate_cli_command',
      409,
    );

    // 5. Hidden / ui / internal actions and non-colliding sibling subcommands are allowed
    await host.register({
      id: 'p:cli-non-colliding',
      definePlugin(ctx) {
        ctx.action({ id: 'ui_list', description: 'ui', visibility: 'ui', inputSchema: emptySchema, outputSchema: emptySchema, handler: () => ({}) });
        ctx.action({ id: 'hidden_list', description: 'hidden', cli: { hidden: true, command: ['plugins', 'list'] }, inputSchema: emptySchema, outputSchema: emptySchema, handler: () => ({}) });
        ctx.action({ id: 'sibling', description: 'sibling', cli: { command: ['plugins', 'custom-ext'] }, inputSchema: emptySchema, outputSchema: emptySchema, handler: () => ({}) });
      },
    });

    // 6. Cross-plugin tool & CLI collisions rejected at enable commit (never poison listTools()),
    //    while disabled plugins do not reserve global names.
    await host.register(
      {
        id: 'p:tool-holder',
        definePlugin(ctx) {
          ctx.tool({ name: 'global_unique_tool', description: 'holder', inputSchema: emptySchema, execute: () => 'ok' });
          ctx.action({
            id: 'do_thing',
            description: 'holder cli',
            cli: { command: ['team', 'deploy'] },
            inputSchema: emptySchema,
            outputSchema: emptySchema,
            handler: () => ({}),
          });
        },
      },
      { enabled: false },
    );

    // Active plugin succeeds while p:tool-holder is disabled
    await host.register({
      id: 'p:tool-active',
      definePlugin(ctx) {
        ctx.action({
          id: 'deploy',
          description: 'active cli + tool',
          cli: { command: ['team', 'deploy', 'prod'] },
          exposeAsTool: { name: 'global_unique_tool' },
          inputSchema: emptySchema,
          outputSchema: emptySchema,
          handler: () => ({}),
        });
      },
    });
    assert.deepEqual(
      host.listTools().map((t) => t.name),
      ['global_unique_tool'],
    );

    // Enabling p:tool-holder now rejects with 409 duplicate_tool_name and leaves listTools() healthy
    await assertRejectsCode(() => host.enable('p:tool-holder'), 'duplicate_tool_name', 409);
    assert.equal(host.get('p:tool-holder')?.enabled, false);
    assert.deepEqual(
      host.listTools().map((t) => t.name),
      ['global_unique_tool'],
    );

    // Cross-plugin CLI prefix collision (distinct tool name) rejects with 409 duplicate_cli_command
    await host.register(
      {
        id: 'p:cli-prefix-rival',
        definePlugin(ctx) {
          ctx.action({
            id: 'root',
            description: 'rival cli prefix',
            cli: { command: ['team', 'deploy'] },
            inputSchema: emptySchema,
            outputSchema: emptySchema,
            handler: () => ({}),
          });
        },
      },
      { enabled: false },
    );
    await assertRejectsCode(() => host.enable('p:cli-prefix-rival'), 'duplicate_cli_command', 409);
    assert.equal(host.get('p:cli-prefix-rival')?.enabled, false);

    // Disabling active holder releases both tool name and CLI prefix so disabled plugins can enable
    await host.disable('p:tool-active');
    await host.enable('p:tool-holder');
    assert.equal(host.get('p:tool-holder')?.enabled, true);
    assert.deepEqual(
      host.listTools().map((t) => t.name),
      ['global_unique_tool'],
    );
  } finally {
    await host.dispose();
  }
});

test('concurrent enable race with colliding tool or CLI command commits only one winner and rolls back loser', { timeout: 60_000 }, async () => {
  const emptySchema = { type: 'object', properties: {} } as const;
  for (const kind of ['tool', 'cli'] as const) {
    const enabled = new Map<string, boolean>();
    let arrived = 0;
    const gate = deferred();
    const ready = deferred();
    const host = makeHost({
      get: () => ({}),
      set: () => {},
      getEnabled: (id) => enabled.get(id),
      setEnabled: async (id, value) => {
        enabled.set(id, value);
        if (!value) return;
        arrived += 1;
        if (arrived === 2) ready.resolve();
        await gate.promise;
      },
    });
    const makeDef = (id: string): PluginDefinition => ({
      id,
      definePlugin(ctx) {
        if (kind === 'tool') {
          ctx.tool({ name: 'race_shared_tool', description: id, inputSchema: emptySchema, execute: () => id });
        } else {
          ctx.action({
            id: 'op',
            description: id,
            cli: { command: ['racecmd', 'run'] },
            inputSchema: emptySchema,
            outputSchema: emptySchema,
            handler: () => ({}),
          });
        }
      },
    });
    try {
      await host.register(makeDef(`p:race-${kind}-a`), { enabled: false });
      await host.register(makeDef(`p:race-${kind}-b`), { enabled: false });
      const settled = Promise.allSettled([host.enable(`p:race-${kind}-a`), host.enable(`p:race-${kind}-b`)]);
      await ready.promise;
      gate.resolve();
      const results = await settled;
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
      const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!;
      assert.ok(failed.reason instanceof HelmxError);
      assert.equal(failed.reason.status, 409);
      assert.equal(failed.reason.code, kind === 'tool' ? 'duplicate_tool_name' : 'duplicate_cli_command');
      assert.equal(host.list().filter((p) => p.enabled).length, 1);
      assert.doesNotThrow(() => host.listTools());
    } finally {
      gate.resolve();
      await host.dispose();
    }
  }
});

test('concurrent register race with colliding tool or CLI command commits only one winner and rolls back loser', { timeout: 60_000 }, async () => {
  const emptySchema = { type: 'object', properties: {} } as const;
  for (const kind of ['tool', 'cli'] as const) {
    let arrived = 0;
    const gate = deferred();
    const ready = deferred();
    const stopped: string[] = [];
    const host = makeHost();
    await host.start();
    const makeDef = (id: string): PluginDefinition => ({
      id,
      definePlugin(ctx) {
        if (kind === 'tool') {
          ctx.tool({ name: 'reg_race_shared_tool', description: id, inputSchema: emptySchema, execute: () => id });
        } else {
          ctx.action({
            id: 'op',
            description: id,
            cli: { command: ['regrace', 'run'] },
            inputSchema: emptySchema,
            outputSchema: emptySchema,
            handler: () => ({}),
          });
        }
        ctx.service({
          id: 'svc',
          async start() {
            arrived += 1;
            if (arrived === 2) ready.resolve();
            await gate.promise;
          },
          stop() {
            stopped.push(id);
          },
        });
      },
    });
    try {
      const settled = Promise.allSettled([
        host.register(makeDef(`p:reg-race-${kind}-a`), { enabled: true }),
        host.register(makeDef(`p:reg-race-${kind}-b`), { enabled: true }),
      ]);
      await ready.promise;
      gate.resolve();
      const results = await settled;
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
      const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!;
      assert.ok(failed.reason instanceof HelmxError);
      assert.equal(failed.reason.status, 409);
      assert.equal(failed.reason.code, kind === 'tool' ? 'duplicate_tool_name' : 'duplicate_cli_command');
      const enabledPlugins = host.list().filter((p) => p.enabled);
      assert.equal(enabledPlugins.length, 1);
      assert.equal(stopped.length, 1, 'loser service must be stopped during rollback');
      assert.notEqual(stopped[0], enabledPlugins[0]!.id);
      assert.doesNotThrow(() => host.listTools());
      assert.doesNotThrow(() => host.listActions());
    } finally {
      gate.resolve();
      await host.dispose();
    }
  }
});

test('PluginHost.registerCoreAction: reserves core:* namespace, stays invisible in plugin listings, and rejects core:* plugin registrations', { timeout: 60_000 }, async () => {
  const host = makeHost();
  try {
    // Standalone PluginHost starts with zero core actions.
    assert.deepEqual(host.listActions(), []);
    assert.deepEqual(host.list(), []);

    // Plugin registration and external loader must reject reserved `core:*` IDs.
    await assertRejectsCode(
      () => host.register({ id: 'core:spoof', definePlugin: () => {} }),
      'invalid_plugin_definition',
    );
    throwsCode(
      () =>
        host.registerFailed({
          id: 'core:spoof',
          error: { code: 'boom', message: 'boom', stage: 'load' },
        }),
      'invalid_plugin_definition',
    );
    const { assertExternalDefinition } = await import('../src/plugins/external-loader.js');
    throwsCode(
      () => assertExternalDefinition({ id: 'core:evil', definePlugin: () => {} }, '/tmp/fake-ext'),
      'invalid_plugin_definition',
    );

    // registerCoreAction rejects non-`core:` or malformed owner IDs.
    const emptySchema = { type: 'object', properties: {}, additionalProperties: false };
    for (const badOwner of ['', 'builtin:foo', 'custom', 'core:', 'core:bad.name', 'core:a:b']) {
      throwsCode(
        () =>
          host.registerCoreAction(badOwner, {
            id: 'ping',
            description: 'ping',
            inputSchema: emptySchema,
            outputSchema: emptySchema,
            handler: () => ({}),
          }),
        'invalid_core_action_owner',
      );
    }

    // Registration-time core CLI command contract:
    // - public non-hidden core actions must declare cli.command in CORE_CLI_COMMAND_PATHS;
    // - any declared cli.command not in CORE_CLI_COMMAND_PATHS is rejected (even when hidden: true);
    // - exposeAsTool is forbidden on core:* actions.
    throwsCode(
      () =>
        host.registerCoreAction('core:demo', {
          id: 'missing_cli',
          description: 'missing cli.command',
          inputSchema: emptySchema,
          outputSchema: emptySchema,
          handler: () => ({}),
        }),
      'invalid_action_spec',
    );
    throwsCode(
      () =>
        host.registerCoreAction('core:demo', {
          id: 'bogus_cli',
          description: 'bogus cli.command',
          cli: { command: ['demo', 'echo'] },
          inputSchema: emptySchema,
          outputSchema: emptySchema,
          handler: () => ({}),
        }),
      'invalid_action_spec',
    );
    throwsCode(
      () =>
        host.registerCoreAction('core:demo', {
          id: 'bogus_hidden_cli',
          description: 'bogus hidden cli.command',
          cli: { hidden: true, command: ['demo', 'echo'] },
          inputSchema: emptySchema,
          outputSchema: emptySchema,
          handler: () => ({}),
        }),
      'invalid_action_spec',
    );
    throwsCode(
      () =>
        host.registerCoreAction('core:demo', {
          id: 'tool_forbidden',
          description: 'exposeAsTool forbidden',
          exposeAsTool: true,
          cli: { command: ['status'] },
          inputSchema: emptySchema,
          outputSchema: emptySchema,
          handler: () => ({}),
        }),
      'invalid_action_spec',
    );

    // Valid core actions (matching static CORE_CLI_COMMAND_PATHS, including shared static commands
    // and intentionally hidden CLI-less core actions) are callable via prepareAction/invokeAction
    // and visible in listActions, while invisible in list()/get()/listManifests()/listTools().
    host.registerCoreAction('core:demo', {
      id: 'echo',
      description: 'Echo value',
      idempotent: true,
      exposeToPrompt: false,
      cli: { command: ['status'] },
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { echoed: { type: 'string' } },
        required: ['echoed'],
      },
      handler: (input: { text: string }) => ({ echoed: input.text }),
    });
    host.registerCoreAction('core:demo', {
      id: 'echo_shared',
      description: 'Second action mapped to same static core CLI command',
      idempotent: true,
      exposeToPrompt: false,
      cli: { command: ['status'] },
      inputSchema: emptySchema,
      outputSchema: emptySchema,
      handler: () => ({}),
    });
    host.registerCoreAction('core:demo', {
      id: 'internal_only',
      description: 'Core action with no static CLI counterpart',
      exposeToPrompt: false,
      cli: { hidden: true },
      inputSchema: emptySchema,
      outputSchema: emptySchema,
      handler: () => ({}),
    });

    assert.equal(host.list().length, 0);
    assert.equal(host.get('core:demo'), undefined);
    assert.equal(host.listManifests().length, 0);
    assert.equal(host.listTools().length, 0);
    assert.deepEqual(
      host.listActions().map((m) => `${m.pluginId}.${m.id}`),
      ['core:demo.echo', 'core:demo.echo_shared', 'core:demo.internal_only'],
    );
    assert.deepEqual(host.prepareAction('core:demo', 'echo', { text: 'hi' }), { idempotent: true });
    assert.deepEqual(await host.invokeAction('core:demo', 'echo', { text: 'hi' }), { echoed: 'hi' });
  } finally {
    await host.dispose();
  }
  throwsCode(() => host.listActions(), 'plugin_host_disposed');
  await assertRejectsCode(() => host.invokeAction('core:demo', 'echo', { text: 'hi' }), 'plugin_host_disposed');
});
