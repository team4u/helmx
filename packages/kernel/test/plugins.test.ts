/**
 * PluginHost core tests: HookPipeline ordering/results, action bus schemas, LocalizedText display copy,
 * configSchema validation, $async schema precompilation, and hook payload boundary tightening.
 */
import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { HelmxError, type PluginConfigFieldSchema, type PluginDefinition } from '@helmx/protocol'
import { PluginHost, validatePluginInput, type PluginConfigStore } from '../src/plugins/index.js'
import { HookPipeline } from '../src/plugins/hooks.js'
import type { PluginBuildProvider } from '@helmx/protocol'
import { MemoryDocStore, assertRejectsCode, cleanupDir, makeTempDir } from './helpers.js'
import { createPluginHostFixture, makeConversation, makeInput, throwsCode } from './helpers/plugins-fixture.js'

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

test('priority and same priority register order: high priority first run, same priority by register order', { timeout: 60_000 }, async () => {
  const host = makeHost();
  const order: string[] = [];
  await host.register({
    id: 'p:a',
    definePlugin: (ctx) => {
      ctx.hook.onInput(() => {
        order.push('a-p0');
        return { action: 'continue' };
      });
      ctx.hook.onInput(
        () => {
          order.push('a-p10');
          return { action: 'continue' };
        },
        { priority: 10 },
      );
    },
  });
  await host.register({
    id: 'p:b',
    definePlugin: (ctx) => {
      ctx.hook.onInput(
        () => {
          order.push('b-p10');
          return { action: 'continue' };
        },
        { priority: 10 },
      );
    },
  });
  await host.runHook('input', makeInput());
  assert.deepEqual(order, ['a-p10', 'b-p10', 'a-p0']);
});

test('transform.value pass downstream: after continue handle see to change write after payload', { timeout: 60_000 }, async () => {
  const host = makeHost();
  const seen: string[] = [];
  await host.register({
    id: 'p:route',
    definePlugin: (ctx) => {
      ctx.hook.onInput(
        (p) => ({ action: 'transform', value: { ...p, input: { ...p.input, text: 'rewritten' } } }),
        { priority: 10 },
      );
      ctx.hook.onInput((p) => {
        seen.push(`low:${p.input.text}`);
        return { action: 'continue' };
      });
    },
  });
  const result = await host.runHook('input', makeInput());
  assert.equal(result.action, 'transform');
  if (result.action === 'transform') {
    assert.equal(result.value.input.text, 'rewritten');
  }
  assert.deepEqual(seen, ['low:rewritten']);
});

test('handled short route: after continue handle do not execute, by default behavior by take over', { timeout: 60_000 }, async () => {
  const host = makeHost();
  let downstreamRan = false;
  await host.register({
    id: 'p:gate',
    definePlugin: (ctx) => {
      ctx.hook.onInput(
        () => ({ action: 'handled', result: { dropped: true } }),
        { priority: 10 },
      );
      ctx.hook.onInput(() => {
        downstreamRan = true;
        return { action: 'continue' };
      });
    },
  });
  const result = await host.runHook('input', makeInput());
  assert.deepEqual(result, { action: 'handled', result: { dropped: true } });
  assert.equal(downstreamRan, false);
});

test('input block carry reason short route; block missing reason explicit errors', { timeout: 60_000 }, async () => {
  const inputBlockedHost = makeHost();
  await inputBlockedHost.register({
    id: 'p:input-guard',
    definePlugin: (ctx) => {
      ctx.hook.onInput((p) =>
        p.input.text.startsWith('/swarm') ? { action: 'block', reason: 'ineligible conversation' } : { action: 'continue' },
      );
    },
  });
  const inputBlocked = await inputBlockedHost.runHook('input', {
    conversationId: 1,
    input: { id: 'i1', text: '/swarm task', origin: 'human', createdAt: 1 },
  });
  assert.deepEqual(inputBlocked, { action: 'block', reason: 'ineligible conversation' });

  const host2 = makeHost();
  await host2.register({
    id: 'p:bad-block',
    definePlugin: (ctx) => {
      ctx.hook.onInput(() => ({ action: 'block', reason: '' }) as never);
    },
  });
  await assert.rejects(
    host2.runHook('input', makeInput()),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError);
      assert.equal(err.code, 'invalid_hook_result');
      assert.equal(err.status, 500);
      return true;
    },
  );
});

test('before_turn return block explicit invalid_hook_result;turn_settled block rotate exception isolated alert do not block assert downstream', { timeout: 60_000 }, async () => {
  const host = makeHost();
  await host.register({
    id: 'p:illegal',
    definePlugin: (ctx) => {
      ctx.hook.onBeforeTurn(() => ({ action: 'block', reason: 'not allowed' }) as never);
    },
  });
  await assert.rejects(
    host.runHook('before_turn', {
      conversation: makeConversation(1),
      inputs: [],
      tools: [],
      sections: [],
      messages: [],
    }),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError);
      assert.equal(err.code, 'invalid_hook_result');
      return true;
    },
  );

  // turn_settled for unsupported action (block) do single plugin exception isolated: notification alert,
  // do not block assert downstream plugin compute handle, also do not to on throws.
  const host2 = makeHost();
  const settled: string[] = [];
  await host2.register({
    id: 'p:settle-bad',
    definePlugin: (ctx) => {
      ctx.hook.onTurnSettled(() => ({ action: 'block', reason: 'not allowed' }) as never, { priority: 10 });
    },
  });
  await host2.register({
    id: 'p:settle-ok',
    definePlugin: (ctx) => {
      ctx.hook.onTurnSettled(() => {
        settled.push('ok');
        return { action: 'continue' };
      });
    },
  });
  const result = await host2.runHook('turn_settled', {
    conversation: makeConversation(1),
    inputs: [],
    outcome: 'completed',
    settledAt: 1,
  });
  assert.equal(result.action, 'transform');
  assert.deepEqual(settled, ['ok'], 'downstream turn_settled handle per common execute');
  const notified = eventPayloads.filter((e) => e.type === 'notification');
  assert.equal(notified.length, 1, 'exception plugin receives a warning alert');
  const payload = notified[0]!.payload as { level: string; title: string };
  assert.equal(payload.level, 'warning');
  assert.match(payload.title, /p:settle-bad turn compute hook exception/);
});

test('hook return undefined etc. price continue;transform missing value / break must want field / unknown action all explicit errors', { timeout: 60_000 }, async () => {
  const host = makeHost();
  await host.register({
    id: 'p:void',
    definePlugin: (ctx) => {
      ctx.hook.onInput(() => undefined);
    },
  });
  const ok = await host.runHook('input', makeInput());
  assert.equal(ok.action, 'transform'); // pipeline only void handle, payload original pass out

  // transform missing value
  const h2 = makeHost();
  await h2.register({
    id: 'p:no-value',
    definePlugin: (ctx) => {
      ctx.hook.onInput(() => ({ action: 'transform' }) as never);
    },
  });
  await assertRejectsCode(() => h2.runHook('input', makeInput()), 'invalid_hook_result');

  // transform break must want field (input.id by delete)
  const h3 = makeHost();
  await h3.register({
    id: 'p:break',
    definePlugin: (ctx) => {
      ctx.hook.onInput((p) => {
        const broken = { ...p, input: { ...p.input, id: '' } };
        return { action: 'transform', value: broken };
      });
    },
  });
  await assert.rejects(h3.runHook('input', makeInput()), (err: unknown) => {
    assert.ok(err instanceof HelmxError);
    assert.equal(err.code, 'invalid_hook_result');
    return true;
  });

  // unknown action
  const h4 = makeHost();
  await h4.register({
    id: 'p:unknown-action',
    definePlugin: (ctx) => {
      ctx.hook.onInput(() => ({ action: 'resend' }) as never);
    },
  });
  await assertRejectsCode(() => h4.runHook('input', makeInput()), 'invalid_hook_result');
});

test('hook execute throw exception: wrap hook_execution_failed and not silently', { timeout: 60_000 }, async () => {
  const host = makeHost();
  await host.register({
    id: 'p:throw',
    definePlugin: (ctx) => {
      ctx.hook.onInput(() => {
        throw new Error('plugin internal crash');
      });
    },
  });
  await assert.rejects(
    host.runHook('input', {
      conversationId: 1,
      input: { id: 'i1', text: 'hi', origin: 'human', createdAt: 1 },
    }),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError);
      assert.equal(err.code, 'hook_execution_failed');
      assert.equal(err.status, 500);
      assert.match(err.message, /plugin internal crash/);
      return true;
    },
  );
});

test('HookPipeline: concurrent add+sort during run() never re-orders active iteration array (no skip/duplicate)', { timeout: 60_000 }, async () => {
  const pipeline = new HookPipeline('input');
  const calls: string[] = [];
  const payload = {
    conversationId: 1,
    input: { id: 'i1', text: 'x', origin: 'human' as const, createdAt: 1 },
  };

  pipeline.add('p:a', async () => {
    calls.push('a');
    // Register a higher-priority hook mid-iteration and trigger sort path (simulates another runHook calling entries())
    pipeline.add('p:c', () => { calls.push('c'); }, 10);
    pipeline.entries();
    return { action: 'continue' as const };
  });
  pipeline.add('p:b', () => {
    calls.push('b');
    return { action: 'continue' as const };
  });

  await pipeline.run(payload);
  assert.deepEqual(calls, ['a', 'b']);

  // Next round: high-priority hook c runs first
  await pipeline.run(payload);
  assert.deepEqual(calls, ['a', 'b', 'c', 'a', 'b']);
});

test('invokeAction: reference validation failed 400 validation_error, output violate about 500 invalid_plugin_output', { timeout: 60_000 }, async () => {
  const host = makeHost();
  await host.register({
    id: 'builtin:demo',
    definePlugin: (ctx) => {
      ctx.action({
        id: 'echo',
        description: 'back visible',
        inputSchema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
        },
        outputSchema: { type: 'object', properties: { greeting: { type: 'string' } }, required: ['greeting'] },
        handler: (input: { name: string }) => ({ greeting: `hello ${input.name}` }),
      });
      ctx.action({
        id: 'bad-output',
        description: 'output violate about',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object', properties: { must: { type: 'number' } }, required: ['must'] },
        handler: () => ({ must: 'not-a-number' }) as never,
      });
    },
  });

  const ok = (await host.invokeAction('builtin:demo', 'echo', { name: 'helmx' })) as { greeting: string };
  assert.equal(ok.greeting, 'hello helmx');

  await assert.rejects(host.invokeAction('builtin:demo', 'echo', {}), (err: unknown) => {
    assert.ok(err instanceof HelmxError);
    assert.equal(err.code, 'validation_error');
    assert.equal(err.status, 400);
    return true;
  });

  await assert.rejects(host.invokeAction('builtin:demo', 'bad-output', {}), (err: unknown) => {
    assert.ok(err instanceof HelmxError);
    assert.equal(err.code, 'invalid_plugin_output');
    assert.equal(err.status, 500);
    return true;
  });

  await assert.rejects(host.invokeAction('builtin:demo', 'missing', {}), (err: unknown) => {
    assert.ok(err instanceof HelmxError);
    assert.equal(err.code, 'unknown_action');
    assert.equal(err.status, 404);
    return true;
  });
});

test('parseQualifiedActionId:pluginId contains ":" when by first "." correct split', { timeout: 60_000 }, () => {
  assert.deepEqual(PluginHost.parseQualifiedActionId('builtin:mentions.list_mentionable'), {
    pluginId: 'builtin:mentions',
    actionId: 'list_mentionable',
  });
  assert.deepEqual(PluginHost.parseQualifiedActionId('triggers.cron.create'), {
    pluginId: 'triggers',
    actionId: 'cron.create',
  });
  assert.throws(() => PluginHost.parseQualifiedActionId('no-dot'), HelmxError);
  assert.throws(() => PluginHost.parseQualifiedActionId('trailing.'), HelmxError);
});

test('listActions / listTools:manifest field accurate,exposeAsTool action derive tool', { timeout: 60_000 }, async () => {
  const host = makeHost();
  await host.register({
    id: 'builtin:mixed',
    definePlugin: (ctx) => {
      ctx.action({
        id: 'visible',
        description: 'direct throw tool',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        exposeAsTool: true,
        handler: () => ({}),
      });
      ctx.action({
        id: 'hidden_tool',
        description: 'via run_action invoke',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        handler: () => ({}),
      });
      ctx.tool({
        name: 'dedicated_tool',
        description: 'dedicated use tool',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        execute: () => 'ok',
      });
    },
  });

  const actions = host.listActions();
  assert.equal(actions.length, 2);
  const visible = actions.find((a) => a.id === 'visible')!;
  assert.equal(visible.pluginId, 'builtin:mixed');
  assert.equal(visible.id, 'visible');
  assert.equal(visible.exposeAsTool, true);

  const tools = host.listTools();
  const names = tools.map((t) => t.name);
  assert.ok(names.includes('dedicated_tool'));
  // action derive tool use provider-safe alias (excludes ':'/'.'),manifest still all limit set ID
  const derived = tools.find((t) => t.sourceKind === 'action')!;
  assert.equal(derived.qualifiedId, 'builtin:mixed.visible');
  assert.match(derived.name, /^[A-Za-z0-9_-]{1,64}$/);
  assert.ok(!derived.name.includes(':') && !derived.name.includes('.'));
  assert.ok(!names.includes('builtin:mixed.hidden_tool'));

  // executeTool away derive action: alias and all limit set name all can, input via the same schema validate
  const r = await host.executeTool(derived.name, {}, { conversationId: 1 });
  assert.deepEqual(r, {});
  const r2 = await host.executeTool('builtin:mixed.visible', {}, { conversationId: 1 });
  assert.deepEqual(r2, {});
  await assert.rejects(
    host.executeTool('dedicated_tool', { q: 123 }, { conversationId: 1 }),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError);
      assert.equal(err.code, 'validation_error');
      return true;
    },
  );
});

test('action declaration missing inputSchema/outputSchema in register boundary explicit reject', { timeout: 60_000 }, async () => {
  const host = makeHost();
  await assert.rejects(
    host.register({
      id: 'p:bad-schema',
      definePlugin: (ctx) => {
        ctx.action({
          id: 'x',
          description: 'missing schema',
          inputSchema: undefined as never,
          outputSchema: { type: 'object' },
          handler: () => ({}),
        });
      },
    }),
    (err: unknown) => {
      assert.ok(err instanceof HelmxError);
      assert.equal(err.code, 'invalid_action_spec');
      return true;
    },
  );
  // register failed i.e. rollback: do not appear in manifest
  assert.equal(host.list().length, 0);
});

test('definition display copy: name/description LocalizedText one rule at register boundary, no builtin ID special-casing', { timeout: 60_000 }, async () => {
  const host = makeHost();
  const badCopy: unknown[] = [
    '', '   ', 42, true, null, [], {},
    { fr: 'x' }, { 'zh-cn': 'x' }, { en: 1 }, { en: '' }, { en: 'Hi', 'zh-CN': ' ' },
  ];
  // builtin: and external (colon-free) ids follow the exact same display-copy guard
  for (const id of ['builtin:copy-demo', 'copy-demo']) {
    for (const field of ['name', 'description'] as const) {
      for (const value of badCopy) {
        await assert.rejects(
          host.register({ id, [field]: value, definePlugin: () => {} } as unknown as PluginDefinition),
          (err: unknown) => {
            assert.ok(err instanceof HelmxError, `expected HelmxError for ${field}=${JSON.stringify(value)}`);
            assert.equal(err.code, 'invalid_plugin_definition');
            assert.ok(err.message.includes(field), `message should locate field ${field}:${err.message}`);
            return true;
          },
        );
      }
    }
  }
  assert.equal(host.list().length, 0, 'failed registrations leave no summary behind (rollback)');

  // valid display copy registers fine: plain strings and supported-locale maps both accepted
  await host.register({
    id: 'builtin:copy-demo',
    name: { en: 'Demo', 'zh-CN': '演示' },
    description: 'demo plugin',
    definePlugin: () => {},
  });
  await host.register({
    id: 'copy-demo-ext',
    name: 'Plain',
    description: { en: 'desc', 'zh-CN': '描述' },
    definePlugin: () => {},
  });
  // name/description stay optional: omitting them falls back to the id for display
  await host.register({ id: 'copy-demo-min', definePlugin: () => {} });

  const summaries = host.list();
  const builtin = summaries.find((s) => s.id === 'builtin:copy-demo')!;
  const external = summaries.find((s) => s.id === 'copy-demo-ext')!;
  const minimal = summaries.find((s) => s.id === 'copy-demo-min')!;
  // raw localized shape passes through to the summary (no locale coercion at the kernel boundary)
  assert.deepEqual(builtin.name, { en: 'Demo', 'zh-CN': '演示' });
  assert.deepEqual(builtin.description, 'demo plugin');
  assert.deepEqual(external.name, 'Plain');
  assert.deepEqual(external.description, { en: 'desc', 'zh-CN': '描述' });
  assert.equal(minimal.name, 'copy-demo-min');
  assert.equal(minimal.description, undefined);
});

test('ctx.configSchema: label/description display copy validated at declaration (invalid_config_schema)', { timeout: 60_000 }, async () => {
  const host = makeHost();
  const badCopy: unknown[] = [
    '', '   ', 42, true, null, [], { fr: 'x' }, { 'zh-cn': 'x' }, { en: 1 }, { en: '' }, { en: 'Hi', 'zh-CN': ' ' },
  ];
  for (const copyField of ['label', 'description'] as const) {
    for (const value of badCopy) {
      await assert.rejects(
        host.register({
          id: `p:cfg-copy-${copyField}`,
          definePlugin: (ctx) => {
            ctx.configSchema({ token: { type: 'string', [copyField]: value } as unknown as PluginConfigFieldSchema });
          },
        }),
        (err: unknown) => {
          assert.ok(err instanceof HelmxError, `expected HelmxError for ${copyField}=${JSON.stringify(value)}`);
          assert.equal(err.code, 'invalid_config_schema');
          assert.ok(err.message.includes(copyField), `message should locate field ${copyField}:${err.message}`);
          return true;
        },
      );
    }
  }
  assert.equal(host.list().length, 0, 'failed registrations leave no summary behind (rollback)');

  // valid declarations pass: plain string label + localized map description, raw shape preserved
  await host.register({
    id: 'p:cfg-copy-ok',
    definePlugin: (ctx) => {
      ctx.configSchema({
        token: {
          type: 'string',
          label: { en: 'Token', 'zh-CN': '令牌' },
          description: 'API token for upstream service',
        },
        model: {
          type: 'string',
          format: 'model',
          default: '',
          label: { en: 'Model', 'zh-CN': '模型' },
        },
        node: {
          type: 'string',
          format: 'node',
          default: 'local',
          label: { en: 'Node', 'zh-CN': '节点' },
        },
        profile: {
          type: 'string',
          format: 'profile',
          default: '',
          label: { en: 'Profile', 'zh-CN': 'Profile' },
        },
      });
    },
  });
  assert.deepEqual(host.getConfigSchema('p:cfg-copy-ok').token, {
    type: 'string',
    label: { en: 'Token', 'zh-CN': '令牌' },
    description: 'API token for upstream service',
  });
  assert.equal(host.getConfigSchema('p:cfg-copy-ok').model?.format, 'model');
  assert.equal(host.getConfigSchema('p:cfg-copy-ok').node?.format, 'node');
  assert.equal(host.getConfigSchema('p:cfg-copy-ok').profile?.format, 'profile');

  // format is a closed host enum, string fields only; unknown format or non-string rejects explicitly
  for (const badField of [
    { type: 'number', format: 'model' },
    { type: 'number', format: 'node' },
    { type: 'string', format: 'unknown' },
    { type: 'string', format: 'model', enum: ['m1'] },
    { type: 'boolean', enum: ['true'] },
    { type: 'string', secret: true, enum: ['s1'] },
    { type: 'string[]', secret: true },
    { type: 'string', enum: [] },
    { type: 'string', enum: ['a', 'a'] },
    { type: 'string', enum: ['a', 'b'], default: 'c' },
    { type: 'string[]', enum: ['a', 'b'], default: ['a', 'c'] },
    { type: 'string[]', default: 'not-array' },
    { type: 'number', enum: [1, 2], integer: true, default: 3 },
  ] as unknown as PluginConfigFieldSchema[]) {
    await assert.rejects(
      host.register({
        id: `p:cfg-bad-${Math.random().toString(36).slice(2)}`,
        definePlugin: (ctx) => {
          ctx.configSchema({ target: badField });
        },
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_config_schema',
    );
  }

  // enum and string[] declarations succeed, clone defaults safely, and project into PluginManifestProjection
  await host.register({
    id: 'p:cfg-enum-arr',
    definePlugin: (ctx) => {
      ctx.configSchema({
        mode: { type: 'string', enum: ['fast', 'balanced'], default: 'fast' },
        retries: { type: 'number', enum: [1, 2, 4], integer: true, minimum: 1, maximum: 4, default: 2 },
        tags: { type: 'string[]', default: ['alpha'] },
        channels: { type: 'string[]', enum: ['cron', 'webhook', 'manual'], default: ['cron'] },
      });
    },
  });
  const cfg = host.getConfig('p:cfg-enum-arr');
  assert.deepEqual(cfg, { mode: 'fast', retries: 2, tags: ['alpha'], channels: ['cron'] });
  // Mutating returned array default must not corrupt schema defaults on subsequent reads.
  (cfg['tags'] as string[]).push('mutated');
  assert.deepEqual(host.getConfig('p:cfg-enum-arr')['tags'], ['alpha']);

  const manifest = host.getManifest('p:cfg-enum-arr');
  assert.deepEqual(manifest.configFields, [
    { key: 'channels', type: 'string[]', secret: false, required: false, enum: ['cron', 'webhook', 'manual'], default: ['cron'] },
    { key: 'mode', type: 'string', secret: false, required: false, enum: ['fast', 'balanced'], default: 'fast' },
    { key: 'retries', type: 'number', secret: false, required: false, enum: [1, 2, 4], default: 2, minimum: 1, maximum: 4, integer: true },
    { key: 'tags', type: 'string[]', secret: false, required: false, default: ['alpha'] },
  ]);
  await host.dispose();
});

test('action declaration with $async schema fails immediately at register boundary (invalid_plugin_schema) with full rollback', { timeout: 60_000 }, async () => {
  const host = makeHost();
  await assertRejectsCode(
    () =>
      host.register({
        id: 'p:async-schema',
        definePlugin: (ctx) => {
          ctx.action({
            id: 'a',
            description: 'x',
            inputSchema: { type: 'object', $async: true },
            outputSchema: { type: 'object' },
            handler: () => ({}),
          });
        },
      }),
    'invalid_plugin_schema',
  );
  assert.equal(host.list().length, 0);

  // Uncompilable schema also rolls back at register boundary instead of waiting for first invocation
  await assertRejectsCode(
    () =>
      host.register({
        id: 'p:bad-schema2',
        definePlugin: (ctx) => {
          ctx.action({
            id: 'a',
            description: 'x',
            inputSchema: { type: 'quux' } as never,
            outputSchema: { type: 'object' },
            handler: () => ({}),
          });
        },
      }),
    'invalid_plugin_schema',
  );
  assert.equal(host.list().length, 0);
});

test('$async schema passed directly to validatePluginInput still rejects invalid input rather than treating Promise as truthy', { timeout: 60_000 }, async () => {
  // An $async validator would return a Promise; boolean checks would mistakenly accept them as truthy.
  // Verify direct calls reject invalid input synchronously as well as at compile time.
  const schema = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], $async: true } as never;
  throwsCode(() => validatePluginInput('p', 'a', schema, { n: 'not-a-number' }), 'invalid_plugin_schema');
});

test('model allows empty string: without model config root conversation also can before_turn validate', { timeout: 60_000 }, async () => {
  const host = makeHost();
  let ran = false;
  await host.register({
    id: 'p:bt',
    definePlugin: (ctx) => {
      ctx.hook.onBeforeTurn(() => {
        ran = true;
      });
    },
  });
  const conv = makeConversation(1);
  conv.model = ''; // not config model conversation
  // do not throw invalid_hook_result and hook normal execute
  const r = await host.runHook('before_turn', { conversation: conv, inputs: [], tools: [], sections: [], messages: [] });
  assert.equal(r.action, 'transform');
  assert.equal(ran, true);
});

test('hook number field tight: non- integer/negative id/negative seq reject, legal empty text by default data via', { timeout: 60_000 }, async () => {
  const host = makeHost();
  // drive plugin: payload validate only for actual reference and pipeline execute
  await host.register({
    id: 'p:drive',
    definePlugin: (ctx) => {
      ctx.hook.onBeforeTurn(() => undefined);
      ctx.hook.onInput(() => undefined);
    },
  });
  const expectInvalid = async (operation: Promise<unknown>) => {
    await assert.rejects(operation, (err: unknown) => {
      assert.ok(err instanceof HelmxError);
      assert.equal(err.code, 'invalid_hook_result');
      return true;
    });
  };
  // conversation.id must positive integer;seq class field non- negative integer
  await expectInvalid(
    host.runHook('before_turn', { conversation: { ...makeConversation(1), id: 1.5 }, inputs: [], tools: [], sections: [], messages: [] }),
  );
  await expectInvalid(
    host.runHook('before_turn', { conversation: { ...makeConversation(1), id: 0 }, inputs: [], tools: [], sections: [], messages: [] }),
  );
  await expectInvalid(
    host.runHook('before_turn', { conversation: { ...makeConversation(1), stateChangeSeq: -1 }, inputs: [], tools: [], sections: [], messages: [] }),
  );
  await expectInvalid(
    host.runHook('input', { conversationId: 1, input: { id: 'i', text: 'hi', origin: 'human', createdAt: -1 } }),
  );
  await expectInvalid(
    host.runHook('input', { conversationId: 1.5, input: { id: 'i', text: 'hi', origin: 'human', createdAt: 1 } }),
  );

  // legal empty text(by default data) do not reject: only type validate do not force non-empty;createdAt=0 legal
  const ok = await host.runHook('input', { conversationId: 1, input: { id: 'i', text: '', origin: 'human', createdAt: 0 } });
  assert.equal(ok.action, 'transform');
});

test('agent_spawn hook validates onResolved, onGateResult, attachments, meta, and gateTimeoutMs fields', { timeout: 60_000 }, async () => {
  const host = makeHost();
  try {
      await host.register({
        id: 'p:spawn-validate',
        definePlugin: (ctx) => {
          ctx.hook.onAgentSpawn(async (req, next) => {
            await next(req);
          });
        },
      });
    const validReq = {
      parentConversationId: 1,
      prompt: 'build feature',
      gateTimeoutMs: 5_000,
      attachments: ['art-1', 'art-2'],
      meta: { trace: { ok: true } },
      onResolved: () => {},
      onGateResult: () => {},
    };
    const ok = await host.runHookAround('agent_spawn', validReq, async (r) => ({ output: r.prompt }));
    assert.deepEqual(ok, { output: 'build feature' });

    const invalidCases: Array<Record<string, unknown>> = [
      { ...validReq, onResolved: 'not-a-function' },
      { ...validReq, onGateResult: 123 },
      { ...validReq, attachments: [42] },
      { ...validReq, meta: 'not-an-object' },
      { ...validReq, gateTimeoutMs: 0 },
    ];
    for (const bad of invalidCases) {
      await assertRejectsCode(
        () => host.runHookAround('agent_spawn', bad as never, async () => ({})),
        'invalid_hook_result',
      );
    }
  } finally {
    await host.dispose();
  }
});

test('input/before_turn/turn_settled hooks validate ConversationInput attachments and meta schemas; ConversationInputPipeline enforces boundary independently', { timeout: 60_000 }, async () => {
  const host = makeHost();
  try {
    let transformedInput: unknown;
    await host.register({
      id: 'p:input-attachment-schema',
      definePlugin: (ctx) => {
        ctx.hook.onInput((payload) => ({
          action: 'transform',
          value: { ...payload, input: transformedInput as never },
        }));
        ctx.hook.onBeforeTurn(() => undefined);
        ctx.hook.onAgentSpawn(async (req, next) => {
          await next(req);
        });
      },
    });
    const baseInput = {
      id: 'in-1',
      text: 'hello',
      origin: 'human' as const,
      createdAt: 1_000,
    };
    const validRef = { id: 'art-1', name: 'note.txt', mimeType: 'text/plain', size: 0 };

    // Valid attachments + meta pass transform validation.
    transformedInput = { ...baseInput, meta: { trace: 'ok' }, attachments: [validRef] };
    const ok = await host.runHook('input', { conversationId: 1, input: baseInput });
    assert.equal(ok.action, 'transform');

    const invalidInputs: unknown[] = [
      { ...baseInput, attachments: 'not-array' },
      { ...baseInput, attachments: [null] },
      { ...baseInput, attachments: ['art-1'] },
      { ...baseInput, attachments: [{ ...validRef, id: '   ' }] },
      { ...baseInput, attachments: [{ ...validRef, name: '' }] },
      { ...baseInput, attachments: [{ ...validRef, mimeType: '' }] },
      { ...baseInput, attachments: [{ ...validRef, size: -1 }] },
      { ...baseInput, attachments: [{ ...validRef, size: 1.5 }] },
      { ...baseInput, meta: 'not-an-object' },
      { ...baseInput, meta: [] },
    ];
    for (const bad of invalidInputs) {
      transformedInput = bad;
      await assertRejectsCode(
        () => host.runHook('input', { conversationId: 1, input: baseInput }),
        'invalid_hook_result',
      );
      await assertRejectsCode(
        () =>
          host.runHook('before_turn', {
            conversation: makeConversation(1),
            inputs: [bad as never],
            tools: [],
            sections: [],
            messages: [],
          }),
        'invalid_hook_result',
      );
    }

    // agent_spawn rejects blank attachment IDs.
    await assertRejectsCode(
      () =>
        host.runHookAround(
          'agent_spawn',
          { parentConversationId: 1, prompt: 'go', attachments: ['   '] },
          async () => ({}),
        ),
      'invalid_hook_result',
    );
  } finally {
    await host.dispose();
  }

  // Defense-in-depth: ConversationInputPipeline.prepareInput also rejects malformed hook attachments
  // directly with invalid_hook_result (never raw TypeError) even if runInputHook bypasses HookPipeline.
  const { ConversationInputPipeline } = await import('../src/runtime/conversation-input.js');
  for (const badAttachments of ['not-array', [null], [{ id: '', name: 'a', mimeType: 'text/plain', size: 1 }]]) {
    const pipeline = new ConversationInputPipeline({
      harness: {} as never,
      store: {} as never,
      tracker: {} as never,
      stash: { redact: (t: string) => t } as never,
      runInputHook: async (p) => {
        const typed = p as { conversationId: number; input: Record<string, unknown> };
        return {
          action: 'transform',
          value: { conversationId: typed.conversationId, input: { ...typed.input, attachments: badAttachments } },
        };
      },
      resolveAuthorizedAttachments: async () => [],
      assertMutationGuard: () => {},
    });
    await assertRejectsCode(() => pipeline.prepareInput(1, 'hi', undefined, undefined), 'invalid_hook_result');
  }
});

test('builtin plugin runtime enable failure records lastError and emits plugin.changed; plugin surface invokes CONVERSATION_ACTION_GUARD_CAPABILITY_ID', { timeout: 60_000 }, async () => {
  const { CONVERSATION_ACTION_GUARD_CAPABILITY_ID } = await import('@helmx/protocol');
  const host = makeHost();
  let shouldFailStart = false;
  const guardCalls: Array<Record<string, unknown>> = [];
  let callerHost: Parameters<PluginDefinition['definePlugin']>[0]['host'] | undefined;

  await host.register({
    id: 'builtin:flaky-runtime',
    definePlugin: (ctx) => {
      ctx.service({
        id: 'svc',
        start() {
          if (shouldFailStart) throw new HelmxError('service_boot_failed', 'simulated enable failure', 500);
        },
        stop() {},
      });
    },
  });
  await host.disable('builtin:flaky-runtime');

  eventPayloads.length = 0;
  shouldFailStart = true;
  await assertRejectsCode(() => host.enable('builtin:flaky-runtime'), 'service_boot_failed');
  const failedSummary = host.list().find((p) => p.id === 'builtin:flaky-runtime');
  assert.equal(failedSummary?.enabled, false);
  assert.equal(failedSummary?.status, 'failed');
  assert.equal(failedSummary?.error?.stage, 'enable');
  assert.equal(failedSummary?.error?.code, 'service_boot_failed');
  const changedFailureEvent = eventPayloads.find(
    (entry) =>
      entry.type === 'plugin.changed' &&
      (entry.payload as { plugin?: { id?: string; error?: { stage?: string } } }).plugin?.id === 'builtin:flaky-runtime',
  );
  assert.ok(changedFailureEvent, 'runtime enable failure on builtin plugin must emit plugin.changed');
  assert.equal(
    (changedFailureEvent.payload as { plugin?: { error?: { stage?: string; code?: string } } }).plugin?.error?.stage,
    'enable',
  );
  assert.equal(
    (changedFailureEvent.payload as { plugin?: { error?: { code?: string } } }).plugin?.error?.code,
    'service_boot_failed',
  );

  shouldFailStart = false;
  await host.enable('builtin:flaky-runtime');
  assert.equal(host.list().find((p) => p.id === 'builtin:flaky-runtime')?.status, 'active');

  await host.register({
    id: 'builtin:action-guard',
    definePlugin: (ctx) => {
      ctx.provide(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
        assertActionAllowed(input: Record<string, unknown>) {
          guardCalls.push(input);
          if (input['idempotent'] !== true) {
            throw new HelmxError('action_read_only_violation', 'blocked by test guard', 403);
          }
        },
      });
    },
  });
  await host.register({
    id: 'builtin:caller-and-target',
    definePlugin: (ctx) => {
      callerHost = ctx.host;
      ctx.action({
        id: 'mutate',
        description: 'mutating action',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        handler: () => ({ ok: true }),
      });
      ctx.action({
        id: 'query',
        description: 'idempotent action',
        idempotent: true,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        handler: () => ({ ok: true }),
      });
    },
  });

  assert.ok(callerHost);
  assert.deepEqual(
    await callerHost!.invokeAction('builtin:caller-and-target', 'query', {}, { conversationId: 1 }),
    { ok: true },
  );
  assert.equal(guardCalls.length, 1);
  assert.equal(guardCalls[0]?.['surface'], 'plugin');

  await assertRejectsCode(
    () => callerHost!.invokeAction('builtin:caller-and-target', 'mutate', {}, { conversationId: 1 }),
    'action_read_only_violation',
  );
  assert.throws(
    () => callerHost!.prepareAction('builtin:caller-and-target', 'mutate', {}, { conversationId: 1 }),
    (err: unknown) => err instanceof HelmxError && err.code === 'action_read_only_violation',
  );
  await host.dispose();
});
