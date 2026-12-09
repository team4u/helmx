/**
 * The single browser-side data flow for `builtin:terminal`: public plugin docs (`sessions`,
 * `summary`, `presets`, `preferences`) -> parsed domain state shared by the screen, the conversation
 * workbench, and the host slots. Pure TypeScript module (hooks only; Fast Refresh safe).
 */
import { useMemo } from 'react'
import { usePluginDoc } from '@helmx/plugin-client'
import type { HostNodesSlice } from '@helmx/protocol/browser'
import {
  TERMINAL_PRESETS_DOC,
  TERMINAL_SESSIONS_DOC,
  TERMINAL_SUMMARY_DOC,
  parsePresetsDoc,
  parseSessionsDoc,
  parseSummaryDoc,
  synthesizeTerminalList,
  type TerminalListItem,
  type TerminalPreset,
  type TerminalRuntimeDetail,
  type TerminalSession,
  type TerminalSummaryEntry,
} from './types.ts'
import { TERMINAL_PREFERENCES_DOC, parsePreferencesDoc, type TerminalPreferencesDoc } from './keybindings.ts'

export interface TerminalLiveDocs {
  /** Raw doc values (`undefined` until hydrated) for load-state gating. */
  rawSessions: unknown
  rawSummary: unknown
  sessions: TerminalSession[]
  summaryAttentionCount: number
  summaryById: ReadonlyMap<string, TerminalSummaryEntry>
  presets: TerminalPreset[]
}

export function useTerminalLiveDocs(): TerminalLiveDocs {
  const rawSessions = usePluginDoc(TERMINAL_SESSIONS_DOC)
  const rawSummary = usePluginDoc(TERMINAL_SUMMARY_DOC)
  const rawPresets = usePluginDoc(TERMINAL_PRESETS_DOC)
  const sessions = useMemo(() => parseSessionsDoc(rawSessions), [rawSessions])
  const summary = useMemo(() => parseSummaryDoc(rawSummary), [rawSummary])
  const presets = useMemo(() => parsePresetsDoc(rawPresets), [rawPresets])
  return {
    rawSessions,
    rawSummary,
    sessions,
    summaryAttentionCount: summary.attentionCount,
    summaryById: summary.byId,
    presets,
  }
}

/** Terminal list for surfaces that see every node; per-node slots pass their own node slice to `synthesizeTerminalList`. */
export function useTerminalList(
  docs: Pick<TerminalLiveDocs, 'sessions' | 'summaryById'>,
  nodes: HostNodesSlice | undefined,
  runtimeById: ReadonlyMap<string, TerminalRuntimeDetail>,
): TerminalListItem[] {
  return useMemo(
    () => synthesizeTerminalList(docs.sessions, docs.summaryById, runtimeById, nodes),
    [docs.sessions, docs.summaryById, runtimeById, nodes],
  )
}

/** Server-synced preferences; an explicit `override` (passed down from a parent) wins over the doc. */
export function useTerminalPreferences(override?: TerminalPreferencesDoc): TerminalPreferencesDoc {
  const raw = usePluginDoc(TERMINAL_PREFERENCES_DOC)
  return useMemo(() => override ?? parsePreferencesDoc(raw), [override, raw])
}

/** Node display names (`hostname`, else the localized local label, else the id). */
export function buildNodeDisplayNames(nodes: HostNodesSlice | undefined, localNodeLabel: string): Map<string, string> {
  const names = new Map<string, string>()
  for (const n of nodes ?? []) names.set(n.id, n.hostname || (n.id === 'local' ? localNodeLabel : n.id))
  return names
}
