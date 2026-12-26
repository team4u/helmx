/**
 * Priority-ordered hook pipeline shared across the 4 backend hook points.
 */
import {
  HelmxError, TURN_CONTEXT_MAX_ITEMS, TURN_CONTEXT_MAX_BYTES,
  type AgentSpawnRequest,
  type BeforeTurnHookPayload,
  type HookHandler,
  type HookName,
  type HookPayloadMap,
  type HookResult,
  type InputHookPayload,
  type TurnSettledPayload,
} from '@helmx/protocol';
import { conversationInputViolation, conversationSummaryViolation } from '../shared/conversation-shape.js';

export type { AgentSpawnRequest, BeforeTurnHookPayload, InputHookPayload, TurnSettledPayload };

export const HOOK_ALLOWED_ACTIONS: Record<HookName, ReadonlySet<string>> = {
  input: new Set(['continue', 'transform', 'handled', 'block']),
  before_turn: new Set(['continue', 'transform']),
  agent_spawn: new Set(['continue', 'transform', 'handled']),
  turn_settled: new Set(['continue', 'transform', 'handled']),
};

export interface RegisteredHook<K extends HookName = HookName> {
  pluginId: string;
  priority: number;
  seq: number;
  handler: HookHandler<K>;
}

export interface IsolatedHookError {
  pluginId: string;
  error: HelmxError;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const wrapHookError = (pluginId: string, name: HookName, err: unknown): HelmxError =>
  err instanceof HelmxError
    ? err
    : new HelmxError('hook_execution_failed', `Plugin ${pluginId} ${name} hook threw an error: ${err instanceof Error ? err.message : String(err)}`, 500, { pluginId, hook: name });

const reqStr = (o: Record<string, unknown>, k: string) => (typeof o[k] === 'string' && (o[k] as string).length > 0 ? null : `field ${k} must be a non-empty string`);
const reqPosInt = (o: Record<string, unknown>, k: string) => (typeof o[k] === 'number' && Number.isInteger(o[k]) && (o[k] as number) > 0 ? null : `field ${k} must be a positive integer`);
const reqNonNegInt = (o: Record<string, unknown>, k: string) => (typeof o[k] === 'number' && Number.isInteger(o[k]) && (o[k] as number) >= 0 ? null : `field ${k} must be a non-negative integer`);
const reqArr = (o: Record<string, unknown>, k: string) => (Array.isArray(o[k]) ? null : `field ${k} must be an array`);
const optStr = (o: Record<string, unknown>, k: string) => (o[k] === undefined || typeof o[k] === 'string' ? null : `field ${k} must be a string if present`);

const SPAWN_OPT_STRS = ['title', 'agentId', 'agentType', 'model', 'effort', 'nodeId', 'cwd', 'gate', 'resume', 'requestId', 'isolation'] as const;

const PAYLOAD_CHECKS: Record<HookName, (v: unknown) => string | null> = {
  input: (v) => (!isObj(v) ? 'must be an object' : reqPosInt(v, 'conversationId') ?? conversationInputViolation(v.input)),
  before_turn: (v) => {
    if (!isObj(v)) return 'must be an object';
    let err = conversationSummaryViolation(v.conversation) ?? reqArr(v, 'inputs') ?? reqArr(v, 'tools') ?? reqArr(v, 'sections') ?? reqArr(v, 'messages');
    if (err) return err;
    for (const i of v.inputs as unknown[]) if ((err = conversationInputViolation(i))) return err;
    for (const t of v.tools as unknown[]) if (!isObj(t) || typeof t.name !== 'string' || typeof t.description !== 'string' || !isObj(t.inputSchema)) return 'each item in field tools must be PluginToolSpec';
    for (const s of v.sections as unknown[]) if (!isObj(s) || typeof s.id !== 'string' || typeof s.text !== 'string') return 'each item in field sections must be { id: string; text: string }';
    for (const m of v.messages as unknown[]) if (!isObj(m)) return 'each item in field messages must be an object';
    if (v.dynamicContext !== undefined) {
      if (!Array.isArray(v.dynamicContext) || v.dynamicContext.length > TURN_CONTEXT_MAX_ITEMS) return 'dynamicContext must be an array of at most 16 items';
      let bytes = 0;
      for (const item of v.dynamicContext) {
        if (!isObj(item) || typeof item.id !== 'string' || item.id.length > 128 || !item.id.trim() || typeof item.text !== 'string') {
          return 'dynamicContext requires a non-blank id of at most 128 characters and a string text';
        }
        bytes += Buffer.byteLength(item.text);
        if (bytes > TURN_CONTEXT_MAX_BYTES) return 'dynamicContext text exceeds 16 KiB';
      }
    }
    return null;
  },
  agent_spawn: (v) => {
    if (!isObj(v)) return 'must be an AgentSpawnRequest object';
    const base = reqPosInt(v, 'parentConversationId') ?? reqStr(v, 'prompt');
    if (base) return base;
    for (const k of SPAWN_OPT_STRS) { const e = optStr(v, k); if (e) return e; }
    if (v.gateTimeoutMs !== undefined && !(typeof v.gateTimeoutMs === 'number' && Number.isSafeInteger(v.gateTimeoutMs) && v.gateTimeoutMs > 0)) return 'field gateTimeoutMs must be a positive safe integer if present';
    if (v.fork !== undefined && typeof v.fork !== 'boolean') return 'field fork must be a boolean if present';
    if (v.reattach !== undefined && !isObj(v.reattach)) return 'field reattach must be an object if present';
    if (v.schema !== undefined && !isObj(v.schema)) return 'field schema must be an object if present';
    if (v.attachments !== undefined && (!Array.isArray(v.attachments) || !v.attachments.every((a) => typeof a === 'string' && a.trim().length > 0))) return 'field attachments must be a non-empty string array if present';
    if (v.meta !== undefined && !isObj(v.meta)) return 'field meta must be a plain object if present';
    if (v.onResolved !== undefined && typeof v.onResolved !== 'function') return 'field onResolved must be a function if present';
    if (v.onGateResult !== undefined && typeof v.onGateResult !== 'function') return 'field onGateResult must be a function if present';
    if (v.signal !== undefined && !(v.signal instanceof AbortSignal)) return 'field signal must be an AbortSignal if present';
    return null;
  },
  turn_settled: (v) => {
    if (!isObj(v)) return 'must be a TurnSettledPayload object';
    let err = conversationSummaryViolation(v.conversation) ?? reqArr(v, 'inputs') ?? optStr(v, 'assistantText') ?? optStr(v, 'error') ?? reqNonNegInt(v, 'settledAt');
    if (err) return err;
    if (v.quiet !== undefined && v.quiet !== true) return 'field quiet must be true if present';
    if (!['completed', 'failed', 'aborted'].includes(String(v.outcome))) return 'field outcome must be completed|failed|aborted';
    for (const i of v.inputs as unknown[]) if ((err = conversationInputViolation(i))) return err;
    return null;
  },
};

export function assertHookPayload(name: HookName, value: unknown): void {
  const err = PAYLOAD_CHECKS[name](value);
  if (err) throw new HelmxError('invalid_hook_result', `Hook ${name} payload validation failed: ${err}`, 500, { hook: name, violation: err });
}

export class HookPipeline<K extends HookName> {
  private hooks: Array<RegisteredHook<K>> = [];
  private nextSeq = 0;
  private sorted = true;

  constructor(public readonly name: K) {}

  add(pluginId: string, handler: HookHandler<K>, priority = 0): void {
    this.hooks.push({ pluginId, priority, seq: this.nextSeq++, handler });
    this.sorted = false;
  }

  removeByPlugin(pluginId: string): void { this.hooks = this.hooks.filter((h) => h.pluginId !== pluginId); }
  get size(): number { return this.hooks.length; }

  entries(): Array<RegisteredHook<K>> {
    if (!this.sorted) {
      this.hooks.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
      this.sorted = true;
    }
    return [...this.hooks];
  }

  async run(
    payload: HookPayloadMap[K],
    isParticipant?: (hook: RegisteredHook<K>) => boolean,
  ): Promise<{ finalPayload: HookPayloadMap[K]; shortCircuit?: Extract<HookResult<unknown>, { action: 'handled' | 'block' }>; isolatedErrors?: IsolatedHookError[] }> {
    assertHookPayload(this.name, payload);
    const isolate = this.name === 'turn_settled';
    const isolatedErrors: IsolatedHookError[] = [];
    let current = payload;
    for (const hook of this.entries()) {
      if (isParticipant && !isParticipant(hook)) continue;
      let result: HookResult<HookPayloadMap[K]> | void;
      try {
        result = await (hook.handler as (p: HookPayloadMap[K]) => unknown)(current) as HookResult<HookPayloadMap[K]> | void;
      } catch (err) {
        if (!isolate) throw wrapHookError(hook.pluginId, this.name, err);
        isolatedErrors.push({ pluginId: hook.pluginId, error: wrapHookError(hook.pluginId, this.name, err) });
        continue;
      }
      let normalized: Extract<HookResult<HookPayloadMap[K]>, { action: 'transform' | 'handled' | 'block' }> | undefined;
      try {
        normalized = this.normalizeResult(hook, result);
      } catch (err) {
        if (!isolate) throw err;
        isolatedErrors.push({ pluginId: hook.pluginId, error: wrapHookError(hook.pluginId, this.name, err) });
        continue;
      }
      if (!normalized) continue;
      if (normalized.action === 'transform') { current = normalized.value as HookPayloadMap[K]; continue; }
      return { finalPayload: current, shortCircuit: normalized };
    }
    // A later hook can mutate a previous contribution in place and return continue.
    if (this.name === 'before_turn' && 'dynamicContext' in current) assertHookPayload(this.name, current);
    return { finalPayload: current, ...(isolatedErrors.length > 0 ? { isolatedErrors } : {}) };
  }

  private normalizeResult(
    hook: RegisteredHook<K>,
    result: HookResult<HookPayloadMap[K]> | void,
  ): Extract<HookResult<HookPayloadMap[K]>, { action: 'transform' | 'handled' | 'block' }> | undefined {
    if (result === undefined || result === null) return undefined;
    const allowed = HOOK_ALLOWED_ACTIONS[this.name];
    const meta = { pluginId: hook.pluginId, hook: this.name };
    if (!isObj(result) || typeof result.action !== 'string') {
      throw new HelmxError('invalid_hook_result', `Plugin ${hook.pluginId} ${this.name} hook returned an invalid result (missing action field)`, 500, { ...meta, result });
    }
    if (!allowed.has(result.action)) {
      throw new HelmxError('invalid_hook_result', `Plugin ${hook.pluginId} ${this.name} hook returned unsupported action "${result.action}" (allowed: ${[...allowed].join('|')})`, 500, { ...meta, allowed: [...allowed] });
    }
    if (result.action === 'continue') return undefined;
    if (result.action === 'transform') {
      if (result.value === undefined) throw new HelmxError('invalid_hook_result', `Plugin ${hook.pluginId} ${this.name} hook returned transform without value`, 500, meta);
      assertHookPayload(this.name, result.value);
      return result;
    }
    if (result.action === 'block' && (typeof result.reason !== 'string' || !result.reason)) {
      throw new HelmxError('invalid_hook_result', `Plugin ${hook.pluginId} ${this.name} hook returned block without a non-empty reason`, 500, meta);
    }
    return result;
  }

  async runAround(
    payload: HookPayloadMap[K],
    defaultRun: (finalPayload: HookPayloadMap[K]) => Promise<unknown>,
    isParticipant?: (hook: RegisteredHook<K>) => boolean,
  ): Promise<unknown> {
    if (this.name !== 'agent_spawn') {
      throw new HelmxError('invalid_hook_invocation', `runAround only applies to agent_spawn (received ${this.name})`, 500, { hook: this.name });
    }
    assertHookPayload(this.name, payload);
    const hooks = this.entries().filter((h) => !isParticipant || isParticipant(h));

    const dispatchFrom = async (index: number, current: HookPayloadMap[K]): Promise<unknown> => {
      for (let i = index; i < hooks.length; i += 1) {
        const hook = hooks[i]!;
        let called = false, closed = false;
        let nextPromise: Promise<unknown> | undefined;
        const next = (request: HookPayloadMap[K]): Promise<unknown> => {
          if (closed) return Promise.reject(new HelmxError('invalid_hook_result', `Plugin ${hook.pluginId} ${this.name} hook cannot invoke next after handler settled`, 500, { pluginId: hook.pluginId, hook: this.name }));
          if (called) throw new HelmxError('invalid_hook_result', `Plugin ${hook.pluginId} agent_spawn hook cannot duplicate invoke next (continuation may run at most once)`, 500, { pluginId: hook.pluginId, hook: this.name });
          called = true;
          const finalPayload = request === undefined || request === current ? current : request;
          if (finalPayload !== current) assertHookPayload(this.name, finalPayload);
          return (nextPromise = dispatchFrom(i + 1, finalPayload as HookPayloadMap[K]));
        };
        let result: HookResult<HookPayloadMap[K]> | void;
        try {
          result = await (hook.handler as unknown as (p: HookPayloadMap[K], n: typeof next) => unknown)(current, next) as HookResult<HookPayloadMap[K]> | void;
        } catch (err) {
          if (nextPromise) await nextPromise.then(() => undefined, () => undefined);
          throw wrapHookError(hook.pluginId, this.name, err);
        } finally {
          closed = true;
        }
        if (nextPromise) {
          if (result && isObj(result) && result.action !== 'continue') {
            await nextPromise.then(() => undefined, () => undefined);
            throw new HelmxError('invalid_hook_result', `Plugin ${hook.pluginId} agent_spawn hook already invoked next and must not again return "${String((result as { action?: unknown }).action)}"`, 500, { pluginId: hook.pluginId, hook: this.name, result });
          }
          return nextPromise;
        }
        const normalized = this.normalizeResult(hook, result);
        if (!normalized) continue;
        if (normalized.action === 'transform') { current = normalized.value as HookPayloadMap[K]; continue; }
        if (normalized.action === 'block') {
          throw new HelmxError('hook_blocked', `Plugin ${hook.pluginId} agent_spawn hook blocked spawn: ${normalized.reason}`, 403, { pluginId: hook.pluginId, hook: this.name, reason: normalized.reason });
        }
        return normalized.result;
      }
      return defaultRun(current);
    };
    return dispatchFrom(0, payload);
  }
}
