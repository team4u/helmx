import { createHash } from 'node:crypto';
import {
  pickDefinedFields,
  HelmxError,
  stripBuiltinNamespace,
  type ActionManifest,
  type PluginActionSpec,
  type PluginActionToolSpec,
} from '@helmx/protocol';
import { assertSchemaCompilable } from '../schema.js';
import { jsonClone } from '../shared.js';
import {
  assertCliAvailable,
  assertToolAvailable,
  clonePromptAndScope,
  parseExposeAsToolSpec,
  resolveActionCliCommand,
  validateActionBasics,
  validateActionCliConfig,
  validateActionVisibilityAndMeta,
  validateCoreNamespaceAction,
  type RegisteredManifest,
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
  manifest: RegisteredManifest;
  tool?: Pick<PluginActionToolSpec, 'description' | 'replay' | 'formatOutput'>;
  projectPresentationMeta?: PluginActionSpec<unknown, unknown>['projectPresentationMeta'];
  handler?: PluginActionSpec<unknown, unknown>['handler'];
  delegate?: ActionDelegate;
}

const EMPTY_ENTRIES: ReadonlyMap<never, never> = new Map<never, never>();

export class PluginEntryRegistry<E> {
  private readonly byPlugin = new Map<string, Map<string, E>>();
  get(pluginId: string, key: string): E | undefined { return this.byPlugin.get(pluginId)?.get(key); }
  entriesOf(pluginId: string): ReadonlyMap<string, E> { return this.byPlugin.get(pluginId) ?? EMPTY_ENTRIES; }
  pluginIds(): Iterable<string> { return this.byPlugin.keys(); }
  protected setEntry(pluginId: string, key: string, value: E): void {
    let m = this.byPlugin.get(pluginId);
    if (!m) { m = new Map(); this.byPlugin.set(pluginId, m); }
    m.set(key, value);
  }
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
    const { visibility, prompt } = validateActionVisibilityAndMeta(pluginId, spec, tool !== undefined);
    validateCoreNamespaceAction(pluginId, spec, visibility, tool !== undefined);
    if (this.get(pluginId, spec.id) !== undefined) {
      throw new HelmxError('duplicate_action', `Plugin ${pluginId} declared duplicate action ${spec.id}`, 409);
    }
    const toolName = tool && (tool.name ?? actionToolAlias(pluginId, spec.id));
    const cliCommand = resolveActionCliCommand(pluginId, spec.id, visibility, spec.cli);
    if (toolName !== undefined) this.assertToolAvailable(pluginId, toolName, siblingTools, spec.id);
    if (cliCommand) assertCliAvailable(pluginId, spec.id, cliCommand, this.entriesOf(pluginId).values());
    assertSchemaCompilable(spec.inputSchema);
    assertSchemaCompilable(spec.outputSchema);
    if (spec.presentationMetaSchema !== undefined) assertSchemaCompilable(spec.presentationMetaSchema);
    // Only the manifest crosses the catalog boundary. Handlers and presentation callbacks stay private.
    this.setEntry(pluginId, spec.id, {
      manifest: {
        pluginId, id: spec.id, description: spec.description,
        inputSchema: spec.inputSchema, outputSchema: spec.outputSchema,
        visibility, exposeAsTool: !!tool,
        ...(toolName !== undefined ? { toolName } : {}),
        ...pickDefinedFields(spec, 'acceptsFiles', 'presentationMetaSchema', 'exposeToPrompt', 'idempotent', 'readOnly', 'scope'),
        ...prompt,
        ...(spec.cli ? { cli: jsonClone(spec.cli) } : {}),
      },
      tool: tool && pickDefinedFields(tool, 'description', 'replay', 'formatOutput'),
      projectPresentationMeta: spec.projectPresentationMeta,
      ...(spec.handler !== undefined ? { handler: spec.handler } : { delegate }),
    });
  }

  exposedTool(pluginId: string, name: string): ActionEntry | undefined {
    for (const entry of this.entriesOf(pluginId).values()) if (entry.manifest.toolName === name) return entry;
    return undefined;
  }

  assertToolAvailable(pluginId: string, name: string, tools: ReadonlyMap<string, unknown>, actionId?: string): void {
    const alias = this.exposedTool(pluginId, name);
    const owner = tools.has(name) ? { pluginId } : alias && { pluginId, actionId: alias.manifest.id };
    assertToolAvailable(pluginId, name, actionId, owner);
  }

  listManifests(activePluginIds: Iterable<string>): ActionManifest[] {
    const out: ActionManifest[] = [];
    const active = activePluginIds instanceof Set ? activePluginIds : new Set(activePluginIds);
    for (const pluginId of active) {
      for (const e of this.entriesOf(pluginId).values()) {
        if (e.delegate !== undefined && !active.has(e.delegate.pluginId)) continue;
        out.push({ ...e.manifest, ...clonePromptAndScope(e.manifest) });
      }
    }
    return out;
  }

  assertInvocableBy(entry: ActionEntry, caller: ActionCallerIdentity): void {
    const { visibility, pluginId, id: actionId } = entry.manifest;
    if (visibility === 'public') return;
    const isPluginHop = caller.surface === 'plugin' || caller.surface === 'delegate';
    const allowed = visibility === 'ui'
      ? caller.surface === 'http' || isPluginHop
      : isPluginHop && typeof caller.callerPluginId === 'string' && caller.callerPluginId.trim().length > 0;
    if (allowed) return;
    const reason = visibility === 'ui' ? `cannot be invoked from ${caller.surface}`
      : 'can only be invoked via ctx.host.invokeAction by a plugin (or a delegating core action)';
    throw new HelmxError('action_visibility_forbidden', `Action ${pluginId}.${actionId} has visibility '${visibility}' and ${reason}`, 403,
      { pluginId, actionId, visibility, surface: caller.surface });
  }
}
