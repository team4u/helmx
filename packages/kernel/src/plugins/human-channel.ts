/**
 * First-class Human Channel capability (`ctx.humanChannel(spec) -> HumanChannelHandle`).
 *
 * Responsibilities:
 * - Boundary validation for `HumanChannelSpec` (`label` / `icon` / `description`) and `submitInput` options;
 * - Epoch/lifecycle gating on every handle method (no `stopWindow` bypass);
 * - Strict `ownedBy === 'human'` verification both up-front and synchronously at commit points
 *   (`assertBeforeCommit`), plus cross-conversation Ask verification (`ask_conversation_mismatch`);
 * - Host-stamped unforgeable `ConversationInputChannel` provenance (`pluginId` bound to declaring plugin).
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

function resolveOwnershipSafe(
  backend: Pick<HostApiDependencies['backend'], 'getConversationOwnership'>,
  conversationId: number,
): ConversationOwnership | undefined {
  try {
    return backend.getConversationOwnership(conversationId);
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') {
      return undefined;
    }
    throw err;
  }
}

function readParentConversationIdSafe(
  backend: Pick<HostApiDependencies['backend'], 'getConversation'>,
  conversationId: number,
): number | undefined {
  try {
    const conv = backend.getConversation(conversationId);
    const parentId = conv.parentConversationId;
    return typeof parentId === 'number' && Number.isSafeInteger(parentId) && parentId > 0 ? parentId : undefined;
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') {
      return undefined;
    }
    throw err;
  }
}

/**
 * BFS-collects `rootConversationId` and its cycle-safe `ownedBy === 'helmx'` descendant IDs
 * up to `MAX_ASK_ANCESTRY_DEPTH` hops, never crossing intermediate `'human'` conversations.
 */
function collectAuthorizedAskConversationIds(
  backend: Pick<HostApiDependencies['backend'], 'listConversations' | 'getConversationOwnership'>,
  rootConversationId: number,
): number[] {
  const byParent = new Map<number, ConversationSummary[]>();
  for (const conv of backend.listConversations()) {
    const parentId = conv.parentConversationId;
    if (typeof parentId !== 'number' || !Number.isSafeInteger(parentId) || parentId <= 0) continue;
    let bucket = byParent.get(parentId);
    if (bucket === undefined) {
      bucket = [];
      byParent.set(parentId, bucket);
    }
    bucket.push(conv);
  }

  const authorized: number[] = [rootConversationId];
  const visited = new Set<number>([rootConversationId]);
  let frontier: number[] = [rootConversationId];

  for (let depth = 0; depth < MAX_ASK_ANCESTRY_DEPTH && frontier.length > 0; depth += 1) {
    const nextFrontier: number[] = [];
    for (const parentId of frontier) {
      const children = byParent.get(parentId);
      if (children === undefined) continue;
      for (const child of children) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        const ownership = resolveOwnershipSafe(backend, child.id);
        if (ownership !== 'helmx') continue;
        authorized.push(child.id);
        nextFrontier.push(child.id);
      }
    }
    frontier = nextFrontier;
  }

  return authorized;
}

/**
 * Walks parent pointers up from `targetConversationId` toward `rootConversationId` (up to `MAX_ASK_ANCESTRY_DEPTH` hops).
 * Every intermediate node (including `targetConversationId` when !== root) must be `'helmx'`-owned.
 */
function isAuthorizedDescendantConversation(
  backend: Pick<HostApiDependencies['backend'], 'getConversation' | 'getConversationOwnership'>,
  rootConversationId: number,
  targetConversationId: number,
): boolean {
  if (targetConversationId === rootConversationId) return true;
  const visited = new Set<number>([targetConversationId]);
  let cursorId = targetConversationId;

  for (let depth = 1; depth <= MAX_ASK_ANCESTRY_DEPTH; depth += 1) {
    const ownership = resolveOwnershipSafe(backend, cursorId);
    if (ownership !== 'helmx') return false;
    const parentId = readParentConversationIdSafe(backend, cursorId);
    if (parentId === undefined) return false;
    if (parentId === rootConversationId) return true;
    if (visited.has(parentId)) return false;
    visited.add(parentId);
    cursorId = parentId;
  }

  return false;
}

function invalidChannelSpec(pluginId: string, message: string, field?: string): HelmxError {
  return new HelmxError(
    'invalid_human_channel_spec',
    `Plugin ${pluginId} humanChannel ${message}`,
    400,
    { pluginId, ...(field !== undefined ? { field } : {}) },
  );
}

function assertPositiveConversationId(conversationId: number): void {
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
    throw new HelmxError(
      'validation_error',
      `conversationId must be a positive safe integer (received ${String(conversationId)})`,
      400,
      { conversationId },
    );
  }
}

function assertOptionalBoundedChannelString(
  raw: Record<string, unknown>,
  field: 'externalMessageId' | 'externalThreadId' | 'senderName',
): string | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > MAX_CHANNEL_META_STRING_LEN
  ) {
    throw new HelmxError(
      'validation_error',
      `channel.submitInput ${field} must be a non-empty non-whitespace string (<= ${MAX_CHANNEL_META_STRING_LEN} chars)`,
      400,
      { field },
    );
  }
  return value;
}

/** Validates and normalizes `ctx.humanChannel(spec)` at plugin definition time. */
export function normalizeHumanChannelSpec(
  pluginId: string,
  spec: HumanChannelSpec,
): PluginHumanChannelInfo {
  if (!isPlainObject(spec)) {
    throw invalidChannelSpec(pluginId, 'spec must be a plain object');
  }
  const label = parseNonEmptyLocalizedText(spec.label);
  if (label === undefined) {
    throw invalidChannelSpec(
      pluginId,
      "label must be display copy (non-empty string or { en, 'zh-CN' } map with non-blank values)",
      'label',
    );
  }
  let icon: string | undefined;
  if (spec.icon !== undefined) {
    if (typeof spec.icon !== 'string' || !CHANNEL_ICON_PATTERN.test(spec.icon)) {
      throw invalidChannelSpec(
        pluginId,
        'icon must be a lowercase kebab-case HelmxIcon name (e.g. message-circle)',
        'icon',
      );
    }
    icon = spec.icon;
  }
  let description: PluginHumanChannelInfo['description'];
  if (spec.description !== undefined) {
    description = parseLocalizedText(spec.description);
    if (description === undefined) {
      throw invalidChannelSpec(
        pluginId,
        "description must be a valid LocalizedText (string or { en, 'zh-CN' } map)",
        'description',
      );
    }
  }
  return {
    label: jsonClone(label),
    ...(icon !== undefined ? { icon } : {}),
    ...(description !== undefined ? { description: jsonClone(description) } : {}),
  };
}

/** Validates `HumanChannelHandle.submitInput` options and stamps unforgeable `channel.pluginId`. */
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
  if (typeof text !== 'string') {
    throw new HelmxError('validation_error', 'channel.submitInput text must be a string', 400);
  }
  if (opts === undefined) {
    return { channel: { pluginId } };
  }
  if (!isPlainObject(opts)) {
    throw new HelmxError('validation_error', 'channel.submitInput opts must be a plain object', 400);
  }
  const raw = opts as Record<string, unknown>;
  for (const forbidden of ['replaceFromEntryId', 'origin', 'channel', 'whenIdle', 'mutationGuard'] as const) {
    if (raw[forbidden] !== undefined) {
      throw new HelmxError(
        'validation_error',
        `channel.submitInput does not allow caller-supplied ${forbidden}`,
        400,
        { field: forbidden },
      );
    }
  }
  if (
    opts.whenBusy !== undefined &&
    opts.whenBusy !== 'steer' &&
    opts.whenBusy !== 'followUp' &&
    opts.whenBusy !== 'reject'
  ) {
    throw new HelmxError(
      'validation_error',
      `channel.submitInput invalid whenBusy: ${String(opts.whenBusy)}`,
      400,
    );
  }
  if (
    opts.whenPendingAsk !== undefined &&
    opts.whenPendingAsk !== 'supersede' &&
    opts.whenPendingAsk !== 'reject'
  ) {
    throw new HelmxError(
      'validation_error',
      `channel.submitInput invalid whenPendingAsk: ${String(opts.whenPendingAsk)}`,
      400,
    );
  }
  if (opts.requestId !== undefined && (typeof opts.requestId !== 'string' || opts.requestId.trim().length === 0)) {
    throw new HelmxError('validation_error', 'channel.submitInput requestId must be a non-empty string', 400);
  }
  if (
    opts.attachments !== undefined &&
    (!Array.isArray(opts.attachments) || opts.attachments.some((a) => typeof a !== 'string' || a.trim().length === 0))
  ) {
    throw new HelmxError(
      'validation_error',
      'channel.submitInput attachments must be an array of non-empty artifact IDs',
      400,
    );
  }
  if (opts.model !== undefined && (typeof opts.model !== 'string' || opts.model.trim().length === 0)) {
    throw new HelmxError('validation_error', 'channel.submitInput model must be a non-empty string', 400);
  }
  if (opts.thinkingLevel !== undefined && typeof opts.thinkingLevel !== 'string') {
    throw new HelmxError('validation_error', 'channel.submitInput thinkingLevel must be a string', 400);
  }
  if (opts.meta !== undefined && !isPlainObject(opts.meta)) {
    throw new HelmxError('validation_error', 'channel.submitInput meta must be a plain object', 400);
  }
  const externalMessageId = assertOptionalBoundedChannelString(raw, 'externalMessageId');
  const externalThreadId = assertOptionalBoundedChannelString(raw, 'externalThreadId');
  const senderName = assertOptionalBoundedChannelString(raw, 'senderName');
  const channel: ConversationInputChannel = {
    pluginId,
    ...(externalMessageId !== undefined ? { externalMessageId } : {}),
    ...(externalThreadId !== undefined ? { externalThreadId } : {}),
    ...(senderName !== undefined ? { senderName } : {}),
  };
  return {
    ...(opts.whenBusy !== undefined ? { whenBusy: opts.whenBusy } : {}),
    ...(opts.whenPendingAsk !== undefined ? { whenPendingAsk: opts.whenPendingAsk } : {}),
    ...(opts.attachments !== undefined ? { attachments: [...opts.attachments] } : {}),
    ...(opts.requestId !== undefined ? { requestId: opts.requestId } : {}),
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    ...(opts.thinkingLevel !== undefined ? { thinkingLevel: opts.thinkingLevel } : {}),
    ...(opts.meta !== undefined ? { meta: opts.meta } : {}),
    channel,
  };
}

/**
 * Constructs a `HumanChannelHandle` bound to `pluginId` and the current activation `epoch`.
 * Disabled/reloaded/disposed handles fail immediately with `409 plugin_context_expired`.
 */
export function createHumanChannelHandle(
  state: PluginState,
  epoch: number,
  deps: Pick<HostApiDependencies, 'backend' | 'tracker' | 'assertContextUsable'>,
): HumanChannelHandle {
  const pluginId = state.definition.id;
  const backend = deps.backend;

  const assertChannelUsable = (what: string): void => {
    deps.assertContextUsable(state, epoch, what);
  };

  const requireChannelBackend = (what: string, details?: Record<string, unknown>): PluginHostHumanChannelBackend => {
    assertChannelUsable(what);
    if (backend.humanChannel === undefined) {
      throw new HelmxError(
        'not_supported',
        `Current host has not wired the Human Channel port (${what})`,
        501,
        details,
      );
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
        {
          pluginId,
          conversationId,
          currentOwnership,
          expectedOwnership: 'human',
        },
      );
    }
  };

  const commitGuard = (conversationId: number, what: string): (() => void) => () => {
    assertChannelUsable(what);
    assertHumanConversation(conversationId);
  };

  const runTracked = <T>(
    what: string,
    conversationId: number | undefined,
    op: (hc: PluginHostHumanChannelBackend) => Promise<T>,
  ): Promise<T> => {
    const hc = requireChannelBackend(what, conversationId !== undefined ? { conversationId } : undefined);
    if (conversationId !== undefined) {
      assertHumanConversation(conversationId);
    }
    return deps.tracker.withTask(pluginId, what, () => op(hc));
  };

  return {
    submitInput: async (conversationId, text, opts) => {
      const normalized = normalizeHumanChannelSubmitOptions(pluginId, conversationId, text, opts);
      return runTracked('channel.submitInput', conversationId, (hc) =>
        hc.submitInput(conversationId, text, {
          ...normalized,
          assertBeforeCommit: commitGuard(conversationId, 'channel.submitInput'),
        }),
      );
    },

    waitForInput: async (conversationId, submissionId, signal) => {
      assertPositiveConversationId(conversationId);
      if (typeof submissionId !== 'string' || submissionId.trim().length === 0) {
        throw new HelmxError('validation_error', 'channel.waitForInput submissionId must be a non-empty string', 400);
      }
      return runTracked('channel.waitForInput', conversationId, (hc) =>
        hc.waitForInput(conversationId, submissionId, signal),
      );
    },

    withdrawQueuedInput: async (conversationId, opts) => {
      if (!isPlainObject(opts)) {
        throw new HelmxError('validation_error', 'channel.withdrawQueuedInput opts must be a plain object', 400);
      }
      return runTracked('channel.withdrawQueuedInput', conversationId, (hc) =>
        hc.withdrawQueuedInput(
          conversationId,
          { submissionId: opts.submissionId },
          commitGuard(conversationId, 'channel.withdrawQueuedInput'),
        ),
      );
    },

    continueConversation: async (conversationId) =>
      runTracked('channel.continueConversation', conversationId, (hc) =>
        hc.continueConversation(conversationId, commitGuard(conversationId, 'channel.continueConversation')),
      ),

    abortConversation: async (conversationId) =>
      runTracked('channel.abortConversation', conversationId, (hc) =>
        hc.abortConversation(conversationId, commitGuard(conversationId, 'channel.abortConversation')),
      ),

    resetConversation: async (conversationId, opts) =>
      runTracked('channel.resetConversation', conversationId, (hc) =>
        hc.resetConversation(conversationId, opts, commitGuard(conversationId, 'channel.resetConversation')),
      ),

    compactConversation: async (conversationId, opts) =>
      runTracked('channel.compactConversation', conversationId, (hc) =>
        hc.compactConversation(conversationId, opts, commitGuard(conversationId, 'channel.compactConversation')),
      ),

    createConversation: async (init) => {
      if (init !== undefined && !isPlainObject(init)) {
        throw new HelmxError('validation_error', 'channel.createConversation init must be a plain object', 400);
      }
      if (init !== undefined && (init as Record<string, unknown>)['ownedBy'] !== undefined) {
        throw new HelmxError(
          'validation_error',
          'channel.createConversation forces ownedBy to human and rejects caller-supplied ownedBy',
          400,
          { field: 'ownedBy' },
        );
      }
      const forcedInit: ConversationInit = {
        ...((init ?? {}) as Omit<ConversationInit, 'ownedBy'>),
        ownedBy: 'human',
      };
      return runTracked('channel.createConversation', undefined, (hc) => hc.createConversation(forcedInit));
    },

    forkConversation: async (id, opts) => {
      if (opts !== undefined && !isPlainObject(opts)) {
        throw new HelmxError('validation_error', 'channel.forkConversation opts must be a plain object', 400);
      }
      const raw = (opts ?? {}) as Record<string, unknown>;
      if (raw['ownedBy'] !== undefined || raw['parentConversationId'] !== undefined) {
        throw new HelmxError(
          'validation_error',
          'channel.forkConversation rejects caller-supplied ownedBy or parentConversationId',
          400,
        );
      }
      const forcedOpts: Pick<ConversationForkOptions, 'entryId' | 'title' | 'ownedBy'> = {
        ...(opts?.entryId !== undefined ? { entryId: opts.entryId } : {}),
        ...(opts?.title !== undefined ? { title: opts.title } : {}),
        ownedBy: 'human',
      };
      return runTracked('channel.forkConversation', id, (hc) => hc.forkConversation(id, forcedOpts));
    },

    updateConversation: async (conversationId, patch) => {
      if (!isPlainObject(patch)) {
        throw new HelmxError('validation_error', 'channel.updateConversation patch must be a plain object', 400);
      }
      return runTracked('channel.updateConversation', conversationId, (hc) =>
        hc.updateConversation(
          conversationId,
          patch,
          commitGuard(conversationId, 'channel.updateConversation'),
        ),
      );
    },

    listAsks: (conversationId, status, opts) => {
      const hc = requireChannelBackend('channel.listAsks', { conversationId });
      assertHumanConversation(conversationId);
      if (status !== undefined && (typeof status !== 'string' || !VALID_ASK_STATUSES.has(status))) {
        throw new HelmxError(
          'validation_error',
          `channel.listAsks invalid status: ${String(status)}`,
          400,
          { status },
        );
      }
      if (opts !== undefined && !isPlainObject(opts)) {
        throw new HelmxError('validation_error', 'channel.listAsks opts must be a plain object', 400);
      }
      if (opts?.includeDescendants !== undefined && typeof opts.includeDescendants !== 'boolean') {
        throw new HelmxError(
          'validation_error',
          'channel.listAsks includeDescendants must be a boolean',
          400,
          { includeDescendants: opts.includeDescendants },
        );
      }
      if (!opts?.includeDescendants) {
        return structuredClone(hc.listAsks(conversationId, status)) as AskSpec[];
      }
      const conversationIds = collectAuthorizedAskConversationIds(backend, conversationId);
      const merged: AskSpec[] = [];
      for (const cid of conversationIds) {
        merged.push(...hc.listAsks(cid, status));
      }
      merged.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      return structuredClone(merged) as AskSpec[];
    },

    answerAsk: async (conversationId, askId, answers, opts) => {
      assertPositiveConversationId(conversationId);
      if (typeof askId !== 'string' || askId.trim().length === 0) {
        throw new HelmxError('validation_error', 'channel.answerAsk askId must be a non-empty string', 400);
      }
      if (!isPlainObject(answers)) {
        throw new HelmxError('validation_error', 'channel.answerAsk answers must be a plain object', 400);
      }
      if (opts !== undefined && !isPlainObject(opts)) {
        throw new HelmxError('validation_error', 'channel.answerAsk opts must be a plain object', 400);
      }
      if (
        opts?.expectedStateSeq !== undefined &&
        (!Number.isSafeInteger(opts.expectedStateSeq) || opts.expectedStateSeq < 0)
      ) {
        throw new HelmxError(
          'validation_error',
          `channel.answerAsk expectedStateSeq must be a non-negative safe integer`,
          400,
          { expectedStateSeq: opts.expectedStateSeq },
        );
      }
      return runTracked('channel.answerAsk', conversationId, async (hc) => {
        const ask = hc.getAsk(askId);
        if (ask === undefined) {
          throw new HelmxError('not_found', `AskDoc not found: ${askId}`, 404, { askId, conversationId });
        }
        if (
          ask.conversationId !== conversationId &&
          !isAuthorizedDescendantConversation(backend, conversationId, ask.conversationId)
        ) {
          throw new HelmxError(
            'ask_conversation_mismatch',
            `AskDoc ${askId} does not belong to conversation ${conversationId} or its authorized helmx descendants (owner: ${ask.conversationId})`,
            403,
            {
              askId,
              expectedConversationId: conversationId,
              actualConversationId: ask.conversationId,
            },
          );
        }
        commitGuard(conversationId, 'channel.answerAsk')();
        await hc.answerAsk(askId, answers as AskAnswers, opts?.expectedStateSeq);
      });
    },
  };
}
