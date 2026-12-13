import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { DragEvent } from 'react'
import type { ArtifactMetadata, ContextReference, ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  EmptyState,
  HelmxIcon,
  List,
  ListRow,
  SearchBox,
  TabCount,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@helmx/ui'
import {
  HelmxExternalStoreContext,
  useConversationArtifacts,
  useConversationDetail,
  useConversationSummary,
  useConversations,
  usePrimaryTarget,
  useSseConnected,
  useStoreActions,
} from '../lib/store-context.js'
import type { WorkbenchParamsState } from '../lib/store/types.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { artifactsApi } from '../lib/api.js'
import { formatBytes, formatFullTimestamp, formatMessageTime } from '../lib/format.js'
import { dispatchComposerInsert, type ComposerInsertAttachment } from './composer-insert-bridge.js'
import { isArtifactLineageAuthorized } from './composer-drag-drop.js'
import { buildArtifactTextReference, writeArtifactDragData } from './preview-selection-model.js'
import { useKeepAliveBlobUrl } from './use-keep-alive-blob-url.js'
import {
  artifactFormatLabel,
  artifactIconName,
  artifactMimeRedundant,
  artifactKindLabel,
  buildWorkbenchFooter,
  collectRelatedSubtaskArtifacts,
  isImageArtifact,
  organizeConversationArtifacts,
  resolveActiveWorkbenchTab,
  type CorrelatedArtifactItem,
  type WorkbenchArtifactFilter,
  type WorkbenchTab,
} from './workbench-model.js'

const EMPTY_ARTIFACTS_MAP: Readonly<Record<number, ArtifactMetadata[] | undefined>> = {}
const NOOP_UNSUB = (): void => {}
const WORKBENCH_COMPOSER_INSERT_EVENT = 'helmx:workbench-composer-insert'
const WORKBENCH_LOCATE_ENTRY_EVENT = 'helmx:workbench-locate-entry'

interface WorkbenchComposerInsertDetail {
  readonly conversationId?: number
  readonly references?: ReadonlyArray<ContextReference>
  readonly attachments?: ReadonlyArray<ComposerInsertAttachment>
  readonly insertText?: string
  readonly focus?: boolean
}

interface WorkbenchLocateEntryDetail {
  readonly conversationId?: number
  readonly entryId?: string
}

function ArtifactThumb({ artifactId, filename }: { artifactId: string; filename: string }) {
  const { url: thumbUrl } = useKeepAliveBlobUrl(
    artifactId,
    (signal) => artifactsApi.fetchBlob(artifactId, true, signal),
    { rejectEmpty: true },
  )

  if (thumbUrl !== null) {
    return <img src={thumbUrl} alt={filename} className="artifact-thumb-img" loading="lazy" />
  }
  return <HelmxIcon name="file" size={16} />
}

interface ArtifactCardProps {
  item: CorrelatedArtifactItem
  sourceConversationId: number
  compact?: boolean
  isDownloading: boolean
  onPreview: (artifact: ArtifactMetadata, sourceConversationId: number) => void
  onDownload: (artifact: ArtifactMetadata) => void
  onReference?: (artifact: ArtifactMetadata, sourceConversationId: number) => void
  onLocateTurn?: (entryId: string, sourceConversationId: number) => void
}

function ArtifactCard({
  item,
  sourceConversationId,
  compact = false,
  isDownloading,
  onPreview,
  onDownload,
  onReference,
  onLocateTurn,
}: ArtifactCardProps) {
  const { artifact, turn } = item
  const { t } = useWebLocale()
  const formatLabel = artifactFormatLabel(artifact.mimeType, artifact.name, t)
  const timestamp = artifact.createdAt > 0 ? formatMessageTime(artifact.createdAt) : ''
  // Do not duplicate the raw MIME string once the display format is derived from it (full MIME remains visible in preview).
  const mimeRedundant = artifactMimeRedundant(artifact.mimeType, artifact.name)

  const handleDragStart = (event: DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer === null) return
    writeArtifactDragData(event.dataTransfer, {
      artifactId: artifact.id,
      name: artifact.name,
      mimeType: artifact.mimeType,
      size: artifact.size,
      conversationId: sourceConversationId,
    })
  }

  return (
    <ListRow
      data-artifact-id={artifact.id}
      data-artifact-kind={artifact.kind}
      draggable
      onDragStart={handleDragStart}
      onSelect={() => onPreview(artifact, sourceConversationId)}
      leading={
        <span className={compact ? 'artifact-thumb artifact-thumb-compact' : 'artifact-thumb'} aria-hidden="true">
          {!compact && isImageArtifact(artifact.mimeType) ? (
            <ArtifactThumb artifactId={artifact.id} filename={artifact.name} />
          ) : (
            <HelmxIcon name={artifactIconName(artifact.mimeType, artifact.kind)} size={compact ? 14 : 16} />
          )}
        </span>
      }
      title={artifact.name}
      meta={
        <>
          <Badge tone={artifact.kind === 'registered' ? 'accent' : 'neutral'}>
            {artifactKindLabel(artifact.kind, t)}
          </Badge>
          {turn !== undefined ? (
            <Badge tone="neutral" className="artifact-turn-badge tabular-nums">
              {t('conv.workbench.turnTag', { turn: turn.turnNumber })}
            </Badge>
          ) : null}
          <span
            className="artifact-format"
            title={mimeRedundant ? artifact.mimeType : undefined}
          >
            {formatLabel}
          </span>
          {mimeRedundant ? null : (
            <span className="mono artifact-mime" title={artifact.mimeType}>{artifact.mimeType}</span>
          )}
          <span className="mono tabular-nums">{formatBytes(artifact.size)}</span>
          {timestamp !== '' ? (
            <span title={formatFullTimestamp(artifact.createdAt)}>
              {timestamp}
            </span>
          ) : null}
        </>
      }
      actions={
        <>
          {turn !== undefined && onLocateTurn !== undefined ? (
            <Button
              variant="ghost"
              size="xs"
              icon="arrow-up-right"
              className="artifact-action-btn"
              aria-label={t('conv.workbench.locateInConversation')}
              title={t('conv.workbench.locateInConversation')}
              onClick={() => onLocateTurn(turn.entryId, sourceConversationId)}
            >
              <span>{t('conv.workbench.locateInConversation')}</span>
            </Button>
          ) : null}
          {onReference !== undefined ? (
            <Button
              variant="ghost"
              size="xs"
              icon="paperclip"
              className="artifact-action-btn"
              aria-label={t('conv.workbench.referenceInComposer')}
              title={t('conv.preview.referenceInComposerTitle')}
              onClick={() => onReference(artifact, sourceConversationId)}
            >
              <span>{t('conv.workbench.referenceInComposer')}</span>
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="xs"
            icon="eye"
            className="artifact-action-btn"
            aria-label={t('conv.attachment.previewName', { name: artifact.name })}
            title={t('conv.workbench.preview')}
            onClick={() => onPreview(artifact, sourceConversationId)}
          >
            <span>{t('conv.workbench.preview')}</span>
          </Button>
          <Button
            variant="ghost"
            size="xs"
            icon="download"
            pending={isDownloading}
            className="artifact-action-btn"
            aria-label={t('conv.workbench.downloadName', { name: artifact.name })}
            title={t('common.download')}
            onClick={() => onDownload(artifact)}
          >
            <span>{isDownloading ? t('conv.workbench.downloading') : t('common.download')}</span>
          </Button>
        </>
      }
    />
  )
}

function ArtifactsTab({ conversationId }: { conversationId: number }) {
  const external = useContext(HelmxExternalStoreContext)
  const rawArtifacts = useConversationArtifacts(conversationId)
  const detail = useConversationDetail(conversationId)
  const summary = useConversationSummary(conversationId)
  const conversations = useConversations()
  const primaryTarget = usePrimaryTarget()
  const parentConversationId = summary?.parentConversationId
  const parentArtifactsRaw = useConversationArtifacts(parentConversationId)
  const parentSummary = useConversationSummary(parentConversationId)
  const allArtifactsMap = useSyncExternalStore(
    useCallback((listener) => (external !== null ? external.zustand.subscribe(listener) : NOOP_UNSUB), [external]),
    () => (external !== null ? external.zustand.getState().conversationArtifacts : EMPTY_ARTIFACTS_MAP),
    () => EMPTY_ARTIFACTS_MAP,
  )
  const { openArtifactPreview, openTarget, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const artifacts = useMemo(() => (Array.isArray(rawArtifacts) ? rawArtifacts : []), [rawArtifacts])
  const [filter, setFilter] = useState<WorkbenchArtifactFilter>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [spillExpanded, setSpillExpanded] = useState(false)
  const [relatedExpanded, setRelatedExpanded] = useState(false)
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  const spillPanelId = useId()
  const relatedPanelId = useId()

  const organized = useMemo(
    () =>
      organizeConversationArtifacts({
        artifacts,
        entries: detail?.entries,
        filter,
        query: searchQuery,
      }),
    [artifacts, detail?.entries, filter, searchQuery],
  )

  const subtaskGroups = useMemo(
    () =>
      collectRelatedSubtaskArtifacts({
        rootConversationId: conversationId,
        conversations,
        artifactsByConversation: allArtifactsMap,
      }),
    [conversationId, conversations, allArtifactsMap],
  )
  const parentArtifacts = useMemo(
    () => (Array.isArray(parentArtifactsRaw) ? parentArtifactsRaw : []),
    [parentArtifactsRaw],
  )
  const hasRelatedArtifacts = parentArtifacts.length > 0 || subtaskGroups.length > 0

  const targetConversationId =
    primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : conversationId

  const handlePreview = (artifact: ArtifactMetadata, sourceConvId: number) => {
    openArtifactPreview({ artifactId: artifact.id, conversationId: sourceConvId })
  }

  const handleDownload = (artifact: ArtifactMetadata) => {
    setDownloadingId(artifact.id)
    void artifactsApi.downloadToBrowser(artifact.id, artifact.name)
      .catch((err) => {
        pushNotice({
          type: 'notification',
          level: 'error',
          title: t('conv.workbench.downloadFailed'),
          body: err instanceof Error ? err.message : String(err),
        })
      })
      .finally(() => {
        setDownloadingId((current) => (current === artifact.id ? null : current))
      })
  }

  const handleLocateTurn = (entryId: string, sourceConvId: number) => {
    openTarget({ kind: 'conversation', conversationId: sourceConvId }, { highlightEntryId: entryId })
  }

  const handleReference = (artifact: ArtifactMetadata, sourceConvId: number) => {
    const authorized = isArtifactLineageAuthorized(conversations, targetConversationId, sourceConvId)
    const delivered = dispatchComposerInsert({
      conversationId: targetConversationId,
      ...(authorized
        ? {
            attachments: [
              {
                artifactId: artifact.id,
                name: artifact.name,
                mimeType: artifact.mimeType,
                size: artifact.size,
                sourceConversationId: sourceConvId,
              },
            ],
          }
        : {
            insertText: buildArtifactTextReference(artifact.id, artifact.name),
          }),
      focus: true,
    })
    if (!delivered) {
      openTarget({ kind: 'conversation', conversationId: targetConversationId })
    }
    pushNotice({
      type: 'notification',
      level: 'info',
      title: t('conv.preview.referencedNotice'),
    })
  }

  if (artifacts.length === 0 && !hasRelatedArtifacts) {
    return (
      <EmptyState compact title={t('conv.workbench.noArtifacts')} />
    )
  }

  const showControls = artifacts.length >= 6 || filter !== 'all' || searchQuery.trim() !== ''
  const showDeliverablesSection = filter !== 'spill'
  const showSpillsSection = organized.spills.length > 0 && (filter === 'all' || filter === 'spill')
  const effectiveSpillExpanded = filter === 'spill' || searchQuery.trim() !== '' || spillExpanded
  const hasSearchNoMatch =
    artifacts.length > 0 && organized.deliverables.length === 0 && organized.spills.length === 0 && (searchQuery.trim() !== '' || filter !== 'all')

  return (
    <div className="workbench-artifacts-body">
      {showControls ? (
        <div className="workbench-artifacts-controls">
          <Tabs
            variant="pills"
            size="sm"
            value={filter}
            onValueChange={(next) => setFilter(next as WorkbenchArtifactFilter)}
          >
            <TabsList aria-label={t('conv.workbench.artifactsTab')}>
              <TabsTrigger value="all">
                <span>{t('conv.workbench.filterAll')}</span>
                <TabCount>{organized.counts.all}</TabCount>
              </TabsTrigger>
              {organized.counts.registered > 0 ? (
                <TabsTrigger value="registered">
                  <span>{t('conv.workbench.filterDeliverables')}</span>
                  <TabCount>{organized.counts.registered}</TabCount>
                </TabsTrigger>
              ) : null}
              {organized.counts.upload > 0 ? (
                <TabsTrigger value="upload">
                  <span>{t('conv.workbench.filterUploads')}</span>
                  <TabCount>{organized.counts.upload}</TabCount>
                </TabsTrigger>
              ) : null}
              {organized.counts.spill > 0 ? (
                <TabsTrigger value="spill">
                  <span>{t('conv.workbench.filterSpills')}</span>
                  <TabCount>{organized.counts.spill}</TabCount>
                </TabsTrigger>
              ) : null}
            </TabsList>
          </Tabs>
          {artifacts.length >= 6 || searchQuery.trim() !== '' ? (
            <SearchBox
              size="sm"
              value={searchQuery}
              onChange={setSearchQuery}
              placeholder={t('conv.workbench.searchArtifacts')}
              ariaLabel={t('conv.workbench.searchArtifacts')}
            />
          ) : null}
        </div>
      ) : null}

      {artifacts.length === 0 ? (
        <EmptyState compact title={t('conv.workbench.noArtifacts')} />
      ) : hasSearchNoMatch ? (
        <EmptyState compact title={t('conv.workbench.noMatchingArtifacts')} />
      ) : (
        <>
          {showDeliverablesSection ? (
            <section className="artifact-section" aria-label={t('conv.workbench.registeredSectionAria')}>
              <div className="artifact-section-head">
                <span className="artifact-section-title">{t('conv.workbench.deliverablesTitle')}</span>
                <Badge tone="neutral" className="tabular-nums">{organized.deliverables.length}</Badge>
              </div>
              {organized.deliverables.length === 0 ? (
                <EmptyState compact title={t('conv.workbench.noDeliverables')} />
              ) : (
                <List density="compact" label={t('conv.workbench.registeredSectionAria')}>
                  {organized.deliverables.map((item) => (
                    <ArtifactCard
                      key={item.artifact.id}
                      item={item}
                      sourceConversationId={conversationId}
                      isDownloading={downloadingId === item.artifact.id}
                      onPreview={handlePreview}
                      onDownload={handleDownload}
                      onReference={handleReference}
                      onLocateTurn={handleLocateTurn}
                    />
                  ))}
                </List>
              )}
            </section>
          ) : null}

          {showSpillsSection ? (
            <section className="artifact-spill-section" aria-label={t('conv.workbench.spillTitle')}>
              <button
                type="button"
                className="artifact-spill-toggle"
                aria-expanded={effectiveSpillExpanded}
                aria-controls={spillPanelId}
                onClick={() => setSpillExpanded((v) => !v)}
              >
                <HelmxIcon name={effectiveSpillExpanded ? 'chevron-down' : 'chevron-right'} size={13} />
                <span className="artifact-spill-title">{t('conv.workbench.spillTitle')}</span>
                <Badge tone="neutral" className="tabular-nums">{organized.spills.length}</Badge>
                <span className="artifact-spill-hint">{effectiveSpillExpanded ? t('common.collapse') : t('conv.workbench.clickToExpand')}</span>
              </button>
              {effectiveSpillExpanded ? (
                <List
                  id={spillPanelId}
                  density="compact"
                  className="artifact-spill-list"
                  label={t('conv.workbench.spillTitle')}
                >
                  {organized.spills.map((item) => (
                    <ArtifactCard
                      key={item.artifact.id}
                      item={item}
                      sourceConversationId={conversationId}
                      compact
                      isDownloading={downloadingId === item.artifact.id}
                      onPreview={handlePreview}
                      onDownload={handleDownload}
                      onReference={handleReference}
                      onLocateTurn={handleLocateTurn}
                    />
                  ))}
                </List>
              ) : null}
            </section>
          ) : null}
        </>
      )}

      {hasRelatedArtifacts ? (
        <section className="artifact-spill-section artifact-related-section" aria-label={t('conv.workbench.subtaskArtifactsTitle')}>
          <button
            type="button"
            className="artifact-spill-toggle"
            aria-expanded={relatedExpanded}
            aria-controls={relatedPanelId}
            onClick={() => setRelatedExpanded((v) => !v)}
          >
            <HelmxIcon name={relatedExpanded ? 'chevron-down' : 'chevron-right'} size={13} />
            <span className="artifact-spill-title">
              {parentArtifacts.length > 0 && subtaskGroups.length === 0
                ? t('conv.workbench.parentArtifactsTitle')
                : t('conv.workbench.subtaskArtifactsTitle')}
            </span>
            <Badge tone="neutral" className="tabular-nums">
              {parentArtifacts.length + subtaskGroups.reduce((sum, g) => sum + g.artifacts.length, 0)}
            </Badge>
            <span className="artifact-spill-hint">{relatedExpanded ? t('common.collapse') : t('conv.workbench.clickToExpand')}</span>
          </button>
          {relatedExpanded ? (
            <div id={relatedPanelId} className="artifact-related-groups">
              {parentArtifacts.length > 0 && parentConversationId !== undefined ? (
                <div className="artifact-related-group">
                  <div className="artifact-section-head">
                    <span className="artifact-section-title">
                      {parentSummary?.title?.trim() || `#${parentConversationId}`}
                    </span>
                    <Button
                      variant="ghost"
                      size="xs"
                      icon="arrow-up-right"
                      onClick={() => openTarget({ kind: 'conversation', conversationId: parentConversationId })}
                    >
                      {t('conv.workbench.openSourceConversation')}
                    </Button>
                  </div>
                  <List density="compact" label={t('conv.workbench.parentArtifactsTitle')}>
                    {parentArtifacts.map((artifact) => (
                      <ArtifactCard
                        key={`${parentConversationId}:${artifact.id}`}
                        item={{ artifact }}
                        sourceConversationId={parentConversationId}
                        compact
                        isDownloading={downloadingId === artifact.id}
                        onPreview={handlePreview}
                        onDownload={handleDownload}
                        onReference={handleReference}
                      />
                    ))}
                  </List>
                </div>
              ) : null}
              {subtaskGroups.map((group) => (
                <div key={group.conversation.id} className="artifact-related-group">
                  <div className="artifact-section-head">
                    <span className="artifact-section-title">
                      {group.conversation.title?.trim() || `#${group.conversation.id}`}
                    </span>
                    <Button
                      variant="ghost"
                      size="xs"
                      icon="arrow-up-right"
                      onClick={() => openTarget({ kind: 'conversation', conversationId: group.conversation.id })}
                    >
                      {t('conv.workbench.openSourceConversation')}
                    </Button>
                  </div>
                  <List density="compact" label={group.conversation.title?.trim() || `#${group.conversation.id}`}>
                    {group.artifacts.map((artifact) => (
                      <ArtifactCard
                        key={`${group.conversation.id}:${artifact.id}`}
                        item={{ artifact }}
                        sourceConversationId={group.conversation.id}
                        compact
                        isDownloading={downloadingId === artifact.id}
                        onPreview={handlePreview}
                        onDownload={handleDownload}
                        onReference={handleReference}
                      />
                    ))}
                  </List>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  )
}

function WorkbenchPluginTabPane({
  tab,
  conversationId,
  conversation,
  params,
  isTabActive,
  fullBleed,
  label,
  onDirtyChange,
}: {
  tab: WorkbenchTab
  conversationId: number
  conversation: ConversationSummary | undefined
  params: Readonly<Record<string, unknown>> | undefined
  isTabActive: boolean
  fullBleed: boolean
  label: string
  onDirtyChange?: (tabId: string, dirty: boolean) => void
}) {
  const paneRef = useRef<HTMLDivElement | null>(null)
  const conversations = useConversations()
  const { openTarget, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const handleDirtyChange = useCallback(
    (dirty: boolean) => {
      onDirtyChange?.(tab.id, dirty)
    },
    [onDirtyChange, tab.id],
  )
  const slotProps = useMemo(() => {
    if (conversation === undefined && params === undefined && onDirtyChange === undefined) return undefined
    return {
      ...(conversation !== undefined ? { conversation } : {}),
      ...(params !== undefined ? { params } : {}),
      ...(onDirtyChange !== undefined ? { onDirtyChange: handleDirtyChange } : {}),
    }
  }, [conversation, params, onDirtyChange, handleDirtyChange])

  useEffect(() => {
    const el = paneRef.current
    if (el === null) return
    const handleComposerInsert = (event: Event) => {
      const custom = event as CustomEvent<WorkbenchComposerInsertDetail | undefined>
      const detail = custom.detail
      if (detail === undefined || detail === null || typeof detail !== 'object') return
      if (detail.conversationId !== undefined && detail.conversationId !== conversationId) return
      const authorizedAttachments = detail.attachments?.filter(
        (att) =>
          att.sourceConversationId === undefined ||
          isArtifactLineageAuthorized(conversations, conversationId, att.sourceConversationId),
      )
      event.preventDefault()
      const delivered = dispatchComposerInsert({
        conversationId,
        ...(detail.references !== undefined ? { references: detail.references } : {}),
        ...(authorizedAttachments !== undefined && authorizedAttachments.length > 0
          ? { attachments: authorizedAttachments }
          : {}),
        ...(detail.insertText !== undefined ? { insertText: detail.insertText } : {}),
        focus: detail.focus ?? true,
      })
      if (!delivered) {
        openTarget({ kind: 'conversation', conversationId })
      }
      pushNotice({
        type: 'notification',
        level: 'info',
        title: t('conv.preview.referencedNotice'),
      })
    }
    const handleLocateEntry = (event: Event) => {
      const custom = event as CustomEvent<WorkbenchLocateEntryDetail | undefined>
      const detail = custom.detail
      if (detail === undefined || detail === null || typeof detail !== 'object') return
      if (detail.conversationId !== undefined && detail.conversationId !== conversationId) return
      const entryId = typeof detail.entryId === 'string' ? detail.entryId.trim() : ''
      if (entryId === '') return
      event.preventDefault()
      openTarget({ kind: 'conversation', conversationId }, { highlightEntryId: entryId })
    }
    el.addEventListener(WORKBENCH_COMPOSER_INSERT_EVENT, handleComposerInsert)
    el.addEventListener(WORKBENCH_LOCATE_ENTRY_EVENT, handleLocateEntry)
    return () => {
      el.removeEventListener(WORKBENCH_COMPOSER_INSERT_EVENT, handleComposerInsert)
      el.removeEventListener(WORKBENCH_LOCATE_ENTRY_EVENT, handleLocateEntry)
    }
  }, [conversationId, conversations, openTarget, pushNotice, t])

  return (
    <div
      ref={paneRef}
      className={`workbench-plugin-body${fullBleed ? ' is-full-bleed' : ''}`}
      hidden={!isTabActive}
      style={isTabActive ? undefined : { display: 'none' }}
    >
      <PluginUiView
        pluginId={tab.pluginId!}
        spec={tab.spec!}
        conversationId={conversationId}
        label={label}
        slotProps={slotProps}
      />
    </div>
  )
}

export interface WorkbenchSurfaceBodyProps {
  conversationId: number | undefined
  conversation: ConversationSummary | undefined
  activeTab: string
  tabs: ReadonlyArray<WorkbenchTab>
  params?: WorkbenchParamsState | null
  showFooter?: boolean
  onResetInvalidTab?: (validTab: string) => void
  onDirtyChange?: (dirty: boolean) => void
  active?: boolean
}

/**
 * Reusable workbench panel body (Artifacts + keep-alive plugin panels) rendered inside
 * flattened `RightStageShell` workbench frames.
 */
export function WorkbenchSurfaceBody({
  conversationId,
  conversation,
  activeTab: currentTab,
  tabs,
  params = null,
  showFooter = true,
  onResetInvalidTab,
  onDirtyChange,
  active = true,
}: WorkbenchSurfaceBodyProps) {
  const sseConnected = useSseConnected()
  const { t } = useWebLocale()
  const dirtyTabsRef = useRef<Map<string, boolean>>(new Map())
  const onDirtyChangeRef = useRef(onDirtyChange)
  onDirtyChangeRef.current = onDirtyChange
  const lastConvIdRef = useRef(conversationId)
  if (lastConvIdRef.current !== conversationId) {
    lastConvIdRef.current = conversationId
    dirtyTabsRef.current.clear()
  }
  const handlePanelDirtyChange = useCallback((tabId: string, dirty: boolean) => {
    if (dirty) dirtyTabsRef.current.set(tabId, true)
    else dirtyTabsRef.current.delete(tabId)
    onDirtyChangeRef.current?.(dirtyTabsRef.current.size > 0)
  }, [])
  useEffect(() => {
    onDirtyChangeRef.current?.(dirtyTabsRef.current.size > 0)
  }, [conversationId])
  const effectiveTab = resolveActiveWorkbenchTab(currentTab, tabs)
  const activePanel = tabs.find((tab) => tab.id === effectiveTab && tab.pluginId !== undefined)
  const activeLayout = activePanel?.spec?.layout ?? 'padded'
  const footerParts = buildWorkbenchFooter(tabs)

  // Keep visited plugin workbench tabs mounted per conversation so switching
  // tabs preserves plugin local state & scroll; reset on conversation switch.
  const [visitedState, setVisitedState] = useState<{ conversationId: number | undefined; tabIds: string[] }>(() => ({
    conversationId,
    tabIds: activePanel !== undefined ? [activePanel.id] : [],
  }))
  const visitedTabIds = useMemo(() => {
    const base = visitedState.conversationId === conversationId ? visitedState.tabIds : []
    if (activePanel !== undefined && !base.includes(activePanel.id)) {
      return [...base, activePanel.id]
    }
    return base
  }, [visitedState, conversationId, activePanel])

  useEffect(() => {
    setVisitedState((prev) => {
      if (prev.conversationId !== conversationId) {
        return { conversationId, tabIds: activePanel !== undefined ? [activePanel.id] : [] }
      }
      if (activePanel !== undefined && !prev.tabIds.includes(activePanel.id)) {
        return { conversationId, tabIds: [...prev.tabIds, activePanel.id] }
      }
      return prev
    })
  }, [conversationId, activePanel])

  const mountedPluginTabs = useMemo(
    () =>
      tabs.filter(
        (tab) =>
          tab.pluginId !== undefined &&
          tab.spec !== undefined &&
          visitedTabIds.includes(tab.id),
      ),
    [tabs, visitedTabIds],
  )

  useEffect(() => {
    // Preserve deep links until SSE UI contributions and conversation arrive;
    // normalize unavailable tabs only while this workbench frame is active on top.
    if (active && sseConnected && conversation !== undefined && effectiveTab !== currentTab) {
      onResetInvalidTab?.(effectiveTab)
    }
  }, [active, sseConnected, conversation, effectiveTab, currentTab, onResetInvalidTab])

  return (
    <div className="workbench-surface-container">
      <div
        className={`workbench-body${activeLayout === 'full-bleed' ? ' is-full-bleed' : ''}`}
        tabIndex={0}
        role="region"
        aria-label={activePanel?.label ?? t('conv.workbench.artifactsTab')}
      >
        {conversationId === undefined ? (
          <EmptyState compact title={t('conv.workbench.noActiveConversation')} />
        ) : (
          <>
            {effectiveTab === 'artifacts' ? (
              <ArtifactsTab key={conversationId} conversationId={conversationId} />
            ) : activePanel === undefined ? (
              <EmptyState compact title={t('conv.workbench.tabUnavailable')} />
            ) : null}
            {mountedPluginTabs.map((tab) => {
              const isTabActive = tab.id === effectiveTab
              const tabParams =
                params !== null &&
                params.tab === tab.id &&
                (params.conversationId === undefined || params.conversationId === conversationId)
                  ? params.params
                  : undefined
              return (
                <WorkbenchPluginTabPane
                  key={`${conversationId}:${tab.id}`}
                  tab={tab}
                  conversationId={conversationId}
                  conversation={conversation}
                  params={tabParams}
                  isTabActive={isTabActive}
                  fullBleed={tab.spec?.layout === 'full-bleed'}
                  label={t('conv.workbench.panelLabel', { label: tab.label })}
                  onDirtyChange={onDirtyChange !== undefined ? handlePanelDirtyChange : undefined}
                />
              )
            })}
          </>
        )}
      </div>
      {showFooter && footerParts.length > 0 ? (
        <div className="workbench-footer">
          {footerParts.map((part) => (
            <Badge key={part} tone="neutral">{part}</Badge>
          ))}
        </div>
      ) : null}
    </div>
  )
}
