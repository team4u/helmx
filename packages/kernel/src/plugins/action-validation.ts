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
  type ActionManifest,
  type ConversationScope,
  type PluginActionSpec,
  type PluginActionVisibility,
  type PluginPromptFields,
  type PluginActionToolSpec,
} from '@helmx/protocol';
import { assertConversationScope, assertValidId } from './shared.js';

export const PROVIDER_SAFE_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const KERNEL_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(KERNEL_TOOL_NAMES);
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
const EXPOSE_AS_TOOL_VALIDATOR = compileValidator<PluginActionToolSpec>(ACTION_SPEC_SCHEMAS.exposeAsToolObject);
const VISIBILITY_VALIDATOR = compileValidator<PluginActionVisibility>(ACTION_SPEC_SCHEMAS.visibility);

function failSpec(message: string, details?: Record<string, unknown>): never {
  throw new HelmxError('invalid_action_spec', message, 400, details);
}

function parseActionShape<T>(validator: CompiledSchemaValidator<T>, value: unknown, label: string, requirePlainObj = false): T {
  if (requirePlainObj && !isPlainObject(value)) failSpec(`${label} must be a plain object`);
  return validator.parse(value, label, 'invalid_action_spec', 400);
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

function cliPathsConflict(a: readonly string[], b: readonly string[]): boolean {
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
  if (spec.acceptsFiles !== undefined && typeof spec.acceptsFiles !== 'boolean') failSpec(`Action ${pluginId}.${spec.id} acceptsFiles must be boolean`);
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

export function parseExposeAsToolSpec<TIn, TOut>(pluginId: string, spec: RegistrableActionSpec<TIn, TOut>): PluginActionToolSpec | undefined {
  if (!spec.exposeAsTool) return undefined;
  if (spec.exposeAsTool === true) return {};
  const prefix = `Plugin ${pluginId} action ${spec.id} exposeAsTool`;
  const toolCfg = parseActionShape(EXPOSE_AS_TOOL_VALIDATOR, spec.exposeAsTool, prefix, true);
  if (toolCfg.name !== undefined) {
    assertValidId('tool', toolCfg.name);
    if (!PROVIDER_SAFE_TOOL_NAME.test(toolCfg.name)) failSpec(`${prefix}.name "${toolCfg.name}" must match ${PROVIDER_SAFE_TOOL_NAME.source} (provider function naming constraint)`);
  }
  if (toolCfg.formatOutput !== undefined && typeof toolCfg.formatOutput !== 'function') failSpec(`${prefix}.formatOutput must be a function`);
  return toolCfg;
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

export type RegisteredManifest = ActionManifest & { visibility: PluginActionVisibility };
type ToolOwner = { pluginId: string; actionId?: string };

/** The same claims are checked against siblings at declaration and active owners at commit. */
export function assertToolAvailable(pluginId: string, toolName: string, actionId?: string, owner?: ToolOwner): void {
  const kernel = KERNEL_TOOL_NAME_SET.has(toolName);
  if (!owner && !kernel) return;
  const subject = actionId === undefined ? `tool "${toolName}"` : `action ${actionId} tool name "${toolName}"`;
  const fail = (reason: string, details?: Record<string, string>): never => {
    throw new HelmxError('duplicate_tool_name', `Plugin ${pluginId} ${reason}`, 409, {
      pluginId, ...(actionId === undefined ? {} : { actionId }), toolName, ...details,
    });
  };
  if (kernel) fail(`${subject} conflicts with built-in kernel tool "${toolName}"`, { owner: 'kernel' });
  if (owner && owner.pluginId !== pluginId) fail(`${subject} conflicts with plugin ${owner.pluginId}`, { ownerPluginId: owner.pluginId });
  if (owner?.actionId !== undefined) fail(`${subject} conflicts with exposeAsTool action ${pluginId}.${owner.actionId}`, { conflictingActionId: owner.actionId });
  if (actionId === undefined) fail(`declared duplicate ${subject}`);
  fail(`${subject} conflicts with existing tool "${toolName}"`);
}

export function assertCliAvailable(pluginId: string, actionId: string, command: readonly string[], owners: Iterable<{ manifest: RegisteredManifest }>): void {
  const fail = (description: string, conflict: readonly string[], details: Record<string, string>): never => {
    throw new HelmxError('duplicate_cli_command', `Plugin ${pluginId} action ${actionId} CLI command "helmx ${command.join(' ')}" conflicts with ${description}`, 409, {
      pluginId, actionId, command: [...command], conflictingCommand: [...conflict], ...details,
    });
  };
  for (const path of corePaths.get(command[0]!) ?? []) {
    if (cliPathsConflict(path, command)) fail(`core CLI command "helmx ${path.join(' ')}"`, path, { owner: 'core' });
  }
  for (const { manifest: prev } of owners) {
    const path = resolveActionCliCommand(prev.pluginId, prev.id, prev.visibility, prev.cli);
    if (!path || !cliPathsConflict(path, command)) continue;
    const local = prev.pluginId === pluginId;
    const label = local ? `action ${pluginId}.${prev.id}` : `plugin ${prev.pluginId} action ${prev.id}`;
    fail(`${label} ("helmx ${path.join(' ')}")`, path, { conflictingActionId: prev.id, ...(local ? {} : { ownerPluginId: prev.pluginId }) });
  }
}
