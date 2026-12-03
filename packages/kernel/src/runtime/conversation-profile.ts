/**
 * Conversation profile and model inheritance chain alignment module.
 *
 * Responsibilities:
 * - Read and validate Profile configurations;
 * - Resolve effective model chain (conversation override > Profile.model > global default);
 * - Resolve effective thinking level chain (conversation override > per-model default > Profile.thinkingLevel > global fallback);
 * - Serialize per-conversation configuration updates (withConversationChange);
 * - Reconcile SDK conversation model/thinkingLevel against store mirror (alignConversationModel);
 * - Cascade inheritance updates after Profile save (alignProfileConversations).
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { AgentChange, Harness } from '@earendil-works/pi-durable'
import type { ModelThinkingLevel, Models } from '@earendil-works/pi-ai'
import type { ConversationSummary, Profile } from '@helmx/protocol'
import type { ProfileReader } from '../platform-ports.js'
import { HelmxError, MODEL_TIER_PREFIX, assertProfileId, parseModelTierRef } from '@helmx/protocol'
import {
  clampThinkingLevelForModel,
  resolveClampedThinkingLevel,
  resolveModelRefWith,
  type ResolvedModelRef,
} from './models.js'
import type { EventHub } from './events.js'
import { getSdkConversation } from './sdk-ids.js'
import type { HelmxStore } from './store.js'
import { createKeyedMutex } from '../shared/keyed-mutex.js'

interface ConversationProfileHost {
  readonly harness: Harness
  readonly store: HelmxStore
  readonly events: EventHub
  /** Platform Profile read port (inheritance chain reads Profile files live on each lookup). */
  /** Platform Profile read port (inheritance chain reads Profile files live on each lookup). */
  readonly profiles: ProfileReader
  /** Current Models collection (for capability clamping; reads latest collection after hot reload). */
  readonly models: () => Models
  readonly defaultModel: () => string | undefined
  readonly defaultThinkingLevel: () => string | undefined
  /** Per-model thinking defaults lookup (`config.json.modelThinkingLevels`, keyed by full `'provider/modelId'`). */
  readonly modelThinkingLevelOf: (ref: { provider: string; modelId: string }) => string | undefined
  readonly parseModelRefOrThrow: (ref: string) => { provider: string; modelId: string }
  /** Optional model-reference resolver (`ModelRegistry.resolveModelRef`); dereferences `tier/<id>` into concrete model + tier preset thinking level. */
  readonly resolveModelRef?: (ref: string) => ResolvedModelRef
  readonly summaryWithOwnership: (id: number) => ConversationSummary
  /** Active transient runtime-override probe; prevents background inheritance alignment from clobbering transient overrides mid-run. */
  readonly hasRuntimeModelOverride?: (id: number) => boolean
  /** Read cached derived symbolic tier ref (`'tier/<id>'`) for a conversation. */
  readonly getEffectiveModelRef?: (id: number) => string | undefined
  /** Update cached derived symbolic tier ref (`'tier/<id>'` or `undefined`) for a conversation. */
  readonly setEffectiveModelRef?: (id: number, rawRef: string | undefined) => void
  /** Schedule context usage recalculation after model/thinking alignment (window/threshold may change); omitted skips. */
  readonly scheduleContextUsageRefresh?: (id: number) => void
  /** Deleting barrier probe: prevents background profile alignment from configuring/upserting a deleting conversation. */
  readonly isDeleting?: (id: number) => boolean
}

/** Resolved effective model details including the winning pre-dereference symbolic or concrete ref. */
export interface ResolvedEffectiveModelDetails extends ResolvedModelRef {
  /** Raw symbolic `'tier/<id>'` or concrete `'provider/modelId'` string from the winning inheritance slot. */
  readonly rawRef: string
}

export class ConversationProfileService {
  /** Serialize configuration mutations per conversation so inheritance refreshes and explicit overrides do not clobber each other. */
  private readonly conversationChanges = createKeyedMutex<number>()

  constructor(private readonly host: ConversationProfileHost) {}

  /** Report Profile read failures separately from missing profiles so corrupt files aren't mistaken for unconfigured models. */
  async readProfile(
    profileId: string,
    profileCache?: Map<string, Promise<Profile | undefined>>,
  ): Promise<Profile | undefined> {
    if (profileCache !== undefined) {
      const cached = profileCache.get(profileId)
      if (cached !== undefined) return cached
      const loading = this.readProfile(profileId)
      profileCache.set(profileId, loading)
      return loading
    }
    try {
      assertProfileId(profileId)
    } catch (error) {
      throw new HelmxError('validation_error', error instanceof Error ? error.message : String(error), 400)
    }
    try {
      return await this.host.profiles.get(profileId)
    } catch (error) {
      throw new HelmxError(
        'profile_read_failed',
        `failed to read Profile ${profileId}: ${error instanceof Error ? error.message : String(error)}`,
        500,
        { profileId },
      )
    }
  }

  /** Resolve a raw `'provider/model'` or `'tier/<id>'` reference into concrete parts + optional tier preset thinking level. */
  resolveRef(ref: string): ResolvedModelRef {
    return resolveModelRefWith(
      ref,
      this.host.resolveModelRef,
      this.host.parseModelRefOrThrow,
    )
  }

  /** Conversation override > Profile.model > global default, dereferencing any `tier/<id>` into concrete model + tier preset thinking level. */
  async resolveEffectiveModelDetails(
    override: string | undefined,
    profileId: string,
    profileCache?: Map<string, Promise<Profile | undefined>>,
  ): Promise<ResolvedEffectiveModelDetails | undefined> {
    const profile = await this.readProfile(profileId, profileCache)
    if (profile === undefined) {
      throw new HelmxError('profile_not_found', `Profile referenced by conversation does not exist: ${profileId}`, 404, { profileId })
    }
    const raw = override || profile.model || this.host.defaultModel()
    if (!raw) return undefined
    const resolved = this.resolveRef(raw)
    return {
      ...resolved,
      rawRef: resolved.tierId !== undefined ? `${MODEL_TIER_PREFIX}/${resolved.tierId}` : raw,
    }
  }

  /** Conversation override > Profile.model > global default (concrete `'provider/modelId'`); Profile files are read live on each lookup. */
  async resolveEffectiveModel(
    override: string | undefined,
    profileId: string,
  ): Promise<string | undefined> {
    return (await this.resolveEffectiveModelDetails(override, profileId, undefined))?.canonicalRef
  }

  /**
   * Thinking level inheritance: conversation override > resolved tier preset > per-model default for the effective model >
   * Profile.thinkingLevel > global fallback; then clamped to levels supported by the effective model
   * (nearest supported level if unsupported).
   * Unconfigured values (undefined / empty string) are returned unchanged rather than coerced into explicit 'off'.
   */
  async resolveEffectiveThinkingLevel(
    override: string | undefined,
    profileId: string,
    modelRef?: { provider: string; modelId: string },
    tierThinkingLevel?: string,
    profileCache?: Map<string, Promise<Profile | undefined>>,
  ): Promise<string | undefined> {
    const profile = await this.readProfile(profileId, profileCache)
    if (!profile) throw new HelmxError('profile_not_found', `Profile referenced by conversation does not exist: ${profileId}`, 404, { profileId })
    const perModel = modelRef !== undefined ? this.host.modelThinkingLevelOf(modelRef) : undefined
    return resolveClampedThinkingLevel({
      candidates: [override, tierThinkingLevel, perModel, profile.thinkingLevel, this.host.defaultThinkingLevel()],
      models: this.host.models(),
      modelRef,
    })
  }

  withConversationChange<T>(id: number, change: () => Promise<T>): Promise<T> {
    return this.conversationChanges.run(id, change)
  }

  /** Inherit model and thinking level separately; always reconcile against SDK to heal restarts and historical fork snapshots. */
  async alignConversationModel(
    id: number,
    emitEvent = false,
    profileCache?: Map<string, Promise<Profile | undefined>>,
    options?: { deferUnregisteredProvider?: boolean },
  ): Promise<{ deferredProvider?: boolean }> {
    const batchProfiles = profileCache ?? new Map<string, Promise<Profile | undefined>>()
    return this.withConversationChange(id, async () => {
      if (this.host.isDeleting?.(id) === true || this.host.store.isDeleted(id)) return {}
      if (this.host.hasRuntimeModelOverride?.(id) === true) return {}
      const meta = this.host.store.getConv(id)
      if (!meta) return {}
      const resolved = await this.resolveEffectiveModelDetails(meta.modelOverride, meta.profileId, batchProfiles)
      const nextEffectiveModelRef =
        resolved?.rawRef !== undefined && parseModelTierRef(resolved.rawRef) !== undefined ? resolved.rawRef : undefined
      const prevEffectiveModelRef = this.host.getEffectiveModelRef?.(id)
      const effectiveRefChanged = prevEffectiveModelRef !== nextEffectiveModelRef
      const effective = resolved?.canonicalRef
      const ref = resolved ? { provider: resolved.provider, modelId: resolved.modelId } : undefined
      // Cold-boot recovery runs before plugin runtime providers mount: defer aligning conversations whose target
      // provider is not registered yet so capability clamps (`thinkingLevelMap`) do not ping-pong un-clamped -> re-clamped
      // across startup or falsely advance `stateChangeSeq` past pending AskDoc CAS watermarks.
      const currentModels = this.host.models()
      if (
        options?.deferUnregisteredProvider === true &&
        ref !== undefined &&
        typeof currentModels.getProvider === 'function' &&
        currentModels.getProvider(ref.provider) === undefined
      ) {
        if (effectiveRefChanged) {
          this.host.setEffectiveModelRef?.(id, nextEffectiveModelRef)
        }
        return { deferredProvider: true }
      }
      // Also persist the clamped result of an explicit override; otherwise SDK/summary converge while the mirror keeps
      // the raw override, causing the next alignment pass to still see "effective != override".
      const clampedOverride = clampThinkingLevelForModel(currentModels, ref, meta.thinkingLevelOverride)
      const thinking = await this.resolveEffectiveThinkingLevel(
        clampedOverride,
        meta.profileId,
        ref,
        resolved?.tierThinkingLevel,
        batchProfiles,
      )
      const conversation = await getSdkConversation(this.host.harness, id, BACKGROUND_CONTEXT)
      if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
      const agent = await conversation.agent(BACKGROUND_CONTEXT)
      const change: AgentChange = {
        ...(agent.model?.provider !== ref?.provider || agent.model?.modelId !== ref?.modelId
          ? { model: ref ?? null } : {}),
        ...(agent.thinkingLevel !== (thinking ?? 'off')
          ? { thinkingLevel: (thinking as ModelThinkingLevel | undefined) ?? null } : {}),
      }
      const sdkChanged = Object.keys(change).length > 0
      if (sdkChanged) await conversation.configure(change, BACKGROUND_CONTEXT)
      const metaChanged =
        sdkChanged ||
        meta.model !== (effective ?? '') ||
        meta.thinkingLevel !== (thinking ?? '') ||
        meta.thinkingLevelOverride !== clampedOverride
      if (!metaChanged && !effectiveRefChanged) return {}
      if (effectiveRefChanged) {
        this.host.setEffectiveModelRef?.(id, nextEffectiveModelRef)
      }
      if (metaChanged) {
        if (this.host.isDeleting?.(id) === true || this.host.store.isDeleted(id)) return {}
        const latest = this.host.store.getConv(id)
        if (!latest) return {}
        // Preserve `latest.updatedAt`: model/thinking inheritance alignment is non-activity maintenance and must not
        // pollute conversation recency ordering or hijack default trigger routing.
        this.host.store.upsertConv({
          ...latest,
          model: effective ?? '',
          thinkingLevel: thinking ?? '',
          thinkingLevelOverride: clampedOverride,
          stateChangeSeq: latest.stateChangeSeq + 1,
        })
        // Effective model changes also change context window/thresholds: trigger usage recalculation (deduplicated;
        // covers forks and profile cascade refreshes, while initial observe uses adoptInitial as backstop).
        this.host.scheduleContextUsageRefresh?.(id)
      }
      if (this.host.isDeleting?.(id) === true || this.host.store.isDeleted(id)) return {}
      if (emitEvent) this.host.events.publish('conversation.upsert', this.host.summaryWithOwnership(id))
      return {}
    })
  }

  /** Re-align every conversation using a per-batch Profile read cache (reads each distinct Profile file at most once). */
  async alignAllConversations(): Promise<void> {
    const batchProfiles = new Map<string, Promise<Profile | undefined>>()
    for (const meta of this.host.store.listConvs()) {
      try {
        await this.alignConversationModel(meta.id, true, batchProfiles)
      } catch (err) {
        // If an inherited Profile/global `tier/<id>` became unmounted (e.g. tiers plugin disabled
        // or removed with --force), skip aligning that conversation instead of aborting alignment
        // for unaffected conversations; active submissions still fail loudly with 404 model_tier_not_found.
        if (err instanceof HelmxError && err.code === 'model_tier_not_found') continue
        throw err
      }
    }
  }

  /** Immediate inheritance cascade after saving a Profile (explicit overrides stay protected by each resolution chain). */
  async alignProfileConversations(profileId: string): Promise<void> {
    const batchProfiles = new Map<string, Promise<Profile | undefined>>()
    for (const meta of this.host.store.listConvs()) {
      if (meta.profileId !== profileId) continue
      try {
        await this.alignConversationModel(meta.id, true, batchProfiles)
      } catch (err) {
        // Match `alignAllConversations`: skip conversations whose inherited `tier/<id>` is currently
        // unmounted so unrelated Profile metadata edits are not blocked; active submissions still fail with 404.
        if (err instanceof HelmxError && err.code === 'model_tier_not_found') continue
        throw err
      }
    }
  }
}
