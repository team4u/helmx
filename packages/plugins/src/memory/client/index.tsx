/**
 * builtin:memory client component (Fast Refresh compliant: component exports only).
 * Renders Profile and project L0 MEMORY.md + L1 topic editor, toggle switch, and Dream status/controls.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { ProfileDetailSlotProps } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, Card, ConfirmDialog, EditorActions, ErrorText, Field, HelmxIcon, HelperText, IconButton, Input,
  LoadingState, MarkdownEditor, ScreenSection, Select, Stack, Switch, isImeComposingEvent, useKeepAliveCleanup, type SelectOption,
} from '@helmx/ui'
import { formatErrorMessage, usePluginContext, usePluginLocale, usePluginTranslator, useScreenParams } from '@helmx/plugin-client'
import {
  MEMORY_COPY as C, memoryCharCount, memoryConfirmDeleteTopicBody, memoryDreamCandidates,
  memoryDreamLastError, memoryDreamLastRun, memoryDreamNextRun, memoryDreamRunResult,
  memoryDreamSchedule, memoryLineCount, memoryTopicCharCount, memoryTopicCount,
} from './copy.ts'
import {
  CORE_TARGET_VALUE, DREAM_SKIP_REASON_AGENT_TURN_UNSUPPORTED, MAX_TOPICS_PER_PROFILE,
  isDreamRun, isMemoryResult, readDreamStatus, type DreamStatus, type MemoryGetResult, type MemoryScope, type MemoryTopicSummary,
} from './models.ts'
import { DreamChanges, ProjectMemorySearch } from './ProjectMemoryTools.tsx'
import './index.css'

type Operation = 'load' | 'toggle' | 'save' | 'topic-load' | 'topic-delete'
type DreamOperation = 'run' | 'auto' | 'retry' | 'status'
type PanelPatch = Partial<PanelState> | ((prev: PanelState) => Partial<PanelState>)
interface TargetDraft { content: string; description?: string }
interface Editor { saved?: TargetDraft; draft?: TargetDraft }
interface CreatingTopic { slug: string; description: string; content: string }

interface PanelState {
  enabled: boolean | null; topics: MemoryTopicSummary[]
  activeTarget: string; editors: Map<string, Editor>
  creating: CreatingTopic | null; confirmDeleteTopic: string | null; error: string | null; busy: Operation | null
  dreamStatus: DreamStatus | null; dreamError: string | null; dreamBusy: DreamOperation | 'initial' | null; dreamRefreshFailed: boolean
  notice?: string; dreamNotice?: { text: string; tone: 'ok' | 'warn' | 'info' }
}

const emptyPanel = (): PanelState => ({
  enabled: null, topics: [], activeTarget: CORE_TARGET_VALUE, editors: new Map(),
  creating: null, confirmDeleteTopic: null, error: null, busy: 'load',
  dreamStatus: null, dreamError: null, dreamBusy: 'initial', dreamRefreshFailed: false,
})
function isDirty({ saved, draft }: Editor) {
  return !!draft && (draft.content !== saved?.content || draft.description !== saved?.description)
}

// A save may finish after another edit. Only discard the exact submitted draft.
function refreshEditor(editors: Map<string, Editor>, result: MemoryGetResult, submitted?: TargetDraft) {
  const target = result.topic ?? CORE_TARGET_VALUE
  const saved = result.topic ? { content: result.content, description: result.description ?? '' } : { content: result.content }
  const draft = editors.get(target)?.draft
  editors.set(target, { saved, draft: draft === submitted ? undefined : draft })
}

function MemoryMarkdownField(props: {
  editorKey: string; value: string; isTopic: boolean; dirty?: boolean; project?: boolean; placeholder: string; ariaLabel: string; disabled: boolean
  onChange: (nextValue: string) => void; onSave?: () => void
}): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  return (
    <Field
      label={
        <span className="mono tabular-nums text-subtle">
          {props.isTopic ? memoryTopicCharCount(props.value.length, locale) : memoryCharCount(props.value.length, locale)}
          {props.value ? memoryLineCount(props.value.split('\n').length, locale) : ''}
        </span>
      }
      hint={props.dirty ? t(props.project ? C.projectDirty : C.dirtyHint) : undefined}
    >
      <MarkdownEditor
        key={props.editorKey} variant="field" promptSafe className="memory-section-editor" minRows={8} maxHeight={520}
        placeholder={props.placeholder} value={props.value} disabled={props.disabled}
        onSave={props.onSave} onChange={props.onChange} aria-label={props.ariaLabel}
      />
    </Field>
  )
}

function hasTopicDraft(topic: CreatingTopic | null) {
  return !!(topic?.slug || topic?.description || topic?.content)
}

function MemoryCreateTopicForm(props: {
  duplicate: boolean; creating: CreatingTopic; disabled: boolean; busy: Operation | null; dreamLocksContent: boolean
  onUpdate: (patch: Partial<CreatingTopic>) => void; onCancel: () => void; onCreate: () => void
}): ReactNode {
  const t = usePluginTranslator()
  const { creating, disabled, busy, dreamLocksContent, onUpdate, onCancel, onCreate } = props
  const slugInputRef = useRef<HTMLInputElement | null>(null)
  const [discard, setDiscard] = useState(false)
  const requestCancel = () => hasTopicDraft(creating) ? setDiscard(true) : onCancel()
  const canCreate = !discard && !props.duplicate && !disabled && busy === null && !dreamLocksContent && creating.slug.trim() !== ''
  useEffect(() => { slugInputRef.current?.focus({ preventScroll: true }) }, [])

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented || isImeComposingEvent(event)) return
    if (event.key === 'Escape' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (busy === null) { event.preventDefault(); event.stopPropagation(); requestCancel() }
      return
    }
    if (event.key === 'Enter' && !event.altKey && !event.shiftKey && event.metaKey !== event.ctrlKey) {
      event.preventDefault()
      if (canCreate) onCreate()
    }
  }

  return (
    <div onKeyDown={handleKeyDown}>
      <Stack gap="sm">
        <Field label={t(C.topicSlugLabel)} error={props.duplicate ? t(C.duplicateTopic) : undefined} hint={t(C.topicSlugHint)}>
          <Input ref={slugInputRef} mono prefix="memory/" suffix=".md" aria-label={t(C.topicSlugLabel)} placeholder={t(C.topicSlugPlaceholder)} value={creating.slug} disabled={disabled || busy !== null} onChange={(e) => onUpdate({ slug: e.target.value })} />
        </Field>
        <Field label={t(C.topicDescLabel)}>
          <Input aria-label={t(C.topicDescLabel)} placeholder={t(C.topicDescPlaceholder)} value={creating.description} disabled={disabled || busy !== null} onChange={(e) => onUpdate({ description: e.target.value })} />
        </Field>
        <MemoryMarkdownField editorKey="create" value={creating.content} isTopic placeholder={t(C.topicPlaceholder)} ariaLabel={t(C.topicTextareaLabel)} disabled={disabled || busy !== null} onSave={() => { if (canCreate) onCreate() }} onChange={(content) => onUpdate({ content })} />
        <EditorActions busy={busy !== null} saving={busy === 'save'} saveDisabled={!canCreate}
          onCancel={requestCancel} cancelLabel={t(C.cancelNewTopic)} onSave={onCreate} saveLabel={t(busy === 'save' ? C.creatingTopic : C.createTopic)} />
        <ConfirmDialog open={discard} danger onOpenChange={setDiscard} onConfirm={onCancel}
          title={t(C.discardTitle)} description={t(C.discardBody)} confirmText={t(C.discard)} cancelText={t(C.keepEditing)} />
      </Stack>
    </div>
  )
}

function MemoryEditorBody(props: {
  projectId?: string; view: PanelState; disabled: boolean; dreamLocksContent: boolean
  onPatch: (patch: PanelPatch) => void; onTargetChange: (nextTarget: string) => void
  onSave: () => void
}): ReactNode {
  const t = usePluginTranslator()
  const { projectId, view, disabled, dreamLocksContent, onPatch, onTargetChange, onSave } = props
  const [searchOpen, setSearchOpen] = useState(false)
  const [discard, setDiscard] = useState(false)
  const locked = disabled || view.busy !== null || dreamLocksContent
  const isCore = view.activeTarget === CORE_TARGET_VALUE
  const editor = view.editors.get(view.activeTarget)
  const value = editor?.draft ?? editor?.saved
  const activeDirty = editor && isDirty(editor)
  const removed = [...view.editors].flatMap(([topic, entry]) =>
    topic !== CORE_TARGET_VALUE && isDirty(entry) && !view.topics.some(tp => tp.topic === topic) ? [topic] : [])
  const coreLabel = projectId ? C.projectTitle : C.textareaLabel
  const corePlaceholder = projectId ? C.projectPlaceholder : C.placeholder
  const targetOptions: SelectOption<string>[] = [
    { value: CORE_TARGET_VALUE, label: t(C.targetCore) },
    ...removed.map((topic) => ({ value: topic, label: `memory/${topic}.md`, meta: t(C.projectDirty) })),
    ...view.topics.map((tp) => ({ value: tp.topic, label: `memory/${tp.topic}.md`, meta: <span className="mono tabular-nums text-subtle">{tp.chars}</span> })),
  ]
  const edit = (change: Partial<TargetDraft>) => onPatch(prev => {
    const entry = prev.editors.get(view.activeTarget)
    if (!entry?.saved) return {}
    const draft = { ...(entry.draft ?? entry.saved), ...change }
    return { editors: new Map(prev.editors).set(view.activeTarget, { ...entry, draft }) }
  })

  return (
    <Stack gap="sm" onKeyDown={event => {
      if (event.defaultPrevented || event.key !== 'Enter' || event.altKey || event.shiftKey || event.ctrlKey === event.metaKey || isImeComposingEvent(event)) return
      event.preventDefault()
      if (!locked && activeDirty) onSave()
    }}>
      <Stack direction="horizontal" align="center" gap="sm" className="memory-target-bar">
        <div className="memory-target-select">
          <Select size="sm" aria-label={t(C.targetSelectLabel)} value={view.activeTarget} options={targetOptions} searchable={targetOptions.length > 6} disabled={locked} onChange={(ev) => onTargetChange(ev.target.value)} />
        </div>
        {projectId && <IconButton size="sm" icon="search" label={t(C.search)} aria-expanded={searchOpen} disabled={locked} onClick={() => setSearchOpen(!searchOpen)} />}
        <Button variant="secondary" size="sm" icon="plus" title={t(C.newTopic)} aria-label={t(C.newTopic)} disabled={locked || view.topics.length >= MAX_TOPICS_PER_PROFILE} onClick={() => onPatch({ creating: { slug: '', description: '', content: '' }, error: null, notice: undefined })}>
          <span className="pane-action-label">{t(C.newTopic)}</span>
        </Button>
      </Stack>

      {projectId && searchOpen && (
        <ProjectMemorySearch projectId={projectId} disabled={locked} onSelect={(target) => { setSearchOpen(false); onTargetChange(target) }} />
      )}
      {removed.includes(view.activeTarget) && <Callout tone="warn">{t(C.removedTopic)}</Callout>}
      {!isCore && !editor?.saved ? (
        view.busy === 'topic-load' ? <LoadingState label={t(C.topicLoading)} /> : (
          <Stack direction="horizontal" align="center" gap="sm" wrap>
            <Button variant="secondary" size="sm" disabled={locked} onClick={() => onTargetChange(view.activeTarget)}>{t(C.retry)}</Button>
          </Stack>
        )
      ) : (
        <>
          {!isCore && (
            <Field label={t(C.topicDescLabel)}>
              <Input aria-label={t(C.topicDescLabel)} placeholder={t(C.topicDescPlaceholder)} value={value?.description ?? ''} disabled={disabled || view.busy === 'topic-delete'} onChange={(e) => edit({ description: e.target.value })} />
            </Field>
          )}
          <MemoryMarkdownField
            editorKey={view.activeTarget} project={!!projectId}
            value={value?.content ?? ''}
            isTopic={!isCore} dirty={activeDirty}
            placeholder={t(isCore ? corePlaceholder : C.topicPlaceholder)} ariaLabel={t(isCore ? coreLabel : C.topicTextareaLabel)}
            disabled={disabled || view.busy === 'topic-delete'}
            onSave={() => { if (!locked && activeDirty) onSave() }}
            onChange={content => edit({ content })}
          />
          <EditorActions busy={locked} saving={view.busy === 'save'} saveDisabled={!activeDirty}
            onCancel={activeDirty ? () => setDiscard(true) : undefined} cancelLabel={t(C.cancelNewTopic)}
            onSave={onSave} saveLabel={t(view.busy === 'save' ? C.saving : C.save)}
            remove={!isCore && !removed.includes(view.activeTarget) ? {
              label: t(view.busy === 'topic-delete' ? C.deletingTopic : C.deleteTopic), pending: view.busy === 'topic-delete',
              onClick: () => onPatch({ confirmDeleteTopic: view.activeTarget }),
            } : undefined} />
          <ConfirmDialog open={discard} danger onOpenChange={setDiscard}
            title={t(C.discardTitle)} description={t(C.discardBody)} confirmText={t(C.discard)} cancelText={t(C.keepEditing)}
            onConfirm={() => {
              const editors = new Map(view.editors)
              const missing = removed.includes(view.activeTarget)
              if (missing) editors.delete(view.activeTarget)
              else editors.set(view.activeTarget, { saved: editor?.saved })
              onPatch({ editors, activeTarget: missing ? CORE_TARGET_VALUE : view.activeTarget, error: null, notice: undefined })
            }} />
        </>
      )}
    </Stack>
  )
}

export function ProfileMemorySection({ profileId, isNew, disabled, registerEditSection }: ProfileDetailSlotProps): ReactNode {
  const t = usePluginTranslator()
  if (isNew) return <Card variant="subtle" title={t(C.sectionTitle)}><HelperText>{t(C.newProfileHint)}</HelperText></Card>
  const id = profileId.trim()
  return id ? <MemorySection key={id} scope={{ profileId: id }} disabled={disabled} registerEditSection={registerEditSection} /> : null
}

type DirtyHandler = (dirty: boolean) => void

export function ProjectMemorySection({ projectId, disabled = false, onDirtyChange }: { projectId: string; disabled?: boolean; onDirtyChange?: DirtyHandler }): ReactNode {
  const id = projectId.trim()
  return id ? <MemorySection key={id} scope={{ projectId: id }} disabled={disabled} onDirtyChange={onDirtyChange} /> : null
}

function ProjectMemoryBlock({ titleExtra, count, children, dream, toggle }: { titleExtra: ReactNode; count: ReactNode; children: ReactNode; dream: ReactNode; toggle: ReactNode }) {
  const t = usePluginTranslator()
  const route = useScreenParams()
  const target = route?.params.section === 'memory'
  const [open, setOpen] = useState(target)
  const anchor = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!target || !route) return
    if (!open) { setOpen(true); return }
    anchor.current?.scrollIntoView({ block: 'start' })
    route.setParams({ section: undefined }, { push: false })
  }, [target, route, open])
  return <>
    <ScreenSection ref={anchor} className="memory-project" collapsible open={open} onOpenChange={setOpen}
      title={t(C.projectTitle)} count={count} actions={toggle} titleExtra={titleExtra}>{children}</ScreenSection>
    {open && dream}
  </>
}

function ProjectDreamSummary({ view }: { view: PanelState }) {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const { dreamStatus: status, dreamBusy } = view
  const summary = dreamBusy === 'run' || status?.running ? t(C.dreamRunning)
    : !status ? t(dreamBusy ? C.dreamStatusLoading : C.dreamUnavailable)
    : status.lastRun ? memoryDreamLastRun(status.lastRun, locale)
    : t(status.config.enabled ? C.dreamNotRun : C.dreamPaused)
  return <span className="memory-project-dream tabular-nums" title={view.dreamError ?? summary}>Dream · {summary}</span>
}

function MemorySection({ scope, disabled, onDirtyChange, registerEditSection }: {
  scope: MemoryScope; disabled: boolean; onDirtyChange?: DirtyHandler
  registerEditSection?: ProfileDetailSlotProps['registerEditSection']
}): ReactNode {
  const { callAction } = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const projectId = 'projectId' in scope ? scope.projectId : undefined
  const [view, setView] = useState(emptyPanel)
  const dirty = [...view.editors.values()].some(isDirty) || hasTopicDraft(view.creating)
  const writing = view.busy === 'save' || view.busy === 'topic-delete'
  useEffect(() => {
    if (writing || dirty) return registerEditSection?.(writing ? 'busy' : 'dirty')
  }, [dirty, writing, registerEditSection])
  useEffect(() => { onDirtyChange?.(dirty) }, [dirty, onDirtyChange])
  useKeepAliveCleanup(() => onDirtyChange?.(false))
  const panel = useRef(view)
  const generation = useRef(0)
  const host = useRef({ callAction, scope, t })
  host.current = { callAction, scope, t }

  // Read the latest drafts after each await, including edits made during a save or Dream.
  const patch = useCallback((change: PanelPatch) => {
    const prev = panel.current
    panel.current = { ...prev, ...(typeof change === 'function' ? change(prev) : change) }
    setView(panel.current)
  }, [])

  const get = useCallback(async (topic?: string) => {
    const { callAction, scope } = host.current
    const result = await callAction('get', topic === undefined ? scope : { ...scope, topic })
    if (!isMemoryResult(result, scope, topic)) throw new Error(host.current.t(C.memoryMalformed))
    return result
  }, [])

  const loadStatus = useCallback(async (token: number) => {
    const { callAction, scope } = host.current
    try {
      const status = readDreamStatus(await callAction('dream_status', scope), scope)
      if (token !== generation.current) return
      patch({ dreamStatus: status, dreamError: status ? null : host.current.t(C.dreamMalformed) })
      return status
    } catch (err) {
      if (token === generation.current) patch({ dreamStatus: null, dreamError: formatErrorMessage(err) })
    }
  }, [patch])

  const load = useCallback(async (token: number) => {
    patch({ busy: 'load', error: null })
    try {
      const memory = await get()
      if (token !== generation.current) return
      const editors = new Map(panel.current.editors)
      const core = editors.get(CORE_TARGET_VALUE)
      if (core && !isDirty(core)) editors.delete(CORE_TARGET_VALUE)
      refreshEditor(editors, memory)
      patch({ enabled: memory.enabled, topics: memory.topics ?? [], editors })
    } catch (err) {
      if (token !== generation.current) return
      const editors = new Map(panel.current.editors)
      editors.set(CORE_TARGET_VALUE, { draft: editors.get(CORE_TARGET_VALUE)?.draft })
      patch({ enabled: null, editors, error: formatErrorMessage(err) })
    } finally {
      if (token === generation.current) patch({ busy: null })
    }
  }, [get, patch])

  useEffect(() => {
    const token = ++generation.current
    patch({ dreamBusy: 'initial' })
    void load(token)
    void loadStatus(token).then(() => {
      if (token === generation.current) patch({ dreamBusy: null })
    })
    return () => { generation.current++ }
  }, [load, loadStatus, patch])

  const runPanelOp = async (busy: Operation, op: (token: number) => Promise<void>) => {
    if (disabled || panel.current.busy || (panel.current.dreamBusy && panel.current.dreamBusy !== 'initial')) return
    const token = generation.current
    patch({ busy, error: null, notice: undefined, confirmDeleteTopic: null })
    try { await op(token) }
    catch (err) { if (token === generation.current) patch({ error: formatErrorMessage(err) }) }
    finally { if (token === generation.current) patch({ busy: null }) }
  }

  const handleToggle = (enabled: boolean) => {
    void runPanelOp('toggle', async (token) => {
      await callAction('configure', { ...scope, enabled })
      if (token === generation.current) await load(token)
    })
  }

  const handleTargetChange = (activeTarget: string) => {
    patch({ activeTarget, error: null, notice: undefined })
    if (activeTarget === CORE_TARGET_VALUE || view.editors.has(activeTarget)) return
    void runPanelOp('topic-load', async (token) => {
      const topic = await get(activeTarget)
      if (token !== generation.current) return
      const editors = new Map(panel.current.editors)
      refreshEditor(editors, topic)
      patch({ topics: topic.topics ?? view.topics, editors })
    })
  }

  const creatingSlug = view.creating?.slug.trim()
  const duplicate = !!creatingSlug && (view.topics.some((tp) => tp.topic === creatingSlug) || view.editors.has(creatingSlug))
  const handleSave = () => {
    const { creating, activeTarget } = view
    const topic = creating ? creatingSlug : activeTarget === CORE_TARGET_VALUE ? undefined : activeTarget
    const draft = creating ?? view.editors.get(activeTarget)?.draft
    if (!draft || (creating && (!topic || duplicate))) return
    void runPanelOp('save', async (token) => {
      await callAction('set', {
        ...scope, ...(topic ? { topic } : {}), text: draft.content, mode: 'replace',
        ...(topic && (!creating || creating.description.trim()) ? { description: draft.description } : {}),
      })
      if (token !== generation.current) return
      const fresh = await get(topic)
      if (token !== generation.current) return
      const editors = new Map(panel.current.editors)
      refreshEditor(editors, fresh, draft)
      patch({
        editors, topics: fresh.topics ?? view.topics,
        ...(topic ? { creating: null, activeTarget: topic } : { enabled: fresh.enabled }),
        notice: t(creating ? C.topicCreatedNotice : topic ? C.topicSavedNotice : C.savedNotice),
      })
    })
  }

  const handleDeleteTopicConfirm = () => {
    const topic = view.confirmDeleteTopic
    if (!topic) return
    void runPanelOp('topic-delete', async (token) => {
      await callAction('delete', { ...scope, topic })
      if (token !== generation.current) return
      const editors = new Map(panel.current.editors)
      editors.delete(topic)
      patch({ editors, topics: view.topics.filter(tp => tp.topic !== topic), activeTarget: CORE_TARGET_VALUE })
      const fresh = await get()
      if (token !== generation.current) return
      const updated = new Map(panel.current.editors)
      refreshEditor(updated, fresh)
      patch({ enabled: fresh.enabled, editors: updated, topics: fresh.topics ?? [], notice: t(C.topicDeletedNotice) })
    })
  }

  const refreshMemoryAfterDream = async (token: number) => {
    try {
      const memory = await get()
      if (token !== generation.current) return
      const topics = memory.topics ?? []
      const active = panel.current.activeTarget
      const fresh = topics.some((tp) => tp.topic === active) ? await get(active) : undefined
      if (token !== generation.current) return
      // Inactive clean topics must be fetched again. Keep even deleted topics reachable if they have a draft.
      const editors = new Map([...panel.current.editors].filter(([, entry]) => isDirty(entry)))
      const kept = editors.size > 0
      refreshEditor(editors, memory)
      if (fresh) refreshEditor(editors, fresh)
      patch({
        enabled: memory.enabled, topics, editors, activeTarget: editors.has(active) ? active : CORE_TARGET_VALUE,
        dreamRefreshFailed: false, notice: undefined, error: null,
      })
      return kept
    } catch (err) {
      if (token === generation.current) patch({ dreamRefreshFailed: true, error: formatErrorMessage(err) })
    }
  }

  const handleDream = async (busy: DreamOperation) => {
    if (disabled || panel.current.busy || panel.current.dreamBusy) return
    const token = generation.current
    patch({ dreamBusy: busy, dreamError: null, ...(busy === 'retry' ? {} : { dreamNotice: undefined }) })
    try {
      if (busy === 'auto') {
        if (!view.dreamStatus) return
        const enabled = !view.dreamStatus.autoEnabled
        // Profile scheduling is global. Project scheduling must always carry the project ID.
        await callAction('dream_configure', projectId ? { projectId, enabled } : { enabled })
        if (token !== generation.current) return
        const status = await loadStatus(token)
        if (!status || token !== generation.current) return
        if (projectId && enabled && !status.autoEnabled) {
          patch({ dreamNotice: { text: t(C.dreamStillPaused), tone: 'warn' } })
        } else if (status.autoEnabled === enabled && (!enabled || status.globalEnabled)) {
          patch({ dreamNotice: { text: t(enabled ? C.dreamResumedNotice : C.dreamPausedNotice), tone: 'ok' } })
        }
        return
      }
      if (busy === 'run') {
        const result = await callAction('dream', scope)
        if (token !== generation.current) return
        if (!isDreamRun(result, scope)) throw new Error(t(C.dreamMalformed))
        const kept = result.applied && await refreshMemoryAfterDream(token)
        if (token !== generation.current) return
        const notice = memoryDreamRunResult(result, locale)
        const warn = result.conflict || kept || (!result.ran && result.reason === DREAM_SKIP_REASON_AGENT_TURN_UNSUPPORTED)
        patch({ dreamNotice: { text: kept ? `${notice} ${t(C.dreamDraftKept)}` : notice, tone: warn ? 'warn' : result.applied ? 'ok' : 'info' } })
        await loadStatus(token)
        return
      }
      if (busy === 'status') {
        const status = await loadStatus(token)
        if (token !== generation.current || !status) return
        const previous = view.dreamStatus
        const changed = projectId
          ? status.lastChange && status.lastChange.at !== previous?.lastChange?.at
          : status.lastRun?.applied && status.lastRun.lastRunAt !== undefined &&
            (!previous?.lastRun?.applied || status.lastRun.lastRunAt !== previous.lastRun.lastRunAt)
        if (!changed) return
      }
      const kept = await refreshMemoryAfterDream(token)
      if (kept && token === generation.current) patch({ dreamNotice: { text: t(C.dreamDraftKept), tone: 'warn' } })
    } catch (err) {
      if (token === generation.current) patch({ dreamError: formatErrorMessage(err) })
    } finally {
      if (token === generation.current) patch({ dreamBusy: null })
    }
  }

  const switchLabel = t(projectId ? C.projectSwitch : C.switchLabel)
  const dreamLocksContent = view.dreamBusy !== null && view.dreamBusy !== 'initial'
  const toggle = view.enabled !== null && <Switch checked={view.enabled} disabled={disabled || view.busy !== null || dreamLocksContent}
    onChange={handleToggle} aria-label={switchLabel} title={switchLabel} />
  const count = view.enabled !== null && memoryTopicCount(view.topics.length, locale)
  const error = view.error !== null && <Callout tone="err"><ErrorText live>{view.error}</ErrorText></Callout>
  const notice = view.notice && <Callout tone="ok"><span role="status">{view.notice}</span></Callout>
  const editor = view.enabled === null ? (
    view.busy === 'load' ? <LoadingState label={t(C.loading)} /> : view.error === null ? <HelperText>{t(C.notLoaded)}</HelperText> : (
      <Stack direction="horizontal" align="center" gap="sm" wrap>
        <HelperText>{t(projectId ? C.projectLoadFailed : C.loadFailed)}</HelperText>
        <Button variant="secondary" size="sm" disabled={view.busy !== null} onClick={() => void load(generation.current)}>{t(C.retry)}</Button>
      </Stack>
    )
  ) : !view.enabled ? (
    <HelperText>{t(projectId ? C.projectDisabled : C.disabledHint)}</HelperText>
  ) : view.creating ? (
    <MemoryCreateTopicForm
      duplicate={duplicate} creating={view.creating} disabled={disabled} busy={view.busy} dreamLocksContent={dreamLocksContent}
      onUpdate={(changes) => patch((prev) => ({ creating: prev.creating ? { ...prev.creating, ...changes } : null }))}
      onCancel={() => patch({ creating: null, error: null })} onCreate={handleSave}
    />
  ) : (
    <MemoryEditorBody
      projectId={projectId} view={view} disabled={disabled} dreamLocksContent={dreamLocksContent}
      onPatch={patch} onTargetChange={handleTargetChange} onSave={handleSave}
    />
  )
  const dream = view.enabled ? (
    <MemoryDreamBlock
      project={!!projectId} disabled={disabled} status={view.dreamStatus}
      error={view.dreamError} notice={view.dreamNotice} busy={view.dreamBusy} refreshFailed={view.dreamRefreshFailed} memoryBusy={view.busy !== null}
      onAction={handleDream}
    />
  ) : null
  return (
    <Stack gap="md">
      {projectId ? <>
        <ProjectMemoryBlock count={count} dream={dream} toggle={toggle}
          titleExtra={<>
            {dirty && <Badge tone="warn">{t(C.projectDirty)}</Badge>}
            {view.enabled && <ProjectDreamSummary view={view} />}
          </>}>
          {notice}
          {view.enabled !== null && editor}
        </ProjectMemoryBlock>
        {error}
        {view.enabled === null && editor}
      </> : <>
        <Card variant="subtle" title={
          <Stack direction="horizontal" gap="sm" align="center" inline wrap>
            {t(C.sectionTitle)}
            {count && <span className="text-subtle tabular-nums memory-topic-count">{count}</span>}
          </Stack>
        } actions={toggle}>
          {notice}
          {error}
          {editor}
        </Card>
        {dream}
      </>}
      <ConfirmDialog
        open={view.confirmDeleteTopic !== null} onOpenChange={(open) => { if (!open) patch({ confirmDeleteTopic: null }) }}
        title={t(C.confirmDeleteTopicTitle)}
        description={view.confirmDeleteTopic !== null ? memoryConfirmDeleteTopicBody(view.confirmDeleteTopic, locale) : ''}
        confirmText={t(C.deleteTopic)} cancelText={t(C.cancelNewTopic)} danger
        onConfirm={handleDeleteTopicConfirm} onCancel={() => patch({ confirmDeleteTopic: null })}
      />
    </Stack>
  )
}

function MemoryDreamBlock(props: {
  project: boolean; disabled: boolean; status: DreamStatus | null; error: string | null
  notice?: PanelState['dreamNotice']; busy: PanelState['dreamBusy']; refreshFailed: boolean; memoryBusy: boolean
  onAction: (operation: DreamOperation) => void
}): ReactNode {
  const t = usePluginTranslator()
  const locale = usePluginLocale()
  const { status, error, busy, disabled } = props
  const locked = disabled || busy !== null || props.memoryBusy
  const statusLoading = status === null && (busy === 'initial' || busy === 'status')
  const dreamRunning = busy === 'run' || status?.running
  const agentTurnModelUnsupported = !dreamRunning && status?.lastRun !== undefined && !status.lastRun.ran && status.lastRun.reason === DREAM_SKIP_REASON_AGENT_TURN_UNSUPPORTED

  return (
    <Card
      variant="subtle"
      title={<Stack direction="horizontal" align="center" gap="xs" inline><HelmxIcon name="moon-star" size={12} /><span>{t(C.dreamTitle)}</span></Stack>}
      actions={<IconButton size="sm" icon="refresh-cw" label={t(C.dreamRefresh)} pending={busy === 'initial' || busy === 'status'} disabled={locked} onClick={() => props.onAction('status')} />}
    >
      {statusLoading ? <LoadingState label={t(C.dreamStatusLoading)} /> : status ? (
        <Stack direction="horizontal" align="center" gap="sm" wrap className="memory-dream-meta">
          <span className="mono tabular-nums">{memoryDreamSchedule(status.config, locale)}</span>
          {status.config.enabled && status.nextRunAt !== undefined && <span className="text-subtle tabular-nums">{memoryDreamNextRun(status.nextRunAt, locale)}</span>}
          <span className="text-subtle tabular-nums">{memoryDreamCandidates(status.candidateCount, locale)}</span>
          {status.lastRun !== undefined && <span className="text-subtle tabular-nums">{memoryDreamLastRun(status.lastRun, locale)}</span>}
        </Stack>
      ) : <HelperText>{t(C.dreamLoadFailed)}</HelperText>}
      <Stack direction="horizontal" align="center" gap="xs" wrap>
        <Button size="sm" icon="moon-star" pending={busy === 'run'} disabled={locked || statusLoading || dreamRunning} onClick={() => props.onAction('run')}>
          {dreamRunning ? t(C.dreamRunning) : t(C.dreamRun)}
        </Button>
        {status && (
          <Button variant="ghost" size="sm" disabled={locked} pending={busy === 'auto'} onClick={() => props.onAction('auto')}>
            {status.autoEnabled ? t(C.dreamPause) : t(C.dreamResume)}
          </Button>
        )}
      </Stack>
      {props.project && status && !status.globalEnabled && (
        <HelperText>{t(status.autoEnabled ? C.projectDreamWaiting : C.projectDreamGlobalPaused)}</HelperText>
      )}
      {status?.lastChange && <DreamChanges key={status.lastChange.at} change={status.lastChange} />}
      {status?.lastRun?.error && <HelperText className="memory-dream-diag">{memoryDreamLastError(status.lastRun.error, locale)}</HelperText>}
      {props.notice && <Callout tone={props.notice.tone}><span role="status">{props.notice.text}</span></Callout>}
      {agentTurnModelUnsupported && props.notice?.tone !== 'warn' && (
        <Callout tone="warn" title={t(C.dreamAgentTurnUnsupportedTitle)}>
          <div className="memory-dream-unsupported-notice callout-text" role="status">{t(C.dreamAgentTurnUnsupportedNotice)}</div>
        </Callout>
      )}
      {props.refreshFailed && (
        <Callout tone="warn">
          <div className="memory-dream-refresh-error" role="alert">
            <Stack direction="horizontal" align="center" gap="sm" wrap>
              <span>{t(C.dreamRefreshFailed)}</span>
              <Button variant="secondary" size="sm" disabled={locked} onClick={() => props.onAction('retry')}>{t(C.retry)}</Button>
            </Stack>
          </div>
        </Callout>
      )}
      {error !== null && <Callout tone="err"><ErrorText live>{error}</ErrorText></Callout>}
      <HelperText>{t(props.project ? C.projectDreamHint : C.dreamGlobalHint)}</HelperText>
    </Card>
  )
}
