/**
 * RuntimeOwnershipManager: conversation ownership and plugin management locks (extracted from KernelRuntime).
 *
 * Responsibilities:
 * - Resolve and persistently record conversation ownership directly via the `helmx_conversations.owned_by`
 *   column (O(1) read/write, zero global JSON map parsing);
 * - Acquire and release plugin conversation management locks;
 * - Emit conversation.upsert events when ownership changes.
 */

import type { ConversationOwnership, ConversationSummary, HelmxHostConversationApi } from '@helmx/protocol'
import { HelmxError, isPlainObject } from '@helmx/protocol'
import type { EventHub } from './events.js'
import type { HelmxStore } from './store.js'

export type { ConversationOwnership }

interface RuntimeOwnershipDeps {
  readonly store: HelmxStore
  readonly events: EventHub
  readonly assertWritable?: () => void
  readonly isDeleting?: (conversationId: number) => 'guarded' | 'unguarded' | undefined
  readonly conversations: { summaryWithOwnership(id: number): ConversationSummary }
}

export class RuntimeOwnershipManager {
  private readonly management = new Map<number, Set<{ pluginId: string; exclusive: boolean }>>()

  constructor(private readonly deps: RuntimeOwnershipDeps) {}

  /**
   * Look up current conversation ownership in O(1) (single authoritative source for Watchdog invariants):
   * - Missing or tombstoned conversations throw not_found;
   * - Unset marks (NULL `owned_by`) default to 'human' (fail-safe: better to skip automation than act on human
   *   conversations); unrecognized persisted values never reach here because the store rejects them on read
   *   (`store_data_corrupted`).
   */
  getOwnership(conversationId: number): ConversationOwnership {
    const meta = this.deps.store.getConv(conversationId)
    if (meta === undefined || this.deps.store.isDeleted(conversationId)) {
      throw new HelmxError('not_found', `conversation not found: ${conversationId}`, 404, { conversationId })
    }
    return meta.ownedBy === 'helmx' ? 'helmx' : 'human'
  }

  /**
   * Record conversation ownership on `helmx_conversations.owned_by` (single authoritative source for Watchdog invariants):
   * - Independent of user-editable tags/parent derivation; unmarked rows default to 'human';
   * - Persisted directly on the conversation row across restarts;
   * - Strictly validates boundary inputs (never silently coerces legacy/invalid values like `'bot'` to `'human'`).
   */
  markOwnership(conversationId: number, owner: ConversationOwnership): void {
    this.deps.assertWritable?.()
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
      throw new HelmxError(
        'validation_error',
        `conversationId must be a positive safe integer (received ${String(conversationId)})`,
        400,
        { conversationId },
      )
    }
    if (owner !== 'human' && owner !== 'helmx') {
      throw new HelmxError(
        'validation_error',
        `invalid conversation ownership: expected 'human' | 'helmx', got ${String(owner)}`,
        400,
        { conversationId, owner },
      )
    }
    this.assertNotExclusive(conversationId)
    const deletingMode = this.deps.isDeleting?.(conversationId)
    if (deletingMode === 'unguarded' || (deletingMode === 'guarded' && owner !== 'human')) {
      throw new HelmxError('not_found', `conversation not found: ${conversationId}`, 404, { conversationId })
    }
    if (!this.deps.store.setConvOwnership(conversationId, owner)) return
    this.deps.events.publish('conversation.upsert', this.deps.conversations.summaryWithOwnership(conversationId))
  }

  assertNotExclusive(conversationId: number, reportPluginId?: string): void {
    const locks = this.management.get(conversationId)
    if (!locks) return
    for (const { pluginId, exclusive } of locks) {
      if (exclusive && pluginId !== reportPluginId) {
        throw new HelmxError('conversation_managed_by_plugin', `Conversation ${conversationId} is reserved for exclusive execution by ${pluginId}`,
          409, { conversationId, owners: [pluginId], exclusive: true })
      }
    }
  }

  assertDeletable(conversationId: number, requestedConversationId: number): void {
    const locks = this.management.get(conversationId)
    if (!locks) return
    const owners = [...new Set(Array.from(locks, lock => lock.pluginId))]
    const root = conversationId === requestedConversationId
    throw new HelmxError(
      'conversation_managed_by_plugin',
      `conversation ${requestedConversationId} cannot be deleted: ${root ? 'it is currently' : `its derived conversation ${conversationId} is`} managed by plugin(s) (${owners.join(', ')}); release management before deleting`,
      409, { conversationId, owners, ...(!root ? { requestedConversationId } : {}) },
    )
  }

  manage(conversationId: number, pluginId: string, options?: Parameters<HelmxHostConversationApi['manageConversation']>[1]): () => void {
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
      throw new HelmxError('validation_error', 'manageConversation requires a positive safe integer conversation ID', 400)
    }
    if (options !== undefined && (!isPlainObject(options) || Object.keys(options).some(key => key !== 'exclusive') ||
      (options.exclusive !== undefined && typeof options.exclusive !== 'boolean'))) {
      throw new HelmxError('validation_error', 'manageConversation options only accept an optional boolean exclusive flag', 400)
    }
    const lock = { pluginId, exclusive: options?.exclusive === true }
    if (lock.exclusive) {
      if (this.deps.isDeleting?.(conversationId)) throw new HelmxError('not_found', `conversation not found: ${conversationId}`, 404, { conversationId })
      this.getOwnership(conversationId)
      this.assertNotExclusive(conversationId, pluginId)
    }
    // Each acquisition has its own lifetime, including overlapping ordinary and exclusive holds by one plugin.
    const locks = this.management.get(conversationId) ?? new Set<typeof lock>()
    locks.add(lock)
    this.management.set(conversationId, locks)
    return () => {
      if (locks.delete(lock) && locks.size === 0) this.management.delete(conversationId)
    }
  }
}
