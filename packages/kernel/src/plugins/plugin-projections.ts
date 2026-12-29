import {
  PLUGIN_HOOK_NAMES, compareCodeUnit, isBuiltinNamespace, pickDefinedFields,
  pluginConfigMetadata, pluginConfigProperties, redactJsonValue, resolvePluginConfig,
  type JsonSchema, type PluginConfigCatalogEntry, type PluginDiagnosticError,
  type PluginManifestConfigField, type PluginManifestProjection, type PluginManifestRouteMethod,
  type PluginPackageRecord, type PluginSummary,
} from '@helmx/protocol';
import type { CapabilityRegistry } from './capability-registry.js';
import type { PluginDocRegistry } from './doc-registry.js';
import { isPluginStateActive } from './plugin-host-deps.js';
import type { PluginConfigStore, PluginState } from './types.js';
import type { UiRegistry } from './ui-registry.js';

export function readPluginConfig(state: PluginState, store?: PluginConfigStore): Record<string, unknown> {
  const { configSchema, definition } = state;
  if (!configSchema) return {};
  return resolvePluginConfig(configSchema, store?.get(definition.id, configSchema) ?? {}) as Record<string, unknown>;
}

function buildPublicConfig(state: PluginState, store: PluginConfigStore | undefined): Record<string, unknown> | undefined {
  if (!state.configSchema) return undefined;
  const rawConfig = readPluginConfig(state, store);
  let hasPublic = false;
  const out: Record<string, unknown> = {};
  for (const [k, f] of Object.entries(pluginConfigProperties(state.configSchema) ?? {})) {
    if (pluginConfigMetadata(f)?.secret === true) continue;
    hasPublic = true;
    if (Object.hasOwn(rawConfig, k) && rawConfig[k] !== undefined) out[k] = rawConfig[k];
  }
  return hasPublic ? out : undefined;
}

function cloneDiagnosticValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return Array.from(value, i => i === undefined ? null : cloneDiagnosticValue(i, seen));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = cloneDiagnosticValue(v, seen);
    return out;
  } finally { seen.delete(value); }
}

function projectPluginConfigFields(schema: JsonSchema | null): PluginManifestConfigField[] {
  const fields: PluginManifestConfigField[] = [];
  function visit(group: JsonSchema, prefix: string[]): void {
    for (const [name, field] of Object.entries(pluginConfigProperties(group) ?? {}).sort(([a], [b]) => compareCodeUnit(a, b))) {
      const path = [...prefix, name];
      if (pluginConfigProperties(field)) {
        visit(field, path);
        continue;
      }
      const { title, description, secret, ...metadata } = pluginConfigMetadata(field) ?? {};
      const label = title ?? field['title'] as string | undefined;
      const copy = description ?? field['description'] as string | undefined;
      const enumValues = field['enum'] ?? (field['items'] as JsonSchema | undefined)?.['enum'];
      const required = (group['required'] as string[] | undefined)?.includes(name) ?? false;
      fields.push({
        key: path.map((part) => part.replaceAll('\\', '\\\\').replaceAll('.', '\\.')).join('.'), path,
        type: field['type'] as string, secret: secret === true, required,
        ...(Array.isArray(enumValues) ? { enum: enumValues } : {}),
        ...(typeof field['format'] === 'string' ? { format: field['format'] } : {}),
        ...(label !== undefined ? { label } : {}),
        ...(copy !== undefined ? { description: copy } : {}),
        ...(secret !== true && field['default'] !== undefined ? { default: field['default'] } : {}),
        ...(typeof field['minimum'] === 'number' ? { minimum: field['minimum'] } : {}),
        ...(typeof field['maximum'] === 'number' ? { maximum: field['maximum'] } : {}),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      });
    }
  }
  if (schema) visit(schema, []);
  return fields;
}

export function buildPluginConfigCatalogEntry(state: PluginState, redactText: (text: string) => string): PluginConfigCatalogEntry | undefined {
  const fields = projectPluginConfigFields(state.configSchema);
  if (fields.length === 0) return undefined;
  const raw: PluginConfigCatalogEntry = {
    pluginId: state.definition.id, pluginName: state.definition.name ?? state.definition.id,
    ...(state.definition.icon ? { pluginIcon: state.definition.icon } : {}), enabled: state.enabled, fields,
  };
  return redactJsonValue(raw, redactText) as PluginConfigCatalogEntry;
}

function pluginIdentity(state: PluginState) {
  const active = isPluginStateActive(state);
  return {
    id: state.definition.id, name: state.definition.name ?? state.definition.id,
    ...(state.definition.description !== undefined ? { description: state.definition.description } : {}),
    ...(state.definition.icon ? { icon: state.definition.icon } : {}),
    ...(state.definition.version !== undefined ? { version: state.definition.version } : {}),
    enabled: state.enabled, status: state.lastError ? 'failed' : active ? 'active' : 'disabled',
    ...(state.lastError ? { error: cloneDiagnosticValue(state.lastError) as PluginDiagnosticError } : {}),
    ...(state.humanChannel !== null ? { humanChannel: state.humanChannel } : {}),
  } satisfies Partial<PluginManifestProjection>;
}

export function buildPluginManifestProjection(options: {
  state: PluginState; capabilityRegistry: CapabilityRegistry; uiRegistry: UiRegistry; docRegistry: PluginDocRegistry
  redactText?: (text: string) => string; includeCurrentRegistrations?: boolean;
}): PluginManifestProjection {
  const { state, capabilityRegistry, uiRegistry, docRegistry, redactText } = options;
  const identity = pluginIdentity(state);
  const pluginId = identity.id, active = identity.status === 'active';
  const inc = options.includeCurrentRegistrations === true || active;
  const hashes = active ? uiRegistry.getClientHashes(pluginId) : undefined;
  const raw: PluginManifestProjection = {
    ...identity,
    dependencies: [...state.dependencies].sort(compareCodeUnit),
    hooks: inc ? PLUGIN_HOOK_NAMES.filter((h) => state.hooks.has(h)) : [],
    actions: inc ? capabilityRegistry.listActions([pluginId]).sort((a, b) => compareCodeUnit(a.id, b.id)) : [],
    tools: inc ? capabilityRegistry.listTools([pluginId]).map((s) => ({
      name: s.name, description: s.description, inputSchema: s.inputSchema, sourceKind: s.sourceKind,
      ...pickDefinedFields(s, 'structuredOutputSchema', 'presentationMetaSchema', 'replay', 'scope', 'promptSnippet', 'promptGuidelines', 'qualifiedId'),
    })).sort((a, b) => compareCodeUnit(a.name, b.name)) : [],
    ui: inc ? uiRegistry.getUiByPlugin(pluginId).map((c) => {
      const spec = c.spec as Record<string, unknown>;
      return { surface: c.surface, id: String(spec['id']), spec };
    }).sort((a, b) => compareCodeUnit(a.surface, b.surface) || compareCodeUnit(a.id, b.id)) : [],
    routes: inc ? capabilityRegistry.listRoutes([pluginId]).map((r) => ({ method: r.method as PluginManifestRouteMethod, path: r.path, public: r.public === true })).sort((a, b) => compareCodeUnit(a.path, b.path) || compareCodeUnit(a.method, b.method)) : [],
    docs: inc ? docRegistry.listPublicDocDescriptors(pluginId) : [],
    configFields: projectPluginConfigFields(state.configSchema),
    providers: inc ? state.providers.map((e) => ({ id: e.provider.id, name: e.provider.name })).sort((a, b) => compareCodeUnit(a.id, b.id)) : [],
    services: inc ? state.services.map((s) => s.id).sort(compareCodeUnit) : [],
    clientModules: inc ? uiRegistry.getDeclaredClientModules(pluginId).map((m) => ({ module: m, ...(hashes?.[m] !== undefined ? { contentHash: hashes[m] } : {}) })).sort((a, b) => compareCodeUnit(a.module, b.module)) : [],
  };
  return redactJsonValue(raw, redactText ?? (text => text)) as PluginManifestProjection;
}

export function buildPluginSummary(
  state: PluginState, capabilityRegistry: CapabilityRegistry, uiRegistry: UiRegistry,
  store: PluginConfigStore | undefined, redactText: (text: string) => string,
  managedRecordOf?: (pluginId: string) => PluginPackageRecord | undefined,
): PluginSummary {
  const identity = pluginIdentity(state);
  const { id, enabled, status, ...display } = identity;
  const active = status === 'active';
  const clientHashes = active ? uiRegistry.getClientHashes(id) : undefined;
  const publicConfig = buildPublicConfig(state, store);
  const record = managedRecordOf?.(id);
  // Registry keys and client hashes are used for lookups and must survive text redaction unchanged.
  const summary: PluginSummary = {
    ...redactJsonValue(display, redactText) as typeof display,
    id, enabled, status,
    ...(state.required ? { required: true } : {}),
    ...(state.definition.protectsContent ? { protectsContent: true } : {}),
    ...(state.dependencies.length > 0 ? { dependencies: [...state.dependencies] } : {}),
    hooks: active ? [...state.hooks] : [],
    actions: active ? capabilityRegistry.getActionIds(id) : [],
    tools: active ? capabilityRegistry.getToolNames(id) : [],
    ...(clientHashes !== undefined ? { clientHashes } : {}),
    ...(publicConfig !== undefined ? { publicConfig: redactJsonValue(publicConfig, redactText) as Record<string, unknown> } : {}),
  };
  if (record && !isBuiltinNamespace(id)) {
    summary.managed = { source: record.source, installId: record.id, installedVersion: record.version, installedAt: record.updatedAt };
  }
  return summary;
}
