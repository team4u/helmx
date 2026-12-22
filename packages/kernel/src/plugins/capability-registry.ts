import {
  HelmxError,
  isJsonObject,
  matchesConversationScope,
  type ActionManifest,
  type ConversationScope,
  type ConversationSummary,
  type JsonSchema,
  type MaybePromise,
  type PluginActionContext,
  type PluginActionVisibility,
  type PluginRouteContext,
  type PluginRouteMethod,
  type PluginRouteSpec,
  type PluginToolContext,
  type PluginToolSpec,
  type PluginToolTextBlock,
} from '@helmx/protocol';
import {
  CORE_CLI_COMMAND_SEGMENT_LIST,
  KERNEL_TOOL_NAME_SET,
  PROVIDER_SAFE_TOOL_NAME,
  cliPathsConflict,
  cloneScope,
  resolveActionCliCommand,
  validatedPromptFields,
  type SiblingActionView,
} from './action-validation.js';
import { assertSchemaCompilable, validatePluginInput, validatePluginOutput } from './schema.js';
import type { PluginTaskTracker } from './tracking.js';
import { assertConversationScope, assertValidId, decodeSegmentStrict, jsonClone } from './shared.js';
import {
  ActionRegistry,
  PluginEntryRegistry,
  type ActionCallerIdentity,
  type ActionDelegate,
  type ActionEntry,
  type RegistrableActionSpec,
} from './capability-registry/action-registry.js';

export { PROVIDER_SAFE_TOOL_NAME } from './action-validation.js';
export {
  actionToolAlias,
  parseQualifiedActionId,
  type ActionCallerIdentity,
  type ActionDelegate,
  type ActionInvocationSurface,
  type RegistrableActionSpec,
} from './capability-registry/action-registry.js';

export interface CapabilityDescriptor {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  structuredOutputSchema?: JsonSchema;
  presentationMetaSchema?: JsonSchema;
  projectPresentationMeta?: (input: unknown, output: unknown) => Record<string, unknown> | undefined;
  formatOutput?: (input: unknown, output: unknown) => string | PluginToolTextBlock[];
  replay?: 'safe' | 'unsafe';
  scope?: ConversationScope;
  promptSnippet?: string;
  promptGuidelines?: string[];
  sourcePluginId: string;
  sourceKind: 'action' | 'tool';
  qualifiedId?: string;
}

export interface CapabilitySchemas {
  readonly structuredOutputSchema?: JsonSchema;
  readonly presentationMetaSchema?: JsonSchema;
}

export interface PluginRouteEntry extends Omit<PluginRouteSpec, 'handler'> {
  pluginId: string;
  handler(req: Request, ctx?: PluginRouteContext): MaybePromise<Response>;
}

export interface CapabilityExecutionOptions {
  assertActive: (pluginId: string) => void;
  getConversation: (id: number) => ConversationSummary;
  tracker: PluginTaskTracker;
  isPluginRegistered: (pluginId: string) => boolean;
  caller?: ActionCallerIdentity;
  assertConversationActionGuard?: (input: {
    conversationId: number;
    pluginId: string;
    actionId: string;
    idempotent: boolean;
    surface: 'run_action' | 'plugin';
  }) => void;
}

interface ToolEntry { pluginId: string; spec: PluginToolSpec; }
interface StoredPluginRoute { entry: PluginRouteEntry; relativePath: string; }
type ResolvedCapability =
  | { readonly pluginId: string; readonly descriptor: CapabilityDescriptor; readonly toolSpec: PluginToolSpec }
  | { readonly pluginId: string; readonly descriptor: CapabilityDescriptor; readonly actionId: string };

const VALID_ROUTE_METHODS: ReadonlySet<PluginRouteMethod> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const ROUTE_PARAM_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const UNSAFE_PARAM_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const EMPTY_ROUTE_CONTEXT: PluginRouteContext = Object.freeze({ params: Object.freeze({}) });

function toolDescriptor(pluginId: string, { spec }: ToolEntry): CapabilityDescriptor {
  return {
    name: spec.name, description: spec.description, inputSchema: spec.inputSchema,
    ...(spec.structuredOutputSchema !== undefined ? { structuredOutputSchema: spec.structuredOutputSchema } : {}),
    ...(spec.presentationMetaSchema !== undefined ? { presentationMetaSchema: spec.presentationMetaSchema } : {}),
    ...(spec.replay !== undefined ? { replay: spec.replay } : {}),
    ...(spec.scope !== undefined ? { scope: cloneScope(spec.scope) } : {}),
    ...(spec.promptSnippet !== undefined ? { promptSnippet: spec.promptSnippet } : {}),
    ...(spec.promptGuidelines !== undefined ? { promptGuidelines: [...spec.promptGuidelines] } : {}),
    sourcePluginId: pluginId, sourceKind: 'tool',
  };
}

function actionDescriptor(pluginId: string, action: ActionEntry): CapabilityDescriptor {
  return {
    name: action.toolAlias, description: action.toolDescription ?? action.description,
    inputSchema: action.inputSchema, structuredOutputSchema: action.outputSchema,
    ...(action.presentationMetaSchema !== undefined ? { presentationMetaSchema: action.presentationMetaSchema } : {}),
    ...(action.projectPresentationMeta !== undefined
      ? { projectPresentationMeta: action.projectPresentationMeta as (input: unknown, output: unknown) => Record<string, unknown> | undefined }
      : {}),
    ...(action.formatOutput !== undefined
      ? { formatOutput: action.formatOutput as (input: unknown, output: unknown) => string | PluginToolTextBlock[] }
      : {}),
    ...(action.toolReplay !== undefined ? { replay: action.toolReplay } : {}),
    ...(action.scope !== undefined ? { scope: cloneScope(action.scope) } : {}),
    ...(action.promptSnippet !== undefined ? { promptSnippet: action.promptSnippet } : {}),
    ...(action.promptGuidelines !== undefined ? { promptGuidelines: [...action.promptGuidelines] } : {}),
    sourcePluginId: pluginId, sourceKind: 'action', qualifiedId: `${pluginId}.${action.id}`,
  };
}

export function descriptorSchemas(
  descriptor: Pick<CapabilityDescriptor, 'structuredOutputSchema' | 'presentationMetaSchema'>,
): CapabilitySchemas {
  return {
    ...(descriptor.structuredOutputSchema !== undefined ? { structuredOutputSchema: descriptor.structuredOutputSchema } : {}),
    ...(descriptor.presentationMetaSchema !== undefined ? { presentationMetaSchema: descriptor.presentationMetaSchema } : {}),
  };
}

function cloneDescriptorList(list: ReadonlyArray<CapabilityDescriptor>): CapabilityDescriptor[] {
  return list.map((d) => ({
    ...d,
    ...(d.scope !== undefined ? { scope: cloneScope(d.scope) } : {}),
    ...(d.promptGuidelines !== undefined ? { promptGuidelines: [...d.promptGuidelines] } : {}),
  }));
}

function assertScopeAllows(
  pluginId: string, what: string, scope: ConversationScope | undefined,
  conversationId: number | undefined, getConversation: (id: number) => ConversationSummary,
): void {
  if (scope === undefined || conversationId === undefined) return;
  if (!matchesConversationScope(scope, getConversation(conversationId))) {
    throw new HelmxError('conversation_scope_violation', `${what} is not allowed on conversation ${conversationId} (outside scope)`, 403, { pluginId, conversationId });
  }
}

class ToolRegistry extends PluginEntryRegistry<ToolEntry> {
  register<TIn>(pluginId: string, spec: PluginToolSpec<TIn>, siblingActions: Iterable<ActionEntry>): void {
    assertValidId('tool', spec.name);
    if (!PROVIDER_SAFE_TOOL_NAME.test(spec.name)) {
      throw new HelmxError('invalid_tool_spec', `Plugin ${pluginId} tool name ${spec.name} must match ${PROVIDER_SAFE_TOOL_NAME.source} (provider function naming constraint)`, 400);
    }
    if (typeof spec.description !== 'string' || spec.description.length === 0) {
      throw new HelmxError('invalid_tool_spec', `Plugin ${pluginId} tool ${spec.name} is missing description`, 400);
    }
    if (!isJsonObject(spec.inputSchema)) {
      throw new HelmxError('invalid_tool_spec', `Plugin ${pluginId} tool ${spec.name} is missing inputSchema`, 400);
    }
    for (const [k, v] of [['structuredOutputSchema', spec.structuredOutputSchema], ['presentationMetaSchema', spec.presentationMetaSchema]] as const) {
      if (v !== undefined) {
        if (!isJsonObject(v)) throw new HelmxError('invalid_tool_spec', `Plugin ${pluginId} tool ${spec.name} ${k} must be a JSON Schema object`, 400);
        assertSchemaCompilable(v);
      }
    }
    if (spec.replay !== undefined && spec.replay !== 'safe' && spec.replay !== 'unsafe') {
      throw new HelmxError('invalid_tool_spec', `Plugin ${pluginId} tool ${spec.name} replay must be 'safe' | 'unsafe' (received ${String(spec.replay)})`, 400);
    }
    const prompt = validatedPromptFields(`Plugin ${pluginId} tool ${spec.name}`, spec, 'invalid_tool_spec');
    if (typeof spec.execute !== 'function') throw new HelmxError('invalid_tool_spec', `Plugin ${pluginId} tool ${spec.name} is missing execute`, 400);
    assertConversationScope(pluginId, `Plugin ${pluginId} tool ${spec.name}`, spec.scope);
    if (KERNEL_TOOL_NAME_SET.has(spec.name)) {
      throw new HelmxError('duplicate_tool_name', `Plugin ${pluginId} tool "${spec.name}" conflicts with built-in kernel tool "${spec.name}"`, 409, { pluginId, toolName: spec.name, owner: 'kernel' });
    }
    if (this.entry(pluginId, spec.name) !== undefined) {
      throw new HelmxError('duplicate_tool_name', `Plugin ${pluginId} declared duplicate tool "${spec.name}"`, 409, { pluginId, toolName: spec.name });
    }
    for (const a of siblingActions) {
      if (a.exposeAsTool && a.toolAlias === spec.name) {
        throw new HelmxError('duplicate_tool_name', `Plugin ${pluginId} tool "${spec.name}" conflicts with exposeAsTool action ${pluginId}.${a.id}`, 409, { pluginId, toolName: spec.name, conflictingActionId: a.id });
      }
    }
    assertSchemaCompilable(spec.inputSchema);
    this.setEntry(pluginId, spec.name, { pluginId, spec: { ...spec, ...prompt } as PluginToolSpec });
  }
  names(pluginId: string): string[] { return [...this.entriesOf(pluginId).keys()]; }
}

class RouteRegistry extends PluginEntryRegistry<StoredPluginRoute> {
  register(pluginId: string, spec: PluginRouteSpec): void {
    if (typeof spec.method !== 'string' || !VALID_ROUTE_METHODS.has(spec.method)) {
      throw new HelmxError('validation_error', `Plugin ${pluginId} route method ${String(spec.method)} is unsupported (allowed: ${[...VALID_ROUTE_METHODS].join(', ')})`, 400, { pluginId, method: String(spec.method) });
    }
    if (typeof spec.path !== 'string' || !spec.path.startsWith('/')) {
      throw new HelmxError('invalid_route_path', `Plugin ${pluginId} route path must be a relative path starting with '/' (mounted under the plugin namespace): ${String(spec.path)}`, 400);
    }
    if (spec.path === '/api' || spec.path.startsWith('/api/')) {
      throw new HelmxError('invalid_route_path', `Plugin ${pluginId} route ${spec.method} ${spec.path} cannot include the '/api' prefix (declare a relative path; the host handles namespacing)`, 400);
    }
    if (spec.path === '/') {
      throw new HelmxError('invalid_route_path', `Plugin ${pluginId} route relative path must have at least one segment ('/' alone is disallowed)`, 400);
    }
    if (spec.path.includes('?') || spec.path.includes('#')) {
      throw new HelmxError('invalid_route_path', `Plugin ${pluginId} route ${spec.method} ${spec.path} cannot contain a query string or fragment`, 400);
    }
    const seenParams = new Set<string>();
    const sigParts: string[] = [];
    for (const seg of spec.path.slice(1).split('/')) {
      if (seg.length === 0) throw new HelmxError('invalid_route_path', `Plugin ${pluginId} route ${spec.method} ${spec.path} cannot contain empty path segments ('//' or trailing slash)`, 400);
      const decoded = decodeSegmentStrict(seg);
      if (decoded === '.' || decoded === '..' || decoded.includes('/')) {
        throw new HelmxError('invalid_route_path', `Plugin ${pluginId} route ${spec.method} ${spec.path} cannot contain dot segments ('.' / '..') or encoded slashes`, 400);
      }
      if (decoded.startsWith(':')) {
        const param = decoded.slice(1);
        if (!ROUTE_PARAM_NAME_PATTERN.test(param) || UNSAFE_PARAM_NAMES.has(param)) {
          throw new HelmxError('validation_error', `Plugin ${pluginId} route ${spec.method} ${spec.path} contains invalid path parameter segment '${decoded}'`, 400, { pluginId, method: spec.method, path: spec.path, segment: decoded });
        }
        if (seenParams.has(param)) {
          throw new HelmxError('validation_error', `Plugin ${pluginId} route ${spec.method} ${spec.path} declares duplicate path parameter ':${param}'`, 400, { pluginId, method: spec.method, path: spec.path, param });
        }
        seenParams.add(param);
        sigParts.push(':');
      } else sigParts.push(decoded);
    }
    if (typeof spec.handler !== 'function') throw new HelmxError('invalid_route_handler', `Plugin ${pluginId} route ${spec.path} is missing handler`, 400);
    const key = `${spec.method}\0${sigParts.join('\0')}`;
    const conflict = this.entry(pluginId, key);
    if (conflict) {
      throw new HelmxError('validation_error', `Plugin ${pluginId} route ${spec.method} ${spec.path} conflicts with existing route ${conflict.entry.method} ${conflict.relativePath}`, 400, {
        pluginId, method: spec.method, path: spec.path, conflictingPath: conflict.relativePath,
      });
    }
    const rawHandler = spec.handler;
    this.setEntry(pluginId, key, {
      relativePath: spec.path,
      entry: { ...spec, handler: (req, ctx = EMPTY_ROUTE_CONTEXT) => rawHandler(req, ctx), path: `/api/plugins/${encodeURIComponent(pluginId)}/routes${spec.path}`, pluginId },
    });
  }

  list(activePluginIds: Iterable<string>): PluginRouteEntry[] {
    const out: PluginRouteEntry[] = [];
    for (const pluginId of activePluginIds) {
      for (const route of this.entriesOf(pluginId).values()) out.push({ ...route.entry });
    }
    return out;
  }
}

export class CapabilityRegistry {
  private readonly actions = new ActionRegistry();
  private readonly tools = new ToolRegistry();
  private readonly routes = new RouteRegistry();
  private mutationEpoch = 0;
  private cachedUnscopedTools?: { epoch: number; activeKey: string; list: CapabilityDescriptor[] };

  registerAction<TIn, TOut>(pluginId: string, spec: RegistrableActionSpec<TIn, TOut>, delegate?: ActionDelegate): void {
    this.actions.register(pluginId, spec, this.tools.entriesOf(pluginId), delegate);
    this.mutationEpoch += 1;
  }
  registerTool<TIn>(pluginId: string, spec: PluginToolSpec<TIn>): void {
    this.tools.register(pluginId, spec, this.actions.entriesOf(pluginId).values());
    this.mutationEpoch += 1;
  }
  registerRoute(pluginId: string, spec: PluginRouteSpec): void { this.routes.register(pluginId, spec); }
  getActionIds(pluginId: string): string[] { return this.actions.getActionIds(pluginId); }
  getToolNames(pluginId: string): string[] { return [...this.tools.names(pluginId), ...this.actions.toolAliases(pluginId)]; }
  getActionBinding(pluginId: string, actionId: string): { idempotent: boolean; readOnly: boolean; visibility: PluginActionVisibility } | undefined {
    return this.actions.getActionBinding(pluginId, actionId);
  }
  listActions(activePluginIds: Iterable<string>): ActionManifest[] { return this.actions.listManifests(activePluginIds); }
  listRoutes(activePluginIds: Iterable<string>): PluginRouteEntry[] { return this.routes.list(activePluginIds); }

  listTools(activePluginIds: Iterable<string>, conversation?: ConversationSummary): CapabilityDescriptor[] {
    const activeList = Array.isArray(activePluginIds) ? activePluginIds : [...activePluginIds];
    const activeKey = activeList.join('\0');
    if (conversation === undefined && this.cachedUnscopedTools?.epoch === this.mutationEpoch && this.cachedUnscopedTools.activeKey === activeKey) {
      return cloneDescriptorList(this.cachedUnscopedTools.list);
    }
    const out: CapabilityDescriptor[] = [];
    for (const pluginId of activeList) {
      for (const tool of this.tools.entriesOf(pluginId).values()) {
        if (conversation === undefined || matchesConversationScope(tool.spec.scope, conversation)) out.push(toolDescriptor(pluginId, tool));
      }
      for (const action of this.actions.entriesOf(pluginId).values()) {
        if (action.exposeAsTool && (conversation === undefined || matchesConversationScope(action.scope, conversation))) out.push(actionDescriptor(pluginId, action));
      }
    }
    const seen = new Set<string>(), dupes = new Set<string>();
    for (const d of out) { if (seen.has(d.name)) dupes.add(d.name); else seen.add(d.name); }
    if (dupes.size > 0) {
      const duplicates = [...dupes];
      throw new HelmxError('duplicate_tool_name', `Plugin tool name conflict (provider-safe names must be unique): ${duplicates.join(', ')}`, 500, { duplicates });
    }
    if (conversation === undefined) this.cachedUnscopedTools = { epoch: this.mutationEpoch, activeKey, list: cloneDescriptorList(out) };
    return out;
  }

  prepareAction(
    pluginId: string, actionId: string, input: unknown, context: PluginActionContext,
    options: Pick<CapabilityExecutionOptions, 'assertActive' | 'getConversation' | 'caller' | 'assertConversationActionGuard'>,
  ): { idempotent: boolean; readOnly: boolean } {
    options.assertActive(pluginId);
    const entry = this.actions.get(pluginId, actionId);
    if (!entry) throw new HelmxError('unknown_action', `Plugin ${pluginId} action ${actionId} is not declared`, 404, { pluginId, actionId });
    const caller: ActionCallerIdentity = options.caller ?? { surface: 'http' };
    this.actions.assertInvocableBy(entry, caller);
    assertScopeAllows(pluginId, `Action ${pluginId}.${actionId}`, entry.scope, context.conversationId, options.getConversation);
    validatePluginInput(pluginId, actionId, entry.inputSchema, input);
    if (entry.delegate !== undefined) {
      options.assertActive(entry.delegate.pluginId);
      if (this.actions.get(entry.delegate.pluginId, entry.delegate.actionId) === undefined) {
        throw new HelmxError('unknown_action', `Plugin ${entry.delegate.pluginId} action ${entry.delegate.actionId} (delegate of ${pluginId}.${actionId}) is not declared`, 404, {
          pluginId: entry.delegate.pluginId, actionId: entry.delegate.actionId,
        });
      }
    }
    const idempotent = entry.idempotent === true;
    const readOnly = entry.readOnly === true;
    // Read-only gate: a `query` intent may only reach actions the declaring side marked `readOnly: true`.
    // Delegating entries carry catalog-only metadata and never run a handler, so only the *final* executed action
    // (re-entered below through `invokeAction` with the same `intent`) is judged — never both.
    // Checked after visibility/scope/input so a forbidden caller never learns readOnly-ness of an action it cannot call;
    // checked before the conversation guard so the refusal is explicit and never masked by Plan Mode semantics.
    if (caller.intent === 'query' && entry.delegate === undefined && !readOnly) {
      throw new HelmxError(
        'action_not_read_only',
        `Action ${pluginId}.${actionId} is not declared readOnly: true and cannot be invoked with intent 'query'`,
        403,
        { pluginId, actionId, intent: 'query' },
      );
    }
    if ((caller.surface === 'plugin' || caller.authKind === 'process') && context.conversationId !== undefined && options.assertConversationActionGuard !== undefined) {
      options.assertConversationActionGuard({
        conversationId: context.conversationId, pluginId, actionId, idempotent,
        surface: caller.surface === 'plugin' ? 'plugin' : 'run_action',
      });
    }
    return { idempotent, readOnly };
  }

  async invokeAction(
    pluginId: string, actionId: string, input: unknown, context: PluginActionContext,
    options: Pick<CapabilityExecutionOptions, 'assertActive' | 'getConversation' | 'tracker' | 'caller' | 'assertConversationActionGuard'>,
  ): Promise<unknown> {
    this.prepareAction(pluginId, actionId, input, context, options);
    const entry = this.actions.get(pluginId, actionId)!;
    const caller: ActionCallerIdentity = options.caller ?? { surface: 'http' };
    if (entry.delegate !== undefined) {
      // Keep the caller's `intent` across the delegate hop so the *final* executed action is re-checked as readOnly;
      // surface/callerPluginId are re-stamped as the delegating plugin (existing behaviour).
      return this.invokeAction(entry.delegate.pluginId, entry.delegate.actionId, input, context, {
        ...options,
        caller: {
          surface: 'delegate', callerPluginId: pluginId,
          ...(caller.callerPrincipal !== undefined ? { callerPrincipal: caller.callerPrincipal } : {}),
          ...(caller.intent !== undefined ? { intent: caller.intent } : {}),
        },
      });
    }
    if (entry.handler === undefined) {
      throw new HelmxError('internal_error', `Action ${pluginId}.${actionId} has neither handler nor delegate`, 500, { pluginId, actionId });
    }
    const nonBlank = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
    const effectiveContext: PluginActionContext = {
      ...(context.turnReferences?.length ? { turnReferences: structuredClone(context.turnReferences) } : {}),
      ...(context.conversationId !== undefined ? { conversationId: context.conversationId } : {}),
      ...(context.signal !== undefined ? { signal: context.signal } : {}),
      ...(caller.authKind !== undefined ? { authKind: caller.authKind } : {}),
      ...(nonBlank(caller.callerPrincipal) ? { callerPrincipal: caller.callerPrincipal } : {}),
      ...((caller.surface === 'plugin' || caller.surface === 'delegate') && nonBlank(caller.callerPluginId) ? { callerPluginId: caller.callerPluginId } : {}),
      ...(caller.surface === 'tool' && nonBlank(context.callId) ? { callId: context.callId } : {}),
    };
    const handler = entry.handler;
    const raw = await options.tracker.withTask(pluginId, `action:${pluginId}.${actionId}`, () => Promise.resolve(handler(input as never, effectiveContext)));
    validatePluginOutput(pluginId, actionId, entry.outputSchema, raw);
    return jsonClone(raw);
  }

  async executeTool(name: string, input: unknown, context: PluginToolContext, options: CapabilityExecutionOptions): Promise<unknown> {
    const found = this.resolveTool(name, options);
    if (!found) throw new HelmxError('unknown_tool', `Tool is not registered: ${name}`, 404, { name });
    const { pluginId, descriptor } = found;
    options.assertActive(pluginId);
    assertScopeAllows(pluginId, `Tool ${name}`, descriptor.scope, context.conversationId, options.getConversation);
    validatePluginInput(pluginId, name, descriptor.inputSchema, input);
    return options.tracker.withTask(pluginId, `tool:${name}`, () =>
      'toolSpec' in found
        ? Promise.resolve(found.toolSpec.execute(input as never, context.turnReferences?.length
          ? { ...context, turnReferences: structuredClone(context.turnReferences) }
          : context))
        : this.invokeAction(pluginId, found.actionId, input, {
            conversationId: context.conversationId,
            ...(context.callId !== undefined ? { callId: context.callId } : {}),
            signal: context.signal,
            turnReferences: context.turnReferences,
          }, { ...options, caller: { surface: 'tool' } }),
    );
  }

  private resolveTool(name: string, options: CapabilityExecutionOptions): ResolvedCapability | undefined {
    for (const pluginId of this.tools.pluginIds()) {
      if (!options.isPluginRegistered(pluginId)) continue;
      const direct = this.tools.entry(pluginId, name);
      if (direct) return { pluginId, descriptor: toolDescriptor(pluginId, direct), toolSpec: direct.spec };
    }
    const dot = name.indexOf('.');
    if (dot > 0) {
      const pluginId = name.slice(0, dot);
      if (options.isPluginRegistered(pluginId)) {
        const action = this.actions.get(pluginId, name.slice(dot + 1));
        if (action?.exposeAsTool) return { pluginId, descriptor: actionDescriptor(pluginId, action), actionId: action.id };
      }
    }
    for (const pluginId of this.actions.pluginIds()) {
      if (!options.isPluginRegistered(pluginId)) continue;
      for (const action of this.actions.entriesOf(pluginId).values()) {
        if (action.exposeAsTool && action.toolAlias === name) return { pluginId, descriptor: actionDescriptor(pluginId, action), actionId: action.id };
      }
    }
    return undefined;
  }

  assertCrossPluginUnique(pluginId: string, activePluginIds: Iterable<string>): void {
    const toolOwners = new Map<string, string>();
    const cliOwners: Array<{ pluginId: string; actionId: string; command: readonly string[] }> = [];
    const claimTool = (toolName: string, ownerPluginId: string, actionId?: string): void => {
      const subject = actionId === undefined ? `tool "${toolName}"` : `action ${actionId} tool name "${toolName}"`;
      const origin = { pluginId: ownerPluginId, ...(actionId !== undefined ? { actionId } : {}) };
      if (KERNEL_TOOL_NAME_SET.has(toolName)) {
        throw new HelmxError('duplicate_tool_name', `Plugin ${ownerPluginId} ${subject} conflicts with built-in kernel tool "${toolName}"`, 409, { ...origin, toolName, owner: 'kernel' });
      }
      const prev = toolOwners.get(toolName);
      if (prev !== undefined) {
        throw new HelmxError('duplicate_tool_name', `Plugin ${ownerPluginId} ${subject} conflicts with plugin ${prev}`, 409, { ...origin, toolName, ownerPluginId: prev });
      }
      toolOwners.set(toolName, ownerPluginId);
    };
    const claimCli = (ownerPluginId: string, action: SiblingActionView): void => {
      const cmd = resolveActionCliCommand(ownerPluginId, action.id, action.visibility, action.cli);
      if (cmd === undefined) return;
      for (const corePath of CORE_CLI_COMMAND_SEGMENT_LIST) {
        if (cliPathsConflict(corePath, cmd)) {
          throw new HelmxError('duplicate_cli_command', `Plugin ${ownerPluginId} action ${action.id} CLI command "helmx ${cmd.join(' ')}" conflicts with core CLI command "helmx ${corePath.join(' ')}"`, 409, {
            pluginId: ownerPluginId, actionId: action.id, command: [...cmd], conflictingCommand: [...corePath], owner: 'core',
          });
        }
      }
      for (const prev of cliOwners) {
        if (cliPathsConflict(prev.command, cmd)) {
          throw new HelmxError('duplicate_cli_command', `Plugin ${ownerPluginId} action ${action.id} CLI command "helmx ${cmd.join(' ')}" conflicts with plugin ${prev.pluginId} action ${prev.actionId} ("helmx ${prev.command.join(' ')}")`, 409, {
            pluginId: ownerPluginId, actionId: action.id, command: [...cmd], ownerPluginId: prev.pluginId, conflictingActionId: prev.actionId, conflictingCommand: [...prev.command],
          });
        }
      }
      cliOwners.push({ pluginId: ownerPluginId, actionId: action.id, command: cmd });
    };
    const sweep = (ownerPluginId: string): void => {
      for (const toolName of this.tools.entriesOf(ownerPluginId).keys()) claimTool(toolName, ownerPluginId);
      for (const action of this.actions.entriesOf(ownerPluginId).values()) {
        if (action.exposeAsTool) claimTool(action.toolAlias, ownerPluginId, action.id);
        claimCli(ownerPluginId, action);
      }
    };
    for (const activeId of activePluginIds) { if (activeId !== pluginId) sweep(activeId); }
    sweep(pluginId);
  }

  clear(pluginId: string): void { this.actions.clear(pluginId); this.tools.clear(pluginId); this.routes.clear(pluginId); this.mutationEpoch += 1; }
  removePlugin(pluginId: string): void { this.actions.removePlugin(pluginId); this.tools.removePlugin(pluginId); this.routes.removePlugin(pluginId); this.mutationEpoch += 1; }
}
