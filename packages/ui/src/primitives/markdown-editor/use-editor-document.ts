import { useRef, useState } from 'react'
import { useIsomorphicLayoutEffect } from '../../use-isomorphic-layout-effect.js'
import {
  composeMarkdownWithFrontmatter, extractMarkdownFrontmatter, type ExtractedMarkdownFrontmatter,
} from '../markdown-frontmatter-model.js'
import type { MarkdownWysiwygEditorInstance } from './types.js'

type Metadata = Pick<ExtractedMarkdownFrontmatter, 'rawYaml' | 'closeFence' | 'hasBom' | 'lineEnding'>

function split(value: string, withMetadata: boolean) {
  const parsed = withMetadata ? extractMarkdownFrontmatter(value) : null
  if (!parsed) return { metadata: null, body: value }
  const { rawYaml, closeFence, hasBom, lineEnding, body } = parsed
  return { metadata: { rawYaml, closeFence, hasBom, lineEnding }, body }
}

function compose(metadata: Metadata | null, body: string) {
  return metadata ? composeMarkdownWithFrontmatter({ ...metadata, body }) : body
}

/** Source edits the entire value. The visual editor only ever receives the body. */
export function useEditorDocument(value: string, withMetadata: boolean, onChange: (text: string) => void) {
  const draftRef = useRef<{
    value: string
    withMetadata: boolean
    pendingBody: boolean
    metadata: Metadata | null
    body: string
  } | null>(null)
  const draft = draftRef.current ??= { value, withMetadata, pendingBody: false, ...split(value, withMetadata) }
  const [metadata, setMetadata] = useState(draft.metadata)

  function reset(text: string) {
    const parts = split(text, withMetadata)
    draft.body = parts.body
    draft.metadata = parts.metadata
    setMetadata(parts.metadata)
  }

  useIsomorphicLayoutEffect(() => {
    // A controlled echo can omit the final newline. Re-parsing it would discard unfinished YAML lines.
    const echo = draft.pendingBody && draft.value.endsWith('\n') && value === draft.value.slice(0, -1)
    if (draft.withMetadata !== withMetadata || (draft.value !== value && !echo)) reset(value)
    draft.pendingBody = false
    draft.withMetadata = withMetadata
    draft.value = value
  })

  function publish(text: string, bodyEdit = false) {
    draft.value = text
    draft.pendingBody = bodyEdit
    onChange(text)
  }

  function changeBody(body: string) {
    draft.body = body
    publish(compose(draft.metadata, body), true)
  }

  function changeMetadata(next: Metadata | null, editor: MarkdownWysiwygEditorInstance | null) {
    draft.metadata = next
    setMetadata(next)
    changeBody(editor?.getMarkdown() ?? draft.body)
  }

  function applyMarkdownEdit(next: string, editor: MarkdownWysiwygEditorInstance | null) {
    reset(next)
    if (!editor) publish(next)
    else if (draft.body !== editor.getMarkdown()) editor.applyMarkdownEdit(draft.body)
    else changeBody(draft.body)
  }

  function replaceAllPlainText(text: string, editor: MarkdownWysiwygEditorInstance | null) {
    if (!editor) return applyMarkdownEdit(text, null)
    const hadMetadata = draft.metadata !== null
    draft.metadata = null
    setMetadata(null)
    const previous = draft.value
    editor.replaceAllPlainText(text)
    // ProseMirror emits no document change when only the separately edited header disappeared.
    if (hadMetadata && draft.value === previous) changeBody(editor.getMarkdown())
  }

  return {
    metadata, changeMetadata, changeBody, applyMarkdownEdit, replaceAllPlainText,
    readBody: () => draft.body,
    readValue: () => draft.value,
    changeSource(text: string) { draft.body = text; publish(text) },
    getMarkdown: (editor: MarkdownWysiwygEditorInstance | null) => editor ? compose(draft.metadata, editor.getMarkdown()) : draft.value,
  }
}
