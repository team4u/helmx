/**
 * Public contract of the composer send pipeline (`useComposerSend`), re-exported from
 * `composer-send.ts`. It lives in its own module so the concern hooks under `composer-send/`
 * can depend on the contract without importing the composition root (cycle-free).
 */
import type { ComposerCommandInvokeMeta, ComposerCommandRegistry } from '@helmx/plugin-client'
import type {
  ContextReference,
  ConversationAttachmentRef,
  ConversationSummary,
  PromptModelScope,
  QueuedConversationInput,
  WhenBusy,
} from '@helmx/protocol/browser'
import type { QualifiedCommand } from '../../lib/commands-model.js'
import type { NextTurnModelOverride, PendingAttachment, SessionEnvBlocker } from '../composer-model.js'
import type { ConversationDirtySink } from '../conversation-window-model.js'
import type { PersistedSessionDraft } from '../composer-history-draft.js'
import type { ApplyStarterOptions, PromptTemplateModelPreset } from '../prompt-templates-model.js'
import type { EditRequestTarget } from '../timeline-model.js'
import type { TemplateSessionState } from '../template-slots-model.js'
import type { RecoverableComposerDraft } from './recoverable-draft.js'

export interface UploadFileTask {
  readonly key: string
  readonly file: File
  readonly name: string
  readonly size: number
  readonly mimeType: string
  readonly status: 'uploading' | 'failed'
  readonly error?: string
}

/** Prefill request (timeline "edit and resend"); the incrementing tick makes
 * the same text trigger again. */
export interface ComposerPrefill {
  text: string
  entryId?: number
  attachments?: ConversationAttachmentRef[]
  references?: ContextReference[]
  tick: number
  /** When true, prefill only if the draft is fully idle (no text/attachments/
   * edit anchor/in-flight operation); otherwise warn and refuse. */
  onlyIfEmpty?: boolean
  /** When true (explicit starter click), activate interactive template slots if present. */
  activateTemplate?: boolean
  /** When true (slotless auto-send template), immediately submit when draft text is empty and conversation is ready. */
  autoSend?: boolean
  /** Optional model preset carried by a prompt template. */
  model?: string
  /** Optional thinking-level preset carried by a prompt template. */
  thinkingLevel?: string
  /** Optional model preset scope carried by a prompt template. */
  modelScope?: PromptModelScope
}

export interface ComposerSendInput {
  conversation: ConversationSummary
  /** Edit-and-resend prefill request (null means none). */
  prefill: ComposerPrefill | null
  /** Notify the parent when a real send request starts/ends (in-flight
   * feedback; slash commands do not trigger it). */
  onSendingChange?: (sending: boolean) => void
  /** /new new-topic entry (navigates to this agent's standby pane); when not
   * provided an explicit notice is shown. */
  onNewThread?: () => void
  /** textarea ref (focus after prefill/insert; auto-grow is the component's job). */
  textareaRef: { current: HTMLTextAreaElement | null }
  /** Plugin slash commands available in the current conversation scope (exact
   * first-token hits execute). */
  slashPluginCommands: ReadonlyArray<QualifiedCommand>
  /** Whether the conversation still allows configuring the starting
   * environment (false resets the environment block sentinel). */
  envConfigurable: boolean
  /** Whether the conversation is busy (the sole basis for the send's whenBusy policy). */
  working: boolean
  /** Reporting key for the version auto-refresh pending check (unique per
   * component instance, e.g. useId()); omitted means no reporting. */
  dirtyKey?: string
  /** Keep-alive window dirty sink: when provided (conversation windows live inside an
   * <Activity>), the latest snapshot is also written here so the owning window frame can
   * re-publish it while hidden — Activity hide destroys this effect (clearing the report)
   * while the draft itself survives in component state. */
  dirtySink?: ConversationDirtySink | null
  /** Panel-local command handler registry: claims interactive slash commands before falling back to action RPC. */
  commandRegistry?: ComposerCommandRegistry
  /** Optional staged one-turn model/thinking override for the next idle submission. */
  nextTurnOverride?: NextTurnModelOverride | null
  /** Called when a picked prompt template carries an optional model preset. */
  onApplyNextTurnOverride?: (preset: PromptTemplateModelPreset) => void
  /** Called when the active template slot session is cleared via `clearTemplateSession`. */
  onClearTemplatePreset?: () => void
  /** Called only after `submitInput` resolves with the applied override. */
  onConsumeNextTurnOverride?: (consumed: NextTurnModelOverride) => void
  /** Called after a human message is successfully submitted (records session input history). */
  onSubmittedInput?: (text: string, references?: ReadonlyArray<ContextReference>) => void
}

export interface ComposerSendApi {
  text: string
  /** Active interactive starter template session; whenever set, `text` is derived from `renderTemplateText`. */
  templateSession: TemplateSessionState | undefined
  attachments: PendingAttachment[]
  uploadTasks: ReadonlyArray<UploadFileTask>
  references: ContextReference[]
  editingEntryId: number | null
  sending: boolean
  uploading: number
  /** Active in-flight plugin slash command (null when idle). */
  runningCommand: QualifiedCommand | null
  /** Environment block state (send button disable + hint). */
  envBlocker: SessionEnvBlocker
  /** Recoverable draft saved after a failed send or out-of-band queued withdrawal for this conversation. */
  recoverableDraft: RecoverableComposerDraft | null
  /** Unsent session-scoped draft available for one-click recovery (non-destructive until restored). */
  savedSessionDraft: PersistedSessionDraft | null
  /** Restore the available session draft into the composer. */
  restoreSavedSessionDraft: () => void
  /** Dismiss and clear the available session draft without applying it. */
  dismissSavedSessionDraft: () => void
  /** Restore the saved recoverable draft back into the composer (consumes the slot). */
  restoreRecoverableDraft: () => void
  /** Dismiss the saved recoverable draft for this conversation without applying it. */
  dismissRecoverableDraft: () => void
  /** Send, upload, or plugin command in flight (shared by the env bar's sendBlocked and button disable). */
  sendInFlight: boolean
  /** Replace the whole draft text (advances the live draft version like user
   * typing; anchor/attachments untouched). */
  setDraftState: (text: string) => void
  /** Insert a fragment at the caret (focusWithCaret restores the caret). */
  insertTextState: (fragment: string) => void
  /** Apply a starter prompt (plain prompts insert at caret/selection; slotted templates open slot mode when unselected text is empty). */
  applyStarter: (prompt: string, preset?: PromptTemplateModelPreset, options?: ApplyStarterOptions) => void
  /** Apply a prompt template selected from the `/` slash menu (plain prompts replace the `/` token; slotted templates open slot mode when remaining text is empty). */
  applySlashTemplate: (prompt: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }) => void
  /** Update one slot variable in the active template session and re-derive plain `text`. */
  updateTemplateSlot: (name: string, value: string) => void
  /** Exit template slot mode while preserving the derived plain `text` in the textarea. */
  exitTemplateToPlainText: () => void
  /** Exit template slot mode and clear the draft text. */
  clearTemplateSession: () => void
  /** Live draft text (for render-time reads such as the controller). */
  readLiveDraft: () => string
  /** Exit history-edit mode and clear the draft. */
  cancelEdit: () => void
  /** Upload attachments file by file (images and plain files share the path;
   * failures notify explicitly and keep a retryable task chip). */
  uploadFiles: (files: ReadonlyArray<File>) => Promise<void>
  /** Retry a failed per-file upload task by key. */
  retryUpload: (key: string) => Promise<void>
  /** Dismiss a failed upload task chip by key. */
  dismissUpload: (key: string) => void
  /** Stage an already-authorized existing artifact directly as a pending attachment (deduped). */
  stageAttachment: (attachment: PendingAttachment) => void
  /** Remove one pending attachment (synchronously advances the live draft version). */
  removeAttachment: (artifactId: string) => void
  /** Stage one structured context reference (deduped by provider + id). */
  stageReference: (reference: ContextReference) => void
  /** Remove one staged context reference (synchronously advances the live draft version). */
  removeReference: (reference: Pick<ContextReference, 'provider' | 'id'>) => void
  /** ↑ history edit: wholesale replacement of text / anchor / attachments
   * (an empty attachment list clears the old draft). */
  applyHistoryEdit: (target: EditRequestTarget) => void
  /** Recall a prompt from input history as a fresh draft (never sets historical-edit anchor). */
  applyHistoryRecall: (text: string, references?: ReadonlyArray<ContextReference>, mode?: 'replace' | 'append') => void
  /** ↑ queued-withdraw re-edit: withdraws the newest human queued input from
   * queuedInputs and prefills the draft (no history-rollback banner). */
  withdrawQueuedInput: (queued: QueuedConversationInput) => Promise<void>
  /** Host's real send flow (optimistic clear + rollback by live draft version
   * on failure + whenBusy policy). */
  send: (busyMode?: WhenBusy, strict?: boolean, overrideModel?: NextTurnModelOverride) => Promise<void>
  /** Submit explicit text (consumes no draft / edit anchor / attachments;
   * rejects honestly on failure). */
  sendExplicit: (raw: string, whenBusy?: WhenBusy) => Promise<void>
  /** Execute a plugin command from the slash menu (optimistic trigger cleanup
   * with rollback on untouched failure; stable identity). */
  runPluginCommand: (cmd: QualifiedCommand) => void
  /** Execute a plugin command triggered outside the text draft (e.g. unified + menu)
   * without stripping any draft token; stable identity. */
  runPluginCommandDirect: (cmd: QualifiedCommand, meta?: ComposerCommandInvokeMeta) => void
  /** SessionEnvBar block report (stable identity, for its blocker effect deps). */
  handleEnvBlocker: (blocker: SessionEnvBlocker) => void
  /** Unified error-notice outlet (shared by component-side actions like aborting a turn). */
  notifyError: (title: string, err: unknown) => void
}
