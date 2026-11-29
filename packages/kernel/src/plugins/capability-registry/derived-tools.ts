/**
 * Unified capability descriptor: every model-facing capability of the active plugins — a `ctx.tool`
 * registration or an `exposeAsTool` action — has exactly one projection into a `CapabilityDescriptor`
 * (`toolDescriptor` / `actionDescriptor`). That descriptor is the only internal contract downstream
 * consumers see: listing (`CapabilityRegistry.listTools`), execution (`executeTool` validates against the
 * very descriptor it advertised), SDK installation (`RuntimeToolRegistry.installPluginTools`), and outbound
 * schema resolution (`HookBridge`) all read it instead of re-copying registry entry fields.
 * Pure functions over both sub-registries; caching of the unscoped list stays with the facade.
 */
import {
  HelmxError,
  matchesConversationScope,
  type ConversationScope,
  type ConversationSummary,
  type JsonSchema,
  type PluginToolTextBlock,
} from '@helmx/protocol';
import { cloneScope } from '../action-validation.js';
import type { ActionEntry, ActionRegistry } from './action-registry.js';
import type { ToolEntry, ToolRegistry } from './tool-registry.js';

export interface CapabilityDescriptor {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** Structured output schema (forwarded from `ctx.tool.structuredOutputSchema` or `exposeAsTool` action's `outputSchema`). */
  structuredOutputSchema?: JsonSchema;
  /** Bounded UI presentation metadata schema (forwarded from `ctx.tool` or `exposeAsTool` action). */
  presentationMetaSchema?: JsonSchema;
  /** Pure projection function forwarded for `exposeAsTool` actions when declared (never serialized). */
  projectPresentationMeta?: (input: unknown, output: unknown) => Record<string, unknown> | undefined;
  /** Pure model-facing output formatter forwarded for `exposeAsTool` actions when declared (never serialized). */
  formatOutput?: (input: unknown, output: unknown) => string | PluginToolTextBlock[];
  /** Cross-restart tool replay safety (forwarded from `ctx.tool` or `exposeAsTool` action; defaults to 'unsafe'). */
  replay?: 'safe' | 'unsafe';
  /** Conversation scope visibility constraint (forwarded when declared). */
  scope?: ConversationScope;
  /** Full tool usage guidance paragraph (projected only for active tools). */
  promptSnippet?: string;
  /** Concise single-line guidelines (aggregated into shared `prompt.tools.guidelines`). */
  promptGuidelines?: string[];
  sourcePluginId: string;
  sourceKind: 'action' | 'tool';
  /** Fully-qualified `pluginId.actionId` when `sourceKind === 'action'` (execution re-enters `invokeAction`). */
  qualifiedId?: string;
}

/** Declared outbound result schemas of a descriptor; the SDK install and the `afterTool` guard read the same pair. */
export interface CapabilitySchemas {
  readonly structuredOutputSchema?: JsonSchema;
  readonly presentationMetaSchema?: JsonSchema;
}

/** The single `ctx.tool` -> descriptor projection shared by listing, execution, and SDK installation. */
export function toolDescriptor(pluginId: string, { spec }: ToolEntry): CapabilityDescriptor {
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    ...(spec.structuredOutputSchema !== undefined
      ? { structuredOutputSchema: spec.structuredOutputSchema }
      : {}),
    ...(spec.presentationMetaSchema !== undefined
      ? { presentationMetaSchema: spec.presentationMetaSchema }
      : {}),
    ...(spec.replay !== undefined ? { replay: spec.replay } : {}),
    ...(spec.scope !== undefined ? { scope: cloneScope(spec.scope) } : {}),
    ...(spec.promptSnippet !== undefined ? { promptSnippet: spec.promptSnippet } : {}),
    ...(spec.promptGuidelines !== undefined
      ? { promptGuidelines: [...spec.promptGuidelines] }
      : {}),
    sourcePluginId: pluginId,
    sourceKind: 'tool',
  };
}

/** The single `exposeAsTool` action -> descriptor projection shared by listing, execution, and SDK installation. */
export function actionDescriptor(pluginId: string, action: ActionEntry): CapabilityDescriptor {
  return {
    name: action.toolAlias,
    description: action.toolDescription ?? action.description,
    inputSchema: action.inputSchema,
    structuredOutputSchema: action.outputSchema,
    ...(action.presentationMetaSchema !== undefined
      ? { presentationMetaSchema: action.presentationMetaSchema }
      : {}),
    ...(action.projectPresentationMeta !== undefined
      ? {
          projectPresentationMeta: action.projectPresentationMeta as (
            input: unknown,
            output: unknown,
          ) => Record<string, unknown> | undefined,
        }
      : {}),
    ...(action.formatOutput !== undefined
      ? {
          formatOutput: action.formatOutput as (
            input: unknown,
            output: unknown,
          ) => string | PluginToolTextBlock[],
        }
      : {}),
    ...(action.toolReplay !== undefined ? { replay: action.toolReplay } : {}),
    ...(action.scope !== undefined ? { scope: cloneScope(action.scope) } : {}),
    ...(action.promptSnippet !== undefined ? { promptSnippet: action.promptSnippet } : {}),
    ...(action.promptGuidelines !== undefined
      ? { promptGuidelines: [...action.promptGuidelines] }
      : {}),
    sourcePluginId: pluginId,
    sourceKind: 'action',
    qualifiedId: `${pluginId}.${action.id}`,
  };
}

/** Outbound schemas a descriptor declares, with undeclared ones omitted (never `undefined`-valued keys). */
export function descriptorSchemas(
  descriptor: Pick<CapabilityDescriptor, 'structuredOutputSchema' | 'presentationMetaSchema'>,
): CapabilitySchemas {
  return {
    ...(descriptor.structuredOutputSchema !== undefined
      ? { structuredOutputSchema: descriptor.structuredOutputSchema }
      : {}),
    ...(descriptor.presentationMetaSchema !== undefined
      ? { presentationMetaSchema: descriptor.presentationMetaSchema }
      : {}),
  };
}

/** Scope-filtered unified tool list for `activePluginIds`; pass `conversation` to apply `ConversationScope`. */
export function deriveCapabilityDescriptors(
  tools: ToolRegistry,
  actions: ActionRegistry,
  activePluginIds: readonly string[],
  conversation: ConversationSummary | undefined,
): CapabilityDescriptor[] {
  const out: CapabilityDescriptor[] = [];
  for (const pluginId of activePluginIds) {
    for (const tool of tools.entriesOf(pluginId).values()) {
      if (conversation !== undefined && !matchesConversationScope(tool.spec.scope, conversation)) continue;
      out.push(toolDescriptor(pluginId, tool));
    }
    for (const action of actions.entriesOf(pluginId).values()) {
      if (!action.exposeAsTool) continue;
      if (conversation !== undefined && !matchesConversationScope(action.scope, conversation)) continue;
      out.push(actionDescriptor(pluginId, action));
    }
  }
  return out;
}

/** Provider-safe names must be globally unique; a duplicate here is a host defect (uniqueness is enforced at enable time). */
export function assertDescriptorNamesUnique(descriptors: ReadonlyArray<CapabilityDescriptor>): void {
  const seenNames = new Set<string>();
  const duplicateNames = new Set<string>();
  for (const descriptor of descriptors) {
    if (seenNames.has(descriptor.name)) duplicateNames.add(descriptor.name);
    else seenNames.add(descriptor.name);
  }
  if (duplicateNames.size > 0) {
    const duplicates = [...duplicateNames];
    throw new HelmxError(
      'duplicate_tool_name',
      `Plugin tool name conflict (provider-safe names must be unique): ${duplicates.join(', ')}`,
      500,
      { duplicates },
    );
  }
}

/** Defensive copy so callers cannot mutate the cached unscoped list through shared `scope` / `promptGuidelines` references. */
export function cloneDescriptorList(list: ReadonlyArray<CapabilityDescriptor>): CapabilityDescriptor[] {
  return list.map((descriptor) => ({
    ...descriptor,
    ...(descriptor.scope !== undefined ? { scope: cloneScope(descriptor.scope) } : {}),
    ...(descriptor.promptGuidelines !== undefined
      ? { promptGuidelines: [...descriptor.promptGuidelines] }
      : {}),
  }));
}
