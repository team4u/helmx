/**
 * Focused registration-time validators for `CapabilityRegistry.registerAction`.
 *
 * Mechanical shape checks compile from `@helmx/protocol`'s `ACTION_SPEC_SCHEMAS` via
 * `compileValidator`; cross-field & security invariants (prototype keys, `inputSchema.properties`
 * bindings, CLI flag collisions, provider tool naming, core namespace locks, intra-plugin
 * uniqueness) remain explicit.
 */
import {
  ACTION_SPEC_SCHEMAS,
  CORE_CLI_COMMAND_PATHS,
  HelmxError,
  KERNEL_TOOL_NAMES,
  compileValidator,
  isCoreNamespace,
  isJsonObject,
  isPlainObject,
  stripBuiltinNamespace,
  type CompiledSchemaValidator,
  type ConversationScope,
  type PluginActionSpec,
  type PluginActionVisibility,
  type PluginToolTextBlock,
} from '@helmx/protocol';
import { assertConversationScope, assertValidId } from './shared.js';

export const PROVIDER_SAFE_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const FORBIDDEN_CLI_FIELD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CLI_RESERVED_FLAG_NAMES = new Set(['json', 'help', 'input', 'current', 'h']);
export const KERNEL_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(KERNEL_TOOL_NAMES);
const CORE_CLI_COMMAND_PATH_SET: ReadonlySet<string> = new Set<string>(CORE_CLI_COMMAND_PATHS);
export const CORE_CLI_COMMAND_SEGMENT_LIST: ReadonlyArray<readonly string[]> = CORE_CLI_COMMAND_PATHS.map((p) => p.split(' '));

const CLI_COMMAND_VALIDATOR = compileValidator<readonly string[]>(ACTION_SPEC_SCHEMAS.cliCommand);
const CLI_POSITIONAL_VALIDATOR = compileValidator<{ field: string; required?: boolean; readFileInto?: string }>(
  ACTION_SPEC_SCHEMAS.cliPositionalItem,
);
const CLI_DEFAULT_CWD_VALIDATOR = compileValidator<{ field: string; nodeIdField?: string; unlessFields?: string[] }>(
  ACTION_SPEC_SCHEMAS.cliDefaultCwd,
);
const CLI_RESULT_EXTRACT_VALIDATOR = compileValidator<{ path: string[]; requiresFlag?: string }>(
  ACTION_SPEC_SCHEMAS.cliResultExtract,
);
const EXPOSE_AS_TOOL_VALIDATOR = compileValidator<{
  name?: string;
  description?: string;
  replay?: 'safe' | 'unsafe';
  formatOutput?: unknown;
}>(ACTION_SPEC_SCHEMAS.exposeAsToolObject);
const VISIBILITY_VALIDATOR = compileValidator<PluginActionVisibility>(ACTION_SPEC_SCHEMAS.visibility);

const cliKebabCase = (name: string): string => name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();

function failSpec(message: string, details?: Record<string, unknown>): never {
  throw new HelmxError('invalid_action_spec', message, 400, details);
}

function parseActionShape<T>(
  validator: CompiledSchemaValidator<T>,
  value: unknown,
  label: string,
  requirePlainObj = false,
): T {
  if (requirePlainObj && !isPlainObject(value)) failSpec(`${label} must be a plain object`);
  return validator.parse(value, label, 'invalid_action_spec', 400);
}

export interface NormalizedExposeAsTool {
  readonly enabled: boolean;
  readonly explicitToolName?: string;
  readonly toolDescription?: string;
  readonly toolReplay?: 'safe' | 'unsafe';
  readonly formatOutput?: (input: never, output: never) => string | PluginToolTextBlock[];
}

/** Registrable action spec: a handler-backed `ctx.action`, or a handler-less delegation registration. */
export type RegistrableActionSpec<TIn = unknown, TOut = unknown> =
  | PluginActionSpec<TIn, TOut>
  | (Omit<PluginActionSpec<TIn, TOut>, 'handler'> & { readonly handler?: undefined });

/** Resolves the effective dynamic CLI command path for a plugin action, or `undefined` if hidden/non-public/core. */
export function resolveActionCliCommand(
  pluginId: string,
  actionId: string,
  visibility: PluginActionVisibility,
  cli?: PluginActionSpec<unknown, unknown>['cli'],
): readonly string[] | undefined {
  if (isCoreNamespace(pluginId) || visibility !== 'public' || cli?.hidden === true) return undefined;
  return cli?.command ?? [stripBuiltinNamespace(pluginId), actionId];
}

/** Matches CLI `assertNoConflict` semantics: exact equality or either path being a prefix of the other. */
export function cliPathsConflict(a: readonly string[], b: readonly string[]): boolean {
  const minLen = Math.min(a.length, b.length);
  if (minLen === 0) return false;
  for (let i = 0; i < minLen; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Validates and defensively copies `promptSnippet` / `promptGuidelines` at registration. */
export function validatedPromptFields(
  what: string,
  fields: { promptSnippet?: unknown; promptGuidelines?: unknown },
  code: 'invalid_tool_spec' | 'invalid_action_spec',
): { promptSnippet?: string; promptGuidelines?: string[] } {
  if (
    fields.promptSnippet !== undefined &&
    (typeof fields.promptSnippet !== 'string' || fields.promptSnippet.trim().length === 0)
  ) {
    throw new HelmxError(code, `${what} promptSnippet must be a non-empty non-whitespace string`, 400);
  }
  const guidelines = fields.promptGuidelines;
  if (
    guidelines !== undefined &&
    (!Array.isArray(guidelines) ||
      guidelines.length === 0 ||
      Array.from(guidelines).some((item) => typeof item !== 'string' || item.trim().length === 0))
  ) {
    throw new HelmxError(code, `${what} promptGuidelines must be a non-empty array of non-whitespace strings`, 400);
  }
  return {
    ...(typeof fields.promptSnippet === 'string' ? { promptSnippet: fields.promptSnippet } : {}),
    ...(Array.isArray(guidelines) ? { promptGuidelines: [...(guidelines as string[])] } : {}),
  };
}

export function cloneScope(scope: ConversationScope): ConversationScope {
  return {
    ...(scope.conversationIds !== undefined ? { conversationIds: [...scope.conversationIds] } : {}),
    ...(scope.tags !== undefined ? { tags: [...scope.tags] } : {}),
    ...(scope.profileIds !== undefined ? { profileIds: [...scope.profileIds] } : {}),
    ...(scope.modelProviders !== undefined ? { modelProviders: [...scope.modelProviders] } : {}),
    ...(scope.ownedBy !== undefined ? { ownedBy: scope.ownedBy } : {}),
    ...(scope.topLevelOnly !== undefined ? { topLevelOnly: scope.topLevelOnly } : {}),
  };
}

export function validateActionBasics<TIn, TOut>(
  pluginId: string,
  spec: RegistrableActionSpec<TIn, TOut>,
  delegate?: { readonly pluginId: string; readonly actionId: string },
): void {
  assertValidId('action', spec.id);
  if (spec.id.includes('.')) {
    failSpec(`Plugin ${pluginId} action id cannot contain '.' (qualified names split on first '.'): ${spec.id}`);
  }
  if (typeof spec.description !== 'string' || spec.description.length === 0) {
    failSpec(`Plugin ${pluginId} action ${spec.id} is missing description`);
  }
  if (!isJsonObject(spec.inputSchema) || !isJsonObject(spec.outputSchema)) {
    failSpec(`Plugin ${pluginId} action ${spec.id} must declare both inputSchema and outputSchema`);
  }
  if (delegate === undefined && typeof spec.handler !== 'function') {
    failSpec(`Plugin ${pluginId} action ${spec.id} is missing handler`);
  }
  if (delegate !== undefined) {
    if (spec.handler !== undefined) {
      failSpec(`Action ${pluginId}.${spec.id} cannot declare both a handler and a delegate`, { pluginId, actionId: spec.id });
    }
    assertValidId('action', delegate.actionId);
    if (typeof delegate.pluginId !== 'string' || delegate.pluginId.trim().length === 0 || isCoreNamespace(delegate.pluginId)) {
      failSpec(`Core action ${pluginId}.${spec.id} delegate.pluginId must be a non-core plugin id (got ${String(delegate.pluginId)})`, {
        pluginId,
        actionId: spec.id,
        delegatePluginId: delegate.pluginId,
      });
    }
  }
}

function requireCliProperties<TIn, TOut>(
  pluginId: string,
  spec: RegistrableActionSpec<TIn, TOut>,
  feature: string,
): Record<string, unknown> {
  if (spec.inputSchema.type === 'object' && isJsonObject(spec.inputSchema.properties)) {
    return spec.inputSchema.properties as Record<string, unknown>;
  }
  failSpec(`Plugin ${pluginId} action ${spec.id} declared ${feature}, but inputSchema is not an object with properties`);
}

function assertSafeCliFieldRef(
  pluginId: string,
  actionId: string,
  field: unknown,
  label: string,
  properties: Record<string, unknown>,
  expectedType?: 'string' | 'boolean',
): string {
  const prefix = `Plugin ${pluginId} action ${actionId} ${label}`;
  if (typeof field !== 'string' || field.length === 0) failSpec(`${prefix} must be a non-empty string`);
  if (FORBIDDEN_CLI_FIELD_KEYS.has(field)) failSpec(`${prefix} "${field}" is forbidden (prototype key)`);
  if (!Object.hasOwn(properties, field)) failSpec(`${prefix} "${field}" is not in inputSchema.properties`);
  if (expectedType !== undefined) {
    const prop = properties[field] as { type?: unknown } | null | undefined;
    if (prop === null || typeof prop !== 'object' || prop.type !== expectedType) {
      failSpec(`${prefix} "${field}" must have type: ${expectedType}`);
    }
  }
  return field;
}

export function validateActionCliConfig<TIn, TOut>(pluginId: string, spec: RegistrableActionSpec<TIn, TOut>): void {
  const cli = spec.cli;
  if (cli === undefined) return;
  const prefix = `Plugin ${pluginId} action ${spec.id}`;
  if (cli.command !== undefined) parseActionShape(CLI_COMMAND_VALIDATOR, cli.command, `${prefix} cli.command`);
  if (cli.positional !== undefined) {
    if (!Array.isArray(cli.positional)) failSpec(`${prefix} cli.positional must be an array`);
    validateCliPositionals(pluginId, spec.id, cli.positional, requireCliProperties(pluginId, spec, 'cli.positional'));
  }
  if (cli.timeoutMs !== undefined && (typeof cli.timeoutMs !== 'number' || !Number.isFinite(cli.timeoutMs) || cli.timeoutMs < 0)) {
    failSpec(`${prefix} cli.timeoutMs must be a finite number >= 0 (0 disables timeout)`);
  }
  if (cli.defaultCwd !== undefined) {
    const props = requireCliProperties(pluginId, spec, 'cli.defaultCwd');
    const cfg = parseActionShape(CLI_DEFAULT_CWD_VALIDATOR, cli.defaultCwd, `${prefix} cli.defaultCwd`, true);
    assertSafeCliFieldRef(pluginId, spec.id, cfg.field, 'cli.defaultCwd.field', props, 'string');
    if (cfg.nodeIdField !== undefined) {
      assertSafeCliFieldRef(pluginId, spec.id, cfg.nodeIdField, 'cli.defaultCwd.nodeIdField', props, 'string');
    }
    for (const item of cfg.unlessFields ?? []) {
      assertSafeCliFieldRef(pluginId, spec.id, item, 'cli.defaultCwd.unlessFields[]', props);
    }
  }
  if (cli.jsonFileFields !== undefined) {
    validateCliJsonFileFields(
      pluginId,
      spec.id,
      cli.jsonFileFields,
      requireCliProperties(pluginId, spec, 'cli.jsonFileFields'),
      cli.resultExtract !== undefined,
    );
  }
  if (cli.resultExtract !== undefined) {
    const props = requireCliProperties(pluginId, spec, 'cli.resultExtract');
    const cfg = parseActionShape(CLI_RESULT_EXTRACT_VALIDATOR, cli.resultExtract, `${prefix} cli.resultExtract`, true);
    if (cfg.path.some((seg) => FORBIDDEN_CLI_FIELD_KEYS.has(seg))) {
      failSpec(`${prefix} cli.resultExtract.path segments must be safe non-empty strings`);
    }
    if (cfg.requiresFlag !== undefined) {
      assertSafeCliFieldRef(pluginId, spec.id, cfg.requiresFlag, 'cli.resultExtract.requiresFlag', props, 'boolean');
    }
    for (const propName of Object.keys(props)) {
      if (cliKebabCase(propName) === 'result-only') {
        failSpec(`${prefix} cli.resultExtract "--result-only" collides with property "${propName}"`);
      }
    }
  }
}

function validateCliJsonFileFields(
  pluginId: string,
  actionId: string,
  raw: unknown,
  properties: Record<string, unknown>,
  hasResultExtract: boolean,
): void {
  const prefix = `Plugin ${pluginId} action ${actionId} cli.jsonFileFields`;
  if (!Array.isArray(raw) || raw.length === 0) failSpec(`${prefix} must be a non-empty string array`);
  const propFlags = new Set(Object.keys(properties).map(cliKebabCase));
  const seenFields = new Set<string>();
  const seenFlags = new Set<string>();
  for (const item of raw) {
    const field = assertSafeCliFieldRef(pluginId, actionId, item, 'cli.jsonFileFields[]', properties);
    if (seenFields.has(field)) failSpec(`${prefix} duplicates field "${field}"`);
    seenFields.add(field);
    const derivedFlag = `${cliKebabCase(field)}-file`;
    if (
      CLI_RESERVED_FLAG_NAMES.has(derivedFlag) ||
      (hasResultExtract && derivedFlag === 'result-only') ||
      propFlags.has(derivedFlag) ||
      seenFlags.has(derivedFlag)
    ) {
      failSpec(`${prefix} derived flag "--${derivedFlag}" collides with an existing or reserved flag`);
    }
    seenFlags.add(derivedFlag);
  }
}

function validateCliPositionals(
  pluginId: string,
  actionId: string,
  positional: readonly unknown[],
  properties: Record<string, unknown>,
): void {
  const prefix = `Plugin ${pluginId} action ${actionId} cli.positional`;
  const writeTargets = new Set<string>();
  let seenOptional = false;
  for (const pos of positional) {
    const item = parseActionShape(CLI_POSITIONAL_VALIDATOR, pos, `${prefix}[]`, true);
    for (const name of [item.field, item.readFileInto] as const) {
      if (name === undefined) continue;
      if (FORBIDDEN_CLI_FIELD_KEYS.has(name)) failSpec(`${prefix} field name "${name}" is forbidden (prototype key)`);
      if (writeTargets.has(name)) {
        failSpec(`${prefix} duplicates write target "${name}" (field and readFileInto must not overlap)`);
      }
      writeTargets.add(name);
      if (!Object.hasOwn(properties, name)) failSpec(`${prefix} field "${name}" is not in inputSchema.properties`);
    }
    if (item.readFileInto !== undefined) {
      const target = properties[item.readFileInto] as { type?: unknown } | null | undefined;
      if (target === null || typeof target !== 'object' || target.type !== 'string') {
        failSpec(`${prefix} "${item.field}" readFileInto target "${item.readFileInto}" must have type: string`);
      }
    }
    if (item.required === true) {
      if (seenOptional) {
        failSpec(`${prefix} required field "${item.field}" appears after an optional positional (required fields must be contiguous)`);
      }
    } else {
      seenOptional = true;
    }
  }
}

export function parseExposeAsToolSpec<TIn, TOut>(
  pluginId: string,
  spec: RegistrableActionSpec<TIn, TOut>,
): NormalizedExposeAsTool {
  if (spec.exposeAsTool === undefined || spec.exposeAsTool === false) return { enabled: false };
  if (spec.exposeAsTool === true) return { enabled: true };
  const prefix = `Plugin ${pluginId} action ${spec.id} exposeAsTool`;
  const toolCfg = parseActionShape(EXPOSE_AS_TOOL_VALIDATOR, spec.exposeAsTool, prefix, true);
  if (toolCfg.name !== undefined) {
    assertValidId('tool', toolCfg.name);
    if (!PROVIDER_SAFE_TOOL_NAME.test(toolCfg.name)) {
      failSpec(`${prefix}.name "${toolCfg.name}" must match ${PROVIDER_SAFE_TOOL_NAME.source} (provider function naming constraint)`);
    }
  }
  if (toolCfg.formatOutput !== undefined && typeof toolCfg.formatOutput !== 'function') {
    failSpec(`${prefix}.formatOutput must be a function`);
  }
  return {
    enabled: true,
    ...(toolCfg.name !== undefined ? { explicitToolName: toolCfg.name } : {}),
    ...(toolCfg.description !== undefined ? { toolDescription: toolCfg.description } : {}),
    ...(toolCfg.replay !== undefined ? { toolReplay: toolCfg.replay } : {}),
    ...(toolCfg.formatOutput !== undefined
      ? { formatOutput: toolCfg.formatOutput as (input: never, output: never) => string | PluginToolTextBlock[] }
      : {}),
  };
}

export function validateActionVisibilityAndMeta<TIn, TOut>(
  pluginId: string,
  spec: RegistrableActionSpec<TIn, TOut>,
  exposeAsToolEnabled: boolean,
): { visibility: PluginActionVisibility; prompt: { promptSnippet?: string; promptGuidelines?: string[] } } {
  const prefix = `Plugin ${pluginId} action ${spec.id}`;
  assertConversationScope(pluginId, prefix, spec.scope);
  const visibility: PluginActionVisibility =
    spec.visibility !== undefined
      ? parseActionShape(VISIBILITY_VALIDATOR, spec.visibility, `${prefix} visibility`)
      : 'public';
  if (spec.exposeToPrompt !== undefined && typeof spec.exposeToPrompt !== 'boolean') {
    failSpec(`${prefix} exposeToPrompt must be a boolean`);
  }
  if (visibility !== 'public') {
    if (exposeAsToolEnabled) failSpec(`${prefix} with visibility '${visibility}' cannot enable exposeAsTool`);
    if (spec.exposeToPrompt === true) failSpec(`${prefix} with visibility '${visibility}' cannot set exposeToPrompt: true`);
    const cli = spec.cli;
    if (
      cli !== undefined &&
      (cli.hidden === false ||
        cli.command !== undefined ||
        cli.positional !== undefined ||
        cli.defaultCwd !== undefined ||
        cli.jsonFileFields !== undefined ||
        cli.resultExtract !== undefined)
    ) {
      failSpec(`${prefix} with visibility '${visibility}' cannot expose CLI command/positional options`);
    }
  }
  if (spec.idempotent !== undefined && typeof spec.idempotent !== 'boolean') {
    throw new HelmxError('validation_error', `${prefix} idempotent must be a boolean`, 400);
  }
  if (!exposeAsToolEnabled && (spec.presentationMetaSchema !== undefined || spec.projectPresentationMeta !== undefined)) {
    failSpec(`${prefix} may only declare presentationMetaSchema/projectPresentationMeta when exposeAsTool is enabled`);
  }
  if (spec.presentationMetaSchema !== undefined && !isJsonObject(spec.presentationMetaSchema)) {
    failSpec(`${prefix} presentationMetaSchema must be a JSON Schema object`);
  }
  if (spec.projectPresentationMeta !== undefined) {
    if (typeof spec.projectPresentationMeta !== 'function') failSpec(`${prefix} projectPresentationMeta must be a function`);
    if (spec.presentationMetaSchema === undefined) failSpec(`${prefix} projectPresentationMeta requires presentationMetaSchema`);
  }
  return { visibility, prompt: validatedPromptFields(prefix, spec, 'invalid_action_spec') };
}

export function validateCoreNamespaceAction<TIn, TOut>(
  pluginId: string,
  spec: RegistrableActionSpec<TIn, TOut>,
  visibility: PluginActionVisibility,
  exposeAsToolEnabled: boolean,
): void {
  if (!isCoreNamespace(pluginId)) return;
  if (exposeAsToolEnabled) {
    failSpec(
      `Core action ${pluginId}.${spec.id} cannot enable exposeAsTool (kernel tools are registered via RuntimeToolRegistry)`,
      { pluginId, actionId: spec.id },
    );
  }
  if (spec.cli?.command !== undefined) {
    const joined = spec.cli.command.join(' ');
    if (!CORE_CLI_COMMAND_PATH_SET.has(joined)) {
      failSpec(
        `Core action ${pluginId}.${spec.id} cli.command "helmx ${joined}" must match a static command in CORE_CLI_COMMAND_PATHS`,
        { pluginId, actionId: spec.id, command: [...spec.cli.command] },
      );
    }
  } else if (visibility === 'public' && spec.cli?.hidden !== true) {
    failSpec(
      `Core action ${pluginId}.${spec.id} must declare cli.command pointing to a static CORE_CLI_COMMAND_PATHS entry or set cli.hidden: true`,
      { pluginId, actionId: spec.id },
    );
  }
}

export interface SiblingActionView {
  readonly id: string;
  readonly exposeAsTool: boolean;
  readonly toolAlias: string;
  readonly visibility: PluginActionVisibility;
  readonly cli?: PluginActionSpec<unknown, unknown>['cli'];
}

export interface IntraPluginActionConflictInput {
  readonly pluginId: string;
  readonly actionId: string;
  readonly exposeAsToolEnabled: boolean;
  readonly resolvedToolName: string;
  readonly cliCommand: readonly string[] | undefined;
  readonly existingTools: ReadonlyMap<string, unknown>;
  readonly existingActions: ReadonlyMap<string, SiblingActionView>;
}

export function assertNoIntraPluginActionConflicts(input: IntraPluginActionConflictInput): void {
  const { pluginId, actionId, exposeAsToolEnabled, resolvedToolName, cliCommand, existingTools, existingActions } = input;
  if (exposeAsToolEnabled) {
    if (KERNEL_TOOL_NAME_SET.has(resolvedToolName)) {
      throw new HelmxError(
        'duplicate_tool_name',
        `Plugin ${pluginId} action ${actionId} tool name "${resolvedToolName}" conflicts with built-in kernel tool "${resolvedToolName}"`,
        409,
        { pluginId, actionId, toolName: resolvedToolName, owner: 'kernel' },
      );
    }
    if (existingTools.has(resolvedToolName)) {
      throw new HelmxError(
        'duplicate_tool_name',
        `Plugin ${pluginId} action ${actionId} tool name "${resolvedToolName}" conflicts with existing tool "${resolvedToolName}"`,
        409,
        { pluginId, actionId, toolName: resolvedToolName },
      );
    }
    for (const existing of existingActions.values()) {
      if (existing.exposeAsTool && existing.toolAlias === resolvedToolName) {
        throw new HelmxError(
          'duplicate_tool_name',
          `Plugin ${pluginId} action ${actionId} tool name "${resolvedToolName}" conflicts with exposeAsTool action ${pluginId}.${existing.id}`,
          409,
          { pluginId, actionId, toolName: resolvedToolName, conflictingActionId: existing.id },
        );
      }
    }
  }
  if (cliCommand === undefined) return;
  for (const corePath of CORE_CLI_COMMAND_SEGMENT_LIST) {
    if (cliPathsConflict(corePath, cliCommand)) {
      throw new HelmxError(
        'duplicate_cli_command',
        `Plugin ${pluginId} action ${actionId} CLI command "helmx ${cliCommand.join(' ')}" conflicts with core CLI command "helmx ${corePath.join(' ')}"`,
        409,
        { pluginId, actionId, command: [...cliCommand], conflictingCommand: [...corePath], owner: 'core' },
      );
    }
  }
  for (const existing of existingActions.values()) {
    const existingCmd = resolveActionCliCommand(pluginId, existing.id, existing.visibility, existing.cli);
    if (existingCmd !== undefined && cliPathsConflict(existingCmd, cliCommand)) {
      throw new HelmxError(
        'duplicate_cli_command',
        `Plugin ${pluginId} action ${actionId} CLI command "helmx ${cliCommand.join(' ')}" conflicts with action ${pluginId}.${existing.id} ("helmx ${existingCmd.join(' ')}")`,
        409,
        {
          pluginId,
          actionId,
          command: [...cliCommand],
          conflictingActionId: existing.id,
          conflictingCommand: [...existingCmd],
        },
      );
    }
  }
}
