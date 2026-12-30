/**
 * Shared utilities and validation helpers for the plugin host.
 */
import { errorMessageOf, HelmxError, isPlainObject, redactJsonValue } from '@helmx/protocol';

/**
 * JSON-safe deep clone reusing `redact.ts` structural validation (rejects cycles, `undefined`,
 * non-plain objects, `NaN`, and sparse arrays) instead of silently dropping values with `JSON.stringify`.
 */
export function jsonClone<T>(value: T): T {
  return redactJsonValue(value, (s) => s) as T;
}

/** A declaration can be reused by another host. Freeze only our own copy. */
export function registrationSnapshot<T>(value: T, clone: (value: T) => T = structuredClone): T {
  const freeze = (node: unknown) => {
    if (!node || typeof node !== 'object' || Object.isFrozen(node)) return;
    Object.freeze(node);
    for (const child of Object.values(node)) freeze(child);
  };
  const copy = clone(value);
  freeze(copy);
  return copy;
}

/** Validates generic plugin resource identifiers (`[A-Za-z0-9._-]+`). */
export function assertValidId(kind: string, id: string): void {
  if (typeof id !== 'string' || id.length === 0 || !/^[A-Za-z0-9._-]+$/.test(id)) {
    throw new HelmxError('invalid_identifier', `Invalid plugin ${kind} identifier: ${String(id)}`, 400);
  }
}

/**
 * Validates `ConversationScope` at registration time: only plain objects with allowed keys
 * (`conversationIds` / `tags` / `profileIds` / `modelProviders` / `ownedBy` / `topLevelOnly`).
 * Invalid scopes fail explicitly instead of silently acting as wildcards.
 */
export function assertConversationScope(pluginId: string, what: string, scope: unknown): void {
  if (scope === undefined) return;
  function invalid(suffix: string, details?: Record<string, unknown>): never {
    throw new HelmxError('invalid_plugin_scope', `${what} scope${suffix}`, 400, { pluginId, ...details });
  }
  if (!isPlainObject(scope)) invalid(' must be a plain object (null, arrays, and Map are rejected)');
  const lists = ['conversationIds', 'tags', 'profileIds', 'modelProviders'];
  const allowed = [...lists, 'ownedBy', 'topLevelOnly'];
  for (const field of Object.keys(scope)) {
    if (!allowed.includes(field)) invalid(` only allows ${allowed.join('/')}; got unknown field '${field}'`, { field });
  }
  for (const field of lists) {
    const value = scope[field];
    if (value === undefined) continue;
    if (!Array.isArray(value)) invalid(`.${field} must be an array`, { field });
    for (const item of value) {
      if (field === 'conversationIds') {
        if (typeof item !== 'number' || !Number.isInteger(item) || item < 1) {
          invalid(`.${field} items must be positive integer conversation IDs`, { field, item });
        }
      } else if (typeof item !== 'string' || item.length === 0) {
        invalid(`.${field} items must be non-empty strings`, { field, item });
      }
    }
  }
  const { ownedBy } = scope;
  if (ownedBy !== undefined && ownedBy !== 'human' && ownedBy !== 'helmx') {
    invalid(".ownedBy must be 'human' or 'helmx'", { field: 'ownedBy', value: ownedBy });
  }
  const { topLevelOnly } = scope;
  if (topLevelOnly !== undefined && typeof topLevelOnly !== 'boolean') {
    invalid('.topLevelOnly must be a boolean', { field: 'topLevelOnly', value: topLevelOnly });
  }
}

/** Makes a cleanup handle idempotent so early plugin release and disable-time teardown run it at most once. */
export function idempotentRelease(release: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    release();
  };
}

export function trackHostRelease(releases: Set<() => void>, cleanup: () => void): () => void {
  const release = idempotentRelease(cleanup);
  releases.add(release);
  return () => {
    releases.delete(release);
    release();
  };
}

/** JSON-safe diagnostic summary normalized at the error source so class/Error instances never leak across boundaries. */
export interface JsonSafeErrorInfo {
  name: string;
  message: string;
  code?: string;
  status?: number;
}

export function toJsonSafeError(err: unknown): JsonSafeErrorInfo {
  if (err instanceof HelmxError) {
    return { name: err.name, message: err.message, code: err.code, status: err.status };
  }
  if (err instanceof Error) {
    return { name: err.name, message: err.message };
  }
  return { name: 'NonError', message: errorMessageOf(err) };
}

/** Strictly decodes a single URL path segment; invalid percent-encoding fails explicitly at registration. */
export function decodeSegmentStrict(seg: string): string {
  if (!seg.includes('%')) return seg;
  try {
    return decodeURIComponent(seg);
  } catch {
    throw new HelmxError(
      'invalid_route_path',
      `Route path segment contains invalid percent-encoding: ${seg} (encode literal '%' as '%25')`,
      400,
      { segment: seg },
    );
  }
}
