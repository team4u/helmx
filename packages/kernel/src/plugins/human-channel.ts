/**
 * First-class Human Channel capability (`ctx.humanChannel(spec) -> HumanChannelHandle`):
 * validates spec/submit options, enforces epoch/lifecycle gating, verifies `ownedBy === 'human'`
 * up-front and synchronously at commit points, and stamps unforgeable `channel.pluginId`.
 */
import {
  HelmxError,
  isPlainObject,
  parseLocalizedText,
  parseNonEmptyLocalizedText,
  type AskAnswers,
  type AskSpec,
  type ConversationForkOptions,
  type ConversationInit,
  type ConversationInputChannel,
  type ConversationOwnership,
  type ConversationSummary,
  type HumanChannelHandle,
  type HumanChannelSpec,
  type HumanChannelSubmitOptions,
  type PluginHumanChannelInfo,
} from '@helmx/protocol';
import type { HostApiDependencies } from './host-api.js';
import { jsonClone } from './shared.js';
import type { PluginHostHumanChannelBackend, PluginState } from './types.js';

const CHANNEL_ICON_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_CHANNEL_META_STRING_LEN = 256;
const MAX_ASK_ANCESTRY_DEPTH = 32;
const VALID_ASK_STATUSES: ReadonlySet<string> = new Set(['pending', 'answered', 'cancelled', 'superseded']);
const VALID_WHEN_BUSY = new Set(['steer', 'followUp', 'reject']);
const VALID_WHEN_PENDING_ASK = new Set(['supersede', 'reject']);
const FORBIDDEN_SUBMIT_FIELDS = ['replaceFromEntryId', 'origin', 'channel', 'whenIdle', 'mutationGuard'] as const;

const failVal = (message: string, details?: Record<string, unknown>): never => {
  throw new HelmxError('validation_error', message, 400, details);
};
const assertVal = (cond: unknown, message: string, details?: Record<string, unknown>): void => {
  if (!cond) failVal(message, details);
};
const pickDefined = <T extends Record<string, unknown>>(obj: T): T =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;

function ignoreNotFound<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') return undefined;
    throw err;
  }
}

const resolveOwnershipSafe = (
  backend: Pick<HostApiDependencies['backend'], 'getConversationOwnership'>,
  conversationId: number,
): ConversationOwnership | undefined => ignoreNotFound(() => backend.getConversationOwnership(conversationId));

const readParentConversationIdSafe = (
  backend: Pick<HostApiDependencies['backend'], 'getConversation'>,
  conversationId: number,
): number | undefined =>
  ignoreNotFound(() => {
    const pid = backend.getConversation(conversationId).parentConversationId;
    return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  });

function collectAuthorizedAskConversationIds(
  backend: Pick<HostApiDependencies['backend'], 'listConversations' | 'getConversationOwnership'>,
  rootConversationId: number,
): number[] {
  const byParent = new Map<number, ConversationSummary[]>();
  for (const conv of backend.listConversations()) {
    const pid = conv.parentConversationId;
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) continue;
    let bucket = byParent.get(pid);
    if (!bucket) byParent.set(pid, (bucket = []));
    bucket.push(conv);
  }
  const authorized = [rootConversationId];
  const visited = new Set([rootConversationId]);
  let frontier = [rootConversationId];
  for (let depth = 0; depth < MAX_ASK_ANCESTRY_DEPTH && frontier.length > 0; depth += 1) {
    const next: number[] = [];
    for (const pid of frontier) {
      for (const child of byParent.get(pid) ?? []) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        if (resolveOwnershipSafe(backend, child.id) !== 'helmx') continue;
        authorized.push(child.id);
        next.push(child.id);
      }
    }
    frontier = next;
  }
  return authorized;
}

function isAuthorizedDescendantConversation(
  backend: Pick<HostApiDependencies['backend'], 'getConversation' | 'getConversationOwnership'>,
  rootConversationId: number,
  targetConversationId: number,
): boolean {
  if (targetConversationId === rootConversationId) return true;
  const visited = new Set([targetConversationId]);
  let cursorId = targetConversationId;
  for (let depth = 1; depth <= MAX_ASK_ANCESTRY_DEPTH; depth += 1) {
    if (resolveOwnershipSafe(backend, cursorId) !== 'helmx') return false;
    const parentId = readParentConversationIdSafe(backend, cursorId);
    if (parentId === undefined) return false;
    if (parentId === rootConversationId) return true;
    if (visited.has(parentId)) return false;
    visited.add(parentId);
    cursorId = parentId;
  }
  return false;
}

const invalidChannelSpec = (pluginId: string, message: string, field?: string): HelmxError =>
  new HelmxError('invalid_human_channel_spec', `Plugin ${pluginId} humanChannel ${message}`, 400, {
    pluginId,
    ...(field !== undefined ? { field } : {}),
  });

const assertPositiveConversationId = (conversationId: number): void =>
  assertVal(
    Number.isSafeInteger(conversationId) && conversationId > 0,
    `conversationId must be a positive safe integer (received ${String(conversationId)})`,
    { conversationId },
  );

function assertOptionalBoundedChannelString(
  raw: Record<string, unknown>,
  field: 'externalMessageId' | 'externalThreadId' | 'senderName',
): string | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  assertVal(
    typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_CHANNEL_META_STRING_LEN,
    `channel.submitInput ${field} must be a non-empty non-whitespace string (<= ${MAX_CHANNEL_META_STRING_LEN} chars)`,
    { field },
  );
  return value as string;
}

export function normalizeHumanChannelSpec(pluginId: string, spec: HumanChannelSpec): PluginHumanChannelInfo {
  if (!isPlainObject(spec)) throw invalidChannelSpec(pluginId, 'spec must be a plain object');
  const label = parseNonEmptyLocalizedText(spec.label);
  if (label === undefined) {
    throw invalidChannelSpec(pluginId, "label must be display copy (non-empty string or { en, 'zh-CN' } map with non-blank values)", 'label');
  }
  if (spec.icon !== undefined && (typeof spec.icon !== 'string' || !CHANNEL_ICON_PATTERN.test(spec.icon))) {
    throw invalidChannelSpec(pluginId, 'icon must be a lowercase kebab-case HelmxIcon name (e.g. message-circle)', 'icon');
  }
  const description = spec.description !== undefined ? parseLocalizedText(spec.description) : undefined;
  if (spec.description !== undefined && description === undefined) {
    throw invalidChannelSpec(pluginId, "description must be a valid LocalizedText (string or { en, 'zh-CN' } map)", 'description');
  }
  return pickDefined({
    label: jsonClone(label),
    icon: spec.icon,
    description: description !== undefined ? jsonClone(description) : undefined,
  });
}

export function normalizeHumanChannelSubmitOptions(
  pluginId: string,
  conversationId: number,
  text: string,
  opts?: HumanChannelSubmitOptions,
): {
  whenBusy?: 'steer' | 'followUp' | 'reject';
  whenPendingAsk?: 'supersede' | 'reject';
  attachments?: string[];
  requestId?: string;
  model?: string;
  thinkingLevel?: string;
  meta?: Record<string, unknown>;
  channel: ConversationInputChannel;
} {
  assertPositiveConversationId(conversationId);
  assertVal(typeof text === 'string', 'channel.submitInput text must be a string');
  if (opts === undefined) return { channel: { pluginId } };
  assertVal(isPlainObject(opts), 'channel.submitInput opts must be a plain object');
  const raw = opts as Record<string, unknown>;
  for (const field of FORBIDDEN_SUBMIT_FIELDS) {
    assertVal(raw[field] === undefined, `channel.submitInput does not allow caller-supplied ${field}`, { field });
  }
  assertVal(opts.whenBusy === undefined || VALID_WHEN_BUSY.has(opts.whenBusy), `channel.submitInput invalid whenBusy: ${String(opts.whenBusy)}`);
  assertVal(opts.whenPendingAsk === undefined || VALID_WHEN_PENDING_ASK.has(opts.whenPendingAsk), `channel.submitInput invalid whenPendingAsk: ${String(opts.whenPendingAsk)}`);
  assertVal(opts.requestId === undefined || (typeof opts.requestId === 'string' && opts.requestId.trim().length > 0), 'channel.submitInput requestId must be a non-empty string');
  assertVal(
    opts.attachments === undefined || (Array.isArray(opts.attachments) && opts.attachments.every((a) => typeof a === 'string' && a.trim().length > 0)),
    'channel.submitInput attachments must be an array of non-empty artifact IDs',
  );
  assertVal(opts.model === undefined || (typeof opts.model === 'string' && opts.model.trim().length > 0), 'channel.submitInput model must be a non-empty string');
  assertVal(opts.thinkingLevel === undefined || typeof opts.thinkingLevel === 'string', 'channel.submitInput thinkingLevel must be a string');
  assertVal(opts.meta === undefined || isPlainObject(opts.meta), 'channel.submitInput meta must be a plain object');

  const channel: ConversationInputChannel = pickDefined({
    pluginId,
    externalMessageId: assertOptionalBoundedChannelString(raw, 'externalMessageId'),
    externalThreadId: assertOptionalBoundedChannelString(raw, 'externalThreadId'),
    senderName: assertOptionalBoundedChannelString(raw, 'senderName'),
  });
  return pickDefined({
    whenBusy: opts.whenBusy,
    whenPendingAsk: opts.whenPendingAsk,
    attachments: opts.attachments !== undefined ? [...opts.attachments] : undefined,
    requestId: opts.requestId,
    model: opts.model,
    thinkingLevel: opts.thinkingLevel,
    meta: opts.meta,
    channel,
  });
}

export function createHumanChannelHandle(
  state: PluginState,
  epoch: number,
  deps: Pick<HostApiDependencies, 'backend' | 'tracker' | 'assertContextUsable'>,
): HumanChannelHandle {
  const pluginId = state.definition.id;
  const backend = deps.backend;

  const requireChannelBackend = (what: string, details?: Record<string, unknown>): PluginHostHumanChannelBackend => {
    deps.assertContextUsable(state, epoch, what);
    if (!backend.humanChannel) {
      throw new HelmxError('not_supported', `Current host has not wired the Human Channel port (${what})`, 501, details);
    }
    return backend.humanChannel;
  };

  const assertHumanConversation = (conversationId: number): void => {
    assertPositiveConversationId(conversationId);
    const currentOwnership = backend.getConversationOwnership(conversationId);
    if (currentOwnership !== 'human') {
      throw new HelmxError(
        'ownership_conflict',
        `Human channel ${pluginId} cannot operate on ${currentOwnership}-owned conversation ${conversationId}`,
        409,
        { pluginId, conversationId, currentOwnership, expectedOwnership: 'human' },
      );
    }
  };

  const commitGuard = (conversationId: number, what: string): (() => void) => () => {
    deps.assertContextUsable(state, epoch, what);
    assertHumanConversation(conversationId);
  };

  const runTracked = <T>(
    what: string,
    conversationId: number | undefined,
    op: (hc: PluginHostHumanChannelBackend) => Promise<T>,
  ): Promise<T> => {
    const hc = requireChannelBackend(what, conversationId !== undefined ? { conversationId } : undefined);
    if (conversationId !== undefined) assertHumanConversation(conversationId);
    return deps.tracker.withTask(pluginId, what, () => op(hc));
  };

  return {
    submitInput: async (conversationId, text, opts) => {
      const normalized = normalizeHumanChannelSubmitOptions(pluginId, conversationId, text, opts);
      return runTracked('channel.submitInput', conversationId, (hc) =>
        hc.submitInput(conversationId, text, { ...normalized, assertBeforeCommit: commitGuard(conversationId, 'channel.submitInput') }),
      );
    },

    waitForInput: async (conversationId, submissionId, signal) => {
      assertPositiveConversationId(conversationId);
      assertVal(typeof submissionId === 'string' && submissionId.trim().length > 0, 'channel.waitForInput submissionId must be a non-empty string');
      return runTracked('channel.waitForInput', conversationId, (hc) => hc.waitForInput(conversationId, submissionId, signal));
    },

    withdrawQueuedInput: async (conversationId, opts) => {
      assertVal(isPlainObject(opts), 'channel.withdrawQueuedInput opts must be a plain object');
      return runTracked('channel.withdrawQueuedInput', conversationId, (hc) =>
        hc.withdrawQueuedInput(conversationId, { submissionId: opts.submissionId }, commitGuard(conversationId, 'channel.withdrawQueuedInput')),
      );
    },

    continueConversation: (id) => runTracked('channel.continueConversation', id, (hc) => hc.continueConversation(id, commitGuard(id, 'channel.continueConversation'))),
    abortConversation: (id) => runTracked('channel.abortConversation', id, (hc) => hc.abortConversation(id, commitGuard(id, 'channel.abortConversation'))),
    resetConversation: (id, opts) => runTracked('channel.resetConversation', id, (hc) => hc.resetConversation(id, opts, commitGuard(id, 'channel.resetConversation'))),
    compactConversation: (id, opts) => runTracked('channel.compactConversation', id, (hc) => hc.compactConversation(id, opts, commitGuard(id, 'channel.compactConversation'))),

    createConversation: async (init) => {
      assertVal(init === undefined || isPlainObject(init), 'channel.createConversation init must be a plain object');
      assertVal(
        init === undefined || (init as Record<string, unknown>)['ownedBy'] === undefined,
        'channel.createConversation forces ownedBy to human and rejects caller-supplied ownedBy',
        { field: 'ownedBy' },
      );
      const forcedInit: ConversationInit = { ...((init ?? {}) as Omit<ConversationInit, 'ownedBy'>), ownedBy: 'human' };
      return runTracked('channel.createConversation', undefined, (hc) => hc.createConversation(forcedInit));
    },

    forkConversation: async (id, opts) => {
      assertVal(opts === undefined || isPlainObject(opts), 'channel.forkConversation opts must be a plain object');
      const raw = (opts ?? {}) as Record<string, unknown>;
      assertVal(raw['ownedBy'] === undefined && raw['parentConversationId'] === undefined, 'channel.forkConversation rejects caller-supplied ownedBy or parentConversationId');
      const forcedOpts: Pick<ConversationForkOptions, 'entryId' | 'title' | 'ownedBy'> = pickDefined({
        entryId: opts?.entryId,
        title: opts?.title,
        ownedBy: 'human' as const,
      });
      return runTracked('channel.forkConversation', id, (hc) => hc.forkConversation(id, forcedOpts));
    },

    updateConversation: async (conversationId, patch) => {
      assertVal(isPlainObject(patch), 'channel.updateConversation patch must be a plain object');
      return runTracked('channel.updateConversation', conversationId, (hc) =>
        hc.updateConversation(conversationId, patch, commitGuard(conversationId, 'channel.updateConversation')),
      );
    },

    listAsks: (conversationId, status, opts) => {
      const hc = requireChannelBackend('channel.listAsks', { conversationId });
      assertHumanConversation(conversationId);
      assertVal(status === undefined || (typeof status === 'string' && VALID_ASK_STATUSES.has(status)), `channel.listAsks invalid status: ${String(status)}`, { status });
      assertVal(opts === undefined || isPlainObject(opts), 'channel.listAsks opts must be a plain object');
      assertVal(opts?.includeDescendants === undefined || typeof opts.includeDescendants === 'boolean', 'channel.listAsks includeDescendants must be a boolean', {
        includeDescendants: opts?.includeDescendants,
      });
      if (!opts?.includeDescendants) return structuredClone(hc.listAsks(conversationId, status)) as AskSpec[];
      const merged = collectAuthorizedAskConversationIds(backend, conversationId).flatMap((cid) => hc.listAsks(cid, status));
      merged.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      return structuredClone(merged) as AskSpec[];
    },

    answerAsk: async (conversationId, askId, answers, opts) => {
      assertPositiveConversationId(conversationId);
      assertVal(typeof askId === 'string' && askId.trim().length > 0, 'channel.answerAsk askId must be a non-empty string');
      assertVal(isPlainObject(answers), 'channel.answerAsk answers must be a plain object');
      assertVal(opts === undefined || isPlainObject(opts), 'channel.answerAsk opts must be a plain object');
      assertVal(
        opts?.expectedStateSeq === undefined || (Number.isSafeInteger(opts.expectedStateSeq) && opts.expectedStateSeq >= 0),
        'channel.answerAsk expectedStateSeq must be a non-negative safe integer',
        { expectedStateSeq: opts?.expectedStateSeq },
      );
      return runTracked('channel.answerAsk', conversationId, async (hc) => {
        const ask = hc.getAsk(askId);
        if (!ask) throw new HelmxError('not_found', `AskDoc not found: ${askId}`, 404, { askId, conversationId });
        if (ask.conversationId !== conversationId && !isAuthorizedDescendantConversation(backend, conversationId, ask.conversationId)) {
          throw new HelmxError(
            'ask_conversation_mismatch',
            `AskDoc ${askId} does not belong to conversation ${conversationId} or its authorized helmx descendants (owner: ${ask.conversationId})`,
            403,
            { askId, expectedConversationId: conversationId, actualConversationId: ask.conversationId },
          );
        }
        commitGuard(conversationId, 'channel.answerAsk')();
        await hc.answerAsk(askId, answers as AskAnswers, opts?.expectedStateSeq);
      });
    },
  };
}
