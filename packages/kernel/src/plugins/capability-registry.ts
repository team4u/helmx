import { createHash } from 'node:crypto';
import {
  pickDefinedFields,
  isBuiltinNamespace,
  assertPin,
  resourceKey,
  type ResourceInterfaceSpec,
  type ResourceReceiptSpec,
  type ReceiptRead,
  type PreparedPluginAction,
  type ActionPin,
  type ResourceRef,
  type ResourceTick,
  FORBIDDEN_JSON_KEY_SET,
  HelmxError,
  isJsonObject,
  matchesConversationScope,
  type ActionManifest,
  type ConversationActionGuardCapability,
  type ConversationScope,
  type ConversationSummary,
  type ConversationToolPolicy,
  type JsonSchema,
  type MaybePromise,
  type PluginActionContext,
  type PluginActionSpec,
  type PluginActionVisibility,
  type PluginManifestTool,
  type PluginRouteContext,
  type PluginRouteMethod,
  type PluginRouteSpec,
  type PluginToolContext,
  type PluginToolSpec,
  type PluginToolTextBlock,
} from '@helmx/protocol';
import {
  assertCliAvailable,
  assertToolAvailable,
  PROVIDER_SAFE_TOOL_NAME,
  clonePromptAndScope,
  resolveActionCliCommand,
  validatedPromptFields,
} from './action-validation.js';
import { assertSchemaCompilable, validatePluginInput, validatePluginOutput } from './schema.js';
import type { PluginTaskTracker } from './tracking.js';
import { assertConversationScope, assertValidId, decodeSegmentStrict, jsonClone, registrationSnapshot } from './shared.js';
import {
  ActionRegistry,
  PluginEntryRegistry,
  type ActionCallerIdentity,
  type ActionEntry,
} from './capability-registry/action-registry.js';

export { PROVIDER_SAFE_TOOL_NAME } from './action-validation.js';
export {
  actionToolAlias,
  parseQualifiedActionId,
  type ActionCallerIdentity,
  type ActionInvocationSurface,
} from './capability-registry/action-registry.js';

export interface CapabilityDescriptor extends PluginManifestTool {
  readonly contract?: ActionManifest['contract'];
  projectPresentationMeta?: (input: unknown, output: unknown) => Record<string, unknown> | undefined;
  formatOutput?: (input: unknown, output: unknown) => string | PluginToolTextBlock[];
  sourcePluginId: string;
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
  isCoreOperation?: (pluginId: string) => boolean;
  caller?: ActionCallerIdentity;
  assertResourceAccess?: (chain: readonly ResourceRef[], tick: ResourceTick) => void;
  takeReceiptReads?: () => readonly ReceiptRead[];
  toolPolicy?: (conversationId: number) => ConversationToolPolicy | undefined;
  assertConversationActionGuard?: ConversationActionGuardCapability['assertActionAllowed'];
}

interface ToolEntry { pluginId: string; spec: PluginToolSpec; }
interface StoredPluginRoute { entry: PluginRouteEntry; relativePath: string; }
type ActionChecks = Omit<CapabilityExecutionOptions, 'isPluginRegistered' | 'tracker'>;
type ActionExecution = ActionChecks & Pick<CapabilityExecutionOptions, 'tracker'>;

const VALID_ROUTE_METHODS: ReadonlySet<PluginRouteMethod> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const ROUTE_PARAM_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const EMPTY_ROUTE_CONTEXT: PluginRouteContext = Object.freeze({ params: Object.freeze({}) });

function toolDescriptor(pluginId: string, { spec }: ToolEntry): CapabilityDescriptor {
  return {
    name: spec.name, description: spec.description, inputSchema: spec.inputSchema,
    ...pickDefinedFields(spec, 'structuredOutputSchema', 'presentationMetaSchema', 'replay'),
    ...clonePromptAndScope(spec),
    sourcePluginId: pluginId, sourceKind: 'tool',
  };
}

function actionDescriptor({ manifest, tool, projectPresentationMeta }: ActionEntry, name: string): CapabilityDescriptor {
  return {
    name, description: tool?.description ?? manifest.description, contract: manifest.contract,
    inputSchema: manifest.inputSchema, structuredOutputSchema: manifest.outputSchema,
    ...pickDefinedFields(manifest, 'presentationMetaSchema'),
    ...(projectPresentationMeta ? { projectPresentationMeta } : {}),
    ...(tool && pickDefinedFields(tool, 'formatOutput', 'replay')),
    ...clonePromptAndScope(manifest),
    sourcePluginId: manifest.pluginId, sourceKind: 'action', qualifiedId: `${manifest.pluginId}.${manifest.id}`,
  };
}

function resourceTarget(chain: readonly ResourceRef[], pluginId: string, kind: string) {
  if (!Array.isArray(chain) || chain[0]?.provider !== pluginId || chain[0].kind !== kind) {
    throw new HelmxError('invalid_resource', `Invalid ${kind} target for ${pluginId}`, 400);
  }
  return createHash('sha256').update(JSON.stringify(chain.map(resourceKey))).digest('hex');
}

function actionFlags(manifest: ActionManifest) {
  return { idempotent: manifest.idempotent === true, readOnly: manifest.readOnly === true };
}

type ActionAccess = Pick<ActionManifest, 'toolName' | 'readOnly' | 'idempotent'>;

export function allowsAction(policy: ConversationToolPolicy, action: ActionAccess): boolean {
  return (!policy.readOnlyActions || action.readOnly === true) &&
    (action.toolName === undefined || policy.allowsTool(action.toolName));
}

export function assertActionPolicy(policy: ConversationToolPolicy, action: ActionAccess, conversationId: number, qualifiedId: string): void {
  if (allowsAction(policy, action)) return;
  if (policy.readOnlyActions && !action.readOnly) {
    const kind = action.idempotent ? 'action' : 'non-idempotent action';
    throw new HelmxError('action_read_only_violation', `Cannot execute ${kind} '${qualifiedId}' in conversation ${conversationId}: only actions declared readOnly are allowed`, 403);
  }
  throw new HelmxError('conversation_scope_violation', `Action '${qualifiedId}' is not allowed in conversation ${conversationId}`, 403);
}

export function descriptorSchemas(
  descriptor: Pick<CapabilityDescriptor, 'structuredOutputSchema' | 'presentationMetaSchema'>,
): CapabilitySchemas {
  return pickDefinedFields(descriptor, 'structuredOutputSchema', 'presentationMetaSchema');
}

function cloneDescriptorList(list: ReadonlyArray<CapabilityDescriptor>): CapabilityDescriptor[] {
  return list.map((d) => ({
    ...d,
    ...clonePromptAndScope(d),
  }));
}

export function assertScopeAllows(
  pluginId: string, what: string, scope: ConversationScope | undefined,
  conversationId: number | undefined, getConversation: (id: number) => ConversationSummary,
): void {
  if (scope === undefined || conversationId === undefined) return;
  if (!matchesConversationScope(scope, getConversation(conversationId))) {
    throw new HelmxError('conversation_scope_violation', `${what} is not allowed on conversation ${conversationId} (outside scope)`, 403, { pluginId, conversationId });
  }
}

class ToolRegistry extends PluginEntryRegistry<ToolEntry> {
  register<TIn>(pluginId: string, spec: PluginToolSpec<TIn>, actions: ActionRegistry): void {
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
    actions.assertToolAvailable(pluginId, spec.name, this.entriesOf(pluginId));
    assertSchemaCompilable(spec.inputSchema);
    const fields = registrationSnapshot({
      inputSchema: spec.inputSchema, ...pickDefinedFields(spec, 'structuredOutputSchema', 'presentationMetaSchema', 'scope'),
    });
    this.setEntry(pluginId, spec.name, { pluginId, spec: { ...spec, ...fields, ...prompt } as PluginToolSpec });
  }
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
        if (!ROUTE_PARAM_NAME_PATTERN.test(param) || FORBIDDEN_JSON_KEY_SET.has(param)) {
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
    const conflict = this.get(pluginId, key);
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
  private cachedUnscopedTools?: { activeKey: string; list: CapabilityDescriptor[] };

  registerReceipt(pluginId: string, spec: ResourceReceiptSpec): void { this.actions.registerReceipt(pluginId, spec); }
  registerInterface(pluginId: string, spec: ResourceInterfaceSpec): void { this.actions.registerInterface(pluginId, spec); }
  assertInterfaceBindings(pluginId: string, dependencies: readonly string[]): void { this.actions.assertInterfaceBindings(pluginId, dependencies); }
  registerAction<TIn, TOut>(pluginId: string, spec: PluginActionSpec<TIn, TOut>): void {
    this.actions.register(pluginId, spec, this.tools.entriesOf(pluginId));
    this.cachedUnscopedTools = undefined;
  }
  registerTool<TIn>(pluginId: string, spec: PluginToolSpec<TIn>): void {
    this.tools.register(pluginId, spec, this.actions);
    this.cachedUnscopedTools = undefined;
  }
  registerRoute(pluginId: string, spec: PluginRouteSpec): void { this.routes.register(pluginId, spec); }
  getActionIds(pluginId: string): string[] { return [...this.actions.entriesOf(pluginId).keys()]; }
  getToolNames(pluginId: string): string[] {
    const names = [...this.tools.entriesOf(pluginId).keys()];
    for (const { manifest } of this.actions.entriesOf(pluginId).values()) if (manifest.toolName) names.push(manifest.toolName);
    return names;
  }
  getActionBinding(pluginId: string, actionId: string): { idempotent: boolean; readOnly: boolean; visibility: PluginActionVisibility; toolName?: string; scope?: ConversationScope } | undefined {
    const entry = this.actions.get(pluginId, actionId)?.manifest;
    return entry && { ...actionFlags(entry), visibility: entry.visibility, ...pickDefinedFields(entry, 'toolName', 'scope') };
  }
  getActionPresentation(pluginId: string, actionId: string) {
    const entry = this.actions.get(pluginId, actionId);
    if (entry?.manifest.visibility !== 'public' || !entry.projectPresentationMeta) return;
    return {
      toolName: `${pluginId}.${actionId}`, presentationMetaSchema: entry.manifest.presentationMetaSchema,
      projectPresentationMeta: entry.projectPresentationMeta, sharePresentationMetaWithMcp: entry.sharePresentationMetaWithMcp,
    };
  }
  listActions(activePluginIds: Iterable<string>): ActionManifest[] { return this.actions.listManifests(activePluginIds); }
  listRoutes(activePluginIds: Iterable<string>): PluginRouteEntry[] { return this.routes.list(activePluginIds); }

  listTools(activePluginIds: Iterable<string>, conversation?: ConversationSummary, policy?: ConversationToolPolicy): CapabilityDescriptor[] {
    const activeList = Array.isArray(activePluginIds) ? activePluginIds : [...activePluginIds];
    const activeKey = activeList.join('\0');
    if (conversation === undefined && !policy && this.cachedUnscopedTools?.activeKey === activeKey) {
      return cloneDescriptorList(this.cachedUnscopedTools.list);
    }
    const out: CapabilityDescriptor[] = [];
    for (const pluginId of activeList) {
      for (const tool of this.tools.entriesOf(pluginId).values()) {
        if (conversation && !matchesConversationScope(tool.spec.scope, conversation)) continue;
        if (!policy || policy.allowsTool(tool.spec.name)) out.push(toolDescriptor(pluginId, tool));
      }
      for (const action of this.actions.entriesOf(pluginId).values()) {
        const { toolName, scope } = action.manifest;
        if (!toolName || (conversation && !matchesConversationScope(scope, conversation))) continue;
        if (!policy || allowsAction(policy, action.manifest)) out.push(actionDescriptor(action, toolName));
      }
    }
    const seen = new Set<string>(), dupes = new Set<string>();
    for (const d of out) { if (seen.has(d.name)) dupes.add(d.name); else seen.add(d.name); }
    if (dupes.size > 0) {
      const duplicates = [...dupes];
      throw new HelmxError('duplicate_tool_name', `Plugin tool name conflict (provider-safe names must be unique): ${duplicates.join(', ')}`, 500, { duplicates });
    }
    if (conversation === undefined && !policy) this.cachedUnscopedTools = { activeKey, list: cloneDescriptorList(out) };
    return out;
  }

  assertReceiptAccess(pin: ActionPin, resources: readonly ResourceRef[], target: string | undefined, options: ActionChecks): void {
    const { pluginId, actionId } = pin;
    options.assertActive(pluginId);
    const retained = this.actions.receipt(pluginId, pin.fingerprint);
    const active = this.actions.get(pluginId, actionId);
    const contract = retained?.contract ?? active?.manifest.contract;
    const kind = retained?.kind ?? active?.manifest.resource?.kind;
    if (!contract) throw new HelmxError('contract_mismatch', 'Receipt locator unavailable', 409);
    assertPin(pin, contract);
    if (!kind && !resources.length && target === undefined) return;
    if (!kind) throw new HelmxError('resource_changed', 'Unexpected receipt target', 409);
    if (resourceTarget(resources, pluginId, kind) !== target) throw new HelmxError('resource_changed', 'Receipt target changed', 409);
    if (!options.assertResourceAccess) throw new HelmxError('platform_unavailable', 'Missing resource access port', 503);
    options.assertResourceAccess(resources, 'read');
    const check = retained ? retained.assertCurrent : active?.assertCurrent;
    if (check && check(resources) !== undefined) throw new HelmxError('invalid_resource', 'Receipt checks must be synchronous', 500);
  }

  prepareAction(
    pluginId: string, actionId: string, input: unknown, context: PluginActionContext, options: ActionChecks,
  ): PreparedPluginAction {
    const trusted = options.caller?.surface === 'plugin' && isBuiltinNamespace(options.caller.callerPluginId ?? '');
    const coordinates = (chain: readonly ResourceRef[]) => trusted ? { resources: chain.map(({ provider, kind, id }) => ({ provider, kind, id })) } : {};
    const pin = context.expectedContract;
    if (context.readResult && pin && trusted) {
      const retained = this.actions.receipt(pluginId, pin.fingerprint);
      if (retained) {
        options.assertActive(pluginId);
        assertPin(pin, retained.contract);
        if (pin.actionId !== actionId) throw new HelmxError('contract_mismatch', 'Receipt action identity mismatch', 409);
        const chain = retained.resolve(input, context);
        const target = context.expectedTarget;
        if (!target) throw new HelmxError('resource_changed', 'Missing receipt target', 409);
        this.assertReceiptAccess(pin, chain, target, options);
        return { idempotent: false, readOnly: true, target, ...coordinates(chain) };
      }
    }
    const { flags, target, resources } = this.admitAction(pluginId, actionId, input, context, options);
    return target && resources ? { ...flags, target, ...coordinates(resources) } : flags;
  }

  private admitAction(
    pluginId: string, actionId: string, input: unknown, context: PluginActionContext, options: ActionChecks, toolName?: string,
  ) {
    options.assertActive(pluginId);
    const entry = this.actions.get(pluginId, actionId);
    if (!entry) throw new HelmxError('unknown_action', `Plugin ${pluginId} action ${actionId} is not declared`, 404, { pluginId, actionId });
    const caller: ActionCallerIdentity = options.caller ?? { surface: 'http' };
    this.actions.assertInvocableBy(entry, caller);
    if (context.expectedContract !== undefined) assertPin(context.expectedContract, entry.manifest.contract!);
    if (entry.manifest.stable && (caller.authKind || caller.surface === 'run_action' || caller.surface === 'tool') && context.expectedContract === undefined) {
      throw new HelmxError('contract_required', 'A stable action requires a bound version and fingerprint', 409);
    }
    if (context.files?.length && entry.manifest.acceptsFiles !== true) {
      throw new HelmxError('validation_error', `Action ${pluginId}.${actionId} does not accept files`, 400);
    }
    const label = toolName === undefined ? `Action ${pluginId}.${actionId}` : `Tool ${toolName}`;
    assertScopeAllows(pluginId, label, entry.manifest.scope, context.conversationId, options.getConversation);
    validatePluginInput(pluginId, toolName ?? actionId, entry.manifest.inputSchema, input);
    const flags = actionFlags(entry.manifest);
    // Read-only gate: a `query` intent may only reach actions the declaring side marked `readOnly: true`.
    // Checked after visibility/scope/input so a forbidden caller never learns readOnly-ness of an action it cannot call;
    // checked before the conversation guard so the refusal is explicit and never masked by Plan Mode semantics.
    if (caller.intent === 'query' && !flags.readOnly) {
      throw new HelmxError(
        'action_not_read_only',
        `Action ${pluginId}.${actionId} is not declared readOnly: true and cannot be invoked with intent 'query'`,
        403,
        { pluginId, actionId, intent: 'query' },
      );
    }
    if (caller.surface === 'plugin' && caller.originConversationId !== undefined) {
      // A core mutation can enforce self-protection for only one initiating conversation.
      if (caller.additionalOrigins?.length && !flags.readOnly && options.isCoreOperation?.(pluginId)) {
        throw new HelmxError('resource_forbidden', 'Core mutation has conflicting delegation origins', 403);
      }
      for (const id of [caller.originConversationId, ...caller.additionalOrigins ?? []]) {
        if (id !== context.conversationId) options.assertConversationActionGuard?.({ conversationId: id, pluginId, actionId, idempotent: flags.idempotent, surface: 'plugin' });
      }
    }
    if ((caller.surface === 'plugin' || caller.authKind === 'process') && context.conversationId !== undefined && options.assertConversationActionGuard !== undefined) {
      options.assertConversationActionGuard({
        conversationId: context.conversationId, pluginId, actionId, idempotent: flags.idempotent,
        surface: caller.surface === 'plugin' ? 'plugin' : 'run_action',
      });
    }
    if ((caller.surface === 'tool' || caller.surface === 'run_action') && context.conversationId !== undefined) {
      const policy = options.toolPolicy?.(context.conversationId);
      if (policy) assertActionPolicy(policy, entry.manifest, context.conversationId, `${pluginId}.${actionId}`);
    }
    if (context.onCommitted !== undefined && (caller.surface !== 'plugin' || !caller.callerPluginId || !isBuiltinNamespace(caller.callerPluginId) || typeof context.onCommitted !== 'function')) {
      throw new HelmxError('forbidden', 'A receipt requires a trusted journal sink', 403);
    }
    const binding = entry.manifest.resource;
    let target: string | undefined;
    let resources: readonly ResourceRef[] | undefined;
    const resolve = entry.resolve;
    let recheck: (() => void) | undefined;
    if (binding && resolve) {
      const authorize = options.assertResourceAccess;
      if (!authorize) throw new HelmxError('platform_unavailable', 'Missing resource access port', 503);
      const chain = resolve(input, context);
      resources = chain;
      target = resourceTarget(chain, pluginId, binding.kind);
      authorize(chain, context.readResult ? 'read' : binding.tick);
      recheck = () => {
        const current = resolve(input, context);
        if (resourceTarget(current, pluginId, binding.kind) !== target) {
          throw new HelmxError('resource_changed', 'Resource binding changed during execution', 409);
        }
        authorize(current, 'read');
      };
    }
    if (context.expectedTarget !== undefined && context.expectedTarget !== target) {
      throw new HelmxError('resource_changed', 'Resource target no longer matches the prepared action', 409);
    }
    return { entry, caller, flags, recheck, target, resources };
  }

  async invokeAction(
    pluginId: string, actionId: string, input: unknown, context: PluginActionContext, options: ActionExecution,
  ): Promise<unknown> {
    if (context.readResult !== undefined) throw new HelmxError('validation_error', 'readResult is only valid for prepareAction', 400);
    const { entry, caller, recheck } = this.admitAction(pluginId, actionId, input, context, options);
    return this.executeAction(entry, caller, input, context, options, recheck);
  }

  private async executeAction(entry: ActionEntry, caller: ActionCallerIdentity, input: unknown, context: PluginActionContext, options: ActionExecution, recheck?: () => void): Promise<unknown> {
    const { pluginId, id: actionId } = entry.manifest;
    const nonBlank = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
    // Core commands take their target from input. Their caller id drives self-mutation and self-approval guards.
    const originalCaller = caller.surface === 'plugin' && caller.originConversationId !== undefined && options.isCoreOperation?.(pluginId);
    const effectiveContext: PluginActionContext = {
      ...(options.assertResourceAccess && { assertResourceAccess: options.assertResourceAccess }),
      ...pickDefinedFields(context, 'conversationId', 'signal', 'files', 'turnInputs', 'turnReferences', 'publishTurnReply'),
      ...(originalCaller && { conversationId: caller.originConversationId }),
      ...(caller.authKind !== undefined ? { authKind: caller.authKind } : {}),
      ...(nonBlank(caller.callerPrincipal) ? { callerPrincipal: caller.callerPrincipal } : {}),
      ...(caller.surface === 'plugin' && nonBlank(caller.callerPluginId) ? { callerPluginId: caller.callerPluginId } : {}),
      ...(caller.surface === 'tool' && nonBlank(context.callId) ? { callId: context.callId } : {}),
    };
    const handler = entry.handler;
    return options.tracker.withTask(pluginId, `action:${pluginId}.${actionId}`, async () => {
      const raw = await handler(input, effectiveContext);
      validatePluginOutput(pluginId, actionId, entry.manifest.outputSchema, raw);
      const result = jsonClone(raw);
      if (context.onCommitted) {
        if (!options.takeReceiptReads) throw new HelmxError('platform_unavailable', 'Receipt recording unavailable', 503);
        await context.onCommitted(jsonClone(result), options.takeReceiptReads());
      }
      recheck?.();
      return result;
    });
  }

  async executeTool(name: string, input: unknown, context: PluginToolContext & Pick<PluginActionContext, 'expectedContract'>, options: CapabilityExecutionOptions): Promise<unknown> {
    const found = this.resolveTool(name, options);
    if (!found) throw new HelmxError('unknown_tool', `Tool is not registered: ${name}`, 404, { name });
    if ('spec' in found) {
      if (context.expectedContract) throw new HelmxError('contract_mismatch', 'The bound action tool has been replaced', 409);
      const { pluginId, spec } = found;
      options.assertActive(pluginId);
      assertScopeAllows(pluginId, `Tool ${name}`, spec.scope, context.conversationId, options.getConversation);
      const policy = options.toolPolicy?.(context.conversationId);
      if (policy && !policy.allowsTool(name)) {
        throw new HelmxError('conversation_scope_violation', `Tool '${name}' is not allowed in conversation ${context.conversationId}`, 403);
      }
      validatePluginInput(pluginId, name, spec.inputSchema, input);
      return options.tracker.withTask(pluginId, `tool:${name}`, () => Promise.resolve(spec.execute(input as never, context)));
    }
    // Keep tool diagnostics at admission and both public task labels during the handler.
    const execution = { ...options, caller: { surface: 'tool' } as const };
    const { pluginId, id } = found.manifest;
    const { entry, caller, recheck } = this.admitAction(pluginId, id, input, context, execution, name);
    return options.tracker.withTask(pluginId, `tool:${name}`, () => this.executeAction(entry, caller, input, context, execution, recheck));
  }

  private resolveTool(name: string, options: CapabilityExecutionOptions): ToolEntry | ActionEntry | undefined {
    for (const pluginId of this.tools.pluginIds()) {
      if (!options.isPluginRegistered(pluginId)) continue;
      const direct = this.tools.get(pluginId, name);
      if (direct) return direct;
    }
    const dot = name.indexOf('.');
    if (dot > 0) {
      const pluginId = name.slice(0, dot);
      if (options.isPluginRegistered(pluginId)) {
        const action = this.actions.get(pluginId, name.slice(dot + 1));
        if (action?.manifest.toolName) return action;
      }
    }
    for (const pluginId of this.actions.pluginIds()) {
      if (!options.isPluginRegistered(pluginId)) continue;
      const action = this.actions.exposedTool(pluginId, name);
      if (action) return action;
    }
    return undefined;
  }

  assertCrossPluginUnique(pluginId: string, activePluginIds: Iterable<string>): void {
    const tools = new Map<string, { pluginId: string }>();
    const commands = new Map<string, ActionEntry[]>();
    const claim = (owner: string, name: string, actionId?: string) => {
      assertToolAvailable(owner, name, actionId, tools.get(name));
      tools.set(name, { pluginId: owner });
    };
    const sweep = (owner: string): void => {
      for (const name of this.tools.entriesOf(owner).keys()) claim(owner, name);
      for (const action of this.actions.entriesOf(owner).values()) {
        const { id, toolName, visibility, cli } = action.manifest;
        if (toolName) claim(owner, toolName, id);
        const command = resolveActionCliCommand(owner, id, visibility, cli);
        if (!command) continue;
        // Prefix conflicts are possible only within the same top-level command.
        const root = command[0]!;
        let owners = commands.get(root);
        if (!owners) commands.set(root, owners = []);
        assertCliAvailable(owner, id, command, owners);
        owners.push(action);
      }
    };
    for (const activeId of activePluginIds) if (activeId !== pluginId) sweep(activeId);
    sweep(pluginId);
  }

  removePlugin(pluginId: string): void {
    this.actions.removePlugin(pluginId);
    this.tools.removePlugin(pluginId);
    this.routes.removePlugin(pluginId);
    this.cachedUnscopedTools = undefined;
  }
}
