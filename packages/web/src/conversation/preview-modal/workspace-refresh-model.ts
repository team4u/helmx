/**
 * Pure helpers for workspace file preview auto-refresh:
 * - Conversation turn settlement detection (matches `builtin:changes` semantics);
 * - Focus/visibility revalidation cooldown gating;
 * - Fast byte-level equality check so unchanged files trigger zero React re-renders.
 */

export const DEFAULT_WORKSPACE_FOCUS_REFRESH_COOLDOWN_MS = 1_000

export interface WorkspaceConversationWatchSnapshot {
  readonly id?: number
  readonly status?: string
  readonly completionSeq?: number
}

/**
 * Returns true when the same watched conversation settled a turn
 * (`completionSeq` advanced or transitioned out of `'working'`).
 */
export function hasWorkspaceConversationSettled(
  prev: WorkspaceConversationWatchSnapshot,
  next: WorkspaceConversationWatchSnapshot,
): boolean {
  if (prev.id === undefined || next.id === undefined || prev.id !== next.id) {
    return false
  }
  if (
    prev.completionSeq !== undefined &&
    next.completionSeq !== undefined &&
    next.completionSeq > prev.completionSeq
  ) {
    return true
  }
  return prev.status === 'working' && next.status !== undefined && next.status !== 'working'
}

/** Returns true when enough time has elapsed since the previous auto-revalidation. */
export function shouldTriggerFocusRevalidate(
  lastAttemptAtMs: number,
  nowMs: number,
  cooldownMs = DEFAULT_WORKSPACE_FOCUS_REFRESH_COOLDOWN_MS,
): boolean {
  if (lastAttemptAtMs <= 0) return true
  return nowMs - lastAttemptAtMs >= cooldownMs
}

/** Exact byte equality check for two Uint8Arrays. */
export function areBlobBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** Read raw bytes from a Blob across standard browser and happy-dom runtimes. */
export async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer())
  }
  return new Uint8Array(await new Response(blob).arrayBuffer())
}
