/**
 * Registration-time validators for `CapabilityRegistry.registerAction`.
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
  validateActionCliExtensions,
  type CompiledSchemaValidator,
  type ConversationScope,
  type PluginActionSpec,
  type PluginActionVisibility,
  type PluginPromptFields,
  type PluginToolTextBlock,
} from '@helmx/protocol';
import { assertConversationScope, assertValidId } from './shared.js';

export const PROVIDER_SAFE_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
export const KERNEL_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(KERNEL_TOOL_NAMES);
const CORE_CLI_COMMAND_PATH_SET: ReadonlySet<string> = new Set<string>(CORE_CLI_COMMAND_PATHS);
const corePaths = new Map<string, string[][]>();
for (const path of CORE_CLI_COMMAND_PATHS) {
  const segments = path.split(' ');
  const root = segments[0]!;
  let paths = corePaths.get(root);
  if (!paths) corePaths.set(root, (paths = []));
  paths.push(segments);
}

const CLI_COMMAND_VALIDATOR = compileValidator<readonly string[]>(ACTION_SPEC_SCHEMAS.cliCommand);
const EXPOSE_AS_TOOL_VALIDATOR = compileValidator<{ name?: string; description?: string; replay?: 'safe' | 'unsafe'; formatOutput?: unknown }>(ACTION_SPEC_SCHEMAS.exposeAsToolObject);
const VISIBILITY_VALIDATOR = compileValidator<PluginActionVisibility>(ACTION_SPEC_SCHEMAS.visibility);

function failSpec(message: string, details?: Record<string, unknown>): never {
  throw new HelmxError('invalid_action_spec', message, 400, details);
}

function parseActionShape<T>(validator: CompiledSchemaValidator<T>, value: unknown, label: string, requirePlainObj = false): T {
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

export type RegistrableActionSpec<TIn = unknown, TOut = unknown> =
  | PluginActionSpec<TIn, TOut>
  | (Omit<PluginActionSpec<TIn, TOut>, 'handler'> & { readonly handler?: undefined });

export function resolveActionCliCommand(
  pluginId: string,
  actionId: string,
  visibility: PluginActionVisibility,
  cli?: PluginActionSpec<unknown, unknown>['cli'],
): readonly string[] | undefined {
  return isCoreNamespace(pluginId) || visibility !== 'public' || cli?.hidden === true
    ? undefined
    : (cli?.command ?? [stripBuiltinNamespace(pluginId), actionId]);
}

export function cliPathsConflict(a: readonly string[], b: readonly string[]): boolean {
  const minLen = Math.min(a.length, b.length);
  if (minLen === 0) return false;
  for (let i = 0; i < minLen; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

export function validatedPromptFields(
  what: string,
  fields: { promptSnippet?: unknown; promptGuidelines?: unknown },
  code: 'invalid_tool_spec' | 'invalid_action_spec',
): PluginPromptFields {
  if (fields.promptSnippet !== undefined && (typeof fields.promptSnippet !== 'string' || fields.promptSnippet.trim().length === 0)) {
    throw new HelmxError(code, `${what} promptSnippet must be a non-empty non-whitespace string`, 400);
  }
  const guidelines = fields.promptGuidelines;
  if (guidelines !== undefined && (!Array.isArray(guidelines) || guidelines.length === 0 || Array.from(guidelines).some((item) => typeof item !== 'string' || item.trim().length === 0))) {
    throw new HelmxError(code, `${what} promptGuidelines must be a non-empty array of non-whitespace strings`, 400);
  }
  return {
    ...(typeof fields.promptSnippet === 'string' ? { promptSnippet: fields.promptSnippet } : {}),
    ...(Array.isArray(guidelines) ? { promptGuidelines: [...(guidelines as string[])] } : {}),
  };
}

export function clonePromptAndScope({ promptSnippet, promptGuidelines, scope }: PluginPromptFields & { scope?: ConversationScope }) {
  return {
    ...(scope !== undefined ? { scope: cloneScope(scope) } : {}),
    ...(promptSnippet !== undefined ? { promptSnippet } : {}),
    ...(promptGuidelines !== undefined ? { promptGuidelines: [...promptGuidelines] } : {}),
  };
}

function cloneScope(scope: ConversationScope): ConversationScope {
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
  if (spec.id.includes('.')) failSpec(`Plugin ${pluginId} action id cannot contain '.' (qualified names split on first '.'): ${spec.id}`);
  if (typeof spec.description !== 'string' || !spec.description) failSpec(`Plugin ${pluginId} action ${spec.id} is missing description`);
  if (!isJsonObject(spec.inputSchema) || !isJsonObject(spec.outputSchema)) failSpec(`Plugin ${pluginId} action ${spec.id} must declare both inputSchema and outputSchema`);
  if (!delegate && typeof spec.handler !== 'function') failSpec(`Plugin ${pluginId} action ${spec.id} is missing handler`);
  if (delegate) {
    if (spec.handler !== undefined) failSpec(`Action ${pluginId}.${spec.id} cannot declare both a handler and a delegate`, { pluginId, actionId: spec.id });
    assertValidId('action', delegate.actionId);
    if (typeof delegate.pluginId !== 'string' || !delegate.pluginId.trim() || isCoreNamespace(delegate.pluginId)) {
      failSpec(`Core action ${pluginId}.${spec.id} delegate.pluginId must be a non-core plugin id (got ${String(delegate.pluginId)})`, { pluginId, actionId: spec.id, delegatePluginId: delegate.pluginId });
    }
  }
}

export function validateActionCliConfig<TIn, TOut>(pluginId: string, spec: RegistrableActionSpec<TIn, TOut>): void {
  const cli = spec.cli;
  if (!cli) return;
  const subject = `Plugin ${pluginId} action ${spec.id}`;
  if (!isPlainObject(cli)) failSpec(`${subject} cli must be an object`);
  if (cli.command !== undefined) parseActionShape(CLI_COMMAND_VALIDATOR, cli.command, `${subject} cli.command`);
  validateActionCliExtensions(cli, spec.inputSchema, {
    subject,
    fail: failSpec,
    requireSchemaObjectType: true,
    requirePropertiesForPositional: true,
    rejectReservedPositionalFields: false,
  });
}

export function parseExposeAsToolSpec<TIn, TOut>(pluginId: string, spec: RegistrableActionSpec<TIn, TOut>): NormalizedExposeAsTool {
  if (!spec.exposeAsTool) return { enabled: false };
  if (spec.exposeAsTool === true) return { enabled: true };
  const prefix = `Plugin ${pluginId} action ${spec.id} exposeAsTool`;
  const toolCfg = parseActionShape(EXPOSE_AS_TOOL_VALIDATOR, spec.exposeAsTool, prefix, true);
  if (toolCfg.name !== undefined) {
    assertValidId('tool', toolCfg.name);
    if (!PROVIDER_SAFE_TOOL_NAME.test(toolCfg.name)) failSpec(`${prefix}.name "${toolCfg.name}" must match ${PROVIDER_SAFE_TOOL_NAME.source} (provider function naming constraint)`);
  }
  if (toolCfg.formatOutput !== undefined && typeof toolCfg.formatOutput !== 'function') failSpec(`${prefix}.formatOutput must be a function`);
  return {
    enabled: true,
    ...(toolCfg.name !== undefined ? { explicitToolName: toolCfg.name } : {}),
    ...(toolCfg.description !== undefined ? { toolDescription: toolCfg.description } : {}),
    ...(toolCfg.replay !== undefined ? { toolReplay: toolCfg.replay } : {}),
    ...(toolCfg.formatOutput !== undefined ? { formatOutput: toolCfg.formatOutput as (input: never, output: never) => string | PluginToolTextBlock[] } : {}),
  };
}

export function validateActionVisibilityAndMeta<TIn, TOut>(
  pluginId: string,
  spec: RegistrableActionSpec<TIn, TOut>,
  exposeAsToolEnabled: boolean,
): { visibility: PluginActionVisibility; prompt: PluginPromptFields } {
  const prefix = `Plugin ${pluginId} action ${spec.id}`;
  assertConversationScope(pluginId, prefix, spec.scope);
  const visibility: PluginActionVisibility = spec.visibility !== undefined ? parseActionShape(VISIBILITY_VALIDATOR, spec.visibility, `${prefix} visibility`) : 'public';
  if (spec.exposeToPrompt !== undefined && typeof spec.exposeToPrompt !== 'boolean') failSpec(`${prefix} exposeToPrompt must be a boolean`);
  if (visibility !== 'public') {
    if (exposeAsToolEnabled) failSpec(`${prefix} with visibility '${visibility}' cannot enable exposeAsTool`);
    if (spec.exposeToPrompt === true) failSpec(`${prefix} with visibility '${visibility}' cannot set exposeToPrompt: true`);
    const cli = spec.cli;
    if (cli && (cli.hidden === false || cli.command !== undefined || cli.positional !== undefined || cli.defaultCwd !== undefined || cli.jsonFileFields !== undefined || cli.resultExtract !== undefined)) {
      failSpec(`${prefix} with visibility '${visibility}' cannot expose CLI command/positional options`);
    }
  }
  if (spec.idempotent !== undefined && typeof spec.idempotent !== 'boolean') throw new HelmxError('validation_error', `${prefix} idempotent must be a boolean`, 400);
  // readOnly ⇒ idempotent: a side-effect-free action is trivially safe to replay, but an idempotent *write* (e.g. mark-as-read) is not read-only.
  if (spec.readOnly !== undefined) {
    if (typeof spec.readOnly !== 'boolean') throw new HelmxError('validation_error', `${prefix} readOnly must be a boolean`, 400);
    if (spec.readOnly && spec.idempotent !== true) {
      throw new HelmxError('validation_error', `${prefix} readOnly: true requires idempotent: true (a read-only action is always safe to replay)`, 400);
    }
  }
  if (!exposeAsToolEnabled && (spec.presentationMetaSchema !== undefined || spec.projectPresentationMeta !== undefined)) {
    failSpec(`${prefix} may only declare presentationMetaSchema/projectPresentationMeta when exposeAsTool is enabled`);
  }
  if (spec.presentationMetaSchema !== undefined && !isJsonObject(spec.presentationMetaSchema)) failSpec(`${prefix} presentationMetaSchema must be a JSON Schema object`);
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
  if (exposeAsToolEnabled) failSpec(`Core action ${pluginId}.${spec.id} cannot enable exposeAsTool (kernel tools are registered via RuntimeToolRegistry)`, { pluginId, actionId: spec.id });
  if (spec.cli?.command !== undefined) {
    const joined = spec.cli.command.join(' ');
    if (!CORE_CLI_COMMAND_PATH_SET.has(joined)) {
      failSpec(`Core action ${pluginId}.${spec.id} cli.command "helmx ${joined}" must match a static command in CORE_CLI_COMMAND_PATHS`, { pluginId, actionId: spec.id, command: [...spec.cli.command] });
    }
  } else if (visibility === 'public' && spec.cli?.hidden !== true) {
    failSpec(`Core action ${pluginId}.${spec.id} must declare cli.command pointing to a static CORE_CLI_COMMAND_PATHS entry or set cli.hidden: true`, { pluginId, actionId: spec.id });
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
      throw new HelmxError('duplicate_tool_name', `Plugin ${pluginId} action ${actionId} tool name "${resolvedToolName}" conflicts with built-in kernel tool "${resolvedToolName}"`, 409, { pluginId, actionId, toolName: resolvedToolName, owner: 'kernel' });
    }
    if (existingTools.has(resolvedToolName)) {
      throw new HelmxError('duplicate_tool_name', `Plugin ${pluginId} action ${actionId} tool name "${resolvedToolName}" conflicts with existing tool "${resolvedToolName}"`, 409, { pluginId, actionId, toolName: resolvedToolName });
    }
    for (const existing of existingActions.values()) {
      if (existing.exposeAsTool && existing.toolAlias === resolvedToolName) {
        throw new HelmxError('duplicate_tool_name', `Plugin ${pluginId} action ${actionId} tool name "${resolvedToolName}" conflicts with exposeAsTool action ${pluginId}.${existing.id}`, 409, { pluginId, actionId, toolName: resolvedToolName, conflictingActionId: existing.id });
      }
    }
  }
  if (!cliCommand) return;
  assertNoCoreCliConflict(pluginId, actionId, cliCommand);
  for (const existing of existingActions.values()) {
    const existingCmd = resolveActionCliCommand(pluginId, existing.id, existing.visibility, existing.cli);
    if (existingCmd && cliPathsConflict(existingCmd, cliCommand)) {
      throw new HelmxError('duplicate_cli_command', `Plugin ${pluginId} action ${actionId} CLI command "helmx ${cliCommand.join(' ')}" conflicts with action ${pluginId}.${existing.id} ("helmx ${existingCmd.join(' ')}")`, 409, {
        pluginId, actionId, command: [...cliCommand], conflictingActionId: existing.id, conflictingCommand: [...existingCmd],
      });
    }
  }
}

export function assertNoCoreCliConflict(pluginId: string, actionId: string, cliCommand: readonly string[]): void {
  for (const corePath of corePaths.get(cliCommand[0]!) ?? []) {
    if (cliPathsConflict(corePath, cliCommand)) {
      throw new HelmxError('duplicate_cli_command', `Plugin ${pluginId} action ${actionId} CLI command "helmx ${cliCommand.join(' ')}" conflicts with core CLI command "helmx ${corePath.join(' ')}"`, 409, { pluginId, actionId, command: [...cliCommand], conflictingCommand: [...corePath], owner: 'core' });
    }
  }
}
