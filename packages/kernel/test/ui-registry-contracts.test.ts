/**
 * ui-registry-contracts.test.ts: registration, boundary validation, display copy, and PluginHost
 * lifecycle tests for UI contracts (`composer.completer`, `plugin.slot`, `LocalizedText`, and
 * same-plugin / cross-plugin completer action validation).
 */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  HelmxError,
  KNOWN_PLUGIN_UI_SURFACES,
  PLUGIN_UI_METHOD_NAMES,
  UI_SURFACES,
  type PluginActionSpec,
  type PluginDefinition,
  type UiSurfaceName,
} from '@helmx/protocol';
import { createPluginBuildProvider } from '@helmx/plugin-build';
import { PluginHost, type PluginHostBackend } from '../src/plugins/index.js';
import { UiRegistry } from '../src/plugins/ui-registry.js';
import { MemoryDocStore, cleanupDir, createPluginHostBackendFixture, makeTempDir } from './helpers.js';

const isHelmxError = (code: string) => (err: unknown): boolean => err instanceof HelmxError && err.code === code;

const registerCompleter = (ui: UiRegistry, pluginId: string, id: string, source: Record<string, unknown>): void => {
  ui.registerUi(pluginId, 'composer.completer', { id, label: id, trigger: '@', source });
};

test('composer.completer & plugin.slot: valid sources/targets pass; disallowed client, prototype keys, and builder/path escapes reject', () => {
  const ui = new UiRegistry(createPluginBuildProvider());

  registerCompleter(ui, 'p1', 'a1', { kind: 'action', actionId: 'complete' });
  registerCompleter(ui, 'p1', 'a2', { kind: 'action', actionId: 'complete', actionPluginId: 'other' });
  registerCompleter(ui, 'p1', 'd1', { kind: 'doc', name: 'items', itemsField: 'entries' });
  registerCompleter(ui, 'p1', 's1', { kind: 'sessionDoc', name: 'ctx', itemsField: 'list' });
  ui.registerUi(
    'p1',
    'plugin.slot',
    { id: 'slot-ok', target: 'owner/panel', client: { module: 'slot.tsx', export: 'SlotPanel' } },
    '/tmp/client-root',
  );
  assert.equal(ui.listUi().length, 5);

  const invalidRegistrations: ReadonlyArray<readonly [UiSurfaceName, Record<string, unknown>, string | undefined, string]> = [
    ['composer.completer', { id: 'bad-label', trigger: '@', source: { kind: 'action', actionId: 'x' } }, undefined, 'invalid_ui_spec'],
    [
      'composer.completer',
      { id: 'bad-client', label: 'x', trigger: '@', source: { kind: 'action', actionId: 'x' }, client: { module: 'x.tsx', export: 'X' } },
      undefined,
      'invalid_ui_spec',
    ],
    ['composer.completer', { id: 'bad-proto', label: 'x', trigger: '@', source: { kind: 'doc', name: 'items', itemsField: '__proto__' } }, undefined, 'invalid_ui_spec'],
    ['plugin.slot', { id: 'no-client', target: 'owner/panel' }, '/tmp/client-root', 'invalid_ui_spec'],
    ['plugin.slot', { id: 'no-root', target: 'owner/panel', client: { module: 'slot.tsx', export: 'SlotPanel' } }, undefined, 'invalid_ui_spec'],
    ['plugin.slot', { id: 'escape', target: 'owner/panel', client: { module: '../escape.tsx', export: 'SlotPanel' } }, '/tmp/client-root', 'invalid_client_module'],
  ];
  for (const [surface, spec, clientRoot, code] of invalidRegistrations) {
    assert.throws(() => ui.registerUi('p1', surface, spec, clientRoot), isHelmxError(code));
  }

  const noBuilderUi = new UiRegistry();
  assert.throws(
    () =>
      noBuilderUi.registerUi(
        'p1',
        'plugin.slot',
        { id: 'no-builder', target: 'owner/panel', client: { module: 'slot.tsx', export: 'SlotPanel' } },
        '/tmp/client-root',
      ),
    isHelmxError('unsupported_client_build'),
  );
});

test('display copy fields: one registerUi guard covers label/title/description on every surface (maps preserved, blanks rejected)', () => {
  const ui = new UiRegistry(createPluginBuildProvider());
  const badCopy: readonly unknown[] = [
    '', '   ', 42, true, null, [], { fr: 'x' }, { 'zh-cn': 'x' }, { en: 1 }, { en: '' }, { en: 'Hi', 'zh-CN': ' ' },
  ];

  const validLocalized: ReadonlyArray<readonly [UiSurfaceName, Record<string, unknown>, string?]> = [
    ['sidebar.item', { id: 'nav', label: { en: 'Work', 'zh-CN': '工作' }, title: { en: 'Workbench', 'zh-CN': '工作台' } }],
    ['commandPalette', { id: 'cmd', title: { en: 'New', 'zh-CN': '新建' }, description: { en: 'Create', 'zh-CN': '创建' }, actionId: 'new' }],
    ['workbench.panel', { id: 'panel', label: { en: 'Stats', 'zh-CN': '统计' } }],
    ['settings.panel', { id: 'settings', label: { en: 'Settings', 'zh-CN': '设置' } }],
    ['composer.completer', { id: 'at', label: { en: 'Mention', 'zh-CN': '提及' }, trigger: '@', source: { kind: 'action', actionId: 'complete' } }],
    ['timeline.renderer', { id: 'render', title: { en: 'Custom', 'zh-CN': '自定义' } }],
    [
      'plugin.slot',
      { id: 'slot', target: 'owner/panel', title: { en: 'Extra', 'zh-CN': '扩展' }, client: { module: 'slot.tsx', export: 'SlotView' } },
      '/tmp/client-root',
    ],
  ];
  for (const [surface, spec, root] of validLocalized) ui.registerUi('p1', surface, spec, root);
  assert.equal(ui.listUi().length, 7);

  assert.deepEqual((ui.listUi().find((c) => c.surface === 'sidebar.item')!.spec as { label: unknown }).label, { en: 'Work', 'zh-CN': '工作' });
  assert.deepEqual((ui.listUi().find((c) => c.surface === 'commandPalette')!.spec as { description: unknown }).description, { en: 'Create', 'zh-CN': '创建' });

  const badCopyTargets: ReadonlyArray<readonly [UiSurfaceName, 'label' | 'title' | 'description', Record<string, unknown>]> = [
    ['sidebar.item', 'label', { id: 'bad' }],
    ['screen', 'label', { id: 'bad' }],
    ['settings.panel', 'label', { id: 'bad' }],
    ['workbench.panel', 'label', { id: 'bad' }],
    ['timeline.renderer', 'label', { id: 'bad' }],
    ['timeline.renderer', 'title', { id: 'bad' }],
    ['sidebar.item', 'title', { id: 'bad' }],
    ['commandPalette', 'description', { id: 'bad', actionId: 'new' }],
    ['workbench.panel', 'description', { id: 'bad', label: 'ok' }],
  ];
  for (const [surface, field, baseSpec] of badCopyTargets) {
    const fnName = UI_SURFACES[surface].method;
    for (const value of badCopy) {
      assert.throws(
        () => ui.registerUi('p1', surface, { ...baseSpec, [field]: value }),
        (err: unknown) =>
          err instanceof HelmxError &&
          err.code === 'invalid_ui_spec' &&
          err.message.includes(`ui.${fnName}  ${field} must be display copy`),
      );
    }
  }
});

function createHostBackend(): PluginHostBackend {
  const unused = (): never => {
    throw new Error('this test only verifies UI registration and must not execute host business operations');
  };
  return {
    ...createPluginHostBackendFixture(),
    dispatchTrigger: unused,
    deliverAgentReport: unused,
    createConversation: unused,
    listConversations: () => [],
    getConversation: unused,
    updateConversation: unused,
    getConversationOwnership: () => 'human' as const,
    manageConversation: () => () => {},
    markConversationOwnership: unused,
    spawnAgent: unused,
    runGate: unused,
    execEnv: unused,
    createAsk: unused,
    cancelAsk: unused,
    onEvent: () => () => {},
    emitEvent: () => {},
  };
}

async function createHost(): Promise<{ host: PluginHost; dataDir: string }> {
  const dataDir = await makeTempDir('helmx-ui-contracts-');
  const sessionData = new Map<string, string>();
  const sessionKey = (pluginId: string, name: string, conversationId: number): string =>
    `${pluginId}\u0000${name}\u0000${conversationId}`;
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: createHostBackend(),
    docs: new MemoryDocStore(),
    sessionDocs: {
      get: (pluginId, name, conversationId) => sessionData.get(sessionKey(pluginId, name, conversationId)),
      put: (pluginId, name, conversationId, valueJson) => {
        sessionData.set(sessionKey(pluginId, name, conversationId), valueJson);
      },
      delete: (pluginId, name, conversationId) => {
        sessionData.delete(sessionKey(pluginId, name, conversationId));
      },
      deletePlugin: () => {},
      listConversationIds: () => [],
      flush: async () => {},
    },
    config: { get: () => ({}), set: () => {} },
  });
  return { host, dataDir };
}

const noopAction = (id: string, extra: Partial<PluginActionSpec<unknown, unknown>> = {}): PluginActionSpec<unknown, unknown> => ({
  id,
  description: id,
  inputSchema: { type: 'object', additionalProperties: false },
  outputSchema: { type: 'object', additionalProperties: false },
  handler: () => ({}),
  ...extra,
});

test('host: contributions survive register/disable/enable and ctx.ui methods derive exhaustively from UI_SURFACES', async () => {
  const { host, dataDir } = await createHost();
  const ctxUiMethods = new Set<string>();
  const plugin: PluginDefinition = {
    id: 'test:contracts',
    definePlugin(ctx) {
      for (const method of Object.keys(ctx.ui)) ctxUiMethods.add(method);
      ctx.doc('items', { entries: [] }, { public: true });
      ctx.sessionDoc('ctx-items', { list: [] }, { public: true });
      ctx.action(noopAction('complete', { idempotent: true }));
      ctx.ui.composerCompleter({ id: 'at-mentions', label: 'Mention', trigger: '@', source: { kind: 'action', actionId: 'complete' } });
      ctx.ui.composerCompleter({ id: 'hash-docs', label: 'Documents', trigger: '#', source: { kind: 'doc', name: 'items', itemsField: 'entries' } });
      ctx.ui.composerCompleter({ id: 'colon-session', label: 'Context', trigger: ':', source: { kind: 'sessionDoc', name: 'ctx-items', itemsField: 'list' } });
    },
  };
  try {
    await host.register(plugin);
    assert.deepEqual(host.listUi().map((c) => c.surface), ['composer.completer', 'composer.completer', 'composer.completer']);
    await host.disable('test:contracts');
    assert.equal(host.listUi().length, 0);
    await host.enable('test:contracts');
    assert.equal(host.listUi().length, 3);

    assert.deepEqual([...ctxUiMethods].sort(), [...PLUGIN_UI_METHOD_NAMES].sort());
    assert.equal(new Set(PLUGIN_UI_METHOD_NAMES).size, KNOWN_PLUGIN_UI_SURFACES.length);
    assert.equal(PLUGIN_UI_METHOD_NAMES.length, 10);
    for (const method of ['markdownCodeBlock', 'composerCompleter', 'slot'] as const) {
      assert.ok(PLUGIN_UI_METHOD_NAMES.includes(method));
    }
    assert.equal(UI_SURFACES['commandPalette'].method, 'command');
    assert.equal(UI_SURFACES['plugin.slot'].phase, 'early');
  } finally {
    await host.dispose();
    await cleanupDir(dataDir);
  }
});

test('host: completer action validation covers same-plugin missing/non-idempotent/deferred order and cross-plugin enable checks', async () => {
  const { host, dataDir } = await createHost();
  const makeCompleterPlugin = (id: string, actionId: string, actionPluginId?: string): PluginDefinition => ({
    id,
    definePlugin(ctx) {
      ctx.ui.composerCompleter({
        id: 'c1',
        label: 'c',
        trigger: '@',
        source: { kind: 'action', actionId, ...(actionPluginId !== undefined ? { actionPluginId } : {}) },
      });
    },
  });
  try {
    // Same-plugin: missing action & non-idempotent action reject; action declared after UI passes
    await assert.rejects(() => host.register(makeCompleterPlugin('test:missing-action', 'nope')), isHelmxError('invalid_ui_spec'));
    assert.equal(host.listUi().length, 0);

    await assert.rejects(
      () =>
        host.register({
          id: 'test:non-idem',
          definePlugin(ctx) {
            ctx.action(noopAction('mutate'));
            ctx.ui.composerCompleter({ id: 'c1', label: 'c', trigger: '@', source: { kind: 'action', actionId: 'mutate' } });
          },
        }),
      isHelmxError('invalid_ui_spec'),
    );

    await host.register({
      id: 'test:later-action',
      definePlugin(ctx) {
        ctx.ui.composerCompleter({ id: 'c1', label: 'c', trigger: '@', source: { kind: 'action', actionId: 'complete' } });
        ctx.action(noopAction('complete', { idempotent: true }));
      },
    });
    assert.equal(host.listUi().length, 1);

    // Cross-plugin: deferred registration allowed; non-idempotent target blocks new consumer enable; idempotent target passes
    await host.register(makeCompleterPlugin('test:consumer', 'complete', 'test:provider'));
    assert.equal(host.listUi().length, 2);

    await host.register({ id: 'test:provider', definePlugin(ctx) { ctx.action(noopAction('complete', { idempotent: false })); } });
    assert.notEqual(host.listActions().find((a) => a.pluginId === 'test:provider' && a.id === 'complete')!.idempotent, true);

    await host.register(makeCompleterPlugin('test:consumer2', 'complete', 'test:provider'), { enabled: false });
    await assert.rejects(() => host.enable('test:consumer2'), isHelmxError('invalid_ui_spec'));

    await host.register({ id: 'test:provider2', definePlugin(ctx) { ctx.action(noopAction('complete', { idempotent: true })); } }, { enabled: false });
    await host.enable('test:provider2');
    await host.register(makeCompleterPlugin('test:consumer3', 'complete', 'test:provider2'), { enabled: false });
    await host.enable('test:consumer3');
    assert.equal(host.listUi().filter((c) => c.pluginId === 'test:consumer3').length, 1);

    // purpose: 'workspace-files' accepts idempotent action source and rejects doc source or unknown purpose
    await host.register({
      id: 'test:ws-files-ok',
      definePlugin(ctx) {
        ctx.action(noopAction('list_files', { idempotent: true }));
        ctx.ui.composerCompleter({
          id: 'ws-files',
          label: 'Workspace Files',
          trigger: '@',
          purpose: 'workspace-files',
          source: { kind: 'action', actionId: 'list_files' },
        });
      },
    });
    assert.equal(
      (host.listUi().find((c) => c.pluginId === 'test:ws-files-ok')?.spec as { purpose?: string } | undefined)?.purpose,
      'workspace-files',
    );
    await assert.rejects(
      () =>
        host.register({
          id: 'test:ws-files-bad-doc',
          definePlugin(ctx) {
            ctx.ui.composerCompleter({
              id: 'ws-files-doc',
              label: 'Workspace Files',
              trigger: '@',
              purpose: 'workspace-files',
              source: { kind: 'doc', name: 'files', itemsField: 'items' },
            });
          },
        }),
      isHelmxError('invalid_ui_spec'),
    );
    await assert.rejects(
      () =>
        host.register({
          id: 'test:ws-files-bad-purpose',
          definePlugin(ctx) {
            ctx.action(noopAction('list_files', { idempotent: true }));
            ctx.ui.composerCompleter({
              id: 'ws-files-bad',
              label: 'Workspace Files',
              trigger: '@',
              purpose: 'invalid-purpose' as never,
              source: { kind: 'action', actionId: 'list_files' },
            });
          },
        }),
      isHelmxError('invalid_ui_spec'),
    );
  } finally {
    await host.dispose();
    await cleanupDir(dataDir);
  }
});
