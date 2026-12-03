/**
 * Host-only bridge context allowing `@helmx/web` (or test harnesses) to inject
 * embedded preview renderers for plugin-handled fenced code blocks (such as
 * `mermaid` or `ui` / `json-render`) inside `<MarkdownEditor />` with zero
 * plugin dependencies inside `@helmx/ui`.
 *
 * Kept in a pure `.ts` module so `MarkdownEditorHostProvider.tsx` stays Fast Refresh compliant.
 */
import { createContext, useContext, type ReactNode } from 'react'

export interface MarkdownEditorCodeBlockPreviewProps {
  language: string
  code: string
}

export interface MarkdownEditorHostContextValue {
  hasCodeBlockPreview: (language: string) => boolean
  renderCodeBlockPreview: (props: MarkdownEditorCodeBlockPreviewProps) => ReactNode
}

const DEFAULT_MARKDOWN_EDITOR_HOST: MarkdownEditorHostContextValue = Object.freeze({
  hasCodeBlockPreview: () => false,
  renderCodeBlockPreview: () => null,
})

export const MarkdownEditorHostContext = createContext<MarkdownEditorHostContextValue>(
  DEFAULT_MARKDOWN_EDITOR_HOST,
)

export function useMarkdownEditorHost(): MarkdownEditorHostContextValue {
  return useContext(MarkdownEditorHostContext)
}
