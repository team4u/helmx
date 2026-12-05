/**
 * Transport-neutral plugin bidirectional channel registry (`ctx.channel`).
 *
 * Owns channel registration/uniqueness, resource-bound one-time ticket issuance and atomic
 * single-use consumption (256-bit random token, 10s TTL, bound to `(pluginId, channelId, epoch,
 * authKind, grantedScope)`), and active connection tracking per `(pluginId, epoch)` so disable,
 * reload, stop, or dispose immediately revokes pending tickets and closes active connections with
 * `(4009, 'plugin_stopped')`.
 *
 * Strictly transport-neutral: never imports `ws`, `node:http`, or Web `Request`/`Response`.
 */
import { randomBytes } from 'node:crypto';
import {
  HelmxError,
  type PluginChannelAuthContext,
  type PluginChannelConnection,
  type PluginChannelSpec,
  type PluginChannelTicketResult,
} from '@helmx/protocol';
import { assertValidId } from './shared.js';
import type { PluginTaskTracker } from './tracking.js';

export const PLUGIN_CHANNEL_TICKET_TTL_MS = 10_000;
export const PLUGIN_CHANNEL_DEFAULT_MAX_PAYLOAD_BYTES = 1024 * 1024;
export const PLUGIN_CHANNEL_MAX_PAYLOAD_UPPER_BOUND = 16 * 1024 * 1024;
export const PLUGIN_CHANNEL_STOPPED_CLOSE_CODE = 4009;
export const PLUGIN_CHANNEL_STOPPED_CLOSE_REASON = 'plugin_stopped';

export interface PluginChannelRegistryOptions {
  /** Override ticket TTL in milliseconds (defaults to 10_000; primarily for deterministic tests). */
  ticketTtlMs?: number;
  /** Injectable clock returning epoch ms (defaults to `Date.now`; primarily for deterministic tests). */
  now?: () => number;
}

export interface PluginChannelLifecycleInfo {
  readonly active: boolean;
  readonly epoch: number;
}

export interface PluginChannelConfig {
  readonly maxPayloadBytes: number;
}

export interface ConsumedChannelTicket {
  readonly pluginId: string;
  readonly channelId: string;
  readonly epoch: number;
  readonly authKind: 'user' | 'process';
  readonly grantedScope: unknown;
  readonly maxPayloadBytes: number;
  /**
   * Registers `conn` under `(pluginId, epoch)` and invokes the plugin's `onConnect(conn, grantedScope)`.
   * If the plugin was disabled or cycled before attach, closes `conn` with `(4009, 'plugin_stopped')`
   * and throws `409 plugin_disabled`.
   */
  attach(conn: PluginChannelConnection): Promise<void>;
}

interface RegisteredChannel {
  readonly pluginId: string;
  readonly id: string;
  readonly maxPayloadBytes: number;
  readonly spec: PluginChannelSpec<unknown>;
}

interface PendingChannelTicket {
  readonly ticket: string;
  readonly pluginId: string;
  readonly channelId: string;
  readonly epoch: number;
  readonly authKind: 'user' | 'process';
  readonly grantedScope: unknown;
  readonly expiresAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ActiveChannelConnection {
  readonly pluginId: string;
  readonly channelId: string;
  readonly epoch: number;
  readonly conn: PluginChannelConnection;
}

function cloneGrantedScope(scope: unknown, pluginId: string, channelId: string): unknown {
  if (scope === undefined) return undefined;
  try {
    return structuredClone(scope);
  } catch (err) {
    throw new HelmxError(
      'invalid_channel_scope',
      `Plugin ${pluginId} channel ${channelId} authorizeTicket returned a non-cloneable scope: ${err instanceof Error ? err.message : String(err)}`,
      500,
      { pluginId, channelId },
    );
  }
}

function safeCloseConnection(conn: PluginChannelConnection, code: number, reason: string): void {
  try {
    conn.close(code, reason);
  } catch {
    // Best-effort close: one broken transport adapter must not block closing sibling connections.
  }
}

export class PluginChannelRegistry {
  private readonly channelsByPlugin = new Map<string, Map<string, RegisteredChannel>>();
  private readonly tickets = new Map<string, PendingChannelTicket>();
  private readonly activeConnectionsByPlugin = new Map<string, Set<ActiveChannelConnection>>();
  private readonly ticketTtlMs: number;
  private readonly now: () => number;

  constructor(options: PluginChannelRegistryOptions = {}) {
    this.ticketTtlMs = options.ticketTtlMs ?? PLUGIN_CHANNEL_TICKET_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  registerChannel(pluginId: string, spec: PluginChannelSpec<unknown>): void {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new HelmxError(
        'invalid_channel_spec',
        `Plugin ${pluginId} channel spec must be an object`,
        400,
        { pluginId },
      );
    }
    assertValidId('channel', spec.id);
    if (typeof spec.authorizeTicket !== 'function') {
      throw new HelmxError(
        'invalid_channel_spec',
        `Plugin ${pluginId} channel ${spec.id} authorizeTicket must be a function`,
        400,
        { pluginId, channelId: spec.id },
      );
    }
    if (typeof spec.onConnect !== 'function') {
      throw new HelmxError(
        'invalid_channel_spec',
        `Plugin ${pluginId} channel ${spec.id} onConnect must be a function`,
        400,
        { pluginId, channelId: spec.id },
      );
    }
    let maxPayloadBytes = PLUGIN_CHANNEL_DEFAULT_MAX_PAYLOAD_BYTES;
    if (spec.maxPayloadBytes !== undefined) {
      if (
        typeof spec.maxPayloadBytes !== 'number' ||
        !Number.isSafeInteger(spec.maxPayloadBytes) ||
        spec.maxPayloadBytes <= 0 ||
        spec.maxPayloadBytes > PLUGIN_CHANNEL_MAX_PAYLOAD_UPPER_BOUND
      ) {
        throw new HelmxError(
          'invalid_channel_spec',
          `Plugin ${pluginId} channel ${spec.id} maxPayloadBytes must be a positive integer <= ${PLUGIN_CHANNEL_MAX_PAYLOAD_UPPER_BOUND}`,
          400,
          { pluginId, channelId: spec.id, maxPayloadBytes: spec.maxPayloadBytes },
        );
      }
      maxPayloadBytes = spec.maxPayloadBytes;
    }

    let pluginChannels = this.channelsByPlugin.get(pluginId);
    if (pluginChannels === undefined) {
      pluginChannels = new Map();
      this.channelsByPlugin.set(pluginId, pluginChannels);
    }
    if (pluginChannels.has(spec.id)) {
      throw new HelmxError(
        'duplicate_channel',
        `Plugin ${pluginId} declared duplicate channel ${spec.id}`,
        409,
        { pluginId, channelId: spec.id },
      );
    }
    pluginChannels.set(spec.id, {
      pluginId,
      id: spec.id,
      maxPayloadBytes,
      spec,
    });
  }

  getChannelConfig(
    pluginId: string,
    channelId: string,
    isActive: boolean,
  ): PluginChannelConfig | undefined {
    if (!isActive) return undefined;
    const channel = this.channelsByPlugin.get(pluginId)?.get(channelId);
    if (channel === undefined) return undefined;
    return { maxPayloadBytes: channel.maxPayloadBytes };
  }

  listChannelIds(pluginId: string): string[] {
    const pluginChannels = this.channelsByPlugin.get(pluginId);
    return pluginChannels !== undefined ? [...pluginChannels.keys()] : [];
  }

  activeConnectionCount(pluginId: string): number {
    return this.activeConnectionsByPlugin.get(pluginId)?.size ?? 0;
  }

  pendingTicketCount(pluginId: string): number {
    this.pruneExpiredTickets();
    let count = 0;
    for (const entry of this.tickets.values()) {
      if (entry.pluginId === pluginId) count += 1;
    }
    return count;
  }

  async issueTicket(params: {
    pluginId: string;
    channelId: string;
    rawScope: unknown;
    authCtx: PluginChannelAuthContext;
    getLifecycle: () => PluginChannelLifecycleInfo | undefined;
    tracker: PluginTaskTracker;
  }): Promise<PluginChannelTicketResult> {
    const { pluginId, channelId, rawScope, authCtx, getLifecycle, tracker } = params;
    const before = getLifecycle();
    if (before === undefined || !before.active) {
      throw new HelmxError(
        'plugin_disabled',
        `Plugin ${pluginId} is disabled or transitioning`,
        409,
        { pluginId },
      );
    }
    const epoch = before.epoch;
    const channel = this.channelsByPlugin.get(pluginId)?.get(channelId);
    if (channel === undefined) {
      throw new HelmxError(
        'unknown_channel',
        `Plugin ${pluginId} has no registered channel '${channelId}'`,
        404,
        { pluginId, channelId },
      );
    }

    this.pruneExpiredTickets();

    const rawGranted = await tracker.withTask(pluginId, `channel_ticket:${channelId}`, async () =>
      channel.spec.authorizeTicket(rawScope, authCtx),
    );

    // Re-check plugin active state and epoch synchronously after async authorizeTicket so a
    // disable/reload mid-flight can never mint a valid ticket for a stale cycle.
    const after = getLifecycle();
    if (after === undefined || !after.active || after.epoch !== epoch) {
      throw new HelmxError(
        'plugin_disabled',
        `Plugin ${pluginId} was disabled or cycled while authorizing channel ticket`,
        409,
        { pluginId, channelId },
      );
    }

    const grantedScope = cloneGrantedScope(rawGranted, pluginId, channelId);
    const ticket = randomBytes(32).toString('base64url');
    const expiresAt = this.now() + this.ticketTtlMs;
    const timer = setTimeout(() => {
      this.tickets.delete(ticket);
    }, this.ticketTtlMs);
    timer.unref?.();

    this.tickets.set(ticket, {
      ticket,
      pluginId,
      channelId,
      epoch,
      authKind: authCtx.authKind,
      grantedScope,
      expiresAt,
      timer,
    });

    return { ticket, expiresAt };
  }

  consumeTicket(params: {
    pluginId: string;
    channelId: string;
    ticket: string;
    getLifecycle: () => PluginChannelLifecycleInfo | undefined;
  }): ConsumedChannelTicket {
    const { pluginId, channelId, ticket, getLifecycle } = params;
    if (typeof ticket !== 'string' || ticket.length === 0) {
      throw new HelmxError(
        'invalid_channel_ticket',
        'Channel ticket is invalid, expired, or already used',
        401,
      );
    }

    const entry = this.tickets.get(ticket);
    if (entry === undefined) {
      throw new HelmxError(
        'invalid_channel_ticket',
        'Channel ticket is invalid, expired, or already used',
        401,
      );
    }

    // Single-use atomic removal BEFORE any subsequent checks so replays are impossible even on mismatch.
    this.tickets.delete(ticket);
    clearTimeout(entry.timer);

    if (this.now() >= entry.expiresAt) {
      throw new HelmxError(
        'channel_ticket_expired',
        'Channel ticket has expired',
        401,
        { pluginId, channelId },
      );
    }

    if (entry.pluginId !== pluginId || entry.channelId !== channelId) {
      throw new HelmxError(
        'invalid_channel_ticket',
        'Channel ticket does not match target plugin/channel',
        403,
        { pluginId, channelId },
      );
    }

    const lifecycle = getLifecycle();
    if (lifecycle === undefined || !lifecycle.active || lifecycle.epoch !== entry.epoch) {
      throw new HelmxError(
        'plugin_disabled',
        `Plugin ${pluginId} is disabled or reloaded`,
        409,
        { pluginId, channelId },
      );
    }

    const channel = this.channelsByPlugin.get(pluginId)?.get(channelId);
    if (channel === undefined) {
      throw new HelmxError(
        'unknown_channel',
        `Plugin ${pluginId} has no registered channel '${channelId}'`,
        404,
        { pluginId, channelId },
      );
    }

    const grantedScope = cloneGrantedScope(entry.grantedScope, pluginId, channelId);
    let attached = false;

    return {
      pluginId,
      channelId,
      epoch: entry.epoch,
      authKind: entry.authKind,
      grantedScope,
      maxPayloadBytes: channel.maxPayloadBytes,
      attach: async (conn: PluginChannelConnection): Promise<void> => {
        if (attached) {
          throw new HelmxError(
            'invalid_channel_ticket',
            'Consumed channel ticket has already been attached to a connection',
            409,
            { pluginId, channelId },
          );
        }
        attached = true;

        const current = getLifecycle();
        if (current === undefined || !current.active || current.epoch !== entry.epoch) {
          safeCloseConnection(conn, PLUGIN_CHANNEL_STOPPED_CLOSE_CODE, PLUGIN_CHANNEL_STOPPED_CLOSE_REASON);
          throw new HelmxError(
            'plugin_disabled',
            `Plugin ${pluginId} is disabled or reloaded`,
            409,
            { pluginId, channelId },
          );
        }

        const tracked: ActiveChannelConnection = {
          pluginId,
          channelId,
          epoch: entry.epoch,
          conn,
        };
        let set = this.activeConnectionsByPlugin.get(pluginId);
        if (set === undefined) {
          set = new Set();
          this.activeConnectionsByPlugin.set(pluginId, set);
        }
        set.add(tracked);

        conn.onClose(() => {
          const currentSet = this.activeConnectionsByPlugin.get(pluginId);
          if (currentSet === undefined) return;
          currentSet.delete(tracked);
          if (currentSet.size === 0) {
            this.activeConnectionsByPlugin.delete(pluginId);
          }
        });

        await channel.spec.onConnect(conn, grantedScope);
      },
    };
  }

  /**
   * Revokes all pending tickets for `pluginId` and closes all active connections with
   * `(4009, 'plugin_stopped')`. Keeps channel registrations intact (used by `PluginHost.stop()`).
   */
  closePluginSessions(pluginId: string): void {
    for (const [ticket, entry] of this.tickets) {
      if (entry.pluginId === pluginId) {
        this.tickets.delete(ticket);
        clearTimeout(entry.timer);
      }
    }
    const active = this.activeConnectionsByPlugin.get(pluginId);
    if (active === undefined) return;
    const snapshot = [...active];
    this.activeConnectionsByPlugin.delete(pluginId);
    for (const item of snapshot) {
      safeCloseConnection(item.conn, PLUGIN_CHANNEL_STOPPED_CLOSE_CODE, PLUGIN_CHANNEL_STOPPED_CLOSE_REASON);
    }
  }

  /** Revokes tickets, closes active connections with `(4009, 'plugin_stopped')`, and removes channel specs. */
  removePlugin(pluginId: string): void {
    this.closePluginSessions(pluginId);
    this.channelsByPlugin.delete(pluginId);
  }

  /** Disposes all pending tickets, closes all active connections, and clears all registrations. */
  dispose(): void {
    for (const entry of this.tickets.values()) {
      clearTimeout(entry.timer);
    }
    this.tickets.clear();
    const allActive = [...this.activeConnectionsByPlugin.values()].flatMap((set) => [...set]);
    this.activeConnectionsByPlugin.clear();
    for (const item of allActive) {
      safeCloseConnection(item.conn, PLUGIN_CHANNEL_STOPPED_CLOSE_CODE, PLUGIN_CHANNEL_STOPPED_CLOSE_REASON);
    }
    this.channelsByPlugin.clear();
  }

  private pruneExpiredTickets(): void {
    const now = this.now();
    for (const [ticket, entry] of this.tickets) {
      if (now >= entry.expiresAt) {
        this.tickets.delete(ticket);
        clearTimeout(entry.timer);
      }
    }
  }
}
