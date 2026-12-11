/**
 * Comprehensive unit, SSR `renderToString`, and `happy-dom` interaction tests for
 * `@helmx/ui` `<MarkdownEditor />`:
 * - All 4 Markdown serialization & editing traps (GitHub Alerts, lossless `{{...}}`
 *   template slots across all 5 syntaxes + URLs/emails, `promptSafe` editable XML
 *   tags & unescaped `[label]`, trailing newline fidelity & `hardBreakStyle: 'newline'`),
 *   round-tripped through real instances of the production lazy WYSIWYG runtime so the
 *   covered remark / slot-restore / hardbreak wiring is exactly what `<MarkdownEditor />` mounts;
 * - Loader deduplication, `preloadMarkdownEditorRuntime`, and retry recovery;
 * - SSR `renderToString` across `document`, `field`, and `composer` variants (`en` + `zh-CN`);
 * - `<Field>` context wiring, controlled `value` reset (`setMarkdown`), mode switching,
 *   `onEditorKeyDown` pre-Enter interception, multi-line paste, and `MarkdownEditorHandle`
 *   cursor/trigger replacement (`getCursorContext`, `replaceBeforeCursor`, `insertText`);
 * - `highlightTemplateSlots` `.helmx-md-slot-pill` decorations & `enableTemplateSlotInserter`
 *   (`{{` quick-pick + toolbar builder in both WYSIWYG and Source modes);
 * - Unified `code_block` NodeView (`StandardCodeBlock` header, wrap, copy, searchable
 *   `CodeLanguagePicker`, custom language identifier, live `highlight.js` `.helmx-md-hljs-*`
 *   decorations);
 * - `MarkdownEditorHostProvider` 2-state embedded code-block preview (`mermaid` Preview <->
 *   Edit toggle + selection auto-expand) and GitHub Alert `.helmx-md-alert--*` decorations.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import {
  Field,
  KeepAliveBoundary,
  MarkdownEditor,
  MarkdownEditorHostProvider,
  UiLocaleProvider,
  createMarkdownEditorLoader,
  preloadMarkdownEditorRuntime,
  type MarkdownEditorHandle,
  type MarkdownEditorKeyContext,
  type MarkdownEditorRuntime,
  type MarkdownHardBreakStyle,
  type MarkdownWysiwygEditorInstance,
} from '../src/index.js'
import { extractCodeHighlightSpans } from '../src/primitives/markdown-editor/code-highlight.js'
import {
  hasSemanticRichHtml,
  isSingleHttpUrl,
  looksLikeMarkdownText,
  postProcessSerializedMarkdown,
} from '../src/primitives/markdown-editor/round-trip.js'
import { hasTrailingDoubleBraceTrigger } from '../src/primitives/markdown-editor/config.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'

ensureHappyDom()

const mountedRoots: Array<{ root: Root; host: HTMLElement }> = []

function mount(node: React.ReactNode): { host: HTMLElement; root: Root } {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => {
    root.render(node)
  })
  const entry = { root, host }
  mountedRoots.push(entry)
  return entry
}

async function waitForCondition(
  predicate: () => boolean,
  label = 'condition',
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let ok = false
    await act(async () => {
      await Promise.resolve()
      ok = predicate()
    })
    if (ok) return
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

interface RuntimeProbeOptions {
  promptSafe?: boolean
  hardBreakStyle?: MarkdownHardBreakStyle
}

/**
 * Mounts a real WYSIWYG instance through the production lazy runtime, runs `probe`,
 * then destroys it. Each call is a fresh parse (never `setMarkdown`), mirroring how
 * `<MarkdownEditor />` hydrates `initialMarkdown` on first mount.
 */
async function withWysiwygRuntime<T>(
  markdown: string,
  options: RuntimeProbeOptions,
  probe: (editor: MarkdownWysiwygEditorInstance, mount: HTMLElement) => T | Promise<T>,
): Promise<T> {
  const runtime = await preloadMarkdownEditorRuntime()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const editor = await runtime.createMarkdownWysiwygEditor({
    container,
    initialMarkdown: markdown,
    promptSafe: options.promptSafe,
    hardBreakStyle: options.hardBreakStyle,
    onUserMarkdownChange: () => {},
  })
  try {
    return await probe(editor, container)
  } finally {
    editor.destroy()
    container.remove()
  }
}

const roundTrip = (markdown: string, options: RuntimeProbeOptions = {}): Promise<string> =>
  withWysiwygRuntime(markdown, options, (editor) => editor.getMarkdown())

/** Milkdown's `html` atom is the only node whose `toDOM` emits `span[data-type="html"]`. */
const countHtmlAtoms = (mount: HTMLElement): number => mount.querySelectorAll('[data-type="html"]').length

afterEach(() => {
  while (mountedRoots.length > 0) {
    const entry = mountedRoots.pop()!
    act(() => {
      entry.root.unmount()
    })
    entry.host.remove()
  }
  resetHappyDom()
})

describe('MarkdownEditor round-trip through the production WYSIWYG runtime & helpers', () => {
  test('preserves CommonMark, GFM tables, task lists, relative links, mermaid fences, and GitHub Alerts', async () => {
    const sample = [
      '# Heading 1',
      '',
      '## Heading 2',
      '',
      'Paragraph with **bold**, *italic*, ~~strike~~, `inline code`, and [arch](./arch.md#sec).',
      '',
      '> [!NOTE]',
      '> Note alert content.',
      '',
      '> [!TIP]',
      '> Tip alert content.',
      '',
      '> [!IMPORTANT]',
      '> Important alert content.',
      '',
      '> [!WARNING]',
      '> Warning alert with **bold**.',
      '',
      '> [!CAUTION]',
      '> Caution alert content.',
      '',
      '```mermaid',
      'flowchart TD',
      '  A[Start] --> B[Done]',
      '```',
      '',
      '```markdown',
      '> \\[!WARNING]',
      '```',
      '',
      '- [ ] Pending item',
      '- [x] Completed item',
      '',
      '| Name | Count |',
      '| :--- | ---: |',
      '| alpha | 42 |',
      '',
      '---',
    ].join('\n')

    const out = await roundTrip(sample)
    for (const kind of ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION']) {
      assert.ok(out.includes(`> [!${kind}]`), `missing > [!${kind}]`)
    }
    assert.equal(out.includes('> \\[!NOTE]'), false)
    assert.equal(out.includes('> \\[!TIP]'), false)
    assert.equal(out.includes('> \\[!IMPORTANT]'), false)
    assert.equal(out.includes('> \\[!CAUTION]'), false)
    assert.ok(out.includes('```markdown\n> \\[!WARNING]\n```'), 'escaped alert inside code fence stays untouched')
    assert.ok(out.includes('```mermaid\nflowchart TD\n  A[Start] --> B[Done]\n```'))
    assert.ok(out.includes('- [ ] Pending item'))
    assert.ok(out.includes('- [x] Completed item'))
    assert.match(out, /\|\s*Name\s*\|\s*Count\s*\|/)

    const secondPass = await roundTrip(out)
    assert.equal(secondPass, out)

    assert.equal(postProcessSerializedMarkdown('> > \\[!TIP\\]\n> > nested'), '> > [!TIP]\n> > nested')
  })

  test('round-trips all 5 {{...}} template slot syntaxes verbatim without backslash or autolink corruption', async () => {
    const templateSample = [
      'Inspect {{target}} in {{dir@directory?}} and {{entry@file}}',
      'Run on {{host@node}} with {{agent@profile=coder}} and {{reviewer@model=tier/reviewer}}',
      'Mode {{mode:fast|thorough|audit}} with {{notes?}} and {{var_name=a*b}}',
      'Links {{url=https://example.com/a_b?x=1}} and {{mail=user@example.com}}',
      'Keep inline code `{{dir\\@directory?}}` untouched.',
    ].join('\n\n')

    assert.equal(await roundTrip(templateSample), templateSample)
  })

  test('promptSafe mode keeps XML-like tags as editable text (zero html atom nodes) and keeps standalone [label] unescaped', async () => {
    const listPrompt = '<instructions>\n1. X\n</instructions>'
    const listRes = await withWysiwygRuntime(listPrompt, { promptSafe: true }, (editor, mount) => ({
      markdown: editor.getMarkdown(),
      htmlAtoms: countHtmlAtoms(mount),
      orderedLists: mount.querySelectorAll('.helmx-md-prosemirror ol').length,
    }))
    assert.equal(listRes.htmlAtoms, 0, 'must not create atom:true html ProseMirror nodes')
    assert.equal(listRes.orderedLists, 1, '<instructions> block parses as a real ordered list')
    assert.equal(listRes.markdown.includes('\\<'), false, 'must not escape <instructions> with backslash')
    assert.ok(listRes.markdown.startsWith('<instructions>\n'))
    assert.ok(listRes.markdown.endsWith('\n</instructions>'))
    assert.equal(await roundTrip(listRes.markdown, { promptSafe: true }), listRes.markdown)

    const inlinePrompt = [
      '<role>',
      'You are an architectural reviewer.',
      '</role>',
      '',
      'Check <USER_REQUEST> and <context id="main"> carefully.',
      'Tag [PRIORITY] and item[0] stay unescaped, while [docs](./README.md) stays a real link.',
      '',
      '```xml',
      '<raw_code_block>[keep]</raw_code_block>',
      '```',
    ].join('\n')

    const inlineRes = await withWysiwygRuntime(inlinePrompt, { promptSafe: true }, (editor, mount) => ({
      markdown: editor.getMarkdown(),
      htmlAtoms: countHtmlAtoms(mount),
    }))
    assert.equal(inlineRes.htmlAtoms, 0)
    assert.equal(inlineRes.markdown, inlinePrompt)
  })

  test('preserves trailing newline state and supports clean single-line breaks in newline hardBreakStyle', async () => {
    assert.equal(await roundTrip(''), '')
    assert.equal(await roundTrip('hello **world**'), 'hello **world**')
    assert.equal(await roundTrip('hello **world**\n'), 'hello **world**\n')

    const logSnippet = 'ERROR: connection refused\n  at connect (net.ts:12:4)\n  at main (index.ts:3:1)'
    const logOut = await roundTrip(logSnippet, {
      hardBreakStyle: 'newline',
      promptSafe: true,
    })
    assert.equal(logOut, logSnippet)
    assert.equal(logOut.includes('\\'), false)
    assert.equal(logOut.includes('&#x20;'), false)

    // Trailing &#x20; / &#x09; decoding outside fenced/inline code when promptSafe || hardBreakStyle === 'newline'.
    assert.equal(
      postProcessSerializedMarkdown('Ask @alice&#x20;', { hardBreakStyle: 'newline', preserveTrailingNewline: false }),
      'Ask @alice ',
    )
    assert.equal(
      postProcessSerializedMarkdown('Ask @alice &#x20;&#x09;', { promptSafe: true, preserveTrailingNewline: false }),
      'Ask @alice  \t',
    )
    assert.equal(
      postProcessSerializedMarkdown('Keep inline `@alice&#x20;` and literal \\&#x20;', {
        promptSafe: true,
        hardBreakStyle: 'newline',
        preserveTrailingNewline: false,
      }),
      'Keep inline `@alice&#x20;` and literal \\&#x20;',
    )
    assert.equal(
      postProcessSerializedMarkdown('```txt\nAsk @alice&#x20;\n```', {
        promptSafe: true,
        hardBreakStyle: 'newline',
        preserveTrailingNewline: false,
      }),
      '```txt\nAsk @alice&#x20;\n```',
    )
  })

  test('deduplicates concurrent runtime loads, preloads runtime, and extracts highlight.js spans cleanly', async () => {
    let calls = 0
    let failFirst = true
    const realRuntime = await preloadMarkdownEditorRuntime()
    assert.equal(typeof realRuntime.createMarkdownWysiwygEditor, 'function')

    const customLoader = createMarkdownEditorLoader(async () => {
      calls += 1
      if (failFirst) throw new Error('chunk load error')
      return realRuntime as MarkdownEditorRuntime
    })

    await assert.rejects(() => customLoader.load(), /chunk load error/)
    assert.equal(calls, 1)

    failFirst = false
    const [r1, r2] = await Promise.all([customLoader.load(), customLoader.load()])
    assert.ok(r1 === r2)
    assert.equal(calls, 2)

    const tsSpans = extractCodeHighlightSpans(
      'export const count: number = 42 // comment\nconst label = "a & b <c>"',
      'typescript',
    )
    assert.ok(tsSpans.some((s) => s.token === 'keyword' && s.className === 'helmx-md-hljs-keyword'))
    assert.ok(tsSpans.some((s) => s.token === 'number' && s.className === 'helmx-md-hljs-number'))
    assert.ok(tsSpans.some((s) => s.token === 'comment' && s.className === 'helmx-md-hljs-comment'))
    assert.ok(tsSpans.some((s) => s.token === 'string' && s.className === 'helmx-md-hljs-string'))

    // Extended engineering grammars & aliases stay in sync with @helmx/web SyntaxCode
    const dockerSpans = extractCodeHighlightSpans('FROM node:22-alpine\nRUN npm ci', 'docker')
    assert.ok(dockerSpans.some((s) => s.token === 'keyword'))
    const protoSpans = extractCodeHighlightSpans('syntax = "proto3";\nmessage Ping { string id = 1; }', 'proto')
    assert.ok(protoSpans.some((s) => s.token === 'keyword') && protoSpans.some((s) => s.token === 'string'))
    const vueSpans = extractCodeHighlightSpans('<template><div class="box">hi</div></template>', 'vue')
    assert.ok(vueSpans.length > 0)
    const cmakeSpans = extractCodeHighlightSpans('cmake_minimum_required(VERSION 3.20)\nproject(Demo)', 'cmake')
    assert.ok(cmakeSpans.some((s) => s.token === 'keyword'))
    const dartSpans = extractCodeHighlightSpans('final count = 42;\nvoid main() {}', 'dart')
    assert.ok(dartSpans.some((s) => s.token === 'keyword') && dartSpans.some((s) => s.token === 'number'))
    const elixirSpans = extractCodeHighlightSpans('defmodule Demo do\n  def run, do: :ok\nend', 'ex')
    assert.ok(elixirSpans.some((s) => s.token === 'keyword'))
    const gradleSpans = extractCodeHighlightSpans('plugins { id "java" }\nfinal ver = 1', 'gradle')
    assert.ok(gradleSpans.some((s) => s.token === 'string'))
    const nixSpans = extractCodeHighlightSpans('{ pkgs }: let x = 1; in pkgs.hello', 'nix')
    assert.ok(nixSpans.some((s) => s.token === 'keyword'))
    const scalaSpans = extractCodeHighlightSpans('object Main { val n: Int = 7 }', 'scala')
    assert.ok(scalaSpans.some((s) => s.token === 'keyword') && scalaSpans.some((s) => s.token === 'number'))

    // Graceful skip for mermaid, empty, and unknown languages
    assert.deepEqual(extractCodeHighlightSpans('graph TD; A-->B', 'mermaid'), [])
    assert.deepEqual(extractCodeHighlightSpans('plain text', ''), [])
    assert.deepEqual(extractCodeHighlightSpans('custom', 'nonexistent-lang-xyz'), [])
  })
})

describe('MarkdownEditor SSR & DOM interactions', () => {
  test('renders document, field, and composer variants safely via SSR renderToString in en and zh-CN', () => {
    const htmlDocEn = renderToString(
      <MarkdownEditor
        variant="document"
        value="# Doc"
        onChange={() => {}}
        enableTemplateSlotInserter
        footerSlot={<span>Footer hint</span>}
      />,
    )
    assert.ok(htmlDocEn.includes('helmx-md-root--document'))
    assert.ok(htmlDocEn.includes('WYSIWYG'))
    assert.ok(htmlDocEn.includes('Source'))
    assert.ok(htmlDocEn.includes('Insert variable'))
    assert.ok(htmlDocEn.includes('Footer hint'))
    assert.equal(htmlDocEn.includes('<select'), false)
    assert.equal(htmlDocEn.includes('type="search"'), false)

    const htmlFieldZh = renderToString(
      <UiLocaleProvider locale="zh-CN">
        <Field label="系统提示词" error="必填项" required>
          <MarkdownEditor
            variant="field"
            defaultMode="source"
            value="你好 {{目标}}"
            onChange={() => {}}
            enableTemplateSlotInserter
          />
        </Field>
      </UiLocaleProvider>,
    )
    assert.ok(htmlFieldZh.includes('helmx-md-root--field'))
    assert.ok(htmlFieldZh.includes('所见即所得'))
    assert.ok(htmlFieldZh.includes('源码'))
    assert.ok(htmlFieldZh.includes('插入变量'))
    assert.ok(htmlFieldZh.includes('aria-invalid="true"'))
    assert.equal(htmlFieldZh.includes('<select'), false)

    const htmlComposer = renderToString(
      <MarkdownEditor variant="composer" value="" placeholder="Ask anything..." onChange={() => {}} />,
    )
    assert.ok(htmlComposer.includes('helmx-md-root--composer'))
    assert.equal(htmlComposer.includes('helmx-md-toolbar'), false, 'composer hides toolbar by default')
  })

  test('wires FieldContext in field variant, syncs controlled value resets without false onChange, and switches modes', async () => {
    const emitted: string[] = []
    const editorRef = React.createRef<MarkdownEditorHandle>()

    function Harness({ val }: { val: string }) {
      return (
        <Field label="Prompt template" hint="Supports slots" error="Missing required text" required>
          <MarkdownEditor
            ref={editorRef}
            variant="field"
            value={val}
            placeholder="Write prompt..."
            promptSafe
            highlightTemplateSlots
            onChange={(next) => emitted.push(next)}
          />
        </Field>
      )
    }

    const { host, root } = mount(<Harness val="Hello {{dir@directory?}} and {{env:dev|prod}}" />)
    await waitForCondition(
      () => host.querySelector('.helmx-md-prosemirror') !== null,
      'ProseMirror mount',
    )

    // Zero false-dirty emissions on mount/hydration.
    assert.deepEqual(emitted, [])

    const pm = host.querySelector('.helmx-md-prosemirror')!
    const label = host.querySelector('label')!
    assert.ok(label.htmlFor !== '')
    assert.equal(pm.getAttribute('id'), label.htmlFor)
    assert.equal(pm.getAttribute('aria-invalid'), 'true')
    assert.equal(pm.getAttribute('aria-required'), 'true')
    assert.ok((pm.getAttribute('aria-describedby') ?? '').length > 0)

    // Inline template slot pill decorations rendered without custom atom nodes.
    const pills = host.querySelectorAll('.helmx-md-slot-pill')
    assert.equal(pills.length, 2)
    assert.equal(pills[0]?.textContent, '{{dir@directory?}}')
    assert.equal(pills[1]?.textContent, '{{env:dev|prod}}')

    // External controlled value reset (e.g. Composer send -> "") updates ProseMirror without firing onChange.
    await act(async () => {
      root.render(<Harness val="" />)
    })
    assert.deepEqual(emitted, [])
    assert.equal(editorRef.current?.getMarkdown(), '')
    assert.equal(pm.getAttribute('data-empty'), 'true')

    // External prefill updates ProseMirror in-place.
    await act(async () => {
      root.render(<Harness val="Recalled history line" />)
    })
    assert.deepEqual(emitted, [])
    assert.equal(editorRef.current?.getMarkdown(), 'Recalled history line')

    // Regression: user edit -> "" clear -> rollback/recall to exact same text `X` must re-sync ProseMirror!
    act(() => {
      editorRef.current?.setMode('wysiwyg')
    })
    act(() => {
      root.render(<Harness val="" />)
    })
    act(() => {
      editorRef.current?.insertText('Draft X')
    })
    assert.equal(emitted[emitted.length - 1], 'Draft X')
    const emittedBeforeClear = emitted.length
    await act(async () => {
      root.render(<Harness val="Draft X" />)
    })
    await act(async () => {
      root.render(<Harness val="" />)
    })
    assert.equal(editorRef.current?.getMarkdown(), '')
    assert.equal(pm.textContent?.trim(), '')
    await act(async () => {
      root.render(<Harness val="Draft X" />)
    })
    assert.equal(emitted.length, emittedBeforeClear, 'rollback/recall must not emit false user onChange')
    assert.equal(editorRef.current?.getMarkdown(), 'Draft X')
    assert.ok(pm.textContent?.includes('Draft X'), 'ProseMirror DOM must restore rolled-back text Draft X')

    // Mode switch to Source and back preserves content.
    act(() => {
      editorRef.current?.setMode('source')
    })
    const ta = host.querySelector<HTMLTextAreaElement>('textarea.helmx-md-source-textarea')
    assert.ok(ta !== null)
    assert.equal(ta.value, 'Draft X')
    assert.equal(ta.getAttribute('id'), label.htmlFor)
  })

  test('promptSafe prefills keep trailing spaces through both setMarkdown and applyMarkdownEdit', async () => {
    const editorRef = React.createRef<MarkdownEditorHandle>()
    const loader = createMarkdownEditorLoader(() => preloadMarkdownEditorRuntime())
    let setDraft: ((next: string) => void) | null = null

    function PrefillHarness() {
      const [val, setVal] = React.useState('')
      setDraft = setVal
      return (
        <MarkdownEditor
          ref={editorRef}
          variant="composer"
          value={val}
          promptSafe
          hardBreakStyle="newline"
          onChange={setVal}
          loader={loader}
        />
      )
    }

    const { host } = mount(<PrefillHarness />)
    await waitForCondition(
      () => host.querySelector('.helmx-md-prosemirror') !== null && editorRef.current !== null,
      'WYSIWYG composer editor ready',
    )

    // Controlled prefill (`setMarkdown`): CommonMark trims paragraph trailing spaces; prompt-safe parsing restores them.
    await act(async () => {
      setDraft!('/grep ')
    })
    assert.equal(editorRef.current?.getMarkdown(), '/grep ')
    assert.ok(host.querySelector('.helmx-md-prosemirror')?.textContent?.endsWith('/grep '))

    // Imperative edit (`applyMarkdownEdit`) shares the same parse step: slot restored + trailing space kept.
    await act(async () => {
      editorRef.current!.applyMarkdownEdit('Deploy {{dir@directory?}} ')
      await Promise.resolve()
    })
    assert.equal(editorRef.current?.getMarkdown(), 'Deploy {{dir@directory?}} ')

    // Restoration only applies to an open last paragraph: input ending with a newline is parsed as-is.
    await act(async () => {
      editorRef.current!.applyMarkdownEdit('Line one  \n')
    })
    assert.equal(editorRef.current?.getMarkdown(), 'Line one\n')
  })

  test('composer variant intercepts plain Enter outside structured blocks, allows Enter inside lists, and Shift+Enter inserts clean newline', async () => {
    const state = { draft: '' }
    const readDraft = (): string => state.draft
    let submitCount = 0
    const seenContexts: MarkdownEditorKeyContext[] = []
    const editorRef = React.createRef<MarkdownEditorHandle>()

    function ComposerHarness() {
      const [val, setVal] = React.useState('')
      state.draft = val
      return (
        <MarkdownEditor
          ref={editorRef}
          variant="composer"
          value={val}
          onChange={setVal}
          promptSafe
          onEditorKeyDown={(event, ctx) => {
            seenContexts.push(ctx)
            if (event.key === 'Enter' && !event.shiftKey && !ctx.inStructuredBlock) {
              event.preventDefault()
              submitCount += 1
              return true
            }
            return false
          }}
        />
      )
    }

    const { host } = mount(<ComposerHarness />)
    await waitForCondition(() => host.querySelector('.helmx-md-prosemirror') !== null, 'composer mount')

    act(() => {
      editorRef.current?.insertText('First line')
    })
    assert.equal(readDraft(), 'First line')

    const pm = host.querySelector<HTMLElement>('.helmx-md-prosemirror')!

    // Plain Enter in normal paragraph triggers submit and does NOT insert newline.
    act(() => {
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.equal(submitCount, 1)
    assert.equal(readDraft(), 'First line')

    // Shift+Enter inserts a clean `\n` hard break without trailing `\` pollution!
    act(() => {
      pm.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }),
      )
    })
    act(() => {
      editorRef.current?.insertText('Second line')
    })
    assert.equal(readDraft(), 'First line\nSecond line')
    assert.equal(readDraft().includes('\\'), false)

    // ReplaceBeforeCursor for `/slash` or `@mention` triggers:
    act(() => {
      editorRef.current?.insertText(' /plan')
    })
    assert.equal(readDraft(), 'First line\nSecond line /plan')
    assert.equal(editorRef.current?.getCursorContext().textBeforeCursor, 'First line\nSecond line /plan')

    act(() => {
      editorRef.current?.replaceBeforeCursor(5, 'expanded-command')
    })
    assert.equal(readDraft(), 'First line\nSecond line expanded-command')

    // Regression: completion replacement ending with a trailing space (`@alice `) must NOT leak `&#x20;`.
    act(() => {
      editorRef.current?.insertText(' @al')
    })
    act(() => {
      editorRef.current?.replaceBeforeCursor(3, '@alice ')
    })
    assert.equal(readDraft(), 'First line\nSecond line expanded-command @alice ')
    assert.equal(readDraft().includes('&#x20;'), false)

    // Multi-line plain-text paste in composer mode preserves single-line breaks without `\n\n` splitting.
    act(() => {
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
        clipboardData: {
          files: File[]
          items: DataTransferItem[]
          getData: (mime: string) => string
        }
      }
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: {
          files: [],
          items: [],
          getData: (mime: string) =>
            mime === 'text/plain' ? '\nlog line A\n  log line B' : '',
        },
      })
      pm.dispatchEvent(pasteEvent)
    })
    assert.equal(
      readDraft(),
      'First line\nSecond line expanded-command @alice \nlog line A\n  log line B',
    )

    // Inside a bullet list (`inStructuredBlock === true`), plain Enter is NOT intercepted as submit.
    const { host: listHost } = mount(
      <MarkdownEditor
        ref={editorRef}
        variant="composer"
        value={'- item one'}
        onChange={(next) => {
          state.draft = next
        }}
        onEditorKeyDown={(event, ctx) => {
          if (event.key === 'Enter' && !event.shiftKey && !ctx.inStructuredBlock) {
            event.preventDefault()
            submitCount += 1
            return true
          }
          return false
        }}
      />,
    )
    await waitForCondition(() => listHost.querySelector('.helmx-md-prosemirror') !== null, 'list composer mount')
    act(() => {
      editorRef.current?.focus('end')
    })
    assert.equal(editorRef.current?.getCursorContext().inStructuredBlock, true)
    const listPm = listHost.querySelector<HTMLElement>('.helmx-md-prosemirror')!
    act(() => {
      listPm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.equal(submitCount, 1, 'Enter inside bullet list must not trigger composer submit')
  })

  test('enableTemplateSlotInserter supports {{ quick-pick and toolbar builder in both WYSIWYG and Source modes', async () => {
    let currentValue = ''
    const editorRef = React.createRef<MarkdownEditorHandle>()

    function SlotHarness() {
      const [val, setVal] = React.useState('')
      currentValue = val
      return (
        <MarkdownEditor
          ref={editorRef}
          variant="field"
          value={val}
          onChange={setVal}
          enableTemplateSlotInserter
          highlightTemplateSlots
        />
      )
    }

    const { host } = mount(<SlotHarness />)
    await waitForCondition(() => host.querySelector('.helmx-md-prosemirror') !== null, 'slot editor mount')

    // 1. Typing `{{` in WYSIWYG mode opens quick-pick; ArrowDown + Enter inserts preset token.
    act(() => {
      editorRef.current?.insertText('Deploy {{')
    })
    await waitForCondition(() => host.querySelector('.helmx-md-quickpick') !== null, 'quickpick open in WYSIWYG')

    const pm = host.querySelector<HTMLElement>('.helmx-md-prosemirror')!
    // Index 0 = Required {{input}}, ArrowDown x4 -> Directory {{dir@directory}}
    for (let i = 0; i < 4; i += 1) {
      act(() => {
        pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      })
    }
    act(() => {
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })

    assert.equal(currentValue, 'Deploy {{dir@directory}}')
    assert.ok(host.querySelector('.helmx-md-quickpick') === null, 'quickpick closes after selection')

    // 2. Switch to Source mode: toolbar "Insert variable" builder + `{{` quick-pick work identically!
    act(() => {
      editorRef.current?.setMode('source')
    })
    const triggerBtn = host.querySelector<HTMLButtonElement>('.helmx-md-slot-trigger')
    assert.ok(triggerBtn !== null, 'Insert variable button rendered in Source mode toolbar')

    act(() => {
      triggerBtn.click()
    })
    await waitForCondition(() => host.querySelector('.helmx-md-slot-popover') !== null, 'slot builder popover open')

    const nameInput = host.querySelector<HTMLInputElement>('.helmx-md-slot-popover input')
    assert.ok(nameInput !== null)
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(nameInput, 'branch_name')
      nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await waitForCondition(
      () => host.querySelector('.helmx-md-slot-preview')?.textContent === '{{branch_name}}',
      'slot live preview update',
    )

    act(() => {
      nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => currentValue.includes('{{branch_name}}'), 'builder inserts token in Source mode')
  })

  test('code_block NodeView renders StandardCodeBlock header (language picker, wrap, copy) and live highlight.js decorations', async () => {
    let latestMd = '```ts\nexport const answer: number = 42\n```'
    const editorRef = React.createRef<MarkdownEditorHandle>()

    function CodeHarness() {
      const [val, setVal] = React.useState(latestMd)
      latestMd = val
      return <MarkdownEditor ref={editorRef} variant="document" value={val} onChange={setVal} />
    }

    const { host } = mount(<CodeHarness />)
    await waitForCondition(() => host.querySelector('.helmx-md-codeblock') !== null, 'code_block NodeView mount')

    const langBtn = host.querySelector<HTMLButtonElement>('.helmx-md-codeblock-lang-btn')!
    const wrapBtn = host.querySelector<HTMLButtonElement>('.helmx-md-codeblock-wrap-btn')!
    const copyBtn = host.querySelector<HTMLButtonElement>('.helmx-md-codeblock-copy-btn')!
    const preEl = host.querySelector<HTMLElement>('.helmx-md-codeblock-pre')!

    assert.equal(langBtn.textContent, 'ts')
    assert.equal(wrapBtn.getAttribute('aria-pressed'), 'false')

    // Live syntax highlight decorations present inside ProseMirror codeDOM
    assert.ok(host.querySelector('.helmx-md-hljs-keyword') !== null, 'expected keyword highlight span')
    assert.ok(host.querySelector('.helmx-md-hljs-number') !== null, 'expected number highlight span')

    // Toggle line wrap
    act(() => {
      wrapBtn.click()
    })
    assert.equal(wrapBtn.getAttribute('aria-pressed'), 'true')
    assert.ok(preEl.classList.contains('helmx-md-codeblock-pre--wrap'))

    // Click copy button
    await act(async () => {
      copyBtn.click()
      await Promise.resolve()
    })
    await waitForCondition(() => copyBtn.getAttribute('data-copied') === 'true', 'copy confirmation')

    // Open searchable CodeLanguagePicker popover and select custom or built-in language
    act(() => {
      langBtn.click()
    })
    await waitForCondition(() => host.querySelector('.helmx-md-lang-popover') !== null, 'language picker open')

    const searchInput = host.querySelector<HTMLInputElement>('.helmx-md-lang-popover input')!
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(searchInput, 'python')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })

    await waitForCondition(() => langBtn.textContent === 'python', 'language label updated to python')
    assert.equal(latestMd, '```python\nexport const answer: number = 42\n```')
    assert.equal(editorRef.current?.getActiveState().codeBlock, true)
    assert.equal(editorRef.current?.getActiveState().codeBlockLanguage, 'python')

    // Custom language identifier via setCodeBlockLanguage (`dockerfile`)
    act(() => {
      editorRef.current?.setCodeBlockLanguage(undefined, 'dockerfile')
    })
    assert.equal(langBtn.textContent, 'dockerfile')
    assert.equal(latestMd, '```dockerfile\nexport const answer: number = 42\n```')
  })

  test('MarkdownEditorHostProvider renders 2-state embedded preview for mermaid blocks and decorates GitHub Alerts', async () => {
    const initialDoc = [
      'Intro paragraph.',
      '',
      '> [!WARNING]',
      '> Watch out for cycles.',
      '',
      '```mermaid',
      'graph TD',
      '  A --> B',
      '```',
    ].join('\n')

    const editorRef = React.createRef<MarkdownEditorHandle>()

    function HostPreviewHarness() {
      const [val, setVal] = React.useState(initialDoc)
      return (
        <MarkdownEditorHostProvider
          hasCodeBlockPreview={(lang) => lang === 'mermaid'}
          renderCodeBlockPreview={({ language, code }) => (
            <div className="test-mermaid-diagram" data-lang={language}>
              {`DIAGRAM:${code}`}
            </div>
          )}
        >
          <MarkdownEditor ref={editorRef} variant="document" value={val} onChange={setVal} />
        </MarkdownEditorHostProvider>
      )
    }

    const { host } = mount(<HostPreviewHarness />)
    await waitForCondition(
      () => host.querySelector('.test-mermaid-diagram') !== null,
      'portalled mermaid preview mount',
    )

    // 1. GitHub Alert blockquote receives node decoration classes.
    const alertBlockquote = host.querySelector('blockquote.helmx-md-alert--warning')
    assert.ok(alertBlockquote !== null, 'expected blockquote.helmx-md-alert--warning')
    assert.equal(alertBlockquote.getAttribute('data-alert-type'), 'warning')

    // 2. Non-empty mermaid block starts in Preview state (pre visually collapsed, NOT unmounted or display:none).
    const preEl = host.querySelector<HTMLElement>('.helmx-md-codeblock-pre')!
    const codeEl = host.querySelector<HTMLElement>('.helmx-md-codeblock-code')!
    const modeBtn = host.querySelector<HTMLButtonElement>('.helmx-md-codeblock-mode-btn')!
    const diagram = host.querySelector<HTMLElement>('.test-mermaid-diagram')!

    assert.ok(codeEl.isConnected, 'contentDOM <code> must remain mounted in Preview state')
    assert.ok(preEl.classList.contains('helmx-md-codeblock-pre--collapsed'))
    assert.equal(modeBtn.textContent, 'Code')
    assert.equal(diagram.textContent, 'DIAGRAM:graph TD\n  A --> B')

    // 3. Clicking `Code` expands into stacked Edit + live Preview state.
    act(() => {
      modeBtn.click()
    })
    assert.equal(preEl.classList.contains('helmx-md-codeblock-pre--collapsed'), false)
    assert.equal(modeBtn.textContent, 'Preview')
    assert.ok(host.querySelector('.helmx-md-code-preview--split') !== null)

    // 4. Clicking `Preview` moves selection outside the block and collapses back to Preview state.
    act(() => {
      modeBtn.click()
    })
    assert.ok(preEl.classList.contains('helmx-md-codeblock-pre--collapsed'))
    assert.equal(modeBtn.textContent, 'Code')

    // 5. Moving ProseMirror selection to the end (inside the trailing mermaid block) auto-expands to Edit state!
    act(() => {
      editorRef.current?.focus('end')
    })
    await waitForCondition(
      () => !preEl.classList.contains('helmx-md-codeblock-pre--collapsed'),
      'auto-expand on selection entering mermaid block',
    )
    assert.equal(modeBtn.textContent, 'Preview')
  })

  test('destroys mount cleanly on <Activity mode="hidden"> / post-mount abort and flushes deferred focus after loading clears', async () => {
    const styleEl = document.createElement('style')
    styleEl.textContent = '.helmx-md-host--hidden { display: none; }'
    document.head.appendChild(styleEl)

    const editorRef = React.createRef<MarkdownEditorHandle>()
    let setVisibleFn!: (visible: boolean) => void

    function ActivityHarness() {
      const [visible, setVisible] = React.useState(true)
      const [val, setVal] = React.useState('Activity test')
      setVisibleFn = setVisible
      return (
        <React.Activity mode={visible ? 'visible' : 'hidden'}>
          <MarkdownEditor ref={editorRef} variant="composer" value={val} onChange={setVal} />
        </React.Activity>
      )
    }

    try {
      const { host } = mount(<ActivityHarness />)
      // Request focus immediately while async Milkdown chunk is still mounting & .helmx-md-host--hidden is display:none.
      editorRef.current?.focus('end')

      await waitForCondition(
        () =>
          host.querySelector('.helmx-md-prosemirror') !== null &&
          host.querySelector('.helmx-md-host--hidden') === null,
        'initial mount and loading clear',
      )
      await waitForCondition(
        () => document.activeElement === host.querySelector('.helmx-md-prosemirror'),
        'deferred focus lands after .helmx-md-host--hidden clears',
      )
      assert.equal(host.querySelectorAll('.helmx-md-mount').length, 1)

      // Hide under <Activity mode="hidden"> -> teardown removes .helmx-md-mount cleanly (no zombie DOM leak).
      act(() => {
        setVisibleFn(false)
      })
      await waitForCondition(
        () => host.querySelectorAll('.helmx-md-mount').length === 0,
        '<Activity mode="hidden"> cleans up mount element',
      )

      // Wake back to visible -> request deferred focus again -> exactly 1 mount and focus lands cleanly!
      act(() => {
        setVisibleFn(true)
      })
      editorRef.current?.focus('end')
      await waitForCondition(
        () =>
          host.querySelectorAll('.helmx-md-mount').length === 1 &&
          document.activeElement === host.querySelector('.helmx-md-prosemirror'),
        'wake from <Activity> creates single mount and applies deferred focus',
      )
      assert.equal(host.querySelectorAll('.helmx-md-mount').length, 1)
    } finally {
      styleEl.remove()
    }
  })

  test('KeepAliveBoundary preserves live Milkdown instance and Undo history across hide -> show and destroys deterministically when boundary unmounts while hidden', async () => {
    const realRuntime = await preloadMarkdownEditorRuntime()
    let createCalls = 0
    let destroyCalls = 0
    const instrumentedLoader = createMarkdownEditorLoader(async () => ({
      ...realRuntime,
      createMarkdownWysiwygEditor: async (opts) => {
        createCalls += 1
        const inst = await realRuntime.createMarkdownWysiwygEditor(opts)
        return {
          ...inst,
          destroy: () => {
            destroyCalls += 1
            inst.destroy()
          },
        }
      },
    }))

    const editorRef = React.createRef<MarkdownEditorHandle>()
    let latestMd = 'Original paragraph'
    let setActiveFn!: (active: boolean) => void
    let setMountedFn!: (mounted: boolean) => void

    function KeepAliveEditorHarness() {
      const [active, setActive] = React.useState(true)
      const [mounted, setMounted] = React.useState(true)
      const [val, setVal] = React.useState(latestMd)
      latestMd = val
      setActiveFn = setActive
      setMountedFn = setMounted
      if (!mounted) return null
      return (
        <KeepAliveBoundary active={active}>
          <MarkdownEditor
            ref={editorRef}
            variant="document"
            value={val}
            onChange={(next) => {
              latestMd = next
              setVal(next)
            }}
            loader={instrumentedLoader}
          />
        </KeepAliveBoundary>
      )
    }

    const { host } = mount(<KeepAliveEditorHarness />)
    await waitForCondition(
      () => host.querySelector('.helmx-md-prosemirror') !== null && editorRef.current !== null,
      'initial Milkdown mount inside KeepAliveBoundary',
    )
    assert.equal(createCalls, 1)
    assert.equal(destroyCalls, 0)

    const initialPm = host.querySelector<HTMLElement>('.helmx-md-prosemirror')!
    await act(async () => {
      editorRef.current!.applyMarkdownEdit('Edited before hiding')
      await Promise.resolve()
    })
    assert.equal(latestMd, 'Edited before hiding')

    // Hide via <KeepAliveBoundary active={false}>: live Milkdown instance stays intact!
    act(() => {
      setActiveFn(false)
    })
    assert.equal(destroyCalls, 0)
    assert.equal(host.querySelectorAll('.helmx-md-mount').length, 1)
    assert.ok(initialPm.isConnected)

    // Wake back to visible: exact same ProseMirror DOM & Undo history preserved without recreating!
    act(() => {
      setActiveFn(true)
    })
    const wokenPm = host.querySelector<HTMLElement>('.helmx-md-prosemirror')
    assert.ok(wokenPm === initialPm, 'KeepAliveBoundary must reuse the exact same ProseMirror DOM across hide -> show')
    assert.equal(createCalls, 1)
    assert.equal(destroyCalls, 0)

    const undoBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Undo"]')
    assert.ok(undoBtn !== null)
    await act(async () => {
      undoBtn.click()
      await Promise.resolve()
    })
    assert.equal(latestMd, 'Original paragraph', 'ProseMirror Undo history must survive KeepAliveBoundary hide -> show')

    // Hide again, then unmount the boundary itself (tab close / LRU eviction) -> deterministic teardown!
    act(() => {
      setActiveFn(false)
    })
    assert.equal(destroyCalls, 0)

    act(() => {
      setMountedFn(false)
    })
    assert.equal(destroyCalls, 1)
    assert.equal(host.querySelectorAll('.helmx-md-mount').length, 0)
  })

  test('switching mode to source while visible inside KeepAliveBoundary destroys Milkdown immediately and unregisters cleanly', async () => {
    const realRuntime = await preloadMarkdownEditorRuntime()
    let createCalls = 0
    let destroyCalls = 0
    const instrumentedLoader = createMarkdownEditorLoader(async () => ({
      ...realRuntime,
      createMarkdownWysiwygEditor: async (opts) => {
        createCalls += 1
        const inst = await realRuntime.createMarkdownWysiwygEditor(opts)
        return {
          ...inst,
          destroy: () => {
            destroyCalls += 1
            inst.destroy()
          },
        }
      },
    }))

    const editorRef = React.createRef<MarkdownEditorHandle>()
    let setActiveFn!: (active: boolean) => void
    let setMountedFn!: (mounted: boolean) => void

    function ModeSwitchHarness() {
      const [active, setActive] = React.useState(true)
      const [mounted, setMounted] = React.useState(true)
      const [val, setVal] = React.useState('Source switch content')
      setActiveFn = setActive
      setMountedFn = setMounted
      if (!mounted) return null
      return (
        <KeepAliveBoundary active={active}>
          <MarkdownEditor
            ref={editorRef}
            variant="document"
            value={val}
            onChange={setVal}
            loader={instrumentedLoader}
          />
        </KeepAliveBoundary>
      )
    }

    const { host } = mount(<ModeSwitchHarness />)
    await waitForCondition(
      () => host.querySelector('.helmx-md-prosemirror') !== null && editorRef.current !== null,
      'WYSIWYG mount before switching to source',
    )
    assert.equal(createCalls, 1)
    assert.equal(destroyCalls, 0)

    // Switch to source while visible -> Milkdown destroyed immediately & unregistered from boundary.
    act(() => {
      editorRef.current!.setMode('source')
    })
    assert.equal(destroyCalls, 1)
    assert.equal(host.querySelectorAll('.helmx-md-mount').length, 0)
    const ta = host.querySelector<HTMLTextAreaElement>('textarea.helmx-md-source-textarea')
    assert.ok(ta !== null)
    assert.equal(ta.value, 'Source switch content')

    // Hiding and unmounting the boundary afterwards must not double-destroy.
    act(() => {
      setActiveFn(false)
    })
    act(() => {
      setMountedFn(false)
    })
    assert.equal(destroyCalls, 1)
  })

  test('pins Insert variable trigger outside scrollable toolbar controls and prevents QuickPick modifier hijack or mid-slot open', async () => {
    // 1. Pure trigger helper distinguishes unclosed `{{` from closed `{{...}}` slots.
    assert.equal(hasTrailingDoubleBraceTrigger('Deploy {{', ''), true)
    assert.equal(hasTrailingDoubleBraceTrigger('Deploy {{', '\nnext'), true)
    assert.equal(hasTrailingDoubleBraceTrigger('Deploy {{', ' and {{other}}'), true)
    assert.equal(hasTrailingDoubleBraceTrigger('Mode {{', 'mode:fast|deep}}'), false)
    assert.equal(hasTrailingDoubleBraceTrigger('Mode {{', 'mode:fast|deep}} and {{other}}'), false)
    assert.equal(hasTrailingDoubleBraceTrigger('Mode {{', '}}'), false)
    assert.equal(hasTrailingDoubleBraceTrigger('${{', ''), false)
    assert.equal(hasTrailingDoubleBraceTrigger('{{{', ''), false)

    let currentValue = 'Mode {{mode:fast|deep}}'
    const editorRef = React.createRef<MarkdownEditorHandle>()
    const forwardedModifierKeys: string[] = []

    function RegressionHarness() {
      const [val, setVal] = React.useState(currentValue)
      currentValue = val
      return (
        <MarkdownEditor
          ref={editorRef}
          variant="field"
          value={val}
          onChange={setVal}
          enableTemplateSlotInserter
          highlightTemplateSlots
          onEditorKeyDown={(e) => {
            if (e.ctrlKey || e.metaKey || e.shiftKey) {
              forwardedModifierKeys.push(`${e.ctrlKey ? 'Ctrl+' : ''}${e.metaKey ? 'Meta+' : ''}${e.shiftKey ? 'Shift+' : ''}${e.key}`)
            }
          }}
        />
      )
    }

    const { host } = mount(<RegressionHarness />)
    await waitForCondition(() => host.querySelector('.helmx-md-prosemirror') !== null, 'regression editor mount')

    // 2. Insert variable trigger lives in `.helmx-md-toolbar-actions`, outside `.helmx-md-toolbar-controls`
    // and directly before `.helmx-md-toolbar-mode` in WYSIWYG mode.
    const toolbar = host.querySelector('.helmx-md-toolbar')
    const controls = host.querySelector('.helmx-md-toolbar-controls')
    const actions = host.querySelector('.helmx-md-toolbar-actions')
    const modeWrap = host.querySelector('.helmx-md-toolbar-mode')
    const slotTrigger = host.querySelector<HTMLButtonElement>('.helmx-md-slot-trigger')
    assert.ok(toolbar !== null && controls !== null && actions !== null && modeWrap !== null && slotTrigger !== null)
    assert.ok(controls.contains(slotTrigger) === false, 'slot trigger must not sit inside horizontal-scrolling controls')
    assert.ok(actions.contains(slotTrigger), 'slot trigger must live in pinned .helmx-md-toolbar-actions')
    assert.ok(actions.nextElementSibling === modeWrap, 'actions slot precedes .helmx-md-toolbar-mode')

    // 3. In Source mode: toolbar keeps pinned `.helmx-md-toolbar-actions`; clicking mid-slot inside
    // `{{mode:fast|deep}}` or at an existing unclosed `{{` does NOT open QuickPick.
    act(() => {
      editorRef.current?.setMode('source')
    })
    const ta = host.querySelector<HTMLTextAreaElement>('.helmx-md-source-textarea')!
    const sourceActions = host.querySelector('.helmx-md-toolbar-actions')
    const sourceTrigger = host.querySelector<HTMLButtonElement>('.helmx-md-slot-trigger')
    assert.ok(sourceActions !== null && sourceTrigger !== null && sourceActions.contains(sourceTrigger))

    act(() => {
      ta.focus()
      ta.setSelectionRange(7, 7) // Right after `{{` inside `Mode {{mode:fast|deep}}`
      ta.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      ta.dispatchEvent(new Event('select', { bubbles: true }))
    })
    assert.ok(host.querySelector('.helmx-md-quickpick') === null, 'clicking inside closed slot must not open QuickPick')

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      setter?.call(ta, 'Saved {{')
      ta.setSelectionRange(8, 8)
      ta.dispatchEvent(new Event('click', { bubbles: true }))
      ta.dispatchEvent(new Event('select', { bubbles: true }))
    })
    assert.ok(host.querySelector('.helmx-md-quickpick') === null, 'clicking after unclosed {{ without typing must not open QuickPick')

    // 4. Typing `{{` opens QuickPick, while Ctrl+End / Meta+Enter / Shift+ArrowDown pass through unhijacked.
    act(() => {
      editorRef.current?.setMode('wysiwyg')
    })
    await waitForCondition(() => host.querySelector('.helmx-md-prosemirror') !== null, 're-mount wysiwyg')

    act(() => {
      editorRef.current?.focus('end')
      editorRef.current?.insertText(' {{')
    })
    await waitForCondition(() => host.querySelector('.helmx-md-quickpick') !== null, 'typing {{ opens QuickPick')

    const pm = host.querySelector<HTMLElement>('.helmx-md-prosemirror')!
    act(() => {
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', ctrlKey: true, bubbles: true, cancelable: true }))
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }))
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true, cancelable: true }))
    })
    assert.deepEqual(forwardedModifierKeys, ['Ctrl+End', 'Meta+Enter', 'Shift+ArrowDown'])
    assert.ok(host.querySelector('.helmx-md-slot-popover') === null, 'Ctrl+End + Enter must not hijack into custom slot builder')
    assert.ok(currentValue.endsWith(' {{'), 'modifier shortcuts must not strip trailing {{')

    // Plain Enter still confirms active item (Required {{input}}) when QuickPick is open.
    act(() => {
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.equal(currentValue, 'Mode {{mode:fast|deep}} {{input}}')
    assert.ok(host.querySelector('.helmx-md-quickpick') === null)
  })

  test('clicking host padding focuses WYSIWYG editor and clicking surface while loading flushes deferred focus + onReady once visible', async () => {
    let resolveLoader!: (runtime: MarkdownEditorRuntime) => void
    const deferredLoader = createMarkdownEditorLoader(
      () =>
        new Promise<MarkdownEditorRuntime>((resolve) => {
          resolveLoader = resolve
        }),
    )

    let readyCalls = 0
    let readyWhileHidden = false
    let latestValue = 'Initial text'
    const editorRef = React.createRef<MarkdownEditorHandle>()

    function FocusSurfaceHarness() {
      const [val, setVal] = React.useState(latestValue)
      latestValue = val
      return (
        <MarkdownEditor
          ref={editorRef}
          variant="composer"
          promptSafe
          toolbarVisible={false}
          value={val}
          onChange={setVal}
          loader={deferredLoader}
          onReady={() => {
            readyCalls += 1
            const pm = document.querySelector<HTMLElement>('.helmx-md-prosemirror')
            if (pm === null || pm.closest('.helmx-md-host--hidden') !== null) {
              readyWhileHidden = true
            }
          }}
        />
      )
    }

    const { host } = mount(<FocusSurfaceHarness />)
    const surface = host.querySelector<HTMLElement>('.helmx-md-surface')!
    const hostEl = host.querySelector<HTMLElement>('.helmx-md-host')!
    assert.ok(surface !== null && hostEl !== null)
    assert.ok(hostEl.classList.contains('helmx-md-host--hidden'), 'host starts hidden while async runtime loads')
    assert.equal(readyCalls, 0, 'onReady must not fire before Milkdown finishes loading')

    // Click loading surface while runtime is still pending -> queues deferred focus('end').
    const loadingBox = host.querySelector<HTMLElement>('.helmx-md-loading')!
    act(() => {
      loadingBox.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    const realRuntime = await preloadMarkdownEditorRuntime()
    await act(async () => {
      resolveLoader(realRuntime)
      await Promise.resolve()
    })
    await waitForCondition(
      () => readyCalls === 1 && host.querySelector('.helmx-md-prosemirror') !== null,
      'deferred loader resolves and invokes onReady',
    )

    const pm = host.querySelector<HTMLElement>('.helmx-md-prosemirror')!
    assert.equal(readyWhileHidden, false, 'onReady fires only after .helmx-md-host--hidden is removed')
    assert.ok(hostEl.classList.contains('helmx-md-host--hidden') === false)
    assert.ok(document.activeElement === pm, 'clicking loading surface focuses ProseMirror once ready')

    // Blur, then click .helmx-md-host padding (outside .helmx-md-prosemirror) -> re-focuses ProseMirror.
    pm.blur()
    assert.ok(document.activeElement !== pm)
    act(() => {
      hostEl.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    assert.ok(document.activeElement === pm, 'clicking .helmx-md-host padding focuses ProseMirror')
  })

  test('applyMarkdownEdit pushes onto WYSIWYG undo stack, keeps near cursor position, and preserves Source selection', async () => {
    const editorRef = React.createRef<MarkdownEditorHandle>()
    let latestValue = 'Intro\n\n[img](../assets/a.png)\n\nOutro paragraph'
    const loader = createMarkdownEditorLoader(() => preloadMarkdownEditorRuntime())

    function ApplyEditHarness() {
      const [val, setVal] = React.useState(latestValue)
      latestValue = val
      return (
        <MarkdownEditor
          ref={editorRef}
          variant="document"
          value={val}
          onChange={(next) => {
            latestValue = next
            setVal(next)
          }}
          loader={loader}
        />
      )
    }

    const { host } = mount(<ApplyEditHarness />)
    await waitForCondition(
      () => host.querySelector('.helmx-md-prosemirror') !== null && editorRef.current !== null,
      'WYSIWYG document editor ready',
    )

    // Place caret at start before applying imperative edit
    act(() => {
      editorRef.current!.focus('start')
    })
    const beforeCursor = editorRef.current!.getCursorContext()
    assert.equal(beforeCursor.isAtDocStart, true)

    await act(async () => {
      editorRef.current!.applyMarkdownEdit('Intro\n\nOutro paragraph')
      await Promise.resolve()
    })
    assert.equal(latestValue, 'Intro\n\nOutro paragraph')
    assert.equal(
      editorRef.current!.getCursorContext().isAtDocEnd,
      false,
      'applyMarkdownEdit preserves near cursor instead of jumping unconditionally to doc end',
    )

    // Toolbar Undo button reverts the edit pushed by applyMarkdownEdit
    const undoBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Undo"]')
    assert.ok(undoBtn !== null)
    await act(async () => {
      undoBtn.click()
      await Promise.resolve()
    })
    assert.ok(latestValue.includes('[img](../assets/a.png)'), 'Undo must restore content removed by applyMarkdownEdit')

    // Switch to Source mode and test applyMarkdownEdit updating Source textarea value cleanly
    const sourceTab = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'Source')!
    await act(async () => {
      sourceTab.click()
    })
    const ta = host.querySelector<HTMLTextAreaElement>('textarea.helmx-md-source-textarea')!
    ta.setSelectionRange(5, 5)
    await act(async () => {
      editorRef.current!.applyMarkdownEdit('Intro\n\nOutro paragraph')
    })
    assert.equal(latestValue, 'Intro\n\nOutro paragraph')
    assert.equal(ta.value, 'Intro\n\nOutro paragraph')
  })

  test('table NodeView wraps GFM tables in .helmx-md-table-wrap > table > tbody and preserves round-trip editing', async () => {
    const initialTableMd = [
      '| Col A | Col B | Col C | Col D |',
      '| --- | --- | --- | --- |',
      '| Alpha | Beta | Gamma | Delta |',
    ].join('\n')
    let latestMd = initialTableMd
    const editorRef = React.createRef<MarkdownEditorHandle>()

    function TableHarness() {
      const [val, setVal] = React.useState(initialTableMd)
      latestMd = val
      return <MarkdownEditor ref={editorRef} variant="document" value={val} onChange={setVal} />
    }

    const { host } = mount(<TableHarness />)
    await waitForCondition(
      () => host.querySelector('.helmx-md-prosemirror .helmx-md-table-wrap') !== null,
      'table NodeView wrapper mount',
    )

    const wrap = host.querySelector<HTMLElement>('.helmx-md-prosemirror .helmx-md-table-wrap')
    const table = wrap?.querySelector('table') ?? null
    const tbody = table?.querySelector('tbody') ?? null
    assert.ok(wrap !== null && table !== null && tbody !== null)
    assert.ok(table.parentElement === wrap, '<table> must be direct child of .helmx-md-table-wrap')
    assert.equal(tbody.querySelectorAll('th').length, 4)
    assert.equal(tbody.querySelectorAll('td').length, 4)
    assert.equal(tbody.querySelector('td')?.textContent?.trim(), 'Alpha')

    // Imperative edit through applyMarkdownEdit updates table rows cleanly while keeping wrapper intact.
    const updatedTableMd = `${initialTableMd}\n| One | Two | Three | Four |`
    await act(async () => {
      editorRef.current?.applyMarkdownEdit(updatedTableMd)
      await Promise.resolve()
    })
    assert.equal(host.querySelectorAll('.helmx-md-table-wrap tbody td').length, 8)
    assert.ok(latestMd.includes('Four'))
  })

  test('document WYSIWYG paste renders pasted Markdown (blocks, inline, VS Code wrapper HTML), keeps code blocks literal, turns pasted URL on selection into link, and supports insertImage/insertLink', async () => {
    // Pure detector sanity checks
    assert.equal(looksLikeMarkdownText('Just plain text without markdown'), false)
    assert.equal(looksLikeMarkdownText('## Section\n\n- item 1\n- **item 2**'), true)
    assert.equal(looksLikeMarkdownText('See [Helmx](https://helmx.dev) and `code`'), true)
    assert.equal(looksLikeMarkdownText('| A | B |\n| --- | --- |\n| 1 | 2 |'), true)
    assert.equal(hasSemanticRichHtml('<div style="color:red"><span>## Title</span></div>'), false)
    assert.equal(hasSemanticRichHtml('<p><strong>Bold</strong></p>'), true)
    assert.equal(isSingleHttpUrl('https://helmx.dev/docs'), true)
    assert.equal(isSingleHttpUrl('not a url'), false)

    let latestMd = ''
    const editorRef = React.createRef<MarkdownEditorHandle>()

    function PasteHarness() {
      const [val, setVal] = React.useState('')
      latestMd = val
      return <MarkdownEditor ref={editorRef} variant="document" value={val} onChange={setVal} />
    }

    const { host } = mount(<PasteHarness />)
    await waitForCondition(
      () => host.querySelector('.helmx-md-prosemirror') !== null,
      'document ProseMirror mount',
    )
    const pm = host.querySelector<HTMLElement>('.helmx-md-prosemirror')!

    const dispatchPaste = (plain: string, html = '') => {
      const evt = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
        clipboardData: {
          files: File[]
          items: unknown[]
          getData: (type: string) => string
        }
      }
      Object.defineProperty(evt, 'clipboardData', {
        value: {
          files: [],
          items: [],
          getData: (type: string) => (type === 'text/plain' ? plain : type === 'text/html' ? html : ''),
        },
      })
      pm.dispatchEvent(evt)
    }

    // 1. Pasting multi-block Markdown text renders real heading, bold, list, and code block nodes directly
    const mdClip = [
      '## Architecture',
      '',
      'Use **minimal** microkernel and [docs](https://helmx.dev).',
      '',
      '- Mechanism in kernel',
      '- Policy in plugins',
      '',
      '```ts',
      'const ok = true',
      '```',
    ].join('\n')
    await act(async () => {
      editorRef.current?.focus('start')
      dispatchPaste(mdClip)
      await Promise.resolve()
    })
    assert.ok(pm.querySelector('h2')?.textContent?.includes('Architecture'), 'pasted ## heading must render as <h2>')
    assert.ok(pm.querySelector('strong')?.textContent === 'minimal', 'pasted **bold** must render as <strong>')
    assert.ok(pm.querySelector('a')?.getAttribute('href') === 'https://helmx.dev', 'pasted link must render as <a>')
    assert.equal(pm.querySelectorAll('ul li').length, 2, 'pasted bullet list must render as <ul><li>')
    assert.ok(pm.querySelector('.helmx-md-codeblock') !== null, 'pasted fenced code block must render as code block')
    assert.ok(latestMd.includes('## Architecture'))
    assert.ok(latestMd.includes('**minimal**'))

    // 2. Pasting Markdown copied from a code editor (non-semantic <div><span> HTML wrapper) still renders as Markdown
    await act(async () => {
      editorRef.current?.applyMarkdownEdit('')
      await Promise.resolve()
    })
    await act(async () => {
      editorRef.current?.focus('start')
      dispatchPaste('### From VS Code\n\n- **Rendered** cleanly', '<div style="font-family:mono"><span>### From VS Code</span></div>')
      await Promise.resolve()
    })
    assert.ok(pm.querySelector('h3')?.textContent?.includes('From VS Code'))
    assert.ok(pm.querySelector('strong')?.textContent === 'Rendered')

    // 3. Pasting inside a code block must NOT parse Markdown — stays literal text
    await act(async () => {
      editorRef.current?.applyMarkdownEdit('```markdown\n\n```')
      await Promise.resolve()
    })
    await act(async () => {
      editorRef.current?.focus('start')
      dispatchPaste('# Literal Heading Inside Code')
      await Promise.resolve()
    })
    assert.ok(pm.querySelector('h1') === null, 'Markdown pasted inside code_block must not turn into heading')

    // 4. Handle insertImage and insertLink insert directly into WYSIWYG at cursor
    await act(async () => {
      editorRef.current?.applyMarkdownEdit('Before ')
      await Promise.resolve()
    })
    await act(async () => {
      editorRef.current?.focus('end')
      editorRef.current?.insertLink({ href: './spec.md', text: 'Spec Doc' })
      await Promise.resolve()
    })
    assert.ok(latestMd.includes('[Spec Doc](./spec.md)'))
    await act(async () => {
      editorRef.current?.insertImage({ src: '../assets/shot.png', alt: 'shot.png' })
      await Promise.resolve()
    })
    assert.ok(latestMd.includes('![shot.png](../assets/shot.png)'))
  })

  test('allowSourceMode={false} hides the WYSIWYG/Source toggle and keeps the editor in pure WYSIWYG', async () => {
    const editorRef = React.createRef<MarkdownEditorHandle>()
    let modeChanges = 0

    function PureWysiwygHarness() {
      const [val, setVal] = React.useState('Hello **pure** WYSIWYG')
      return (
        <MarkdownEditor
          ref={editorRef}
          variant="document"
          allowSourceMode={false}
          defaultMode="source"
          value={val}
          onChange={setVal}
          onModeChange={() => {
            modeChanges += 1
          }}
        />
      )
    }

    const { host } = mount(<PureWysiwygHarness />)
    await waitForCondition(() => host.querySelector('.helmx-md-prosemirror') !== null, 'pure wysiwyg mount')

    assert.ok(host.querySelector('.helmx-md-toolbar-mode') === null, 'mode toggle must be hidden when allowSourceMode={false}')
    assert.ok(host.querySelector('.helmx-md-source-textarea') === null)
    assert.equal(editorRef.current?.getMode(), 'wysiwyg')

    act(() => {
      editorRef.current?.setMode('source')
    })
    assert.equal(editorRef.current?.getMode(), 'wysiwyg', 'setMode("source") must be a no-op when allowSourceMode={false}')
    assert.ok(host.querySelector('.helmx-md-source-textarea') === null)
    assert.equal(modeChanges, 0)
  })

  test('MarkdownEditor toolbar uses horizontal roving arrow navigation and CodeLanguagePicker restores focus to anchor on close', async () => {
    const editorRef = React.createRef<MarkdownEditorHandle>()
    function KeyboardHarness() {
      const [val, setVal] = React.useState('```ts\nconst x = 1\n```')
      return (
        <MarkdownEditor
          ref={editorRef}
          variant="document"
          value={val}
          onChange={setVal}
        />
      )
    }

    const { host } = mount(<KeyboardHarness />)
    await waitForCondition(() => host.querySelector('.helmx-md-prosemirror') !== null, 'editor mounted')

    const toolbar = host.querySelector<HTMLElement>('.helmx-md-toolbar[role="toolbar"]')!
    const toolbarBtns = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('.helmx-md-toolbar-controls button'))
    assert.ok(toolbarBtns.length >= 3)
    const tabStops = toolbarBtns.filter((b) => b.tabIndex === 0)
    assert.equal(tabStops.length, 1, 'toolbar maintains exactly one roving tab stop')

    act(() => {
      toolbarBtns[0]!.focus()
    })
    assert.equal(toolbarBtns[0]!.tabIndex, 0, 'focusing first toolbar button moves roving tab stop to it')
    assert.equal(toolbarBtns[1]!.tabIndex, -1, 'other toolbar buttons stay at tabIndex=-1')
    await act(async () => {
      toolbarBtns[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    assert.ok(document.activeElement === toolbarBtns[1], 'ArrowRight roves across toolbar buttons')
    assert.equal(toolbarBtns[1]!.tabIndex, 0)
    assert.equal(toolbarBtns[0]!.tabIndex, -1)

    await act(async () => {
      toolbarBtns[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    })
    assert.ok(document.activeElement === toolbarBtns[0], 'ArrowLeft roves back across toolbar buttons')

    // Open CodeLanguagePicker from code block button, press Escape -> focus restores to anchor button
    const langBtn = host.querySelector<HTMLButtonElement>('.helmx-md-codeblock-lang-btn')!
    assert.ok(langBtn !== null)
    await act(async () => {
      langBtn.click()
    })
    await waitForCondition(() => host.querySelector('.helmx-md-lang-popover') !== null, 'lang picker open')
    const langSearch = host.querySelector<HTMLInputElement>('.helmx-md-lang-popover input')!
    await act(async () => {
      langSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => host.querySelector('.helmx-md-lang-popover') === null, 'lang picker closed')
    assert.ok(document.activeElement === langBtn, 'closing CodeLanguagePicker restores focus to language button anchor')
  })

  test('leading/trailing horizontal rules do not trigger NodeSelection on hydrate, focus(start/end), or setMarkdown, and atom-only selection keeps hasTextSelection=false', async () => {
    const editorRef = React.createRef<MarkdownEditorHandle>()
    let setControlledValue: ((next: string) => void) | null = null
    let latestMd = '---\n\nFirst body line\n\n---'

    function LeadingHrHarness() {
      const [val, setVal] = React.useState(latestMd)
      setControlledValue = (next: string) => {
        latestMd = next
        setVal(next)
      }
      return (
        <MarkdownEditor
          ref={editorRef}
          variant="document"
          value={val}
          onChange={(next) => {
            latestMd = next
            setVal(next)
          }}
        />
      )
    }

    const { host } = mount(<LeadingHrHarness />)
    await waitForCondition(() => host.querySelector('.helmx-md-prosemirror hr') !== null, 'leading hr mounted')
    const pm = host.querySelector<HTMLElement>('.helmx-md-prosemirror')!

    // 1. Initial mount normalizes away from NodeSelection on leading <hr>
    assert.ok(pm.querySelector('.ProseMirror-selectednode') === null, 'initial mount must not select leading <hr>')
    const initialCtx = editorRef.current!.getCursorContext()
    assert.equal(initialCtx.hasSelection, false)
    assert.equal(initialCtx.hasTextSelection, false)

    // 2. focus('start') places a text caret inside the first textblock so typing preserves the leading <hr>
    await act(async () => {
      editorRef.current?.focus('start')
      await Promise.resolve()
    })
    assert.ok(pm.querySelector('.ProseMirror-selectednode') === null, 'focus("start") must not select leading <hr>')
    await act(async () => {
      editorRef.current?.insertText('Prefix ')
      await Promise.resolve()
    })
    assert.equal(pm.querySelectorAll('hr').length, 2, 'typing after focus("start") must preserve leading <hr>')
    assert.ok(latestMd.includes('Prefix First body line'), `expected inserted text in body, got: ${latestMd}`)

    // 3. focus('end') and controlled setMarkdown ending with <hr> land on the last textblock instead of selecting trailing <hr>
    await act(async () => {
      editorRef.current?.focus('end')
      await Promise.resolve()
    })
    assert.ok(pm.querySelector('.ProseMirror-selectednode') === null, 'focus("end") must not select trailing <hr>')

    await act(async () => {
      setControlledValue?.('---\n\nUpdated line\n\n---')
      await Promise.resolve()
    })
    assert.ok(pm.querySelector('.ProseMirror-selectednode') === null, 'controlled setMarkdown must not select trailing <hr>')

    // 4. Atom-only document falls back to NodeSelection on <hr> while keeping hasTextSelection=false (no phantom rewrite trigger)
    await act(async () => {
      setControlledValue?.('---')
      await Promise.resolve()
    })
    const atomCtx = editorRef.current!.getCursorContext()
    assert.equal(atomCtx.hasTextSelection, false, 'atom-only NodeSelection must report hasTextSelection=false')
  })

  test('WYSIWYG mode isolates leading YAML frontmatter into an editable yaml code block and supports lossless edit & one-click removal', async () => {
    const editorRef = React.createRef<MarkdownEditorHandle>()
    let latestVal = [
      '---',
      'title: Legacy Note',
      'tags: [alpha, beta]',
      '---',
      '',
      'Body paragraph.',
    ].join('\n')

    function FrontmatterHarness() {
      const [val, setVal] = React.useState(latestVal)
      return (
        <MarkdownEditor
          ref={editorRef}
          variant="document"
          allowSourceMode={false}
          value={val}
          onChange={(next) => {
            latestVal = next
            setVal(next)
          }}
        />
      )
    }

    const { host } = mount(<FrontmatterHarness />)
    await waitForCondition(() => host.querySelector('.helmx-md-prosemirror') !== null, 'editor mounted')

    // 1. YAML frontmatter renders as an isolated yaml code block, NOT as <hr> + Setext <h2> inside ProseMirror
    const fmBlock = host.querySelector('.helmx-md-frontmatter')
    assert.ok(fmBlock !== null, 'leading YAML frontmatter must render inside .helmx-md-frontmatter')
    const fmHeaderLang = fmBlock.querySelector('.helmx-md-frontmatter-header .helmx-md-frontmatter-lang')
    assert.ok(fmHeaderLang !== null, 'frontmatter editor header must group title and yaml format label')
    assert.equal(fmHeaderLang.textContent?.replace(/\s+/g, ''), 'Metadata·yaml')
    const fmTextarea = fmBlock.querySelector<HTMLTextAreaElement>('textarea.helmx-md-frontmatter-textarea')
    assert.ok(fmTextarea !== null)
    assert.equal(fmTextarea.value, 'title: Legacy Note\ntags: [alpha, beta]')
    const pm = host.querySelector('.helmx-md-prosemirror')!
    assert.equal(pm.querySelectorAll('h2').length, 0, 'Milkdown must not turn YAML fence into Setext h2')
    assert.equal(pm.querySelectorAll('hr').length, 0, 'Milkdown must not turn YAML fence into hr')
    assert.ok(pm.textContent?.includes('Body paragraph.'))

    // 2. Editing YAML (including an in-progress incomplete line without `:`) keeps the YAML code block mounted
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(fmTextarea, 'title: Updated Note\nauthor')
      fmTextarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    assert.ok(host.querySelector('.helmx-md-frontmatter') !== null, 'in-progress YAML line must not collapse editor')
    assert.ok(latestVal.startsWith('---\ntitle: Updated Note\nauthor\n---\n\nBody paragraph.'))

    // 3. Editing body via Milkdown preserves the YAML frontmatter block
    await act(async () => {
      editorRef.current?.insertText(' More text.')
      await Promise.resolve()
    })
    assert.ok(latestVal.includes('---\ntitle: Updated Note\nauthor\n---'))
    assert.ok(latestVal.includes('More text.'))

    // 4. Clicking Remove strips YAML frontmatter cleanly and leaves pure Markdown
    const removeBtn = host.querySelector<HTMLButtonElement>('.helmx-md-frontmatter-remove')!
    assert.ok(removeBtn !== null)
    await act(async () => {
      removeBtn.click()
    })
    assert.ok(host.querySelector('.helmx-md-frontmatter') === null, 'Remove button must hide frontmatter block')
    assert.equal(latestVal.startsWith('---'), false)
    assert.ok(latestVal.includes('Body paragraph.'))

    // 5. Plain Markdown document without frontmatter renders zero .helmx-md-frontmatter
    const plain = mount(
      <MarkdownEditor
        variant="document"
        allowSourceMode={false}
        value={'# Plain Note\n\nJust standard Markdown.'}
        onChange={() => {}}
      />,
    )
    await waitForCondition(() => plain.host.querySelector('.helmx-md-prosemirror') !== null, 'plain mounted')
    assert.ok(plain.host.querySelector('.helmx-md-frontmatter') === null)
  })

  test('document variant preserves caret near current offset on external controlled value updates', async () => {
    const editorRef = React.createRef<MarkdownEditorHandle>()
    let setControlledValue: ((next: string) => void) | null = null

    function SyncCursorHarness() {
      const [val, setVal] = React.useState('First paragraph.\n\nSecond paragraph.\n\nThird paragraph.')
      setControlledValue = setVal
      return (
        <MarkdownEditor
          ref={editorRef}
          variant="document"
          allowSourceMode={false}
          value={val}
          onChange={setVal}
        />
      )
    }

    const { host } = mount(<SyncCursorHarness />)
    await waitForCondition(() => host.querySelector('.helmx-md-prosemirror') !== null, 'editor mounted')

    await act(async () => {
      editorRef.current?.focus('start')
      await Promise.resolve()
    })
    assert.equal(editorRef.current!.getCursorContext().isAtDocStart, true)

    await act(async () => {
      setControlledValue?.('First paragraph.\n\nSecond paragraph.\n\nThird paragraph.\n\nAppended by AI.')
      await Promise.resolve()
    })
    const afterSync = editorRef.current!.getCursorContext()
    assert.equal(afterSync.isAtDocStart, true, 'document sync must keep caret near start instead of jumping to end')
    assert.equal(afterSync.isAtDocEnd, false)
  })

  test('empty bullet/ordered list items serialize cleanly without <br />, task items preserve checkbox, and promptSafe emits zero <br />', async () => {
    const rt = await preloadMarkdownEditorRuntime()

    const runRoundTrip = async (initialMarkdown: string, promptSafe: boolean): Promise<{ markdown: string; text: string }> => {
      const container = document.createElement('div')
      document.body.appendChild(container)
      try {
        const inst = await rt.createMarkdownWysiwygEditor({
          container,
          initialMarkdown,
          promptSafe,
          onUserMarkdownChange: () => {},
        })
        try {
          return { markdown: inst.getMarkdown(), text: container.textContent ?? '' }
        } finally {
          inst.destroy()
        }
      } finally {
        container.remove()
      }
    }

    const emptyBullet = await runRoundTrip('* a\n*\n* b\n', false)
    assert.equal(emptyBullet.markdown, '- a\n-\n- b\n')
    assert.equal(emptyBullet.markdown.includes('<br'), false)

    const emptyOrdered = await runRoundTrip('1. a\n2.\n3. b\n', false)
    assert.equal(emptyOrdered.markdown, '1. a\n2.\n3. b\n')
    assert.equal(emptyOrdered.markdown.includes('<br'), false)

    const emptyTask = await runRoundTrip('- [ ] todo\n- [ ] <br />\n', false)
    assert.equal(emptyTask.markdown, '- [ ] todo\n- [ ] <br />\n')

    const promptSafeBullet = await runRoundTrip('- a\n-\n- b\n', true)
    assert.equal(promptSafeBullet.markdown, '- a\n-\n- b\n')
    assert.equal(promptSafeBullet.markdown.includes('<br'), false)

    const promptSafeEmptyLine = await runRoundTrip('first\n\nsecond\n', true)
    assert.equal(promptSafeEmptyLine.markdown.includes('<br'), false)
  })

  test('focusAtPoint places TextSelection at coordinate without polluting undo history, avoids NodeSelection on <hr>, and skips preview code blocks when requested', async () => {
    const rt = await preloadMarkdownEditorRuntime()
    const container = document.createElement('div')
    document.body.appendChild(container)

    const markdown = [
      'First paragraph alpha.',
      '',
      '---',
      '',
      '```mermaid',
      'graph TD',
      '  A --> B',
      '```',
      '',
      'Target paragraph omega.',
    ].join('\n')

    const origElementFromPoint = document.elementFromPoint
    const origCaretRangeFromPoint = (document as unknown as { caretRangeFromPoint?: unknown }).caretRangeFromPoint
    let hitElement: Element | null = null
    let hitCaret: { node: Node; offset: number } | null = null

    try {
      const inst = await rt.createMarkdownWysiwygEditor({
        container,
        initialMarkdown: markdown,
        hasCodeBlockPreview: (lang) => lang === 'mermaid',
        onUserMarkdownChange: () => {},
      })

      try {
        const pm = container.querySelector('.helmx-md-prosemirror') as HTMLElement
        assert.ok(pm !== null)

        // Mock elementFromPoint / caretRangeFromPoint for happy-dom coordinate resolution.
        Object.defineProperty(document, 'elementFromPoint', {
          configurable: true,
          writable: true,
          value: () => hitElement,
        })
        Object.defineProperty(document, 'caretRangeFromPoint', {
          configurable: true,
          writable: true,
          value: () => {
            if (hitCaret === null) return null
            const r = document.createRange()
            r.setStart(hitCaret.node, hitCaret.offset)
            r.collapse(true)
            return r
          },
        })

        // 1. Null hit returns false cleanly.
        hitElement = null
        hitCaret = null
        assert.equal(inst.focusAtPoint({ clientX: 20, clientY: 20 }), false)

        // 2. Exact coordinate inside final paragraph places caret mid-paragraph without polluting undo.
        const paragraphs = [...pm.querySelectorAll('p')]
        const targetP = paragraphs.find((p) => (p.textContent ?? '').includes('Target paragraph omega.'))!
        assert.ok(targetP !== undefined)
        const targetTextNode = targetP.firstChild!
        hitElement = targetP
        hitCaret = { node: targetTextNode, offset: 7 } // right after "Target "
        assert.equal(inst.focusAtPoint({ clientX: 40, clientY: 200 }), true)
        const ctxAfterTarget = inst.getCursorContext()
        assert.equal(ctxAfterTarget.isAtDocStart, false)
        assert.ok(ctxAfterTarget.textBeforeCursor.endsWith('Target '))

        // Undo right after focusAtPoint must be a no-op (addToHistory: false).
        const beforeUndoMd = inst.getMarkdown()
        inst.undo()
        assert.equal(inst.getMarkdown(), beforeUndoMd)

        // 3. Hitting an atom <hr> resolves to a TextSelection instead of NodeSelection.
        const hrEl = pm.querySelector('hr')!
        assert.ok(hrEl !== null)
        hitElement = hrEl
        hitCaret = null
        assert.equal(inst.focusAtPoint({ clientX: 40, clientY: 80 }), true)
        assert.ok(pm.querySelector('.ProseMirror-selectednode') === null, 'focusAtPoint on <hr> must not create NodeSelection')

        // 4. Hitting a preview-capable mermaid code block with avoidCodeBlockPreview=true skips into adjacent textblock.
        const mermaidCodeEl = pm.querySelector('.helmx-md-codeblock pre code') as HTMLElement
        assert.ok(mermaidCodeEl !== null)
        const mermaidTextNode = mermaidCodeEl.firstChild!
        hitElement = mermaidCodeEl
        hitCaret = { node: mermaidTextNode, offset: 2 }
        assert.equal(inst.focusAtPoint({ clientX: 40, clientY: 140 }, { avoidCodeBlockPreview: true }), true)
        assert.equal(
          inst.getActiveState().codeBlock,
          false,
          'avoidCodeBlockPreview=true must skip mermaid preview block instead of expanding it',
        )
        assert.ok(
          inst.getCursorContext().textAfterCursor?.includes('Target paragraph omega.') ||
            inst.getCursorContext().textBeforeCursor.includes('Target paragraph omega.'),
          'skipped caret should land in adjacent textblock',
        )

        // 5. Explicit point focus (avoidCodeBlockPreview=false) allows entering the code block directly.
        assert.equal(inst.focusAtPoint({ clientX: 40, clientY: 140 }, { avoidCodeBlockPreview: false }), true)
        assert.equal(inst.getActiveState().codeBlock, true)
      } finally {
        inst.destroy()
      }
    } finally {
      Object.defineProperty(document, 'elementFromPoint', {
        configurable: true,
        writable: true,
        value: origElementFromPoint,
      })
      if (origCaretRangeFromPoint !== undefined) {
        Object.defineProperty(document, 'caretRangeFromPoint', {
          configurable: true,
          writable: true,
          value: origCaretRangeFromPoint,
        })
      } else {
        delete (document as unknown as { caretRangeFromPoint?: unknown }).caretRangeFromPoint
      }
      container.remove()
    }
  })
})
