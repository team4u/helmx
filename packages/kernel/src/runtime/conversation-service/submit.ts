/**
 * ConversationSubmit: the top-level input submission orchestration of ConversationService (submitInput).
 *
 * Pipeline order (every step is a deliberate chokepoint; keep the order when editing):
 *   writability + open guard + whenPendingAsk shape validation → conversation existence → requestId idempotency
 *   (durable submissionByRequest: an already-committed requestId returns its submissionId with zero side effects)
 *   → attachment shape validation → effective model resolution + disabled-model preflight → fast pending-ask
 *   pre-check (whenPendingAsk=reject) → replace-target validation → attachment authorization → input hook
 *   pipeline (prepareInput) → guarded re-check → content assembly → commit path:
 *     - replaceFromEntryId: history-edit mutex, target-still-current + pending-ask assertions around the rewrite;
 *     - mutationGuard: per-conversation mutation gate (serialize with guarded abort/reset/compact/delete);
 *     - whenPendingAsk=reject: re-check before commit and synchronously at the commit point, title derivation
 *       deferred until after commit so a 409 leaves zero side effects;
 *     - plain: title derived before commit, pending asks superseded after a successful human (non-reject) submit.
 */

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Models } from '@earendil-works/pi-ai'
import { InboxDoc, LiveDoc, type EntryId, type Harness } from '@earendil-works/pi-durable'
import type {
  ArtifactMetadata,
  ConversationInput,
  ConversationSummary,
  GuardedMutationExpectation,
  PluginContextResolver,
  PromptModelScope,
} from '@helmx/protocol'
import {
  HelmxError,
  MODEL_TIER_PREFIX,
  PROMPT_MODEL_SCOPES,
  formatSkillFilesIndex,
  parseLeadingSkillInvocations,
} from '@helmx/protocol'
import { FileNotFoundError } from '@helmx/env-io'
import { contextReferencesViolation } from '../../shared/conversation-shape.js'
import { resolveContextReferencesBlock } from '../context-references.js'
import type { ConversationFileContent } from '../workspace-files.js'
import { THINKING_LEVELS, type ResolvedModelRef } from '../models.js'
import type { ConversationAttachments } from '../conversation-attachments.js'
import type { ConversationInputPipeline } from '../conversation-input.js'
import type { SubmitInputOptions } from '../conversation-input.js'
import { requireConv } from '../conversation-require.js'
import type { ConversationRewind } from '../conversation-rewind.js'
import { loadTurnInputsSince } from '../conversation-tracker-helpers.js'
import type { HelmxStore } from '../store.js'
import { asConversationId, getSdkConversation } from '../sdk-ids.js'

export interface ConversationSubmitHost {
  readonly harness: Harness
  readonly store: HelmxStore
  readonly rewind: ConversationRewind
  readonly inputPipeline: ConversationInputPipeline
  readonly resolveAuthorizedAttachments: ConversationAttachments['resolveAuthorizedAttachments']
  readonly buildAttachmentContent: ConversationAttachments['buildAttachmentContent']
  /** Model resolution chain (profile / override → effective model details). */
  readonly resolveEffectiveModelDetails: (
    override: string | undefined,
    profileId: string,
  ) => Promise<ResolvedModelRef | undefined>
  readonly resolveModelRef?: (ref: string) => ResolvedModelRef
  readonly parseModelRefOrThrow: (ref: string) => { provider: string; modelId: string }
  readonly models: () => Models
  /** Disabled-model preflight check (ModelRegistry.assertModelEnabled). */
  readonly assertModelEnabled: (provider: string, modelId: string) => void
  /** Live busy/compaction probes for one-turn model/thinking override guard. */
  readonly isConversationBusy: (id: number) => boolean
  readonly isCompacting: (id: number) => boolean
  /** Transient runtime model switcher (supports `{ resetOnRunEnd: true }` and `null` rollback). */
  readonly setConversationRuntimeModel: (
    id: number,
    target: { model: string; thinkingLevel?: string; resetOnRunEnd?: boolean } | null,
    opts?: { insideMutationGate?: boolean },
  ) => Promise<ConversationSummary>
  /** Persistent session model/thinking switcher for `modelScope: 'session'`. */
  readonly applySessionModelPatch: (
    id: number,
    patch: { model?: string; thinkingLevel?: string },
    opts?: { insideMutationGate?: boolean },
  ) => Promise<ConversationSummary>
  /** Supersede pending asks when direct human input arrives (host injects idempotent ask settlement). */
  readonly supersedePendingAsks: ((id: number) => Promise<void>) | undefined
  /** Pending AskDoc IDs for `whenPendingAsk: 'reject'` atomic checks (falls back to the store when omitted). */
  readonly listPendingAskIds: ((id: number) => string[]) | undefined
  /** Writability guard (throws fatal storage error or runtime_closed when kernel cannot accept mutations). */
  readonly assertWritable: () => void
  /** Context-open guard (rejects submissions against a closed context). */
  readonly assertOpen: () => void
  /** Synchronous ownership / CAS re-check (guarded-mutations.ts). */
  readonly assertMutationGuard: (id: number, guard: GuardedMutationExpectation) => void
  /** Per-conversation mutation gate shared with guarded abort / reset / compact / delete. */
  readonly withMutationGate: <T>(id: number, op: () => Promise<T>) => Promise<T>
  /** Deleting barrier guard (rejects 404 once deletion subtree is reserved). */
  readonly assertNotDeleting: (id: number) => void
  /** Stage original logical-turn inputs immediately before `continue` admission. */
  readonly stageContinueInputs: (id: number, inputs: ReadonlyArray<ConversationInput>) => void
  /** Clear staged `continue` inputs on failed/aborted commit attempt. */
  readonly clearStagedContinueInputs: (id: number) => void
  /** First entry ID of the latest failed run (`pi.live.runFailure.first`), if recorded. */
  readonly lastRunFailureFirst: (id: number) => number | undefined
  /** Scoped skill loader for server-side `/skill:<id> [/skill:<id> ...]` inline expansion on human inputs. */
  readonly loadSkillForConversation?: (
    conversationId: number,
    input: { skillId: string; path?: string },
  ) => Promise<{ text: string; references?: readonly string[] }>
  /** Conversation summary reader for context reference resolution. */
  readonly getConversationSummary?: (id: number) => ConversationSummary
  /** Artifact metadata reader for `core:conversation` pointer references. */
  readonly listConversationArtifacts?: (id: number) => Promise<ReadonlyArray<ArtifactMetadata>> | ReadonlyArray<ArtifactMetadata>
  /** Workspace file reader for `core:workspace` context references. */
  readonly readConversationFile?: (
    id: number,
    rawPath: string,
    signal?: AbortSignal,
  ) => Promise<ConversationFileContent>
  /** Active plugin lookup for `helmx.context-resolver` capability providers. */
  readonly resolvePluginContextResolver?: (provider: string) => PluginContextResolver | undefined
  /** Secret redactor applied to expanded skill text and reference lists. */
  readonly redact: (text: string) => string
}

interface NormalizedSubmitModelOverrides {
  readonly trimmedOneTurnModel: string | undefined
  readonly normalizedOneTurnThinking: string | undefined
  readonly hasModelOverride: boolean
  readonly effectiveModelScope: PromptModelScope
}

function normalizeSubmitModelOverrides(opts: SubmitInputOptions | undefined): NormalizedSubmitModelOverrides {
  if (
    opts?.whenPendingAsk !== undefined &&
    opts.whenPendingAsk !== 'supersede' &&
    opts.whenPendingAsk !== 'reject'
  ) {
    throw new HelmxError(
      'validation_error',
      `invalid whenPendingAsk: expected 'supersede' | 'reject', got ${String(opts.whenPendingAsk)}`,
      400,
    )
  }
  if (opts?.model !== undefined && (typeof opts.model !== 'string' || opts.model.trim() === '')) {
    throw new HelmxError('validation_error', 'model must be a non-empty model reference string', 400)
  }
  const trimmedOneTurnModel = opts?.model?.trim()
  let normalizedOneTurnThinking: string | undefined
  if (opts?.thinkingLevel !== undefined) {
    if (typeof opts.thinkingLevel !== 'string') {
      throw new HelmxError('validation_error', 'thinkingLevel must be a string when provided', 400)
    }
    const trimmedLevel = opts.thinkingLevel.trim()
    if (trimmedLevel !== '' && !THINKING_LEVELS.has(trimmedLevel)) {
      throw new HelmxError(
        'validation_error',
        `invalid thinkingLevel '${trimmedLevel}'; valid values: ${[...THINKING_LEVELS].join(' | ')}`,
        400,
      )
    }
    normalizedOneTurnThinking = trimmedLevel
  }
  let normalizedModelScope: PromptModelScope | undefined
  if (opts?.modelScope !== undefined) {
    if (typeof opts.modelScope !== 'string' || !(PROMPT_MODEL_SCOPES as readonly string[]).includes(opts.modelScope)) {
      throw new HelmxError(
        'validation_error',
        `invalid modelScope: expected 'nextTurn' | 'session', got ${String(opts.modelScope)}`,
        400,
      )
    }
    normalizedModelScope = opts.modelScope
  }
  const hasModelOverride = trimmedOneTurnModel !== undefined || normalizedOneTurnThinking !== undefined
  if (normalizedModelScope !== undefined && !hasModelOverride) {
    throw new HelmxError('validation_error', 'modelScope requires model or thinkingLevel', 400)
  }
  return {
    trimmedOneTurnModel,
    normalizedOneTurnThinking,
    hasModelOverride,
    effectiveModelScope: normalizedModelScope ?? 'nextTurn',
  }
}

export class ConversationSubmit {
  constructor(private readonly host: ConversationSubmitHost) {}

  async submitInput(
    id: number,
    text: string,
    opts?: SubmitInputOptions,
  ): Promise<{ submissionId: string }> {
    const { host } = this
    host.assertWritable()
    host.assertOpen()
    const {
      trimmedOneTurnModel,
      normalizedOneTurnThinking,
      hasModelOverride,
      effectiveModelScope,
    } = normalizeSubmitModelOverrides(opts)

    host.assertNotDeleting(id)
    const convMeta = requireConv(host.store, id)
    const conversation = await getSdkConversation(host.harness, id, BACKGROUND_CONTEXT)
    if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
    host.assertNotDeleting(id)

    if (opts?.requestId !== undefined) {
      if (typeof opts.requestId !== 'string' || opts.requestId.trim() === '') {
        throw new HelmxError('validation_error', 'internal requestId must be a non-empty string', 400)
      }
      const reqId = opts.requestId
      const previous = await host.harness.commit(
        (tx) => tx.submissionByRequest(asConversationId(id), reqId),
        BACKGROUND_CONTEXT,
      )
      host.assertNotDeleting(id)
      if (previous !== undefined) return { submissionId: String(previous.id) }
    }
    if (opts?.attachments !== undefined) {
      if (
        !Array.isArray(opts.attachments) ||
        opts.attachments.some((a) => typeof a !== 'string' || a.length === 0)
      ) {
        throw new HelmxError(
          'validation_error',
          'attachments must be an array of non-empty artifact ID strings',
          400,
          { conversationId: id },
        )
      }
    }
    if (opts?.references !== undefined) {
      const refViolation = contextReferencesViolation(opts.references)
      if (refViolation !== null) {
        throw new HelmxError(
          'validation_error',
          `invalid references: ${refViolation}`,
          400,
          { conversationId: id },
        )
      }
    }

    if (hasModelOverride) {
      this.assertIdleForOneTurnOverride(id)
    }

    const effectiveDetails = await this.resolveConfiguredModelForTurn(
      id,
      convMeta,
      trimmedOneTurnModel === undefined,
    )

    let oneTurnTarget: { model: string; thinkingLevel?: string; resetOnRunEnd: true } | undefined
    let sessionPatch: { model?: string; thinkingLevel?: string } | undefined
    if (hasModelOverride) {
      if (trimmedOneTurnModel !== undefined) {
        const resolvedOneTurn: ResolvedModelRef =
          host.resolveModelRef !== undefined
            ? host.resolveModelRef(trimmedOneTurnModel)
            : (() => {
                const parts = host.parseModelRefOrThrow(trimmedOneTurnModel)
                return { ...parts, canonicalRef: `${parts.provider}/${parts.modelId}` }
              })()
        if (!host.models().getModel(resolvedOneTurn.provider, resolvedOneTurn.modelId)) {
          throw new HelmxError(
            'model_not_found',
            `Runtime model '${resolvedOneTurn.canonicalRef}' is not available in the model catalog`,
            404,
            { model: trimmedOneTurnModel },
          )
        }
        if (resolvedOneTurn.tierId !== undefined) {
          host.assertModelEnabled(MODEL_TIER_PREFIX, resolvedOneTurn.tierId)
        } else {
          host.assertModelEnabled(resolvedOneTurn.provider, resolvedOneTurn.modelId)
        }
        if (effectiveModelScope === 'nextTurn') {
          oneTurnTarget = {
            model: trimmedOneTurnModel,
            ...(normalizedOneTurnThinking !== undefined ? { thinkingLevel: normalizedOneTurnThinking } : {}),
            resetOnRunEnd: true,
          }
        }
      } else if (effectiveDetails !== undefined) {
        if (!host.models().getModel(effectiveDetails.provider, effectiveDetails.modelId)) {
          throw new HelmxError(
            'model_not_found',
            `Runtime model '${effectiveDetails.canonicalRef}' is not available in the model catalog`,
            404,
            { model: effectiveDetails.canonicalRef },
          )
        }
        if (effectiveModelScope === 'nextTurn') {
          oneTurnTarget = {
            model: effectiveDetails.canonicalRef,
            thinkingLevel: normalizedOneTurnThinking,
            resetOnRunEnd: true,
          }
        }
      }
      if (effectiveModelScope === 'session') {
        sessionPatch = {
          ...(trimmedOneTurnModel !== undefined ? { model: trimmedOneTurnModel } : {}),
          ...(normalizedOneTurnThinking !== undefined ? { thinkingLevel: normalizedOneTurnThinking } : {}),
        }
      }
    }

    // Fast pre-check before async rewind validation, attachment IO, and input hooks.
    if (opts?.whenPendingAsk === 'reject') {
      this.assertNoPendingAsks(id)
    }

    const replaceFromEntryId = await host.rewind.validateReplaceTarget(conversation, id, opts?.replaceFromEntryId)
    const initialAttachments =
      opts?.attachments !== undefined && opts.attachments.length > 0
        ? await host.resolveAuthorizedAttachments(id, opts.attachments)
        : undefined
    const prepared = await host.inputPipeline.prepareInput(id, text, opts, initialAttachments)
    if (opts?.mutationGuard !== undefined) {
      host.assertMutationGuard(id, opts.mutationGuard)
    }
    opts?.assertBeforeCommit?.()
    if (prepared.kind === 'handled') return { submissionId: prepared.submissionId }
    if (prepared.finalWhenPendingAsk === 'reject') {
      this.assertNoPendingAsks(id)
    }

    host.assertOpen()
    const assertPostIoGuards = (): void => {
      host.assertOpen()
      host.assertNotDeleting(id)
      if (opts?.mutationGuard !== undefined) {
        host.assertMutationGuard(id, opts.mutationGuard)
      }
      opts?.assertBeforeCommit?.()
    }

    let skillBlock: string | undefined
    let userBody = prepared.effectiveText
    if (prepared.finalInput.origin === 'human') {
      const skillInvoke = parseLeadingSkillInvocations(prepared.effectiveText)
      if (skillInvoke.kind === 'invalid') {
        throw new HelmxError(
          'validation_error',
          `invalid /skill:<id> invocation '${skillInvoke.rawToken}': ${skillInvoke.reason}`,
          400,
          { token: skillInvoke.rawToken },
        )
      }
      if (skillInvoke.kind === 'match') {
        if (host.loadSkillForConversation === undefined) {
          throw new HelmxError(
            'not_implemented',
            'ScopedSkillService is not configured to resolve /skill:<id> invocations',
            501,
            { skillId: skillInvoke.skillIds[0] },
          )
        }
        // Skills load sequentially in invocation order so each block lands in the prompt in the order the human wrote them;
        // the guards below run once after the whole run (a mid-run failure throws before any commit anyway).
        const skillBlocks: string[] = []
        for (const skillId of skillInvoke.skillIds) {
          let result: { text: string; references?: readonly string[] }
          try {
            result = await host.loadSkillForConversation(id, { skillId })
          } catch (err) {
            if (err instanceof FileNotFoundError) {
              throw new HelmxError('not_found', err.message, 404, { skillId })
            }
            throw err
          }
          const filesSection =
            result.references !== undefined && result.references.length > 0
              ? `\n\n<skill_files>\n${host.redact(formatSkillFilesIndex(result.references))}\n</skill_files>`
              : ''
          skillBlocks.push(`<skill id="${skillId}">\n${host.redact(result.text)}${filesSection}\n</skill>`)
        }
        assertPostIoGuards()
        skillBlock = skillBlocks.join('\n\n')
        userBody =
          skillInvoke.remainder !== ''
            ? skillInvoke.remainder
            : skillBlocks.length === 1
              ? 'Follow the instructions in the <skill> block above.'
              : 'Follow the instructions in all <skill> blocks above.'
      }
    }

    let referencesBlock: string | undefined
    if (prepared.finalInput.references !== undefined && prepared.finalInput.references.length > 0) {
      if (host.getConversationSummary === undefined || host.readConversationFile === undefined) {
        throw new HelmxError(
          'not_implemented',
          'context reference resolution is not configured on this runtime',
          501,
          { conversationId: id },
        )
      }
      const conversationSummary = host.getConversationSummary(id)
      referencesBlock = await resolveContextReferencesBlock({
        references: prepared.finalInput.references,
        conversation: conversationSummary,
        readWorkspaceFile: (rawPath, signal) => host.readConversationFile!(id, rawPath, signal),
        getConversationSummary: host.getConversationSummary,
        ...(host.listConversationArtifacts !== undefined
          ? { listConversationArtifacts: host.listConversationArtifacts }
          : {}),
        resolvePluginContextResolver: host.resolvePluginContextResolver,
        redact: host.redact,
      })
      assertPostIoGuards()
    }

    const promptParts: string[] = []
    if (skillBlock !== undefined) promptParts.push(skillBlock)
    if (referencesBlock !== undefined) promptParts.push(referencesBlock)
    if (userBody.trim() !== '' || promptParts.length === 0) {
      promptParts.push(userBody)
    }
    const modelPromptText = promptParts.join('\n\n')

    const content =
      prepared.resolvedAttachments !== undefined
        ? await host.buildAttachmentContent(modelPromptText, prepared.resolvedAttachments)
        : modelPromptText

    const dispatchWithModelOverride = async <T>(
      insideMutationGate: boolean,
      dispatch: (effectiveMutationGuard?: GuardedMutationExpectation) => Promise<T>,
    ): Promise<T> => {
      if (sessionPatch !== undefined) {
        this.assertIdleForOneTurnOverride(id)
        if (opts?.mutationGuard !== undefined) {
          host.assertMutationGuard(id, opts.mutationGuard)
        }
        opts?.assertBeforeCommit?.()
        const prevMeta = requireConv(host.store, id)
        const prevModelOverride = prevMeta.modelOverride
        const prevThinkingOverride = prevMeta.thinkingLevelOverride
        const updated = await host.applySessionModelPatch(id, sessionPatch, { insideMutationGate })
        const effectiveMutationGuard: GuardedMutationExpectation | undefined =
          opts?.mutationGuard !== undefined
            ? {
                ...opts.mutationGuard,
                ...(opts.mutationGuard.expectedStateSeq !== undefined
                  ? { expectedStateSeq: updated.stateChangeSeq }
                  : {}),
              }
            : undefined
        try {
          return await dispatch(effectiveMutationGuard)
        } catch (err) {
          await host
            .applySessionModelPatch(
              id,
              {
                model: prevModelOverride ?? '',
                thinkingLevel: prevThinkingOverride ?? '',
              },
              { insideMutationGate },
            )
            .catch(() => {})
          throw err
        }
      }
      if (oneTurnTarget !== undefined) {
        this.assertIdleForOneTurnOverride(id)
        await host.setConversationRuntimeModel(id, oneTurnTarget, { insideMutationGate })
        try {
          return await dispatch(opts?.mutationGuard)
        } catch (err) {
          await host.setConversationRuntimeModel(id, null, { insideMutationGate }).catch(() => {})
          throw err
        }
      }
      return dispatch(opts?.mutationGuard)
    }

    const attachmentNames = prepared.resolvedAttachments?.map((r) => r.ref.name)
    const referenceLabels = prepared.finalInput.references?.map((r) => r.label)
    const applyFirstInputTitleIfPresent = (): void => {
      const latestMeta = host.store.getConv(id)
      if (latestMeta !== undefined && !host.store.isDeleted(id)) {
        host.inputPipeline.applyFirstInputTitle(latestMeta, prepared.effectiveText, attachmentNames, referenceLabels)
      }
    }
    if (replaceFromEntryId !== undefined) {
      const finalInput = { ...prepared.finalInput, whenBusy: 'reject' as const }
      const targetId = replaceFromEntryId
      const assertPendingAsk =
        prepared.finalWhenPendingAsk === 'reject' ? () => this.assertNoPendingAsks(id) : undefined
      const assertRewindAllowed = (): void => {
        host.assertNotDeleting(id)
        assertPendingAsk?.()
      }
      assertRewindAllowed()
      return host.rewind.withHistoryEdit(id, async () => {
        assertRewindAllowed()
        await host.rewind.assertTargetStillCurrent(conversation, id, targetId)
        assertRewindAllowed()
        return dispatchWithModelOverride(false, async () => {
          if (assertPendingAsk === undefined) {
            // Re-read metadata after prepareInput so mutations performed by onInput hooks (e.g. tags) are preserved.
            host.inputPipeline.applyFirstInputTitle(requireConv(host.store, id), prepared.effectiveText, attachmentNames, referenceLabels)
          }
          const result = await host.rewind.rewriteConversationFrom(
            id,
            conversation,
            targetId,
            {
              finalInput,
              effectiveText: prepared.effectiveText,
              resolvedAttachments: prepared.resolvedAttachments,
              content,
            },
            assertRewindAllowed,
          )
          if (assertPendingAsk !== undefined) {
            applyFirstInputTitleIfPresent()
          }
          return result
        })
      })
    }
    const assertPendingAsk =
      prepared.finalWhenPendingAsk === 'reject' ? () => this.assertNoPendingAsks(id) : undefined
    const hasExplicitBeforeCommit =
      assertPendingAsk !== undefined || opts?.assertBeforeCommit !== undefined
    const combinedAssertBeforeCommit = (): void => {
      host.assertNotDeleting(id)
      opts?.assertBeforeCommit?.()
      assertPendingAsk?.()
    }
    const freshSubmission = {
      finalInput: prepared.finalInput,
      finalWhenBusy: prepared.finalWhenBusy,
      effectiveText: prepared.effectiveText,
      resolvedAttachments: prepared.resolvedAttachments,
      content,
      requestId: opts?.requestId,
      ...(opts?.whenIdle !== undefined ? { whenIdle: opts.whenIdle } : {}),
      ...(opts?.onAbort !== undefined ? { onAbort: opts.onAbort } : {}),
      ...(opts?.mutationGuard !== undefined ? { mutationGuard: opts.mutationGuard } : {}),
      assertBeforeCommit: combinedAssertBeforeCommit,
    }
    if (opts?.mutationGuard !== undefined) {
      return host.withMutationGate(id, () => {
        host.assertNotDeleting(id)
        return dispatchWithModelOverride(true, async (effectiveMutationGuard) => {
          const submissionPayload =
            effectiveMutationGuard !== undefined
              ? { ...freshSubmission, mutationGuard: effectiveMutationGuard }
              : freshSubmission
          const result = await host.inputPipeline.submitFreshInput(conversation, id, submissionPayload)
          applyFirstInputTitleIfPresent()
          return result
        })
      })
    }
    if (hasExplicitBeforeCommit) {
      // Re-check before commit and again synchronously at commit point via assertBeforeCommit;
      // defer title derivation until after commit succeeds so 409 leaves zero side effects.
      combinedAssertBeforeCommit()
      return host.withMutationGate(id, () => {
        combinedAssertBeforeCommit()
        return dispatchWithModelOverride(true, async () => {
          const submitted = await host.inputPipeline.submitFreshInput(conversation, id, freshSubmission)
          applyFirstInputTitleIfPresent()
          if (
            assertPendingAsk === undefined &&
            prepared.finalInput.origin === 'human' &&
            prepared.finalWhenBusy !== 'reject'
          ) {
            await host.supersedePendingAsks?.(id)
          }
          return submitted
        })
      })
    }
    return host.withMutationGate(id, () => {
      host.assertNotDeleting(id)
      return dispatchWithModelOverride(true, async () => {
        // Re-read metadata after prepareInput so mutations performed by onInput hooks (e.g. tags) are preserved.
        host.inputPipeline.applyFirstInputTitle(requireConv(host.store, id), prepared.effectiveText, attachmentNames, referenceLabels)
        const submitted = await host.inputPipeline.submitFreshInput(conversation, id, freshSubmission)
        if (prepared.finalInput.origin === 'human' && prepared.finalWhenBusy !== 'reject') {
          await host.supersedePendingAsks?.(id)
        }
        return submitted
      })
    })
  }

  /**
   * Continue an idle conversation from its current context tail without rewinding history or appending
   * a synthetic user message (re-runs generation on the pending user/toolResult tail and carries prior
   * logical-turn inputs for `before_turn` / `turn_settled`).
   */
  async continueConversation(
    id: number,
    opts?: { mutationGuard?: GuardedMutationExpectation; assertBeforeCommit?: () => void },
  ): Promise<{ submissionId: string }> {
    const { host } = this
    host.assertWritable()
    host.assertOpen()
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new HelmxError(
        'validation_error',
        `conversationId must be a positive safe integer (received ${String(id)})`,
        400,
        { conversationId: id },
      )
    }
    host.assertNotDeleting(id)
    const convMeta = requireConv(host.store, id)
    const conversation = await getSdkConversation(host.harness, id, BACKGROUND_CONTEXT)
    if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
    host.assertNotDeleting(id)

    await this.resolveConfiguredModelForTurn(id, convMeta, true)
    host.assertNotDeleting(id)
    if (opts?.mutationGuard !== undefined) {
      host.assertMutationGuard(id, opts.mutationGuard)
    }
    opts?.assertBeforeCommit?.()
    this.assertNoPendingAsks(id, 'continue')

    return host.withMutationGate(id, async () => {
      const convId = asConversationId(id)
      let overrideFailureFirst: number | undefined
      for (let attempt = 0; attempt < 2; attempt += 1) {
        host.assertWritable()
        host.assertOpen()
        host.assertNotDeleting(id)
        const preContext = await conversation.context(BACKGROUND_CONTEXT)
        const preLastNonSystem = preContext.messages.findLast((m) => m.role !== 'system')
        const preContinuable =
          preLastNonSystem?.role === 'user' || preLastNonSystem?.role === 'toolResult'
        const preLatestEntryId = latestContextEntryId(preContext)
        const preFailureFirst = overrideFailureFirst ?? host.lastRunFailureFirst(id)
        const carriedInputs =
          preFailureFirst !== undefined
            ? await loadTurnInputsSince(conversation, preFailureFirst)
            : undefined

        type CommitOutcome =
          | { readonly retry: true; readonly failureFirst?: number }
          | { readonly retry: false; readonly submissionId: string }

        let outcome: CommitOutcome
        try {
          outcome = await conversation.commit(async (tx) => {
            host.assertNotDeleting(id)
            const live = await tx.doc(LiveDoc, convId)
            const inbox = await tx.doc(InboxDoc, convId)
            if (live.run !== undefined) {
              throw new HelmxError(
                'conversation_busy',
                `Conversation ${id} is currently running; cannot continue while busy`,
                409,
                { conversationId: id },
              )
            }
            if ((live.compactions?.length ?? 0) > 0) {
              throw new HelmxError(
                'conversation_busy',
                `Conversation ${id} is currently compacting context; cannot continue until compaction finishes`,
                409,
                { conversationId: id },
              )
            }
            if (opts?.mutationGuard !== undefined) {
              host.assertMutationGuard(id, opts.mutationGuard)
            }
            opts?.assertBeforeCommit?.()
            this.assertNoPendingAsks(id, 'continue')

            const hasQueuedUserInputs = inbox.items.some(
              (item) => item.mode === 'steer' || item.mode === 'followUp',
            )
            const latestEntryId = await tx.latestEntryId(convId)
            const actualFailureFirst =
              live.runFailure?.first !== undefined ? Number(live.runFailure.first) : undefined

            if (!hasQueuedUserInputs) {
              if (latestEntryId !== preLatestEntryId) {
                return {
                  retry: true as const,
                  ...(actualFailureFirst !== undefined ? { failureFirst: actualFailureFirst } : {}),
                }
              }
              if (!preContinuable) {
                throw new HelmxError(
                  'nothing_to_continue',
                  `Conversation ${id} has no pending user message or tool result to continue`,
                  409,
                  { conversationId: id },
                )
              }
            }
            if (actualFailureFirst !== undefined && actualFailureFirst !== preFailureFirst) {
              return { retry: true as const, failureFirst: actualFailureFirst }
            }
            if (
              carriedInputs !== undefined &&
              carriedInputs.length > 0 &&
              actualFailureFirst !== undefined
            ) {
              host.stageContinueInputs(id, carriedInputs)
            }
            host.assertNotDeleting(id)
            if (opts?.mutationGuard !== undefined) {
              host.assertMutationGuard(id, opts.mutationGuard)
            }
            opts?.assertBeforeCommit?.()
            this.assertNoPendingAsks(id, 'continue')
            const submissionId = await conversation.admit(tx, { type: 'continue' })
            return { retry: false as const, submissionId: String(submissionId) }
          }, BACKGROUND_CONTEXT)
        } catch (error) {
          host.clearStagedContinueInputs(id)
          if (error instanceof HelmxError) throw error
          const name = (error as { name?: string })?.name
          if (name === 'ConversationBusy') {
            throw new HelmxError(
              'conversation_busy',
              `Conversation ${id} is currently busy; cannot continue`,
              409,
              { conversationId: id },
            )
          }
          throw error
        }

        if (!outcome.retry) {
          return { submissionId: outcome.submissionId }
        }
        overrideFailureFirst = outcome.failureFirst
      }
      throw new HelmxError(
        'conversation_busy',
        `Conversation ${id} history changed concurrently while preparing continue`,
        409,
        { conversationId: id },
      )
    })
  }

  /** Resolve and preflight-check the conversation's configured baseline model (shared by submitInput and continueConversation). */
  private async resolveConfiguredModelForTurn(
    id: number,
    convMeta: { modelOverride?: string; profileId: string },
    enforce: boolean,
  ): Promise<ResolvedModelRef | undefined> {
    const effectiveDetails = await this.host.resolveEffectiveModelDetails(
      convMeta.modelOverride,
      convMeta.profileId,
    )
    if (!enforce) return effectiveDetails
    if (!effectiveDetails) {
      throw new HelmxError(
        'model_not_configured',
        `no model configured for conversation ${id} (profile ${convMeta.profileId}) or globally: configure a model on the Profile, HELMX_MODEL, config.json.model, or conversation`,
        503,
        { conversationId: id, profileId: convMeta.profileId },
      )
    }
    if (effectiveDetails.tierId !== undefined) {
      this.host.assertModelEnabled(MODEL_TIER_PREFIX, effectiveDetails.tierId)
    } else {
      this.host.assertModelEnabled(effectiveDetails.provider, effectiveDetails.modelId)
    }
    return effectiveDetails
  }

  /** Reject atomically (409 conversation_busy) when a one-turn model/thinking override targets a busy/blocked conversation. */
  private assertIdleForOneTurnOverride(id: number): void {
    const pendingAskCount =
      this.host.listPendingAskIds !== undefined
        ? this.host.listPendingAskIds(id).length
        : this.host.store.countAsksByConversation(id, 'pending')
    if (
      pendingAskCount > 0 ||
      this.host.isConversationBusy(id) ||
      this.host.isCompacting(id)
    ) {
      throw new HelmxError(
        'conversation_busy',
        `Cannot apply one-turn model override while conversation ${id} is busy or awaiting ask resolution`,
        409,
        { conversationId: id },
      )
    }
  }

  /** Reject atomically (409 ask_pending) while AskDocs are pending (whenPendingAsk=reject / continue). */
  private assertNoPendingAsks(id: number, reasonLabel = 'whenPendingAsk=reject'): void {
    const pendingAskIds =
      this.host.listPendingAskIds !== undefined
        ? this.host.listPendingAskIds(id)
        : this.host.store.listAsksByConversation(id, 'pending').map((ask) => ask.id)
    if (pendingAskIds.length > 0) {
      throw new HelmxError(
        'ask_pending',
        `conversation ${id} has ${pendingAskIds.length} pending AskDoc(s); rejecting submission (${reasonLabel})`,
        409,
        { conversationId: id, pendingAskIds },
      )
    }
  }
}

function latestContextEntryId(context: {
  head?: { id: EntryId }
  entries: ReadonlyArray<{ id: EntryId }>
}): EntryId | undefined {
  let latest: EntryId | undefined = context.head?.id
  for (const entry of context.entries) {
    if (latest === undefined || entry.id > latest) {
      latest = entry.id
    }
  }
  return latest
}
