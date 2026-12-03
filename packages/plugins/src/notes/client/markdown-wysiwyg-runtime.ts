/**
 * Dynamically imported Headless Milkdown WYSIWYG Markdown runtime for `builtin:notes`.
 *
 * Encapsulates `@milkdown/core` + CommonMark + GFM + History + ProseMirror so the
 * editor engine is code-split into an on-demand async chunk and never ships in the initial
 * Notes Library bundle or in runtime `npmDependencies` of prebuilt plugins.
 */
import {
  Editor,
  commands,
  commandsCtx,
  config,
  defaultValueCtx,
  editorState,
  editorViewCtx,
  editorViewOptionsCtx,
  init,
  keymap,
  parser,
  parserCtx,
  pasteRule,
  remarkStringifyOptionsCtx,
  rootCtx,
  schema,
  serializer,
  serializerCtx,
  type CmdKey,
} from '@milkdown/core'
import {
  bulletListSchema,
  commonmark,
  createCodeBlockCommand,
  imageSchema,
  insertHrCommand,
  linkSchema,
  listItemSchema,
  orderedListSchema,
  paragraphSchema,
  toggleEmphasisCommand,
  toggleInlineCodeCommand,
  toggleStrongCommand,
  wrapInBlockquoteCommand,
  wrapInBulletListCommand,
  wrapInHeadingCommand,
  wrapInOrderedListCommand,
} from '@milkdown/preset-commonmark'
import {
  gfm,
  insertTableCommand,
  toggleStrikethroughCommand,
} from '@milkdown/preset-gfm'
import { history, redoCommand, undoCommand } from '@milkdown/plugin-history'
import { $prose } from '@milkdown/utils'
import { lift, setBlockType } from '@milkdown/prose/commands'
import type { MarkType, Node as ProseNode } from '@milkdown/prose/model'
import { liftListItem } from '@milkdown/prose/schema-list'
import { type EditorState, Plugin, PluginKey, TextSelection } from '@milkdown/prose/state'
import type { EditorView } from '@milkdown/prose/view'

export interface WysiwygActiveState {
  headingLevel: 0 | 1 | 2 | 3
  bold: boolean
  italic: boolean
  strike: boolean
  inlineCode: boolean
  codeBlock: boolean
  bulletList: boolean
  orderedList: boolean
  taskList: boolean
  blockquote: boolean
  linkHref: string | null
}

export interface WysiwygResolvedImage {
  url: string
  mime?: string
  dispose?: () => void
}

export interface WysiwygEditorOptions {
  container: HTMLElement
  initialMarkdown: string
  editable?: boolean
  signal?: AbortSignal
  onUserMarkdownChange: (markdown: string) => void
  onSelectionChange?: (state: WysiwygActiveState) => void
  onSave?: () => void
  onLinkClick?: (href: string, event: MouseEvent) => void
  resolveImageSrc?: (src: string, signal: AbortSignal) => Promise<WysiwygResolvedImage | null>
}

export interface WysiwygEditorInstance {
  toggleHeading: (level: 1 | 2 | 3) => void
  toggleBold: () => void
  toggleItalic: () => void
  toggleStrike: () => void
  toggleInlineCode: () => void
  insertCodeBlock: (language?: string) => void
  toggleBulletList: () => void
  toggleOrderedList: () => void
  toggleTaskList: () => void
  toggleBlockquote: () => void
  insertHr: () => void
  setLink: (href: string) => void
  insertImage: (attrs: { src: string; alt?: string; title?: string }) => void
  insertLink: (attrs: { href: string; text: string }) => void
  insertTable: (rows?: number, cols?: number) => void
  undo: () => void
  redo: () => void
  setEditable: (editable: boolean) => void
  focus: () => void
  getActiveState: () => WysiwygActiveState
  getMarkdown: () => string
  destroy: () => void
}

const REMARK_STRINGIFY_OPTIONS = {
  bullet: '-' as const,
  emphasis: '*' as const,
  strong: '*' as const,
  fences: true,
  listItemIndent: 'one' as const,
  rule: '-' as const,
}

const GITHUB_ALERT_ESCAPED_RE =
  /^([ \t]*(?:>[ \t]*)+)\\\[(!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION))\\?\]([ \t]*)$/i

const FENCE_OPEN_RE = /^(?:[ \t]*>[ \t]?)*[ \t]{0,3}(`{3,}|~{3,})(.*)$/
const BLOCKQUOTE_PREFIX_RE = /^(?:[ \t]*>[ \t]?)*[ \t]{0,3}/

/**
 * Restores Helmx/GitHub Alert markers (`> [!NOTE]`, `> [!WARNING]`, etc.) that `remark-stringify`
 * escapes into `> \[!WARNING]`, while leaving fenced code blocks untouched.
 */
export function postProcessSerializedMarkdown(markdown: string): string {
  if (!markdown.includes('\\[!')) return markdown

  const lines = markdown.split('\n')
  let activeFenceChar: '`' | '~' | null = null
  let activeFenceLen = 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (activeFenceChar !== null) {
      const stripped = line.replace(BLOCKQUOTE_PREFIX_RE, '')
      const closeRe = activeFenceChar === '`'
        ? new RegExp(`^\`{${activeFenceLen},}[ \\t]*$`)
        : new RegExp(`^~{${activeFenceLen},}[ \\t]*$`)
      if (closeRe.test(stripped)) {
        activeFenceChar = null
        activeFenceLen = 0
      }
      continue
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!
      const rest = fenceMatch[2] ?? ''
      const char = marker[0] as '`' | '~'
      // CommonMark: info string on backtick code fences cannot contain backticks.
      if (char === '~' || !rest.includes('`')) {
        activeFenceChar = char
        activeFenceLen = marker.length
        continue
      }
    }

    if (line.includes('\\[!')) {
      lines[i] = line.replace(GITHUB_ALERT_ESCAPED_RE, '$1[$2]$3')
    }
  }

  return lines.join('\n')
}

export const EMPTY_ACTIVE_STATE: WysiwygActiveState = Object.freeze({
  headingLevel: 0,
  bold: false,
  italic: false,
  strike: false,
  inlineCode: false,
  codeBlock: false,
  bulletList: false,
  orderedList: false,
  taskList: false,
  blockquote: false,
  linkHref: null,
})

function isMarkActive(state: EditorState, markType: MarkType | undefined): boolean {
  if (markType === undefined) return false
  const { from, to, empty, $from } = state.selection
  if (empty) {
    const marks = state.storedMarks ?? $from.marks()
    return Boolean(markType.isInSet(marks))
  }
  return state.doc.rangeHasMark(from, to, markType)
}

function getActiveLinkHref(state: EditorState, linkType: MarkType | undefined): string | null {
  if (linkType === undefined) return null
  const { from, to, empty, $from } = state.selection
  if (empty) {
    const mark = linkType.isInSet(state.storedMarks ?? $from.marks())
    if (mark !== undefined && mark !== null) {
      return typeof mark.attrs.href === 'string' ? mark.attrs.href : ''
    }
    return null
  }
  let href: string | null = null
  state.doc.nodesBetween(from, to, (node) => {
    if (href !== null) return false
    const mark = linkType.isInSet(node.marks)
    if (mark !== undefined && mark !== null) {
      href = typeof mark.attrs.href === 'string' ? mark.attrs.href : ''
      return false
    }
    return true
  })
  return href
}

function computeActiveState(state: EditorState | undefined): WysiwygActiveState {
  if (!state?.selection) return EMPTY_ACTIVE_STATE
  const { $from } = state.selection
  let headingLevel: 0 | 1 | 2 | 3 = 0
  let codeBlock = false
  let blockquote = false
  let bulletList = false
  let orderedList = false
  let taskList = false
  let sawListContainer = false

  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    const node = $from.node(depth)
    const name = node.type.name
    if (name === 'heading' && headingLevel === 0) {
      const level = Number(node.attrs.level)
      if (level === 1 || level === 2 || level === 3) {
        headingLevel = level
      }
    } else if (name === 'code_block') {
      codeBlock = true
    } else if (name === 'blockquote') {
      blockquote = true
    } else if (name === 'list_item' && !sawListContainer) {
      if (node.attrs.checked !== null && node.attrs.checked !== undefined) {
        taskList = true
      }
    } else if (name === 'bullet_list' && !sawListContainer) {
      sawListContainer = true
      if (!taskList) bulletList = true
    } else if (name === 'ordered_list' && !sawListContainer) {
      sawListContainer = true
      orderedList = true
    }
  }

  const marks = state.schema.marks
  return {
    headingLevel,
    bold: isMarkActive(state, marks.strong),
    italic: isMarkActive(state, marks.emphasis),
    strike: isMarkActive(state, marks.strike_through),
    inlineCode: isMarkActive(state, marks.inlineCode),
    codeBlock,
    bulletList,
    orderedList,
    taskList,
    blockquote,
    linkHref: getActiveLinkHref(state, marks.link),
  }
}

function findEnclosingNodeDepth(state: EditorState, nodeName: string): number {
  const { $from } = state.selection
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    if ($from.node(depth).type.name === nodeName) return depth
  }
  return -1
}

function findMarkRange(
  state: EditorState,
  pos: number,
  markType: MarkType,
): { from: number; to: number } | null {
  const $pos = state.doc.resolve(pos)
  const parent = $pos.parent
  const parentStart = $pos.start()
  let from = -1
  let to = -1

  parent.forEach((child, offset) => {
    const childStart = parentStart + offset
    const childEnd = childStart + child.nodeSize
    if (childStart <= pos && pos <= childEnd && markType.isInSet(child.marks)) {
      if (from === -1) from = childStart
      to = childEnd
    }
  })

  if (from === -1 || to === -1) return null
  return { from, to }
}

function createNoopDestroyedInstance(initialMarkdown: string): WysiwygEditorInstance {
  const noop = (): void => {}
  return {
    toggleHeading: noop,
    toggleBold: noop,
    toggleItalic: noop,
    toggleStrike: noop,
    toggleInlineCode: noop,
    insertCodeBlock: noop,
    toggleBulletList: noop,
    toggleOrderedList: noop,
    toggleTaskList: noop,
    toggleBlockquote: noop,
    insertHr: noop,
    setLink: noop,
    insertImage: noop,
    insertLink: noop,
    insertTable: noop,
    undo: noop,
    redo: noop,
    setEditable: noop,
    focus: noop,
    getActiveState: () => EMPTY_ACTIVE_STATE,
    getMarkdown: () => initialMarkdown,
    destroy: noop,
  }
}

const INTERACTION_PLUGIN_KEY = new PluginKey('helmx-notes-wysiwyg-interaction')

function isDirectExternalImageSrc(src: string): boolean {
  const trimmed = src.trim()
  return (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('//')
  )
}

function isSafeResolvedImageUrl(url: string): boolean {
  const trimmed = url.trim()
  return (
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('data:image/')
  )
}

function createResolvedImageNodeView(
  initialNode: ProseNode,
  ownerDocument: Document,
  resolveImageSrc: (src: string, signal: AbortSignal) => Promise<WysiwygResolvedImage | null>,
  onRegisterCleanup?: (cleanup: () => void) => () => void,
) {
  const wrap = ownerDocument.createElement('span')
  wrap.className = 'notes-wysiwyg-image-wrap'

  let currentNode = initialNode
  let currentSrc = typeof initialNode.attrs.src === 'string' ? initialNode.attrs.src : ''
  let nodeDestroyed = false
  let activeAbort: AbortController | null = null
  let activeDispose: (() => void) | null = null
  let loadSeq = 0
  let unregisterCleanup: (() => void) | null = null

  const releaseActive = (): void => {
    activeAbort?.abort()
    activeAbort = null
    if (activeDispose !== null) {
      const fn = activeDispose
      activeDispose = null
      try {
        fn()
      } catch {
        // Ignore teardown errors from image cache release.
      }
    }
  }

  const destroyNodeView = (): void => {
    if (nodeDestroyed) return
    nodeDestroyed = true
    loadSeq += 1
    unregisterCleanup?.()
    unregisterCleanup = null
    releaseActive()
  }

  if (onRegisterCleanup !== undefined) {
    unregisterCleanup = onRegisterCleanup(destroyNodeView)
  }

  const renderPlaceholder = (altText: string, rawSrc: string): void => {
    const chip = ownerDocument.createElement('span')
    chip.className = 'notes-wysiwyg-image-placeholder'
    chip.textContent = altText || rawSrc || 'image'
    chip.setAttribute('data-raw-src', rawSrc)
    wrap.replaceChildren(chip)
  }

  const renderImg = (resolvedUrl: string, rawSrc: string, altText: string, titleText: string): void => {
    const img = ownerDocument.createElement('img')
    img.className = 'notes-wysiwyg-image'
    img.src = resolvedUrl
    img.alt = altText
    if (titleText !== '') img.title = titleText
    img.setAttribute('data-raw-src', rawSrc)
    img.addEventListener('error', () => {
      if (!nodeDestroyed) {
        renderPlaceholder(altText, rawSrc)
      }
    })
    wrap.replaceChildren(img)
  }

  const loadSrc = (node: ProseNode): void => {
    releaseActive()
    loadSeq += 1
    const seq = loadSeq
    const rawSrc = typeof node.attrs.src === 'string' ? node.attrs.src : ''
    const altText = typeof node.attrs.alt === 'string' ? node.attrs.alt : ''
    const titleText = typeof node.attrs.title === 'string' ? node.attrs.title : ''
    currentSrc = rawSrc

    if (rawSrc.trim() === '') {
      renderPlaceholder(altText, rawSrc)
      return
    }
    if (isDirectExternalImageSrc(rawSrc)) {
      renderImg(rawSrc, rawSrc, altText, titleText)
      return
    }
    if (/^file:/i.test(rawSrc.trim())) {
      renderPlaceholder(altText, rawSrc)
      return
    }

    renderPlaceholder(altText, rawSrc)
    const controller = new AbortController()
    activeAbort = controller

    void resolveImageSrc(rawSrc, controller.signal)
      .then((resolved) => {
        if (nodeDestroyed || controller.signal.aborted || seq !== loadSeq) {
          resolved?.dispose?.()
          return
        }
        if (resolved === null || !isSafeResolvedImageUrl(resolved.url)) {
          resolved?.dispose?.()
          renderPlaceholder(altText, rawSrc)
          return
        }
        activeDispose = resolved.dispose ?? null
        const latestAlt = typeof currentNode.attrs.alt === 'string' ? currentNode.attrs.alt : altText
        const latestTitle = typeof currentNode.attrs.title === 'string' ? currentNode.attrs.title : titleText
        renderImg(resolved.url, rawSrc, latestAlt, latestTitle)
      })
      .catch(() => {
        if (!nodeDestroyed && seq === loadSeq) {
          renderPlaceholder(altText, rawSrc)
        }
      })
  }

  loadSrc(initialNode)

  return {
    dom: wrap,
    update(updatedNode: ProseNode): boolean {
      if (updatedNode.type !== currentNode.type) return false
      currentNode = updatedNode
      const nextSrc = typeof updatedNode.attrs.src === 'string' ? updatedNode.attrs.src : ''
      const nextAlt = typeof updatedNode.attrs.alt === 'string' ? updatedNode.attrs.alt : ''
      const nextTitle = typeof updatedNode.attrs.title === 'string' ? updatedNode.attrs.title : ''
      if (nextSrc !== currentSrc) {
        loadSrc(updatedNode)
        return true
      }
      const img = wrap.querySelector('img')
      if (img !== null) {
        img.alt = nextAlt
        if (nextTitle !== '') img.title = nextTitle
        else img.removeAttribute('title')
      } else {
        const chip = wrap.querySelector('.notes-wysiwyg-image-placeholder')
        if (chip !== null) {
          chip.textContent = nextAlt || nextSrc || 'image'
        }
      }
      return true
    },
    destroy(): void {
      destroyNodeView()
    },
  }
}

/**
 * Creates a Headless Milkdown editor mounted into `options.container`.
 * Safely guards against destroy/abort before async creation resolves, and guarantees
 * `onUserMarkdownChange` never fires during initial parse/hydration.
 */
export async function createWysiwygEditor(options: WysiwygEditorOptions): Promise<WysiwygEditorInstance> {
  if (options.signal?.aborted) {
    return createNoopDestroyedInstance(options.initialMarkdown)
  }

  let destroyed = false
  let hydrated = false
  let editable = options.editable ?? true
  let lastSerialized = options.initialMarkdown

  const onAbort = (): void => {
    destroyed = true
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  let editor: Editor | null = null
  const activeNodeViewCleanups = new Set<() => void>()
  const registerNodeViewCleanup = (cleanup: () => void): (() => void) => {
    activeNodeViewCleanups.add(cleanup)
    return () => {
      activeNodeViewCleanups.delete(cleanup)
    }
  }
  const flushNodeViewCleanups = (): void => {
    const fns = [...activeNodeViewCleanups]
    activeNodeViewCleanups.clear()
    for (const fn of fns) {
      try {
        fn()
      } catch {
        // Ignore teardown errors.
      }
    }
  }
  const mountEl = options.container.ownerDocument.createElement('div')
  mountEl.className = 'notes-wysiwyg-mount'
  options.container.appendChild(mountEl)

  const serializeDoc = (doc: ProseNode): string => {
    if (editor === null) return lastSerialized
    const raw = editor.action((ctx) => ctx.get(serializerCtx)(doc))
    const processed = postProcessSerializedMarkdown(raw)
    lastSerialized = processed
    return processed
  }

  const interactionPlugin = $prose(
    () =>
      new Plugin({
        key: INTERACTION_PLUGIN_KEY,
        view: () => ({
          update(view, prevState) {
            if (destroyed) return
            const docChanged = !prevState.doc.eq(view.state.doc)
            const selectionChanged = !prevState.selection.eq(view.state.selection)
            if (docChanged || selectionChanged) {
              options.onSelectionChange?.(computeActiveState(view.state))
            }
            if (!hydrated || !docChanged) return
            const nextMarkdown = serializeDoc(view.state.doc)
            options.onUserMarkdownChange(nextMarkdown)
          },
        }),
        props: {
          ...(options.resolveImageSrc !== undefined
            ? {
                nodeViews: {
                  image: (node: ProseNode) =>
                    createResolvedImageNodeView(
                      node,
                      options.container.ownerDocument,
                      options.resolveImageSrc!,
                      registerNodeViewCleanup,
                    ),
                },
              }
            : {}),
          handleKeyDown: (_view, event) => {
            if (destroyed) return false
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
              event.preventDefault()
              event.stopPropagation()
              options.onSave?.()
              return true
            }
            return false
          },
          handleDOMEvents: {
            click: (view, event) => {
              if (destroyed) return false
              const target = event.target
              if (!(target instanceof Element)) return false

              // 1. Links: ordinary click edits text without navigating; Mod+Click invokes onLinkClick.
              const anchor = target.closest('a[href]')
              if (anchor instanceof HTMLAnchorElement) {
                const href = anchor.getAttribute('href')
                if (href !== null && href !== '') {
                  event.preventDefault()
                  if (event.metaKey || event.ctrlKey) {
                    options.onLinkClick?.(href, event)
                    return true
                  }
                  return false
                }
              }

              // 2. GFM task list item checkbox gutter toggle.
              if (editable) {
                const taskLi = target.closest('li[data-item-type="task"]')
                if (taskLi instanceof HTMLElement) {
                  const rect = taskLi.getBoundingClientRect()
                  const inCheckboxGutter =
                    event.clientX >= rect.left - 4 &&
                    event.clientX <= rect.left + 26 &&
                    event.clientY >= rect.top &&
                    event.clientY <= rect.top + 30
                  if (inCheckboxGutter) {
                    const domPos = view.posAtDOM(taskLi, 0)
                    const $pos = view.state.doc.resolve(domPos)
                    for (let depth = $pos.depth; depth >= 1; depth -= 1) {
                      const node = $pos.node(depth)
                      if (node.type.name === 'list_item' && node.attrs.checked !== null) {
                        const nodePos = $pos.before(depth)
                        event.preventDefault()
                        view.dispatch(
                          view.state.tr.setNodeAttribute(nodePos, 'checked', !node.attrs.checked),
                        )
                        return true
                      }
                    }
                  }
                }
              }

              return false
            },
          },
        },
      }),
  )

  try {
    const candidate = Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, mountEl)
        ctx.set(defaultValueCtx, options.initialMarkdown)
        ctx.set(remarkStringifyOptionsCtx, { ...REMARK_STRINGIFY_OPTIONS })
        ctx.update(editorViewOptionsCtx, (prev) => ({
          ...prev,
          editable: () => editable,
          attributes: {
            class: 'notes-wysiwyg-prosemirror',
            spellcheck: 'false',
          },
        }))
      })
      .use(commonmark)
      .use(gfm)
      .use(history)
      .use(interactionPlugin)

    editor = candidate
    await candidate.create()

    if (destroyed || options.signal?.aborted) {
      destroyed = true
      options.signal?.removeEventListener('abort', onAbort)
      flushNodeViewCleanups()
      await candidate.destroy(true)
      mountEl.remove()
      return createNoopDestroyedInstance(options.initialMarkdown)
    }

    // Hydration finished; only subsequent real ProseMirror doc mutations count as user edits.
    hydrated = true

    const withView = (fn: (view: EditorView) => void): void => {
      if (destroyed || editor === null) return
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx)
        fn(view)
      })
    }

    const emitActiveState = (): void => {
      withView((view) => {
        options.onSelectionChange?.(computeActiveState(view.state))
      })
    }

    const runMilkdownCommand = <T,>(key: CmdKey<T>, payload?: T): void => {
      if (destroyed || editor === null) return
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx)
        view.focus()
        ctx.get(commandsCtx).call(key, payload)
      })
      emitActiveState()
    }

    const setTaskCheckedInCurrentList = (view: EditorView, checked: boolean | null): void => {
      const { state } = view
      const { $from } = state.selection
      const listItemDepth = findEnclosingNodeDepth(state, 'list_item')
      if (listItemDepth === -1) return
      const itemPos = $from.before(listItemDepth)
      view.dispatch(state.tr.setNodeAttribute(itemPos, 'checked', checked))
    }

    const instance: WysiwygEditorInstance = {
      toggleHeading(level) {
        if (destroyed || editor === null) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const current = computeActiveState(view.state)
          if (current.headingLevel === level) {
            setBlockType(paragraphSchema.type(ctx))(view.state, view.dispatch)
          } else {
            ctx.get(commandsCtx).call(wrapInHeadingCommand.key, level)
          }
        })
        emitActiveState()
      },
      toggleBold() {
        runMilkdownCommand(toggleStrongCommand.key)
      },
      toggleItalic() {
        runMilkdownCommand(toggleEmphasisCommand.key)
      },
      toggleStrike() {
        runMilkdownCommand(toggleStrikethroughCommand.key)
      },
      toggleInlineCode() {
        runMilkdownCommand(toggleInlineCodeCommand.key)
      },
      insertCodeBlock(language = '') {
        if (destroyed || editor === null) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const current = computeActiveState(view.state)
          if (current.codeBlock) {
            setBlockType(paragraphSchema.type(ctx))(view.state, view.dispatch)
          } else {
            ctx.get(commandsCtx).call(createCodeBlockCommand.key, language)
          }
        })
        emitActiveState()
      },
      toggleBulletList() {
        if (destroyed || editor === null) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const current = computeActiveState(view.state)
          if (current.bulletList) {
            liftListItem(listItemSchema.type(ctx))(view.state, view.dispatch)
          } else if (current.taskList) {
            setTaskCheckedInCurrentList(view, null)
          } else if (current.orderedList) {
            const ordDepth = findEnclosingNodeDepth(view.state, 'ordered_list')
            if (ordDepth !== -1) {
              const pos = view.state.selection.$from.before(ordDepth)
              view.dispatch(view.state.tr.setNodeMarkup(pos, bulletListSchema.type(ctx)))
            }
          } else {
            ctx.get(commandsCtx).call(wrapInBulletListCommand.key)
          }
        })
        emitActiveState()
      },
      toggleOrderedList() {
        if (destroyed || editor === null) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const current = computeActiveState(view.state)
          if (current.orderedList) {
            liftListItem(listItemSchema.type(ctx))(view.state, view.dispatch)
          } else if (current.bulletList || current.taskList) {
            const bulletDepth = findEnclosingNodeDepth(view.state, 'bullet_list')
            if (bulletDepth !== -1) {
              const pos = view.state.selection.$from.before(bulletDepth)
              let tr = view.state.tr.setNodeMarkup(pos, orderedListSchema.type(ctx))
              const listNode = tr.doc.nodeAt(pos)
              if (listNode !== null) {
                listNode.forEach((child, offset) => {
                  if (child.type.name === 'list_item' && child.attrs.checked !== null) {
                    tr = tr.setNodeAttribute(pos + 1 + offset, 'checked', null)
                  }
                })
              }
              view.dispatch(tr)
            }
          } else {
            ctx.get(commandsCtx).call(wrapInOrderedListCommand.key)
          }
        })
        emitActiveState()
      },
      toggleTaskList() {
        if (destroyed || editor === null) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const current = computeActiveState(view.state)
          if (current.taskList) {
            const lifted = liftListItem(listItemSchema.type(ctx))(view.state, view.dispatch)
            if (!lifted) {
              setTaskCheckedInCurrentList(view, null)
            }
            return
          }
          if (current.orderedList) {
            const ordDepth = findEnclosingNodeDepth(view.state, 'ordered_list')
            if (ordDepth !== -1) {
              const pos = view.state.selection.$from.before(ordDepth)
              view.dispatch(view.state.tr.setNodeMarkup(pos, bulletListSchema.type(ctx)))
            }
            setTaskCheckedInCurrentList(view, false)
            return
          }
          if (current.bulletList) {
            setTaskCheckedInCurrentList(view, false)
            return
          }
          const wrapped = ctx.get(commandsCtx).call(wrapInBulletListCommand.key)
          if (wrapped) {
            setTaskCheckedInCurrentList(view, false)
          }
        })
        emitActiveState()
      },
      toggleBlockquote() {
        if (destroyed || editor === null) return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          if (findEnclosingNodeDepth(view.state, 'blockquote') !== -1) {
            lift(view.state, view.dispatch)
          } else {
            ctx.get(commandsCtx).call(wrapInBlockquoteCommand.key)
          }
        })
        emitActiveState()
      },
      insertHr() {
        runMilkdownCommand(insertHrCommand.key)
      },
      setLink(href) {
        if (destroyed || editor === null) return
        const trimmed = href.trim()
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const linkType = linkSchema.type(ctx)
          const { state } = view
          const { from, to, empty } = state.selection

          if (trimmed === '') {
            if (!empty) {
              view.dispatch(state.tr.removeMark(from, to, linkType))
            } else {
              const range = findMarkRange(state, from, linkType)
              if (range !== null) {
                view.dispatch(state.tr.removeMark(range.from, range.to, linkType))
              }
            }
            return
          }

          const mark = linkType.create({ href: trimmed })
          if (!empty) {
            view.dispatch(state.tr.removeMark(from, to, linkType).addMark(from, to, mark))
            return
          }

          const existingRange = findMarkRange(state, from, linkType)
          if (existingRange !== null) {
            view.dispatch(
              state.tr
                .removeMark(existingRange.from, existingRange.to, linkType)
                .addMark(existingRange.from, existingRange.to, mark),
            )
            return
          }

          const textNode = state.schema.text(trimmed, [mark])
          const tr = state.tr.replaceSelectionWith(textNode, false)
          view.dispatch(tr.setSelection(TextSelection.create(tr.doc, from + trimmed.length)))
        })
        emitActiveState()
      },
      insertImage(attrs) {
        if (destroyed || editor === null) return
        const src = attrs.src.trim()
        if (src === '') return
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const imgType = imageSchema.type(ctx)
          const imgNode = imgType.create({
            src,
            alt: attrs.alt ?? '',
            title: attrs.title ?? '',
          })
          const tr = view.state.tr.replaceSelectionWith(imgNode, false)
          view.dispatch(tr.scrollIntoView())
        })
        emitActiveState()
      },
      insertLink(attrs) {
        if (destroyed || editor === null) return
        const href = attrs.href.trim()
        if (href === '') return
        const label = attrs.text.trim() || href
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx)
          view.focus()
          const linkType = linkSchema.type(ctx)
          const { state } = view
          const from = state.selection.from
          const mark = linkType.create({ href })
          const textNode = state.schema.text(label, [mark])
          let tr = state.tr.replaceSelectionWith(textNode, false)
          tr = tr.setSelection(TextSelection.create(tr.doc, from + label.length))
          tr = tr.setStoredMarks([])
          view.dispatch(tr.scrollIntoView())
        })
        emitActiveState()
      },
      insertTable(rows = 3, cols = 3) {
        runMilkdownCommand(insertTableCommand.key, { row: rows, col: cols })
      },
      undo() {
        runMilkdownCommand(undoCommand.key)
      },
      redo() {
        runMilkdownCommand(redoCommand.key)
      },
      setEditable(nextEditable) {
        editable = nextEditable
        withView((view) => {
          view.setProps({ editable: () => editable })
        })
      },
      focus() {
        withView((view) => {
          view.focus()
        })
      },
      getActiveState() {
        if (destroyed || editor === null) return EMPTY_ACTIVE_STATE
        return editor.action((ctx) => computeActiveState(ctx.get(editorViewCtx).state))
      },
      getMarkdown() {
        if (destroyed || editor === null) return lastSerialized
        return editor.action((ctx) => serializeDoc(ctx.get(editorViewCtx).state.doc))
      },
      destroy() {
        if (destroyed) return
        destroyed = true
        options.signal?.removeEventListener('abort', onAbort)
        flushNodeViewCleanups()
        mountEl.remove()
        const target = editor
        editor = null
        if (target !== null) {
          void target
            .destroy(true)
            .catch(() => {
              // Ignore teardown errors during unmount.
            })
            .finally(() => {
              mountEl.remove()
            })
        }
      },
    }

    // Emit initial selection state (read-only toolbar highlight sync; never marks doc dirty).
    emitActiveState()
    return instance
  } catch (err) {
    destroyed = true
    options.signal?.removeEventListener('abort', onAbort)
    flushNodeViewCleanups()
    mountEl.remove()
    if (editor !== null) {
      void editor
        .destroy(true)
        .catch(() => {})
        .finally(() => {
          mountEl.remove()
        })
      editor = null
    }
    throw err
  }
}

/**
 * Pure Node/browser round-trip helper running Milkdown's exact CommonMark + GFM schema,
 * parser, serializer, `REMARK_STRINGIFY_OPTIONS`, and `postProcessSerializedMarkdown`
 * without mounting any DOM `EditorView`.
 */
export async function roundTripMarkdownForTest(markdown: string): Promise<string> {
  const g = globalThis as Record<string, unknown>
  const needsEventShim = typeof g.addEventListener !== 'function'
  const prevAdd = g.addEventListener
  const prevRemove = g.removeEventListener
  const prevDispatch = g.dispatchEvent

  if (needsEventShim) {
    const target = new EventTarget()
    g.addEventListener = target.addEventListener.bind(target)
    g.removeEventListener = target.removeEventListener.bind(target)
    g.dispatchEvent = target.dispatchEvent.bind(target)
  }

  let userCleanups: Array<unknown> = []
  let internalCleanups: Array<unknown> = []

  try {
    const headlessEditor = Editor.make()
    const ctx = headlessEditor.ctx
    const internalPlugins = [
      schema,
      parser,
      serializer,
      commands,
      keymap,
      pasteRule,
      editorState,
      init(headlessEditor),
      config((innerCtx) => {
        innerCtx.set(remarkStringifyOptionsCtx, { ...REMARK_STRINGIFY_OPTIONS })
      }),
    ]
    const userPlugins = [...commonmark, ...gfm]

    const internalHandlers = internalPlugins.map((plugin) => plugin(ctx))
    const userHandlers = userPlugins.map((plugin) => plugin(ctx))

    ;[internalCleanups, userCleanups] = await Promise.all([
      Promise.all(internalHandlers.map((handler) => Promise.resolve(handler()))),
      Promise.all(userHandlers.map((handler) => Promise.resolve(handler()))),
    ])

    const mdParser = ctx.get(parserCtx)
    const mdSerializer = ctx.get(serializerCtx)
    const doc = mdParser(markdown)
    const serialized = mdSerializer(doc)
    return postProcessSerializedMarkdown(serialized)
  } finally {
    await Promise.all(
      userCleanups.map((cleanup) => (typeof cleanup === 'function' ? Promise.resolve(cleanup()) : undefined)),
    )
    await Promise.all(
      internalCleanups.map((cleanup) => (typeof cleanup === 'function' ? Promise.resolve(cleanup()) : undefined)),
    )
    if (needsEventShim) {
      if (prevAdd === undefined) delete g.addEventListener
      else g.addEventListener = prevAdd
      if (prevRemove === undefined) delete g.removeEventListener
      else g.removeEventListener = prevRemove
      if (prevDispatch === undefined) delete g.dispatchEvent
      else g.dispatchEvent = prevDispatch
    }
  }
}
