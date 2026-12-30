/**
 * Host capability port: single injection surface between `@helmx/plugin-client` and `@helmx/web`.
 * Types and context only (Fast Refresh friendly).
 */
import { createContext, useContext, type ComponentType, type MouseEvent, type ReactElement, type ReactNode } from 'react'
import type { CardVariant } from '@helmx/ui'
import type {
  ActionManifest, AskSpec, CloseScreenOptions, ComposerController, ContextReference, ConversationDetail, ConversationLive,
  ConversationGroupMembershipRequest, ConversationTreeQuery, ConversationTreeRow, ConversationScopeTarget, ConversationSummary, DraftScope, HelmxLocale, HostModelsSlice, HostNodesSlice,
  HostProfilesSlice, LocaleTranslator, ModelProvidersRefreshResult, NodeDirectoryListing, OpenAgentStandbyOptions,
  OpenScreenOptions, PluginNotifyOptions, PluginSlotContributionSpec, ToolEditDiff, UiNoticeLevel, UsePluginsResult, WhenBusy,
} from '@helmx/protocol/browser'

export interface PluginSessionDocKey { pluginId: string; docName: string; conversationId: number }
export interface PluginSessionDocState { value?: unknown; hasValue: boolean; deleted: boolean; error?: string; connected: boolean }
export interface PluginSlotPortItem { pluginId: string; contributionId: string; spec: PluginSlotContributionSpec }

export interface MarkdownViewProps {
  text: string
  conversationId?: number
  streaming?: boolean
  /** 所属助手输出已中止/失败且文本截断；未闭合围栏代码块据此与「仍在生成」区分。 */
  interrupted?: boolean
  breaks?: boolean
  workspaceBaseDir?: string
  className?: string
  /** Attach Markdown source line ranges to rendered document blocks. */
  sourcePositions?: boolean
  /** Child appended to anchored headings and list items with a direct sublist. Pass an empty element to host a portal. */
  blockAccessory?: ReactElement
  /** Render matching navigation targets as prose links in this document. */
  isInlineNavigationLink?: (href: string) => boolean
  onLinkClick?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void | Promise<void>
  resolveImage?: (src: string, signal: AbortSignal) => Promise<{ url: string; mime?: string; dispose?: () => void } | null>
  frontmatterTitle?: ReactNode
  frontmatterVariant?: CardVariant
}

export interface CodeBlockViewProps { code: string; language: string }

export interface PluginClientAuthPort {
  getAuthenticated(): boolean
  subscribeAuthenticated(listener: () => void): () => void
  getGroupMembershipEpoch?(): string | null
  subscribeGroupMemberships?(listener: () => void): () => void
  readGroupMemberships?(input: ConversationGroupMembershipRequest, signal: AbortSignal): Promise<unknown>
}

export interface PluginClientPrefsPort {
  getTheme(): 'light' | 'dark'
  getLocale?(): HelmxLocale
  getTranslate?(): LocaleTranslator
  subscribePrefs(listener: () => void): () => void
}

export interface PluginClientClockPort { getServerNow?(): number }

export interface PluginClientLoadErrorPort {
  getLoadError(key: string): string | undefined
  subscribeLoadError(key: string, listener: () => void): () => void
}

export interface ConversationSummaryState {
  readonly summary?: ConversationSummary
  /** Confirmed by a scoped read or a deletion event. */
  readonly missing?: true
  readonly loadError?: string
}

export interface TurnTouchedFileEdit {
  readonly diff: ToolEditDiff
  readonly hints?: readonly string[]
  readonly startLine?: number
  readonly deferredResult?: { readonly entryId: number; readonly callId: string; readonly toolName: string }
}

export interface TurnTouchedFile {
  /** Opaque selection key. A resource path is a display label, never a workspace address. */
  readonly key: string
  readonly reference?: ContextReference
  readonly workbenchTarget?: string
  readonly compactLabel?: string
  readonly conversationId: number
  readonly path: string
  readonly displayPath: string
  readonly outsideCwd: boolean
  readonly kind: 'edit' | 'write' | 'create'
  readonly addedLines?: number
  readonly removedLines?: number
  readonly lineCount?: number
  readonly writeContent?: string
  readonly startLine?: number
  readonly artifactId?: string
  readonly edits?: readonly TurnTouchedFileEdit[]
}

export interface TurnChangeGroup {
  readonly turnNumber: number
  readonly turnEntryId: number
  readonly entryIds: readonly number[]
  readonly promptPreview?: string
  readonly files: readonly TurnTouchedFile[]
  readonly additions: number
  readonly deletions: number
}

export interface PluginClientConversationPort extends PluginClientLoadErrorPort {
  useTurnChanges(detail: ConversationDetail | undefined): readonly TurnChangeGroup[]
  useTurnEditDiff(conversationId: number, file: TurnTouchedFile, edit: TurnTouchedFileEdit): {
    diff?: ToolEditDiff; hints?: readonly string[]; error?: string; retry(): void
  }
  useConversationPage(input: ConversationTreeQuery | undefined): {
    rows?: ConversationTreeRow[]; pending: boolean; error?: string; retry(): void; previous?: () => void; next?: () => void
  }
  getConversationWorkingSet(): ConversationSummary[]
  subscribeConversationWorkingSet(listener: () => void): () => void
  getConversationSummaryState(conversationId: number): ConversationSummaryState | undefined
  subscribeConversationSummaryState(conversationId: number, listener: () => void): () => void
  reloadConversationSummary(conversationId: number): void
  getConversationSummary(conversationId: number): ConversationSummary | undefined
  subscribeConversationSummary(conversationId: number, listener: () => void): () => void
  getConversationDetail(conversationId: number): ConversationDetail | undefined
  subscribeConversationDetail(conversationId: number, listener: () => void): () => void
  getConversationLive(conversationId: number): ConversationLive | undefined
  subscribeConversationLive(conversationId: number, listener: () => void): () => void
  getConversationPendingAsks(conversationId: number): AskSpec[]
  subscribeConversationPendingAsks(conversationId: number, listener: () => void): () => void
  loadConversationDetail(conversationId: number, force?: boolean): Promise<ConversationDetail | undefined> | void
}

export interface PluginClientPluginsPort {
  getPluginsSnapshot(): UsePluginsResult
  subscribePlugins(listener: () => void): () => void
}

export interface PluginClientModelsPort {
  getModels?(): HostModelsSlice | undefined
  subscribeModels?(listener: () => void): () => void
  refreshModels?(): Promise<Pick<ModelProvidersRefreshResult, 'aborted' | 'errors' | 'providers' | 'providerCatalog'>>
}

export interface PluginClientNodesPort {
  getNodes?(): HostNodesSlice | undefined
  subscribeNodes?(listener: () => void): () => void
  listNodeDirs?(nodeId: string, opts?: { path?: string; includeFiles?: boolean; signal?: AbortSignal }): Promise<NodeDirectoryListing>
}

export interface PluginClientProfilesPort {
  getProfiles?(): HostProfilesSlice | undefined
  subscribeProfiles?(listener: () => void): () => void
}

export interface PluginClientDocsPort extends PluginClientLoadErrorPort {
  getPluginDocValue(docKey: string): unknown
  hasPluginDoc?(docKey: string): boolean
  subscribePluginDoc(docKey: string, listener: () => void): () => void
  ensurePluginDoc(pluginId: string, docName: string): Promise<unknown>
  retryPluginDoc?(pluginId: string, docName: string): Promise<unknown>
  getPluginSessionDoc(pluginId: string, docName: string, conversationId: number): Promise<unknown>
  subscribeSessionDoc(key: PluginSessionDocKey, listener: () => void): () => void
  retainSessionDoc?(key: PluginSessionDocKey): () => void
  getSessionDocState(key: PluginSessionDocKey): PluginSessionDocState
  retrySessionDoc?(key: PluginSessionDocKey): void
}

export interface PluginClientActionPort {
  subscribeActionCatalog(listener: () => void): () => void
  isActionCatalogReady(): boolean
  /** Read a current action contract by its run_action ID (`pluginId.actionId`) without issuing a request. */
  getActionManifest(qualifiedId: string): ActionManifest | undefined
  /** `opts.intent: 'query'` asks the server to run only `readOnly: true` actions (403 `action_not_read_only` otherwise). */
  invokePluginAction(pluginId: string, actionId: string, input: unknown, conversationId?: number, opts?: { intent?: 'query'; files?: readonly File[]; signal?: AbortSignal }): Promise<unknown>
  fetchPluginRoute?(pluginId: string, path: string, init?: RequestInit): Promise<Response>
  requestPluginChannelTicket?(pluginId: string, channelId: string, scope?: Record<string, unknown>): Promise<{ ticket: string; expiresAt: number }>
  submitConversationInput(conversationId: number, input: { text: string; whenBusy?: WhenBusy }): Promise<void>
}

export interface WorkbenchNavigation {
  readonly active: boolean
  readonly canCompare: boolean
  /** Only true when this call opened the panel without moving focus. */
  openIfEmpty(): boolean
  toggle(): void
}

export interface PluginClientNavigationPort {
  workbenchNavigation?(source: { pluginId: string; tab?: string; conversationId?: number; isSplit?: boolean }): {
    subscribe(listener: () => void): () => void
    getSnapshot(): WorkbenchNavigation
  }
  /** Run onNavigate only when the destination commits, including after any asynchronous close guards. */
  openTarget(target: string, options?: { split?: boolean } & OpenScreenOptions, onNavigate?: () => void): void
  closeTarget?(target: string, options?: CloseScreenOptions): void
  /** Returns false when the requested prefill was refused. With onlyIfEmpty, refusal leaves navigation unchanged. */
  openAgentStandby(profileId?: string, options?: OpenAgentStandbyOptions): boolean
  openConversationInSplit(conversationId: number, entryId?: number, askId?: string, onNavigate?: () => void): void
  openArtifactPreview(artifactId: string, conversationId?: number, mode?: 'preview' | 'pinned'): void
  openWorkspaceFile?(options: { mode?: 'preview' | 'pinned'; conversationId: number; path: string; startLine?: number; endLine?: number }): Promise<boolean>
  openWorkbench?(options?: { tab?: string; conversationId?: number; params?: Record<string, unknown> }, onNavigate?: () => void): void
  setWorkbenchOpen(open: boolean): void
  setWorkbenchTab(tab: string): void
  notify(message: string, tone: UiNoticeLevel, conversationId?: number, options?: PluginNotifyOptions): void
}

export interface ConversationActivityLineProps {
  conversationId: number
  status: 'working' | 'blocked'
  /** One current activity by default. Taller surfaces can follow recent calls and live output. */
  maxLines?: 1 | 2 | 3 | 4
  className?: string
}

/** A dedicated first-message editor must never inherit an ordinary group draft. */
export interface GroupComposerPurpose {
  key: string
  onAccepted(conversationId: number): void
  onSendingChange?(sending: boolean): void
}

export interface GroupAttentionItem {
  askId?: string
  root: ConversationSummary
  target: ConversationSummary
}

export interface GroupActivityCounts {
  needsAttention: number
  unreadDone: number
  running: number
  attention: readonly GroupAttentionItem[]
}

export interface GroupActivityProps {
  groupId: string
  directoryDoc: string
  /** Omit for counts only. Each root contributes at most one actionable conversation. */
  attentionLimit?: number
  children: (counts: GroupActivityCounts | undefined) => ReactNode
}

export interface ConversationDraftInput {
  /** An explicit destination change carries the edited content to new defaults. */
  destinationKey?: string
  profileId?: string
  nodeId?: string
  cwd?: string
  draftScope?: DraftScope
  text: string
  references: ContextReference[]
}

export interface ConversationDraftSubmission {
  profileId: string
  text: string
  model?: string
  thinkingLevel?: string
  nextTurnModel?: string
  nextTurnThinkingLevel?: string
  nodeId?: string
  cwd?: string
  references?: ContextReference[]
}

/** A plugin owns creation and admission. The host owns editing, uploads and send lifecycle. */
export interface ConversationDraftAction {
  sourceConversationId: number
  label: string
  inheritedEnvironment?: boolean
  defaults?: (profileId: string) => { model?: string; thinkingLevel?: string }
  submit: (draft: ConversationDraftSubmission, files: readonly File[]) => Promise<number>
}

export interface ConversationDraftProps {
  action?: ConversationDraftAction
  initial?: ConversationDraftInput
  onAccepted: (conversationId: number) => void
  children: (editor: ReactNode, sending: boolean, draft: {
    anchored: boolean
    text: string
    references: readonly ContextReference[]
    hasFiles: boolean
    hasTemplate: boolean
    hasInputMeta: boolean
  }) => ReactNode
}

export interface PluginClientRenderPort {
  conversationDraft: ComponentType<ConversationDraftProps>
  groupActivity: ComponentType<GroupActivityProps & { pluginId: string }>
  groupComposer: ComponentType<{ draftScope: DraftScope; isSplit: boolean; purpose?: GroupComposerPurpose }>
  conversationPane: ComponentType<{ conversationId: number; entryId?: number; askId?: string; onAskSelect?: (ask?: Pick<AskSpec, 'conversationId' | 'id'>) => void; staged: boolean }>
  conversationActivityLine: ComponentType<ConversationActivityLineProps>
  slots: {
    collectItems(qualifiedName: string, conversationId: number | undefined, scopeTarget?: ConversationScopeTarget): ReadonlyArray<PluginSlotPortItem>
    renderItem(item: PluginSlotPortItem, options: { slotProps?: Record<string, unknown>; conversationId?: number; composer?: ComposerController; quiet?: boolean; label: string }): ReactNode
  }
  markdown: { view: ComponentType<MarkdownViewProps>; codeBlock: ComponentType<CodeBlockViewProps> }
}

export interface PluginClientHostPort
  extends PluginClientAuthPort, PluginClientPrefsPort, PluginClientClockPort, PluginClientConversationPort,
    PluginClientPluginsPort, PluginClientModelsPort, PluginClientNodesPort, PluginClientProfilesPort,
    PluginClientDocsPort, PluginClientActionPort, PluginClientNavigationPort, PluginClientRenderPort {}

export const PluginClientHostContext = createContext<PluginClientHostPort | null>(null)

export function usePluginClientHost(): PluginClientHostPort {
  const port = useContext(PluginClientHostContext)
  if (port === null) {
    throw new Error(
      'usePluginClientHost must be called inside <PluginClientHostContext.Provider> (injected by the host HelmxStoreProvider)',
    )
  }
  return port
}

export type PreviewConversation = (conversationId: number, entryId?: number, origin?: HTMLElement, options?: { askId?: string; replace?: boolean }) => void

export interface ConversationPreviewTarget {
  conversationId: number
  entryId?: number
  askId?: string
}

export type ReusePreviewTarget = (target: ConversationPreviewTarget, beforeReuse?: () => void) => boolean

/** Stable per visit. The global preview registry changes as workspace panes move. */
export const PreviewNavigationContext = createContext<{
  workspace: PluginClientHostPort
  open: PreviewConversation
  dismiss: () => void
  replace: (destination: Promise<number>) => Promise<number>
} | null>(null)

export const ConversationPreviewContext = createContext<{
  open: PreviewConversation
  dismiss?: () => void
  validate?: (target: ConversationPreviewTarget) => boolean
  reuseWorkspace?: ReusePreviewTarget
  reveal?: ReusePreviewTarget
  registerPreview?: (reopen: ReusePreviewTarget) => () => void
  reusePreview?: ReusePreviewTarget
  visibleWorkspace?: readonly number[]
}>({
  open() { throw new Error('Conversation preview requires a host') },
})

/** Follow the current preview path. Outside a preview the caller may prefer a workspace destination. */
export function useConversationPreview(outsidePreview?: PreviewConversation): PreviewConversation {
  const preview = useContext(ConversationPreviewContext)
  return useContext(PreviewNavigationContext)?.open ?? outsidePreview ?? preview.open
}

/** A command replacing its source must transfer navigation before deletion can unmount its caller. */
export function useConversationReplacement(outsidePreview: (id: number) => void) {
  const navigation = useContext(PreviewNavigationContext)
  return navigation?.replace ?? (async (destination: Promise<number>) => {
    const id = await destination
    outsidePreview(id)
    return id
  })
}
