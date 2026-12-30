import { createHash } from 'node:crypto';
import {
  pickDefinedFields,
  pinAction,
  assertPin,
  type ResourceReceiptSpec,
  RESOURCE_TICKS,
  type ResourceOperation,
  type ResourceInterfaceSpec,
  isPlainObject,
  isBuiltinNamespace,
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
} from '../action-validation.js';

export type ActionInvocationSurface = 'http' | 'run_action' | 'tool' | 'plugin';

export interface ActionCallerIdentity {
  readonly surface: ActionInvocationSurface;
  readonly callerPluginId?: string;
  readonly authKind?: 'user' | 'process';
  readonly callerPrincipal?: string;
  readonly originConversationId?: number;
  readonly additionalOrigins?: readonly number[];
  readonly allowActions?: readonly string[];
  /**
   * Caller-declared intent: `'query'` only ever *narrows* the call — `prepareAction` refuses to run any action
   * whose final execution target is not `readOnly: true` (403 `action_not_read_only`). It never widens
   * visibility/scope/guard checks and is re-verified on the server.
   */
  readonly intent?: 'query';
}

export interface ActionEntry {
  manifest: RegisteredManifest;
  assertCurrent?: ResourceReceiptSpec['assertCurrent'];
  resolve?: NonNullable<PluginActionSpec<unknown, unknown>['resource']>['resolve'];
  tool?: Pick<PluginActionToolSpec, 'description' | 'replay' | 'formatOutput'>;
  sharePresentationMetaWithMcp?: boolean;
  projectPresentationMeta?: PluginActionSpec<unknown, unknown>['projectPresentationMeta'];
  handler: PluginActionSpec<unknown, unknown>['handler'];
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

// The validator and the published fingerprint must see the same data for the whole registration.
function snapshot<T>(value: T): T {
  const freeze = (node: unknown) => {
    if (!node || typeof node !== 'object' || Object.isFrozen(node)) return;
    Object.freeze(node);
    for (const child of Object.values(node)) freeze(child);
  };
  const copy = structuredClone(value);
  freeze(copy);
  return copy;
}

const identifier = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(v);

export class ActionRegistry extends PluginEntryRegistry<ActionEntry> {
  private readonly interfaces = new Map<string, ResourceInterfaceSpec & { owner: string }>();

  private readonly receipts = new Map<string, ResourceReceiptSpec>();

  registerReceipt(pluginId: string, spec: ResourceReceiptSpec): void {
    const pin = spec?.contract;
    if (!pin || pin.pluginId !== pluginId || !identifier(pin.actionId) || !identifier(spec.kind) || typeof spec.resolve !== 'function' ||
        (spec.assertCurrent !== undefined && typeof spec.assertCurrent !== 'function')) {
      throw new HelmxError('invalid_resource', `Invalid receipt locator for ${pluginId}`, 400);
    }
    assertPin(pin, pin);
    const key = `${pluginId}/${pin.fingerprint}`;
    if (this.receipts.has(key)) throw new HelmxError('contract_mismatch', 'Duplicate receipt locator', 409);
    this.receipts.set(key, { contract: { ...pin }, kind: spec.kind, resolve: spec.resolve, assertCurrent: spec.assertCurrent });
  }

  receipt(pluginId: string, fingerprint: string) { return this.receipts.get(`${pluginId}/${fingerprint}`); }

  registerInterface(owner: string, spec: ResourceInterfaceSpec): void {
    if (!spec || !identifier(spec.id) || !Number.isSafeInteger(spec.version) || spec.version < 1 ||
        !isPlainObject(spec.methods) || !Object.keys(spec.methods).length ||
        !Object.entries(spec.methods).every(([method, id]) => identifier(method) && identifier(id)) ||
        !(spec.id.startsWith(`${owner}.`) || (isBuiltinNamespace(owner) && spec.id.startsWith('helmx.')))) {
      throw new HelmxError('invalid_resource_interface', `Invalid interface declaration from ${owner}`, 400);
    }
    const key = `${spec.id}@${spec.version}`;
    if (this.interfaces.has(key)) throw new HelmxError('duplicate_resource_interface', `Interface ${key} already registered`, 409);
    this.interfaces.set(key, { owner, id: spec.id, version: spec.version, methods: { ...spec.methods } });
  }

  override removePlugin(pluginId: string): void {
    for (const [key, spec] of this.interfaces) if (spec.owner === pluginId) this.interfaces.delete(key);
    for (const [key, spec] of this.receipts) if (spec.contract.pluginId === pluginId) this.receipts.delete(key);
    super.removePlugin(pluginId);
  }

  assertInterfaceBindings(pluginId: string, dependencies: readonly string[]): void {
    const declared = new Map<string, Set<string>>();
    const fail = (key: string): never => { throw new HelmxError('contract_mismatch', `Invalid or incomplete ${key} binding in ${pluginId}`, 409); };
    for (const [key, spec] of this.interfaces) {
      if (spec.owner !== pluginId) continue;
      for (const [name, id] of Object.entries(spec.methods)) {
        const method = this.get(pluginId, id)?.manifest.resource?.interface;
        if (!method || method.method !== name || method.id !== spec.id || method.version !== spec.version) fail(key);
      }
    }
    for (const { manifest } of this.entriesOf(pluginId).values()) {
      const binding = manifest.resource;
      const method = binding?.interface;
      if (!method || !binding) continue;
      const key = `${method.id}@${method.version}`;
      const spec = this.interfaces.get(key);
      if (!spec || (spec.owner !== pluginId && !dependencies.includes(spec.owner))) return fail(key);
      const id = Object.hasOwn(spec.methods, method.method) && spec.methods[method.method];
      const canonical = id && this.get(spec.owner, id)?.manifest;
      if (!canonical || manifest.visibility !== 'public' || canonical.visibility !== 'public') return fail(key);
      // Compare wire contracts under the same name. Local action names and resource kinds may differ.
      if (canonical !== manifest && pinAction({ ...manifest, pluginId: spec.owner, id: canonical.id,
        resource: { ...binding, kind: canonical.resource!.kind } }, canonical.contract!.version).fingerprint !== canonical.contract!.fingerprint) fail(key);
      const group = `${key}/${binding.kind}`;
      const methods = declared.get(group) ?? new Set<string>();
      if (methods.has(method.method)) fail(key);
      methods.add(method.method);
      declared.set(group, methods);
    }
    for (const [group, methods] of declared) {
      const spec = this.interfaces.get(group.split('/')[0]!)!;
      if (methods.size !== Object.keys(spec.methods).length) fail(group);
    }
  }

  register<TIn, TOut>(
    pluginId: string,
    spec: PluginActionSpec<TIn, TOut>,
    siblingTools: ReadonlyMap<string, unknown>,
  ): void {
    validateActionBasics(pluginId, spec);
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
    const binding = spec.resource;
    let resource: ResourceOperation | undefined;
    if (binding !== undefined) {
      const method = binding?.interface;
      if (!binding || !identifier(binding.kind) || !RESOURCE_TICKS.includes(binding.tick) || typeof binding.resolve !== 'function' ||
          (binding.assertCurrent !== undefined && typeof binding.assertCurrent !== 'function') ||
          (method !== undefined && (!method || !identifier(method.id) || !identifier(method.method) || !Number.isSafeInteger(method.version) || method.version < 1))) {
        throw new HelmxError('invalid_action_spec', `Invalid resource binding for ${pluginId}.${spec.id}`, 400);
      }
      resource = Object.freeze({ kind: binding.kind, tick: binding.tick, ...(method && { interface: Object.freeze({ id: method.id, version: method.version, method: method.method }) }) });
    }
    if (spec.stable !== undefined && (spec.stable !== true || visibility !== 'public')) {
      throw new HelmxError('invalid_action_spec', 'A stable contract must be a public action', 400);
    }
    const manifest: RegisteredManifest = {
        pluginId, id: spec.id, description: spec.description,
        inputSchema: snapshot(spec.inputSchema), outputSchema: snapshot(spec.outputSchema),
        visibility, exposeAsTool: !!tool,
        ...(toolName !== undefined ? { toolName } : {}),
        ...pickDefinedFields(spec, 'acceptsFiles', 'presentationMetaSchema', 'exposeToPrompt', 'idempotent', 'readOnly'),
        ...(spec.scope && { scope: snapshot(spec.scope) }),
        ...prompt,
        ...(spec.cli ? { cli: jsonClone(spec.cli) } : {}),
        ...(resource && { resource }),
        ...(spec.stable && { stable: true }),
    };
    this.setEntry(pluginId, spec.id, {
      manifest: { ...manifest, contract: pinAction(manifest, spec.contractVersion) },
      resolve: binding?.resolve, assertCurrent: binding?.assertCurrent,
      tool: tool && pickDefinedFields(tool, 'description', 'replay', 'formatOutput'),
      sharePresentationMetaWithMcp: spec.sharePresentationMetaWithMcp,
      projectPresentationMeta: spec.projectPresentationMeta,
      handler: spec.handler,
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
    for (const pluginId of activePluginIds) {
      for (const e of this.entriesOf(pluginId).values()) {
        out.push({ ...e.manifest, ...clonePromptAndScope(e.manifest) });
      }
    }
    return out;
  }

  assertInvocableBy(entry: ActionEntry, caller: ActionCallerIdentity): void {
    const { visibility, pluginId, id: actionId } = entry.manifest;
    if (visibility === 'public') return;
    const fromPlugin = caller.surface === 'plugin';
    const allowed = visibility === 'ui'
      ? caller.surface === 'http' || fromPlugin
      : fromPlugin && typeof caller.callerPluginId === 'string' && caller.callerPluginId.trim().length > 0;
    if (allowed) return;
    const reason = visibility === 'ui' ? `cannot be invoked from ${caller.surface}`
      : 'can only be invoked via ctx.host.invokeAction by a plugin';
    throw new HelmxError('action_visibility_forbidden', `Action ${pluginId}.${actionId} has visibility '${visibility}' and ${reason}`, 403,
      { pluginId, actionId, visibility, surface: caller.surface });
  }
}
