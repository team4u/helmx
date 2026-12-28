/**
 * ui-spec-validators.ts: per-surface `registerUi` validation behind one descriptor-driven dispatch.
 * Compiles `@helmx/protocol`'s `UI_SPEC_SCHEMAS` with declarative path-prefix diagnostic tables
 * plus explicit cross-field and prototype-key guards.
 */
import {
  FORBIDDEN_JSON_KEY_SET,
  HelmxError,
  OMNIBOX_SURFACE_KINDS,
  OVERVIEW_CARD_META_SLOT,
  RESERVED_SLASH_COMMANDS,
  SIDEBAR_ITEM_BADGE_FIELDS,
  TOOL_VIEW_PLACEMENTS,
  slotTargetIssue,
  UI_SPEC_PATTERNS,
  UI_SPEC_SCHEMAS,
  UI_SURFACES,
  WORKBENCH_PANEL_BADGE_FIELDS,
  compileValidator,
  isPlainObject,
  isReservedPluginCommandShortcut,
  parseNavigationTarget,
  parseNonEmptyLocalizedText,
  parsePluginCommandShortcut,
  pluginShortcutConflictKey,
  type PluginUiContribution,
  type ScreenActivityMarkReadSpec,
  type ScreenSpec,
  type UiSurfaceName,
  type UiSurfacePhase,
} from '@helmx/protocol';

const RESERVED_COMMAND_SLASH: ReadonlySet<string> = new Set(RESERVED_SLASH_COMMANDS);
const KEYWORDS_ERROR = 'keywords must be an array of non-empty trimmed strings';
const ITEMS_FIELD_ERROR = 'itemsField must be a safe top-level key (rejecting __proto__/constructor/prototype and control characters)';

type Spec = Record<string, unknown>;
type PathRule = readonly [
  prefix: string,
  message: string | ((spec: Spec) => string),
  details?: ((spec: Spec) => Spec) | null,
];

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
  ['/slash', 'slash must match /^[a-z0-9][a-z0-9:_-]{0,63}$/ (without leading /)', (s) => ({ slash: String(s['slash']) })],
  ['/acceptsArgs', 'acceptsArgs must be a boolean'],
  ['/argField', 'argField must be a non-empty trimmed string'],
  ['/actionId', 'actionId must be a valid action identifier', null],
  ['/actionPluginId', 'actionPluginId must be a non-empty plugin ID'],
  ['/shortcut', 'shortcut must be a trimmed non-empty string (max 32 chars)', (s) => ({ shortcut: String(s['shortcut']) })],
  ['/target', 'target must be a trimmed non-empty string (max 512 chars)', (s) => ({ target: String(s['target']) })],
  ['/keywords', KEYWORDS_ERROR],
  ['/surfaces', `surfaces must be a non-empty array of valid Omnibox surface kinds (${OMNIBOX_SURFACE_KINDS.join(' | ')})`],
  ['/screenIds', 'screenIds must be a non-empty array of non-empty trimmed strings'],
  ['/create', 'create must be true when provided'],
  ['/composerDraft', 'composerDraft must be true when provided'],
  ['/requiresClient', 'requiresClient must be true when provided'],
];

const TOOL_VIEW_RULES: readonly PathRule[] = [
  ['/replaceRow', (s) => ` replaceRow must be boolean value (actual:${typeof s['replaceRow']})`],
  ['/line', 'line requires 1-8 sources mapping public top-level fields from input or meta'],
  ['/placement', `placement must be one of ${TOOL_VIEW_PLACEMENTS.join(' | ')}`],
  ['/toolNames', ' toolNames must be non-empty string array'],
  ['/actionId', 'actionId must be a valid action identifier'],
];

const COMPOSER_COMPLETER_RULES: readonly PathRule[] = [
  ['/trigger', "trigger only allows '@' | '#' | ':'", (s) => ({ trigger: String(s['trigger']) })],
  ['/purpose', "purpose only allows 'workspace-files'", (s) => ({ purpose: s['purpose'] })],
];

const WORKBENCH_PANEL_RULES: readonly PathRule[] = [
  ['/layout', "layout must be 'padded' | 'full-bleed'", (s) => ({ layout: s['layout'] })],
  ['/preferredWidth', "preferredWidth must be 'compact' | 'wide'", (s) => ({ preferredWidth: s['preferredWidth'] })],
  ['/purpose', "purpose must be 'workspace-changes'", (s) => ({ purpose: s['purpose'] })],
  ...WORKBENCH_PANEL_BADGE_FIELDS.map<PathRule>((field) =>
    field === 'doc'
      ? ['/badge/doc', ' badge.doc must be non-empty string (subscribe this plugin public doc name)']
      : [`/badge/${field}`, ` badge.${field} must be non-empty string field name`, () => ({ field })],
  ),
];

const SIDEBAR_ITEM_RULES: readonly PathRule[] = [
  ...SIDEBAR_ITEM_BADGE_FIELDS.map<PathRule>((field) => [
    `/badge/${field}`,
    `badge.${field} must be non-empty string field name`,
    () => ({ field }),
  ]),
  ['/conversationGroups/doc', 'conversationGroups.doc must be a valid doc name'],
  ['/conversationGroups/label', 'conversationGroups.label must be non-empty localized text'],
  ['/conversationGroups/groupParam', 'conversationGroups.groupParam must be a valid screen param key'],
  ['/conversationGroups', 'conversationGroups requires { doc, label, groupParam, homeParams?, links? }'],
];

const markReadRules = (path: string, label: string): PathRule[] => [
  [`${path}/actionId`, `${label}.actionId must be a valid action identifier`],
  [`${path}/itemIdParam`, `${label}.itemIdParam must be a valid param key (/^[A-Za-z0-9._-]+$/)`],
  [`${path}/tones`, `${label}.tones must be a non-empty array of 'done' | 'failed'`],
  [path, `${label} only allows { actionId, itemIdParam?, tones? }`],
];

const SCREEN_RULES: readonly PathRule[] = [
  ['/keywords', KEYWORDS_ERROR],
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
  ['/workspaceTabs', 'workspaceTabs only allows { keyParams, requiredKeyParams?, defaultKeyParams?, itemIcon?, titleParam?, itemStatus? }'],
  ['/activity/doc', 'activity.doc must be a valid doc name (/^[A-Za-z0-9._-]+$/)'],
  ['/activity/itemsField', 'activity.itemsField must be a valid field identifier (/^[A-Za-z0-9_$][A-Za-z0-9_$-]{0,127}$/)'],
  ['/activity/itemParam', 'activity.itemParam must be a valid param key (/^[A-Za-z0-9._-]+$/)'],
  ['/activity/defaultParams', 'activity.defaultParams must be a non-empty record (1..16 entries) of valid param keys to non-empty trimmed strings (max 256 chars)'],
  ['/activity/quietNotify', 'activity.quietNotify must be a boolean'],
  ...markReadRules('/activity/markRead', 'activity.markRead'),
  ['/activity', 'activity only allows { doc, itemsField?, itemParam?, defaultParams?, quietNotify?, markRead? }'],
];

/** Preserve the ordering of common, surface-specific and client asset diagnostics. */
export class UiSpecValidation {
  constructor(
    private readonly pluginId: string,
    private readonly surface: UiSurfaceName,
    private readonly id: string,
    private readonly spec: Spec,
    private readonly siblings: readonly PluginUiContribution[],
  ) {}

  common(): void {
    for (const field of ['priority', 'order']) {
      const value = this.spec[field];
      if (value !== undefined && !Number.isSafeInteger(value)) {
        this.fail(`${field} must be a safe integer (actual: ${String(value)})`, { field });
      }
    }
    for (const field of ['label', 'title', 'description']) {
      if (this.spec[field] !== undefined && parseNonEmptyLocalizedText(this.spec[field]) === undefined) {
        this.fail(` ${field} must be display copy (non-empty string or { en, 'zh-CN' } map with non-blank values)`, { field });
      }
    }
  }

  validate(phase: UiSurfacePhase): void {
    if (UI_SURFACES[this.surface].phase === phase) this[this.surface]();
  }

  private reject(message: string, details?: Spec): never {
    const prefix = `plugin ${this.pluginId} ui.${UI_SURFACES[this.surface].method}`;
    throw new HelmxError('invalid_ui_spec', `${prefix} ${message}`, 400, details);
  }

  private fail(message: string, details?: Spec): never {
    this.reject(message, { pluginId: this.pluginId, id: this.id, ...details });
  }

  private schema(rules: readonly PathRule[], fallback: string | (() => never), includeId = true): void {
    const validator = compileValidator(UI_SPEC_SCHEMAS[this.surface]);
    if (validator.check(this.spec)) return;
    const issues = validator.errors(this.spec);
    for (const [prefix, message, details] of rules) {
      if (!issues.some(({ instancePath }) => instancePath === prefix || instancePath?.startsWith(`${prefix}/`))) continue;
      const text = typeof message === 'function' ? message(this.spec) : message;
      if (details === null) this.reject(text);
      this.fail(text, details?.(this.spec));
    }
    if (typeof fallback === 'function') fallback();
    else if (includeId) this.fail(fallback);
    else this.reject(fallback);
  }

  private unique(values: readonly string[] | undefined, field: string): void {
    if (values && new Set(values).size !== values.length) this.fail(`${field} contains duplicate items`);
  }

  private safe(value: string | undefined, label: string, key: string): void {
    if (value !== undefined && FORBIDDEN_JSON_KEY_SET.has(value)) {
      this.fail(`${label} "${value}" is forbidden (prototype key)`, { [key]: value });
    }
  }

  private commandPalette(): void {
    const { spec, pluginId } = this;
    this.schema(COMMAND_PALETTE_RULES, 'actionPluginId must be a non-empty plugin ID');
    if (spec.createLabel !== undefined) {
      if (spec.create !== true) this.fail('createLabel requires create: true');
      if (parseNonEmptyLocalizedText(spec.createLabel) === undefined) {
        this.fail('createLabel must be non-empty localized text', { field: 'createLabel' });
      }
    }
    if (spec.create === true) {
      const target = typeof spec.target === 'string' ? parseNavigationTarget(spec.target) : null;
      if (target?.kind !== 'screen') this.fail('create requires a valid screen navigation target');
      if (spec.scope !== undefined || spec.client !== undefined || spec.actionId !== undefined) {
        this.fail('create requires global navigation without scope, client, or actionId');
      }
    }
    const surfaces = spec.surfaces as string[] | undefined;
    const screenIds = spec.screenIds as string[] | undefined;
    this.unique(surfaces, 'surfaces');
    this.unique(screenIds, 'screenIds');

    const shortcut = spec.shortcut as string | undefined;
    if (shortcut !== undefined) {
      const allowBareKey = (screenIds?.length ?? 0) > 0;
      const parsed = parsePluginCommandShortcut(shortcut, { allowBareKey });
      if (parsed === null) {
        const scoped = allowBareKey ? ' or screen-scoped bare letter (<A-Z>)' : '';
        this.fail(`shortcut "${shortcut}" must be a valid single chord (<Mod|Ctrl>[+Alt][+Shift]+<A-Z|0-9|punctuation>)${scoped}`, { shortcut });
      }
      if (isReservedPluginCommandShortcut(parsed)) {
        this.fail(`shortcut "${shortcut}" conflicts with a host reserved shortcut`, { shortcut });
      }
      const key = pluginShortcutConflictKey(parsed);
      const scopes = resolveCommandShortcutScopes(pluginId, screenIds);
      for (const u of this.siblings) {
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
    const slash = spec.slash as string | undefined;
    if (slash !== undefined) {
      if (RESERVED_COMMAND_SLASH.has(slash) || slash.startsWith('skill:')) {
        this.fail(`slash "${slash}" conflicts with a host reserved command (new/clear/compact or skill: prefix)`, { slash });
      }
      if (this.siblings.some((u) => u.surface === 'commandPalette' && (u.spec as { slash?: unknown }).slash === slash)) {
        throw new HelmxError('duplicate_command_slash', `plugin ${pluginId} duplicate declaration slash trigger term /${slash}`, 409, { pluginId, slash });
      }
    }
    const actionId = spec.actionId;
    if (slash !== undefined && actionId === undefined) this.reject('must bind actionId when declaring slash');
    if (spec.acceptsArgs === true && slash === undefined) this.fail('acceptsArgs requires slash to be declared');
    if (spec.composerDraft && (!spec.requiresClient || !spec.argField)) this.fail('composerDraft requires requiresClient and argField');
    const argField = spec.argField as string | undefined;
    if (argField !== undefined) {
      if (spec.acceptsArgs !== true) this.fail('argField requires acceptsArgs: true', { argField });
      this.safe(argField, 'argField', 'argField');
    }
    if (actionId === undefined && spec.client === undefined && spec.target === undefined) {
      this.fail('must provide at least one of actionId, client, or target (command must be triggerable)');
    }
  }

  private 'plugin.slot'(): void {
    const { spec } = this;
    this.schema([
      ['/trackingDoc', 'trackingDoc must be a valid doc name'],
    ], ' target must be non-empty string (<ownerPluginId>/<slotName>)');
    if (spec.trackingDoc !== undefined) {
      this.safe(spec.trackingDoc as string, 'trackingDoc', 'doc');
      if (spec.target !== OVERVIEW_CARD_META_SLOT) this.fail(`trackingDoc requires target ${OVERVIEW_CARD_META_SLOT}`);
    }
    const target = spec.target as string;
    const issue = slotTargetIssue(target);
    if (issue === 'separator') {
      this.fail(` target "${target}" must exactly contains a '/'(<ownerPluginId>/<slotName>)`, { target });
    }
    if (issue === 'identifier') {
      this.fail(` target "${target}" segment identifier illegal (ownerPluginId allows : _ -,slotName allows . _ -)`, { target });
    }
    if (spec.client === undefined) this.fail('must declare client component reference', { target });
  }

  private 'timeline.renderer'(): void {
    const { spec } = this;
    if (spec.coalesceAdjacent !== undefined && typeof spec.coalesceAdjacent !== 'boolean') {
      this.reject(' coalesceAdjacent must be a boolean');
    }
    if (spec.matchMeta !== undefined && !isPlainObject(spec.matchMeta)) {
      this.reject(' matchMeta only allows { renderer: non-empty string }');
    }
    this.schema([], ' matchMeta only allows { renderer: non-empty string }', false);
  }

  private 'markdown.codeBlock'(): void {
    const { spec } = this;
    this.schema([], 'languages must be a non-empty string array of lowercase language identifiers matching /^[a-z0-9][a-z0-9-]{0,31}$/');
    this.unique(spec.languages as string[], 'languages');
    if (spec.client === undefined) this.fail('must declare a client component reference');
  }

  private 'tool.view'(): void {
    const { spec } = this;
    this.schema(TOOL_VIEW_RULES, ' toolNames must be non-empty string array');
    const fields = UI_SPEC_SCHEMAS['tool.view'].properties;
    for (const key of Object.keys(spec)) {
      if (!Object.hasOwn(fields, key) && !['id', 'title', 'client', 'scope', 'priority'].includes(key)) this.fail(`unknown tool view field '${key}'`);
    }
    for (const row of (spec.line ?? []) as Spec[]) {
      if (row.thinkingLevel && !row.model) this.fail('line thinkingLevel requires a model in the same source');
      if (row.outcome && (row.source !== 'meta' || (spec.placement ?? 'step') !== 'step')) this.fail('line outcome requires a step and a meta source');
    }
    if (spec.placement === 'answer' || spec.placement === 'after-answer') {
      if (!spec.client) this.fail(`placement '${spec.placement}' requires a client`);
      if (spec.replaceRow !== undefined) this.fail('answer cards always replace the row');
    } else if (spec.replaceRow && !spec.client) this.fail('replaceRow requires a client');
  }

  private 'settings.panel'(): void {
    this.schema([], KEYWORDS_ERROR);
  }

  private 'composer.completer'(): void {
    const { label, client, source, purpose } = this.spec;
    if (parseNonEmptyLocalizedText(label) === undefined) this.fail('need to non-empty display label');
    if (client !== undefined) this.fail('disallows declaring client (completions render uniformly via host data sources)', { field: 'client' });
    this.schema(COMPOSER_COMPLETER_RULES, () => this.invalidSource(source));
    const { kind, itemsField } = source as Spec;
    if (purpose === 'workspace-files' && kind !== 'action') {
      this.fail("purpose 'workspace-files' requires source.kind === 'action'", { purpose, kind });
    }
    if ((kind === 'doc' || kind === 'sessionDoc') && typeof itemsField === 'string' && FORBIDDEN_JSON_KEY_SET.has(itemsField)) {
      this.fail(ITEMS_FIELD_ERROR, { itemsField });
    }
  }

  private invalidSource(source: unknown): never {
    if (!isPlainObject(source)) this.fail("requires source ({ kind: 'action' | 'doc' | 'sessionDoc', ... })");
    const { kind, actionId, name, itemsField } = source;
    if (kind === 'action') {
      if (Object.keys(source).some(k => k !== 'kind' && k !== 'actionId' && k !== 'actionPluginId')) {
        this.fail('action source only allows { kind, actionId, actionPluginId? }');
      }
      if (typeof actionId !== 'string' || !actionId || actionId.includes('.')) {
        this.fail('actionId must be a non-empty action ID without dots (use actionPluginId for cross-plugin actions)');
      }
      this.fail('actionPluginId must be a non-empty plugin ID');
    }
    if (kind === 'doc' || kind === 'sessionDoc') {
      if (Object.keys(source).some(k => k !== 'kind' && k !== 'name' && k !== 'itemsField')) {
        this.fail(`${kind} source only allows { kind, name, itemsField }`);
      }
      if (typeof name !== 'string' || !UI_SPEC_PATTERNS.completerDocName.test(name)) {
        this.fail(`${kind} source name must be a valid public doc name (A-Za-z0-9._-)`, { name: String(name) });
      }
      this.fail(ITEMS_FIELD_ERROR, { itemsField: String(itemsField) });
    }
    this.fail("source.kind only allows 'action' | 'doc' | 'sessionDoc'", { kind: String(kind) });
  }

  private 'workbench.panel'(): void {
    const { spec } = this;
    if (spec.visibleFor !== undefined) {
      const selector = spec.visibleFor;
      if (!isPlainObject(selector)) this.reject('visibleFor requires a public document selector');
      for (const key of 'sessionDoc' in selector ? ['sessionDoc', 'membershipField'] : ['doc', 'byConversationField']) {
        const field = selector[key];
        if (typeof field !== 'string' || !field.trim()) this.reject(`visibleFor.${key} must be a non-empty string`);
        if (FORBIDDEN_JSON_KEY_SET.has(field)) this.reject(`visibleFor.${key} must be a safe key`, { id: this.id, key });
      }
    }
    const badgeFallback = ' badge only allows { doc, countField?, toneField?, byConversationField? }';
    if (spec.badge !== undefined && !isPlainObject(spec.badge)) this.reject(badgeFallback);
    this.schema(WORKBENCH_PANEL_RULES, badgeFallback, false);
  }

  private 'sidebar.item'(): void {
    const { spec } = this;
    if (spec.badge !== undefined && !isPlainObject(spec.badge)) {
      this.fail('badge must be a plain object { doc, countField, toneField?, dotField?, summaryField? }');
    }
    this.schema(SIDEBAR_ITEM_RULES, 'badge only allows { doc, countField, toneField?, dotField?, summaryField? }');
    const groups = spec.conversationGroups;
    if (groups !== undefined) {
      if (!isPlainObject(groups)) this.fail('conversationGroups must be a plain object');
      this.safe(groups.doc as string, 'conversationGroups.doc', 'doc');
      if (groups.membershipDoc !== undefined) this.safe(groups.membershipDoc as string, 'conversationGroups.membershipDoc', 'doc');
      this.safe(groups.groupParam as string, 'conversationGroups.groupParam', 'groupParam');
      const links = groups.links as { params?: Record<string, string> }[] | undefined;
      for (const params of [groups.homeParams, ...(links ?? []).map(link => link.params)]) {
        if (!params) continue;
        for (const key of Object.keys(params)) {
          this.safe(key, 'conversationGroups', 'key');
          if (key === groups.groupParam) this.fail('Group links cannot override the group parameter');
        }
      }
      if (typeof spec.target !== 'string' || parseNavigationTarget(spec.target)?.kind !== 'screen') {
        this.fail('conversationGroups requires a screen target');
      }
    }
    const badge = spec.badge;
    if (isPlainObject(badge)) {
      for (const field of SIDEBAR_ITEM_BADGE_FIELDS) {
        const value = badge[field];
        if (typeof value === 'string' && FORBIDDEN_JSON_KEY_SET.has(value)) {
          this.fail(`badge.${field} must be a safe top-level doc key (rejecting __proto__/constructor/prototype)`, { field, value });
        }
      }
    }
  }

  private markRead(markRead: ScreenActivityMarkReadSpec | undefined, prefix: string): void {
    this.safe(markRead?.itemIdParam, `${prefix}.itemIdParam`, 'itemIdParam');
    this.unique(markRead?.tones, `${prefix}.tones`);
  }

  private screen(): void {
    const { spec } = this;
    if (spec.workspaceTabs !== undefined && !isPlainObject(spec.workspaceTabs)) {
      this.fail('workspaceTabs must be a plain object { keyParams, requiredKeyParams?, defaultKeyParams?, itemIcon?, titleParam?, itemStatus? }');
    }
    if (spec.activity !== undefined && !isPlainObject(spec.activity)) {
      this.fail('activity must be a plain object { doc, itemsField?, itemParam?, defaultParams?, quietNotify? }');
    }
    this.schema(SCREEN_RULES, KEYWORDS_ERROR);
    const { workspaceTabs: tabs, activity } = spec as Pick<ScreenSpec, 'workspaceTabs' | 'activity'>;
    if (tabs?.itemStatus !== undefined && activity !== undefined) {
      this.fail('activity cannot be declared together with workspaceTabs.itemStatus (workspaceTabs.itemStatus already publishes screen activity items)');
    }

    if (tabs) {
      this.unique(tabs.keyParams, 'workspaceTabs.keyParams');
      for (const key of tabs.keyParams) this.safe(key, 'workspaceTabs.keyParams', 'key');
      const keySet = new Set(tabs.keyParams);
      const assertInKeys = (val: string | undefined, label: string, detailKey: string): void => {
        if (val !== undefined && !keySet.has(val)) {
          this.fail(`${label} "${val}" must be declared in workspaceTabs.keyParams`, { [detailKey]: val });
        }
      };
      if (tabs.requiredKeyParams) {
        this.unique(tabs.requiredKeyParams, 'workspaceTabs.requiredKeyParams');
        for (const key of tabs.requiredKeyParams) assertInKeys(key, 'workspaceTabs.requiredKeyParams', 'key');
      }
      for (const key of Object.keys(tabs.defaultKeyParams ?? {})) {
        assertInKeys(key, 'workspaceTabs.defaultKeyParams', 'key');
        if ((tabs.requiredKeyParams ?? tabs.keyParams).includes(key)) this.fail('workspaceTabs.defaultKeyParams must use optional keys');
      }
      assertInKeys(tabs.titleParam, 'workspaceTabs.titleParam', 'titleParam');
      this.safe(tabs.itemStatus?.itemsField, 'workspaceTabs.itemStatus.itemsField', 'itemsField');
      assertInKeys(tabs.itemStatus?.keyParam, 'workspaceTabs.itemStatus.keyParam', 'keyParam');
      this.markRead(tabs.itemStatus?.markRead, 'workspaceTabs.itemStatus.markRead');
    }

    if (activity) {
      this.safe(activity.itemsField, 'activity.itemsField', 'itemsField');
      this.safe(activity.itemParam, 'activity.itemParam', 'itemParam');
      if (activity.defaultParams) {
        for (const key of Object.keys(activity.defaultParams)) this.safe(key, 'activity.defaultParams', 'key');
        if (activity.itemParam !== undefined && Object.hasOwn(activity.defaultParams, activity.itemParam)) {
          this.fail(`activity.itemParam "${activity.itemParam}" must not collide with activity.defaultParams`, {
            itemParam: activity.itemParam,
          });
        }
      }
      this.markRead(activity.markRead, 'activity.markRead');
    }
  }
}
