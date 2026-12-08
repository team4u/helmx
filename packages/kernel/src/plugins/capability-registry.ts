/**
 * capability-registry.ts (facade): registration, lookup, visibility, and execution of plugin tools,
 * actions, and dynamic routes.
 *
 * Per-kind registries and the cross-registry projections live under `./capability-registry/`
 * (`PluginEntryRegistry` storage mechanism + `ActionRegistry` / `ToolRegistry` / `RouteRegistry`
 * policies). This class only orchestrates across them; registration-time spec validation lives in
 * the registries, invocation-time enforcement (visibility, scope, input/output validation, task
 * tracking via `PluginTaskTracker`) stays here because it spans both registries:
 * - Registration feeds each registry the sibling registry's read-only entries for intra-plugin
 *   conflicts (action alias vs. tool name), and advances `mutationEpoch` on every action / tool mutation
 *   so the unscoped `listTools` cache never serves stale lists;
 * - `listTools` projects the unified tool namespace (`ctx.tool` + `exposeAsTool` actions) into `CapabilityDescriptor`s with caching;
 * - `executeTool` resolves a name to a direct tool or an `exposeAsTool` action through the same descriptors (re-entering `invokeAction`);
 * - `assertCrossPluginUnique` sweeps all active plugins at enable time.
 */
import {
  HelmxError,
  matchesConversationScope,
  type ActionManifest,
  type ConversationScope,
  type ConversationSummary,
  type PluginActionContext,
  type PluginActionVisibility,
  type PluginRouteSpec,
  type PluginToolContext,
  type PluginToolSpec,
} from '@helmx/protocol';
import { validatePluginInput, validatePluginOutput } from './schema.js';
import type { PluginTaskTracker } from './tracking.js';
import { jsonClone } from './shared.js';
import { ActionRegistry, type ActionCallerIdentity, type ActionDelegate, type RegistrableActionSpec } from './capability-registry/action-registry.js';
import { ToolRegistry } from './capability-registry/tool-registry.js';
import { RouteRegistry, type PluginRouteEntry } from './capability-registry/route-registry.js';
import {
  actionDescriptor,
  assertDescriptorNamesUnique,
  cloneDescriptorList,
  deriveCapabilityDescriptors,
  toolDescriptor,
  type CapabilityDescriptor,
} from './capability-registry/derived-tools.js';
import { assertCrossPluginUnique as assertUniqueAcrossPlugins } from './capability-registry/cross-plugin-uniqueness.js';

export { PROVIDER_SAFE_TOOL_NAME } from './action-validation.js';
export {
  actionToolAlias,
  parseQualifiedActionId,
  type ActionCallerIdentity,
  type ActionInvocationSurface,
} from './capability-registry/action-registry.js';
export {
  descriptorSchemas,
  type CapabilityDescriptor,
  type CapabilitySchemas,
} from './capability-registry/derived-tools.js';
export type { PluginRouteEntry } from './capability-registry/route-registry.js';
export type { ActionDelegate, RegistrableActionSpec } from './capability-registry/action-registry.js';

/**
 * Name-resolved capability: the unified `CapabilityDescriptor` (the exact projection `listTools` advertised,
 * so execution enforces what the model was shown) plus the binding needed to run it — the stored `ctx.tool`
 * spec, or the action id whose `invokeAction` is re-entered with `surface: 'tool'`.
 */
type ResolvedCapability =
  | { readonly pluginId: string; readonly descriptor: CapabilityDescriptor; readonly toolSpec: PluginToolSpec }
  | { readonly pluginId: string; readonly descriptor: CapabilityDescriptor; readonly actionId: string };

/**
 * Runtime scope enforcement: bypassed when no scope or no conversation context (human call);
 * otherwise verifies `matchesConversationScope`. Missing conversations fail via `getConversation`.
 */
function assertScopeAllows(
  pluginId: string,
  what: string,
  scope: ConversationScope | undefined,
  conversationId: number | undefined,
  getConversation: (id: number) => ConversationSummary,
): void {
  if (scope === undefined || conversationId === undefined) return;
  const conversation = getConversation(conversationId);
  if (!matchesConversationScope(scope, conversation)) {
    throw new HelmxError('conversation_scope_violation', `${what} is not allowed on conversation ${conversationId} (outside scope)`, 403, {
      pluginId,
      conversationId,
    });
  }
}

export interface CapabilityExecutionOptions {
  assertActive: (pluginId: string) => void;
  getConversation: (id: number) => ConversationSummary;
  tracker: PluginTaskTracker;
  isPluginRegistered: (pluginId: string) => boolean;
  /** Trusted invocation surface and host-stamped callerPluginId (defaults to fail-closed `{ surface: 'http' }`). */
  caller?: ActionCallerIdentity;
  /** Optional host-level conversation action guard callback invoked for plugin-surface and scoped process calls carrying conversationId. */
  assertConversationActionGuard?: (input: {
    conversationId: number;
    pluginId: string;
    actionId: string;
    idempotent: boolean;
    surface: 'run_action' | 'plugin';
  }) => void;
}

export class CapabilityRegistry {
  private readonly actions = new ActionRegistry();
  private readonly tools = new ToolRegistry();
  private readonly routes = new RouteRegistry();
  private mutationEpoch = 0;
  private cachedUnscopedTools?: {
    epoch: number;
    activeKey: string;
    list: CapabilityDescriptor[];
  };

  registerAction<TIn, TOut>(pluginId: string, spec: RegistrableActionSpec<TIn, TOut>, delegate?: ActionDelegate): void {
    this.actions.register(pluginId, spec, this.tools.entriesOf(pluginId), delegate);
    this.mutationEpoch += 1;
  }

  registerTool<TIn>(pluginId: string, spec: PluginToolSpec<TIn>): void {
    this.tools.register(pluginId, spec, this.actions.entriesOf(pluginId).values());
    this.mutationEpoch += 1;
  }

  registerRoute(pluginId: string, spec: PluginRouteSpec): void {
    this.routes.register(pluginId, spec);
  }

  getActionIds(pluginId: string): string[] {
    return this.actions.getActionIds(pluginId);
  }

  /** Direct tool names plus the `exposeAsTool` action aliases of the plugin. */
  getToolNames(pluginId: string): string[] {
    return [...this.tools.names(pluginId), ...this.actions.toolAliases(pluginId)];
  }

  /**
   * Read-only action binding lookup (used to validate action existence, `idempotent`, and `visibility`
   * flags referenced by UI specs). Returns `undefined` when undeclared without triggering registration side effects.
   */
  getActionBinding(
    pluginId: string,
    actionId: string,
  ): { idempotent: boolean; visibility: PluginActionVisibility } | undefined {
    return this.actions.getActionBinding(pluginId, actionId);
  }

  listActions(activePluginIds: Iterable<string>): ActionManifest[] {
    return this.actions.listManifests(activePluginIds);
  }

  /**
   * Unified tool namespace for the active plugins. The conversation-independent list is cached per
   * active-plugin set until the next action / tool mutation; conversation-scoped lists are always derived fresh.
   */
  listTools(activePluginIds: Iterable<string>, conversation?: ConversationSummary): CapabilityDescriptor[] {
    const activeList = Array.isArray(activePluginIds) ? activePluginIds : [...activePluginIds];
    const activeKey = activeList.join('\0');
    if (
      conversation === undefined &&
      this.cachedUnscopedTools !== undefined &&
      this.cachedUnscopedTools.epoch === this.mutationEpoch &&
      this.cachedUnscopedTools.activeKey === activeKey
    ) {
      return cloneDescriptorList(this.cachedUnscopedTools.list);
    }
    const out = deriveCapabilityDescriptors(this.tools, this.actions, activeList, conversation);
    assertDescriptorNamesUnique(out);
    if (conversation === undefined) {
      this.cachedUnscopedTools = {
        epoch: this.mutationEpoch,
        activeKey,
        list: cloneDescriptorList(out),
      };
    }
    return out;
  }

  listRoutes(activePluginIds: Iterable<string>): PluginRouteEntry[] {
    return this.routes.list(activePluginIds);
  }

  prepareAction(
    pluginId: string,
    actionId: string,
    input: unknown,
    context: PluginActionContext,
    options: Pick<CapabilityExecutionOptions, 'assertActive' | 'getConversation' | 'caller' | 'assertConversationActionGuard'>,
  ): { idempotent: boolean } {
    options.assertActive(pluginId);
    const entry = this.actions.get(pluginId, actionId);
    if (!entry) {
      throw new HelmxError('unknown_action', `Plugin ${pluginId} action ${actionId} is not declared`, 404, { pluginId, actionId });
    }
    const caller: ActionCallerIdentity = options.caller ?? { surface: 'http' };
    this.actions.assertInvocableBy(entry, caller);
    assertScopeAllows(pluginId, `Action ${pluginId}.${actionId}`, entry.scope, context.conversationId, options.getConversation);
    validatePluginInput(pluginId, actionId, entry.inputSchema, input);
    if (entry.delegate !== undefined) {
      // Delegated core identity: availability follows the delegate plugin exactly like its own actions, and the
      // implementation action must exist (a registered plugin that no longer declares it is an explicit failure).
      options.assertActive(entry.delegate.pluginId);
      if (this.actions.get(entry.delegate.pluginId, entry.delegate.actionId) === undefined) {
        throw new HelmxError(
          'unknown_action',
          `Plugin ${entry.delegate.pluginId} action ${entry.delegate.actionId} (delegate of ${pluginId}.${actionId}) is not declared`,
          404,
          { pluginId: entry.delegate.pluginId, actionId: entry.delegate.actionId },
        );
      }
    }
    const idempotent = entry.idempotent === true;
    if (
      (caller.surface === 'plugin' || caller.authKind === 'process') &&
      context.conversationId !== undefined &&
      options.assertConversationActionGuard !== undefined
    ) {
      options.assertConversationActionGuard({
        conversationId: context.conversationId,
        pluginId,
        actionId,
        idempotent,
        surface: caller.surface === 'plugin' ? 'plugin' : 'run_action',
      });
    }
    return { idempotent };
  }

  async invokeAction(
    pluginId: string,
    actionId: string,
    input: unknown,
    context: PluginActionContext,
    options: Pick<CapabilityExecutionOptions, 'assertActive' | 'getConversation' | 'tracker' | 'caller' | 'assertConversationActionGuard'>,
  ): Promise<unknown> {
    this.prepareAction(pluginId, actionId, input, context, options);
    const entry = this.actions.get(pluginId, actionId)!;
    const caller: ActionCallerIdentity = options.caller ?? { surface: 'http' };
    if (entry.delegate !== undefined) {
      // Delegated execution: re-enter through the delegate plugin action over the kernel's `delegate` channel
      // (stamped with the core owner, without the caller's authKind). Visibility, input/output validation and
      // task tracking therefore apply as for the plugin's own actions — an in-flight delegation shows up as the
      // plugin's live task and blocks disabling it — while the Plan Mode guard and process-token semantics stay
      // decisions of the delegating core identity alone (already enforced above with the caller's true surface).
      return this.invokeAction(entry.delegate.pluginId, entry.delegate.actionId, input, context, {
        ...options,
        caller: {
          surface: 'delegate',
          callerPluginId: pluginId,
          ...(caller.callerPrincipal !== undefined ? { callerPrincipal: caller.callerPrincipal } : {}),
        },
      });
    }
    const handler = entry.handler;
    if (handler === undefined) {
      throw new HelmxError('internal_error', `Action ${pluginId}.${actionId} has neither handler nor delegate`, 500, {
        pluginId,
        actionId,
      });
    }
    // Construct a fresh sanitized context: never trust caller-supplied `callerPluginId`, `callId`, `authKind`, or `callerPrincipal`.
    // `callerPluginId`, `authKind`, and `callerPrincipal` are stamped exclusively from host-trusted invocation channels.
    const effectiveContext: PluginActionContext = {
      ...(context.conversationId !== undefined ? { conversationId: context.conversationId } : {}),
      ...(context.signal !== undefined ? { signal: context.signal } : {}),
      ...(caller.authKind !== undefined ? { authKind: caller.authKind } : {}),
      ...(typeof caller.callerPrincipal === 'string' && caller.callerPrincipal.trim().length > 0
        ? { callerPrincipal: caller.callerPrincipal }
        : {}),
      ...((caller.surface === 'plugin' || caller.surface === 'delegate') &&
      typeof caller.callerPluginId === 'string' &&
      caller.callerPluginId.trim().length > 0
        ? { callerPluginId: caller.callerPluginId }
        : {}),
      ...(caller.surface === 'tool' &&
      typeof context.callId === 'string' &&
      context.callId.trim().length > 0
        ? { callId: context.callId }
        : {}),
    };
    const raw = await options.tracker.withTask(pluginId, `action:${pluginId}.${actionId}`, () =>
      Promise.resolve(handler(input as never, effectiveContext)),
    );
    validatePluginOutput(pluginId, actionId, entry.outputSchema, raw);
    return jsonClone(raw);
  }

  async executeTool(
    name: string,
    input: unknown,
    context: PluginToolContext,
    options: CapabilityExecutionOptions,
  ): Promise<unknown> {
    const found = this.resolveTool(name, options);
    if (!found) throw new HelmxError('unknown_tool', `Tool is not registered: ${name}`, 404, { name });

    const { pluginId, descriptor } = found;
    options.assertActive(pluginId);
    assertScopeAllows(pluginId, `Tool ${name}`, descriptor.scope, context.conversationId, options.getConversation);
    validatePluginInput(pluginId, name, descriptor.inputSchema, input);
    return options.tracker.withTask(pluginId, `tool:${name}`, () =>
      'toolSpec' in found
        ? Promise.resolve(found.toolSpec.execute(input as never, context))
        : this.invokeAction(
            pluginId,
            found.actionId,
            input,
            {
              conversationId: context.conversationId,
              ...(context.callId !== undefined ? { callId: context.callId } : {}),
              signal: context.signal,
            },
            { ...options, caller: { surface: 'tool' } },
          ),
    );
  }

  /**
   * Resolution order: direct tool name, then `pluginId.actionId`, then provider-safe alias across plugins.
   * Every branch yields the shared `CapabilityDescriptor` projection; nothing here re-copies entry fields.
   */
  private resolveTool(name: string, options: CapabilityExecutionOptions): ResolvedCapability | undefined {
    // 1. ctx.tool direct name (provider-safe, without '.')
    for (const pluginId of this.tools.pluginIds()) {
      if (!options.isPluginRegistered(pluginId)) continue;
      const direct = this.tools.entry(pluginId, name);
      if (direct) return { pluginId, descriptor: toolDescriptor(pluginId, direct), toolSpec: direct.spec };
    }
    // 2. fully-qualified action name pluginId.actionId (pluginId may contain ':', split on first '.')
    const dot = name.indexOf('.');
    if (dot > 0) {
      const pluginId = name.slice(0, dot);
      if (options.isPluginRegistered(pluginId)) {
        const action = this.actions.get(pluginId, name.slice(dot + 1));
        if (action?.exposeAsTool) {
          return { pluginId, descriptor: actionDescriptor(pluginId, action), actionId: action.id };
        }
      }
    }
    // 3. provider-safe tool name / alias (excludes '.', scans exposeAsTool actions by resolved toolAlias)
    for (const pluginId of this.actions.pluginIds()) {
      if (!options.isPluginRegistered(pluginId)) continue;
      for (const action of this.actions.entriesOf(pluginId).values()) {
        if (action.exposeAsTool && action.toolAlias === name) {
          return { pluginId, descriptor: actionDescriptor(pluginId, action), actionId: action.id };
        }
      }
    }
    return undefined;
  }

  /**
   * Final cross-plugin uniqueness check across all active enabled plugins (plus pending `pluginId`);
   * see `./capability-registry/cross-plugin-uniqueness.ts` for the exact rules and sweep order.
   */
  assertCrossPluginUnique(pluginId: string, activePluginIds: Iterable<string>): void {
    assertUniqueAcrossPlugins(this.actions, this.tools, pluginId, activePluginIds);
  }

  clear(pluginId: string): void {
    this.actions.clear(pluginId);
    this.tools.clear(pluginId);
    this.routes.clear(pluginId);
    this.mutationEpoch += 1;
  }

  removePlugin(pluginId: string): void {
    this.actions.removePlugin(pluginId);
    this.tools.removePlugin(pluginId);
    this.routes.removePlugin(pluginId);
    this.mutationEpoch += 1;
  }
}
