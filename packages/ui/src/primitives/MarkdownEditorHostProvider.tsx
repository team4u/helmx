/**
 * Host-only React provider supplying embedded code-block preview capabilities
 * (`hasCodeBlockPreview`, `renderCodeBlockPreview`) to descendant `<MarkdownEditor />` trees.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useMemo, type ReactNode } from 'react'
import {
  MarkdownEditorHostContext,
  type MarkdownEditorCodeBlockPreviewProps,
  type MarkdownEditorHostContextValue,
} from './markdown-editor/host-context.js'

export interface MarkdownEditorHostProviderProps {
  hasCodeBlockPreview: (language: string) => boolean
  renderCodeBlockPreview: (props: MarkdownEditorCodeBlockPreviewProps) => ReactNode
  children: ReactNode
}

export function MarkdownEditorHostProvider({
  hasCodeBlockPreview,
  renderCodeBlockPreview,
  children,
}: MarkdownEditorHostProviderProps): ReactNode {
  const value = useMemo<MarkdownEditorHostContextValue>(
    () => ({
      hasCodeBlockPreview,
      renderCodeBlockPreview,
    }),
    [hasCodeBlockPreview, renderCodeBlockPreview],
  )

  return (
    <MarkdownEditorHostContext.Provider value={value}>
      {children}
    </MarkdownEditorHostContext.Provider>
  )
}
