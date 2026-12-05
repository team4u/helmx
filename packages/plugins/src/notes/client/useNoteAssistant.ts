/**
 * AI-assistant entry points for the notes library (`builtin:notes`): opening the notes
 * assistant conversation, asking about a whole note / a selection (with line-range refs or
 * an excerpt quote), copying a selection quote, note-link search for `[[...]]` completion,
 * and server-side selection rewrite. Purely reads `sessionsRef` / `vaultsRef` and `ctx`,
 * so it is fully independent of the tab / editor state machines.
 */
import { useCallback, type RefObject } from 'react'
import type {
  ContextReference,
  ConversationSummary,
  HelmxLocale,
  PluginClientContext,
} from '@helmx/protocol/browser'
import { copyToClipboard, resolveLocalizedText } from '@helmx/ui'
import {
  NOTES_CLIENT_PLUGIN_ID,
  NOTES_CLIENT_PROFILE_ID,
  NOTES_DEFAULT_VAULT_ID,
  buildClientNoteDeepLinkTarget,
  formatClientNoteRefId,
  getNoteBasenameTitle,
  parseNoteTabKey,
  vaultActionParam,
  type NoteSummary,
  type NotesSearchResult,
  type NotesVaultInfo,
  type RewriteSelectionResult,
} from './models.ts'
import { formatSelectionQuote, locateSelectionLineRange } from './selection-quote.ts'
import { NOTES_COPY } from './copy.ts'
import type { NoteLinkCompleterItem } from './NoteLinkCompleter.tsx'
import type { NoteRewriteRequest } from './NoteWysiwygEditor.tsx'
import type { NoteTabSession } from './note-session.ts'

export interface UseNoteAssistantInput {
  ctx: PluginClientContext
  locale: HelmxLocale
  conversations: ConversationSummary[]
  isSplit: boolean
  sessionsRef: RefObject<Record<string, NoteTabSession>>
  allNotes: NoteSummary[]
  vaultsRef: RefObject<NotesVaultInfo[]>
}

export interface NoteAssistantApi {
  openAssistant: () => void
  openSourceConversation: (conversationId: number) => void
  askAiForNote: (tabKey: string) => void
  askAiForSelection: (tabKey: string, selectionText: string) => void
  copySelectionQuote: (tabKey: string, selectionText: string) => Promise<void>
  searchNotesForLink: (query: string) => Promise<NoteLinkCompleterItem[]>
  rewriteSelectionForNote: (tabKey: string, request: NoteRewriteRequest) => Promise<string>
}

export function useNoteAssistant(input: UseNoteAssistantInput): NoteAssistantApi {
  const { ctx, locale, conversations, isSplit, sessionsRef, allNotes, vaultsRef } = input

  const openAssistant = useCallback((): void => {
    const hasTopLevelHumanNotesConversation = conversations.some(
      (c) =>
        c.profileId === NOTES_CLIENT_PROFILE_ID &&
        c.parentConversationId === undefined &&
        (c.ownedBy ?? 'human') === 'human',
    )
    const target = hasTopLevelHumanNotesConversation
      ? `conversation:profile:${NOTES_CLIENT_PROFILE_ID}`
      : `agent:${NOTES_CLIENT_PROFILE_ID}`
    if (isSplit) {
      ctx.openScreen(target)
    } else {
      ctx.openSplitScreen(target)
    }
  }, [conversations, isSplit, ctx])

  const openSourceConversation = useCallback(
    (conversationId: number): void => {
      ctx.openSplitScreen(`conversation:${conversationId}`)
    },
    [ctx],
  )

  const askAiForNote = useCallback(
    (tabKey: string): void => {
      const sess = sessionsRef.current[tabKey]
      if (sess?.editing === true) return
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      const title =
        sess?.note?.title ?? allNotes.find((n) => n.path === relPath)?.title
      const cleanLabel = (title ?? '')
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim()
        .slice(0, 256)
      const label = cleanLabel !== '' ? cleanLabel : getNoteBasenameTitle(relPath)
      const vaultInfo = vaultsRef.current.find((v) => v.id === vaultId)
      const vaultLabel = vaultInfo?.label ?? vaultId
      const refId = formatClientNoteRefId(vaultId, relPath)
      const hint =
        vaultId === NOTES_DEFAULT_VAULT_ID ? relPath : `${vaultLabel} · ${relPath}`
      const target = buildClientNoteDeepLinkTarget(relPath, vaultId)
      const noteRef: ContextReference = {
        provider: NOTES_CLIENT_PLUGIN_ID,
        id: refId,
        label,
        hint,
        icon: 'file-text',
        target,
      }
      ctx.openAgentStandby(NOTES_CLIENT_PROFILE_ID, {
        split: true,
        references: [noteRef],
      })
    },
    [allNotes, ctx, sessionsRef, vaultsRef],
  )

  const askAiForSelection = useCallback(
    (tabKey: string, selectionText: string): void => {
      const sess = sessionsRef.current[tabKey]
      const note = sess?.note
      if (note === undefined) return
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      const cleanLabel = (note.title || '')
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim()
        .slice(0, 256)
      const label = cleanLabel !== '' ? cleanLabel : getNoteBasenameTitle(relPath)
      const vaultInfo = vaultsRef.current.find((v) => v.id === vaultId)
      const vaultLabel = vaultInfo?.label ?? vaultId
      const baseRefId = formatClientNoteRefId(vaultId, relPath)
      const baseHint = vaultId === NOTES_DEFAULT_VAULT_ID ? relPath : `${vaultLabel} · ${relPath}`
      const target = buildClientNoteDeepLinkTarget(relPath, vaultId)

      const located = locateSelectionLineRange(note.content, selectionText)
      if (located.kind === 'exact') {
        const rangeSuffix =
          located.startLine === located.endLine
            ? `#L${located.startLine}`
            : `#L${located.startLine}-L${located.endLine}`
        const noteRef: ContextReference = {
          provider: NOTES_CLIENT_PLUGIN_ID,
          id: `${baseRefId}${rangeSuffix}`,
          label: `${label} (${rangeSuffix.slice(1)})`,
          hint: `${baseHint}${rangeSuffix}`,
          icon: 'file-text',
          target,
        }
        ctx.openAgentStandby(NOTES_CLIENT_PROFILE_ID, {
          split: true,
          references: [noteRef],
        })
        return
      }

      const noteRef: ContextReference = {
        provider: NOTES_CLIENT_PLUGIN_ID,
        id: baseRefId,
        label,
        hint: baseHint,
        icon: 'file-text',
        target,
      }
      ctx.openAgentStandby(NOTES_CLIENT_PROFILE_ID, {
        split: true,
        references: [noteRef],
        appendText: `${formatSelectionQuote(located.excerpt)}\n\n`,
      })
    },
    [ctx, sessionsRef, vaultsRef],
  )

  const copySelectionQuote = useCallback(
    async (tabKey: string, selectionText: string): Promise<void> => {
      const sess = sessionsRef.current[tabKey]
      const quote = formatSelectionQuote(selectionText, sess?.note?.title)
      const ok = await copyToClipboard(quote)
      if (ok) {
        ctx.notify(resolveLocalizedText(NOTES_COPY.quoteCopied, locale), 'info')
      } else {
        ctx.notify(resolveLocalizedText(NOTES_COPY.copyQuoteFailed, locale), 'error')
      }
    },
    [ctx, locale, sessionsRef],
  )

  const searchNotesForLink = useCallback(
    async (searchQuery: string): Promise<NoteLinkCompleterItem[]> => {
      const res = (await ctx.callAction('search', {
        query: searchQuery,
        limit: 15,
      })) as NotesSearchResult
      const hits = Array.isArray(res?.hits) ? res.hits : []
      return hits.map((hit) => {
        const vInfo = vaultsRef.current.find((v) => v.id === hit.vault)
        return {
          vault: hit.vault,
          vaultLabel: vInfo?.label ?? hit.vault,
          path: hit.path,
          title: hit.title,
        }
      })
    },
    [ctx, vaultsRef],
  )

  const rewriteSelectionForNote = useCallback(
    async (tabKey: string, request: NoteRewriteRequest): Promise<string> => {
      const { vaultId, relPath } = parseNoteTabKey(tabKey)
      const res = (await ctx.callAction('rewrite_selection', {
        text: request.text,
        ...(request.preset !== undefined ? { preset: request.preset } : {}),
        ...(request.instruction !== undefined ? { instruction: request.instruction } : {}),
        notePath: relPath,
        ...vaultActionParam(vaultId),
      })) as RewriteSelectionResult
      return res.proposedText
    },
    [ctx],
  )

  return {
    openAssistant,
    openSourceConversation,
    askAiForNote,
    askAiForSelection,
    copySelectionQuote,
    searchNotesForLink,
    rewriteSelectionForNote,
  }
}
