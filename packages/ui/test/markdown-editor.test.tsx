import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, test } from 'vitest'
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
  extractSlashCommandQuery,
  filterMarkdownSlashCommands,
  hasTrailingDoubleBraceTrigger,
} from '../src/primitives/markdown-editor/config.js'
import {
  extractFindSeedFromSelection,
  findLiteralRangesInText,
  isFindShortcut,
  isPlainPasteShortcut,
  isReplaceShortcut,
  replaceAllInPlainText,
} from '../src/primitives/markdown-editor/find-replace.js'
import {
  hasSemanticRichHtml,
  isSingleHttpUrl,
  looksLikeMarkdownText,
  postProcessSerializedMarkdown,
} from '../src/primitives/markdown-editor/round-trip.js'
import {
  actClick,
  actEvent,
  actKey,
  actRender,
  actType,
  mountDomRoot,
  resetHappyDom,
  waitForCondition,
  withMountedRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

interface RuntimeProbeOptions {
  promptSafe?: boolean
  hardBreakStyle?: MarkdownHardBreakStyle
  hasCodeBlockPreview?: (lang: string) => boolean
}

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
    hasCodeBlockPreview: options.hasCodeBlockPreview,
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

const countHtmlAtoms = (mount: HTMLElement): number => mount.querySelectorAll('[data-type="html"]').length

function dispatchPaste(target: HTMLElement, plain: string, html = ''): void {
  const evt = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(evt, 'clipboardData', {
    value: {
      files: [],
      items: [],
      getData: (type: string) => (type === 'text/plain' ? plain : type === 'text/html' ? html : ''),
    },
  })
  target.dispatchEvent(evt)
}

async function makeInstrumentedLoader() {
  const realRuntime = await preloadMarkdownEditorRuntime()
  const stats = { createCalls: 0, destroyCalls: 0 }
  const loader = createMarkdownEditorLoader(async () => ({
    ...realRuntime,
    createMarkdownWysiwygEditor: async (opts) => {
      stats.createCalls += 1
      const inst = await realRuntime.createMarkdownWysiwygEditor(opts)
      return {
        ...inst,
        destroy: () => {
          stats.destroyCalls += 1
          inst.destroy()
        },
      }
    },
  }))
  return { loader, stats }
}

async function withStatefulEditor<T>(
  initial: string,
  props: Omit<Partial<React.ComponentProps<typeof MarkdownEditor>>, 'value' | 'onChange' | 'ref'>,
  fn: (ctx: {
    host: HTMLElement
    pm: HTMLElement
    ref: React.RefObject<MarkdownEditorHandle | null>
    getVal: () => string
    setVal: (next: string) => Promise<void>
  }) => Promise<T> | T,
  readySelector = '.helmx-md-prosemirror',
): Promise<T> {
  const ref = React.createRef<MarkdownEditorHandle>()
  let latest = initial
  let setState!: (next: string) => void
  function Harness() {
    const [val, setVal] = React.useState(initial)
    latest = val
    setState = (next) => { latest = next; setVal(next) }
    return (
      <MarkdownEditor
        ref={ref}
        variant="document"
        {...props}
        value={val}
        onChange={(next) => { latest = next; setVal(next) }}
      />
    )
  }
  return withMountedRoot(<Harness />, async ({ host }) => {
    await waitForCondition(() => host.querySelector(readySelector) !== null && ref.current !== null)
    const pm = host.querySelector<HTMLElement>('.helmx-md-prosemirror')!
    return fn({
      host,
      pm,
      ref,
      getVal: () => latest,
      setVal: (next) =>
        actRender(async () => {
          setState(next)
          await Promise.resolve()
        }),
    })
  })
}

describe('MarkdownEditor round-trip through the production WYSIWYG runtime & helpers', () => {
  test('preserves CommonMark, GFM tables, task lists, relative links, mermaid fences, and GitHub Alerts', async () => {
    const sample = [
      '# Heading 1', '', '## Heading 2', '',
      'Paragraph with **bold**, *italic*, ~~strike~~, `inline code`, and [arch](./arch.md#sec).', '',
      '> [!NOTE]', '> Note alert content.', '',
      '> [!TIP]', '> Tip alert content.', '',
      '> [!IMPORTANT]', '> Important alert content.', '',
      '> [!WARNING]', '> Warning alert with **bold**.', '',
      '> [!CAUTION]', '> Caution alert content.', '',
      '```mermaid', 'flowchart TD', '  A[Start] --> B[Done]', '```', '',
      '```markdown', '> \\[!WARNING]', '```', '',
      '- [ ] Pending item', '- [x] Completed item', '',
      '| Name | Count |', '| :--- | ---: |', '| alpha | 42 |', '', '---',
    ].join('\n')

    const out = await roundTrip(sample)
    for (const kind of ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION']) {
      assert.ok(out.includes(`> [!${kind}]`))
    }
    for (const kind of ['NOTE', 'TIP', 'IMPORTANT', 'CAUTION']) {
      assert.equal(out.includes(`> \\[!${kind}]`), false)
    }
    assert.ok(out.includes('```markdown\n> \\[!WARNING]\n```'))
    assert.ok(out.includes('```mermaid\nflowchart TD\n  A[Start] --> B[Done]\n```'))
    assert.ok(out.includes('- [ ] Pending item') && out.includes('- [x] Completed item'))
    assert.match(out, /\|\s*Name\s*\|\s*Count\s*\|/)
    assert.equal(await roundTrip(out), out)
    assert.equal(postProcessSerializedMarkdown('> > \\[!TIP\\]\n> > nested'), '> > [!TIP]\n> > nested')
  })

  test('round-trips all 5 {{...}} template slot syntaxes without backslash or autolink corruption', async () => {
    const templateSample = [
      'Inspect {{target}} in {{dir@directory?}} and {{entry@file}}',
      'Run on {{host@node}} with {{agent@profile=coder}} and {{reviewer@model=tier/reviewer}}',
      'Mode {{mode:fast|thorough|audit}} with {{notes?}} and {{var_name=a*b}}',
      'Links {{url=https://example.com/a_b?x=1}} and {{mail=user@example.com}}',
      'Keep inline code `{{dir\\@directory?}}` untouched.',
    ].join('\n\n')
    assert.equal(await roundTrip(templateSample), templateSample)
  })

  test('promptSafe keeps XML-like tags as editable text and keeps standalone [label] unescaped', async () => {
    const listRes = await withWysiwygRuntime(
      '<instructions>\n1. X\n</instructions>',
      { promptSafe: true },
      (ed, m) => ({
      markdown: ed.getMarkdown(),
      htmlAtoms: countHtmlAtoms(m),
      orderedLists: m.querySelectorAll('.helmx-md-prosemirror ol').length,
    }))
    assert.equal(listRes.htmlAtoms, 0)
    assert.equal(listRes.orderedLists, 1)
    assert.equal(listRes.markdown.includes('\\<'), false)
    assert.ok(listRes.markdown.startsWith('<instructions>\n') && listRes.markdown.endsWith('\n</instructions>'))
    assert.equal(await roundTrip(listRes.markdown, { promptSafe: true }), listRes.markdown)

    const inlinePrompt = [
      '<role>', 'You are an architectural reviewer.', '</role>', '',
      'Check <USER_REQUEST> and <context id="main"> carefully.',
      'Tag [PRIORITY] and item[0] stay unescaped, while [docs](./README.md) stays a real link.', '',
      '```xml', '<raw_code_block>[keep]</raw_code_block>', '```',
    ].join('\n')
    const inlineRes = await withWysiwygRuntime(inlinePrompt, { promptSafe: true }, (ed, m) => ({
      markdown: ed.getMarkdown(),
      htmlAtoms: countHtmlAtoms(m),
    }))
    assert.equal(inlineRes.htmlAtoms, 0)
    assert.equal(inlineRes.markdown, inlinePrompt)
  })

  test('preserves trailing newline state, newline hardBreakStyle, and empty list item round-trip', async () => {
    assert.equal(await roundTrip(''), '')
    assert.equal(await roundTrip('hello **world**'), 'hello **world**')
    assert.equal(await roundTrip('hello **world**\n'), 'hello **world**\n')

    const logSnippet = 'ERROR: connection refused\n  at connect (net.ts:12:4)\n  at main (index.ts:3:1)'
    const logOut = await roundTrip(logSnippet, { hardBreakStyle: 'newline', promptSafe: true })
    assert.equal(logOut, logSnippet)
    assert.equal(logOut.includes('\\') || logOut.includes('&#x20;'), false)

    assert.equal(
      postProcessSerializedMarkdown('Ask @alice&#x20;', { hardBreakStyle: 'newline', preserveTrailingNewline: false }),
      'Ask @alice ',
    )
    assert.equal(
      postProcessSerializedMarkdown('Ask @alice &#x20;&#x09;', { promptSafe: true, preserveTrailingNewline: false }),
      'Ask @alice  \t',
    )
    const keepInline = 'Keep inline `@alice&#x20;` and literal \\&#x20;'
    assert.equal(
      postProcessSerializedMarkdown(keepInline, {
        promptSafe: true,
        hardBreakStyle: 'newline',
        preserveTrailingNewline: false,
      }),
      keepInline,
    )
    const keepFence = '```txt\nAsk @alice&#x20;\n```'
    assert.equal(
      postProcessSerializedMarkdown(keepFence, {
        promptSafe: true,
        hardBreakStyle: 'newline',
        preserveTrailingNewline: false,
      }),
      keepFence,
    )

    // Empty bullet/ordered/task list items & promptSafe zero <br />
    for (const [src, promptSafe, expected] of [
      ['* a\n*\n* b\n', false, '- a\n-\n- b\n'],
      ['1. a\n2.\n3. b\n', false, '1. a\n2.\n3. b\n'],
      ['- [ ] todo\n- [ ] <br />\n', false, '- [ ] todo\n- [ ] <br />\n'],
      ['- a\n-\n- b\n', true, '- a\n-\n- b\n'],
    ] as const) {
      const out = await roundTrip(src, { promptSafe })
      assert.equal(out, expected)
      if (!src.includes('<br')) assert.equal(out.includes('<br'), false)
    }
    assert.equal((await roundTrip('first\n\nsecond\n', { promptSafe: true })).includes('<br'), false)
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
    for (const tok of ['keyword', 'number', 'comment', 'string']) {
      assert.ok(tsSpans.some((s) => s.token === tok && s.className === `helmx-md-hljs-${tok}`))
    }

    const langSamples: Array<[string, string, string[]]> = [
      ['FROM node:22-alpine\nRUN npm ci', 'docker', ['keyword']],
      ['syntax = "proto3";\nmessage Ping { string id = 1; }', 'proto', ['keyword', 'string']],
      ['<template><div class="box">hi</div></template>', 'vue', []],
      ['cmake_minimum_required(VERSION 3.20)\nproject(Demo)', 'cmake', ['keyword']],
      ['final count = 42;\nvoid main() {}', 'dart', ['keyword', 'number']],
      ['defmodule Demo do\n  def run, do: :ok\nend', 'ex', ['keyword']],
      ['plugins { id "java" }\nfinal ver = 1', 'gradle', ['string']],
      ['{ pkgs }: let x = 1; in pkgs.hello', 'nix', ['keyword']],
      ['object Main { val n: Int = 7 }', 'scala', ['keyword', 'number']],
    ]
    for (const [code, lang, tokens] of langSamples) {
      const spans = extractCodeHighlightSpans(code, lang)
      assert.ok(spans.length > 0, `expected spans for ${lang}`)
      for (const tok of tokens) assert.ok(spans.some((s) => s.token === tok), `expected ${tok} in ${lang}`)
    }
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
    for (const token of ['helmx-md-root--document', 'WYSIWYG', 'Source', 'Insert variable', 'Footer hint']) {
      assert.ok(htmlDocEn.includes(token))
    }
    assert.equal(htmlDocEn.includes('<select') || htmlDocEn.includes('type="search"'), false)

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
    for (const token of ['helmx-md-root--field', '所见即所得', '源码', '插入变量', 'aria-invalid="true"']) {
      assert.ok(htmlFieldZh.includes(token))
    }
    assert.equal(htmlFieldZh.includes('<select'), false)

    const htmlComposer = renderToString(
      <MarkdownEditor variant="composer" value="" placeholder="Ask anything..." onChange={() => {}} />,
    )
    assert.ok(htmlComposer.includes('helmx-md-root--composer'))
    assert.equal(htmlComposer.includes('helmx-md-toolbar'), false)
  })

  test('wires FieldContext in field variant, syncs controlled resets without false onChange', async () => {
    const emitted: string[] = []
    const editorRef = React.createRef<MarkdownEditorHandle>()
    const tree = (val: string) => (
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

    await withMountedRoot(tree('Hello {{dir@directory?}} and {{env:dev|prod}}'), async ({ host, rerender }) => {
      await waitForCondition(() => host.querySelector('.helmx-md-prosemirror') !== null)
      assert.deepEqual(emitted, [])

      const pm = host.querySelector('.helmx-md-prosemirror')!
      const label = host.querySelector('label')!
      assert.ok(label.htmlFor !== '' && pm.getAttribute('id') === label.htmlFor)
      assert.equal(pm.getAttribute('aria-invalid'), 'true')
      assert.equal(pm.getAttribute('aria-required'), 'true')
      assert.ok((pm.getAttribute('aria-describedby') ?? '').length > 0)

      const pills = host.querySelectorAll('.helmx-md-slot-pill')
      assert.equal(pills.length, 2)
      assert.equal(pills[0]?.textContent, '{{dir@directory?}}')
      assert.equal(pills[1]?.textContent, '{{env:dev|prod}}')

      await rerender(tree(''))
      assert.deepEqual(emitted, [])
      assert.equal(editorRef.current?.getMarkdown(), '')
      assert.equal(pm.getAttribute('data-empty'), 'true')

      await rerender(tree('Recalled history line'))
      assert.deepEqual(emitted, [])
      assert.equal(editorRef.current?.getMarkdown(), 'Recalled history line')

      await actRender(() => editorRef.current?.setMode('wysiwyg'))
      await rerender(tree(''))
      await actRender(() => editorRef.current?.insertText('Draft X'))
      assert.equal(emitted.at(-1), 'Draft X')
      const emittedBeforeClear = emitted.length
      await rerender(tree('Draft X'))
      await rerender(tree(''))
      assert.equal(editorRef.current?.getMarkdown(), '')
      assert.equal(pm.textContent?.trim(), '')
      await rerender(tree('Draft X'))
      assert.equal(emitted.length, emittedBeforeClear)
      assert.equal(editorRef.current?.getMarkdown(), 'Draft X')
      assert.ok(pm.textContent?.includes('Draft X'))

      await actRender(() => editorRef.current?.setMode('source'))
      const ta = host.querySelector<HTMLTextAreaElement>('textarea.helmx-md-source-textarea')!
      assert.equal(ta.value, 'Draft X')
      assert.equal(ta.getAttribute('id'), label.htmlFor)
    })
  })

  test('promptSafe prefills keep trailing spaces through both setMarkdown and applyMarkdownEdit', async () => {
    const loader = createMarkdownEditorLoader(() => preloadMarkdownEditorRuntime())
    await withStatefulEditor(
      '',
      { variant: 'composer', promptSafe: true, hardBreakStyle: 'newline', loader },
      async ({ host, ref, setVal }) => {
      await setVal('/grep ')
      assert.equal(ref.current?.getMarkdown(), '/grep ')
      assert.ok(host.querySelector('.helmx-md-prosemirror')?.textContent?.endsWith('/grep '))

      await actRender(async () => {
        ref.current!.applyMarkdownEdit('Deploy {{dir@directory?}} ')
        await Promise.resolve()
      })
      assert.equal(ref.current?.getMarkdown(), 'Deploy {{dir@directory?}} ')

      await actRender(() => ref.current!.applyMarkdownEdit('Line one  \n'))
      assert.equal(ref.current?.getMarkdown(), 'Line one\n')
    })
  })

  test('composer intercepts plain Enter outside blocks, allows inside lists, handles Shift+Enter/paste', async () => {
    let submitCount = 0
    const seenContexts: MarkdownEditorKeyContext[] = []
    const onEditorKeyDown = (event: KeyboardEvent, ctx: MarkdownEditorKeyContext) => {
      seenContexts.push(ctx)
      if (event.key === 'Enter' && !event.shiftKey && !ctx.inStructuredBlock) {
        event.preventDefault()
        submitCount += 1
        return true
      }
      return false
    }

    await withStatefulEditor(
      '',
      { variant: 'composer', promptSafe: true, onEditorKeyDown },
      async ({ pm, ref, getVal }) => {
      await actRender(() => ref.current?.insertText('First line'))
      assert.equal(getVal(), 'First line')

      await actKey(pm, 'Enter')
      assert.equal(submitCount, 1)
      assert.equal(getVal(), 'First line')

      await actKey(pm, 'Enter', { shiftKey: true })
      await actRender(() => ref.current?.insertText('Second line'))
      assert.equal(getVal(), 'First line\nSecond line')
      assert.equal(getVal().includes('\\'), false)

      await actRender(() => ref.current?.insertText(' /plan'))
      assert.equal(getVal(), 'First line\nSecond line /plan')
      assert.equal(ref.current?.getCursorContext().textBeforeCursor, 'First line\nSecond line /plan')

      await actRender(() => ref.current?.replaceBeforeCursor(5, 'expanded-command'))
      assert.equal(getVal(), 'First line\nSecond line expanded-command')

      await actRender(() => ref.current?.insertText(' @al'))
      await actRender(() => ref.current?.replaceBeforeCursor(3, '@alice '))
      assert.equal(getVal(), 'First line\nSecond line expanded-command @alice ')
      assert.equal(getVal().includes('&#x20;'), false)

      await actRender(() => dispatchPaste(pm, '\nlog line A\n  log line B'))
      assert.equal(getVal(), 'First line\nSecond line expanded-command @alice \nlog line A\n  log line B')
    })

    await withStatefulEditor('- item one', { variant: 'composer', onEditorKeyDown }, async ({ pm, ref }) => {
      await actRender(() => ref.current?.focus('end'))
      assert.equal(ref.current?.getCursorContext().inStructuredBlock, true)
      await actKey(pm, 'Enter')
      assert.equal(submitCount, 1)
    })
  })

  test('enableTemplateSlotInserter supports {{ quick-pick & toolbar builder in WYSIWYG and Source', async () => {
    await withStatefulEditor(
      '',
      { variant: 'field', enableTemplateSlotInserter: true, highlightTemplateSlots: true },
      async ({ host, pm, ref, getVal }) => {
        await actRender(() => ref.current?.insertText('Deploy {{'))
        await waitForCondition(() => host.querySelector('.helmx-md-quickpick') !== null)
        for (let i = 0; i < 4; i += 1) await actKey(pm, 'ArrowDown')
        await actKey(pm, 'Enter')
        assert.equal(getVal(), 'Deploy {{dir@directory}}')
        assert.ok(host.querySelector('.helmx-md-quickpick') === null)

        await actRender(() => ref.current?.setMode('source'))
        await actClick(host.querySelector('.helmx-md-slot-trigger'))
        await waitForCondition(() => host.querySelector('.helmx-md-slot-popover') !== null)
        const nameInput = host.querySelector<HTMLInputElement>('.helmx-md-slot-popover input')!
        await actType(nameInput, 'branch_name')
        await waitForCondition(() => host.querySelector('.helmx-md-slot-preview')?.textContent === '{{branch_name}}')
        await actKey(nameInput, 'Enter')
        await waitForCondition(() => getVal().includes('{{branch_name}}'))
      },
    )
  })

  test('code_block NodeView renders StandardCodeBlock header and live highlight.js decorations', async () => {
    await withStatefulEditor(
      '```ts\nexport const answer: number = 42\n```',
      { variant: 'document' },
      async ({ host, ref, getVal }) => {
        const langBtn = host.querySelector<HTMLButtonElement>('.helmx-md-codeblock-lang-btn')!
        const wrapBtn = host.querySelector<HTMLButtonElement>('.helmx-md-codeblock-wrap-btn')!
        const copyBtn = host.querySelector<HTMLButtonElement>('.helmx-md-codeblock-copy-btn')!
        const preEl = host.querySelector<HTMLElement>('.helmx-md-codeblock-pre')!

        assert.equal(langBtn.textContent, 'ts')
        assert.equal(wrapBtn.getAttribute('aria-pressed'), 'false')
        assert.ok(host.querySelector('.helmx-md-hljs-keyword') && host.querySelector('.helmx-md-hljs-number'))

        await actClick(wrapBtn)
        assert.equal(wrapBtn.getAttribute('aria-pressed'), 'true')
        assert.ok(preEl.classList.contains('helmx-md-codeblock-pre--wrap'))

        await actClick(copyBtn)
        await waitForCondition(() => copyBtn.getAttribute('data-copied') === 'true')

        await actClick(langBtn)
        await waitForCondition(() => host.querySelector('.helmx-md-lang-popover') !== null)
        const searchInput = host.querySelector<HTMLInputElement>('.helmx-md-lang-popover input')!
        await actType(searchInput, 'python')
        await actKey(searchInput, 'Enter')
        await waitForCondition(() => langBtn.textContent === 'python')
        assert.equal(getVal(), '```python\nexport const answer: number = 42\n```')
        assert.equal(ref.current?.getActiveState().codeBlock, true)
        assert.equal(ref.current?.getActiveState().codeBlockLanguage, 'python')

        await actRender(() => ref.current?.setCodeBlockLanguage(undefined, 'dockerfile'))
        assert.equal(langBtn.textContent, 'dockerfile')
        assert.equal(getVal(), '```dockerfile\nexport const answer: number = 42\n```')
      },
      '.helmx-md-codeblock',
    )
  })

  test('MarkdownEditorHostProvider renders embedded mermaid preview and decorates GitHub Alerts', async () => {
    const initialDoc =
      'Intro paragraph.\n\n> [!WARNING]\n> Watch out for cycles.\n\n```mermaid\ngraph TD\n  A --> B\n```'
    const editorRef = React.createRef<MarkdownEditorHandle>()
    function Harness() {
      const [val, setVal] = React.useState(initialDoc)
      return (
        <MarkdownEditorHostProvider
          hasCodeBlockPreview={(lang) => lang === 'mermaid'}
          renderCodeBlockPreview={({ language, code }) => (
            <div className="test-mermaid-diagram" data-lang={language}>{`DIAGRAM:${code}`}</div>
          )}
        >
          <MarkdownEditor ref={editorRef} variant="document" value={val} onChange={setVal} />
        </MarkdownEditorHostProvider>
      )
    }

    await withMountedRoot(<Harness />, async ({ host }) => {
      await waitForCondition(() => host.querySelector('.test-mermaid-diagram') !== null)
      const alertQuote = host.querySelector('blockquote.helmx-md-alert--warning')!
      assert.equal(alertQuote.getAttribute('data-alert-type'), 'warning')

      const preEl = host.querySelector<HTMLElement>('.helmx-md-codeblock-pre')!
      const codeEl = host.querySelector<HTMLElement>('.helmx-md-codeblock-code')!
      const modeBtn = host.querySelector<HTMLButtonElement>('.helmx-md-codeblock-mode-btn')!
      assert.ok(codeEl.isConnected && preEl.classList.contains('helmx-md-codeblock-pre--collapsed'))
      assert.equal(modeBtn.textContent, 'Code')
      assert.equal(host.querySelector('.test-mermaid-diagram')?.textContent, 'DIAGRAM:graph TD\n  A --> B')

      await actClick(modeBtn)
      assert.equal(preEl.classList.contains('helmx-md-codeblock-pre--collapsed'), false)
      assert.equal(modeBtn.textContent, 'Preview')
      assert.ok(host.querySelector('.helmx-md-code-preview--split'))

      await actClick(modeBtn)
      assert.ok(preEl.classList.contains('helmx-md-codeblock-pre--collapsed'))
      assert.equal(modeBtn.textContent, 'Code')

      await actRender(() => editorRef.current?.focus('end'))
      await waitForCondition(() => !preEl.classList.contains('helmx-md-codeblock-pre--collapsed'))
      assert.equal(modeBtn.textContent, 'Preview')
    })
  })

  test('destroys mount cleanly on <Activity mode="hidden"> and flushes deferred focus after load', async () => {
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
      await withMountedRoot(<ActivityHarness />, async ({ host }) => {
        editorRef.current?.focus('end')
        await waitForCondition(
          () =>
            host.querySelector('.helmx-md-prosemirror') !== null &&
            host.querySelector('.helmx-md-host--hidden') === null,
        )
        await waitForCondition(() => document.activeElement === host.querySelector('.helmx-md-prosemirror'))
        assert.equal(host.querySelectorAll('.helmx-md-mount').length, 1)

        await actRender(() => setVisibleFn(false))
        await waitForCondition(() => host.querySelectorAll('.helmx-md-mount').length === 0)

        await actRender(() => setVisibleFn(true))
        editorRef.current?.focus('end')
        await waitForCondition(
          () =>
            host.querySelectorAll('.helmx-md-mount').length === 1 &&
            document.activeElement === host.querySelector('.helmx-md-prosemirror'),
        )
        assert.equal(host.querySelectorAll('.helmx-md-mount').length, 1)
      })
    } finally {
      styleEl.remove()
    }
  })

  test('KeepAliveBoundary preserves Milkdown & Undo across hide/show, destroys on unmount/source', async () => {
    // 1. Preserve instance + Undo across hide -> show, then destroy on unmount while hidden
    const run1 = await makeInstrumentedLoader()
    const ref1 = React.createRef<MarkdownEditorHandle>()
    let latestMd = 'Original paragraph'
    let setActive1!: (a: boolean) => void
    let setMounted1!: (m: boolean) => void

    function KeepAliveHarness() {
      const [active, setActive] = React.useState(true)
      const [mounted, setMounted] = React.useState(true)
      const [val, setVal] = React.useState(latestMd)
      latestMd = val
      setActive1 = setActive
      setMounted1 = setMounted
      if (!mounted) return null
      return (
        <KeepAliveBoundary active={active}>
          <MarkdownEditor
            ref={ref1}
            variant="document"
            value={val}
            onChange={(n) => {
              latestMd = n
              setVal(n)
            }}
            loader={run1.loader}
          />
        </KeepAliveBoundary>
      )
    }

    await withMountedRoot(<KeepAliveHarness />, async ({ host }) => {
      await waitForCondition(() => host.querySelector('.helmx-md-prosemirror') !== null && ref1.current !== null)
      assert.equal(run1.stats.createCalls, 1)
      assert.equal(run1.stats.destroyCalls, 0)

      const initialPm = host.querySelector<HTMLElement>('.helmx-md-prosemirror')!
      await actRender(async () => {
        ref1.current!.applyMarkdownEdit('Edited before hiding')
        await Promise.resolve()
      })
      assert.equal(latestMd, 'Edited before hiding')

      await actRender(() => setActive1(false))
      assert.equal(run1.stats.destroyCalls, 0)
      assert.equal(host.querySelectorAll('.helmx-md-mount').length, 1)
      assert.ok(initialPm.isConnected)

      await actRender(() => setActive1(true))
      assert.ok(host.querySelector('.helmx-md-prosemirror') === initialPm)
      assert.equal(run1.stats.createCalls, 1)
      assert.equal(run1.stats.destroyCalls, 0)

      await actClick(host.querySelector('button[aria-label="Undo"]'))
      assert.equal(latestMd, 'Original paragraph')

      await actRender(() => setActive1(false))
      assert.equal(run1.stats.destroyCalls, 0)
      await actRender(() => setMounted1(false))
      assert.equal(run1.stats.destroyCalls, 1)
      assert.equal(host.querySelectorAll('.helmx-md-mount').length, 0)
    })

    // 2. Switching mode to source while visible inside KeepAliveBoundary destroys immediately without double-destroy
    const run2 = await makeInstrumentedLoader()
    const ref2 = React.createRef<MarkdownEditorHandle>()
    let setActive2!: (a: boolean) => void
    let setMounted2!: (m: boolean) => void

    function SwitchHarness() {
      const [active, setActive] = React.useState(true)
      const [mounted, setMounted] = React.useState(true)
      const [val, setVal] = React.useState('Source switch content')
      setActive2 = setActive
      setMounted2 = setMounted
      if (!mounted) return null
      return (
        <KeepAliveBoundary active={active}>
          <MarkdownEditor ref={ref2} variant="document" value={val} onChange={setVal} loader={run2.loader} />
        </KeepAliveBoundary>
      )
    }

    await withMountedRoot(<SwitchHarness />, async ({ host }) => {
      await waitForCondition(() => host.querySelector('.helmx-md-prosemirror') !== null && ref2.current !== null)
      assert.equal(run2.stats.createCalls, 1)
      assert.equal(run2.stats.destroyCalls, 0)

      await actRender(() => ref2.current!.setMode('source'))
      assert.equal(run2.stats.destroyCalls, 1)
      assert.equal(host.querySelectorAll('.helmx-md-mount').length, 0)
      assert.equal(
        host.querySelector<HTMLTextAreaElement>('textarea.helmx-md-source-textarea')?.value,
        'Source switch content',
      )

      await actRender(() => setActive2(false))
      await actRender(() => setMounted2(false))
      assert.equal(run2.stats.destroyCalls, 1)
    })
  })

  test('pins Insert variable trigger outside scroll controls and guards QuickPick modifiers/slots', async () => {
    for (const [before, after, expected] of [
      ['Deploy {{', '', true],
      ['Deploy {{', '\nnext', true],
      ['Deploy {{', ' and {{other}}', true],
      ['Mode {{', 'mode:fast|deep}}', false],
      ['Mode {{', 'mode:fast|deep}} and {{other}}', false],
      ['Mode {{', '}}', false],
      ['${{', '', false],
      ['{{{', '', false],
    ] as const) {
      assert.equal(hasTrailingDoubleBraceTrigger(before, after), expected)
    }

    const forwardedModKeys: string[] = []
    await withStatefulEditor(
      'Mode {{mode:fast|deep}}',
      {
        variant: 'field',
        enableTemplateSlotInserter: true,
        highlightTemplateSlots: true,
        onEditorKeyDown: (e) => {
          if (e.ctrlKey || e.metaKey || e.shiftKey) {
            const prefix = `${e.ctrlKey ? 'Ctrl+' : ''}${e.metaKey ? 'Meta+' : ''}${e.shiftKey ? 'Shift+' : ''}`
            forwardedModKeys.push(`${prefix}${e.key}`)
          }
        },
      },
      async ({ host, ref, getVal }) => {
        const controls = host.querySelector('.helmx-md-toolbar-controls')!
        const actions = host.querySelector('.helmx-md-toolbar-actions')!
        const modeWrap = host.querySelector('.helmx-md-toolbar-mode')!
        const slotTrigger = host.querySelector<HTMLButtonElement>('.helmx-md-slot-trigger')!
        assert.equal(controls.contains(slotTrigger), false)
        assert.ok(actions.contains(slotTrigger) && actions.nextElementSibling === modeWrap)

        await actRender(() => ref.current?.setMode('source'))
        const ta = host.querySelector<HTMLTextAreaElement>('.helmx-md-source-textarea')!
        assert.ok(
          host.querySelector('.helmx-md-toolbar-actions')?.contains(host.querySelector('.helmx-md-slot-trigger')),
        )

        await actRender(() => {
          ta.focus()
          ta.setSelectionRange(7, 7)
          ta.dispatchEvent(new MouseEvent('click', { bubbles: true }))
          ta.dispatchEvent(new Event('select', { bubbles: true }))
        })
        assert.ok(host.querySelector('.helmx-md-quickpick') === null)

        await actRender(() => {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(ta, 'Saved {{')
          ta.setSelectionRange(8, 8)
          ta.dispatchEvent(new Event('click', { bubbles: true }))
          ta.dispatchEvent(new Event('select', { bubbles: true }))
        })
        assert.ok(host.querySelector('.helmx-md-quickpick') === null)

        await actRender(() => ref.current?.setMode('wysiwyg'))
        await waitForCondition(() => host.querySelector('.helmx-md-prosemirror') !== null)
        await actRender(() => { ref.current?.focus('end'); ref.current?.insertText(' {{') })
        await waitForCondition(() => host.querySelector('.helmx-md-quickpick') !== null)

        const pm = host.querySelector<HTMLElement>('.helmx-md-prosemirror')!
        await actKey(pm, 'End', { ctrlKey: true })
        await actKey(pm, 'Enter', { metaKey: true })
        await actKey(pm, 'ArrowDown', { shiftKey: true })
        assert.deepEqual(forwardedModKeys, ['Ctrl+End', 'Meta+Enter', 'Shift+ArrowDown'])
        assert.ok(host.querySelector('.helmx-md-slot-popover') === null)
        assert.ok(getVal().endsWith(' {{'))

        await actKey(pm, 'Enter')
        assert.equal(getVal(), 'Mode {{mode:fast|deep}} {{input}}')
        assert.ok(host.querySelector('.helmx-md-quickpick') === null)
      },
    )
  })

  test('clicking host padding focuses editor and clicking loading surface flushes focus + onReady', async () => {
    let resolveLoader!: (runtime: MarkdownEditorRuntime) => void
    const deferredLoader = createMarkdownEditorLoader(
      () => new Promise<MarkdownEditorRuntime>((r) => (resolveLoader = r)),
    )
    let readyCalls = 0
    let readyWhileHidden = false

    function Harness() {
      const [val, setVal] = React.useState('Initial text')
      return (
        <MarkdownEditor
          variant="composer"
          promptSafe
          toolbarVisible={false}
          value={val}
          onChange={setVal}
          loader={deferredLoader}
          onReady={() => {
            readyCalls += 1
            const pm = document.querySelector<HTMLElement>('.helmx-md-prosemirror')
            if (!pm || pm.closest('.helmx-md-host--hidden') !== null) readyWhileHidden = true
          }}
        />
      )
    }

    await withMountedRoot(<Harness />, async ({ host }) => {
      const hostEl = host.querySelector<HTMLElement>('.helmx-md-host')!
      assert.ok(hostEl.classList.contains('helmx-md-host--hidden'))
      assert.equal(readyCalls, 0)

      await actEvent(host.querySelector('.helmx-md-loading')!, new MouseEvent('click', { bubbles: true }))
      const realRuntime = await preloadMarkdownEditorRuntime()
      await actRender(async () => {
        resolveLoader(realRuntime)
        await Promise.resolve()
      })
      await waitForCondition(() => readyCalls === 1 && host.querySelector('.helmx-md-prosemirror') !== null)

      const pm = host.querySelector<HTMLElement>('.helmx-md-prosemirror')!
      assert.equal(readyWhileHidden, false)
      assert.equal(hostEl.classList.contains('helmx-md-host--hidden'), false)
      assert.ok(document.activeElement === pm)

      pm.blur()
      assert.ok(document.activeElement !== pm)
      await actEvent(hostEl, new MouseEvent('click', { bubbles: true }))
      assert.ok(document.activeElement === pm)
    })
  })

  test('applyMarkdownEdit pushes onto WYSIWYG undo stack, preserves near cursor, and updates Source mode', async () => {
    const loader = createMarkdownEditorLoader(() => preloadMarkdownEditorRuntime())
    await withStatefulEditor(
      'Intro\n\n[img](../assets/a.png)\n\nOutro paragraph',
      { variant: 'document', loader },
      async ({ host, ref, getVal }) => {
      await actRender(() => ref.current!.focus('start'))
      assert.equal(ref.current!.getCursorContext().isAtDocStart, true)

      await actRender(async () => {
        ref.current!.applyMarkdownEdit('Intro\n\nOutro paragraph')
        await Promise.resolve()
      })
      assert.equal(getVal(), 'Intro\n\nOutro paragraph')
      assert.equal(ref.current!.getCursorContext().isAtDocEnd, false)

      await actClick(host.querySelector('button[aria-label="Undo"]'))
      assert.ok(getVal().includes('[img](../assets/a.png)'))

      await actClick([...host.querySelectorAll('button')].find((b) => b.textContent === 'Source'))
      const ta = host.querySelector<HTMLTextAreaElement>('textarea.helmx-md-source-textarea')!
      ta.setSelectionRange(5, 5)
      await actRender(() => ref.current!.applyMarkdownEdit('Intro\n\nOutro paragraph'))
      assert.equal(getVal(), 'Intro\n\nOutro paragraph')
      assert.equal(ta.value, 'Intro\n\nOutro paragraph')
    })
  })

  test('table NodeView wraps GFM tables and document WYSIWYG paste/insertImage/insertLink work cleanly', async () => {
    const initialTable =
      '| Col A | Col B | Col C | Col D |\n| --- | --- | --- | --- |\n| Alpha | Beta | Gamma | Delta |'
    await withStatefulEditor(
      initialTable,
      { variant: 'document' },
      async ({ host, ref, getVal }) => {
        const wrap = host.querySelector<HTMLElement>('.helmx-md-prosemirror .helmx-md-table-wrap')!
        const table = wrap.querySelector('table')!
        const tbody = table.querySelector('tbody')!
        assert.ok(table.parentElement === wrap)
        assert.equal(tbody.querySelectorAll('th').length, 4)
        assert.equal(tbody.querySelectorAll('td').length, 4)
        assert.equal(tbody.querySelector('td')?.textContent?.trim(), 'Alpha')

        await actRender(async () => {
          ref.current?.applyMarkdownEdit(`${initialTable}\n| One | Two | Three | Four |`)
          await Promise.resolve()
        })
        assert.equal(host.querySelectorAll('.helmx-md-table-wrap tbody td').length, 8)
        assert.ok(getVal().includes('Four'))
      },
      '.helmx-md-prosemirror .helmx-md-table-wrap',
    )

    // Paste helpers + DOM paste + insertLink/insertImage
    assert.equal(looksLikeMarkdownText('Just plain text without markdown'), false)
    assert.equal(looksLikeMarkdownText('## Section\n\n- item 1\n- **item 2**'), true)
    assert.equal(looksLikeMarkdownText('See [Helmx](https://helmx.dev) and `code`'), true)
    assert.equal(looksLikeMarkdownText('| A | B |\n| --- | --- |\n| 1 | 2 |'), true)
    assert.equal(hasSemanticRichHtml('<div style="color:red"><span>## Title</span></div>'), false)
    assert.equal(hasSemanticRichHtml('<p><strong>Bold</strong></p>'), true)
    assert.equal(isSingleHttpUrl('https://helmx.dev/docs'), true)
    assert.equal(isSingleHttpUrl('not a url'), false)

    await withStatefulEditor('', { variant: 'document' }, async ({ pm, ref, getVal }) => {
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
      await actRender(async () => {
        ref.current?.focus('start')
        dispatchPaste(pm, mdClip)
        await Promise.resolve()
      })
      assert.ok(pm.querySelector('h2')?.textContent?.includes('Architecture'))
      assert.equal(pm.querySelector('strong')?.textContent, 'minimal')
      assert.equal(pm.querySelector('a')?.getAttribute('href'), 'https://helmx.dev')
      assert.equal(pm.querySelectorAll('ul li').length, 2)
      assert.ok(pm.querySelector('.helmx-md-codeblock'))
      assert.ok(getVal().includes('## Architecture') && getVal().includes('**minimal**'))

      await actRender(async () => {
        ref.current?.applyMarkdownEdit('')
        await Promise.resolve()
      })
      await actRender(async () => {
        ref.current?.focus('start')
        dispatchPaste(
          pm,
          '### From VS Code\n\n- **Rendered** cleanly',
          '<div style="font-family:mono"><span>### From VS Code</span></div>',
        )
        await Promise.resolve()
      })
      assert.ok(pm.querySelector('h3')?.textContent?.includes('From VS Code'))
      assert.equal(pm.querySelector('strong')?.textContent, 'Rendered')

      await actRender(async () => {
        ref.current?.applyMarkdownEdit('```markdown\n\n```')
        await Promise.resolve()
      })
      await actRender(async () => {
        ref.current?.focus('start')
        dispatchPaste(pm, '# Literal Heading Inside Code')
        await Promise.resolve()
      })
      assert.ok(pm.querySelector('h1') === null)

      await actRender(async () => {
        ref.current?.applyMarkdownEdit('Before ')
        await Promise.resolve()
      })
      await actRender(async () => {
        ref.current?.focus('end')
        ref.current?.insertLink({ href: './spec.md', text: 'Spec Doc' })
        await Promise.resolve()
      })
      assert.ok(getVal().includes('[Spec Doc](./spec.md)'))
      await actRender(async () => {
        ref.current?.insertImage({ src: '../assets/shot.png', alt: 'shot.png' })
        await Promise.resolve()
      })
      assert.ok(getVal().includes('![shot.png](../assets/shot.png)'))
    })
  })

  test('allowSourceMode={false} hides toggle; toolbar roves; CodeLanguagePicker restores focus', async () => {
    let modeChanges = 0
    await withStatefulEditor(
      'Hello **pure** WYSIWYG',
      { variant: 'document', allowSourceMode: false, defaultMode: 'source', onModeChange: () => { modeChanges += 1 } },
      async ({ host, ref }) => {
        assert.ok(host.querySelector('.helmx-md-toolbar-mode') === null)
        assert.ok(host.querySelector('.helmx-md-source-textarea') === null)
        assert.equal(ref.current?.getMode(), 'wysiwyg')
        await actRender(() => ref.current?.setMode('source'))
        assert.equal(ref.current?.getMode(), 'wysiwyg')
        assert.ok(host.querySelector('.helmx-md-source-textarea') === null)
        assert.equal(modeChanges, 0)
      },
    )

    await withStatefulEditor('```ts\nconst x = 1\n```', { variant: 'document' }, async ({ host }) => {
      const toolbarSel = '.helmx-md-toolbar[role="toolbar"] .helmx-md-toolbar-controls button'
      const toolbarBtns = [...host.querySelectorAll<HTMLButtonElement>(toolbarSel)]
      assert.ok(toolbarBtns.length >= 17)
      assert.equal(toolbarBtns.filter((b) => b.tabIndex === 0).length, 1)
      // Every toolbar control renders a unified 12x12 Lucide SVG via HelmxIcon (no font-metric glyph spans or fallback circles).
      assert.equal(host.querySelectorAll('.helmx-md-toolbar .helmx-md-glyph').length, 0)
      for (const btn of toolbarBtns) {
        const svg = btn.querySelector('svg')
        assert.ok(svg !== null, `toolbar button "${btn.getAttribute('aria-label')}" must render an SVG icon`)
        assert.equal(svg.getAttribute('width'), '12')
        assert.equal(svg.getAttribute('height'), '12')
        assert.equal(svg.getAttribute('viewBox'), '0 0 24 24')
        assert.equal(
          svg.classList.contains('lucide-circle'),
          false,
          `toolbar button "${btn.getAttribute('aria-label')}" must map to a dedicated HelmxIcon instead of Circle fallback`,
        )
      }

      const tabIdx = (el: HTMLElement) => el.tabIndex
      await actRender(() => toolbarBtns[0]!.focus())
      assert.equal(tabIdx(toolbarBtns[0]!), 0)
      assert.equal(tabIdx(toolbarBtns[1]!), -1)
      await actKey(toolbarBtns[0]!, 'ArrowRight')
      assert.ok(document.activeElement === toolbarBtns[1])
      assert.equal(tabIdx(toolbarBtns[1]!), 0)
      assert.equal(tabIdx(toolbarBtns[0]!), -1)
      await actKey(toolbarBtns[1]!, 'ArrowLeft')
      assert.ok(document.activeElement === toolbarBtns[0])

      const langBtn = host.querySelector<HTMLButtonElement>('.helmx-md-codeblock-lang-btn')!
      await actClick(langBtn)
      await waitForCondition(() => host.querySelector('.helmx-md-lang-popover') !== null)
      await actKey(host.querySelector<HTMLInputElement>('.helmx-md-lang-popover input')!, 'Escape')
      await waitForCondition(() => host.querySelector('.helmx-md-lang-popover') === null)
      assert.ok(document.activeElement === langBtn)
    })
  })

  test('leading/trailing <hr> avoid NodeSelection, external sync keeps caret, YAML frontmatter', async () => {
    // 1. Leading/trailing <hr>
    await withStatefulEditor(
      '---\n\nFirst body line\n\n---',
      { variant: 'document' },
      async ({ pm, ref, getVal, setVal }) => {
        assert.ok(pm.querySelector('.ProseMirror-selectednode') === null)
        const initCtx = ref.current!.getCursorContext()
        assert.ok(!initCtx.hasSelection && !initCtx.hasTextSelection)

        await actRender(async () => {
          ref.current?.focus('start')
          await Promise.resolve()
        })
        assert.ok(pm.querySelector('.ProseMirror-selectednode') === null)
        await actRender(async () => {
          ref.current?.insertText('Prefix ')
          await Promise.resolve()
        })
        assert.equal(pm.querySelectorAll('hr').length, 2)
        assert.ok(getVal().includes('Prefix First body line'))

        await actRender(async () => {
          ref.current?.focus('end')
          await Promise.resolve()
        })
        assert.ok(pm.querySelector('.ProseMirror-selectednode') === null)

        await setVal('---\n\nUpdated line\n\n---')
        assert.ok(pm.querySelector('.ProseMirror-selectednode') === null)

        await setVal('---')
        assert.equal(ref.current!.getCursorContext().hasTextSelection, false)
      },
      '.helmx-md-prosemirror hr',
    )

    // 2. Document external sync preserves caret near start
    await withStatefulEditor(
      'First paragraph.\n\nSecond paragraph.\n\nThird paragraph.',
      { variant: 'document', allowSourceMode: false },
      async ({ ref, setVal }) => {
        await actRender(async () => {
          ref.current?.focus('start')
          await Promise.resolve()
        })
        assert.equal(ref.current!.getCursorContext().isAtDocStart, true)
        await setVal('First paragraph.\n\nSecond paragraph.\n\nThird paragraph.\n\nAppended by AI.')
        const after = ref.current!.getCursorContext()
        assert.equal(after.isAtDocStart, true)
        assert.equal(after.isAtDocEnd, false)
      },
    )

    // 3. YAML frontmatter isolation, editing & removal
    const fmDoc = '---\ntitle: Legacy Note\ntags: [alpha, beta]\n---\n\nBody paragraph.'
    await withStatefulEditor(
      fmDoc,
      { variant: 'document', allowSourceMode: false },
      async ({ host, pm, ref, getVal }) => {
      const fmBlock = host.querySelector('.helmx-md-frontmatter')!
      assert.equal(
        fmBlock
          .querySelector('.helmx-md-frontmatter-header .helmx-md-frontmatter-lang')
          ?.textContent?.replace(/\s+/g, ''),
        'Metadata·yaml',
      )
      const fmTa = fmBlock.querySelector<HTMLTextAreaElement>('textarea.helmx-md-frontmatter-textarea')!
      assert.equal(fmTa.value, 'title: Legacy Note\ntags: [alpha, beta]')
      assert.equal(pm.querySelectorAll('h2').length, 0)
      assert.equal(pm.querySelectorAll('hr').length, 0)
      assert.ok(pm.textContent?.includes('Body paragraph.'))

      await actType(fmTa, 'title: Updated Note\nauthor')
      assert.ok(host.querySelector('.helmx-md-frontmatter') !== null)
      assert.ok(getVal().startsWith('---\ntitle: Updated Note\nauthor\n---\n\nBody paragraph.'))

      await actRender(async () => {
        ref.current?.insertText(' More text.')
        await Promise.resolve()
      })
      assert.ok(getVal().includes('---\ntitle: Updated Note\nauthor\n---') && getVal().includes('More text.'))

      await actClick(host.querySelector('.helmx-md-frontmatter-remove'))
      assert.ok(host.querySelector('.helmx-md-frontmatter') === null)
      assert.equal(getVal().startsWith('---'), false)
      assert.ok(getVal().includes('Body paragraph.'))
    })

    await withStatefulEditor(
      '# Plain Note\n\nJust standard Markdown.',
      { variant: 'document', allowSourceMode: false },
      ({ host }) => {
      assert.ok(host.querySelector('.helmx-md-frontmatter') === null)
    })
  })

  test('focusAtPoint places TextSelection without undo pollution, avoids <hr>, skips previews', async () => {
    const markdown = 'First paragraph alpha.\n\n---\n\n```mermaid\ngraph TD\n  A --> B\n```\n\nTarget paragraph omega.'
    const origElementFromPoint = document.elementFromPoint
    const origCaretRangeFromPoint = (document as unknown as { caretRangeFromPoint?: unknown }).caretRangeFromPoint
    let hitElement: Element | null = null
    let hitCaret: { node: Node; offset: number } | null = null

    try {
      await withWysiwygRuntime(markdown, { hasCodeBlockPreview: (lang) => lang === 'mermaid' }, (inst, container) => {
        const pm = container.querySelector<HTMLElement>('.helmx-md-prosemirror')!
        Object.defineProperty(document, 'elementFromPoint', {
          configurable: true,
          writable: true,
          value: () => hitElement,
        })
        Object.defineProperty(document, 'caretRangeFromPoint', {
          configurable: true,
          writable: true,
          value: () => {
            if (!hitCaret) return null
            const r = document.createRange()
            r.setStart(hitCaret.node, hitCaret.offset)
            r.collapse(true)
            return r
          },
        })

        assert.equal(inst.focusAtPoint({ clientX: 20, clientY: 20 }), false)

        const targetP = [...pm.querySelectorAll('p')].find((p) =>
          (p.textContent ?? '').includes('Target paragraph omega.'),
        )!
        hitElement = targetP
        hitCaret = { node: targetP.firstChild!, offset: 7 }
        assert.equal(inst.focusAtPoint({ clientX: 40, clientY: 200 }), true)
        const ctxAfter = inst.getCursorContext()
        assert.equal(ctxAfter.isAtDocStart, false)
        assert.ok(ctxAfter.textBeforeCursor.endsWith('Target '))

        const beforeUndo = inst.getMarkdown()
        inst.undo()
        assert.equal(inst.getMarkdown(), beforeUndo)

        hitElement = pm.querySelector('hr')!
        hitCaret = null
        assert.equal(inst.focusAtPoint({ clientX: 40, clientY: 80 }), true)
        assert.ok(pm.querySelector('.ProseMirror-selectednode') === null)

        const mermaidCodeEl = pm.querySelector<HTMLElement>('.helmx-md-codeblock pre code')!
        hitElement = mermaidCodeEl
        hitCaret = { node: mermaidCodeEl.firstChild!, offset: 2 }
        assert.equal(inst.focusAtPoint({ clientX: 40, clientY: 140 }, { avoidCodeBlockPreview: true }), true)
        assert.equal(inst.getActiveState().codeBlock, false)
        const skipCtx = inst.getCursorContext()
        assert.ok(
          skipCtx.textAfterCursor?.includes('Target paragraph omega.') ||
            skipCtx.textBeforeCursor.includes('Target paragraph omega.'),
        )

        assert.equal(inst.focusAtPoint({ clientX: 40, clientY: 140 }, { avoidCodeBlockPreview: false }), true)
        assert.equal(inst.getActiveState().codeBlock, true)
      })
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
    }
  })

  test('toolbar tooltips show only high-value inline/history shortcuts and Mod+Shift+K / Mod+Shift+Enter work across task items and code blocks', async () => {
    const loader = createMarkdownEditorLoader(() => preloadMarkdownEditorRuntime())
    await withStatefulEditor('- [ ] Buy milk', { variant: 'document', loader }, async ({ host, pm, ref, getVal }) => {
      const boldBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Bold"]')!
      const h1Btn = host.querySelector<HTMLButtonElement>('button[aria-label="Heading 1"]')!
      const bulletBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Bullet list"]')!
      const taskBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Task list"]')!
      const linkBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Link"]')!
      const hrBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Horizontal rule"]')!
      assert.ok(boldBtn.title.startsWith('Bold ('))
      assert.ok(linkBtn.title.startsWith('Link (') && linkBtn.title.includes('K'))
      // Simple Markdown prefix blocks do not clutter toolbar tooltips with 3-key chords
      assert.equal(h1Btn.title, 'Heading 1')
      assert.equal(bulletBtn.title, 'Bullet list')
      assert.equal(taskBtn.title, 'Task list')
      assert.equal(hrBtn.title, 'Horizontal rule')

      // Mod+Shift+Enter toggles current task item checked <-> unchecked
      await actRender(() => ref.current!.focus('end'))
      await actEvent(
        pm,
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }),
      )
      assert.equal(getVal(), '- [x] Buy milk')
      await actEvent(
        pm,
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }),
      )
      assert.equal(getVal(), '- [ ] Buy milk')

      // Mod+Shift+K opens link popover and Mod+Shift+K inside input closes it
      await actEvent(
        pm,
        new KeyboardEvent('keydown', { key: 'K', code: 'KeyK', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }),
      )
      await waitForCondition(() => host.querySelector('.helmx-md-link-popover') !== null)
      const linkInput = host.querySelector<HTMLInputElement>('.helmx-md-link-popover input')!
      assert.ok(linkInput !== null)
      await actEvent(
        linkInput,
        new KeyboardEvent('keydown', { key: 'K', code: 'KeyK', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }),
      )
      await waitForCondition(() => host.querySelector('.helmx-md-link-popover') === null)
    })

    // Inside a code block: Mod+Shift+K is ignored, while Mod+Shift+Enter exits into a fresh paragraph below
    await withStatefulEditor('```ts\nconst x = 1\n```', { variant: 'document', loader }, async ({ host, pm, ref, getVal }) => {
      await actRender(() => ref.current!.focus('start'))
      assert.equal(ref.current!.getActiveState().codeBlock, true)
      const linkEv = new KeyboardEvent('keydown', {
        key: 'K',
        code: 'KeyK',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
      await actEvent(pm, linkEv)
      assert.equal(linkEv.defaultPrevented, false)
      assert.ok(host.querySelector('.helmx-md-link-popover') === null)

      const exitEv = new KeyboardEvent('keydown', {
        key: 'Enter',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
      await actEvent(pm, exitEv)
      assert.equal(exitEv.defaultPrevented, true)
      assert.equal(ref.current!.getActiveState().codeBlock, false)
      await actRender(() => ref.current!.insertText('After code'))
      assert.equal(getVal(), '```ts\nconst x = 1\n```\n\nAfter code')
    })

    // Plain paragraph: Mod+Alt+9 and Mod+Shift+Enter do not intercept; composer without toolbar ignores Mod+Shift+K
    await withStatefulEditor('hello', { variant: 'composer', toolbarVisible: false, loader }, async ({ pm, ref, getVal }) => {
      await actRender(() => ref.current!.focus('end'))
      const taskChordEv = new KeyboardEvent('keydown', {
        key: '9',
        code: 'Digit9',
        ctrlKey: true,
        altKey: true,
        bubbles: true,
        cancelable: true,
      })
      await actEvent(pm, taskChordEv)
      assert.equal(taskChordEv.defaultPrevented, false)
      assert.equal(getVal(), 'hello')

      const linkEv = new KeyboardEvent('keydown', {
        key: 'K',
        code: 'KeyK',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
      await actEvent(pm, linkEv)
      assert.equal(linkEv.defaultPrevented, false)
    })
  })

  test('document / slash-command menu triggers strictly on standalone empty lines, ignores paths, and inserts complex blocks', async () => {
    // Pure trigger guardrails
    const baseCtx = {
      textBeforeCursor: '/',
      textAfterCursor: '',
      hasSelection: false,
      isAtDocStart: false,
      isAtDocEnd: true,
      inStructuredBlock: false,
    }
    assert.equal(extractSlashCommandQuery(baseCtx), '')
    assert.equal(extractSlashCommandQuery({ ...baseCtx, textBeforeCursor: 'Intro\n/warn' }), 'warn')
    assert.equal(extractSlashCommandQuery({ ...baseCtx, textBeforeCursor: 'Intro\n/表格' }), '表格')
    // Paths, mid-line slashes, trailing text, spaces, selections, and structured blocks never trigger
    assert.equal(extractSlashCommandQuery({ ...baseCtx, textBeforeCursor: '/root/code' }), null)
    assert.equal(extractSlashCommandQuery({ ...baseCtx, textBeforeCursor: 'check /api' }), null)
    assert.equal(extractSlashCommandQuery({ ...baseCtx, textBeforeCursor: '/table ' }), null)
    assert.equal(extractSlashCommandQuery({ ...baseCtx, textBeforeCursor: '/table', textAfterCursor: ' tail' }), null)
    assert.equal(extractSlashCommandQuery({ ...baseCtx, hasSelection: true }), null)
    assert.equal(extractSlashCommandQuery({ ...baseCtx, inStructuredBlock: true }), null)

    assert.equal(filterMarkdownSlashCommands('表格', { allowUpload: false })[0]?.id, 'table')
    assert.equal(filterMarkdownSlashCommands('警告', { allowUpload: false })[0]?.id, 'alert-warning')
    assert.equal(filterMarkdownSlashCommands('upload', { allowUpload: false }).length, 0)
    assert.equal(filterMarkdownSlashCommands('upload', { allowUpload: true })[0]?.id, 'upload')

    const loader = createMarkdownEditorLoader(() => preloadMarkdownEditorRuntime())
    // 1) /warn -> GitHub Alert with caret in body paragraph (and exactly one slash menu is rendered)
    await withStatefulEditor('', { variant: 'document', loader }, async ({ host, pm, ref, getVal }) => {
      await actRender(() => ref.current!.insertText('/warn'))
      await waitForCondition(() => host.querySelector('[data-md-slash-menu="true"]') !== null)
      assert.equal(host.querySelectorAll('[data-md-slash-menu="true"]').length, 1)
      assert.equal(host.querySelectorAll('.helmx-md-toolbar [data-md-slash-menu="true"]').length, 0)
      await actKey(pm, 'Enter')
      await waitForCondition(() => host.querySelector('[data-md-slash-menu="true"]') === null)
      await actRender(() => ref.current!.insertText('Watch out'))
      assert.ok(getVal().includes('> [!WARNING]'))
      assert.ok(getVal().includes('> Watch out'))
    })

    // 2) /tab -> 3x3 table, and /etc/hosts closes silently without hijacking Enter
    await withStatefulEditor('', { variant: 'document', loader }, async ({ host, pm, ref, getVal }) => {
      await actRender(() => ref.current!.insertText('/tab'))
      await waitForCondition(() => host.querySelector('[data-md-slash-menu="true"]') !== null)
      await actKey(pm, 'Tab')
      await waitForCondition(() => host.querySelector('[data-md-slash-menu="true"]') === null)
      assert.ok(/\|\s*:?-+:?\s*\|\s*:?-+:?\s*\|\s*:?-+:?\s*\|/.test(getVal()), `expected 3x3 GFM table, got:\n${getVal()}`)
      assert.ok(host.querySelector('[data-md-table-bar="true"]') !== null)
    })

    // 3) /merm -> mermaid code block; /code -> opens CodeLanguagePicker; Esc dismisses; field variant stays off
    await withStatefulEditor('', { variant: 'document', loader }, async ({ host, pm, ref, getVal }) => {
      await actRender(() => ref.current!.insertText('/merm'))
      await waitForCondition(() => host.querySelector('[data-md-slash-menu="true"]') !== null)
      await actKey(pm, 'Enter')
      assert.equal(ref.current!.getActiveState().codeBlock, true)
      assert.equal(ref.current!.getActiveState().codeBlockLanguage, 'mermaid')
      assert.ok(getVal().startsWith('```mermaid'))
    })

    await withStatefulEditor('', { variant: 'document', loader }, async ({ host, pm, ref }) => {
      await actRender(() => ref.current!.insertText('/code'))
      await waitForCondition(() => host.querySelector('[data-md-slash-menu="true"]') !== null)
      await actKey(pm, 'Enter')
      await waitForCondition(() => host.querySelector('.helmx-md-lang-popover') !== null)
      assert.equal(ref.current!.getActiveState().codeBlock, true)
    })

    await withStatefulEditor('', { variant: 'document', loader }, async ({ host, pm, ref }) => {
      await actRender(() => ref.current!.insertText('/'))
      await waitForCondition(() => host.querySelector('[data-md-slash-menu="true"]') !== null)
      const menu = host.querySelector<HTMLElement>('[data-md-slash-menu="true"]')!
      assert.ok(menu.classList.contains('helmx-completion-popover'))
      assert.ok(menu.parentElement?.hasAttribute('data-radix-popper-content-wrapper') === true)
      assert.ok(menu.querySelector('.popover-header .helmx-kbd') !== null)
      assert.equal(menu.querySelectorAll('.helmx-md-quickpick-token').length, 0)
      assert.equal(menu.querySelectorAll('.helmx-completion-group').length, 2)
      assert.equal(menu.querySelectorAll('.helmx-completion-group-header').length, 2)
      assert.equal(menu.querySelectorAll('.popover-item-meta').length, 0)
      assert.ok(menu.querySelectorAll('.helmx-completion-item-hint').length >= 8)

      await actRender(() => ref.current!.insertText('warn'))
      await waitForCondition(() => menu.querySelector('.helmx-completion-query')?.textContent === '/warn')
      assert.equal(menu.querySelectorAll('.helmx-completion-group').length, 0)

      await actKey(pm, 'Escape')
      await waitForCondition(() => host.querySelector('[data-md-slash-menu="true"]') === null)

      await actRender(() => ref.current!.insertText('root/code'))
      assert.ok(host.querySelector('[data-md-slash-menu="true"]') === null)
    })

    await withStatefulEditor('', { variant: 'field', loader }, async ({ host, ref }) => {
      await actRender(() => ref.current!.insertText('/tab'))
      assert.ok(host.querySelector('[data-md-slash-menu="true"]') === null)
    })
  })

  test('table context bar enforces GFM header/last-row guards, syncs column alignment to Markdown, and Tab in last cell appends a row', async () => {
    const loader = createMarkdownEditorLoader(() => preloadMarkdownEditorRuntime())
    const initialTable = '| H1 | H2 |\n| --- | --- |\n| A1 | B1 |'
    await withStatefulEditor(initialTable, { variant: 'document', loader }, async ({ host, pm, ref, getVal }) => {
      await actRender(() => ref.current!.focus('start'))
      await waitForCondition(() => host.querySelector('[data-md-table-bar="true"]') !== null)
      const bar = host.querySelector<HTMLElement>('[data-md-table-bar="true"]')!

      // In header row (row 0): Insert row above & Delete row are disabled to protect GFM table_header_row
      const addRowAboveBtn = bar.querySelector<HTMLButtonElement>('button[aria-label="Insert row above"]')!
      const deleteRowBtn = bar.querySelector<HTMLButtonElement>('button[aria-label="Delete row"]')!
      assert.equal(addRowAboveBtn.disabled, true)
      assert.equal(deleteRowBtn.disabled, true)
      assert.equal(ref.current!.getActiveState().table?.inHeaderRow, true)

      // Move to last cell (B1) via focus('end') and verify Tab appends a new row automatically
      await actRender(() => ref.current!.focus('end'))
      assert.equal(ref.current!.getActiveState().table?.inHeaderRow, false)
      assert.equal(ref.current!.getActiveState().table?.rowCount, 2)
      const tabEv = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
      await actEvent(pm, tabEv)
      assert.equal(tabEv.defaultPrevented, true)
      assert.equal(ref.current!.getActiveState().table?.rowCount, 3)

      // Align column center while cursor is in a body cell: MUST sync header row so GFM serializes `:---:`
      const alignCenterBtn = bar.querySelector<HTMLButtonElement>('button[aria-label="Align column center"]')!
      await actClick(alignCenterBtn)
      assert.equal(ref.current!.getActiveState().table?.alignment, 'center')
      assert.ok(/:-+:/.test(getVal()), `expected centered column in Markdown, got:\n${getVal()}`)

      // Insert column right, then delete column
      await actClick(bar.querySelector('button[aria-label="Insert column right"]'))
      assert.equal(ref.current!.getActiveState().table?.colCount, 3)
      await actClick(bar.querySelector('button[aria-label="Delete column"]'))
      assert.equal(ref.current!.getActiveState().table?.colCount, 2)

      // Delete row removes one body row (3 -> 2), then deleting the last remaining body row cleanly deletes the table
      await actClick(bar.querySelector('button[aria-label="Delete row"]'))
      assert.equal(ref.current!.getActiveState().table?.rowCount, 2)
      await actClick(bar.querySelector('button[aria-label="Delete row"]'))
      await waitForCondition(() => host.querySelector('[data-md-table-bar="true"]') === null)
      assert.equal(ref.current!.getActiveState().table, null)
    })
  })

  test('in-document Find & Replace: pure helpers, WYSIWYG decorations/case/replace/1-step-undo/mermaid auto-expand, Source mode, and field/composer scope guard', async () => {
    // 1) Pure matching & cross-platform shortcut helpers (macOS Cmd+Option+F vs Win/Linux Ctrl+H)
    assert.deepEqual(findLiteralRangesInText('Foo foo FOO', 'foo', false), [
      { from: 0, to: 3 },
      { from: 4, to: 7 },
      { from: 8, to: 11 },
    ])
    assert.deepEqual(findLiteralRangesInText('Foo foo FOO', 'foo', true), [{ from: 4, to: 7 }])
    // Turkish `İ` expands from 1 -> 2 UTF-16 code units on `.toLowerCase()`; subsequent match offsets must stay exact
    const turkishText = 'İstanbul foo'
    const turkishHits = findLiteralRangesInText(turkishText, 'FOO', false)
    assert.deepEqual(turkishHits, [{ from: 9, to: 12 }])
    assert.equal(turkishText.slice(turkishHits[0]!.from, turkishHits[0]!.to), 'foo')
    assert.deepEqual(replaceAllInPlainText('Alpha alpha ALPHA', 'alpha', 'beta', false), {
      nextText: 'beta beta beta',
      count: 3,
    })
    assert.equal(extractFindSeedFromSelection('hello'), 'hello')
    assert.equal(extractFindSeedFromSelection('line1\nline2'), '')
    assert.equal(isFindShortcut({ key: 'f', metaKey: true, ctrlKey: false }, true), true)
    assert.equal(isFindShortcut({ key: 'f', metaKey: false, ctrlKey: true }, false), true)
    assert.equal(isReplaceShortcut({ key: 'f', metaKey: true, ctrlKey: false, altKey: true }, true), true)
    assert.equal(isReplaceShortcut({ key: 'h', metaKey: true, ctrlKey: false, altKey: false }, true), false)
    assert.equal(isReplaceShortcut({ key: 'h', metaKey: false, ctrlKey: true, altKey: false }, false), true)
    assert.equal(isPlainPasteShortcut({ key: 'v', metaKey: true, ctrlKey: false, shiftKey: true }, true), true)
    assert.equal(
      isPlainPasteShortcut({ key: 'v', metaKey: true, ctrlKey: false, shiftKey: true, altKey: true }, true),
      true,
    )
    assert.equal(isPlainPasteShortcut({ key: 'v', metaKey: false, ctrlKey: true, shiftKey: true }, false), true)

    const loader = createMarkdownEditorLoader(() => preloadMarkdownEditorRuntime())

    // 2) WYSIWYG Find & Replace: formatting toolbar stays pure (no Find button); open via Mod+F / handle.openFind
    await withStatefulEditor(
      'Alpha beta **Alpha**.\n\nalpha gamma Alpha.',
      { variant: 'document', loader },
      async ({ host, pm, ref, getVal }) => {
        assert.ok(
          host.querySelector('button[aria-label="Find & replace"]') === null,
          'formatting toolbar must stay pure formatting without a Find button',
        )
        await actEvent(
          pm,
          new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true }),
        )
        await waitForCondition(() => host.querySelector('[data-md-find-bar="true"]') !== null)

        const findBar = host.querySelector<HTMLElement>('[data-md-find-bar="true"]')!
        const findInput = findBar.querySelector<HTMLInputElement>('input[aria-label="Find text"]')!
        await actType(findInput, 'alpha')
        await waitForCondition(() => findBar.querySelector('.helmx-md-find-count')?.textContent === '1/4')
        assert.equal(pm.querySelectorAll('.helmx-md-find-match').length, 4)
        assert.equal(pm.querySelectorAll('.helmx-md-find-match--active').length, 1)

        // Toggle Match Case -> moves to lowercase `alpha` (1/1); toggle back -> stays on that match (3/4)
        const caseBtn = findBar.querySelector<HTMLButtonElement>('button[aria-label="Match case"]')!
        await actClick(caseBtn)
        await waitForCondition(() => findBar.querySelector('.helmx-md-find-count')?.textContent === '1/1')
        await actClick(caseBtn)
        await waitForCondition(() => findBar.querySelector('.helmx-md-find-count')?.textContent === '3/4')

        // Step next, wrap to 1/4, step prev wraps back to 4/4, step next returns to 1/4
        await actKey(findInput, 'Enter')
        assert.equal(findBar.querySelector('.helmx-md-find-count')?.textContent, '4/4')
        await actKey(findInput, 'Enter')
        assert.equal(findBar.querySelector('.helmx-md-find-count')?.textContent, '1/4')
        await actEvent(
          findInput,
          new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }),
        )
        assert.equal(findBar.querySelector('.helmx-md-find-count')?.textContent, '4/4')
        await actKey(findInput, 'Enter')
        assert.equal(findBar.querySelector('.helmx-md-find-count')?.textContent, '1/4')

        // Expand replace row and replace current with text containing the query (`AlphaX`) -> advances cleanly to next match
        await actClick(findBar.querySelector('button[aria-label="Toggle replace"]'))
        const replaceInput = findBar.querySelector<HTMLInputElement>('input[aria-label="Replacement text"]')!
        await actType(replaceInput, 'AlphaX')
        await actClick(
          [...findBar.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Replace')!,
        )
        assert.ok(getVal().startsWith('AlphaX beta'))

        // Replace All replaces all occurrences in ONE ProseMirror transaction -> single Undo restores them all
        await actType(findInput, 'alpha')
        await actType(replaceInput, 'Omega')
        const beforeReplaceAll = getVal()
        await actClick(
          [...findBar.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Replace all')!,
        )
        assert.equal(getVal().toLowerCase().includes('alpha'), false)
        assert.equal(getVal().split('Omega').length - 1, 4)

        await actClick(host.querySelector('button[aria-label="Undo"]'))
        assert.equal(getVal(), beforeReplaceAll, 'single Undo must revert the entire Replace All batch')

        // Escape closes find bar and clears highlights without bubbling to window
        let leakedEsc = false
        const onWindowEsc = (e: KeyboardEvent) => {
          if (e.key === 'Escape') leakedEsc = true
        }
        window.addEventListener('keydown', onWindowEsc)
        try {
          await actKey(findInput, 'Escape')
          await waitForCondition(() => host.querySelector('[data-md-find-bar="true"]') === null)
        } finally {
          window.removeEventListener('keydown', onWindowEsc)
        }
        assert.equal(leakedEsc, false)
        assert.equal(pm.querySelectorAll('.helmx-md-find-match').length, 0)
      },
    )

    // 3) Collapsed Mermaid preview code block auto-expands when navigating to a match inside it
    const withMermaid = 'Intro line\n\n```mermaid\ngraph TD\n  NeedleNode --> End\n```'
    let mermaidVal = withMermaid
    const mermaidRef = React.createRef<MarkdownEditorHandle>()
    function MermaidFindHarness() {
      const [v, setV] = React.useState(withMermaid)
      mermaidVal = v
      return (
        <MarkdownEditorHostProvider
          hasCodeBlockPreview={(lang) => lang === 'mermaid'}
          renderCodeBlockPreview={() => <div className="fake-mermaid-preview">diagram</div>}
        >
          <MarkdownEditor ref={mermaidRef} variant="document" value={v} onChange={setV} loader={loader} />
        </MarkdownEditorHostProvider>
      )
    }
    await withMountedRoot(<MermaidFindHarness />, async ({ host }) => {
      await waitForCondition(() => host.querySelector('.helmx-md-codeblock-pre') !== null)
      const preBefore = host.querySelector<HTMLElement>('.helmx-md-codeblock-pre')!
      assert.ok(preBefore.classList.contains('helmx-md-codeblock-pre--collapsed'))

      await actRender(() => {
        mermaidRef.current!.openFind({ replace: false })
      })
      await waitForCondition(() => host.querySelector('[data-md-find-bar="true"]') !== null)
      const findInput = host.querySelector<HTMLInputElement>('input[aria-label="Find text"]')!
      await actType(findInput, 'NeedleNode')
      await waitForCondition(() => host.querySelector('.helmx-md-find-count')?.textContent === '1/1')
      assert.equal(
        preBefore.classList.contains('helmx-md-codeblock-pre--collapsed'),
        false,
        'navigating to a match inside a collapsed preview code block must auto-expand its source',
      )
      assert.ok(mermaidVal.includes('NeedleNode'))
    })

    // 4) Source mode Find & Replace works on textarea via imperative openFind({ replace: true })
    await withStatefulEditor(
      'foo bar foo',
      { variant: 'document', defaultMode: 'source', loader },
      async ({ host, ref, getVal }) => {
        await actRender(() => {
          ref.current!.openFind({ replace: true })
        })
        await waitForCondition(() => host.querySelector('[data-md-find-bar="true"]') !== null)
        const findBar = host.querySelector<HTMLElement>('[data-md-find-bar="true"]')!
        await actType(findBar.querySelector<HTMLInputElement>('input[aria-label="Find text"]')!, 'foo')
        assert.equal(findBar.querySelector('.helmx-md-find-count')?.textContent, '1/2')
        await actType(findBar.querySelector<HTMLInputElement>('input[aria-label="Replacement text"]')!, 'baz')
        await actClick(
          [...findBar.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Replace all')!,
        )
        assert.equal(getVal(), 'baz bar baz')
      },
      '.helmx-md-source-textarea',
    )

    // 5) Scope guard: field & composer variants do NOT render or open Find & Replace by default
    await withStatefulEditor('hello world', { variant: 'field', loader }, async ({ host, pm }) => {
      assert.ok(host.querySelector('button[aria-label="Find & replace"]') === null)
      const findEv = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true })
      await actEvent(pm, findEv)
      assert.ok(host.querySelector('[data-md-find-bar="true"]') === null)
    })
  })

  test('Link Popover supports Display Text editing (preserving rich marks when unchanged) and delegates Open Link to onLinkClick', async () => {
    const loader = createMarkdownEditorLoader(() => preloadMarkdownEditorRuntime())
    const openedHrefs: string[] = []

    // 1) Empty selection with URL + Display Text inserts `[Docs](./docs.md)`, and Open Link delegates to onLinkClick
    await withStatefulEditor(
      '',
      {
        variant: 'document',
        loader,
        onLinkClick: (href) => openedHrefs.push(href),
      },
      async ({ host, ref, getVal }) => {
        await actClick(host.querySelector('button[aria-label="Link"]'))
        await waitForCondition(() => host.querySelector('.helmx-md-link-popover') !== null)
        const pop = host.querySelector<HTMLElement>('.helmx-md-link-popover')!
        const inputs = [...pop.querySelectorAll<HTMLInputElement>('input')]
        assert.equal(inputs.length, 2)
        await actType(inputs[0]!, './docs.md')
        await actType(inputs[1]!, 'Project Docs')
        await actClick(
          [...pop.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Apply')!,
        )
        await waitForCondition(() => host.querySelector('.helmx-md-link-popover') === null)
        assert.equal(getVal(), '[Project Docs](./docs.md)')

        // Move caret into the link, re-open Popover, verify both URL and Display Text prefill, and click Open Link
        await actRender(() => ref.current!.focus('start'))
        await actClick(host.querySelector('button[aria-label="Link"]'))
        await waitForCondition(() => host.querySelector('.helmx-md-link-popover') !== null)
        const pop2 = host.querySelector<HTMLElement>('.helmx-md-link-popover')!
        const inputs2 = [...pop2.querySelectorAll<HTMLInputElement>('input')]
        assert.equal(inputs2[0]!.value, './docs.md')
        assert.equal(inputs2[1]!.value, 'Project Docs')
        const openBtn = pop2.querySelector<HTMLButtonElement>('button[aria-label="Open link"]')!
        assert.ok(openBtn !== null)
        await actClick(openBtn)
        await waitForCondition(() => host.querySelector('.helmx-md-link-popover') === null)
        assert.deepEqual(openedHrefs, ['./docs.md'])
      },
    )

    // 2) Editing an existing link's URL without editing Display Text preserves inner rich marks (`**bold**`)
    await withWysiwygRuntime('[**bold** word](https://old.example)', {}, (editor) => {
      editor.focus('start')
      const ctx = editor.getLinkContext()
      assert.equal(ctx.href, 'https://old.example')
      assert.equal(ctx.text, 'bold word')

      editor.setLink('https://new.example', { text: 'bold word', replaceText: false })
      assert.equal(editor.getMarkdown(), '[**bold** word](https://new.example)')

      // Explicitly editing display text updates the label
      editor.setLink('https://new.example', { text: 'Renamed', replaceText: true })
      assert.ok(editor.getMarkdown().includes('[**Renamed**](https://new.example)') || editor.getMarkdown().includes('[Renamed](https://new.example)'))
    })
  })

  test('Mod+Shift+V plain-text paste bypasses Markdown auto-parsing while normal paste still parses Markdown', async () => {
    const mdSample = '# Heading\n\n- bullet'

    // Normal paste parses Markdown into heading + bullet list
    await withWysiwygRuntime('', {}, (editor, mount) => {
      const pm = mount.querySelector<HTMLElement>('.helmx-md-prosemirror')!
      editor.focus('start')
      dispatchPaste(pm, mdSample)
      assert.ok(pm.querySelector('h1') !== null, 'normal paste should parse Markdown heading')
      assert.ok(pm.querySelector('ul li') !== null, 'normal paste should parse Markdown list')
    })

    // Mod+Shift+V keydown immediately followed by paste inserts literal plain text without creating H1/UL nodes
    await withWysiwygRuntime('', {}, (editor, mount) => {
      const pm = mount.querySelector<HTMLElement>('.helmx-md-prosemirror')!
      editor.focus('start')
      pm.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'V',
          code: 'KeyV',
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      )
      dispatchPaste(pm, mdSample)
      assert.ok(pm.querySelector('h1') === null, 'Mod+Shift+V paste must NOT convert `# Heading` into an <h1> node')
      assert.ok(pm.querySelector('ul') === null, 'Mod+Shift+V paste must NOT convert `- bullet` into a <ul> node')
      assert.ok(pm.textContent?.includes('# Heading'))
      assert.ok(pm.textContent?.includes('- bullet'))
    })
  })
})
