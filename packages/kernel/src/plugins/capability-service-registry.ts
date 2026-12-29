/**
 * capability-service-registry.ts: typed plugin-to-plugin (and plugin-to-kernel) capability registry
 * backing `ctx.provide(capabilityId, impl)` and `ctx.consume(capabilityId)`.
 *
 * Responsibilities:
 * - Validate `capabilityId` format at registration and consumption boundaries;
 * - Track capability implementations by unique registration object so manual release is idempotent
 *   and disable/stop/rollback automatically releases all capabilities owned by a plugin;
 * - Filter consumed views strictly to active (enabled, idle, error-free) plugins;
 * - Provide read-only change subscription (`onCapabilityChanged`) so kernel subsystems (e.g.
 *   `ModelRegistry` consuming `'helmx.model-tiers'`) react without bespoke per-plugin host ports.
 */
import { CONVERSATION_INITIALIZER_CAPABILITY_ID, HelmxError, type ConversationInitializerCapability, type ProvidedCapability } from '@helmx/protocol';
import { idempotentRelease } from './shared.js';

/** Valid capability identifier format: lowercase alphanumeric start, up to 64 chars (`a-z`, `0-9`, `.`, `_`, `-`). */
export const CAPABILITY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function subscribe<T>(index: Map<string, Set<T>>, id: string, entry: T): () => boolean {
  const bucket = index.get(id) ?? new Set<T>();
  index.set(id, bucket);
  bucket.add(entry);
  return () => {
    if (!bucket.delete(entry)) return false;
    if (!bucket.size && index.get(id) === bucket) index.delete(id);
    return true;
  };
}

function assertValidCapabilityId(capabilityId: string, pluginId?: string): void {
  if (typeof capabilityId !== 'string' || !CAPABILITY_ID_PATTERN.test(capabilityId)) {
    throw new HelmxError(
      'invalid_capability_id',
      `Invalid capability ID ${JSON.stringify(capabilityId)} (must match ${CAPABILITY_ID_PATTERN.source})`,
      400,
      { capabilityId: String(capabilityId), ...(pluginId !== undefined ? { pluginId } : {}) },
    );
  }
}

export class CapabilityServiceRegistry {
  private readonly entriesByCapability = new Map<string, Set<ProvidedCapability<unknown>>>();
  private readonly listenersByCapability = new Map<string, Set<() => void>>();

  /**
   * Registers a capability implementation owned by `pluginId`.
   * Returns an idempotent remover that returns `true` iff this entry was actually removed.
   */
  provide<T>(pluginId: string, capabilityId: string, impl: T): () => boolean {
    assertValidCapabilityId(capabilityId, pluginId);
    if (impl === undefined || impl === null) {
      throw new HelmxError(
        'invalid_capability_impl',
        `Plugin ${pluginId} capability '${capabilityId}' implementation must be a non-null value`,
        400,
        { pluginId, capabilityId },
      );
    }
    if (capabilityId === CONVERSATION_INITIALIZER_CAPABILITY_ID && this.entriesByCapability.has(capabilityId)) {
      throw new HelmxError('duplicate_conversation_initializer', `Conversation initialization already has an owner. Cannot register ${pluginId}.`, 409, { pluginId });
    }
    return subscribe(this.entriesByCapability, capabilityId, Object.freeze({ pluginId, impl }));
  }

  conversationInitializer() {
    return this.entriesByCapability.get(CONVERSATION_INITIALIZER_CAPABILITY_ID)?.values().next().value as
      ProvidedCapability<ConversationInitializerCapability> | undefined;
  }

  // Summary projection visits every conversation. Avoid materializing the full active plugin set per row.
  some<T>(capabilityId: string, test: (entry: ProvidedCapability<T>) => boolean): boolean {
    const bucket = this.entriesByCapability.get(capabilityId);
    if (bucket) for (const entry of bucket) if (test(entry as ProvidedCapability<T>)) return true;
    return false;
  }

  /**
   * Returns a read-only snapshot of active implementations registered under `capabilityId`.
   */
  consume<T>(capabilityId: string, activePluginIds: ReadonlySet<string>): ReadonlyArray<ProvidedCapability<T>> {
    assertValidCapabilityId(capabilityId);
    const bucket = this.entriesByCapability.get(capabilityId);
    const out: ProvidedCapability<T>[] = [];
    for (const entry of bucket ?? []) {
      if (!activePluginIds.has(entry.pluginId)) continue;
      out.push(Object.freeze({ pluginId: entry.pluginId, impl: entry.impl as T }));
    }
    return Object.freeze(out);
  }

  /** Lists distinct capability IDs currently registered by `pluginId`. */
  getProvidedCapabilityIds(pluginId: string): string[] {
    const ids: string[] = [];
    for (const [id, bucket] of this.entriesByCapability) {
      for (const entry of bucket) {
        if (entry.pluginId !== pluginId) continue;
        ids.push(id);
        break;
      }
    }
    return ids;
  }

  /** Removes all capability registrations owned by `pluginId`; returns affected capability IDs. */
  removePlugin(pluginId: string): string[] {
    const affected: string[] = [];
    for (const [id, bucket] of this.entriesByCapability) {
      const before = bucket.size;
      for (const entry of bucket) if (entry.pluginId === pluginId) bucket.delete(entry);
      if (bucket.size !== before) affected.push(id);
      if (!bucket.size) this.entriesByCapability.delete(id);
    }
    return affected;
  }

  /** Subscribes to active-provider changes for `capabilityId`; returns an idempotent unsubscribe handle. */
  onCapabilityChanged(capabilityId: string, listener: () => void): () => void {
    assertValidCapabilityId(capabilityId);
    if (typeof listener !== 'function') {
      throw new HelmxError(
        'invalid_capability_listener',
        `Capability '${capabilityId}' change listener must be a function`,
        400,
        { capabilityId },
      );
    }
    return idempotentRelease(subscribe(this.listenersByCapability, capabilityId, listener));
  }

  /** Notifies registered listeners for each affected capability ID (isolates listener exceptions). */
  notifyChanged(capabilityIds: Iterable<string>): void {
    for (const id of new Set(capabilityIds)) {
      for (const listener of [...(this.listenersByCapability.get(id) ?? [])]) {
        try {
          listener();
        } catch {
          // Never allow one observer failure to break plugin lifecycle transitions.
        }
      }
    }
  }
}
