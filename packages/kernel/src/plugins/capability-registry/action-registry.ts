import { createHash } from 'node:crypto';
import {
  HelmxError,
  stripBuiltinNamespace,
  type ActionManifest,
  type ConversationScope,
  type JsonSchema,
  type PluginActionContext,
  type PluginActionSpec,
  type PluginActionVisibility,
  type PluginToolTextBlock,
} from '@helmx/protocol';
import { assertSchemaCompilable } from '../schema.js';
import { jsonClone } from '../shared.js';
import {
  assertNoIntraPluginActionConflicts,
  cloneScope,
  parseExposeAsToolSpec,
  resolveActionCliCommand,
  validateActionBasics,
  validateActionCliConfig,
  validateActionVisibilityAndMeta,
  validateCoreNamespaceAction,
  type RegistrableActionSpec,
} from '../action-validation.js';

export type ActionInvocationSurface = 'http' | 'run_action' | 'tool' | 'plugin' | 'delegate';
export type { RegistrableActionSpec } from '../action-validation.js';

export interface ActionCallerIdentity {
  readonly surface: ActionInvocationSurface;
  readonly callerPluginId?: string;
  readonly authKind?: 'user' | 'process';
  readonly callerPrincipal?: string;
  /**
   * Caller-declared intent: `'query'` only ever *narrows* the call — `prepareAction` refuses to run any action
   * whose final execution target is not `readOnly: true` (403 `action_not_read_only`). It never widens
   * visibility/scope/guard checks and is re-verified on the server for every hop (including delegates).
   */
  readonly intent?: 'query';
}

export interface ActionDelegate {
  readonly pluginId: string;
  readonly actionId: string;
}

export interface ActionEntry {
  pluginId: string;
  id: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  visibility: PluginActionVisibility;
  cli?: PluginActionSpec<unknown, unknown>['cli'];
  exposeAsTool: boolean;
  toolDescription?: string;
  toolReplay?: 'safe' | 'unsafe';
  formatOutput?: (input: never, output: never) => string | PluginToolTextBlock[];
  presentationMetaSchema?: JsonSchema;
  projectPresentationMeta?: (input: never, output: never) => Record<string, unknown> | undefined;
  exposeToPrompt?: boolean;
  idempotent?: boolean;
  readOnly?: boolean;
  promptSnippet?: string;
  promptGuidelines?: string[];
  toolAlias: string;
  scope?: ConversationScope;
  handler?: (input: never, context: PluginActionContext) => unknown;
  delegate?: ActionDelegate;
}

const EMPTY_ENTRIES: ReadonlyMap<never, never> = new Map<never, never>();

export class PluginEntryRegistry<E> {
  private readonly byPlugin = new Map<string, Map<string, E>>();
  entry(pluginId: string, key: string): E | undefined { return this.byPlugin.get(pluginId)?.get(key); }
  entriesOf(pluginId: string): ReadonlyMap<string, E> { return this.byPlugin.get(pluginId) ?? EMPTY_ENTRIES; }
  pluginIds(): Iterable<string> { return this.byPlugin.keys(); }
  protected setEntry(pluginId: string, key: string, value: E): void {
    let m = this.byPlugin.get(pluginId);
    if (!m) { m = new Map(); this.byPlugin.set(pluginId, m); }
    m.set(key, value);
  }
  clear(pluginId: string): void { this.byPlugin.get(pluginId)?.clear(); }
  removePlugin(pluginId: string): void { this.byPlugin.delete(pluginId); }
}

export function actionToolAlias(pluginId: string, actionId: string): string {
  const semantic = `${stripBuiltinNamespace(pluginId)}.${actionId}`
    .replace(/[^A-Za-z0-9_-]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
  const hash = createHash('sha1').update(`${pluginId}.${actionId}`).digest('hex').slice(0, 8);
  return `${semantic}_${hash}`;
}

export function parseQualifiedActionId(qualified: string): { pluginId: string; actionId: string } {
  const dot = qualified.indexOf('.');
  if (dot <= 0 || dot >= qualified.length - 1) {
    throw new HelmxError('invalid_action_id', `Invalid qualified action id: ${qualified} (expected pluginId.actionId)`, 400, { qualified });
  }
  return { pluginId: qualified.slice(0, dot), actionId: qualified.slice(dot + 1) };
}

export class ActionRegistry extends PluginEntryRegistry<ActionEntry> {
  register<TIn, TOut>(
    pluginId: string,
    spec: RegistrableActionSpec<TIn, TOut>,
    siblingTools: ReadonlyMap<string, unknown>,
    delegate?: ActionDelegate,
  ): void {
    validateActionBasics(pluginId, spec, delegate);
    validateActionCliConfig(pluginId, spec);
    const tool = parseExposeAsToolSpec(pluginId, spec);
    const { visibility, prompt } = validateActionVisibilityAndMeta(pluginId, spec, tool.enabled);
    validateCoreNamespaceAction(pluginId, spec, visibility, tool.enabled);
    if (this.entry(pluginId, spec.id) !== undefined) {
      throw new HelmxError('duplicate_action', `Plugin ${pluginId} declared duplicate action ${spec.id}`, 409);
    }
    const toolName = tool.explicitToolName ?? actionToolAlias(pluginId, spec.id);
    const cliCommand = resolveActionCliCommand(pluginId, spec.id, visibility, spec.cli);
    assertNoIntraPluginActionConflicts({
      pluginId, actionId: spec.id, exposeAsToolEnabled: tool.enabled, resolvedToolName: toolName, cliCommand,
      existingTools: siblingTools, existingActions: this.entriesOf(pluginId),
    });
    assertSchemaCompilable(spec.inputSchema);
    assertSchemaCompilable(spec.outputSchema);
    if (spec.presentationMetaSchema !== undefined) assertSchemaCompilable(spec.presentationMetaSchema);

    this.setEntry(pluginId, spec.id, {
      pluginId, id: spec.id, description: spec.description,
      inputSchema: spec.inputSchema, outputSchema: spec.outputSchema,
      visibility, cli: spec.cli !== undefined ? jsonClone(spec.cli) : undefined,
      exposeAsTool: tool.enabled, toolAlias: toolName,
      ...(tool.toolDescription !== undefined ? { toolDescription: tool.toolDescription } : {}),
      ...(tool.toolReplay !== undefined ? { toolReplay: tool.toolReplay } : {}),
      ...(tool.formatOutput !== undefined ? { formatOutput: tool.formatOutput } : {}),
      ...(spec.presentationMetaSchema !== undefined ? { presentationMetaSchema: spec.presentationMetaSchema } : {}),
      ...(spec.projectPresentationMeta !== undefined
        ? { projectPresentationMeta: spec.projectPresentationMeta as (input: never, output: never) => Record<string, unknown> | undefined }
        : {}),
      ...(spec.exposeToPrompt !== undefined ? { exposeToPrompt: spec.exposeToPrompt } : {}),
      ...(spec.idempotent !== undefined ? { idempotent: spec.idempotent } : {}),
      ...(spec.readOnly !== undefined ? { readOnly: spec.readOnly } : {}),
      ...(prompt.promptSnippet !== undefined ? { promptSnippet: prompt.promptSnippet } : {}),
      ...(prompt.promptGuidelines !== undefined ? { promptGuidelines: prompt.promptGuidelines } : {}),
      ...(spec.scope !== undefined ? { scope: spec.scope } : {}),
      ...(spec.handler !== undefined
        ? { handler: spec.handler as (input: never, context: PluginActionContext) => unknown }
        : { delegate: delegate as ActionDelegate }),
    });
  }

  get(pluginId: string, actionId: string): ActionEntry | undefined { return this.entry(pluginId, actionId); }
  getActionIds(pluginId: string): string[] { return [...this.entriesOf(pluginId).keys()]; }
  toolAliases(pluginId: string): string[] {
    return [...this.entriesOf(pluginId).values()].filter((a) => a.exposeAsTool).map((a) => a.toolAlias);
  }
  getActionBinding(pluginId: string, actionId: string): { idempotent: boolean; readOnly: boolean; visibility: PluginActionVisibility } | undefined {
    const entry = this.entry(pluginId, actionId);
    return entry ? { idempotent: entry.idempotent === true, readOnly: entry.readOnly === true, visibility: entry.visibility } : undefined;
  }

  listManifests(activePluginIds: Iterable<string>): ActionManifest[] {
    const out: ActionManifest[] = [];
    const active = activePluginIds instanceof Set ? activePluginIds : new Set(activePluginIds);
    for (const pluginId of active) {
      for (const e of this.entriesOf(pluginId).values()) {
        if (e.delegate !== undefined && !active.has(e.delegate.pluginId)) continue;
        const m: ActionManifest = {
          pluginId: e.pluginId, id: e.id, description: e.description,
          inputSchema: e.inputSchema, outputSchema: e.outputSchema,
          visibility: e.visibility, exposeAsTool: e.exposeAsTool,
          ...(e.exposeAsTool ? { toolName: e.toolAlias } : {}),
          ...(e.presentationMetaSchema !== undefined ? { presentationMetaSchema: e.presentationMetaSchema } : {}),
          ...(e.exposeToPrompt !== undefined ? { exposeToPrompt: e.exposeToPrompt } : {}),
          ...(e.scope !== undefined ? { scope: cloneScope(e.scope) } : {}),
          ...(e.idempotent !== undefined ? { idempotent: e.idempotent } : {}),
          ...(e.readOnly !== undefined ? { readOnly: e.readOnly } : {}),
          ...(e.promptSnippet !== undefined ? { promptSnippet: e.promptSnippet } : {}),
          ...(e.promptGuidelines !== undefined ? { promptGuidelines: [...e.promptGuidelines] } : {}),
        };
        if (e.cli) m.cli = e.cli;
        out.push(m);
      }
    }
    return out;
  }

  assertInvocableBy(entry: ActionEntry, caller: ActionCallerIdentity): void {
    const { visibility } = entry;
    if (visibility === 'public') return;
    const isPluginHop = caller.surface === 'plugin' || caller.surface === 'delegate';
    if (visibility === 'ui') {
      if (caller.surface === 'http' || isPluginHop) return;
      throw new HelmxError(
        'action_visibility_forbidden',
        `Action ${entry.pluginId}.${entry.id} has visibility 'ui' and cannot be invoked from ${caller.surface}`,
        403,
        { pluginId: entry.pluginId, actionId: entry.id, visibility, surface: caller.surface },
      );
    }
    if (isPluginHop && typeof caller.callerPluginId === 'string' && caller.callerPluginId.trim().length > 0) return;
    throw new HelmxError(
      'action_visibility_forbidden',
      `Action ${entry.pluginId}.${entry.id} has visibility 'internal' and can only be invoked via ctx.host.invokeAction by a plugin (or a delegating core action)`,
      403,
      { pluginId: entry.pluginId, actionId: entry.id, visibility, surface: caller.surface },
    );
  }
}
