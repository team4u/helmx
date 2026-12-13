/**
 * builtin:memory client component (Fast Refresh compliant: component exports only).
 * Renders per-Profile L0 MEMORY.md + L1 topic editor, toggle switch, and Dream status/controls
 * in the profile detail drawer.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { ProfileDetailSlotProps } from '@helmx/protocol/browser'
import {
  Button,
  Callout,
  Card,
  ConfirmDialog,
  ErrorText,
  Field,
  HelmxIcon,
  HelperText,
  Input,
  LoadingState,
  MarkdownEditor,
  Select,
  Stack,
  Switch,
  type SelectOption,
} from '@helmx/ui'
import { usePluginContext, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  MEMORY_COPY as C,
  memoryCharCount,
  memoryConfirmDeleteTopicBody,
  memoryDreamCandidates,
  memoryDreamLastError,
  memoryDreamLastRun,
  memoryDreamNextRun,
  memoryDreamRunResult,
  memoryDreamSchedule,
  memoryLineCount,
  memoryTopicCharCount,
  memoryTopicCount,
} from './copy.ts'
import {
  CORE_TARGET_VALUE,
  DREAM_SKIP_REASON_AGENT_TURN_UNSUPPORTED,
  MAX_TOPICS_PER_PROFILE,
  isDreamStatusResult,
  type DreamRunResult,
  type DreamStatusResult,
  type MemoryGetResult,
  type MemoryTopicSummary,
} from './models.ts'
import './index.css'

type Operation = 'load' | 'toggle' | 'save' | 'topic-load' | 'topic-delete'
type DreamOperation = 'status' | 'run' | 'auto' | 'refresh'

interface TargetDraft {
  content: string
  description?: string
}

interface LoadedTopic {
  content: string
  description: string
}

interface CreatingTopic {
  slug: string
  description: string
  content: string
}

interface PanelState {
  profileId: string
  generation: number
  memory: MemoryGetResult | null
  topics: MemoryTopicSummary[]
  activeTarget: string
  loadedTopics: Record<string, LoadedTopic>
  drafts: Record<string, TargetDraft>
  creating: CreatingTopic | null
  confirmDeleteTopic: string | null
  error: string | null
  busy: Operation | null
  dreamStatus: DreamStatusResult | null
  dreamError: string | null
  dreamBusy: DreamOperation | null
  dreamRefreshFailed: boolean
}

const emptyPanel = (profileId: string, generation: number, loading = false): PanelState => ({
  profileId,
  generation,
  memory: null,
  topics: [],
  activeTarget: CORE_TARGET_VALUE,
  loadedTopics: {},
  drafts: {},
  creating: null,
  confirmDeleteTopic: null,
  error: null,
  busy: loading ? 'load' : null,
  dreamStatus: null,
  dreamError: null,
  dreamBusy: loading ? 'status' : null,
  dreamRefreshFailed: false,
})

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

function MemoryMarkdownField({
  editorKey,
  value,
  isTopic,
  dirty,
  placeholder,
  ariaLabel,
  disabled,
  onChange,
  onSave,
}: {
  editorKey: string
  value: string
  isTopic: boolean
  dirty?: boolean
  placeholder: string
  ariaLabel: string
  disabled: boolean
  onChange: (nextValue: string) => void
  onSave?: () => void
}): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  return (
    <Field
      label={
        <span className="mono tabular-nums text-subtle">
          {isTopic ? memoryTopicCharCount(value.length, locale) : memoryCharCount(value.length, locale)}
          {value ? memoryLineCount(value.split('\n').length, locale) : ''}
        </span>
      }
      hint={dirty ? t(C.dirtyHint) : undefined}
    >
      <MarkdownEditor
        key={editorKey}
        variant="field"
        promptSafe
        className="memory-section-editor"
        minRows={8}
        maxHeight={520}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        onSave={onSave}
        onChange={onChange}
        aria-label={ariaLabel}
      />
    </Field>
  )
}

function MemoryCreateTopicForm({
  effectiveId,
  creating,
  disabled,
  busy,
  dreamLocksContent,
  onUpdate,
  onCancel,
  onCreate,
}: {
  effectiveId: string
  creating: CreatingTopic
  disabled: boolean
  busy: Operation | null
  dreamLocksContent: boolean
  onUpdate: (patch: Partial<CreatingTopic>) => void
  onCancel: () => void
  onCreate: () => void
}): ReactNode {
  const t = usePluginTranslator()
  const slugInputRef = useRef<HTMLInputElement | null>(null)
  const canCreate = !disabled && busy === null && !dreamLocksContent && creating.slug.trim() !== ''

  useEffect(() => {
    slugInputRef.current?.focus({ preventScroll: true })
  }, [])

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented) return
    if (event.nativeEvent?.isComposing || event.keyCode === 229 || event.nativeEvent?.keyCode === 229) return
    if (event.key === 'Escape' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (busy === null) {
        event.preventDefault()
        event.stopPropagation()
        onCancel()
      }
      return
    }
    if (
      event.key === 'Enter' &&
      !event.altKey &&
      !event.shiftKey &&
      event.metaKey !== event.ctrlKey &&
      canCreate
    ) {
      event.preventDefault()
      event.stopPropagation()
      onCreate()
    }
  }

  return (
    <div onKeyDown={handleKeyDown}>
      <Stack gap="sm">
        <Field label={t(C.topicSlugLabel)} hint={t(C.topicSlugHint)}>
          <Input
            ref={slugInputRef}
            size="sm"
            mono
            prefix="memory/"
            suffix=".md"
            aria-label={t(C.topicSlugLabel)}
            placeholder={t(C.topicSlugPlaceholder)}
            value={creating.slug}
            disabled={disabled || busy !== null}
            onChange={(e) => onUpdate({ slug: e.target.value })}
          />
        </Field>
        <Field label={t(C.topicDescLabel)}>
          <Input
            size="sm"
            aria-label={t(C.topicDescLabel)}
            placeholder={t(C.topicDescPlaceholder)}
            value={creating.description}
            disabled={disabled || busy !== null}
            onChange={(e) => onUpdate({ description: e.target.value })}
          />
        </Field>
        <MemoryMarkdownField
          editorKey={`create:${effectiveId}`}
          value={creating.content}
          isTopic
          placeholder={t(C.topicPlaceholder)}
          ariaLabel={t(C.topicTextareaLabel)}
          disabled={disabled}
          onSave={() => { if (canCreate) onCreate() }}
          onChange={(content) => onUpdate({ content })}
        />
        <Stack direction="horizontal" align="center" gap="sm" wrap>
          <Button variant="ghost" size="sm" disabled={busy !== null} onClick={onCancel}>
            {t(C.cancelNewTopic)}
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon="save"
            pending={busy === 'save'}
            disabled={!canCreate}
            onClick={onCreate}
          >
            {busy === 'save' ? t(C.creatingTopic) : t(C.createTopic)}
          </Button>
        </Stack>
      </Stack>
    </div>
  )
}

function MemoryEditorBody({
  effectiveId,
  view,
  disabled,
  dreamLocksContent,
  onPatch,
  onTargetChange,
  onSaveCore,
  onSaveTopic,
  onRetryTopic,
}: {
  effectiveId: string
  view: PanelState
  disabled: boolean
  dreamLocksContent: boolean
  onPatch: (patch: Partial<PanelState> | ((prev: PanelState) => Partial<PanelState>)) => void
  onTargetChange: (nextTarget: string) => void
  onSaveCore: () => void
  onSaveTopic: (topic: string) => void
  onRetryTopic: (topic: string) => void
}): ReactNode {
  const t = usePluginTranslator()
  const isCore = view.activeTarget === CORE_TARGET_VALUE
  const coreSaved = view.memory?.content ?? ''
  const coreDraft = view.drafts[CORE_TARGET_VALUE]?.content ?? coreSaved
  const coreDirty = view.drafts[CORE_TARGET_VALUE] !== undefined && view.drafts[CORE_TARGET_VALUE].content !== coreSaved

  const activeLoadedTopic = !isCore ? view.loadedTopics[view.activeTarget] : undefined
  const activeTopicDraft = !isCore ? view.drafts[view.activeTarget] : undefined
  const topicContent = activeTopicDraft?.content ?? activeLoadedTopic?.content ?? ''
  const topicDesc = activeTopicDraft?.description ?? activeLoadedTopic?.description ?? ''
  const topicDirty =
    !isCore &&
    activeLoadedTopic !== undefined &&
    activeTopicDraft !== undefined &&
    (activeTopicDraft.content !== activeLoadedTopic.content ||
      (activeTopicDraft.description ?? activeLoadedTopic.description) !== activeLoadedTopic.description)

  const targetOptions: SelectOption<string>[] = [
    { value: CORE_TARGET_VALUE, label: t(C.targetCore) },
    ...view.topics.map((tp) => ({
      value: tp.topic,
      label: `memory/${tp.topic}.md`,
      meta: <span className="mono tabular-nums text-subtle">{tp.chars}</span>,
    })),
  ]

  const patchTopicDraft = (patch: Partial<TargetDraft>): void => {
    const targetTopic = view.activeTarget
    if (!activeLoadedTopic) return
    onPatch((prev) => ({
      drafts: {
        ...prev.drafts,
        [targetTopic]: {
          content: patch.content ?? prev.drafts[targetTopic]?.content ?? activeLoadedTopic.content,
          description: patch.description ?? prev.drafts[targetTopic]?.description ?? activeLoadedTopic.description,
        },
      },
    }))
  }

  return (
    <Stack gap="sm">
      <Stack direction="horizontal" align="center" gap="sm" className="memory-target-bar">
        <div className="memory-target-select">
          <Select
            size="sm"
            aria-label={t(C.targetSelectLabel)}
            value={view.activeTarget}
            options={targetOptions}
            disabled={disabled || view.busy !== null || dreamLocksContent}
            onChange={(ev) => onTargetChange(ev.target.value)}
          />
        </div>
        <Button
          variant="secondary"
          size="sm"
          icon="plus"
          disabled={disabled || view.busy !== null || dreamLocksContent || view.topics.length >= MAX_TOPICS_PER_PROFILE}
          onClick={() => onPatch({ creating: { slug: '', description: '', content: '' }, error: null })}
        >
          {t(C.newTopic)}
        </Button>
      </Stack>

      {isCore ? (
        <>
          <MemoryMarkdownField
            editorKey={`core:${effectiveId}`}
            value={coreDraft}
            isTopic={false}
            dirty={coreDirty}
            placeholder={t(C.placeholder)}
            ariaLabel={t(C.textareaLabel)}
            disabled={disabled}
            onSave={() => { if (!disabled && coreDirty) onSaveCore() }}
            onChange={(content) =>
              onPatch((prev) => ({ drafts: { ...prev.drafts, [CORE_TARGET_VALUE]: { content } } }))
            }
          />
          <Stack direction="horizontal" align="center" gap="sm" wrap>
            <Button
              variant="primary"
              size="sm"
              icon="save"
              pending={view.busy === 'save'}
              disabled={disabled || (view.busy !== null && view.busy !== 'save') || dreamLocksContent || !coreDirty}
              onClick={onSaveCore}
            >
              {view.busy === 'save' ? t(C.saving) : t(C.save)}
            </Button>
          </Stack>
        </>
      ) : activeLoadedTopic === undefined ? (
        view.busy === 'topic-load' ? (
          <LoadingState label={t(C.topicLoading)} />
        ) : (
          <Stack direction="horizontal" align="center" gap="sm" wrap>
            <Button
              variant="secondary"
              size="sm"
              disabled={view.busy !== null}
              onClick={() => onRetryTopic(view.activeTarget)}
            >
              {t(C.retry)}
            </Button>
          </Stack>
        )
      ) : (
        <>
          <Field label={t(C.topicDescLabel)}>
            <Input
              size="sm"
              aria-label={t(C.topicDescLabel)}
              placeholder={t(C.topicDescPlaceholder)}
              value={topicDesc}
              disabled={disabled}
              onChange={(e) => patchTopicDraft({ description: e.target.value })}
            />
          </Field>
          <MemoryMarkdownField
            editorKey={`topic:${effectiveId}:${view.activeTarget}`}
            value={topicContent}
            isTopic
            dirty={topicDirty}
            placeholder={t(C.topicPlaceholder)}
            ariaLabel={t(C.topicTextareaLabel)}
            disabled={disabled}
            onSave={() => { if (!disabled && topicDirty) onSaveTopic(view.activeTarget) }}
            onChange={(content) => patchTopicDraft({ content })}
          />
          <Stack direction="horizontal" align="center" gap="sm" wrap>
            <Button
              variant="danger"
              size="sm"
              icon="trash-2"
              pending={view.busy === 'topic-delete'}
              disabled={disabled || view.busy !== null || dreamLocksContent}
              onClick={() => onPatch({ confirmDeleteTopic: view.activeTarget })}
            >
              {view.busy === 'topic-delete' ? t(C.deletingTopic) : t(C.deleteTopic)}
            </Button>
            <div className="flex-1" />
            <Button
              variant="primary"
              size="sm"
              icon="save"
              pending={view.busy === 'save'}
              disabled={disabled || (view.busy !== null && view.busy !== 'save') || dreamLocksContent || !topicDirty}
              onClick={() => onSaveTopic(view.activeTarget)}
            >
              {view.busy === 'save' ? t(C.saving) : t(C.save)}
            </Button>
          </Stack>
        </>
      )}
    </Stack>
  )
}

export function ProfileMemorySection(props: ProfileDetailSlotProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const { profileId, isNew, disabled } = props
  const effectiveId = isNew ? '' : profileId.trim()

  const [panel, setPanel] = useState<PanelState>(() => emptyPanel('', 0))
  const generation = useRef(0)
  const requestGen = useRef(0)
  const topicReqGen = useRef(0)
  const dreamStatusReq = useRef(0)
  const mounted = useRef(false)
  const currentProfile = useRef(effectiveId)
  const panelRef = useRef(panel)
  const callAction = useRef(ctx.callAction)
  const notifyRef = useRef(ctx.notify)

  currentProfile.current = effectiveId
  callAction.current = ctx.callAction
  notifyRef.current = ctx.notify
  panelRef.current = panel

  const isCurrent = useCallback(
    (targetId: string, token: number, reqToken = requestGen.current) =>
      mounted.current && currentProfile.current === targetId && generation.current === token && requestGen.current === reqToken,
    [],
  )

  const patchPanel = useCallback(
    (targetId: string, token: number, patch: Partial<PanelState> | ((prev: PanelState) => Partial<PanelState>)) => {
      setPanel((prev) => {
        if (prev.profileId !== targetId || prev.generation !== token) return prev
        const next = { ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) }
        panelRef.current = next
        return next
      })
    },
    [],
  )

  const runPanelOp = async (
    busy: Operation,
    op: (targetId: string, token: number, req: number) => Promise<void>,
    extraPatch?: Partial<PanelState>,
  ): Promise<void> => {
    const targetId = effectiveId
    const token = generation.current
    const req = ++requestGen.current
    patchPanel(targetId, token, { busy, error: null, ...extraPatch })
    try {
      await op(targetId, token, req)
    } catch (err) {
      if (isCurrent(targetId, token, req)) patchPanel(targetId, token, { error: errorMessage(err) })
    } finally {
      if (isCurrent(targetId, token, req)) patchPanel(targetId, token, { busy: null })
    }
  }

  const load = useCallback(
    async (targetId: string, token: number, existingReq?: number): Promise<void> => {
      if (!isCurrent(targetId, token, existingReq)) return
      const req = existingReq ?? ++requestGen.current
      patchPanel(targetId, token, { busy: 'load', error: null })
      try {
        const result = (await callAction.current('get', { profileId: targetId })) as MemoryGetResult
        if (!isCurrent(targetId, token, req)) return
        patchPanel(targetId, token, (prev) => ({
          memory: result,
          topics: result.topics ?? [],
          drafts: prev.drafts[CORE_TARGET_VALUE]
            ? prev.drafts
            : { ...prev.drafts, [CORE_TARGET_VALUE]: { content: result.content } },
        }))
      } catch (err) {
        if (isCurrent(targetId, token, req)) patchPanel(targetId, token, { memory: null, error: errorMessage(err) })
      } finally {
        if (isCurrent(targetId, token, req)) patchPanel(targetId, token, { busy: null })
      }
    },
    [isCurrent, patchPanel],
  )

  const loadTopic = useCallback(
    async (targetId: string, token: number, topic: string): Promise<void> => {
      const alive = (req: number) =>
        mounted.current && currentProfile.current === targetId && generation.current === token && topicReqGen.current === req
      if (!mounted.current || currentProfile.current !== targetId || generation.current !== token) return
      const req = ++topicReqGen.current
      patchPanel(targetId, token, { busy: 'topic-load', error: null })
      try {
        const result = (await callAction.current('get', { profileId: targetId, topic })) as MemoryGetResult
        if (!alive(req)) return
        const loaded: LoadedTopic = { content: result.content, description: result.description ?? '' }
        patchPanel(targetId, token, (prev) => ({
          topics: result.topics ?? prev.topics,
          loadedTopics: { ...prev.loadedTopics, [topic]: loaded },
          drafts: prev.drafts[topic] ? prev.drafts : { ...prev.drafts, [topic]: { ...loaded } },
        }))
      } catch (err) {
        if (alive(req)) patchPanel(targetId, token, { error: errorMessage(err) })
      } finally {
        if (alive(req)) patchPanel(targetId, token, (prev) => (prev.busy === 'topic-load' ? { busy: null } : {}))
      }
    },
    [patchPanel],
  )

  const loadDreamStatus = useCallback(
    async (targetId: string, token: number): Promise<void> => {
      if (!isCurrent(targetId, token)) return
      const req = ++dreamStatusReq.current
      try {
        const result = (await callAction.current('dream_status', { profileId: targetId })) as unknown
        if (!isCurrent(targetId, token) || dreamStatusReq.current !== req) return
        patchPanel(
          targetId,
          token,
          isDreamStatusResult(result)
            ? { dreamStatus: result, dreamError: null }
            : { dreamStatus: null, dreamError: t(C.dreamMalformed) },
        )
      } catch (err) {
        if (isCurrent(targetId, token) && dreamStatusReq.current === req) {
          patchPanel(targetId, token, { dreamStatus: null, dreamError: errorMessage(err) })
        }
      } finally {
        if (isCurrent(targetId, token) && dreamStatusReq.current === req) {
          patchPanel(targetId, token, (prev) => (prev.dreamBusy === 'status' ? { dreamBusy: null } : {}))
        }
      }
    },
    [isCurrent, patchPanel, t],
  )

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      generation.current += 1
    }
  }, [])

  useEffect(() => {
    const token = ++generation.current
    const initial = emptyPanel(effectiveId, token, effectiveId !== '')
    panelRef.current = initial
    setPanel(initial)
    if (effectiveId !== '') {
      void load(effectiveId, token)
      void loadDreamStatus(effectiveId, token)
    }
    return () => {
      if (generation.current === token) generation.current += 1
    }
  }, [effectiveId, load, loadDreamStatus])

  const refreshMemoryAfterDream = useCallback(
    async (targetId: string, token: number): Promise<'updated' | 'kept-dirty' | 'switched' | 'failed'> => {
      try {
        const fresh = (await callAction.current('get', { profileId: targetId })) as MemoryGetResult
        if (!isCurrent(targetId, token)) return 'switched'
        const cur = panelRef.current
        const coreDirty =
          cur.profileId === targetId &&
          cur.generation === token &&
          cur.memory !== null &&
          cur.drafts[CORE_TARGET_VALUE] !== undefined &&
          cur.drafts[CORE_TARGET_VALUE].content !== cur.memory.content

        const nextTopics = fresh.topics ?? cur.topics
        const active = cur.activeTarget
        let reloadedActiveTopic: LoadedTopic | undefined
        if (active !== CORE_TARGET_VALUE && nextTopics.some((tp) => tp.topic === active)) {
          try {
            const topicRes = (await callAction.current('get', { profileId: targetId, topic: active })) as MemoryGetResult
            if (!isCurrent(targetId, token)) return 'switched'
            reloadedActiveTopic = { content: topicRes.content, description: topicRes.description ?? '' }
          } catch {
            // Keep existing loaded topic state if topic reload fails transiently.
          }
        }

        const latest = panelRef.current
        const latestActive = latest.activeTarget
        const latestLoaded = latest.loadedTopics[latestActive]
        const latestDraft = latest.drafts[latestActive]
        const activeTopicDirty =
          latestActive !== CORE_TARGET_VALUE &&
          latestLoaded !== undefined &&
          latestDraft !== undefined &&
          (latestDraft.content !== latestLoaded.content ||
            (latestDraft.description ?? latestLoaded.description) !== latestLoaded.description)

        patchPanel(targetId, token, (prev) => {
          const nextDrafts = { ...prev.drafts }
          if (!coreDirty) nextDrafts[CORE_TARGET_VALUE] = { content: fresh.content }
          const nextLoadedTopics = { ...prev.loadedTopics }
          if (reloadedActiveTopic && active !== CORE_TARGET_VALUE) {
            nextLoadedTopics[active] = reloadedActiveTopic
            if (!activeTopicDirty) nextDrafts[active] = { ...reloadedActiveTopic }
          }
          const nextTarget =
            prev.activeTarget !== CORE_TARGET_VALUE && !nextTopics.some((tp) => tp.topic === prev.activeTarget) && !activeTopicDirty
              ? CORE_TARGET_VALUE
              : prev.activeTarget
          return {
            memory: fresh,
            topics: nextTopics,
            loadedTopics: nextLoadedTopics,
            drafts: nextDrafts,
            activeTarget: nextTarget,
            dreamRefreshFailed: false,
          }
        })
        return coreDirty || activeTopicDirty ? 'kept-dirty' : 'updated'
      } catch {
        if (!isCurrent(targetId, token)) return 'switched'
        patchPanel(targetId, token, { dreamRefreshFailed: true })
        return 'failed'
      }
    },
    [isCurrent, patchPanel],
  )

  const view =
    panel.profileId === effectiveId && panel.generation === generation.current ? panel : emptyPanel(effectiveId, generation.current)

  const runDreamOp = async (
    busy: DreamOperation,
    op: (targetId: string, token: number) => Promise<void>,
    clearError = true,
  ): Promise<void> => {
    const targetId = effectiveId
    const token = generation.current
    patchPanel(targetId, token, { dreamBusy: busy, ...(clearError ? { dreamError: null } : {}) })
    try {
      await op(targetId, token)
    } catch (err) {
      if (clearError && isCurrent(targetId, token)) patchPanel(targetId, token, { dreamError: errorMessage(err) })
    } finally {
      if (isCurrent(targetId, token)) patchPanel(targetId, token, { dreamBusy: null })
    }
  }

  const handleDreamRun = () => {
    if (!effectiveId || view.dreamBusy !== null || view.busy !== null) return
    void runDreamOp('run', async (targetId, token) => {
      const result = (await callAction.current('dream', { profileId: targetId })) as DreamRunResult
      if (!isCurrent(targetId, token)) return
      let notice = memoryDreamRunResult(result, locale)
      let keptDirty = false
      if (result.applied && (await refreshMemoryAfterDream(targetId, token)) === 'kept-dirty') {
        keptDirty = true
        notice = `${notice} ${t(C.dreamDraftKept)}`
      }
      if (!isCurrent(targetId, token)) return
      const warnTone =
        result.conflict || keptDirty || (!result.ran && result.reason === DREAM_SKIP_REASON_AGENT_TURN_UNSUPPORTED)
      notifyRef.current(notice, warnTone ? 'warning' : 'info')
      await loadDreamStatus(targetId, token)
    })
  }

  const handleDreamRefreshRetry = () => {
    if (!effectiveId || view.dreamBusy !== null || view.busy !== null) return
    void runDreamOp('refresh', (targetId, token) => refreshMemoryAfterDream(targetId, token).then(() => undefined), false)
  }

  const handleDreamAutoToggle = () => {
    if (!effectiveId || !view.dreamStatus || view.dreamBusy !== null) return
    const nextEnabled = !view.dreamStatus.config.enabled
    void runDreamOp('auto', async (targetId, token) => {
      await callAction.current('dream_configure', { enabled: nextEnabled })
      if (!isCurrent(targetId, token)) return
      notifyRef.current(t(nextEnabled ? C.dreamResumedNotice : C.dreamPausedNotice), 'info')
      await loadDreamStatus(targetId, token)
    })
  }

  const handleToggle = (next: boolean) => {
    if (!effectiveId || !view.memory || view.busy !== null || view.dreamBusy !== null) return
    void runPanelOp('toggle', async (targetId, token, req) => {
      await callAction.current('configure', { profileId: targetId, enabled: next })
      if (isCurrent(targetId, token, req)) await load(targetId, token, req)
    })
  }

  const handleTargetChange = (nextTarget: string) => {
    const token = generation.current
    if (!effectiveId || view.busy !== null || view.dreamBusy === 'run' || view.dreamBusy === 'refresh') return
    patchPanel(effectiveId, token, { activeTarget: nextTarget, creating: null, error: null })
    if (nextTarget !== CORE_TARGET_VALUE && !view.loadedTopics[nextTarget]) void loadTopic(effectiveId, token, nextTarget)
  }

  const handleSaveCore = () => {
    const submittedText = view.drafts[CORE_TARGET_VALUE]?.content ?? view.memory?.content
    if (!effectiveId || submittedText === undefined || view.busy !== null || view.dreamBusy !== null) return
    void runPanelOp('save', async (targetId, token, req) => {
      await callAction.current('set', { profileId: targetId, text: submittedText, mode: 'replace' })
      if (!isCurrent(targetId, token, req)) return
      const fresh = (await callAction.current('get', { profileId: targetId })) as MemoryGetResult
      if (!isCurrent(targetId, token, req)) return
      patchPanel(targetId, token, (prev) => ({
        memory: fresh,
        topics: fresh.topics ?? prev.topics,
        drafts:
          prev.drafts[CORE_TARGET_VALUE]?.content === submittedText
            ? { ...prev.drafts, [CORE_TARGET_VALUE]: { content: fresh.content } }
            : prev.drafts,
      }))
      notifyRef.current(t(C.savedNotice), 'info')
    })
  }

  const handleSaveTopic = (topic: string) => {
    const loaded = view.loadedTopics[topic]
    const draft = view.drafts[topic]
    const submittedText = draft?.content ?? loaded?.content
    const submittedDesc = draft?.description ?? loaded?.description ?? ''
    if (!effectiveId || submittedText === undefined || view.busy !== null || view.dreamBusy !== null) return
    void runPanelOp('save', async (targetId, token, req) => {
      await callAction.current('set', {
        profileId: targetId,
        topic,
        description: submittedDesc,
        text: submittedText,
        mode: 'replace',
      })
      if (!isCurrent(targetId, token, req)) return
      const fresh = (await callAction.current('get', { profileId: targetId, topic })) as MemoryGetResult
      if (!isCurrent(targetId, token, req)) return
      const freshLoaded: LoadedTopic = { content: fresh.content, description: fresh.description ?? '' }
      patchPanel(targetId, token, (prev) => {
        const curDraft = prev.drafts[topic]
        const stillSame = curDraft?.content === submittedText && (curDraft?.description ?? '') === submittedDesc
        return {
          topics: fresh.topics ?? prev.topics,
          loadedTopics: { ...prev.loadedTopics, [topic]: freshLoaded },
          drafts: stillSame ? { ...prev.drafts, [topic]: { ...freshLoaded } } : prev.drafts,
        }
      })
      notifyRef.current(t(C.topicSavedNotice), 'info')
    })
  }

  const handleCreateTopic = () => {
    const creating = view.creating
    const slug = creating?.slug.trim() ?? ''
    if (!effectiveId || !creating || !slug || view.busy !== null || view.dreamBusy !== null) return
    void runPanelOp('save', async (targetId, token, req) => {
      const saved = (await callAction.current('set', {
        profileId: targetId,
        topic: slug,
        ...(creating.description.trim() !== '' ? { description: creating.description } : {}),
        text: creating.content,
        mode: 'replace',
      })) as { topic?: string; description?: string }
      if (!isCurrent(targetId, token, req)) return
      const createdSlug = saved.topic ?? slug
      const fresh = (await callAction.current('get', { profileId: targetId, topic: createdSlug })) as MemoryGetResult
      if (!isCurrent(targetId, token, req)) return
      const freshLoaded: LoadedTopic = { content: fresh.content, description: fresh.description ?? saved.description ?? '' }
      patchPanel(targetId, token, (prev) => ({
        creating: null,
        activeTarget: createdSlug,
        topics: fresh.topics ?? prev.topics,
        loadedTopics: { ...prev.loadedTopics, [createdSlug]: freshLoaded },
        drafts: { ...prev.drafts, [createdSlug]: { ...freshLoaded } },
      }))
      notifyRef.current(t(C.topicCreatedNotice), 'info')
    })
  }

  const handleDeleteTopicConfirm = () => {
    const topic = view.confirmDeleteTopic
    if (!effectiveId || !topic || view.busy !== null || view.dreamBusy !== null) return
    void runPanelOp(
      'topic-delete',
      async (targetId, token, req) => {
        await callAction.current('delete', { profileId: targetId, topic })
        if (!isCurrent(targetId, token, req)) return
        const fresh = (await callAction.current('get', { profileId: targetId })) as MemoryGetResult
        if (!isCurrent(targetId, token, req)) return
        patchPanel(targetId, token, (prev) => {
          const { [topic]: _l, ...nextLoaded } = prev.loadedTopics
          const { [topic]: _d, ...nextDrafts } = prev.drafts
          return {
            memory: fresh,
            topics: fresh.topics ?? [],
            loadedTopics: nextLoaded,
            drafts: nextDrafts,
            activeTarget: prev.activeTarget === topic ? CORE_TARGET_VALUE : prev.activeTarget,
          }
        })
        notifyRef.current(t(C.topicDeletedNotice), 'info')
      },
      { confirmDeleteTopic: null },
    )
  }

  if (isNew) {
    return (
      <Card variant="subtle" title={t(C.sectionTitle)}>
        <HelperText>{t(C.newProfileHint)}</HelperText>
      </Card>
    )
  }
  if (effectiveId === '') return null

  const token = generation.current
  const dreamLocksContent = view.dreamBusy === 'run' || view.dreamBusy === 'refresh'
  const patchCurrent = (patch: Partial<PanelState> | ((prev: PanelState) => Partial<PanelState>)) =>
    patchPanel(effectiveId, token, patch)

  return (
    <Stack gap="md">
      <Card
        variant="subtle"
        title={t(C.sectionTitle)}
        actions={
          view.memory ? (
            <Switch
              checked={view.memory.enabled}
              disabled={disabled || view.busy !== null || dreamLocksContent}
              onChange={handleToggle}
              label={t(C.switchLabel)}
            />
          ) : undefined
        }
      >
        {view.error !== null && (
          <Callout tone="err">
            <ErrorText live>{view.error}</ErrorText>
          </Callout>
        )}

        {view.memory === null ? (
          view.busy === 'load' ? (
            <LoadingState label={t(C.loading)} />
          ) : view.error === null ? (
            <HelperText>{t(C.notLoaded)}</HelperText>
          ) : (
            <Stack direction="horizontal" align="center" gap="sm" wrap>
              <HelperText>{t(C.loadFailed)}</HelperText>
              <Button variant="secondary" size="sm" disabled={view.busy !== null} onClick={() => void load(effectiveId, token)}>
                {t(C.retry)}
              </Button>
            </Stack>
          )
        ) : !view.memory.enabled ? (
          <HelperText>{t(C.disabledHint)}</HelperText>
        ) : view.creating ? (
          <MemoryCreateTopicForm
            effectiveId={effectiveId}
            creating={view.creating}
            disabled={disabled}
            busy={view.busy}
            dreamLocksContent={dreamLocksContent}
            onUpdate={(patch) => patchCurrent((prev) => ({ creating: prev.creating ? { ...prev.creating, ...patch } : null }))}
            onCancel={() => patchCurrent({ creating: null, error: null })}
            onCreate={handleCreateTopic}
          />
        ) : (
          <MemoryEditorBody
            effectiveId={effectiveId}
            view={view}
            disabled={disabled}
            dreamLocksContent={dreamLocksContent}
            onPatch={patchCurrent}
            onTargetChange={handleTargetChange}
            onSaveCore={handleSaveCore}
            onSaveTopic={handleSaveTopic}
            onRetryTopic={(topic) => void loadTopic(effectiveId, token, topic)}
          />
        )}
      </Card>
      {view.memory?.enabled ? (
        <MemoryDreamBlock
          targetId={effectiveId}
          disabled={disabled}
          status={view.dreamStatus}
          topicCount={view.topics.length}
          error={view.dreamError}
          busy={view.dreamBusy}
          refreshFailed={view.dreamRefreshFailed}
          memoryBusy={view.busy !== null}
          onRun={handleDreamRun}
          onAutoToggle={handleDreamAutoToggle}
          onRefreshRetry={handleDreamRefreshRetry}
        />
      ) : null}
      <ConfirmDialog
        open={view.confirmDeleteTopic !== null}
        onOpenChange={(open) => { if (!open) patchCurrent({ confirmDeleteTopic: null }) }}
        title={t(C.confirmDeleteTopicTitle)}
        description={view.confirmDeleteTopic !== null ? memoryConfirmDeleteTopicBody(view.confirmDeleteTopic, locale) : ''}
        confirmText={t(C.deleteTopic)}
        cancelText={t(C.cancelNewTopic)}
        danger
        onConfirm={handleDeleteTopicConfirm}
        onCancel={() => patchCurrent({ confirmDeleteTopic: null })}
      />
    </Stack>
  )
}

function MemoryDreamBlock(props: {
  targetId: string
  disabled: boolean
  status: DreamStatusResult | null
  topicCount: number
  error: string | null
  busy: DreamOperation | null
  refreshFailed: boolean
  memoryBusy: boolean
  onRun: () => void
  onAutoToggle: () => void
  onRefreshRetry: () => void
}): ReactNode {
  const t = usePluginTranslator()
  const locale = usePluginLocale()
  const { status, error, busy, disabled } = props
  const row = status?.profiles.find((p) => p.profileId === props.targetId)
  const autoConfig = status?.config ?? null
  const statusLoading = status === null && error === null
  const lastError = row?.lastRun?.error
  const displayedTopicCount = row?.topicCount ?? props.topicCount
  const dreamRunning = busy === 'run' || Boolean(status?.running.includes(props.targetId))
  const agentTurnModelUnsupported =
    !dreamRunning &&
    row?.lastRun !== undefined &&
    !row.lastRun.ran &&
    row.lastRun.reason === DREAM_SKIP_REASON_AGENT_TURN_UNSUPPORTED

  return (
    <Card
      variant="subtle"
      title={
        <Stack direction="horizontal" align="center" gap="xs" inline>
          <HelmxIcon name="moon-star" size={12} />
          <span>{t(C.dreamTitle)}</span>
        </Stack>
      }
      actions={
        <Stack direction="horizontal" align="center" gap="xs" wrap>
          <Button
            variant="secondary"
            size="sm"
            icon="moon-star"
            pending={busy === 'run'}
            disabled={disabled || (busy !== null && busy !== 'run') || statusLoading || props.memoryBusy}
            onClick={props.onRun}
          >
            {busy === 'run' ? t(C.dreamRunning) : t(C.dreamRun)}
          </Button>
          {autoConfig !== null && (
            <Button variant="ghost" size="sm" disabled={disabled || busy !== null} onClick={props.onAutoToggle}>
              {autoConfig.enabled ? t(C.dreamPause) : t(C.dreamResume)}
            </Button>
          )}
        </Stack>
      }
    >
      {statusLoading ? (
        <LoadingState label={t(C.dreamStatusLoading)} />
      ) : autoConfig !== null ? (
        <Stack direction="horizontal" align="center" gap="sm" wrap className="memory-dream-meta">
          <span className="mono tabular-nums">{memoryDreamSchedule(autoConfig, locale)}</span>
          {autoConfig.enabled && status?.nextRunAt !== undefined && (
            <span className="text-subtle tabular-nums">{memoryDreamNextRun(status.nextRunAt, locale)}</span>
          )}
          <span className="text-subtle tabular-nums">{memoryTopicCount(displayedTopicCount, locale)}</span>
          {row !== undefined && <span className="text-subtle tabular-nums">{memoryDreamCandidates(row.candidateCount, locale)}</span>}
          {row?.lastRun !== undefined && <span className="text-subtle tabular-nums">{memoryDreamLastRun(row.lastRun, locale)}</span>}
        </Stack>
      ) : (
        <HelperText>{t(C.dreamLoadFailed)}</HelperText>
      )}
      {lastError && <HelperText className="memory-dream-diag">{memoryDreamLastError(lastError, locale)}</HelperText>}
      {agentTurnModelUnsupported && (
        <Callout tone="warn" title={t(C.dreamAgentTurnUnsupportedTitle)}>
          <div className="memory-dream-unsupported-notice callout-text" role="status">
            {t(C.dreamAgentTurnUnsupportedNotice)}
          </div>
        </Callout>
      )}
      {props.refreshFailed && (
        <Callout tone="warn">
          <div className="memory-dream-refresh-error" role="alert">
            <Stack direction="horizontal" align="center" gap="sm" wrap>
              <span>{t(C.dreamRefreshFailed)}</span>
              <Button variant="secondary" size="sm" disabled={disabled || busy !== null || props.memoryBusy} onClick={props.onRefreshRetry}>
                {t(C.retry)}
              </Button>
            </Stack>
          </div>
        </Callout>
      )}
      {error !== null && (
        <Callout tone="err">
          <ErrorText live>{error}</ErrorText>
        </Callout>
      )}
      <HelperText>{t(C.dreamGlobalHint)}</HelperText>
    </Card>
  )
}
