/**
 * Table-driven boundary unit tests for every UI surface in `UI_SURFACES`: valid declarations,
 * invalid field diagnostics, reserved words/shortcuts, duplicate 409 conflicts, prototype-key
 * guards, `workspaceTabs` subset invariants, and `screen.activity`.
 */
import { throwsCode } from './helpers/errors.js'
import { test } from 'vitest'
import { UI_SURFACES, type PluginUiContribution, type UiSurfaceName } from '@helmx/protocol'
import { UiSpecValidation } from '../src/plugins/ui-spec-validators.js'

const PROTOTYPE_KEYS = ['__proto__', 'constructor', 'prototype'] as const
const VALID_CLIENT = { module: 'a.tsx', export: 'X' }

function validateSurface(surface: UiSurfaceName, spec: Record<string, unknown>, siblings: PluginUiContribution[] = []): void {
  const id = typeof spec['id'] === 'string' ? spec['id'] : 'x'
  const validation = new UiSpecValidation('p1', surface, id, spec, siblings)
  validation.common()
  validation.validate(UI_SURFACES[surface].phase)
}

type InvalidCase = readonly [surface: UiSurfaceName, spec: Record<string, unknown>, msg: string, code?: string, siblings?: PluginUiContribution[], status?: number]

test('valid specs pass across all early and late UI surfaces', () => {
  const cmdSiblings: PluginUiContribution[] = [{ pluginId: 'p1', surface: 'commandPalette', spec: { id: 'c0', slash: 'chart' } }]
  const localizedPanel = {
    id: 'ok1',
    label: { en: 'Manager', 'zh-CN': '管理' },
    description: { en: 'Manage rules', 'zh-CN': '管理规则' },
    keywords: ['cron', 'webhook', '定时'],
  }
  const validCases: ReadonlyArray<readonly [UiSurfaceName, Record<string, unknown>, PluginUiContribution[]?]> = [
    ['commandPalette', { id: 'c1', slash: 'diagram', shortcut: 'Ctrl+.', actionId: 'act' }, cmdSiblings],
    ['commandPalette', { id: 'c2', shortcut: 'Mod+Shift+P', actionId: 'act' }, cmdSiblings],
    ['commandPalette', { id: 'nav-tiers', target: 'screen:builtin:tiers/manager?create=1', description: { en: 'Create a model tier', 'zh-CN': '新建模型档位' }, keywords: ['tier', 'model routing', '模型档位'] }],
    ['commandPalette', { id: 'create-note', create: true, createLabel: { en: 'Note', 'zh-CN': '笔记' }, target: 'screen:p1/library?create=1' }],
    ['commandPalette', { id: 'max-target', target: 'a'.repeat(512), keywords: [] }],
    ['commandPalette', { id: 'client-only', client: { module: 'index.tsx', export: 'Cmd' } }],
    ['commandPalette', { id: 'scoped-cmd', target: 'screen:p1/main', surfaces: ['screen', 'conversation', 'plugins'], screenIds: ['main', 'p1/detail'] }],
    ['commandPalette', { id: 'scoped-bare-n', shortcut: 'N', screenIds: ['library'], actionId: 'act' }, [{ pluginId: 'p1', surface: 'commandPalette', spec: { id: 'other-screen-n', shortcut: 'N', screenIds: ['archive'], actionId: 'act' } }]],
    ['commandPalette', { id: 'scoped-bare-lower', shortcut: 'e', screenIds: ['library'], actionId: 'act' }],
    ['commandPalette', { id: 'scoped-chord-disjoint', shortcut: 'Mod+P', screenIds: ['archive'], actionId: 'act' }, [{ pluginId: 'p1', surface: 'commandPalette', spec: { id: 'other-screen-p', shortcut: 'Ctrl+P', screenIds: ['library'], actionId: 'act' } }]],
    ['commandPalette', { id: 'btw', slash: 'btw', acceptsArgs: true, argField: 'question', actionId: 'ask' }],
    ['commandPalette', { id: 'btw-local', slash: 'btw2', acceptsArgs: true, actionId: 'ask' }],
    ['commandPalette', { id: 'handoff', slash: 'handoff', acceptsArgs: true, argField: 'args', actionId: 'handoff', requiresClient: true }],
    ['plugin.slot', { id: 's1', target: 'owner/panel', client: VALID_CLIENT }],
    ['timeline.renderer', { id: 't1', matchMeta: { renderer: 'bash' } }],
    ['markdown.codeBlock', { id: 'm1', languages: ['mermaid'], client: VALID_CLIENT }],
    ['tool.view', { id: 'v1', toolNames: ['bash'], placement: 'log', line: [{source: 'meta', summary: 'line'}] }],
    ['tool.view', { id: 'v2', toolNames: ['chart'], placement: 'answer', client: VALID_CLIENT }],
    ['tool.view', { id: 'create', toolNames: ['add_doc'], change: 'create' }],
    ['tool.view', { id: 'edit', toolNames: ['edit_doc'], change: 'edit', placement: 'step', line: [{ source: 'meta', summary: 'path' }] }],
    ['tool.view', { id: 'v4', toolNames: ['job'], line: [{ source: 'input', titleBy: [
      { field: 'mode', equals: 'run', title: { en: 'Run', 'zh-CN': '运行' } }, { field: 'send', equals: false, title: 'Draft' },
    ] }] }],
    ['tool.view', { id: 'v3', toolNames: ['suggest'], actionId: 'suggest_discussion', placement: 'after-answer', client: VALID_CLIENT }],
    ['composer.completer', { id: 'cp1', label: 'L', trigger: '@', source: { kind: 'action', actionId: 'list' } }],
    ['composer.completer', { id: 'cp2', label: 'L', trigger: '#', source: { kind: 'doc', name: 'items', itemsField: 'rows' } }],
    ['workbench.panel', { id: 'w1', layout: 'full-bleed', preferredWidth: 'wide', purpose: 'workspace-changes', badge: { doc: 'stats', countField: 'count', toneField: 'tone' } }],
    ['workbench.panel', { id: 'w2', layout: 'padded', preferredWidth: 'compact' }],
    ['screen', localizedPanel],
    ['screen', { id: 'ok2', label: 'Simple', description: 'Plain description', keywords: [] }],
    ['screen', { id: 'library', label: 'Notes', workspaceTabs: { keyParams: ['vault', 'path'], requiredKeyParams: ['path'], itemIcon: 'file-text', titleParam: 'path' } }],
    ['screen', { id: 'docs', label: 'Docs', workspaceTabs: { keyParams: ['doc.id'] } }],
    ['screen', { id: 'ok-item-status', workspaceTabs: { keyParams: ['id'], requiredKeyParams: ['id'], itemIcon: 'terminal', titleParam: 'id', itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id', pruneMissing: true } } }],
    ['screen', { id: 'ok-activity-full', label: 'Workflow Library', activity: { doc: 'runs-signal', itemsField: 'activityItems', itemParam: 'run', defaultParams: { tab: 'runs' }, quietNotify: false } }],
    ['screen', { id: 'ok-activity-minimal', label: 'Activity Only', activity: { doc: 'activity', quietNotify: true } }],
    ['screen', { id: 'ok-activity-with-tabs-without-item-status', label: 'Tabs Without ItemStatus', workspaceTabs: { keyParams: ['path'] }, activity: { doc: 'activity', itemParam: 'edit' } }],
    ['settings.panel', localizedPanel],
    ['settings.panel', { id: 'ok2', label: 'Simple', description: 'Plain description', keywords: [] }],
  ]
  for (const [surface, spec, siblings] of validCases) validateSurface(surface, spec, siblings)
})

test('table-driven invalid specs reject with exact codes and path diagnostics across all surfaces', () => {
  const slashSibling: PluginUiContribution[] = [{ pluginId: 'p1', surface: 'commandPalette', spec: { id: 'c0', slash: 'chart' } }]
  const shortcutSibling: PluginUiContribution[] = [{ pluginId: 'p1', surface: 'commandPalette', spec: { id: 'c0', shortcut: 'Ctrl+P', actionId: 'act' } }]
  const mapBad = <T>(vals: readonly T[], fn: (v: T) => InvalidCase): InvalidCase[] => vals.map(fn)

  const cases: InvalidCase[] = [
    // commandPalette
    ['commandPalette', { id: 'c1', slash: 'new', actionId: 'act' }, 'conflicts with a host reserved command'],
    ['commandPalette', { id: 'c1', slash: 'chart', actionId: 'act' }, 'duplicate declaration slash', 'duplicate_command_slash', slashSibling, 409],
    ['commandPalette', { id: 'c1', shortcut: 'Mod+P', actionId: 'act' }, 'duplicate declaration shortcut', 'duplicate_command_shortcut', shortcutSibling, 409],
    ['commandPalette', { id: 'c1-scoped-collides-global', shortcut: 'Mod+P', screenIds: ['library'], actionId: 'act' }, 'duplicate declaration shortcut', 'duplicate_command_shortcut', shortcutSibling, 409],
    ['commandPalette', { id: 'c1-scoped-overlap', shortcut: 'n', screenIds: ['library', 'editor'], actionId: 'act' }, 'duplicate declaration shortcut', 'duplicate_command_shortcut', [{ pluginId: 'p1', surface: 'commandPalette', spec: { id: 'c0', shortcut: 'N', screenIds: ['editor'], actionId: 'act' } }], 409],
    ['commandPalette', { id: 'c1-global-bare', shortcut: 'N', actionId: 'act' }, 'must be a valid single chord'],
    ...mapBad(['/', 'Escape', 'Enter', 'Space', 'Tab', '0', '.'], (shortcut) => ['commandPalette', { id: 'c1-bad-bare', shortcut, screenIds: ['library'], actionId: 'act' }, 'must be a valid single chord']),
    ['commandPalette', { id: 'c1', slash: 'chart' }, 'must bind actionId when declaring slash'],
    ['commandPalette', { id: 'slash-target', slash: 'open', target: 'screen:p1/main' }, 'must bind actionId when declaring slash'],
    ['commandPalette', { id: 'untriggerable', title: 'Nothing' }, 'must provide at least one of actionId, client, or target'],
    ['commandPalette', { id: 'bad-create-flag', create: 'true', target: 'screen:p1/library' }, 'create must be true'],
    ['commandPalette', { id: 'create-label-without-create', createLabel: 'Note', target: 'screen:p1/library' }, 'createLabel requires create: true'],
    ['commandPalette', { id: 'blank-create-label', create: true, createLabel: { en: ' ' }, target: 'screen:p1/library' }, 'createLabel must be non-empty localized text'],
    ['commandPalette', { id: 'bad-draft', composerDraft: true, actionId: 'act' }, 'composerDraft requires'],
    ['commandPalette', { id: 'bad-requires-client', requiresClient: 'true', actionId: 'act' }, 'requiresClient must be true'],
    ['commandPalette', { id: 'bad-requires-client-flag', requiresClient: false, actionId: 'act' }, 'requiresClient must be true'],
    ...mapBad([undefined, 'command:new-note', 'screen:p1/library?create'], (target) => ['commandPalette', { id: 'create-needs-screen', create: true, target }, 'create requires a valid screen navigation target']),
    ...mapBad([{ actionId: 'create' }, { client: VALID_CLIENT }, { scope: { profileIds: ['assistant'] } }], (extra) => ['commandPalette', { id: 'create-requires-global-navigation', create: true, target: 'screen:p1/library', ...extra }, 'create requires global navigation']),
    ['commandPalette', { id: 'dup-surf', target: 'screen:p1/main', surfaces: ['screen', 'screen'] }, 'surfaces contains duplicate items'],
    ['commandPalette', { id: 'dup-screen-ids', target: 'screen:p1/main', screenIds: ['main', 'main'] }, 'screenIds contains duplicate items'],
    ['commandPalette', { id: 'no-slash', acceptsArgs: true, actionId: 'ask' }, 'acceptsArgs requires slash to be declared'],
    ['commandPalette', { id: 'no-args', slash: 'ask2', argField: 'question', actionId: 'ask' }, 'argField requires acceptsArgs: true'],
    ...mapBad(['', '   ', ' Ctrl+.', 'Ctrl+. ', 'Ctrl+\n.', 'A'.repeat(33), 123], (shortcut) => ['commandPalette', { id: 'c1', shortcut, actionId: 'act' }, 'shortcut must be a trimmed non-empty string']),
    ...mapBad(['Shift+A', 'Alt+Shift+P', 'Mod+Ctrl+P', 'Ctrl+F1'], (shortcut) => ['commandPalette', { id: 'c1', shortcut, actionId: 'act' }, 'must be a valid single chord']),
    ...mapBad(['Mod+K', 'Ctrl+K', 'Mod+G', 'Ctrl+G', 'Ctrl+;', 'Mod+Shift+O', 'Ctrl+L'], (shortcut) => ['commandPalette', { id: 'c1', shortcut, actionId: 'act' }, 'conflicts with a host reserved shortcut']),
    ...mapBad(['', '   ', ' screen:p1/main', 'screen:p1/main ', 'screen:p1/main\nx', 'screen:p1/main\tx', 'a'.repeat(513), 42], (target) => ['commandPalette', { id: 'bad-t', target }, 'target must be a trimmed non-empty string']),
    ...mapBad(['not-array', [''], ['   '], [' leading'], ['trailing '], ['a\nb'], [123]], (keywords) => ['commandPalette', { id: 'bad-kw', target: 'screen:p1/main', keywords }, 'keywords must be an array of non-empty trimmed strings']),
    ...mapBad(['', '   ', { fr: 'bonjour' }, { en: 'ok', 'zh-CN': '  ' }, 42], (description) => ['commandPalette', { id: 'bad-desc', target: 'screen:p1/main', description }, 'description must be display copy']),
    ...mapBad([[], ['bogus'], ['screen', 'invalid'], 'screen', [123]], (surfaces) => ['commandPalette', { id: 'bad-surf', target: 'screen:p1/main', surfaces }, 'surfaces must be a non-empty array of valid Omnibox surface kinds']),
    ...mapBad([[], [''], ['   '], [' leading'], ['trailing '], ['a\nb'], ['x'.repeat(257)], 'main', [123]], (screenIds) => ['commandPalette', { id: 'bad-screen-ids', target: 'screen:p1/main', screenIds }, 'screenIds must be a non-empty array of non-empty trimmed strings']),
    ...mapBad(PROTOTYPE_KEYS, (argField) => ['commandPalette', { id: 'unsafe-key', slash: 'unsafe', acceptsArgs: true, argField, actionId: 'ask' }, 'prototype key']),

    // plugin.slot / timeline.renderer / markdown.codeBlock / tool.view / composer.completer / workbench.panel
    ['plugin.slot', { id: 's1', target: 'owner/panel' }, 'must declare client component reference'],
    ['plugin.slot', { id: 's1', target: 'a/b/c', client: VALID_CLIENT }, "must exactly contains a '/'"],
    ['plugin.slot', { id: 's1', target: 'ow ner/panel', client: VALID_CLIENT }, 'segment identifier illegal'],
    ['timeline.renderer', { id: 't1', matchMeta: { renderer: 'bash', extra: 1 } }, 'matchMeta only allows { renderer: non-empty string }'],
    ['markdown.codeBlock', { id: 'm1', languages: ['mermaid', 'mermaid'], client: VALID_CLIENT }, 'languages contains duplicate items'],
    ['markdown.codeBlock', { id: 'm1', languages: ['mermaid'] }, 'must declare a client component reference'],
    ['tool.view', { id: 'v1', toolNames: ['bash'], placement: 'pinned' }, 'placement must be'],
    ['tool.view', { id: 'v', toolNames: ['doc'], change: 'write' }, 'change must be'],
    ...mapBad(['log', 'record', 'answer', 'after-answer'], placement =>
      ['tool.view', { id: 'v', toolNames: ['doc'], placement, change: 'create', client: VALID_CLIENT }, 'change requires step placement']),
    ['tool.view', { id: 'v', toolNames: ['doc'], change: 'edit', line: [{ source: 'meta', summary: 'path' }, { source: 'meta', outcome: 'label' }] }, 'change does not allow a line outcome'],
    ...mapBad(['', 'not a key', 'nested.title', '__proto__', 42, null], summary => ['tool.view', { id: 'v1', toolNames: ['job'], line: [{ source: 'meta', summary }] }, 'line requires']),
    ...mapBad([[], [{}], [{ source: 'input' }], [{ source: 'result', summary: 'label' }], [{ source: 'input', model: 'prototype' }], [{ source: 'input', unknown: 'field' }]], line => ['tool.view', { id: 'v1', toolNames: ['job'], line }, 'line requires']),
    ...mapBad([[], [{ field: '__proto__', equals: 'run', title: 'Run' }], [{ field: 'mode', equals: {}, title: 'Run' }],
      [{ field: 'mode', equals: 'run', title: { en: ' ' } }]], titleBy => ['tool.view', { id: 'v1', toolNames: ['job'], line: [{ source: 'input', titleBy }] }, 'line requires']),
    ['tool.view', { id: 'v', toolNames: ['job'], line: [{ source: 'input', thinkingLevel: 'level' }] }, 'thinkingLevel requires'],
    ['tool.view', { id: 'v', toolNames: ['job'], line: [{ source: 'input', outcome: 'choice' }] }, 'outcome requires'],
    ['tool.view', { id: 'v', toolNames: ['job'], unexpected: true }, 'unknown tool view field'],
    ...['answer', 'after-answer'].flatMap(placement => [
      ['tool.view', { id: 'v1', toolNames: ['suggest'], placement }, `placement '${placement}' requires`],
      ['tool.view', { id: 'v1', toolNames: ['suggest'], placement, client: VALID_CLIENT, replaceRow: false }, 'always replace'],
    ] as const),
    ['tool.view', { id: 'v1', toolNames: ['bash'], replaceRow: 'yes' }, 'replaceRow must be boolean value'],
    ['tool.view', { id: 'v1', toolNames: ['bash'], replaceRow: true }, 'replaceRow requires a client'],
    ...mapBad(['', ' ', 'p1.suggest', 'a/b', 42, null], (actionId) => ['tool.view', { id: 'v3', toolNames: ['suggest'], actionId }, 'actionId must be a valid action identifier']),
    ['tool.view', { id: 'v4', toolNames: [], actionId: 'suggest' }, 'toolNames must be non-empty string array'],
    ['composer.completer', { id: 'cp1', label: 'L', trigger: '@' }, "requires source"],
    ['composer.completer', { id: 'cp1', label: 'L', trigger: '@', client: VALID_CLIENT, source: { kind: 'action', actionId: 'x' } }, 'disallows declaring client'],
    ['composer.completer', { id: 'cp1', label: 'L', trigger: '@', source: { kind: 'doc', name: 'items', itemsField: '__proto__' } }, 'safe top-level key'],
    ['workbench.panel', { id: 'w1', badge: { doc: 'stats', unknown: 1 } }, 'badge only allows'],
    ['workbench.panel', { id: 'w1', layout: 'grid' }, "layout must be 'padded' | 'full-bleed'"],
    ['workbench.panel', { id: 'w1', preferredWidth: 'huge' }, "preferredWidth must be 'compact' | 'wide'"],
    ['workbench.panel', { id: 'w1', purpose: 'workspace-files' }, "purpose must be 'workspace-changes'"],
    ['workbench.panel', { id: 'w1', purpose: 123 }, "purpose must be 'workspace-changes'"],

    // screen & settings.panel shared description/keywords rules
    ...(['screen', 'settings.panel'] as const).flatMap<InvalidCase>((surface) => [
      ...mapBad(['', '  ', { de: 'Hallo' }, { en: '' }, 99], (description) => [surface, { id: 'bad-d', label: 'X', description }, 'description must be display copy']),
      ...mapBad(['cron', [''], ['  '], [' padded'], ['padded '], ['a\tb'], [null]], (keywords) => [surface, { id: 'bad-k', label: 'X', keywords }, 'keywords must be an array of non-empty trimmed strings']),
    ]),

    // screen.workspaceTabs & itemStatus
    ['screen', { id: 'bad', workspaceTabs: 'vault' }, 'workspaceTabs must be a plain object'],
    ['screen', { id: 'unknown', workspaceTabs: { keyParams: ['path'], defaultKeyParams: { vault: 'default' } } }, 'must be declared'],
    ['screen', { id: 'required', workspaceTabs: { keyParams: ['path'], defaultKeyParams: { path: 'new' } } }, 'must use optional keys'],
    ['screen', { id: 'bad-extra', workspaceTabs: { keyParams: ['path'], extra: true } }, 'workspaceTabs only allows'],
    ['screen', { id: 'empty', workspaceTabs: { keyParams: [] } }, 'workspaceTabs.keyParams'],
    ['screen', { id: 'bad-key', workspaceTabs: { keyParams: ['bad key'] } }, 'workspaceTabs.keyParams'],
    ['screen', { id: 'dup', workspaceTabs: { keyParams: ['path', 'path'] } }, 'keyParams contains duplicate items'],
    ...mapBad(PROTOTYPE_KEYS, (k) => ['screen', { id: 'unsafe', workspaceTabs: { keyParams: [k] } }, 'prototype key']),
    ['screen', { id: 'req-empty', workspaceTabs: { keyParams: ['path'], requiredKeyParams: [] } }, 'workspaceTabs.requiredKeyParams'],
    ['screen', { id: 'req-dup', workspaceTabs: { keyParams: ['path'], requiredKeyParams: ['path', 'path'] } }, 'requiredKeyParams contains duplicate items'],
    ['screen', { id: 'req-subset', workspaceTabs: { keyParams: ['vault'], requiredKeyParams: ['path'] } }, 'must be declared in workspaceTabs.keyParams'],
    ['screen', { id: 'title-subset', workspaceTabs: { keyParams: ['vault'], titleParam: 'path' } }, 'workspaceTabs.titleParam'],
    ...mapBad(['', '   ', ' file-text', 'file-text '], (itemIcon) => ['screen', { id: 'bad-icon', workspaceTabs: { keyParams: ['path'], itemIcon } }, 'workspaceTabs.itemIcon']),
    ['screen', { id: 'bad-is-extra', workspaceTabs: { keyParams: ['id'], itemStatus: { doc: 'summary', extra: true } } }, 'workspaceTabs.itemStatus'],
    ['screen', { id: 'bad-is-prune', workspaceTabs: { keyParams: ['id'], itemStatus: { doc: 'summary', pruneMissing: 'yes' } } }, 'workspaceTabs.itemStatus.pruneMissing'],
    ['screen', { id: 'bad-is-mr-extra', workspaceTabs: { keyParams: ['id'], itemStatus: { doc: 'summary', markRead: { actionId: 'mark_read', extra: 1 } } } }, 'workspaceTabs.itemStatus.markRead'],
    ['screen', { id: 'bad-is-mr-tones', workspaceTabs: { keyParams: ['id'], itemStatus: { doc: 'summary', markRead: { actionId: 'mark_read', tones: ['working'] } } } }, 'workspaceTabs.itemStatus.markRead.tones'],
    ['screen', { id: 'bad-is-mr-dup', workspaceTabs: { keyParams: ['id'], itemStatus: { doc: 'summary', markRead: { actionId: 'mark_read', tones: ['done', 'done'] } } } }, 'markRead.tones contains duplicate items'],
    ['screen', { id: 'bad-is-mr-proto', workspaceTabs: { keyParams: ['id'], itemStatus: { doc: 'summary', markRead: { actionId: 'mark_read', itemIdParam: '__proto__' } } } }, 'prototype key'],
    ['screen', { id: 'bad-is-kp', workspaceTabs: { keyParams: ['vault'], itemStatus: { doc: 'summary', keyParam: 'id' } } }, 'workspaceTabs.itemStatus.keyParam'],
    ...mapBad(PROTOTYPE_KEYS, (itemsField) => ['screen', { id: 'bad-is-proto', workspaceTabs: { keyParams: ['id'], itemStatus: { doc: 'summary', itemsField } } }, 'forbidden (prototype key)']),

    // screen.activity
    ['screen', { id: 'bad-act-type', activity: 'runs-signal' }, 'activity must be a plain object'],
    ['screen', { id: 'bad-act-extra', activity: { doc: 'activity', extra: 1 } }, 'activity only allows'],
    ['screen', { id: 'bad-act-doc', activity: { doc: 'bad doc!' } }, 'activity.doc'],
    ['screen', { id: 'bad-act-doc-empty', activity: { doc: '' } }, 'activity.doc'],
    ['screen', { id: 'bad-act-field', activity: { doc: 'activity', itemsField: 'bad field' } }, 'activity.itemsField'],
    ['screen', { id: 'bad-act-param', activity: { doc: 'activity', itemParam: 'bad param' } }, 'activity.itemParam'],
    ['screen', { id: 'bad-act-quiet', activity: { doc: 'activity', quietNotify: 'yes' } }, 'activity.quietNotify'],
    ['screen', { id: 'bad-act-mr-proto', activity: { doc: 'activity', markRead: { actionId: 'mark_read', itemIdParam: 'constructor' } } }, 'prototype key'],
    ['screen', { id: 'bad-act-mr-extra', activity: { doc: 'activity', markRead: { actionId: 'mark_read', extra: 1 } } }, 'activity.markRead'],
    ['screen', { id: 'bad-act-mr-tones', activity: { doc: 'activity', markRead: { actionId: 'mark_read', tones: ['blocked'] } } }, 'activity.markRead.tones'],
    ...mapBad<unknown>(
      [{}, ['runs'], { 'bad key': 'runs' }, { tab: ' runs ' }, { tab: '' }, { tab: 'a'.repeat(257) }, Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'v']))],
      (defaultParams) => ['screen', { id: 'bad-act-dp', activity: { doc: 'activity', defaultParams } }, 'activity.defaultParams'],
    ),
    ['screen', { id: 'bad-act-mutex', workspaceTabs: { keyParams: ['id'], itemStatus: { doc: 'summary' } }, activity: { doc: 'activity' } }, 'activity cannot be declared together with workspaceTabs.itemStatus'],
    ['screen', { id: 'bad-act-collide', activity: { doc: 'runs-signal', itemParam: 'tab', defaultParams: { tab: 'runs' } } }, 'activity.itemParam "tab" must not collide with activity.defaultParams'],
    ...mapBad(PROTOTYPE_KEYS, (itemsField) => ['screen', { id: 'bad-act-field-proto', activity: { doc: 'activity', itemsField } }, 'forbidden (prototype key)']),
    ...mapBad(PROTOTYPE_KEYS, (itemParam) => ['screen', { id: 'bad-act-param-proto', activity: { doc: 'activity', itemParam } }, 'forbidden (prototype key)']),
    ...mapBad(PROTOTYPE_KEYS, (dpKey) => [
      'screen',
      { id: 'bad-act-dp-proto', activity: { doc: 'activity', defaultParams: Object.defineProperty({}, dpKey, { value: 'runs', enumerable: true, configurable: true, writable: true }) } },
      'forbidden (prototype key)',
    ]),
  ]

  for (const [surface, spec, expectedMessage, code = 'invalid_ui_spec', siblings, status] of cases) {
    throwsCode(() => validateSurface(surface, spec, siblings), code, status, expectedMessage)
  }
})
