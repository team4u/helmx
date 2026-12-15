/**
 * Transport-neutral plugin bidirectional channel registry (`ctx.channel`):
 * channel registration, one-time resource-bound tickets (256-bit, 10s TTL), and active connection lifecycle.
 */
import {
  HelmxError,
  type PluginChannelAuthContext,
  type PluginChannelConnection,
  type PluginChannelSpec,
  type PluginChannelTicketResult,
} from '@helmx/protocol';
import { randomBytes } from 'node:crypto';
import { assertValidId } from './shared.js';
import type { PluginTaskTracker } from './tracking.js';

export const PLUGIN_CHANNEL_TICKET_TTL_MS = 10_000;
export const PLUGIN_CHANNEL_DEFAULT_MAX_PAYLOAD_BYTES = 1024 * 1024;
export const PLUGIN_CHANNEL_MAX_PAYLOAD_UPPER_BOUND = 16 * 1024 * 1024;
export const PLUGIN_CHANNEL_STOPPED_CLOSE_CODE = 4009;
export const PLUGIN_CHANNEL_STOPPED_CLOSE_REASON = 'plugin_stopped';

export interface PluginChannelRegistryOptions {
  ticketTtlMs?: number;
  now?: () => number;
}
export interface PluginChannelLifecycleInfo { readonly active: boolean; readonly epoch: number; }
export interface PluginChannelConfig { readonly maxPayloadBytes: number; }
export interface ConsumedChannelTicket {
  readonly pluginId: string;
  readonly channelId: string;
  readonly epoch: number;
  readonly authKind: 'user' | 'process';
  readonly grantedScope: unknown;
  readonly maxPayloadBytes: number;
  attach(conn: PluginChannelConnection): Promise<void>;
}

interface RegisteredChannel { readonly pluginId: string; readonly id: string; readonly maxPayloadBytes: number; readonly spec: PluginChannelSpec<unknown>; }
interface PendingChannelTicket {
  readonly ticket: string; readonly pluginId: string; readonly channelId: string; readonly epoch: number;
  readonly authKind: 'user' | 'process'; readonly grantedScope: unknown; readonly expiresAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
}
interface ActiveChannelConnection { readonly pluginId: string; readonly channelId: string; readonly epoch: number; readonly conn: PluginChannelConnection; }

function cloneGrantedScope(scope: unknown, pluginId: string, channelId: string): unknown {
  if (scope === undefined) return undefined;
  try { return structuredClone(scope); }
  catch (err) {
    throw new HelmxError('invalid_channel_scope', `Plugin ${pluginId} channel ${channelId} authorizeTicket returned a non-cloneable scope: ${err instanceof Error ? err.message : String(err)}`, 500, { pluginId, channelId });
  }
}

const safeClose = (conn: PluginChannelConnection): void => {
  try { conn.close(PLUGIN_CHANNEL_STOPPED_CLOSE_CODE, PLUGIN_CHANNEL_STOPPED_CLOSE_REASON); } catch { /* ignore */ }
};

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
      throw new HelmxError('invalid_channel_spec', `Plugin ${pluginId} channel spec must be an object`, 400, { pluginId });
    }
    assertValidId('channel', spec.id);
    if (typeof spec.authorizeTicket !== 'function') {
      throw new HelmxError('invalid_channel_spec', `Plugin ${pluginId} channel ${spec.id} authorizeTicket must be a function`, 400, { pluginId, channelId: spec.id });
    }
    if (typeof spec.onConnect !== 'function') {
      throw new HelmxError('invalid_channel_spec', `Plugin ${pluginId} channel ${spec.id} onConnect must be a function`, 400, { pluginId, channelId: spec.id });
    }
    let maxPayloadBytes = PLUGIN_CHANNEL_DEFAULT_MAX_PAYLOAD_BYTES;
    if (spec.maxPayloadBytes !== undefined) {
      if (typeof spec.maxPayloadBytes !== 'number' || !Number.isSafeInteger(spec.maxPayloadBytes) || spec.maxPayloadBytes <= 0 || spec.maxPayloadBytes > PLUGIN_CHANNEL_MAX_PAYLOAD_UPPER_BOUND) {
        throw new HelmxError('invalid_channel_spec', `Plugin ${pluginId} channel ${spec.id} maxPayloadBytes must be a positive integer <= ${PLUGIN_CHANNEL_MAX_PAYLOAD_UPPER_BOUND}`, 400, {
          pluginId, channelId: spec.id, maxPayloadBytes: spec.maxPayloadBytes,
        });
      }
      maxPayloadBytes = spec.maxPayloadBytes;
    }
    let pluginChannels = this.channelsByPlugin.get(pluginId);
    if (!pluginChannels) this.channelsByPlugin.set(pluginId, (pluginChannels = new Map()));
    if (pluginChannels.has(spec.id)) {
      throw new HelmxError('duplicate_channel', `Plugin ${pluginId} declared duplicate channel ${spec.id}`, 409, { pluginId, channelId: spec.id });
    }
    pluginChannels.set(spec.id, { pluginId, id: spec.id, maxPayloadBytes, spec });
  }

  getChannelConfig(pluginId: string, channelId: string, isActive: boolean): PluginChannelConfig | undefined {
    const ch = isActive ? this.channelsByPlugin.get(pluginId)?.get(channelId) : undefined;
    return ch ? { maxPayloadBytes: ch.maxPayloadBytes } : undefined;
  }

  listChannelIds(pluginId: string): string[] { return [...(this.channelsByPlugin.get(pluginId)?.keys() ?? [])]; }
  activeConnectionCount(pluginId: string): number { return this.activeConnectionsByPlugin.get(pluginId)?.size ?? 0; }

  pendingTicketCount(pluginId: string): number {
    this.pruneExpiredTickets();
    let count = 0;
    for (const e of this.tickets.values()) if (e.pluginId === pluginId) count += 1;
    return count;
  }

  async issueTicket(params: {
    pluginId: string; channelId: string; rawScope: unknown; authCtx: PluginChannelAuthContext;
    getLifecycle: () => PluginChannelLifecycleInfo | undefined; tracker: PluginTaskTracker;
  }): Promise<PluginChannelTicketResult> {
    const { pluginId, channelId, rawScope, authCtx, getLifecycle, tracker } = params;
    const before = getLifecycle();
    if (!before?.active) throw new HelmxError('plugin_disabled', `Plugin ${pluginId} is disabled or transitioning`, 409, { pluginId });
    const channel = this.channelsByPlugin.get(pluginId)?.get(channelId);
    if (!channel) throw new HelmxError('unknown_channel', `Plugin ${pluginId} has no registered channel '${channelId}'`, 404, { pluginId, channelId });

    this.pruneExpiredTickets();
    const rawGranted = await tracker.withTask(pluginId, `channel_ticket:${channelId}`, async () => channel.spec.authorizeTicket(rawScope, authCtx));
    const after = getLifecycle();
    if (!after?.active || after.epoch !== before.epoch) {
      throw new HelmxError('plugin_disabled', `Plugin ${pluginId} was disabled or cycled while authorizing channel ticket`, 409, { pluginId, channelId });
    }
    const grantedScope = cloneGrantedScope(rawGranted, pluginId, channelId);
    const ticket = randomBytes(32).toString('base64url');
    const expiresAt = this.now() + this.ticketTtlMs;
    const timer = setTimeout(() => { this.tickets.delete(ticket); }, this.ticketTtlMs);
    timer.unref?.();
    this.tickets.set(ticket, { ticket, pluginId, channelId, epoch: before.epoch, authKind: authCtx.authKind, grantedScope, expiresAt, timer });
    return { ticket, expiresAt };
  }

  consumeTicket(params: {
    pluginId: string; channelId: string; ticket: string; getLifecycle: () => PluginChannelLifecycleInfo | undefined;
  }): ConsumedChannelTicket {
    const { pluginId, channelId, ticket, getLifecycle } = params;
    const entry = typeof ticket === 'string' && ticket ? this.tickets.get(ticket) : undefined;
    if (!entry) throw new HelmxError('invalid_channel_ticket', 'Channel ticket is invalid, expired, or already used', 401);
    this.tickets.delete(ticket);
    clearTimeout(entry.timer);
    if (this.now() >= entry.expiresAt) throw new HelmxError('channel_ticket_expired', 'Channel ticket has expired', 401, { pluginId, channelId });
    if (entry.pluginId !== pluginId || entry.channelId !== channelId) {
      throw new HelmxError('invalid_channel_ticket', 'Channel ticket does not match target plugin/channel', 403, { pluginId, channelId });
    }
    const lifecycle = getLifecycle();
    if (!lifecycle?.active || lifecycle.epoch !== entry.epoch) {
      throw new HelmxError('plugin_disabled', `Plugin ${pluginId} is disabled or reloaded`, 409, { pluginId, channelId });
    }
    const channel = this.channelsByPlugin.get(pluginId)?.get(channelId);
    if (!channel) throw new HelmxError('unknown_channel', `Plugin ${pluginId} has no registered channel '${channelId}'`, 404, { pluginId, channelId });

    const grantedScope = cloneGrantedScope(entry.grantedScope, pluginId, channelId);
    let attached = false;
    return {
      pluginId, channelId, epoch: entry.epoch, authKind: entry.authKind, grantedScope, maxPayloadBytes: channel.maxPayloadBytes,
      attach: async (conn) => {
        if (attached) throw new HelmxError('invalid_channel_ticket', 'Consumed channel ticket has already been attached to a connection', 409, { pluginId, channelId });
        attached = true;
        const cur = getLifecycle();
        if (!cur?.active || cur.epoch !== entry.epoch) {
          safeClose(conn);
          throw new HelmxError('plugin_disabled', `Plugin ${pluginId} is disabled or reloaded`, 409, { pluginId, channelId });
        }
        const tracked: ActiveChannelConnection = { pluginId, channelId, epoch: entry.epoch, conn };
        let set = this.activeConnectionsByPlugin.get(pluginId);
        if (!set) this.activeConnectionsByPlugin.set(pluginId, (set = new Set()));
        set.add(tracked);
        conn.onClose(() => {
          const curSet = this.activeConnectionsByPlugin.get(pluginId);
          curSet?.delete(tracked);
          if (curSet?.size === 0) this.activeConnectionsByPlugin.delete(pluginId);
        });
        await channel.spec.onConnect(conn, grantedScope);
      },
    };
  }

  closePluginSessions(pluginId: string): void {
    for (const [ticket, entry] of this.tickets) {
      if (entry.pluginId === pluginId) { this.tickets.delete(ticket); clearTimeout(entry.timer); }
    }
    const active = this.activeConnectionsByPlugin.get(pluginId);
    if (!active) return;
    this.activeConnectionsByPlugin.delete(pluginId);
    for (const item of [...active]) safeClose(item.conn);
  }

  removePlugin(pluginId: string): void {
    this.closePluginSessions(pluginId);
    this.channelsByPlugin.delete(pluginId);
  }

  dispose(): void {
    for (const e of this.tickets.values()) clearTimeout(e.timer);
    this.tickets.clear();
    const all = [...this.activeConnectionsByPlugin.values()].flatMap((s) => [...s]);
    this.activeConnectionsByPlugin.clear();
    for (const item of all) safeClose(item.conn);
    this.channelsByPlugin.clear();
  }

  private pruneExpiredTickets(): void {
    const now = this.now();
    for (const [ticket, entry] of this.tickets) {
      if (now >= entry.expiresAt) { this.tickets.delete(ticket); clearTimeout(entry.timer); }
    }
  }
}
