/**
 * ui-spec-validators.ts: per-surface `registerUi` validation behind one descriptor-driven dispatch.
 * Compiles `@helmx/protocol`'s `UI_SPEC_SCHEMAS` with declarative path-prefix diagnostic tables
 * plus explicit cross-field and prototype-key guards.
 */
import {
  HelmxError,
  OMNIBOX_SURFACE_KINDS,
  OVERVIEW_CARD_META_SLOT,
  RESERVED_SLASH_COMMANDS,
  SIDEBAR_ITEM_BADGE_FIELDS,
  UI_SPEC_PATTERNS,
  UI_SPEC_SCHEMAS,
  UI_SURFACES,
  WORKBENCH_PANEL_BADGE_FIELDS,
  compileValidator,
  findIssueByPathPrefix,
  isPlainObject,
  isReservedPluginCommandShortcut,
  parseNavigationTarget,
  parseNonEmptyLocalizedText,
  parsePluginCommandShortcut,
  pluginShortcutConflictKey,
  type CompiledSchemaValidator,
  type PluginUiContribution,
  type UiSurfaceMethodName,
  type UiSurfaceName,
  type UiSurfacePhase,
} from '@helmx/protocol';

const RESERVED_COMMAND_SLASH: ReadonlySet<string> = new Set(RESERVED_SLASH_COMMANDS);
const UNSAFE_TOP_LEVEL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface UiSpecContext {
  pluginId: string;
  surface: UiSurfaceName;
  fnName: UiSurfaceMethodName;
  clientRoot?: string;
  hasBuildProvider: boolean;
  siblings: readonly PluginUiContribution[];
}

type UiSpecValidator = (spec: Record<string, unknown>, id: string, ctx: UiSpecContext) => void;
type PathRule = readonly [
  prefix: string,
  suffix: string | ((spec: Record<string, unknown>) => string),
  details?: ((ctx: UiSpecContext, id: string, spec: Record<string, unknown>) => Record<string, unknown> | undefined) | null,
];

const SURFACE_VALIDATOR_CACHE = Object.fromEntries(
  (Object.keys(UI_SPEC_SCHEMAS) as UiSurfaceName[]).map((s) => [s, compileValidator(UI_SPEC_SCHEMAS[s])]),
) as Record<UiSurfaceName, CompiledSchemaValidator>;

function failCtx(ctx: UiSpecContext, suffix: string, details?: Record<string, unknown>): never {
  throw new HelmxError('invalid_ui_spec', `plugin ${ctx.pluginId} ui.${ctx.fnName} ${suffix}`, 400, details);
}

function validateWithRules(
  surface: UiSurfaceName,
  spec: Record<string, unknown>,
  id: string,
  ctx: UiSpecContext,
  rules: readonly PathRule[],
  fallback: string | ((spec: Record<string, unknown>) => { suffix: string; details?: Record<string, unknown> }),
  fallbackHasDetails = true,
): void {
  const validator = SURFACE_VALIDATOR_CACHE[surface];
  if (validator.check(spec)) return;
  const hit = findIssueByPathPrefix(validator.errors(spec), rules.map(([p]) => p));
  const matched = hit ? rules.find(([p]) => hit.instancePath === p || (hit.instancePath?.startsWith(`${p}/`) ?? false)) : undefined;
  if (matched) {
    const [, suffixOrFn, detailsOpt] = matched;
    const suffix = typeof suffixOrFn === 'function' ? suffixOrFn(spec) : suffixOrFn;
    const details =
      detailsOpt === null ? undefined : detailsOpt !== undefined ? detailsOpt(ctx, id, spec) : { pluginId: ctx.pluginId, id };
    failCtx(ctx, suffix, details);
  }
  if (typeof fallback === 'function') {
    const { suffix, details } = fallback(spec);
    failCtx(ctx, suffix, details);
  }
  failCtx(ctx, fallback, fallbackHasDetails ? { pluginId: ctx.pluginId, id } : undefined);
}

const assertUnique = (values: readonly string[], ctx: UiSpecContext, id: string, field: string): void => {
  if (new Set(values).size !== values.length) failCtx(ctx, `${field} contains duplicate items`, { pluginId: ctx.pluginId, id });
};

const assertSafeKey = (value: string, ctx: UiSpecContext, suffix: string, details: Record<string, unknown>): void => {
  if (UNSAFE_TOP_LEVEL_KEYS.has(value)) failCtx(ctx, suffix, details);
};

const assertSafeField = (
  value: string | undefined,
  label: string,
  detailKey: string,
  id: string,
  ctx: UiSpecContext,
): void => {
  if (value !== undefined) {
    assertSafeKey(value, ctx, `${label} "${value}" is forbidden (prototype key)`, { pluginId: ctx.pluginId, id, [detailKey]: value });
  }
};

const validateOptionalDescription = (spec: Record<string, unknown>, id: string, ctx: UiSpecContext): void => {
  if (spec['description'] !== undefined && parseNonEmptyLocalizedText(spec['description']) === undefined) {
    failCtx(ctx, "description must be display copy (non-empty string or { en, 'zh-CN' } map with non-blank values)", {
      pluginId: ctx.pluginId,
      id,
      field: 'description',
    });
  }
};

export function resolveCommandShortcutScopes(pluginId: string, rawScreenIds: unknown): ReadonlySet<string> | null {
  if (!Array.isArray(rawScreenIds) || rawScreenIds.length === 0) return null;
  const out = new Set<string>();
  for (const item of rawScreenIds) {
    if (typeof item === 'string' && item.length > 0) out.add(item.includes('/') ? item : `${pluginId}/${item}`);
  }
  return out.size > 0 ? out : null;
}

export function commandShortcutScopesOverlap(a: ReadonlySet<string> | null, b: ReadonlySet<string> | null): boolean {
  if (a === null || b === null) return true;
  for (const screenId of a) if (b.has(screenId)) return true;
  return false;
}

const COMMAND_PALETTE_RULES: readonly PathRule[] = [
  ['/slash', 'slash must match /^[a-z0-9][a-z0-9:_-]{0,63}$/ (without leading /)', (c, id, s) => ({ pluginId: c.pluginId, id, slash: String(s['slash']) })],
  ['/acceptsArgs', 'acceptsArgs must be a boolean'],
  ['/argField', 'argField must be a non-empty trimmed string'],
  ['/actionId', 'actionId must be a valid action identifier', null],
  ['/actionPluginId', 'actionPluginId must be a non-empty plugin ID'],
  ['/shortcut', 'shortcut must be a trimmed non-empty string (max 32 chars)', (c, id, s) => ({ pluginId: c.pluginId, id, shortcut: String(s['shortcut']) })],
  ['/target', 'target must be a trimmed non-empty string (max 512 chars)', (c, id, s) => ({ pluginId: c.pluginId, id, target: String(s['target']) })],
  ['/keywords', 'keywords must be an array of non-empty trimmed strings'],
  ['/surfaces', `surfaces must be a non-empty array of valid Omnibox surface kinds (${OMNIBOX_SURFACE_KINDS.join(' | ')})`],
  ['/screenIds', 'screenIds must be a non-empty array of non-empty trimmed strings'],
  ['/create', 'create must be true when provided'],
  ['/requiresClient', 'requiresClient must be true when provided'],
];

function validateCommandPaletteSpec(spec: Record<string, unknown>, id: string, ctx: UiSpecContext): void {
  const { pluginId } = ctx;
  validateOptionalDescription(spec, id, ctx);
  validateWithRules('commandPalette', spec, id, ctx, COMMAND_PALETTE_RULES, 'actionPluginId must be a non-empty plugin ID');
  if (spec['createLabel'] !== undefined) {
    if (spec['create'] !== true) failCtx(ctx, 'createLabel requires create: true', { pluginId, id });
    if (parseNonEmptyLocalizedText(spec['createLabel']) === undefined) {
      failCtx(ctx, 'createLabel must be non-empty localized text', { pluginId, id, field: 'createLabel' });
    }
  }
  if (spec['create'] === true) {
    const target = typeof spec['target'] === 'string' ? parseNavigationTarget(spec['target']) : null;
    if (target?.kind !== 'screen') failCtx(ctx, 'create requires a valid screen navigation target', { pluginId, id });
    if (spec['scope'] !== undefined || spec['client'] !== undefined || spec['actionId'] !== undefined) {
      failCtx(ctx, 'create requires global navigation without scope, client, or actionId', { pluginId, id });
    }
  }
  const surfaces = spec['surfaces'] as string[] | undefined;
  const screenIds = spec['screenIds'] as string[] | undefined;
  if (surfaces) assertUnique(surfaces, ctx, id, 'surfaces');
  if (screenIds) assertUnique(screenIds, ctx, id, 'screenIds');

  const shortcut = spec['shortcut'] as string | undefined;
  if (shortcut !== undefined) {
    const allowBareKey = (screenIds?.length ?? 0) > 0;
    const parsed = parsePluginCommandShortcut(shortcut, { allowBareKey });
    if (parsed === null) {
      failCtx(
        ctx,
        allowBareKey
          ? `shortcut "${shortcut}" must be a valid single chord (<Mod|Ctrl>[+Alt][+Shift]+<A-Z|0-9|punctuation>) or screen-scoped bare letter (<A-Z>)`
          : `shortcut "${shortcut}" must be a valid single chord (<Mod|Ctrl>[+Alt][+Shift]+<A-Z|0-9|punctuation>)`,
        { pluginId, id, shortcut },
      );
    }
    if (isReservedPluginCommandShortcut(parsed)) {
      failCtx(ctx, `shortcut "${shortcut}" conflicts with a host reserved shortcut`, { pluginId, id, shortcut });
    }
    const key = pluginShortcutConflictKey(parsed);
    const scopes = resolveCommandShortcutScopes(pluginId, screenIds);
    for (const u of ctx.siblings) {
      if (u.surface !== 'commandPalette') continue;
      const existingSpec = u.spec as { shortcut?: unknown; screenIds?: unknown };
      if (typeof existingSpec.shortcut !== 'string') continue;
      const existingScopes = resolveCommandShortcutScopes(pluginId, existingSpec.screenIds);
      if (
        pluginShortcutConflictKey(existingSpec.shortcut, { allowBareKey: existingScopes !== null }) === key &&
        commandShortcutScopesOverlap(scopes, existingScopes)
      ) {
        throw new HelmxError('duplicate_command_shortcut', `plugin ${pluginId} duplicate declaration shortcut ${shortcut}`, 409, { pluginId, shortcut });
      }
    }
  }
  const slash = spec['slash'] as string | undefined;
  if (slash !== undefined) {
    if (RESERVED_COMMAND_SLASH.has(slash) || slash.startsWith('skill:')) {
      failCtx(ctx, `slash "${slash}" conflicts with a host reserved command (new/clear/compact or skill: prefix)`, { pluginId, id, slash });
    }
    if (ctx.siblings.some((u) => u.surface === 'commandPalette' && (u.spec as { slash?: unknown }).slash === slash)) {
      throw new HelmxError('duplicate_command_slash', `plugin ${pluginId} duplicate declaration slash trigger term /${slash}`, 409, { pluginId, slash });
    }
  }
  const actionId = spec['actionId'];
  if (slash !== undefined && actionId === undefined) failCtx(ctx, 'must bind actionId when declaring slash');
  if (spec['acceptsArgs'] === true && slash === undefined) failCtx(ctx, 'acceptsArgs requires slash to be declared', { pluginId, id });
  const argField = spec['argField'] as string | undefined;
  if (argField !== undefined) {
    if (spec['acceptsArgs'] !== true) failCtx(ctx, 'argField requires acceptsArgs: true', { pluginId, id, argField });
    assertSafeField(argField, 'argField', 'argField', id, ctx);
  }
  if (actionId === undefined && spec['client'] === undefined && spec['target'] === undefined) {
    failCtx(ctx, 'must provide at least one of actionId, client, or target (command must be triggerable)', { pluginId, id });
  }
}

function validateSlotSpec(spec: Record<string, unknown>, id: string, ctx: UiSpecContext): void {
  const { pluginId } = ctx;
  validateWithRules('plugin.slot', spec, id, ctx, [
    ['/trackingDoc', 'trackingDoc must be a valid doc name'],
  ], ' target must be non-empty string (<ownerPluginId>/<slotName>)');
  if (spec.trackingDoc !== undefined) {
    assertSafeField(spec.trackingDoc as string, 'trackingDoc', 'doc', id, ctx);
    if (spec.target !== OVERVIEW_CARD_META_SLOT) failCtx(ctx, `trackingDoc requires target ${OVERVIEW_CARD_META_SLOT}`, { pluginId, id });
  }
  const target = spec['target'] as string;
  const slash = target.indexOf('/');
  if (slash <= 0 || slash !== target.lastIndexOf('/')) {
    failCtx(ctx, ` target "${target}" must exactly contains a '/'(<ownerPluginId>/<slotName>)`, { pluginId, id, target });
  }
  if (!UI_SPEC_PATTERNS.slotOwnerPluginId.test(target.slice(0, slash)) || !UI_SPEC_PATTERNS.slotName.test(target.slice(slash + 1))) {
    failCtx(ctx, ` target "${target}" segment identifier illegal (ownerPluginId allows : _ -,slotName allows . _ -)`, { pluginId, id, target });
  }
  if (spec['client'] === undefined) failCtx(ctx, 'must declare client component reference', { pluginId, id, target });
}

function validateTimelineRendererSpec(spec: Record<string, unknown>, id: string, ctx: UiSpecContext): void {
  if (spec['coalesceAdjacent'] !== undefined && typeof spec['coalesceAdjacent'] !== 'boolean') {
    failCtx(ctx, ' coalesceAdjacent must be a boolean');
  }
  if (spec['matchMeta'] !== undefined && !isPlainObject(spec['matchMeta'])) {
    failCtx(ctx, ' matchMeta only allows { renderer: non-empty string }');
  }
  validateWithRules('timeline.renderer', spec, id, ctx, [], ' matchMeta only allows { renderer: non-empty string }', false);
}

function validateMarkdownCodeBlockSpec(spec: Record<string, unknown>, id: string, ctx: UiSpecContext): void {
  validateWithRules(
    'markdown.codeBlock',
    spec,
    id,
    ctx,
    [],
    'languages must be a non-empty string array of lowercase language identifiers matching /^[a-z0-9][a-z0-9-]{0,31}$/',
  );
  assertUnique(spec['languages'] as string[], ctx, id, 'languages');
  if (spec['client'] === undefined) failCtx(ctx, 'must declare a client component reference', { pluginId: ctx.pluginId, id });
}

const TOOL_VIEW_RULES: readonly PathRule[] = [
  ['/replaceRow', (s) => ` replaceRow must be boolean value (actual:${typeof s['replaceRow']})`],
  ['/foldable', (s) => `foldable must be boolean value (actual:${typeof s['foldable']})`],
  ['/placement', "placement must be 'process' or 'answer'"],
  ['/toolNames', ' toolNames must be non-empty string array'],
  ['/actionId', 'actionId must be a valid action identifier'],
];

const COMPOSER_COMPLETER_RULES: readonly PathRule[] = [
  ['/trigger', "trigger only allows '@' | '#' | ':'", (c, id, s) => ({ pluginId: c.pluginId, id, trigger: String(s['trigger']) })],
  ['/purpose', "purpose only allows 'workspace-files'", (c, id, s) => ({ pluginId: c.pluginId, id, purpose: s['purpose'] })],
];

function diagnoseCompleterSource(source: unknown, id: string, pluginId: string): { suffix: string; details: Record<string, unknown> } {
  const base = { pluginId, id };
  if (!isPlainObject(source)) return { suffix: "requires source ({ kind: 'action' | 'doc' | 'sessionDoc', ... })", details: base };
  const kind = source['kind'];
  if (kind === 'action') {
    if (Object.keys(source).some((k) => k !== 'kind' && k !== 'actionId' && k !== 'actionPluginId')) {
      return { suffix: 'action source only allows { kind, actionId, actionPluginId? }', details: base };
    }
    if (typeof source['actionId'] !== 'string' || source['actionId'].length === 0 || source['actionId'].includes('.')) {
      return { suffix: 'actionId must be a non-empty action ID without dots (use actionPluginId for cross-plugin actions)', details: base };
    }
    return { suffix: 'actionPluginId must be a non-empty plugin ID', details: base };
  }
  if (kind === 'doc' || kind === 'sessionDoc') {
    if (Object.keys(source).some((k) => k !== 'kind' && k !== 'name' && k !== 'itemsField')) {
      return { suffix: `${kind} source only allows { kind, name, itemsField }`, details: base };
    }
    if (typeof source['name'] !== 'string' || !UI_SPEC_PATTERNS.completerDocName.test(source['name'])) {
      return { suffix: `${kind} source name must be a valid public doc name (A-Za-z0-9._-)`, details: { ...base, name: String(source['name']) } };
    }
    return {
      suffix: 'itemsField must be a safe top-level key (rejecting __proto__/constructor/prototype and control characters)',
      details: { ...base, itemsField: String(source['itemsField']) },
    };
  }
  return { suffix: "source.kind only allows 'action' | 'doc' | 'sessionDoc'", details: { ...base, kind: String(kind) } };
}

function validateComposerCompleterSpec(spec: Record<string, unknown>, id: string, ctx: UiSpecContext): void {
  const { pluginId } = ctx;
  if (parseNonEmptyLocalizedText(spec['label']) === undefined) failCtx(ctx, 'need to non-empty display label', { pluginId, id });
  if (spec['client'] !== undefined) {
    failCtx(ctx, 'disallows declaring client (completions render uniformly via host data sources)', { pluginId, id, field: 'client' });
  }
  validateWithRules('composer.completer', spec, id, ctx, COMPOSER_COMPLETER_RULES, (s) => diagnoseCompleterSource(s['source'], id, pluginId));
  const source = spec['source'] as Record<string, unknown>;
  if (spec['purpose'] === 'workspace-files' && source['kind'] !== 'action') {
    failCtx(ctx, "purpose 'workspace-files' requires source.kind === 'action'", { pluginId, id, purpose: spec['purpose'], kind: source['kind'] });
  }
  if ((source['kind'] === 'doc' || source['kind'] === 'sessionDoc') && typeof source['itemsField'] === 'string') {
    assertSafeKey(
      source['itemsField'],
      ctx,
      'itemsField must be a safe top-level key (rejecting __proto__/constructor/prototype and control characters)',
      { pluginId, id, itemsField: source['itemsField'] },
    );
  }
}

const WORKBENCH_PANEL_RULES: readonly PathRule[] = [
  ['/layout', "layout must be 'padded' | 'full-bleed'", (c, id, s) => ({ pluginId: c.pluginId, id, layout: s['layout'] })],
  ['/preferredWidth', "preferredWidth must be 'compact' | 'wide'", (c, id, s) => ({ pluginId: c.pluginId, id, preferredWidth: s['preferredWidth'] })],
  ['/purpose', "purpose must be 'workspace-changes'", (c, id, s) => ({ pluginId: c.pluginId, id, purpose: s['purpose'] })],
  ...WORKBENCH_PANEL_BADGE_FIELDS.map<PathRule>((field) =>
    field === 'doc'
      ? ['/badge/doc', ' badge.doc must be non-empty string (subscribe this plugin public doc name)']
      : [`/badge/${field}`, ` badge.${field} must be non-empty string field name`, (c, id) => ({ pluginId: c.pluginId, id, field })],
  ),
];

function validateWorkbenchPanelSpec(spec: Record<string, unknown>, id: string, ctx: UiSpecContext): void {
  if (spec['visibleFor'] !== undefined) {
    const selector = spec['visibleFor'];
    if (!isPlainObject(selector)) failCtx(ctx, 'visibleFor requires a public doc and a byConversationField');
    for (const key of ['doc', 'byConversationField']) {
      const field = selector[key];
      if (typeof field !== 'string' || !field.trim()) failCtx(ctx, `visibleFor.${key} must be a non-empty string`);
      assertSafeKey(field, ctx, `visibleFor.${key} must be a safe key`, { id, key });
    }
  }
  const badgeFallback = ' badge only allows { doc, countField?, toneField?, byConversationField? }';
  if (spec['badge'] !== undefined && !isPlainObject(spec['badge'])) failCtx(ctx, badgeFallback);
  validateWithRules('workbench.panel', spec, id, ctx, WORKBENCH_PANEL_RULES, badgeFallback, false);
}

const SIDEBAR_ITEM_RULES: readonly PathRule[] = [
  ...SIDEBAR_ITEM_BADGE_FIELDS.map<PathRule>((field) => [
    `/badge/${field}`,
    `badge.${field} must be non-empty string field name`,
    (c, id) => ({ pluginId: c.pluginId, id, field }),
  ]),
  ['/conversationGroups/doc', 'conversationGroups.doc must be a valid doc name'],
  ['/conversationGroups/label', 'conversationGroups.label must be non-empty localized text'],
  ['/conversationGroups/groupParam', 'conversationGroups.groupParam must be a valid screen param key'],
  ['/conversationGroups', 'conversationGroups requires { doc, label, groupParam, homeParams?, links? }'],
];

function validateSidebarItemSpec(spec: Record<string, unknown>, id: string, ctx: UiSpecContext): void {
  const { pluginId } = ctx;
  if (spec['badge'] !== undefined && !isPlainObject(spec['badge'])) {
    failCtx(ctx, 'badge must be a plain object { doc, countField, toneField?, dotField?, summaryField? }', { pluginId, id });
  }
  validateWithRules('sidebar.item', spec, id, ctx, SIDEBAR_ITEM_RULES, 'badge only allows { doc, countField, toneField?, dotField?, summaryField? }');
  const groups = spec['conversationGroups'];
  if (groups !== undefined) {
    if (!isPlainObject(groups)) failCtx(ctx, 'conversationGroups must be a plain object', { pluginId, id });
    assertSafeField(groups.doc as string, 'conversationGroups.doc', 'doc', id, ctx);
    assertSafeField(groups.groupParam as string, 'conversationGroups.groupParam', 'groupParam', id, ctx);
    const links = groups.links as { params: Record<string, string> }[] | undefined;
    for (const params of [groups.homeParams, ...(links ?? []).map(link => link.params)]) {
      if (!params) continue;
      for (const key of Object.keys(params)) {
        assertSafeField(key, 'conversationGroups', 'key', id, ctx);
        if (key === groups.groupParam) failCtx(ctx, 'Group links cannot override the group parameter', { pluginId, id });
      }
    }
    if (typeof spec.target !== 'string' || parseNavigationTarget(spec.target)?.kind !== 'screen') {
      failCtx(ctx, 'conversationGroups requires a screen target', { pluginId, id });
    }
  }
  const badge = spec['badge'] as Record<string, unknown> | undefined;
  if (badge) {
    for (const field of SIDEBAR_ITEM_BADGE_FIELDS) {
      const value = badge[field];
      if (typeof value === 'string') {
        assertSafeKey(value, ctx, `badge.${field} must be a safe top-level doc key (rejecting __proto__/constructor/prototype)`, {
          pluginId,
          id,
          field,
          value,
        });
      }
    }
  }
}

const markReadRules = (path: string, label: string): PathRule[] => [
  [`${path}/actionId`, `${label}.actionId must be a valid action identifier`],
  [`${path}/itemIdParam`, `${label}.itemIdParam must be a valid param key (/^[A-Za-z0-9._-]+$/)`],
  [`${path}/tones`, `${label}.tones must be a non-empty array of 'done' | 'failed'`],
  [path, `${label} only allows { actionId, itemIdParam?, tones? }`],
];

const SCREEN_RULES: readonly PathRule[] = [
  ['/keywords', 'keywords must be an array of non-empty trimmed strings'],
  ['/workspaceTabs/keyParams', 'workspaceTabs.keyParams must be a non-empty array of valid param keys (/^[A-Za-z0-9._-]+$/)'],
  ['/workspaceTabs/requiredKeyParams', 'workspaceTabs.requiredKeyParams must be a non-empty array of valid param keys (/^[A-Za-z0-9._-]+$/)'],
  ['/workspaceTabs/itemIcon', 'workspaceTabs.itemIcon must be a non-empty trimmed string'],
  ['/workspaceTabs/titleParam', 'workspaceTabs.titleParam must be a valid param key (/^[A-Za-z0-9._-]+$/)'],
  ['/workspaceTabs/itemStatus/doc', 'workspaceTabs.itemStatus.doc must be a valid doc name (/^[a-zA-Z0-9._-]+$/)'],
  ['/workspaceTabs/itemStatus/itemsField', 'workspaceTabs.itemStatus.itemsField must be a valid field identifier (/^[a-zA-Z0-9._-]+$/)'],
  ['/workspaceTabs/itemStatus/keyParam', 'workspaceTabs.itemStatus.keyParam must be a valid param key (/^[A-Za-z0-9._-]+$/)'],
  ['/workspaceTabs/itemStatus/pruneMissing', 'workspaceTabs.itemStatus.pruneMissing must be a boolean'],
  ...markReadRules('/workspaceTabs/itemStatus/markRead', 'workspaceTabs.itemStatus.markRead'),
  ['/workspaceTabs/itemStatus', 'workspaceTabs.itemStatus only allows { doc, itemsField?, keyParam?, pruneMissing?, markRead? }'],
  ['/workspaceTabs', 'workspaceTabs only allows { keyParams, requiredKeyParams?, itemIcon?, titleParam?, itemStatus? }'],
  ['/activity/doc', 'activity.doc must be a valid doc name (/^[A-Za-z0-9._-]+$/)'],
  ['/activity/itemsField', 'activity.itemsField must be a valid field identifier (/^[A-Za-z0-9_$][A-Za-z0-9_$-]{0,127}$/)'],
  ['/activity/itemParam', 'activity.itemParam must be a valid param key (/^[A-Za-z0-9._-]+$/)'],
  ['/activity/defaultParams', 'activity.defaultParams must be a non-empty record (1..16 entries) of valid param keys to non-empty trimmed strings (max 256 chars)'],
  ['/activity/quietNotify', 'activity.quietNotify must be a boolean'],
  ...markReadRules('/activity/markRead', 'activity.markRead'),
  ['/activity', 'activity only allows { doc, itemsField?, itemParam?, defaultParams?, quietNotify?, markRead? }'],
];

type MarkReadSpec = { itemIdParam?: string; tones?: string[] };

function validateMarkReadSpec(markRead: MarkReadSpec | undefined, prefix: string, id: string, ctx: UiSpecContext): void {
  if (!markRead) return;
  assertSafeField(markRead.itemIdParam, `${prefix}.itemIdParam`, 'itemIdParam', id, ctx);
  if (markRead.tones) assertUnique(markRead.tones, ctx, id, `${prefix}.tones`);
}

function validateScreenSpec(spec: Record<string, unknown>, id: string, ctx: UiSpecContext): void {
  const { pluginId } = ctx;
  validateOptionalDescription(spec, id, ctx);
  if (spec['workspaceTabs'] !== undefined && !isPlainObject(spec['workspaceTabs'])) {
    failCtx(ctx, 'workspaceTabs must be a plain object { keyParams, requiredKeyParams?, itemIcon?, titleParam?, itemStatus? }', { pluginId, id });
  }
  if (spec['activity'] !== undefined && !isPlainObject(spec['activity'])) {
    failCtx(ctx, 'activity must be a plain object { doc, itemsField?, itemParam?, defaultParams?, quietNotify? }', { pluginId, id });
  }
  validateWithRules('screen', spec, id, ctx, SCREEN_RULES, 'keywords must be an array of non-empty trimmed strings');

  const tabs = spec['workspaceTabs'] as
    | { keyParams: string[]; requiredKeyParams?: string[]; titleParam?: string; itemStatus?: { doc: string; itemsField?: string; keyParam?: string; markRead?: MarkReadSpec } }
    | undefined;
  const activity = spec['activity'] as
    | { doc: string; itemsField?: string; itemParam?: string; defaultParams?: Record<string, string>; quietNotify?: boolean; markRead?: MarkReadSpec }
    | undefined;

  if (tabs?.itemStatus !== undefined && activity !== undefined) {
    failCtx(ctx, 'activity cannot be declared together with workspaceTabs.itemStatus (workspaceTabs.itemStatus already publishes screen activity items)', { pluginId, id });
  }

  if (tabs) {
    assertUnique(tabs.keyParams, ctx, id, 'workspaceTabs.keyParams');
    for (const key of tabs.keyParams) assertSafeField(key, 'workspaceTabs.keyParams', 'key', id, ctx);
    const keySet = new Set(tabs.keyParams);
    const assertInKeys = (val: string | undefined, label: string, detailKey: string): void => {
      if (val !== undefined && !keySet.has(val)) {
        failCtx(ctx, `${label} "${val}" must be declared in workspaceTabs.keyParams`, { pluginId, id, [detailKey]: val });
      }
    };
    if (tabs.requiredKeyParams) {
      assertUnique(tabs.requiredKeyParams, ctx, id, 'workspaceTabs.requiredKeyParams');
      for (const key of tabs.requiredKeyParams) assertInKeys(key, 'workspaceTabs.requiredKeyParams', 'key');
    }
    assertInKeys(tabs.titleParam, 'workspaceTabs.titleParam', 'titleParam');
    assertSafeField(tabs.itemStatus?.itemsField, 'workspaceTabs.itemStatus.itemsField', 'itemsField', id, ctx);
    assertInKeys(tabs.itemStatus?.keyParam, 'workspaceTabs.itemStatus.keyParam', 'keyParam');
    validateMarkReadSpec(tabs.itemStatus?.markRead, 'workspaceTabs.itemStatus.markRead', id, ctx);
  }

  if (activity) {
    assertSafeField(activity.itemsField, 'activity.itemsField', 'itemsField', id, ctx);
    assertSafeField(activity.itemParam, 'activity.itemParam', 'itemParam', id, ctx);
    if (activity.defaultParams) {
      for (const key of Object.keys(activity.defaultParams)) assertSafeField(key, 'activity.defaultParams', 'key', id, ctx);
      if (activity.itemParam !== undefined && Object.hasOwn(activity.defaultParams, activity.itemParam)) {
        failCtx(ctx, `activity.itemParam "${activity.itemParam}" must not collide with activity.defaultParams`, {
          pluginId,
          id,
          itemParam: activity.itemParam,
        });
      }
    }
    validateMarkReadSpec(activity.markRead, 'activity.markRead', id, ctx);
  }
}

const SURFACE_VALIDATORS: { readonly [S in UiSurfaceName]: UiSpecValidator } = {
  'sidebar.item': validateSidebarItemSpec,
  screen: validateScreenSpec,
  'timeline.renderer': validateTimelineRendererSpec,
  'markdown.codeBlock': validateMarkdownCodeBlockSpec,
  'tool.view': (spec, id, ctx) => {
    validateWithRules('tool.view', spec, id, ctx, TOOL_VIEW_RULES, ' toolNames must be non-empty string array');
    if (spec['placement'] === 'answer' && (!spec['client'] || !spec['replaceRow'] || spec['foldable'])) {
      failCtx(ctx, "placement 'answer' requires a client with replaceRow: true and cannot be foldable");
    }
  },
  'composer.completer': validateComposerCompleterSpec,
  'workbench.panel': validateWorkbenchPanelSpec,
  commandPalette: validateCommandPaletteSpec,
  'settings.panel': (spec, id, ctx) => {
    validateOptionalDescription(spec, id, ctx);
    validateWithRules('settings.panel', spec, id, ctx, [], 'keywords must be an array of non-empty trimmed strings');
  },
  'plugin.slot': validateSlotSpec,
};

function runSurfaceValidator(phase: UiSurfacePhase, surface: UiSurfaceName, spec: Record<string, unknown>, id: string, ctx: UiSpecContext): void {
  if (UI_SURFACES[surface].phase === phase) SURFACE_VALIDATORS[surface](spec, id, ctx);
}

export const validateUiSpecEarly = (surface: UiSurfaceName, spec: Record<string, unknown>, id: string, ctx: UiSpecContext): void =>
  runSurfaceValidator('early', surface, spec, id, ctx);

export const validateUiSpecLate = (surface: UiSurfaceName, spec: Record<string, unknown>, id: string, ctx: UiSpecContext): void =>
  runSurfaceValidator('late', surface, spec, id, ctx);
