/**
 * PluginHost UI registration validation and action binding checks.
 */
import { HelmxError, isPlainObject } from '@helmx/protocol';
import type { UiRegistry } from './ui-registry.js';
import type { CapabilityRegistry } from './capability-registry.js';
import type { PluginState } from './types.js';

/**
 * Validates `composer.completer` action source bindings at definition end and enable commit:
 * - Same-plugin references: the action must be declared with `idempotent: true` (completer queries
 *   fire frequently and must not trigger side-effecting actions); verified at end of definition;
 * - Cross-plugin references: checked at enable commit (`crossPlugin=true`) when the target plugin is
 *   currently enabled; unregistered/disabled targets are allowed to register later and verified at runtime.
 * `idempotent` is a declarative contract (safe to replay on disconnect), not an execution sandbox.
 */
export function assertUiCompleterActionBindings(
  pluginId: string,
  uiRegistry: UiRegistry,
  capabilityRegistry: CapabilityRegistry,
  plugins: Map<string, PluginState>,
  crossPlugin: boolean,
): void {
  for (const u of uiRegistry.getUiByPlugin(pluginId)) {
    if (u.surface !== 'composer.completer') continue;
    const source = (u.spec as { source?: unknown }).source;
    if (!isPlainObject(source) || source['kind'] !== 'action') continue;
    const actionId = source['actionId'];
    if (typeof actionId !== 'string') continue; // invalid shape already rejected at registration
    const actionPluginId = source['actionPluginId'];
    const targetPluginId =
      typeof actionPluginId === 'string' && actionPluginId.length > 0 ? actionPluginId : pluginId;
    const external = targetPluginId !== pluginId;
    // Cross-plugin bindings can be registered later, and are checked again at runtime.
    if (external && (!crossPlugin || !plugins.get(targetPluginId)?.enabled)) continue;
    const binding = capabilityRegistry.getActionBinding(targetPluginId, actionId);
    function invalid(reason: string): never {
      throw new HelmxError('invalid_ui_spec', `Plugin ${pluginId} completion source ${reason}`, 400, {
        pluginId,
        id: String((u.spec as { id?: unknown }).id),
        ...(external ? { targetPluginId } : {}),
        actionId,
      });
    }
    if (binding === undefined) {
      const owner = external ? ` from plugin ${targetPluginId}` : '';
      invalid(`references undeclared action ${actionId}${owner}`);
    }
    const name = external ? `${targetPluginId}.${actionId}` : actionId;
    if (binding.visibility === 'internal') invalid(`action ${name} has visibility 'internal' and cannot be invoked from UI`);
    if (!binding.idempotent) {
      const hint = external ? '' : ' (completion queries must not trigger non-idempotent side effects)';
      invalid(`action ${name} must declare idempotent: true${hint}`);
    }
  }
}
