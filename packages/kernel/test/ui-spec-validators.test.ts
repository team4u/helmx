/**
 * ui-spec-validators: minimal unit tests per UI surface extracted from registerUi.
 * Each surface covers one valid declaration (does not throw) + one representative set of invalid declarations (error code assertions);
 * error codes and messages stay character-for-character consistent with pre-extraction inline rules in registerUi (equivalence refactor regression anchor).
 * The early/late split is read from the protocol UI_SURFACES descriptor (no second phase table).
 *
 * runner: tsx --test; explicit timeout: 60_000 per test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { HelmxError, UI_SURFACES, type PluginUiContribution, type UiSurfaceName } from '@helmx/protocol';
import { validateUiSpecEarly, validateUiSpecLate, type UiSpecContext } from '../src/plugins/ui-spec-validators.js';

function makeCtx(surface: UiSurfaceName, siblings: PluginUiContribution[] = []): UiSpecContext {
  return {
    pluginId: 'p1',
    fnName: UI_SURFACES[surface].method,
    surface,
    clientRoot: undefined,
    hasBuildProvider: true,
    siblings,
  };
}

const isHelmxError = (code: string) => (err: unknown): boolean => err instanceof HelmxError && err.code === code;

function expectThrow(
  run: () => void,
  code: string,
  messageIncludes?: string,
): void {
  assert.throws(run, (err: unknown) => {
    if (!(err instanceof HelmxError)) return false;
    assert.equal(err.code, code);
    if (messageIncludes !== undefined) {
      assert.ok(err.message.includes(messageIncludes), `message should include "${messageIncludes}", got: ${err.message}`);
    }
    return true;
  });
}

// ---------------------------------------------------------------------------
// Early phase: commandPalette / plugin.slot
// ---------------------------------------------------------------------------

test('commandPalette: slash+actionId+shortcut pass; reserved words, duplicate slash, and invalid/duplicate shortcut reject', { timeout: 60_000 }, () => {
  const ctx = makeCtx('commandPalette', [
    { pluginId: 'p1', surface: 'commandPalette', spec: { id: 'c0', slash: 'chart' } },
  ]);
  validateUiSpecEarly('commandPalette', { id: 'c1', slash: 'diagram', shortcut: 'Ctrl+.', actionId: 'act' }, 'c1', ctx);
  validateUiSpecEarly('commandPalette', { id: 'c2', shortcut: 'Mod+Shift+P', actionId: 'act' }, 'c2', ctx);
  expectThrow(
    () => validateUiSpecEarly('commandPalette', { id: 'c1', slash: 'new', actionId: 'act' }, 'c1', makeCtx('commandPalette')),
    'invalid_ui_spec',
    'conflicts with a host reserved command',
  );
  expectThrow(() => validateUiSpecEarly('commandPalette', { id: 'c1', slash: 'chart', actionId: 'act' }, 'c1', ctx), 'duplicate_command_slash');
  expectThrow(
    () => validateUiSpecEarly('commandPalette', { id: 'c1', slash: 'chart' }, 'c1', makeCtx('commandPalette')),
    'invalid_ui_spec',
    'must bind actionId when declaring slash',
  );
  for (const badShortcut of ['', '   ', ' Ctrl+.', 'Ctrl+. ', 'Ctrl+\n.', 'A'.repeat(33), 123]) {
    expectThrow(
      () => validateUiSpecEarly('commandPalette', { id: 'c1', shortcut: badShortcut, actionId: 'act' }, 'c1', makeCtx('commandPalette')),
      'invalid_ui_spec',
      'shortcut must be a trimmed non-empty string',
    );
  }
  for (const badChord of ['Shift+A', 'Alt+Shift+P', 'Mod+Ctrl+P', 'Ctrl+F1']) {
    expectThrow(
      () => validateUiSpecEarly('commandPalette', { id: 'c1', shortcut: badChord, actionId: 'act' }, 'c1', makeCtx('commandPalette')),
      'invalid_ui_spec',
      'must be a valid single chord',
    );
  }
  for (const reservedChord of ['Mod+K', 'Ctrl+K', 'Ctrl+;', 'Mod+Shift+O', 'Ctrl+L']) {
    expectThrow(
      () => validateUiSpecEarly('commandPalette', { id: 'c1', shortcut: reservedChord, actionId: 'act' }, 'c1', makeCtx('commandPalette')),
      'invalid_ui_spec',
      'conflicts with a host reserved shortcut',
    );
  }
  const dupCtx = makeCtx('commandPalette', [
    { pluginId: 'p1', surface: 'commandPalette', spec: { id: 'c0', shortcut: 'Ctrl+P', actionId: 'act' } },
  ]);
  expectThrow(
    () => validateUiSpecEarly('commandPalette', { id: 'c1', shortcut: 'Mod+P', actionId: 'act' }, 'c1', dupCtx),
    'duplicate_command_shortcut',
  );
});

test('commandPalette: target / keywords / description validation and triggerability (actionId | client | target)', { timeout: 60_000 }, () => {
  const ctx = makeCtx('commandPalette');
  // Valid declarative navigation target alone (no actionId or client required)
  validateUiSpecEarly(
    'commandPalette',
    {
      id: 'nav-tiers',
      target: 'screen:builtin:tiers/manager?create=1',
      description: { en: 'Create a model tier', 'zh-CN': '新建模型档位' },
      keywords: ['tier', 'model routing', '模型档位'],
    },
    'nav-tiers',
    ctx,
  );
  // Boundary length 512 target passes
  validateUiSpecEarly(
    'commandPalette',
    { id: 'max-target', target: 'a'.repeat(512), keywords: [] },
    'max-target',
    ctx,
  );
  // Client alone still passes
  validateUiSpecEarly(
    'commandPalette',
    { id: 'client-only', client: { module: 'index.tsx', export: 'Cmd' } },
    'client-only',
    ctx,
  );

  // Missing all three (actionId, client, target) rejects
  expectThrow(
    () => validateUiSpecEarly('commandPalette', { id: 'untriggerable', title: 'Nothing' }, 'untriggerable', ctx),
    'invalid_ui_spec',
    'must provide at least one of actionId, client, or target',
  );

  // Declaring slash still requires actionId even when target is provided
  expectThrow(
    () =>
      validateUiSpecEarly(
        'commandPalette',
        { id: 'slash-target', slash: 'open', target: 'screen:p1/main' },
        'slash-target',
        ctx,
      ),
    'invalid_ui_spec',
    'must bind actionId when declaring slash',
  );

  // Invalid target values reject
  for (const badTarget of ['', '   ', ' screen:p1/main', 'screen:p1/main ', 'screen:p1/main\nx', 'screen:p1/main\tx', 'a'.repeat(513), 42]) {
    expectThrow(
      () => validateUiSpecEarly('commandPalette', { id: 'bad-t', target: badTarget }, 'bad-t', ctx),
      'invalid_ui_spec',
      'target must be a trimmed non-empty string',
    );
  }

  // Invalid keywords reject
  for (const badKeywords of ['not-array', [''], ['   '], [' leading'], ['trailing '], ['a\nb'], [123]]) {
    expectThrow(
      () =>
        validateUiSpecEarly(
          'commandPalette',
          { id: 'bad-kw', target: 'screen:p1/main', keywords: badKeywords },
          'bad-kw',
          ctx,
        ),
      'invalid_ui_spec',
      'keywords must be an array of non-empty trimmed strings',
    );
  }

  // Invalid description rejects
  for (const badDesc of ['', '   ', { fr: 'bonjour' }, { en: 'ok', 'zh-CN': '  ' }, 42]) {
    expectThrow(
      () =>
        validateUiSpecEarly(
          'commandPalette',
          { id: 'bad-desc', target: 'screen:p1/main', description: badDesc },
          'bad-desc',
          ctx,
        ),
      'invalid_ui_spec',
      'description must be display copy',
    );
  }

  // Optional surfaces & screenIds validation
  validateUiSpecEarly(
    'commandPalette',
    {
      id: 'scoped-cmd',
      target: 'screen:p1/main',
      surfaces: ['screen', 'conversation', 'plugins'],
      screenIds: ['main', 'p1/detail'],
    },
    'scoped-cmd',
    ctx,
  );
  for (const badSurfaces of [[], ['bogus'], ['screen', 'invalid'], 'screen', [123]]) {
    expectThrow(
      () =>
        validateUiSpecEarly(
          'commandPalette',
          { id: 'bad-surf', target: 'screen:p1/main', surfaces: badSurfaces },
          'bad-surf',
          ctx,
        ),
      'invalid_ui_spec',
      'surfaces must be a non-empty array of valid Omnibox surface kinds',
    );
  }
  expectThrow(
    () =>
      validateUiSpecEarly(
        'commandPalette',
        { id: 'dup-surf', target: 'screen:p1/main', surfaces: ['screen', 'screen'] },
        'dup-surf',
        ctx,
      ),
    'invalid_ui_spec',
    'surfaces contains duplicate items',
  );
  for (const badScreenIds of [[], [''], ['   '], [' leading'], ['trailing '], ['a\nb'], ['x'.repeat(257)], 'main', [123]]) {
    expectThrow(
      () =>
        validateUiSpecEarly(
          'commandPalette',
          { id: 'bad-screen-ids', target: 'screen:p1/main', screenIds: badScreenIds },
          'bad-screen-ids',
          ctx,
        ),
      'invalid_ui_spec',
      'screenIds must be a non-empty array of non-empty trimmed strings',
    );
  }
  expectThrow(
    () =>
      validateUiSpecEarly(
        'commandPalette',
        { id: 'dup-screen-ids', target: 'screen:p1/main', screenIds: ['main', 'main'] },
        'dup-screen-ids',
        ctx,
      ),
    'invalid_ui_spec',
    'screenIds contains duplicate items',
  );
});

test('screen and settings.panel: optional description and keywords validate cleanly', { timeout: 60_000 }, () => {
  for (const surface of ['screen', 'settings.panel'] as const) {
    const ctx = makeCtx(surface);
    validateUiSpecLate(
      surface,
      {
        id: 'ok1',
        label: { en: 'Manager', 'zh-CN': '管理' },
        description: { en: 'Manage rules', 'zh-CN': '管理规则' },
        keywords: ['cron', 'webhook', '定时'],
      },
      'ok1',
      ctx,
    );
    validateUiSpecLate(surface, { id: 'ok2', label: 'Simple', description: 'Plain description', keywords: [] }, 'ok2', ctx);

    for (const badDesc of ['', '  ', { de: 'Hallo' }, { en: '' }, 99]) {
      expectThrow(
        () => validateUiSpecLate(surface, { id: 'bad-d', label: 'X', description: badDesc }, 'bad-d', ctx),
        'invalid_ui_spec',
        'description must be display copy',
      );
    }
    for (const badKeywords of ['cron', [''], ['  '], [' padded'], ['padded '], ['a\tb'], [null]]) {
      expectThrow(
        () => validateUiSpecLate(surface, { id: 'bad-k', label: 'X', keywords: badKeywords }, 'bad-k', ctx),
        'invalid_ui_spec',
        'keywords must be an array of non-empty trimmed strings',
      );
    }
  }
});

test('plugin.slot: valid target+client passes; missing client, extra slashes, and invalid segment identifiers reject', { timeout: 60_000 }, () => {
  const validClient = { module: 'a.tsx', export: 'X' };
  validateUiSpecEarly('plugin.slot', { id: 's1', target: 'owner/panel', client: validClient }, 's1', makeCtx('plugin.slot'));
  expectThrow(
    () => validateUiSpecEarly('plugin.slot', { id: 's1', target: 'owner/panel' }, 's1', makeCtx('plugin.slot')),
    'invalid_ui_spec',
    'must declare client component reference',
  );
  expectThrow(
    () => validateUiSpecEarly('plugin.slot', { id: 's1', target: 'a/b/c', client: validClient }, 's1', makeCtx('plugin.slot')),
    'invalid_ui_spec',
    "must exactly contains a '/'",
  );
  expectThrow(
    () => validateUiSpecEarly('plugin.slot', { id: 's1', target: 'ow ner/panel', client: validClient }, 's1', makeCtx('plugin.slot')),
    'invalid_ui_spec',
    'segment identifier illegal',
  );
});

// ---------------------------------------------------------------------------
// Late phase
// ---------------------------------------------------------------------------

test('timeline.renderer: valid matchMeta passes; extra keys reject', { timeout: 60_000 }, () => {
  validateUiSpecLate('timeline.renderer', { id: 't1', matchMeta: { renderer: 'bash' } }, 't1', makeCtx('timeline.renderer'));
  expectThrow(
    () => validateUiSpecLate('timeline.renderer', { id: 't1', matchMeta: { renderer: 'bash', extra: 1 } }, 't1', makeCtx('timeline.renderer')),
    'invalid_ui_spec',
    'matchMeta only allows { renderer: non-empty string }',
  );
});

test('markdown.codeBlock: valid languages+client passes; duplicate languages and missing client reject', { timeout: 60_000 }, () => {
  validateUiSpecLate(
    'markdown.codeBlock',
    { id: 'm1', languages: ['mermaid'], client: { module: 'a.tsx', export: 'X' } },
    'm1',
    makeCtx('markdown.codeBlock'),
  );
  expectThrow(
    () => validateUiSpecLate('markdown.codeBlock', { id: 'm1', languages: ['mermaid', 'mermaid'], client: { module: 'a.tsx', export: 'X' } }, 'm1', makeCtx('markdown.codeBlock')),
    'invalid_ui_spec',
    'languages contains duplicate items',
  );
  expectThrow(
    () => validateUiSpecLate('markdown.codeBlock', { id: 'm1', languages: ['mermaid'] }, 'm1', makeCtx('markdown.codeBlock')),
    'invalid_ui_spec',
    'must declare a client component reference',
  );
});

test('tool.view: valid toolNames+replaceRow+foldable passes; non-boolean replaceRow or foldable rejects', { timeout: 60_000 }, () => {
  validateUiSpecLate('tool.view', { id: 'v1', toolNames: ['bash'], replaceRow: true, foldable: true }, 'v1', makeCtx('tool.view'));
  expectThrow(
    () => validateUiSpecLate('tool.view', { id: 'v1', toolNames: ['bash'], replaceRow: 'yes' }, 'v1', makeCtx('tool.view')),
    'invalid_ui_spec',
    'replaceRow must be boolean value',
  );
  expectThrow(
    () => validateUiSpecLate('tool.view', { id: 'v2', toolNames: ['update_steps'], foldable: 'yes' }, 'v2', makeCtx('tool.view')),
    'invalid_ui_spec',
    'foldable must be boolean value',
  );
});

test('composer.completer: valid action/doc sources pass; invalid trigger, client track, and __proto__ itemsField reject', { timeout: 60_000 }, () => {
  validateUiSpecLate(
    'composer.completer',
    { id: 'cp1', label: 'L', trigger: '@', source: { kind: 'action', actionId: 'list' } },
    'cp1',
    makeCtx('composer.completer'),
  );
  validateUiSpecLate(
    'composer.completer',
    { id: 'cp2', label: 'L', trigger: '#', source: { kind: 'doc', name: 'items', itemsField: 'rows' } },
    'cp2',
    makeCtx('composer.completer'),
  );
  expectThrow(
    () => validateUiSpecLate('composer.completer', { id: 'cp1', label: 'L', trigger: '/' }, 'cp1', makeCtx('composer.completer')),
    'invalid_ui_spec',
    "trigger only allows '@' | '#' | ':'",
  );
  expectThrow(
    () =>
      validateUiSpecLate(
        'composer.completer',
        { id: 'cp1', label: 'L', trigger: '@', client: { module: 'a.tsx', export: 'X' }, source: { kind: 'action', actionId: 'x' } },
        'cp1',
        makeCtx('composer.completer'),
      ),
    'invalid_ui_spec',
    'disallows declaring client',
  );
  expectThrow(
    () =>
      validateUiSpecLate(
        'composer.completer',
        { id: 'cp1', label: 'L', trigger: '@', source: { kind: 'doc', name: 'items', itemsField: '__proto__' } },
        'cp1',
        makeCtx('composer.completer'),
      ),
    'invalid_ui_spec',
    'safe top-level key',
  );
});

test('workbench.panel: valid badge, layout, and preferredWidth pass; unknown badge keys and invalid layout/preferredWidth reject', { timeout: 60_000 }, () => {
  validateUiSpecLate(
    'workbench.panel',
    {
      id: 'w1',
      layout: 'full-bleed',
      preferredWidth: 'wide',
      badge: { doc: 'stats', countField: 'count', toneField: 'tone' },
    },
    'w1',
    makeCtx('workbench.panel'),
  );
  validateUiSpecLate(
    'workbench.panel',
    { id: 'w2', layout: 'padded', preferredWidth: 'compact' },
    'w2',
    makeCtx('workbench.panel'),
  );
  expectThrow(
    () => validateUiSpecLate('workbench.panel', { id: 'w1', badge: { doc: 'stats', unknown: 1 } }, 'w1', makeCtx('workbench.panel')),
    'invalid_ui_spec',
    'badge only allows',
  );
  expectThrow(
    () => validateUiSpecLate('workbench.panel', { id: 'w1', layout: 'grid' }, 'w1', makeCtx('workbench.panel')),
    'invalid_ui_spec',
    "layout must be 'padded' | 'full-bleed'",
  );
  expectThrow(
    () => validateUiSpecLate('workbench.panel', { id: 'w1', preferredWidth: 'huge' }, 'w1', makeCtx('workbench.panel')),
    'invalid_ui_spec',
    "preferredWidth must be 'compact' | 'wide'",
  );
});

test('commandPalette: acceptsArgs & argField validation', { timeout: 60_000 }, () => {
  const ctx = makeCtx('commandPalette');
  // Valid slash command with acceptsArgs + argField
  validateUiSpecEarly(
    'commandPalette',
    { id: 'btw', slash: 'btw', acceptsArgs: true, argField: 'question', actionId: 'ask' },
    'btw',
    ctx,
  );
  // Valid slash command with acceptsArgs: true alone (handled purely via local registry)
  validateUiSpecEarly(
    'commandPalette',
    { id: 'btw-local', slash: 'btw2', acceptsArgs: true, actionId: 'ask' },
    'btw-local',
    ctx,
  );

  // acceptsArgs: true without slash rejects
  expectThrow(
    () =>
      validateUiSpecEarly(
        'commandPalette',
        { id: 'no-slash', acceptsArgs: true, actionId: 'ask' },
        'no-slash',
        ctx,
      ),
    'invalid_ui_spec',
    'acceptsArgs requires slash to be declared',
  );

  // argField without acceptsArgs: true rejects
  expectThrow(
    () =>
      validateUiSpecEarly(
        'commandPalette',
        { id: 'no-args', slash: 'ask2', argField: 'question', actionId: 'ask' },
        'no-args',
        ctx,
      ),
    'invalid_ui_spec',
    'argField requires acceptsArgs: true',
  );

  // Prototype pollution key as argField rejects
  for (const unsafeKey of ['__proto__', 'constructor', 'prototype']) {
    expectThrow(
      () =>
        validateUiSpecEarly(
          'commandPalette',
          { id: 'unsafe-key', slash: 'unsafe', acceptsArgs: true, argField: unsafeKey, actionId: 'ask' },
          'unsafe-key',
          ctx,
        ),
      'invalid_ui_spec',
      'prototype key',
    );
  }
});

test('screen: workspaceTabs declarative multi-doc spec accepts valid config and rejects malformed/duplicate/subset/prototype inputs', { timeout: 60_000 }, () => {
  const ctx = makeCtx('screen');

  // Valid full declaration
  validateUiSpecLate(
    'screen',
    {
      id: 'library',
      label: 'Notes',
      workspaceTabs: {
        keyParams: ['vault', 'path'],
        requiredKeyParams: ['path'],
        itemIcon: 'file-text',
        titleParam: 'path',
      },
    },
    'library',
    ctx,
  );

  // Valid minimal declaration (keyParams only)
  validateUiSpecLate(
    'screen',
    {
      id: 'docs',
      label: 'Docs',
      workspaceTabs: {
        keyParams: ['doc.id'],
      },
    },
    'docs',
    ctx,
  );

  // Non-object workspaceTabs rejects
  expectThrow(
    () => validateUiSpecLate('screen', { id: 'bad', workspaceTabs: 'vault' }, 'bad', ctx),
    'invalid_ui_spec',
    'workspaceTabs must be a plain object',
  );

  // Unknown property on workspaceTabs rejects
  expectThrow(
    () =>
      validateUiSpecLate(
        'screen',
        { id: 'bad-extra', workspaceTabs: { keyParams: ['path'], extra: true } },
        'bad-extra',
        ctx,
      ),
    'invalid_ui_spec',
    'workspaceTabs only allows',
  );

  // Empty or invalid keyParams rejects
  expectThrow(
    () => validateUiSpecLate('screen', { id: 'empty', workspaceTabs: { keyParams: [] } }, 'empty', ctx),
    'invalid_ui_spec',
    'workspaceTabs.keyParams',
  );
  expectThrow(
    () => validateUiSpecLate('screen', { id: 'bad-key', workspaceTabs: { keyParams: ['bad key'] } }, 'bad-key', ctx),
    'invalid_ui_spec',
    'workspaceTabs.keyParams',
  );
  expectThrow(
    () => validateUiSpecLate('screen', { id: 'dup', workspaceTabs: { keyParams: ['path', 'path'] } }, 'dup', ctx),
    'invalid_ui_spec',
    'keyParams contains duplicate items',
  );

  // Prototype keys rejected
  for (const unsafeKey of ['__proto__', 'constructor', 'prototype']) {
    expectThrow(
      () =>
        validateUiSpecLate(
          'screen',
          { id: 'unsafe', workspaceTabs: { keyParams: [unsafeKey] } },
          'unsafe',
          ctx,
        ),
      'invalid_ui_spec',
      'prototype key',
    );
  }

  // requiredKeyParams must be non-empty, unique, and a subset of keyParams
  expectThrow(
    () =>
      validateUiSpecLate(
        'screen',
        { id: 'req-empty', workspaceTabs: { keyParams: ['path'], requiredKeyParams: [] } },
        'req-empty',
        ctx,
      ),
    'invalid_ui_spec',
    'workspaceTabs.requiredKeyParams',
  );
  expectThrow(
    () =>
      validateUiSpecLate(
        'screen',
        { id: 'req-dup', workspaceTabs: { keyParams: ['path'], requiredKeyParams: ['path', 'path'] } },
        'req-dup',
        ctx,
      ),
    'invalid_ui_spec',
    'requiredKeyParams contains duplicate items',
  );
  expectThrow(
    () =>
      validateUiSpecLate(
        'screen',
        { id: 'req-subset', workspaceTabs: { keyParams: ['vault'], requiredKeyParams: ['path'] } },
        'req-subset',
        ctx,
      ),
    'invalid_ui_spec',
    'must be declared in workspaceTabs.keyParams',
  );

  // titleParam must be in keyParams
  expectThrow(
    () =>
      validateUiSpecLate(
        'screen',
        { id: 'title-subset', workspaceTabs: { keyParams: ['vault'], titleParam: 'path' } },
        'title-subset',
        ctx,
      ),
    'invalid_ui_spec',
    'workspaceTabs.titleParam',
  );

  // itemIcon must be non-empty trimmed string
  for (const badIcon of ['', '   ', ' file-text', 'file-text ']) {
    expectThrow(
      () =>
        validateUiSpecLate(
          'screen',
          { id: 'bad-icon', workspaceTabs: { keyParams: ['path'], itemIcon: badIcon } },
          'bad-icon',
          ctx,
        ),
      'invalid_ui_spec',
      'workspaceTabs.itemIcon',
    );
  }

  // itemStatus: valid declarative doc-driven tab status spec
  validateUiSpecLate(
    'screen',
    {
      id: 'ok-item-status',
      workspaceTabs: {
        keyParams: ['id'],
        requiredKeyParams: ['id'],
        itemIcon: 'terminal',
        titleParam: 'id',
        itemStatus: {
          doc: 'summary',
          itemsField: 'terminals',
          keyParam: 'id',
        },
      },
    },
    'ok-item-status',
    ctx,
  );

  // itemStatus: rejects extra unknown properties
  expectThrow(
    () =>
      validateUiSpecLate(
        'screen',
        {
          id: 'bad-item-status-extra',
          workspaceTabs: {
            keyParams: ['id'],
            itemStatus: { doc: 'summary', extra: true },
          },
        },
        'bad-item-status-extra',
        ctx,
      ),
    'invalid_ui_spec',
    'workspaceTabs.itemStatus',
  );

  // itemStatus.keyParam must be declared in keyParams
  expectThrow(
    () =>
      validateUiSpecLate(
        'screen',
        {
          id: 'bad-item-status-keyparam',
          workspaceTabs: {
            keyParams: ['vault'],
            itemStatus: { doc: 'summary', keyParam: 'id' },
          },
        },
        'bad-item-status-keyparam',
        ctx,
      ),
    'invalid_ui_spec',
    'workspaceTabs.itemStatus.keyParam',
  );

  // itemStatus.itemsField rejects prototype keys
  for (const unsafeField of ['__proto__', 'constructor', 'prototype']) {
    expectThrow(
      () =>
        validateUiSpecLate(
          'screen',
          {
            id: 'bad-item-status-proto',
            workspaceTabs: {
              keyParams: ['id'],
              itemStatus: { doc: 'summary', itemsField: unsafeField },
            },
          },
          'bad-item-status-proto',
          ctx,
        ),
      'invalid_ui_spec',
      'forbidden (prototype key)',
    );
  }
});

