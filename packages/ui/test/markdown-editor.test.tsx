import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, test } from 'vitest'
import { deferred } from '@helmx/test-kit'
import {
  GITHUB_ALERT_ICONS, GITHUB_ALERT_KINDS,
  Field, KeepAliveBoundary, MarkdownEditor, MarkdownEditorHostProvider, UiLocaleProvider,
  createMarkdownEditorLoader, isGitHubAlertKind, isMarkdownFenceClose, matchMarkdownFenceOpen,
  preloadMarkdownEditorRuntime, resolveHighlightLanguage, splitHighlightedHtmlLines,
  type MarkdownEditorHandle, type MarkdownEditorKeyContext, type MarkdownEditorRuntime,
  type MarkdownWysiwygEditorInstance, type MarkdownWysiwygEditorOptions,
} from '../src/index.js'
import { extractCodeHighlightSpans } from '../src/primitives/markdown-editor/code-highlight.js'
import { extractSlashCommandQuery, filterMarkdownSlashCommands, hasTrailingDoubleBraceTrigger } from '../src/primitives/markdown-editor/config.js'
import { extractFindSeedFromSelection, findLiteralRangesInText, isFindShortcut, isPlainPasteShortcut, isReplaceShortcut, replaceAllInPlainText } from '../src/primitives/markdown-editor/find-replace.js'
import { applyInlineMarkToSource, applyLinkToSource, resolveEditorKeyIntent } from '../src/primitives/markdown-editor/keymap.js'
import { hasSemanticRichHtml, isSingleHttpUrl, looksLikeMarkdownText, postProcessSerializedMarkdown, preProcessMarkdownForParse } from '../src/primitives/markdown-editor/round-trip.js'
import {
  q, qa,
  actClick, actKey, actMouse, actRender, actType, assertExcludesAll, assertIncludesAll,
  buttonByText, resetHappyDom, settle, waitForCondition, withMountedRoot,
} from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

const waitQ = (r: ParentNode, s: string) => waitForCondition(() => q(r, s) !== null)
const waitNoQ = (r: ParentNode, s: string) => waitForCondition(() => q(r, s) === null)
const preloadLoader = () => createMarkdownEditorLoader(() => preloadMarkdownEditorRuntime())
const actAsync = (fn: () => void) => actRender(async () => { fn(); await Promise.resolve() })
const countHtmlAtoms = (m: HTMLElement) => qa(m, '[data-type="html"]').length

type ProbeOpts = Partial<Omit<MarkdownWysiwygEditorOptions, 'container' | 'initialMarkdown'>>

async function withWysiwygRuntime<T>(markdown: string, options: ProbeOpts, probe: (ed: MarkdownWysiwygEditorInstance, m: HTMLElement) => T | Promise<T>): Promise<T> {
  const runtime = await preloadMarkdownEditorRuntime()
  const container = document.body.appendChild(document.createElement('div'))
  const ed = await runtime.createMarkdownWysiwygEditor({ container, initialMarkdown: markdown, onUserMarkdownChange: () => {}, ...options })
  try { return await probe(ed, container) } finally { ed.destroy(); container.remove() }
}
const roundTrip = (md: string, opts: ProbeOpts = {}) => withWysiwygRuntime(md, opts, (ed) => ed.getMarkdown())

function dispatchPaste(target: HTMLElement, plain: string, html = ''): void {
  const evt = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(evt, 'clipboardData', { value: { files: [], items: [], getData: (t: string) => (t === 'text/plain' ? plain : t === 'text/html' ? html : '') } })
  target.dispatchEvent(evt)
}

interface EditorCtx {
  host: HTMLElement; pm: HTMLElement; ref: React.RefObject<MarkdownEditorHandle | null>
  getVal: () => string; setVal: (n: string) => Promise<void>
  edit: (md: string) => Promise<void>; ins: (t: string) => Promise<void>; focus: (p: 'start' | 'end') => Promise<void>
}

async function withStatefulEditor<T>(
  initial: string,
  props: Omit<Partial<React.ComponentProps<typeof MarkdownEditor>>, 'value' | 'onChange' | 'ref'>,
  fn: (ctx: EditorCtx) => Promise<T> | T,
  readySelector: string | null = '.helmx-md-prosemirror',
  wrap: (editor: React.ReactElement) => React.ReactElement = editor => editor,
): Promise<T> {
  const ref = React.createRef<MarkdownEditorHandle>()
  let latest = initial, setState!: (n: string) => void
  function Harness() {
    const [val, setVal] = React.useState(initial)
    latest = val; setState = (n) => { latest = n; setVal(n) }
    return wrap(<MarkdownEditor ref={ref} variant="document" {...props} value={val} onChange={setState} />)
  }
  return withMountedRoot(<Harness />, async ({ host }) => {
    if (readySelector) await waitForCondition(() => q(host, readySelector) !== null && ref.current !== null)
    return fn({
      host, pm: q(host, '.helmx-md-prosemirror')!, ref, getVal: () => latest,
      setVal: (n) => actAsync(() => setState(n)), edit: (md) => actAsync(() => ref.current!.applyMarkdownEdit(md)),
      ins: (t) => actRender(() => ref.current!.insertText(t)), focus: (p) => actAsync(() => ref.current!.focus(p)),
    })
  })
}

async function withKeepAliveEditor(
  initial: string,
  fn: (ctx: { host: HTMLElement; ref: React.RefObject<MarkdownEditorHandle | null>; stats: { createCalls: number; destroyCalls: number }; getVal: () => string; setActive: (a: boolean) => void; setMounted: (m: boolean) => void }) => Promise<void>,
) {
  const real = await preloadMarkdownEditorRuntime(), stats = { createCalls: 0, destroyCalls: 0 }
  const loader = createMarkdownEditorLoader(async () => ({
    ...real,
    createMarkdownWysiwygEditor: async (opts) => {
      stats.createCalls += 1
      const inst = await real.createMarkdownWysiwygEditor(opts)
      return { ...inst, destroy: () => { stats.destroyCalls += 1; inst.destroy() } }
    },
  }))
  let setActive!: (a: boolean) => void, setMounted!: (m: boolean) => void
  function Boundary({ children }: React.PropsWithChildren) {
    const [active, sa] = React.useState(true), [mounted, sm] = React.useState(true)
    setActive = sa
    setMounted = sm
    return mounted ? <KeepAliveBoundary active={active}>{children}</KeepAliveBoundary> : null
  }
  await withStatefulEditor(initial, { loader }, ctx => fn({ ...ctx, stats, setActive, setMounted }), undefined,
    editor => <Boundary>{editor}</Boundary>)
}

async function withMermaidEditor(
  initial: string,
  opts: { readySelector: string; loader?: ReturnType<typeof preloadLoader> },
  fn: (ctx: { host: HTMLElement; ref: React.RefObject<MarkdownEditorHandle | null>; getVal: () => string }) => Promise<void>,
) {
  await withStatefulEditor(initial, { loader: opts.loader }, fn, opts.readySelector, editor => (
    <MarkdownEditorHostProvider hasCodeBlockPreview={(l) => l === 'mermaid'} renderCodeBlockPreview={({ language, code }) => <div className="test-mermaid-diagram" data-lang={language}>{`DIAGRAM:${code}`}</div>}>
      {editor}
    </MarkdownEditorHostProvider>
  ))
}

describe('MarkdownEditor round-trip through the production WYSIWYG runtime & helpers', () => {
  test('preserves CommonMark, GFM tables, task lists, relative links, mermaid fences, and GitHub Alerts', async () => {
    const sample = [
      '# Heading 1\n\n## Heading 2\n\nParagraph with **bold**, *italic*, ~~strike~~, `inline code`, and [arch](./arch.md#sec).',
      '> [!NOTE]\n> Note alert content.', '> [!TIP]\n> Tip alert content.', '> [!IMPORTANT]\n> Important alert content.',
      '> [!WARNING]\n> Warning alert with **bold**.', '> [!CAUTION]\n> Caution alert content.',
      '```mermaid\nflowchart TD\n  A[Start] --> B[Done]\n```', '```markdown\n> \\[!WARNING]\n```',
      '- [ ] Pending item\n- [x] Completed item', '| Name | Count |\n| :--- | ---: |\n| alpha | 42 |', '---',
    ].join('\n\n')
    const out = await roundTrip(sample)
    assertIncludesAll(out, ['> [!NOTE]', '> [!TIP]', '> [!IMPORTANT]', '> [!WARNING]', '> [!CAUTION]', '```markdown\n> \\[!WARNING]\n```', '```mermaid\nflowchart TD\n  A[Start] --> B[Done]\n```', '- [ ] Pending item', '- [x] Completed item'])
    assertExcludesAll(out, ['> \\[!NOTE]', '> \\[!TIP]', '> \\[!IMPORTANT]', '> \\[!CAUTION]'])
    assert.match(out, /\|\s*Name\s*\|\s*Count\s*\|/)
    assert.equal(await roundTrip(out), out)
    assert.equal(postProcessSerializedMarkdown('> > \\[!TIP\\]\n> > nested'), '> > [!TIP]\n> > nested')
  })

  test('mixed backtick runs and quoted fences shield only matching code spans during both passes', () => {
    const markdown = [
      '``x ` {{inside}} y`` {{outside}} ` {{after}}',
      '> ~~~text',
      '> {{fenced}}',
      '> ~~~',
      'plain',
      '  {{indented}}',
    ].join('\n')
    const result = preProcessMarkdownForParse(markdown, { promptSafe: true, hardBreakStyle: 'newline' })
    assert.deepEqual([...result.slotRestoreMap.values()], ['{{outside}}', '{{after}}', '  ', '{{indented}}'])
    assert.ok(result.markdown.includes('``x ` {{inside}} y``') && result.markdown.includes('> {{fenced}}'))
    assert.equal(postProcessSerializedMarkdown('``a ` \\<x>`` \\<y>\n> ~~~\n> \\<z>\n> ~~~', { promptSafe: true }),
      '``a ` \\<x>`` <y>\n> ~~~\n> \\<z>\n> ~~~')
  })

  test('round-trips all 5 {{...}} template slot syntaxes without backslash or autolink corruption', async () => {
    const sample = [
      'Inspect {{target}} in {{dir@directory?}} and {{entry@file}}',
      'Run on {{host@node}} with {{agent@profile=coder}} and {{reviewer@model=tier/reviewer}}',
      'Mode {{mode:fast|thorough|audit}} with {{notes?}} and {{var_name=a*b}}',
      'Links {{url=https://example.com/a_b?x=1}} and {{mail=user@example.com}}',
      'Keep inline code `{{dir\\@directory?}}` untouched.',
    ].join('\n\n')
    assert.equal(await roundTrip(sample), sample)
  })

  test('promptSafe keeps XML-like tags as editable text and keeps standalone [label] unescaped', async () => {
    const r1 = await withWysiwygRuntime('<instructions>\n1. X\n</instructions>', { promptSafe: true }, (ed, m) => ({ md: ed.getMarkdown(), atoms: countHtmlAtoms(m), ols: qa(m, '.helmx-md-prosemirror ol').length }))
    assert.ok(r1.atoms === 0 && r1.ols === 1 && !r1.md.includes('\\<') && r1.md.startsWith('<instructions>\n') && r1.md.endsWith('\n</instructions>'))
    assert.equal(await roundTrip(r1.md, { promptSafe: true }), r1.md)

    const inline = '<role>\nYou are an architectural reviewer.\n</role>\n\nCheck <USER_REQUEST> and <context id="main"> carefully.\nTag [PRIORITY] and item[0] stay unescaped, while [docs](./README.md) stays a real link.\n\n```xml\n<raw_code_block>[keep]</raw_code_block>\n```'
    const r2 = await withWysiwygRuntime(inline, { promptSafe: true }, (ed, m) => ({ md: ed.getMarkdown(), atoms: countHtmlAtoms(m) }))
    assert.deepEqual([r2.atoms, r2.md], [0, inline])
  })

  test('preserves trailing newline state, newline hardBreakStyle, and empty list item round-trip', async () => {
    for (const s of ['', 'hello **world**', 'hello **world**\n']) assert.equal(await roundTrip(s), s)
    const log = 'ERROR: connection refused\n  at connect (net.ts:12:4)\n  at main (index.ts:3:1)'
    const logOut = await roundTrip(log, { hardBreakStyle: 'newline', promptSafe: true })
    assert.ok(logOut === log && !logOut.includes('\\') && !logOut.includes('&#x20;'))

    for (const [src, opts, exp] of [
      ['Ask @alice&#x20;', { hardBreakStyle: 'newline' as const, preserveTrailingNewline: false }, 'Ask @alice '],
      ['Ask @alice &#x20;&#x09;', { promptSafe: true, preserveTrailingNewline: false }, 'Ask @alice  \t'],
      ['Keep inline `@alice&#x20;` and literal \\&#x20;', { promptSafe: true, hardBreakStyle: 'newline' as const, preserveTrailingNewline: false }, 'Keep inline `@alice&#x20;` and literal \\&#x20;'],
      ['```txt\nAsk @alice&#x20;\n```', { promptSafe: true, hardBreakStyle: 'newline' as const, preserveTrailingNewline: false }, '```txt\nAsk @alice&#x20;\n```'],
    ] as const) assert.equal(postProcessSerializedMarkdown(src, opts), exp)

    for (const [src, promptSafe, exp] of [
      ['* a\n*\n* b\n', false, '- a\n-\n- b\n'], ['1. a\n2.\n3. b\n', false, '1. a\n2.\n3. b\n'],
      ['- [ ] todo\n- [ ] <br />\n', false, '- [ ] todo\n- [ ] <br />\n'], ['- a\n-\n- b\n', true, '- a\n-\n- b\n'],
    ] as const) {
      const out = await roundTrip(src, { promptSafe })
      assert.ok(out === exp && (src.includes('<br') || !out.includes('<br')))
    }
    assert.equal((await roundTrip('first\n\nsecond\n', { promptSafe: true })).includes('<br'), false)
  })

  test('deduplicates concurrent runtime loads, preloads runtime, and extracts highlight.js spans cleanly', async () => {
    let calls = 0, failFirst = true
    const real = await preloadMarkdownEditorRuntime()
    assert.equal(typeof real.createMarkdownWysiwygEditor, 'function')
    const loader = createMarkdownEditorLoader(async () => { calls += 1; if (failFirst) throw new Error('chunk load error'); return real as MarkdownEditorRuntime })
    await assert.rejects(() => loader.load(), /chunk load error/)
    assert.equal(calls, 1)
    failFirst = false
    const [r1, r2] = await Promise.all([loader.load(), loader.load()])
    assert.ok(r1 === r2); assert.equal(calls, 2)

    const ts = extractCodeHighlightSpans('export const count: number = 42 // comment\nconst label = "a & b <c>"', 'typescript')
    for (const tok of ['keyword', 'number', 'comment', 'string']) assert.ok(ts.some((s) => s.token === tok && s.className === `helmx-md-hljs-${tok}`))
    for (const [code, lang, tokens] of [
      ['FROM node:22-alpine\nRUN npm ci', 'docker', ['keyword']], ['syntax = "proto3";\nmessage Ping { string id = 1; }', 'proto', ['keyword', 'string']],
      ['<template><div class="box">hi</div></template>', 'vue', []], ['cmake_minimum_required(VERSION 3.20)\nproject(Demo)', 'cmake', ['keyword']],
      ['final count = 42;\nvoid main() {}', 'dart', ['keyword', 'number']], ['defmodule Demo do\n  def run, do: :ok\nend', 'ex', ['keyword']],
      ['plugins { id "java" }\nfinal ver = 1', 'gradle', ['string']], ['{ pkgs }: let x = 1; in pkgs.hello', 'nix', ['keyword']],
      ['object Main { val n: Int = 7 }', 'scala', ['keyword', 'number']],
    ] as const) {
      const spans = extractCodeHighlightSpans(code, lang)
      assert.ok(spans.length > 0 && tokens.every((tok) => spans.some((s) => s.token === tok)), `spans for ${lang}`)
    }
    for (const [c, l] of [['graph TD; A-->B', 'mermaid'], ['plain text', ''], ['custom', 'nonexistent-lang-xyz']] as const) assert.deepEqual(extractCodeHighlightSpans(c, l), [])
  })
})

describe('MarkdownEditor SSR & DOM interactions', () => {
  test('renders document, field, and composer variants safely via SSR renderToString in en and zh-CN', () => {
    const docEn = renderToString(<MarkdownEditor variant="document" value="# Doc" onChange={() => {}} enableTemplateSlotInserter footerSlot={<span>Footer hint</span>} />)
    assertIncludesAll(docEn, ['helmx-md-root--document', 'WYSIWYG', 'Source', 'Insert variable', 'Footer hint'])
    assertExcludesAll(docEn, ['<select', 'type="search"'])

    const fieldZh = renderToString(<UiLocaleProvider locale="zh-CN"><Field label="系统提示词" error="必填项" required><MarkdownEditor variant="field" defaultMode="source" value="你好 {{目标}}" onChange={() => {}} enableTemplateSlotInserter /></Field></UiLocaleProvider>)
    assertIncludesAll(fieldZh, ['helmx-md-root--field', '所见即所得', '源码', '插入变量', 'aria-invalid="true"'])
    assertExcludesAll(fieldZh, ['<select'])

    const comp = renderToString(<MarkdownEditor variant="composer" value="" placeholder="Ask anything..." onChange={() => {}} />)
    assertIncludesAll(comp, ['helmx-md-root--composer']); assertExcludesAll(comp, ['helmx-md-toolbar'])
  })

  test('wires FieldContext in field variant, syncs controlled resets without false onChange', async () => {
    const emitted: string[] = [], ref = React.createRef<MarkdownEditorHandle>()
    const tree = (val: string) => <Field label="Prompt template" hint="Supports slots" error="Missing required text" required><MarkdownEditor ref={ref} variant="field" value={val} placeholder="Write prompt..." promptSafe highlightTemplateSlots onChange={(n) => emitted.push(n)} /></Field>
    await withMountedRoot(tree('Hello {{dir@directory?}} and {{env:dev|prod}}'), async ({ host, rerender }) => {
      await waitQ(host, '.helmx-md-prosemirror')
      const pm = q(host, '.helmx-md-prosemirror')!, label = q<HTMLLabelElement>(host, 'label')!
      assert.ok(emitted.length === 0 && label.htmlFor !== '' && pm.getAttribute('id') === label.htmlFor && (pm.getAttribute('aria-describedby') ?? '').length > 0)
      assert.deepEqual([pm.getAttribute('aria-invalid'), pm.getAttribute('aria-required'), qa(host, '.helmx-md-slot-pill').map((p) => p.textContent)], ['true', 'true', ['{{dir@directory?}}', '{{env:dev|prod}}']])

      await rerender(tree(''))
      assert.deepEqual([emitted, ref.current?.getMarkdown(), pm.getAttribute('data-empty')], [[], '', 'true'])
      await rerender(tree('Recalled history line'))
      assert.deepEqual([emitted, ref.current?.getMarkdown()], [[], 'Recalled history line'])

      await actRender(() => ref.current?.setMode('wysiwyg')); await rerender(tree(''))
      await actRender(() => ref.current?.insertText('Draft X'))
      assert.equal(emitted.at(-1), 'Draft X')
      const nBefore = emitted.length
      await rerender(tree('Draft X')); await rerender(tree(''))
      assert.deepEqual([ref.current?.getMarkdown(), pm.textContent?.trim()], ['', ''])
      await rerender(tree('Draft X'))
      assert.ok(emitted.length === nBefore && ref.current?.getMarkdown() === 'Draft X' && pm.textContent?.includes('Draft X'))

      await actRender(() => ref.current?.setMode('source'))
      const ta = q<HTMLTextAreaElement>(host, 'textarea.helmx-md-source-textarea')!
      assert.deepEqual([ta.value, ta.getAttribute('id')], ['Draft X', label.htmlFor])
    })
  })

  test('promptSafe prefills keep trailing spaces through both setMarkdown and applyMarkdownEdit', () =>
    withStatefulEditor('', { variant: 'composer', promptSafe: true, hardBreakStyle: 'newline', loader: preloadLoader() }, async ({ host, ref, setVal, edit }) => {
      await setVal('/grep ')
      assert.ok(ref.current?.getMarkdown() === '/grep ' && q(host, '.helmx-md-prosemirror')?.textContent?.endsWith('/grep '))
      await edit('Deploy {{dir@directory?}} '); assert.equal(ref.current?.getMarkdown(), 'Deploy {{dir@directory?}} ')
      await actRender(() => ref.current!.applyMarkdownEdit('Line one  \n')); assert.equal(ref.current?.getMarkdown(), 'Line one\n')
    }),
  )

  test('composer intercepts plain Enter outside blocks, allows inside lists, handles Shift+Enter/paste', async () => {
    let submitCount = 0
    const seen: MarkdownEditorKeyContext[] = []
    const onEditorKeyDown = (e: KeyboardEvent, ctx: MarkdownEditorKeyContext) => {
      seen.push(ctx)
      if (e.key === 'Enter' && !e.shiftKey && !ctx.inStructuredBlock) { e.preventDefault(); submitCount += 1; return true }
      return false
    }
    await withStatefulEditor('', { variant: 'composer', promptSafe: true, onEditorKeyDown }, async ({ pm, ref, getVal, ins }) => {
      await ins('First line'); assert.equal(getVal(), 'First line')
      await actKey(pm, 'Enter'); assert.deepEqual([submitCount, getVal()], [1, 'First line'])
      await actKey(pm, 'Enter', { shiftKey: true }); await ins('Second line')
      assert.ok(getVal() === 'First line\nSecond line' && !getVal().includes('\\'))
      await ins(' /plan')
      assert.deepEqual([getVal(), ref.current?.getCursorContext().textBeforeCursor], ['First line\nSecond line /plan', 'First line\nSecond line /plan'])
      await actRender(() => ref.current?.replaceBeforeCursor(5, 'expanded-command'))
      assert.equal(getVal(), 'First line\nSecond line expanded-command')
      await ins(' @al'); await actRender(() => ref.current?.replaceBeforeCursor(3, '@alice '))
      assert.ok(getVal() === 'First line\nSecond line expanded-command @alice ' && !getVal().includes('&#x20;'))
      await actRender(() => dispatchPaste(pm, '\nlog line A\n  log line B'))
      assert.equal(getVal(), 'First line\nSecond line expanded-command @alice \nlog line A\n  log line B')
    })
    await withStatefulEditor('- item one', { variant: 'composer', onEditorKeyDown }, async ({ pm, ref, focus }) => {
      await focus('end'); assert.equal(ref.current?.getCursorContext().inStructuredBlock, true)
      await actKey(pm, 'Enter'); assert.equal(submitCount, 1)
    })
  })

  test('enableTemplateSlotInserter supports {{ quick-pick & toolbar builder in WYSIWYG and Source', () =>
    withStatefulEditor('', { variant: 'field', enableTemplateSlotInserter: true, highlightTemplateSlots: true }, async ({ host, pm, ref, getVal, ins }) => {
      await ins('Deploy {{'); await waitQ(host, '.helmx-md-quickpick')
      for (let i = 0; i < 4; i += 1) await actKey(pm, 'ArrowDown')
      await actKey(pm, 'Enter')
      assert.ok(getVal() === 'Deploy {{dir@directory}}' && q(host, '.helmx-md-quickpick') === null)

      await actRender(() => ref.current?.setMode('source'))
      await actClick(q(host, '.helmx-md-slot-trigger')); await waitQ(host, '.helmx-md-slot-popover')
      const inp = q<HTMLInputElement>(host, '.helmx-md-slot-popover input')!
      await actType(inp, 'branch_name')
      await waitForCondition(() => q(host, '.helmx-md-slot-preview')?.textContent === '{{branch_name}}')
      await actKey(inp, 'Enter')
      await waitForCondition(() => getVal().includes('{{branch_name}}'))
    }),
  )

  test('code_block NodeView renders StandardCodeBlock header and live highlight.js decorations', () =>
    withStatefulEditor('```ts\nexport const answer: number = 42\n```', { variant: 'document' }, async ({ host, ref, getVal }) => {
      const langBtn = q<HTMLButtonElement>(host, '.helmx-md-codeblock-lang-btn')!, wrapBtn = q<HTMLButtonElement>(host, '.helmx-md-codeblock-wrap-btn')!
      const copyBtn = q<HTMLButtonElement>(host, '.helmx-md-codeblock-copy-btn')!, pre = q(host, '.helmx-md-codeblock-pre')!
      assert.ok(q(host, '.helmx-md-codeblock-mode-btn') === null)
      assert.deepEqual(
        qa(host, '.helmx-md-codeblock-actions > button').map((b) => b.className),
        ['helmx-md-codeblock-action-btn helmx-md-codeblock-wrap-btn', 'helmx-md-codeblock-action-btn helmx-md-codeblock-copy-btn'],
      )
      assert.ok(langBtn.textContent === 'ts' && wrapBtn.getAttribute('aria-pressed') === 'false' && q(host, '.helmx-md-hljs-keyword') && q(host, '.helmx-md-hljs-number'))

      await actClick(wrapBtn); assert.ok(wrapBtn.getAttribute('aria-pressed') === 'true' && pre.classList.contains('helmx-md-codeblock-pre--wrap'))
      await actClick(copyBtn); await waitForCondition(() => copyBtn.getAttribute('data-copied') === 'true')

      await actClick(langBtn); await waitQ(host, '.helmx-md-lang-popover')
      const search = q<HTMLInputElement>(host, '.helmx-md-lang-popover input')!
      await actType(search, 'python'); await actKey(search, 'Enter')
      await waitForCondition(() => langBtn.textContent === 'python')
      assert.deepEqual([getVal(), ref.current?.getActiveState().codeBlock, ref.current?.getActiveState().codeBlockLanguage], ['```python\nexport const answer: number = 42\n```', true, 'python'])

      await actRender(() => ref.current?.setCodeBlockLanguage(undefined, 'dockerfile'))
      assert.deepEqual([langBtn.textContent, getVal()], ['dockerfile', '```dockerfile\nexport const answer: number = 42\n```'])
    }, '.helmx-md-codeblock'),
  )

  test('MarkdownEditorHostProvider renders embedded mermaid preview and decorates GitHub Alerts', () =>
    withMermaidEditor('Intro paragraph.\n\n> [!WARNING]\n> Watch out for cycles.\n\n```mermaid\ngraph TD\n  A --> B\n```', { readySelector: '.test-mermaid-diagram' }, async ({ host, ref }) => {
      const actionClasses = () => qa(host, '.helmx-md-codeblock-actions > button').map((b) => b.className)
      const alertEl = q(host, 'blockquote.helmx-md-alert--warning')!
      assert.equal(alertEl.getAttribute('data-alert-type'), 'warning')
      const alertIcon = q(alertEl, '.helmx-md-alert-icon')!, alertMarker = q(alertEl, '.helmx-md-alert-marker')!
      assert.ok(alertIcon.getAttribute('aria-hidden') === 'true' && q(alertIcon, 'svg') !== null && alertIcon.textContent === '')
      assert.equal(alertMarker.textContent, '[!WARNING]')
      assert.equal(alertMarker.getAttribute('data-alert-label'), null)
      assert.equal(q(alertEl, 'p')!.textContent, '[!WARNING] Watch out for cycles.')
      const pre = q(host, '.helmx-md-codeblock-pre')!, modeBtn = q<HTMLButtonElement>(host, '.helmx-md-codeblock-mode-btn')!
      assert.ok(q(host, '.helmx-md-codeblock-code')!.isConnected && pre.classList.contains('helmx-md-codeblock-pre--collapsed') && q(host, '.test-mermaid-diagram')?.textContent === 'DIAGRAM:graph TD\n  A --> B'); assert.equal(modeBtn.textContent, 'Code')
      assert.deepEqual(actionClasses(), ['helmx-md-codeblock-mode-btn', 'helmx-md-codeblock-action-btn helmx-md-codeblock-copy-btn'])
      await actClick(modeBtn); assert.ok(!pre.classList.contains('helmx-md-codeblock-pre--collapsed') && q(host, '.helmx-md-code-preview--split') !== null); assert.equal(modeBtn.textContent, 'Preview')
      assert.deepEqual(actionClasses(), ['helmx-md-codeblock-mode-btn', 'helmx-md-codeblock-action-btn helmx-md-codeblock-wrap-btn', 'helmx-md-codeblock-action-btn helmx-md-codeblock-copy-btn'])
      const wrapBtn = q<HTMLButtonElement>(host, '.helmx-md-codeblock-wrap-btn')!
      await actClick(wrapBtn); assert.ok(wrapBtn.getAttribute('aria-pressed') === 'true' && pre.classList.contains('helmx-md-codeblock-pre--wrap'))
      await actClick(modeBtn); assert.ok(pre.classList.contains('helmx-md-codeblock-pre--collapsed')); assert.equal(modeBtn.textContent, 'Code')
      assert.deepEqual(actionClasses(), ['helmx-md-codeblock-mode-btn', 'helmx-md-codeblock-action-btn helmx-md-codeblock-copy-btn'])
      await actRender(() => ref.current?.focus('end'))
      await waitForCondition(() => !pre.classList.contains('helmx-md-codeblock-pre--collapsed'))
      assert.equal(modeBtn.textContent, 'Preview')
      await actRender(() => ref.current?.setCodeBlockLanguage(undefined, 'ts'))
      assert.deepEqual(actionClasses(), ['helmx-md-codeblock-action-btn helmx-md-codeblock-wrap-btn', 'helmx-md-codeblock-action-btn helmx-md-codeblock-copy-btn'])
      await actRender(() => ref.current?.setCodeBlockLanguage(undefined, 'mermaid'))
      assert.deepEqual(actionClasses(), ['helmx-md-codeblock-mode-btn', 'helmx-md-codeblock-action-btn helmx-md-codeblock-wrap-btn', 'helmx-md-codeblock-action-btn helmx-md-codeblock-copy-btn'])
    }),
  )

  test('GitHub Alert decorations attach SVG icons and localized data-alert-label subtitles synced with UiLocaleProvider', async () => {
    const sample = [
      '> [!NOTE]\n> 说明正文', '> [!TIP]\n> 提示正文', '> [!IMPORTANT]\n> 重要正文',
      '> [!WARNING]\n> 警告正文', '> [!CAUTION]\n> 警示正文',
    ].join('\n\n')
    let setLocale!: (next: 'zh-CN' | 'en') => void
    function Locale({ children }: React.PropsWithChildren) {
      const [locale, sl] = React.useState<'zh-CN' | 'en'>('zh-CN')
      setLocale = sl
      return <UiLocaleProvider locale={locale}>{children}</UiLocaleProvider>
    }
    await withStatefulEditor(sample, {}, async ({ host }) => {
      const alerts = qa(host, 'blockquote.helmx-md-alert')
      assert.equal(alerts.length, 5)
      assert.deepEqual(
        alerts.map((el) => [el.getAttribute('data-alert-type'), q(el, '.helmx-md-alert-icon svg') !== null, q(el, '.helmx-md-alert-marker')?.getAttribute('data-alert-label')]),
        [
          ['note', true, '说明'], ['tip', true, '提示'], ['important', true, '重要'],
          ['warning', true, '警告'], ['caution', true, '警示'],
        ],
      )
      await actRender(() => setLocale('en'))
      await waitForCondition(() => q(host, '.helmx-md-alert-marker')?.getAttribute('data-alert-label') === null)
      assert.deepEqual(
        qa(host, '.helmx-md-alert-marker').map((el) => el.getAttribute('data-alert-label')),
        [null, null, null, null, null],
      )
      await actRender(() => setLocale('zh-CN'))
      await waitForCondition(() => q(host, '.helmx-md-alert-marker')?.getAttribute('data-alert-label') === '说明')
    }, '.helmx-md-alert-marker', editor => <Locale>{editor}</Locale>)
  })

  test('aborting before or during creation leaves no mount, callbacks or live commands', async () => {
    const runtime = await preloadMarkdownEditorRuntime()
    const container = document.body.appendChild(document.createElement('div'))
    try {
      for (const before of [true, false]) {
        const controller = new AbortController()
        const events: string[] = []
        if (before) controller.abort()
        const pending = runtime.createMarkdownWysiwygEditor({
          container, signal: controller.signal, initialMarkdown: '![image](./asset.png)',
          onUserMarkdownChange: text => events.push(text), onSelectionChange: () => events.push('selection'),
          resolveImageSrc: async () => { events.push('image'); return null },
        })
        controller.abort()
        const editor = await pending
        editor.insertText('ignored')
        editor.applyMarkdownEdit('ignored')
        editor.replaceAllPlainText('ignored')
        assert.equal(editor.getMarkdown(), '![image](./asset.png)')
        assert.equal(editor.addTableRowAfter(), false)
        assert.deepEqual(events, [])
        assert.equal(container.childElementCount, 0)
        editor.destroy()
      }
    } finally { container.remove() }
  })

  test('task list conversion publishes only the final document and selection, and undoes in one step', async () => {
    for (const [initial, expected] of [['item', '- [ ] item'], ['- item', '- [ ] item'], ['1. item', '1. [ ] item']] as const) {
      const changes: string[] = [], selections: boolean[] = []
      await withWysiwygRuntime(initial, {
        onUserMarkdownChange: text => changes.push(text),
        onSelectionChange: state => selections.push(state.taskList),
      }, editor => {
        selections.length = 0
        editor.toggleTaskList()
        assert.deepEqual(changes, [expected])
        assert.deepEqual(selections, [true])
        editor.undo()
        assert.equal(editor.getMarkdown(), initial)
        assert.deepEqual(selections, [true, false])
      })
    }
  })

  test('changing the outer list style leaves nested tasks intact and preserves the caret', () =>
    withWysiwygRuntime('1. first\n   - [x] child\n2. second', {}, (editor, host) => {
      editor.focus('end')
      const original = editor.getMarkdown()
      editor.toggleBulletList()
      assert.equal(editor.getMarkdown(), '- first\n  - [x] child\n- second')
      assert.equal(editor.getActiveState().bulletList, true)
      assert.ok(editor.getCursorContext().isAtDocEnd && q(host, 'ul ul li[data-checked="true"]'))
      editor.undo()
      assert.equal(editor.getMarkdown(), original)
      assert.equal(editor.getActiveState().orderedList, true)
    }),
  )

  test('stored mark commands update toolbar state without an edit or duplicate selection notifications', async () => {
    const bold: boolean[] = [], edits: string[] = []
    await withWysiwygRuntime('text', {
      onUserMarkdownChange: text => edits.push(text), onSelectionChange: state => bold.push(state.bold),
    }, editor => {
      editor.toggleBold()
      editor.toggleBold()
      assert.deepEqual(bold, [false, true, false])
      assert.deepEqual(edits, [])
    })
  })

  test('abort and repeated destroy release a mounted editor and its image once', async () => {
    const runtime = await preloadMarkdownEditorRuntime()
    const controller = new AbortController()
    const container = document.body.appendChild(document.createElement('div'))
    const changes: string[] = []
    let disposed = 0
    const editor = await runtime.createMarkdownWysiwygEditor({
      container, initialMarkdown: '![image](./asset.png)', signal: controller.signal,
      onUserMarkdownChange: text => changes.push(text),
      resolveImageSrc: async () => ({ url: 'blob:editor-image', dispose: () => { disposed++ } }),
    })
    try {
      await waitQ(container, 'img.helmx-md-image')
      controller.abort()
      assert.ok(q(container, '.helmx-md-mount') === null)
      editor.destroy()
      editor.insertText('after abort')
      assert.deepEqual([disposed, changes], [1, []])
    } finally { editor.destroy(); container.remove() }
  })

  test('destroys mount cleanly on <Activity mode="hidden"> and flushes deferred focus after load', async () => {
    const styleEl = document.head.appendChild(Object.assign(document.createElement('style'), { textContent: '.helmx-md-host--hidden { display: none; }' }))
    let setVis!: (v: boolean) => void
    function Visibility({ children }: React.PropsWithChildren) {
      const [vis, sv] = React.useState(true)
      setVis = sv
      return <React.Activity mode={vis ? 'visible' : 'hidden'}>{children}</React.Activity>
    }
    try {
      await withStatefulEditor('Activity test', { variant: 'composer' }, async ({ host, ref }) => {
        await actRender(() => ref.current?.focus('end'))
        await waitForCondition(() => q(host, '.helmx-md-prosemirror') !== null && q(host, '.helmx-md-host--hidden') === null)
        await waitForCondition(() => document.activeElement === q(host, '.helmx-md-prosemirror'))
        assert.equal(qa(host, '.helmx-md-mount').length, 1)
        await actRender(() => setVis(false)); await waitForCondition(() => qa(host, '.helmx-md-mount').length === 0)
        await actRender(() => setVis(true))
        await actRender(() => ref.current?.focus('end'))
        await waitForCondition(() => qa(host, '.helmx-md-mount').length === 1 && document.activeElement === q(host, '.helmx-md-prosemirror'))
        assert.equal(qa(host, '.helmx-md-mount').length, 1)
      }, null, editor => <Visibility>{editor}</Visibility>)
    } finally { styleEl.remove() }
  })

  test('KeepAliveBoundary preserves Milkdown & Undo across hide/show, destroys on unmount/source', async () => {
    await withKeepAliveEditor('Original paragraph', async ({ host, ref, stats, getVal, setActive, setMounted }) => {
      assert.deepEqual([stats.createCalls, stats.destroyCalls], [1, 0])
      const pm = q(host, '.helmx-md-prosemirror')!
      await actAsync(() => ref.current!.applyMarkdownEdit('Edited before hiding'))
      assert.equal(getVal(), 'Edited before hiding')
      await actRender(() => setActive(false)); assert.ok(stats.destroyCalls === 0 && qa(host, '.helmx-md-mount').length === 1 && pm.isConnected)
      await actRender(() => setActive(true)); assert.ok(q(host, '.helmx-md-prosemirror') === pm && stats.createCalls === 1 && stats.destroyCalls === 0)
      await actClick(q(host, 'button[aria-label="Undo"]')); assert.equal(getVal(), 'Original paragraph')
      await actRender(() => setActive(false)); assert.equal(stats.destroyCalls, 0)
      await actRender(() => setMounted(false)); assert.deepEqual([stats.destroyCalls, qa(host, '.helmx-md-mount').length], [1, 0])
    })

    await withKeepAliveEditor('Source switch content', async ({ host, ref, stats, setActive, setMounted }) => {
      assert.deepEqual([stats.createCalls, stats.destroyCalls], [1, 0])
      await actRender(() => ref.current!.setMode('source'))
      assert.deepEqual([stats.destroyCalls, qa(host, '.helmx-md-mount').length, q<HTMLTextAreaElement>(host, 'textarea.helmx-md-source-textarea')?.value], [1, 0, 'Source switch content'])
      await actRender(() => setActive(false)); await actRender(() => setMounted(false)); assert.equal(stats.destroyCalls, 1)
    })
  })

  test('resuming a kept editor reports the current body through the restored handle exactly once', async () => {
    const ref = React.createRef<MarkdownEditorHandle>()
    const ready: Array<string | undefined> = []
    const view = (active: boolean, value: string) => (
      <KeepAliveBoundary active={active}>
        <MarkdownEditor ref={ref} value={value} onChange={() => {}} onReady={() => ready.push(ref.current?.getMarkdown())} />
      </KeepAliveBoundary>
    )
    await withMountedRoot(view(true, 'Before'), async ({ host, rerender }) => {
      await waitForCondition(() => ready.length === 1)
      const pm = q(host, '.helmx-md-prosemirror')
      await rerender(view(false, 'Before'))
      await rerender(view(true, 'After'))
      assert.ok(q(host, '.helmx-md-prosemirror') === pm)
      assert.deepEqual(ready, ['Before', 'After'])
    })
  })

  test('pins Insert variable trigger outside scroll controls and guards QuickPick modifiers/slots', async () => {
    for (const [b, a, exp] of [['Deploy {{', '', true], ['Deploy {{', '\nnext', true], ['Deploy {{', ' and {{other}}', true], ['Mode {{', 'mode:fast|deep}}', false], ['Mode {{', 'mode:fast|deep}} and {{other}}', false], ['Mode {{', '}}', false], ['${{', '', false], ['{{{', '', false]] as const) assert.equal(hasTrailingDoubleBraceTrigger(b, a), exp)
    const fwd: string[] = []
    await withStatefulEditor('Mode {{mode:fast|deep}}', {
      variant: 'field', enableTemplateSlotInserter: true, highlightTemplateSlots: true,
      onEditorKeyDown: (e) => { if (e.ctrlKey || e.metaKey || e.shiftKey) fwd.push(`${e.ctrlKey ? 'Ctrl+' : ''}${e.metaKey ? 'Meta+' : ''}${e.shiftKey ? 'Shift+' : ''}${e.key}`) },
    }, async ({ host, ref, getVal }) => {
      const actions = q(host, '.helmx-md-toolbar-actions')!, trig = q<HTMLButtonElement>(host, '.helmx-md-slot-trigger')!
      assert.ok(!q(host, '.helmx-md-toolbar-controls')!.contains(trig) && actions.contains(trig) && actions.nextElementSibling === q(host, '.helmx-md-toolbar-mode'))

      await actRender(() => ref.current?.setMode('source'))
      const ta = q<HTMLTextAreaElement>(host, '.helmx-md-source-textarea')!
      assert.ok(q(host, '.helmx-md-toolbar-actions')?.contains(q(host, '.helmx-md-slot-trigger')))
      await actRender(() => { ta.focus(); ta.setSelectionRange(7, 7); ta.dispatchEvent(new MouseEvent('click', { bubbles: true })); ta.dispatchEvent(new Event('select', { bubbles: true })) })
      assert.ok(q(host, '.helmx-md-quickpick') === null)
      await actRender(() => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(ta, 'Saved {{'); ta.setSelectionRange(8, 8); ta.dispatchEvent(new Event('click', { bubbles: true })); ta.dispatchEvent(new Event('select', { bubbles: true })) })
      assert.ok(q(host, '.helmx-md-quickpick') === null)

      await actRender(() => ref.current?.setMode('wysiwyg')); await waitQ(host, '.helmx-md-prosemirror')
      await actRender(() => { ref.current?.focus('end'); ref.current?.insertText(' {{') }); await waitQ(host, '.helmx-md-quickpick')
      const pm = q(host, '.helmx-md-prosemirror')!
      await actKey(pm, 'End', { ctrlKey: true }); await actKey(pm, 'Enter', { metaKey: true }); await actKey(pm, 'ArrowDown', { shiftKey: true })
      assert.ok(fwd.join(',') === 'Ctrl+End,Meta+Enter,Shift+ArrowDown' && q(host, '.helmx-md-slot-popover') === null && getVal().endsWith(' {{'))
      await actKey(pm, 'Enter')
      assert.ok(getVal() === 'Mode {{mode:fast|deep}} {{input}}' && q(host, '.helmx-md-quickpick') === null)
    })
  })

  test('clicking host padding focuses editor and clicking loading surface flushes focus + onReady', async () => {
    const pending = deferred<MarkdownEditorRuntime>()
    let readyCalls = 0, readyWhileHidden = false
    await withStatefulEditor('Initial text', {
      variant: 'composer', promptSafe: true, toolbarVisible: false, loader: createMarkdownEditorLoader(() => pending.promise),
      onReady() {
        readyCalls += 1
        const pm = q(document, '.helmx-md-prosemirror')
        if (!pm || pm.closest('.helmx-md-host--hidden') !== null) readyWhileHidden = true
      },
    }, async ({ host }) => {
      const hostEl = q(host, '.helmx-md-host')!
      assert.ok(hostEl.classList.contains('helmx-md-host--hidden') && readyCalls === 0)
      await actMouse(q(host, '.helmx-md-loading'), 'click')
      const real = await preloadMarkdownEditorRuntime()
      await actAsync(() => pending.resolve(real))
      await waitForCondition(() => readyCalls === 1 && q(host, '.helmx-md-prosemirror') !== null)
      const pm = q(host, '.helmx-md-prosemirror')!
      assert.ok(!readyWhileHidden && !hostEl.classList.contains('helmx-md-host--hidden') && document.activeElement === pm)
      pm.blur(); assert.ok(document.activeElement !== pm)
      await actMouse(hostEl, 'click'); assert.ok(document.activeElement === pm)
    }, '.helmx-md-loading')
  })

  test('applyMarkdownEdit pushes onto WYSIWYG undo stack, preserves near cursor, and updates Source mode', () =>
    withStatefulEditor('Intro\n\n[img](../assets/a.png)\n\nOutro paragraph', { variant: 'document', loader: preloadLoader() }, async ({ host, ref, getVal, edit, focus }) => {
      await focus('start'); assert.equal(ref.current!.getCursorContext().isAtDocStart, true)
      await edit('Intro\n\nOutro paragraph'); assert.deepEqual([getVal(), ref.current!.getCursorContext().isAtDocEnd], ['Intro\n\nOutro paragraph', false])
      await actClick(q(host, 'button[aria-label="Undo"]')); assert.ok(getVal().includes('[img](../assets/a.png)'))
      await actClick(buttonByText(host, 'Source'))
      const ta = q<HTMLTextAreaElement>(host, 'textarea.helmx-md-source-textarea')!
      ta.setSelectionRange(5, 5)
      await actRender(() => ref.current!.applyMarkdownEdit('Intro\n\nOutro paragraph'))
      assert.deepEqual([getVal(), ta.value], ['Intro\n\nOutro paragraph', 'Intro\n\nOutro paragraph'])
    }),
  )

  test('table NodeView wraps GFM tables and document WYSIWYG paste/insertImage/insertLink work cleanly', async () => {
    const tbl = '| Col A | Col B | Col C | Col D |\n| --- | --- | --- | --- |\n| Alpha | Beta | Gamma | Delta |'
    await withStatefulEditor(tbl, { variant: 'document' }, async ({ host, getVal, edit }) => {
      const wrap = q(host, '.helmx-md-prosemirror .helmx-md-table-wrap')!, table = q(wrap, 'table')!, tb = q(table, 'tbody')!
      assert.ok(table.parentElement === wrap && qa(tb, 'th').length === 4 && qa(tb, 'td').length === 4 && q(tb, 'td')?.textContent?.trim() === 'Alpha')
      await edit(`${tbl}\n| One | Two | Three | Four |`)
      assert.ok(qa(host, '.helmx-md-table-wrap tbody td').length === 8 && getVal().includes('Four'))
    }, '.helmx-md-prosemirror .helmx-md-table-wrap')

    for (const [t, exp] of [['Just plain text without markdown', false], ['## Section\n\n- item 1\n- **item 2**', true], ['See [Helmx](https://helmx.dev) and `code`', true], ['| A | B |\n| --- | --- |\n| 1 | 2 |', true]] as const) assert.equal(looksLikeMarkdownText(t), exp)
    assert.deepEqual([hasSemanticRichHtml('<div style="color:red"><span>## Title</span></div>'), hasSemanticRichHtml('<p><strong>Bold</strong></p>'), isSingleHttpUrl('https://helmx.dev/docs'), isSingleHttpUrl('not a url')], [false, true, true, false])

    await withStatefulEditor('', { variant: 'document' }, async ({ pm, ref, getVal, edit }) => {
      await actAsync(() => { ref.current?.focus('start'); dispatchPaste(pm, '## Architecture\n\nUse **minimal** microkernel and [docs](https://helmx.dev).\n\n- Mechanism in kernel\n- Policy in plugins\n\n```ts\nconst ok = true\n```') })
      assert.ok(q(pm, 'h2')?.textContent?.includes('Architecture') && q(pm, 'strong')?.textContent === 'minimal' && q(pm, 'a')?.getAttribute('href') === 'https://helmx.dev' && qa(pm, 'ul li').length === 2 && q(pm, '.helmx-md-codeblock') !== null)
      assertIncludesAll(getVal(), ['## Architecture', '**minimal**'])

      await edit(''); await actAsync(() => { ref.current?.focus('start'); dispatchPaste(pm, '### From VS Code\n\n- **Rendered** cleanly', '<div style="font-family:mono"><span>### From VS Code</span></div>') })
      assert.ok(q(pm, 'h3')?.textContent?.includes('From VS Code') && q(pm, 'strong')?.textContent === 'Rendered')

      await edit('```markdown\n\n```'); await actAsync(() => { ref.current?.focus('start'); dispatchPaste(pm, '# Literal Heading Inside Code') })
      assert.ok(q(pm, 'h1') === null)

      await edit('Before '); await actAsync(() => { ref.current?.focus('end'); ref.current?.insertLink({ href: './spec.md', text: 'Spec Doc' }) })
      assert.ok(getVal().includes('[Spec Doc](./spec.md)'))
      await actAsync(() => ref.current?.insertImage({ src: '../assets/shot.png', alt: 'shot.png' }))
      assert.ok(getVal().includes('![shot.png](../assets/shot.png)'))
    })
  })

  test('allowSourceMode={false} hides toggle; toolbar roves; CodeLanguagePicker restores focus', async () => {
    let modeChanges = 0
    await withStatefulEditor('Hello **pure** WYSIWYG', { variant: 'document', allowSourceMode: false, defaultMode: 'source', onModeChange: () => { modeChanges += 1 } }, async ({ host, ref }) => {
      assert.ok(q(host, '.helmx-md-toolbar-mode') === null && q(host, '.helmx-md-source-textarea') === null && ref.current?.getMode() === 'wysiwyg')
      await actRender(() => ref.current?.setMode('source'))
      assert.ok(ref.current?.getMode() === 'wysiwyg' && q(host, '.helmx-md-source-textarea') === null && modeChanges === 0)
    })

    await withStatefulEditor('```ts\nconst x = 1\n```', { variant: 'document' }, async ({ host }) => {
      const btns = qa<HTMLButtonElement>(host, '.helmx-md-toolbar[role="toolbar"] .helmx-md-toolbar-controls button')
      assert.ok(btns.length >= 17 && btns.filter((b) => b.tabIndex === 0).length === 1 && qa(host, '.helmx-md-toolbar .helmx-md-glyph').length === 0)
      for (const b of btns) {
        const svg = q(b, 'svg')!
        assert.ok(svg !== null && svg.getAttribute('width') === '12' && svg.getAttribute('height') === '12' && svg.getAttribute('viewBox') === '0 0 24 24' && !svg.classList.contains('lucide-circle'), `icon for ${b.getAttribute('aria-label')}`)
      }
      await actRender(() => btns[0]!.focus()); assert.deepEqual([btns[0]!.tabIndex, btns[1]!.tabIndex], [0, -1])
      await actKey(btns[0]!, 'ArrowRight'); assert.ok(document.activeElement === btns[1] && btns[1]!.tabIndex === 0 && btns[0]!.tabIndex === -1)
      await actKey(btns[1]!, 'ArrowLeft'); assert.ok(document.activeElement === btns[0])

      const langBtn = q<HTMLButtonElement>(host, '.helmx-md-codeblock-lang-btn')!
      await actClick(langBtn); await waitQ(host, '.helmx-md-lang-popover')
      await actKey(q<HTMLInputElement>(host, '.helmx-md-lang-popover input'), 'Escape'); await waitNoQ(host, '.helmx-md-lang-popover')
      assert.ok(document.activeElement === langBtn)
    })
  })

  test('leading/trailing <hr> avoid NodeSelection, external sync keeps caret, YAML frontmatter', async () => {
    await withStatefulEditor('---\n\nFirst body line\n\n---', { variant: 'document' }, async ({ pm, ref, getVal, setVal, focus }) => {
      const ic = ref.current!.getCursorContext()
      assert.ok(q(pm, '.ProseMirror-selectednode') === null && !ic.hasSelection && !ic.hasTextSelection)
      await focus('start'); assert.ok(q(pm, '.ProseMirror-selectednode') === null)
      await actAsync(() => ref.current?.insertText('Prefix ')); assert.ok(qa(pm, 'hr').length === 2 && getVal().includes('Prefix First body line'))
      await focus('end'); assert.ok(q(pm, '.ProseMirror-selectednode') === null)
      await setVal('---\n\nUpdated line\n\n---'); assert.ok(q(pm, '.ProseMirror-selectednode') === null)
      await setVal('---'); assert.equal(ref.current!.getCursorContext().hasTextSelection, false)
    }, '.helmx-md-prosemirror hr')

    await withStatefulEditor('First paragraph.\n\nSecond paragraph.\n\nThird paragraph.', { variant: 'document', allowSourceMode: false }, async ({ ref, setVal, focus }) => {
      await focus('start'); assert.equal(ref.current!.getCursorContext().isAtDocStart, true)
      await setVal('First paragraph.\n\nSecond paragraph.\n\nThird paragraph.\n\nAppended by AI.')
      assert.deepEqual([ref.current!.getCursorContext().isAtDocStart, ref.current!.getCursorContext().isAtDocEnd], [true, false])
    })

    await withStatefulEditor('---\ntitle: Legacy Note\ntags: [alpha, beta]\n---\n\nBody paragraph.', { variant: 'document', allowSourceMode: false }, async ({ host, pm, ref, getVal }) => {
      const fm = q(host, '.helmx-md-frontmatter')!, ta = q<HTMLTextAreaElement>(fm, 'textarea.helmx-md-frontmatter-textarea')!
      assert.equal(q(fm, '.helmx-md-frontmatter-header .helmx-md-frontmatter-lang')?.textContent?.replace(/\s+/g, ''), 'Metadata·yaml')
      assert.ok(ta.value === 'title: Legacy Note\ntags: [alpha, beta]' && qa(pm, 'h2').length === 0 && qa(pm, 'hr').length === 0 && pm.textContent?.includes('Body paragraph.'))
      await actType(ta, 'title: Updated Note\nauthor')
      assert.ok(q(host, '.helmx-md-frontmatter') !== null && getVal().startsWith('---\ntitle: Updated Note\nauthor\n---\n\nBody paragraph.'))
      await actAsync(() => ref.current?.insertText(' More text.'))
      assertIncludesAll(getVal(), ['---\ntitle: Updated Note\nauthor\n---', 'More text.'])
      await actClick(q(host, '.helmx-md-frontmatter-remove'))
      assert.ok(q(host, '.helmx-md-frontmatter') === null && !getVal().startsWith('---') && getVal().includes('Body paragraph.'))
    })

    await withStatefulEditor('# Plain Note\n\nJust standard Markdown.', { variant: 'document', allowSourceMode: false }, ({ host }) => assert.ok(q(host, '.helmx-md-frontmatter') === null))
  })

  test('focusAtPoint places TextSelection without undo pollution, avoids <hr>, skips previews', async () => {
    const md = 'First paragraph alpha.\n\n---\n\n```mermaid\ngraph TD\n  A --> B\n```\n\nTarget paragraph omega.'
    const origEl = document.elementFromPoint, origCaret = (document as unknown as { caretRangeFromPoint?: unknown }).caretRangeFromPoint
    let hitEl: Element | null = null, hitCaret: { node: Node; offset: number } | null = null
    try {
      await withWysiwygRuntime(md, { hasCodeBlockPreview: (l) => l === 'mermaid' }, (inst, container) => {
        const pm = q(container, '.helmx-md-prosemirror')!
        Object.defineProperty(document, 'elementFromPoint', { configurable: true, writable: true, value: () => hitEl })
        Object.defineProperty(document, 'caretRangeFromPoint', { configurable: true, writable: true, value: () => { if (!hitCaret) return null; const r = document.createRange(); r.setStart(hitCaret.node, hitCaret.offset); r.collapse(true); return r } })
        assert.equal(inst.focusAtPoint({ clientX: 20, clientY: 20 }), false)

        const targetP = qa(pm, 'p').find((p) => (p.textContent ?? '').includes('Target paragraph omega.'))!
        hitEl = targetP; hitCaret = { node: targetP.firstChild!, offset: 7 }
        assert.ok(inst.focusAtPoint({ clientX: 40, clientY: 200 }) && !inst.getCursorContext().isAtDocStart && inst.getCursorContext().textBeforeCursor.endsWith('Target '))
        const beforeUndo = inst.getMarkdown(); inst.undo(); assert.equal(inst.getMarkdown(), beforeUndo)

        hitEl = q(pm, 'hr')!; hitCaret = null
        assert.ok(inst.focusAtPoint({ clientX: 40, clientY: 80 }) && q(pm, '.ProseMirror-selectednode') === null)

        const mCode = q(pm, '.helmx-md-codeblock pre code')!
        hitEl = mCode; hitCaret = { node: mCode.firstChild!, offset: 2 }
        assert.ok(inst.focusAtPoint({ clientX: 40, clientY: 140 }, { avoidCodeBlockPreview: true }) && !inst.getActiveState().codeBlock)
        const sc = inst.getCursorContext()
        assert.ok(sc.textAfterCursor?.includes('Target paragraph omega.') || sc.textBeforeCursor.includes('Target paragraph omega.'))
        assert.ok(inst.focusAtPoint({ clientX: 40, clientY: 140 }, { avoidCodeBlockPreview: false }) && inst.getActiveState().codeBlock)
      })
    } finally {
      Object.defineProperty(document, 'elementFromPoint', { configurable: true, writable: true, value: origEl })
      if (origCaret !== undefined) Object.defineProperty(document, 'caretRangeFromPoint', { configurable: true, writable: true, value: origCaret })
      else delete (document as unknown as { caretRangeFromPoint?: unknown }).caretRangeFromPoint
    }
  })

  test('toolbar tooltips show only high-value inline/history shortcuts and Mod+Shift+K / Mod+Shift+Enter work across task items and code blocks', async () => {
    const loader = preloadLoader()
    await withStatefulEditor('- [ ] Buy milk', { variant: 'document', loader }, async ({ host, pm, getVal, focus }) => {
      const ttl = (l: string) => q<HTMLButtonElement>(host, `button[aria-label="${l}"]`)!.title
      assert.ok(ttl('Bold').startsWith('Bold (') && ttl('Link').startsWith('Link (') && ttl('Link').includes('K'))
      for (const l of ['Heading 1', 'Bullet list', 'Task list', 'Horizontal rule']) assert.equal(ttl(l), l)

      await focus('end')
      await actKey(pm, 'Enter', { ctrlKey: true, shiftKey: true }); assert.equal(getVal(), '- [x] Buy milk')
      await actKey(pm, 'Enter', { ctrlKey: true, shiftKey: true }); assert.equal(getVal(), '- [ ] Buy milk')
      await actKey(pm, 'K', { code: 'KeyK', ctrlKey: true, shiftKey: true }); await waitQ(host, '.helmx-md-link-popover')
      const inp = q<HTMLInputElement>(host, '.helmx-md-link-popover input')!
      assert.ok(inp !== null)
      await actKey(inp, 'K', { code: 'KeyK', ctrlKey: true, shiftKey: true }); await waitNoQ(host, '.helmx-md-link-popover')
    })

    await withStatefulEditor('```ts\nconst x = 1\n```', { variant: 'document', loader }, async ({ host, pm, ref, getVal, focus, ins }) => {
      await focus('start'); assert.equal(ref.current!.getActiveState().codeBlock, true)
      assert.ok(!(await actKey(pm, 'K', { code: 'KeyK', ctrlKey: true, shiftKey: true })).defaultPrevented && q(host, '.helmx-md-link-popover') === null)
      assert.ok((await actKey(pm, 'Enter', { ctrlKey: true, shiftKey: true })).defaultPrevented && !ref.current!.getActiveState().codeBlock)
      await ins('After code'); assert.equal(getVal(), '```ts\nconst x = 1\n```\n\nAfter code')
    })

    await withStatefulEditor('hello', { variant: 'composer', toolbarVisible: false, loader }, async ({ pm, getVal, focus }) => {
      await focus('end')
      assert.ok(!(await actKey(pm, '9', { code: 'Digit9', ctrlKey: true, altKey: true })).defaultPrevented && !(await actKey(pm, 'K', { code: 'KeyK', ctrlKey: true, shiftKey: true })).defaultPrevented && getVal() === 'hello')
    })
  })

  test('task clicks target the clicked item while shortcuts follow the selection and read-only blocks both', () =>
    withWysiwygRuntime('- [ ] One\n- [ ] Two', {}, async (editor, container) => {
      const pm = q(container, '.helmx-md-prosemirror')!
      const second = qa(pm, 'li')[1]!
      editor.focus('start')
      assert.ok((await actMouse(second, 'click')).defaultPrevented)
      assert.equal(editor.getMarkdown(), '- [ ] One\n- [x] Two')
      await actKey(pm, 'Enter', { ctrlKey: true, shiftKey: true })
      assert.equal(editor.getMarkdown(), '- [x] One\n- [x] Two')
      editor.setEditable(false)
      await actMouse(qa(pm, 'li')[1], 'click')
      assert.ok(!editor.toggleTaskItemChecked())
      assert.equal(editor.getMarkdown(), '- [x] One\n- [x] Two')
    }))

  test('code blocks support Mod+Enter, triple-Enter at end, boundary ArrowDown/ArrowUp, empty Backspace, Shift+Enter newline, and trailing canvas click escape', async () => {
    const loader = preloadLoader()

    const codeBlock = (markdown: string, edge: 'start' | 'end', run: (actions: {
      press: (key: string, inCode: boolean, prevented?: boolean, options?: KeyboardEventInit) => Promise<void>
      insert: (text: string, expected: string) => Promise<void>
      focus: EditorCtx['focus']
    }) => Promise<void>) => withStatefulEditor(markdown, { variant: 'document', loader }, async ({ pm, ref, getVal, focus, ins }) => {
      await focus(edge)
      const check = (expected: boolean) => assert.equal(ref.current!.getActiveState().codeBlock, expected)
      check(true)
      await run({
        async press(key, inCode, prevented, options) {
          const event = await actKey(pm, key, options)
          if (prevented !== undefined) assert.equal(event.defaultPrevented, prevented, key)
          check(inCode)
        },
        async insert(text, expected) {
          await ins(text)
          assert.equal(getVal(), expected)
        },
        async focus(next) {
          await focus(next)
          check(true)
        },
      })
    })

    // 1. Mod+Enter (without Shift) exits code block; Shift+Enter inserts a literal newline inside document code_block
    await codeBlock('```ts\nconst x = 1\n```', 'end', async ({ press, insert }) => {
      await press('Enter', true, true, { shiftKey: true })
      await insert('const y = 2', '```ts\nconst x = 1\nconst y = 2\n```')
      await press('Enter', false, true, { ctrlKey: true })
      await insert('Below via Mod+Enter', '```ts\nconst x = 1\nconst y = 2\n```\n\nBelow via Mod+Enter')
    })

    // 2. Triple-Enter at end strips trailing blank lines & exits (middle-of-block Enter does NOT exit)
    await codeBlock('```ts\nconst a = 1\n```', 'end', async ({ press, insert }) => {
      for (const stays of [true, true, false]) await press('Enter', stays)
      await insert('After triple enter', '```ts\nconst a = 1\n```\n\nAfter triple enter')
    })
    await codeBlock('```ts\nconst a = 1\n\nconst b = 2\n```', 'start', ({ press }) => press('Enter', true))

    // 3. Boundary ArrowDown (at end of trailing code block) & ArrowUp (at start of leading code block) insert adjacent paragraphs
    await codeBlock('```ts\nconst z = 1\n```', 'start', async ({ press, insert, focus }) => {
      // Not at end of code block: ArrowDown does NOT force-insert a trailing paragraph
      await press('ArrowDown', true, false)
      // At offset 0 of leading code block: ArrowUp inserts a paragraph above
      await press('ArrowUp', false, true)
      await insert('Above code', 'Above code\n\n```ts\nconst z = 1\n```')
      // At very end of trailing code block: ArrowDown inserts a paragraph below
      await focus('end')
      await press('ArrowDown', false, true)
      await insert('Below code', 'Above code\n\n```ts\nconst z = 1\n```\n\nBelow code')
    })

    // 4. Backspace inside an empty code block converts it back to a paragraph
    await codeBlock('```ts\n```', 'start', async ({ press, insert }) => {
      await press('Backspace', false, true)
      await insert('Plain text', 'Plain text')
    })

    // 5. Clicking blank surface below a trailing code block / collapsed preview appends a paragraph without expanding preview
    await withMermaidEditor('Intro\n\n```mermaid\ngraph TD\n  A-->B\n```', { readySelector: '.test-mermaid-diagram', loader }, async ({ host, ref, getVal }) => {
      assert.ok(q(host, '.helmx-md-codeblock-pre--collapsed') !== null)
      await actClick(q(host, '.helmx-md-surface')!)
      assert.equal(ref.current!.getActiveState().codeBlock, false)
      assert.ok(q(host, '.helmx-md-codeblock-pre--collapsed') !== null)
      await React.act(async () => { ref.current!.insertText('After diagram') })
      assert.equal(getVal(), 'Intro\n\n```mermaid\ngraph TD\n  A-->B\n```\n\nAfter diagram')
    })
  })

  test('document / slash-command menu triggers strictly on standalone empty lines, ignores paths, and inserts complex blocks', async () => {
    const base = { textBeforeCursor: '/', textAfterCursor: '', hasSelection: false, isAtDocStart: false, isAtDocEnd: true, inStructuredBlock: false }
    for (const [patch, exp] of [[{}, ''], [{ textBeforeCursor: 'Intro\n/warn' }, 'warn'], [{ textBeforeCursor: 'Intro\n/表格' }, '表格'], [{ textBeforeCursor: '/root/code' }, null], [{ textBeforeCursor: 'check /api' }, null], [{ textBeforeCursor: '/table ' }, null], [{ textBeforeCursor: '/table', textAfterCursor: ' tail' }, null], [{ hasSelection: true }, null], [{ inStructuredBlock: true }, null]] as const) {
      assert.equal(extractSlashCommandQuery({ ...base, ...patch }), exp)
    }
    assert.deepEqual([filterMarkdownSlashCommands('表格', { allowUpload: false })[0]?.id, filterMarkdownSlashCommands('警告', { allowUpload: false })[0]?.id, filterMarkdownSlashCommands('upload', { allowUpload: false }).length, filterMarkdownSlashCommands('upload', { allowUpload: true })[0]?.id], ['table', 'alert-warning', 0, 'upload'])

    const loader = preloadLoader(), slashSel = '[data-md-slash-menu="true"]'
    const runSlash = (typed: string, key: string, check: (ctx: EditorCtx) => Promise<void> | void) =>
      withStatefulEditor('', { variant: 'document', loader }, async (ctx) => {
        await ctx.ins(typed); await waitQ(ctx.host, slashSel)
        if (typed === '/warn') assert.deepEqual([qa(ctx.host, slashSel).length, qa(ctx.host, `.helmx-md-toolbar ${slashSel}`).length], [1, 0])
        await actKey(ctx.pm, key); await check(ctx)
      })

    await runSlash('/warn', 'Enter', async ({ host, getVal, ins }) => { await waitNoQ(host, slashSel); await ins('Watch out'); assertIncludesAll(getVal(), ['> [!WARNING]', '> Watch out']) })
    await runSlash('/tab', 'Tab', async ({ host, getVal }) => { await waitNoQ(host, slashSel); assert.match(getVal(), /\|\s*:?-+:?\s*\|\s*:?-+:?\s*\|\s*:?-+:?\s*\|/); assert.ok(q(host, '[data-md-table-bar="true"]') !== null) })
    await runSlash('/merm', 'Enter', ({ ref, getVal }) => assert.deepEqual([ref.current!.getActiveState().codeBlock, ref.current!.getActiveState().codeBlockLanguage, getVal().startsWith('```mermaid')], [true, 'mermaid', true]))
    await runSlash('/code', 'Enter', async ({ host, ref }) => { await waitQ(host, '.helmx-md-lang-popover'); assert.equal(ref.current!.getActiveState().codeBlock, true) })

    await withStatefulEditor('', { variant: 'document', loader }, async ({ host, pm, ins }) => {
      await ins('/'); await waitQ(host, slashSel)
      const menu = q(host, slashSel)!
      assert.ok(menu.classList.contains('helmx-completion-popover') && menu.parentElement?.hasAttribute('data-radix-popper-content-wrapper') && q(menu, '.popover-header .helmx-kbd') !== null && qa(menu, '.helmx-completion-item-hint').length >= 8)
      assert.deepEqual([qa(menu, '.helmx-md-quickpick-token').length, qa(menu, '.helmx-completion-group').length, qa(menu, '.helmx-completion-group-header').length, qa(menu, '.popover-item-meta').length], [0, 2, 2, 0])
      await ins('warn'); await waitForCondition(() => q(menu, '.helmx-completion-query')?.textContent === '/warn')
      assert.equal(qa(menu, '.helmx-completion-group').length, 0)
      await actKey(pm, 'Escape'); await waitNoQ(host, slashSel)
      await ins('root/code'); assert.ok(q(host, slashSel) === null)
    })
    await withStatefulEditor('', { variant: 'field', loader }, async ({ host, ins }) => { await ins('/tab'); assert.ok(q(host, slashSel) === null) })
  })

  test('a host slash command consumes its query once and yields navigation after dismissal', async () => {
    const selected: string[] = [], forwarded: string[] = []
    let read = () => ''
    await withStatefulEditor('', {
      additionalSlashCommands: [{ id: 'embed', icon: 'link', label: 'Embed', onSelect: () => selected.push(read()) }],
      onEditorKeyDown: event => { forwarded.push(event.key) },
    }, async ({ host, pm, ins, ref }) => {
      read = () => ref.current!.getMarkdown()
      await ins('/')
      await actKey(pm, 'End')
      await ins('embed')
      await actKey(pm, 'Tab')
      assert.deepEqual(selected, [''])
      assert.ok(!q(host, '.helmx-md-slash-menu'))
      await ins('/embed')
      await actKey(pm, 'Escape')
      await actKey(pm, 'ArrowDown')
      assert.deepEqual(forwarded, ['ArrowDown'])
      assert.equal(read(), '/embed')
    })
  })

  test('table context bar enforces GFM header/last-row guards, syncs column alignment to Markdown, and Tab in last cell appends a row', () =>
    withStatefulEditor('| H1 | H2 |\n| --- | --- |\n| A1 | B1 |', { variant: 'document', loader: preloadLoader() }, async ({ host, pm, ref, getVal, focus }) => {
      await focus('start'); await waitQ(host, '[data-md-table-bar="true"]')
      const bar = q(host, '[data-md-table-bar="true"]')!, btn = (l: string) => q<HTMLButtonElement>(bar, `button[aria-label="${l}"]`)!
      assert.ok(btn('Insert row above').disabled && btn('Delete row').disabled && ref.current!.getActiveState().table?.inHeaderRow)

      await focus('end')
      assert.deepEqual([ref.current!.getActiveState().table?.inHeaderRow, ref.current!.getActiveState().table?.rowCount], [false, 2])
      assert.ok((await actKey(pm, 'Tab')).defaultPrevented && ref.current!.getActiveState().table?.rowCount === 3)

      await actClick(btn('Align column center')); assert.equal(ref.current!.getActiveState().table?.alignment, 'center'); assert.match(getVal(), /:-+:/)
      await actClick(btn('Insert column right')); assert.equal(ref.current!.getActiveState().table?.colCount, 3)
      await actClick(btn('Delete column')); assert.equal(ref.current!.getActiveState().table?.colCount, 2)
      await actClick(btn('Delete row')); assert.equal(ref.current!.getActiveState().table?.rowCount, 2)
      await actClick(btn('Delete row')); await waitNoQ(host, '[data-md-table-bar="true"]'); assert.equal(ref.current!.getActiveState().table, null)
    }),
  )

  test('in-document Find & Replace: pure helpers, WYSIWYG decorations/case/replace/1-step-undo/mermaid auto-expand, Source mode, and field/composer scope guard', async () => {
    const tr = 'İstanbul foo', trHits = findLiteralRangesInText(tr, 'FOO', false)
    assert.deepEqual([findLiteralRangesInText('Foo foo FOO', 'foo', false), findLiteralRangesInText('Foo foo FOO', 'foo', true), trHits, tr.slice(trHits[0]!.from, trHits[0]!.to)], [[{ from: 0, to: 3 }, { from: 4, to: 7 }, { from: 8, to: 11 }], [{ from: 4, to: 7 }], [{ from: 9, to: 12 }], 'foo'])
    assert.deepEqual(replaceAllInPlainText('Alpha alpha ALPHA', 'alpha', 'beta', false), { nextText: 'beta beta beta', count: 3 })
    assert.deepEqual([
      extractFindSeedFromSelection('hello'), extractFindSeedFromSelection('line1\nline2'),
      isFindShortcut({ key: 'f', metaKey: true, ctrlKey: false }, true), isFindShortcut({ key: 'f', metaKey: false, ctrlKey: true }, false),
      isReplaceShortcut({ key: 'f', metaKey: true, ctrlKey: false, altKey: true }, true), isReplaceShortcut({ key: 'h', metaKey: true, ctrlKey: false, altKey: false }, true), isReplaceShortcut({ key: 'h', metaKey: false, ctrlKey: true, altKey: false }, false),
      isPlainPasteShortcut({ key: 'v', metaKey: true, ctrlKey: false, shiftKey: true }, true), isPlainPasteShortcut({ key: 'v', metaKey: true, ctrlKey: false, shiftKey: true, altKey: true }, true), isPlainPasteShortcut({ key: 'v', metaKey: false, ctrlKey: true, shiftKey: true }, false),
    ], ['hello', '', true, true, true, false, true, true, true, true])

    const loader = preloadLoader(), findSel = '[data-md-find-bar="true"]'
    await withStatefulEditor('Alpha beta **Alpha**.\n\nalpha gamma Alpha.', { variant: 'document', loader }, async ({ host, pm, getVal }) => {
      assert.ok(q(host, 'button[aria-label="Find & replace"]') === null)
      await actKey(pm, 'f', { code: 'KeyF', ctrlKey: true }); await waitQ(host, findSel)
      const bar = q(host, findSel)!, findIn = q<HTMLInputElement>(bar, 'input[aria-label="Find text"]')!, cnt = () => q(bar, '.helmx-md-find-count')?.textContent
      await actType(findIn, 'alpha'); await waitForCondition(() => cnt() === '1/4')
      assert.deepEqual([qa(pm, '.helmx-md-find-match').length, qa(pm, '.helmx-md-find-match--active').length], [4, 1])

      const caseBtn = q<HTMLButtonElement>(bar, 'button[aria-label="Match case"]')!
      await actClick(caseBtn); await waitForCondition(() => cnt() === '1/1')
      await actClick(caseBtn); await waitForCondition(() => cnt() === '3/4')
      for (const [opts, exp] of [[{}, '4/4'], [{}, '1/4'], [{ shiftKey: true }, '4/4'], [{}, '1/4']] as const) { await actKey(findIn, 'Enter', opts); assert.equal(cnt(), exp) }

      await actClick(q(bar, 'button[aria-label="Toggle replace"]'))
      const replIn = q<HTMLInputElement>(bar, 'input[aria-label="Replacement text"]')!
      await actType(replIn, 'AlphaX'); await actClick(buttonByText(bar, /^Replace$/))
      assert.ok(getVal().startsWith('AlphaX beta'))

      await actType(findIn, 'alpha'); await actType(replIn, 'Omega')
      const beforeAll = getVal()
      await actClick(buttonByText(bar, /^Replace all$/))
      assert.ok(!getVal().toLowerCase().includes('alpha') && getVal().split('Omega').length - 1 === 4)
      await actClick(q(host, 'button[aria-label="Undo"]')); assert.equal(getVal(), beforeAll)

      let leakedEsc = false
      const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') leakedEsc = true }
      window.addEventListener('keydown', onEsc)
      try { await actKey(findIn, 'Escape'); await waitNoQ(host, findSel) } finally { window.removeEventListener('keydown', onEsc) }
      assert.ok(!leakedEsc && qa(pm, '.helmx-md-find-match').length === 0)
    })

    await withMermaidEditor('Intro line\n\n```mermaid\ngraph TD\n  NeedleNode --> End\n```', { readySelector: '.helmx-md-codeblock-pre', loader }, async ({ host, ref, getVal }) => {
      const pre = q(host, '.helmx-md-codeblock-pre')!
      assert.ok(pre.classList.contains('helmx-md-codeblock-pre--collapsed'))
      await actRender(() => { ref.current!.openFind({ replace: false }) }); await waitQ(host, findSel)
      await actType(q<HTMLInputElement>(host, 'input[aria-label="Find text"]'), 'NeedleNode')
      await waitForCondition(() => q(host, '.helmx-md-find-count')?.textContent === '1/1')
      assert.ok(!pre.classList.contains('helmx-md-codeblock-pre--collapsed') && getVal().includes('NeedleNode'))
    })

    await withStatefulEditor('foo bar foo', { variant: 'document', defaultMode: 'source', loader }, async ({ host, ref, getVal }) => {
      await actRender(() => { ref.current!.openFind({ replace: true }) }); await waitQ(host, findSel)
      const bar = q(host, findSel)!
      await actType(q<HTMLInputElement>(bar, 'input[aria-label="Find text"]'), 'foo')
      assert.equal(q(bar, '.helmx-md-find-count')?.textContent, '1/2')
      await actType(q<HTMLInputElement>(bar, 'input[aria-label="Replacement text"]'), 'baz')
      await actClick(buttonByText(bar, /^Replace all$/)); assert.equal(getVal(), 'baz bar baz')
      await actKey(q<HTMLInputElement>(bar, 'input'), 'Escape')
      await actRender(() => { ref.current!.openFind() })
      const replacement = q<HTMLInputElement>(host, 'input[aria-label="Replacement text"]')!
      assert.equal(replacement.value, 'baz')
      await actType(q<HTMLInputElement>(host, 'input[aria-label="Find text"]'), 'bar')
      await actKey(replacement, 'Enter')
      assert.equal(getVal(), 'baz baz baz')
    }, '.helmx-md-source-textarea')

    await withStatefulEditor('hello world', { variant: 'field', loader }, async ({ host, pm }) => {
      assert.ok(q(host, 'button[aria-label="Find & replace"]') === null)
      await actKey(pm, 'f', { ctrlKey: true }); assert.ok(q(host, findSel) === null)
    })
  })

  test('a pending visual search waits for the body, then follows the mode without editing YAML', async () => {
    const loading = deferred<MarkdownEditorRuntime>()
    const initial = '---\ntitle: echo\n---\n\necho'
    await withStatefulEditor(initial, { loader: createMarkdownEditorLoader(() => loading.promise) }, async ({ host, getVal, ref }) => {
      await actRender(() => { ref.current!.openFind({ replace: true }) })
      const query = q<HTMLInputElement>(host, 'input[aria-label="Find text"]')!
      const replacement = q<HTMLInputElement>(host, 'input[aria-label="Replacement text"]')!
      const count = () => q(host, '.helmx-md-find-count')?.textContent
      await actType(query, 'echo')
      await actType(replacement, 'new')
      await actKey(replacement, 'Enter')
      assert.equal(getVal(), initial)
      const runtime = await preloadMarkdownEditorRuntime()
      await actAsync(() => loading.resolve(runtime))
      await waitForCondition(() => count() === '1/1')
      await actRender(() => ref.current!.setMode('source'))
      assert.equal(count(), '1/2')
      await actKey(query, 'Enter')
      assert.equal(count(), '2/2')
      await actKey(replacement, 'Enter')
      assert.equal(getVal(), '---\ntitle: echo\n---\n\nnew')
      await actRender(() => ref.current!.setMode('wysiwyg'))
      await waitNoQ(host, '.helmx-md-loading')
      assert.equal(count(), '0/0')
      assert.equal(replacement.value, 'new')
    }, '.helmx-md-loading')
  })

  test('source replacement selects the next match in the committed text without stealing focus', () =>
    withStatefulEditor('foo foo end', { defaultMode: 'source' }, async ({ host, ref, getVal }) => {
      const ta = q<HTMLTextAreaElement>(host, '.helmx-md-source-textarea')!
      ta.setSelectionRange(0, 3)
      await actRender(() => { ref.current!.openFind({ replace: true }) })
      const replacement = q<HTMLInputElement>(host, 'input[aria-label="Replacement text"]')!
      assert.ok(document.activeElement === replacement)
      await actType(replacement, 'longer')
      await actKey(replacement, 'Enter', { isComposing: true })
      assert.equal(getVal(), 'foo foo end')
      await actKey(replacement, 'Enter')
      assert.equal(getVal(), 'longer foo end')
      assert.deepEqual([ta.selectionStart, ta.selectionEnd], [7, 10])
      assert.ok(document.activeElement === replacement)
    }, '.helmx-md-source-textarea'))

  test('a source edit before the active match does not redirect replacement to YAML', () => {
    const initial = '---\ntitle: foo\n---\n\nhello foo'
    return withStatefulEditor(initial, { defaultMode: 'source' }, async ({ host, ref, getVal }) => {
      const ta = q<HTMLTextAreaElement>(host, '.helmx-md-source-textarea')!
      ta.setSelectionRange(initial.lastIndexOf('foo'), initial.length)
      await actRender(() => { ref.current!.openFind({ replace: true }) })
      const replacement = q<HTMLInputElement>(host, 'input[aria-label="Replacement text"]')!
      await actType(replacement, 'bar')
      assert.equal(q(host, '.helmx-md-find-count')?.textContent, '2/2')
      await actType(ta, initial.replace('hello', 'hell'))
      await actKey(replacement, 'Enter')
      assert.equal(getVal(), '---\ntitle: foo\n---\n\nhell bar')
    }, '.helmx-md-source-textarea')
  })

  test('restoring a kept source search preserves the caret moved after the last search', async () => {
    const ref = React.createRef<MarkdownEditorHandle>()
    const view = (active: boolean) => <KeepAliveBoundary active={active}>
      <MarkdownEditor ref={ref} variant="document" defaultMode="source" value="foo hello foo" onChange={() => {}} />
    </KeepAliveBoundary>
    await withMountedRoot(view(true), async ({ host, rerender }) => {
      const ta = q<HTMLTextAreaElement>(host, '.helmx-md-source-textarea')!
      ta.setSelectionRange(0, 3)
      await actRender(() => { ref.current!.openFind() })
      assert.equal(q(host, '.helmx-md-find-count')?.textContent, '1/2')
      ta.setSelectionRange(7, 7)
      await rerender(view(false))
      await rerender(view(true))
      assert.deepEqual([ta.selectionStart, ta.selectionEnd], [7, 7])
    })
  })

  test('reopening source find selects the entire new query after the controlled input updates', () =>
    withStatefulEditor('foo hello foo', { defaultMode: 'source' }, async ({ host }) => {
      const ta = q<HTMLTextAreaElement>(host, '.helmx-md-source-textarea')!
      for (const [start, end] of [[0, 3], [4, 9]] as const) {
        ta.focus()
        ta.setSelectionRange(start, end)
        await actKey(ta, 'f', { ctrlKey: true })
        const query = q<HTMLInputElement>(host, 'input[aria-label="Find text"]')!
        assert.deepEqual([query.value, query.selectionStart, query.selectionEnd], [ta.value.slice(start, end), 0, end - start])
      }
    }, '.helmx-md-source-textarea'))

  test('a kept search restores its draft and decorations, disabling it releases Escape and clears highlights', async () => {
    const ref = React.createRef<MarkdownEditorHandle>()
    const keys: string[] = []
    const view = (active: boolean, enabled: boolean) => (
      <KeepAliveBoundary active={active}>
        <MarkdownEditor ref={ref} enableFindReplace={enabled} value="word word" onChange={() => {}}
          onEditorKeyDown={event => { keys.push(event.key) }} />
      </KeepAliveBoundary>
    )
    await withMountedRoot(view(true, true), async ({ host, rerender }) => {
      await waitQ(host, '.helmx-md-prosemirror')
      const pm = q(host, '.helmx-md-prosemirror')!
      await actRender(() => { ref.current!.openFind({ replace: true }) })
      await actType(q<HTMLInputElement>(host, 'input[aria-label="Find text"]'), 'word')
      await actType(q<HTMLInputElement>(host, 'input[aria-label="Replacement text"]'), 'phrase')
      await rerender(view(false, true))
      await rerender(view(true, true))
      assert.ok(q(host, '.helmx-md-prosemirror') === pm)
      assert.equal(qa(pm, '.helmx-md-find-match').length, 2)
      assert.equal(q<HTMLInputElement>(host, 'input[aria-label="Replacement text"]')?.value, 'phrase')
      await rerender(view(true, false))
      assert.ok(!q(host, '.helmx-md-find-bar') && !q(pm, '.helmx-md-find-match'))
      await actKey(pm, 'Escape')
      assert.deepEqual(keys, ['Escape'])
      assert.equal(ref.current!.openFind(), false)
    })
  })

  test('source IME commits a template trigger once and Tab picks the active preset', () =>
    withStatefulEditor('', { defaultMode: 'source', enableTemplateSlotInserter: true }, async ({ host, getVal }) => {
      const ta = q<HTMLTextAreaElement>(host, '.helmx-md-source-textarea')!
      await actRender(() => { ta.dispatchEvent(new Event('compositionstart', { bubbles: true })) })
      await actType(ta, '部署 {{', { setSelectionRange: true })
      assert.ok(!q(host, '.helmx-md-quickpick'))
      await actRender(() => { ta.dispatchEvent(new Event('compositionend', { bubbles: true })) })
      assert.ok(q(host, '.helmx-md-quickpick'))
      await actKey(ta, 'ArrowDown')
      await actKey(ta, 'Tab')
      assert.equal(getVal(), '部署 {{value=default}}')
      assert.ok(!q(host, '.helmx-md-quickpick'))
    }, '.helmx-md-source-textarea'))

  test('disabling template insertion releases Enter even after it is enabled again', async () => {
    const keys: string[] = []
    function View({ enabled }: { enabled: boolean }) {
      const [value, setValue] = React.useState('')
      return <MarkdownEditor mode="source" value={value} onChange={setValue} enableTemplateSlotInserter={enabled}
        onEditorKeyDown={event => { keys.push(event.key) }} />
    }
    await withMountedRoot(<View enabled />, async ({ host, rerender }) => {
      const ta = q<HTMLTextAreaElement>(host, '.helmx-md-source-textarea')!
      await actType(ta, 'Draft {{', { setSelectionRange: true })
      assert.ok(q(host, '.helmx-md-quickpick'))
      await rerender(<View enabled={false} />)
      await rerender(<View enabled />)
      assert.ok(!q(host, '.helmx-md-quickpick'))
      await actKey(ta, 'Enter')
      assert.deepEqual(keys, ['Enter'])
    })
  })

  test('imperative mode changes dismiss the template menu and link draft tied to the old selection', () =>
    withStatefulEditor('', { enableTemplateSlotInserter: true }, async ({ host, ref, ins }) => {
      await ins('Draft {{')
      await waitQ(host, '.helmx-md-quickpick')
      await actRender(() => ref.current!.setMode('source'))
      assert.ok(!q(host, '.helmx-md-quickpick'))
      await actRender(() => ref.current!.setMode('wysiwyg'))
      await waitQ(host, '.helmx-md-prosemirror')
      await actClick(q(host, 'button[aria-label="Link"]'))
      await waitQ(host, '.helmx-md-link-popover')
      await actType(q<HTMLInputElement>(host, '.helmx-md-link-popover input'), './draft.md')
      await actRender(() => ref.current!.setMode('source'))
      await actRender(() => ref.current!.setMode('wysiwyg'))
      await waitQ(host, '.helmx-md-prosemirror')
      assert.ok(!q(host, '.helmx-md-link-popover'))
    }))

  test('opening find from the link form discards its draft and hands focus to the query', () =>
    withStatefulEditor('Body', {}, async ({ host, getVal }) => {
      await actClick(q(host, 'button[aria-label="Link"]'))
      await waitQ(host, '.helmx-md-link-popover')
      const url = q<HTMLInputElement>(host, '.helmx-md-link-popover input')!
      await actType(url, './draft.md')
      await actKey(url, 'f', { ctrlKey: true })
      await waitNoQ(host, '.helmx-md-link-popover')
      await settle()
      const query = q<HTMLInputElement>(host, 'input[aria-label="Find text"]')
      assert.ok(query && document.activeElement === query)
      assert.equal(getVal(), 'Body')
    }))

  test('Link Popover supports Display Text editing (preserving rich marks when unchanged) and delegates Open Link to onLinkClick', async () => {
    const opened: string[] = []
    await withStatefulEditor('', { variant: 'document', loader: preloadLoader(), onLinkClick: (href) => opened.push(href) }, async ({ host, getVal, focus }) => {
      await actClick(q(host, 'button[aria-label="Link"]')); await waitQ(host, '.helmx-md-link-popover')
      const pop = q(host, '.helmx-md-link-popover')!, ins = qa<HTMLInputElement>(pop, 'input')
      assert.equal(ins.length, 2)
      await actType(ins[0], './docs.md'); await actType(ins[1], 'Project Docs')
      await actKey(ins[1], 'Enter', { isComposing: true })
      assert.ok(pop.isConnected && getVal() === '')
      await actClick(buttonByText(pop, /^Apply$/))
      await waitNoQ(host, '.helmx-md-link-popover'); assert.equal(getVal(), '[Project Docs](./docs.md)')

      await focus('start'); await actClick(q(host, 'button[aria-label="Link"]')); await waitQ(host, '.helmx-md-link-popover')
      const pop2 = q(host, '.helmx-md-link-popover')!, ins2 = qa<HTMLInputElement>(pop2, 'input')
      assert.deepEqual([ins2[0]!.value, ins2[1]!.value], ['./docs.md', 'Project Docs'])
      const openBtn = q<HTMLButtonElement>(pop2, 'button[aria-label="Open link"]')!
      assert.ok(openBtn !== null); await actClick(openBtn); await waitNoQ(host, '.helmx-md-link-popover')
      assert.deepEqual(opened, ['./docs.md'])
    })

    await withWysiwygRuntime('[**bold** word](https://old.example)', {}, (ed) => {
      ed.focus('start')
      assert.deepEqual([ed.getLinkContext().href, ed.getLinkContext().text], ['https://old.example', 'bold word'])
      ed.setLink('https://new.example', { text: 'bold word', replaceText: false })
      assert.equal(ed.getMarkdown(), '[**bold** word](https://new.example)')
      ed.setLink('https://new.example', { text: 'Renamed', replaceText: true })
      assert.ok(ed.getMarkdown().includes('[**Renamed**](https://new.example)') || ed.getMarkdown().includes('[Renamed](https://new.example)'))
    })
  })

  test('Mod+Shift+V plain-text paste bypasses Markdown auto-parsing while normal paste still parses Markdown', async () => {
    const mdSample = '# Heading\n\n- bullet'
    await withWysiwygRuntime('', {}, (ed, m) => {
      const pm = q(m, '.helmx-md-prosemirror')!; ed.focus('start'); dispatchPaste(pm, mdSample)
      assert.ok(q(pm, 'h1') !== null && q(pm, 'ul li') !== null)
    })
    await withWysiwygRuntime('', {}, (ed, m) => {
      const pm = q(m, '.helmx-md-prosemirror')!; ed.focus('start')
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))
      dispatchPaste(pm, mdSample)
      assert.ok(q(pm, 'h1') === null && q(pm, 'ul') === null && pm.textContent?.includes('# Heading') && pm.textContent?.includes('- bullet'))
    })
  })
})

describe('MarkdownEditor shared keymap, selectDomRange, incremental serialization, selection bar & blocks toolbar', () => {
  const key = (key: string, init: KeyboardEventInit = {}) => resolveEditorKeyIntent({ key, code: `Key${key.toUpperCase()}`, metaKey: false, ctrlKey: false, ...init })

  test('resolveEditorKeyIntent is the single shortcut truth for save/find/replace/paste/link and the Milkdown inline-mark keys', () => {
    assert.deepEqual([
      key('s', { ctrlKey: true }), key('s', { ctrlKey: true, shiftKey: true }), key('f', { ctrlKey: true }), key('h', { ctrlKey: true }), key('f', { ctrlKey: true, altKey: true }),
      key('v', { ctrlKey: true, shiftKey: true }), key('k', { ctrlKey: true, shiftKey: true }), key('k', { ctrlKey: true }),
      key('b', { ctrlKey: true }), key('i', { ctrlKey: true }), key('e', { ctrlKey: true }), key('x', { ctrlKey: true, altKey: true }), key('x', { ctrlKey: true }),
      key('b'), key('b', { ctrlKey: true, altKey: true }), key('Process', { ctrlKey: true, code: 'KeyB' }), key('s', { ctrlKey: true, altKey: true }),
    ], ['save', null, 'find', 'replace', null, 'plain-paste', 'link', null, 'bold', 'italic', 'inlineCode', 'strike', null, null, null, 'bold', null])
    assert.deepEqual([
      applyInlineMarkToSource('Hello brave world', 6, 11, 'bold'), applyInlineMarkToSource('Hello **brave** world', 8, 13, 'bold'), applyInlineMarkToSource('Hello **brave** world', 6, 15, 'bold'),
      applyInlineMarkToSource('a*b* c', 2, 3, 'italic'), applyInlineMarkToSource('x', 1, 1, 'bold'), applyInlineMarkToSource('x* y', 2, 2, 'bold'), applyLinkToSource('see here now', 4, 8),
    ], [
      { next: 'Hello **brave** world', from: 8, to: 13 }, { next: 'Hello brave world', from: 6, to: 11 }, { next: 'Hello brave world', from: 6, to: 11 },
      { next: 'ab c', from: 1, to: 2 }, { next: 'x****', from: 3, to: 3 }, { next: 'x*____ y', from: 4, to: 4 }, { next: 'see [here]() now', from: 11, to: 11 },
    ])
  })

  test('Source mode shares the inline-mark keymap (Mod+B/I/E, Mod+Alt+X, Mod+Shift+K) with caret restoration and IME guard', () =>
    withStatefulEditor('Hello brave world', { variant: 'field', defaultMode: 'source' }, async ({ host, getVal }) => {
      const ta = q<HTMLTextAreaElement>(host, 'textarea.helmx-md-source-textarea')!
      ta.focus(); ta.setSelectionRange(6, 11)
      await actKey(ta, 'b', { code: 'KeyB', ctrlKey: true }); assert.deepEqual([getVal(), ta.selectionStart, ta.selectionEnd], ['Hello **brave** world', 8, 13])
      await actKey(ta, 'b', { code: 'KeyB', ctrlKey: true }); assert.deepEqual([getVal(), ta.selectionStart, ta.selectionEnd], ['Hello brave world', 6, 11])
      await actKey(ta, 'i', { code: 'KeyI', ctrlKey: true }); assert.equal(getVal(), 'Hello *brave* world')
      await actKey(ta, 'x', { code: 'KeyX', ctrlKey: true, altKey: true }); assert.equal(getVal(), 'Hello *~~brave~~* world')
      await actKey(ta, 'e', { code: 'KeyE', ctrlKey: true }); assert.equal(getVal(), 'Hello *~~`brave`~~* world')
      await actKey(ta, 'k', { code: 'KeyK', ctrlKey: true, shiftKey: true })
      assert.deepEqual([getVal(), ta.selectionStart, ta.selectionEnd, ta.value.slice(ta.selectionStart - 1, ta.selectionStart + 1)], ['Hello *~~`[brave]()`~~* world', 18, 18, '()'])
      await actKey(ta, 'b', { code: 'KeyB', ctrlKey: true, isComposing: true }); assert.equal(getVal(), 'Hello *~~`[brave]()`~~* world')
    }, '.helmx-md-source-textarea'))

  test('selectDomRange maps a live DOM Range onto a ProseMirror TextSelection, refocuses, snaps block boundaries and rejects foreign ranges', () =>
    withWysiwygRuntime('First paragraph alpha.\n\nSecond paragraph beta.\n\n```mermaid\ngraph TD\n  A --> B\n```', {}, (inst, container) => {
      const pm = q(container, '.helmx-md-prosemirror')!
      const [firstP, secondP] = qa(pm, 'p') as [HTMLElement, HTMLElement]
      const r = document.createRange(); r.setStart(firstP.firstChild!, 6); r.setEnd(firstP.firstChild!, 15)
      assert.equal(inst.selectDomRange(r), true)
      const ctx = inst.getCursorContext()
      assert.ok(ctx.hasTextSelection === true && ctx.textBeforeCursor.endsWith('First ') && ctx.textAfterCursor?.startsWith(' alpha.') && inst.getSelectedText() === 'paragraph')
      assert.ok(document.activeElement === pm)
      const cross = document.createRange(); cross.setStart(firstP.firstChild!, 0); cross.setEnd(secondP.firstChild!, 7)
      assert.ok(inst.selectDomRange(cross) && inst.getSelectedText() === 'First paragraph alpha.\nSecond ' && inst.getCursorContext().hasTextSelection === true)
      const boundary = document.createRange(); boundary.setStart(pm, 0); boundary.setEnd(pm, 0)
      assert.ok(inst.selectDomRange(boundary) && inst.getCursorContext().hasSelection !== true && inst.getCursorContext().isAtDocStart === true)
      const foreign = document.createRange(); foreign.setStart(document.body, 0); foreign.setEnd(document.body, 0)
      assert.equal(inst.selectDomRange(foreign), false)
      inst.destroy()
      assert.equal(inst.selectDomRange(r), false)
    }))

  test('per-keystroke serialization only re-stringifies the edited block while matching whole-document output', () => {
    const blocks = Array.from({ length: 60 }, (_, i) => i % 5 === 0 ? `## Heading ${i}` : i % 5 === 1 ? `- item ${i}a\n- [ ] task ${i}b` : i % 5 === 2 ? `> [!NOTE]\n> Alert ${i} body` : i % 5 === 3 ? `\`\`\`ts\nconst v${i} = ${i}\n\`\`\`` : `Paragraph ${i} with **bold** text.`)
    const md = blocks.join('\n\n')
    return withWysiwygRuntime(md, {}, (inst) => {
      const initial = inst.getMarkdown()
      assert.ok(initial.endsWith('Paragraph 59 with **bold** text.') && initial.includes('## Heading 0') && initial.includes('- [ ] task 1b') && initial.includes('> [!NOTE]\n> Alert 2 body') && initial.includes('```ts\nconst v3 = 3\n```'))
      inst.focus('start'); inst.insertText('EDITED ')
      assert.equal(inst.getMarkdown(), initial.replace('## Heading 0', '## EDITED Heading 0'))
      inst.undo(); assert.equal(inst.getMarkdown(), initial)
      inst.focus('end'); inst.insertText(' tail')
      assert.equal(inst.getMarkdown(), initial.replace('Paragraph 59 with **bold** text.', 'Paragraph 59 with **bold** text. tail'))
      inst.focus('start'); inst.insertCodeBlock('python')
      const withCode = inst.getMarkdown()
      assert.ok(withCode.startsWith('```python\nHeading 0\n```') && withCode.endsWith('Paragraph 59 with **bold** text. tail'))
      inst.undo(); assert.equal(inst.getMarkdown(), initial.replace('Paragraph 59 with **bold** text.', 'Paragraph 59 with **bold** text. tail'))
    })
  })

  test('moving list items preserves the nested subtree and selection in a single undo step', () =>
    withWysiwygRuntime('- first\n  - child\n- second\n\nLater text.', { documentShortcuts: true }, async (inst, container) => {
      const pm = q(container, '.helmx-md-prosemirror')!
      const item = qa(pm, 'li > p').find((element) => element.textContent === 'first')!
      const text = item.firstChild!
      const range = document.createRange()
      range.setStart(text, 0)
      range.setEnd(text, 5)
      assert.ok(inst.selectDomRange(range))
      await actKey(pm, 'ArrowDown', { altKey: true })
      assert.equal(inst.getMarkdown(), '- second\n- first\n  - child\n\nLater text.')
      assert.equal(inst.getSelectedText(), 'first')
      inst.undo()
      assert.equal(inst.getMarkdown(), '- first\n  - child\n- second\n\nLater text.')
    }))

  test('the incremental serializer keeps adjacent lists distinct across edits and reparse', () =>
    withWysiwygRuntime('- first\n\n+ second\n\nTail', {}, (inst) => {
      inst.focus('end'); inst.insertText(' changed')
      const updated = inst.getMarkdown()
      assert.match(updated, /- first\n\n[*+] second\n\nTail changed$/)
    }))

  test('enableSelectionBar: inline formatting actions follow "Ask AI", toggle marks on the live selection, link opens the selection-anchored popover, Esc dismisses', async () => {
    const asked: string[] = []
    await withStatefulEditor('Hello brave world.', { variant: 'document', enableSelectionBar: true, onAskSelection: (t) => asked.push(t), loader: preloadLoader() }, async ({ host, ref, getVal, focus }) => {
      await focus('start')
      const pm = q(host, '.helmx-md-prosemirror')!
      const selectBrave = async () => {
        // Marks split text nodes, so locate the live text node that still carries "brave".
        const texts: Text[] = []
        const walk = document.createTreeWalker(q(pm, 'p')!, NodeFilter.SHOW_TEXT)
        for (let n = walk.nextNode(); n !== null; n = walk.nextNode()) if ((n.textContent ?? '').includes('brave')) texts.push(n as Text)
        const text = texts[0]!
        const start = (text.textContent ?? '').indexOf('brave')
        const range = document.createRange(); range.setStart(text, start); range.setEnd(text, start + 5)
        await actAsync(() => { assert.equal(ref.current!.selectDomRange(range), true); document.dispatchEvent(new Event('selectionchange')) })
        await waitQ(host, '[data-helmx-selection-bar="true"]')
        return q<HTMLElement>(host, '[data-helmx-selection-bar="true"]')!
      }
      const bar = await selectBrave()
      assert.deepEqual(qa<HTMLButtonElement>(bar, 'button').map((b) => b.getAttribute('data-selection-action') ?? b.textContent?.trim()), ['Ask AI', 'bold', 'italic', 'strike', 'inline-code', 'link'])
      assert.ok(bar.getAttribute('role') === 'toolbar' && qa<HTMLButtonElement>(bar, 'button').filter((b) => b.tabIndex === 0).length === 1 && bar.querySelector('.helmx-selection-ask-button') !== null)
      const boldBtn = q<HTMLButtonElement>(bar, '[data-selection-action="bold"]')!
      const pd = new Event('pointerdown', { bubbles: true, cancelable: true })
      React.act(() => { boldBtn.dispatchEvent(pd) })
      assert.ok(pd.defaultPrevented && document.activeElement === pm)
      await actClick(boldBtn)
      assert.equal(getVal(), 'Hello **brave** world.')
      assert.equal(q(bar, '[data-selection-action="bold"]')?.getAttribute('aria-pressed'), 'true')
      await actClick(q<HTMLButtonElement>(bar, '[data-selection-action="italic"]')); assert.equal(getVal(), 'Hello ***brave*** world.')
      await actClick(qa<HTMLButtonElement>(bar, 'button')[0]!)
      assert.deepEqual([asked, ref.current!.getCursorContext().hasSelection, q(host, '[data-helmx-selection-bar="true"]')], [['brave'], false, null])
      // Esc: first press dismisses the bar and collapses the selection without leaving the editor
      await selectBrave(); await actKey(pm, 'Escape'); await waitNoQ(host, '[data-helmx-selection-bar="true"]')
      assert.ok(document.activeElement === pm && ref.current!.getCursorContext().hasSelection !== true)
      // Link action opens the same link form anchored to the selection and applies to it
      await selectBrave(); await actClick(q<HTMLButtonElement>(host, '[data-selection-action="link"]')); await waitQ(host, '.helmx-md-link-popover')
      assert.ok(q(host, '.helmx-md-link-popover') !== null && q(host, '[data-helmx-selection-bar="true"]') === null)
      await actType(q<HTMLInputElement>(host, '.helmx-md-link-popover input'), './x.md'); await actClick(buttonByText(host, /^Apply$/)); await waitNoQ(host, '.helmx-md-link-popover')
      assert.equal(getVal(), 'Hello ***[brave](./x.md)*** world.')
    })

    // Read-only surfaces (no DOM focus) expose "Ask AI" only; a read-only editor without an ask target shows no bar.
    for (const [withAsk, expected] of [[true, ['Ask AI']], [false, null]] as const) {
      await withStatefulEditor('Hello brave world.', { variant: 'document', enableSelectionBar: true, readOnly: true, ...(withAsk ? { onAskSelection: () => {} } : {}), loader: preloadLoader() }, async ({ host, ref }) => {
        const text = q(q(host, '.helmx-md-prosemirror')!, 'p')!.firstChild!
        const range = document.createRange(); range.setStart(text, 6); range.setEnd(text, 11)
        await actAsync(() => { window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range); document.dispatchEvent(new Event('selectionchange')) })
        await settle()
        if (expected === null) assert.ok(q(host, '[data-helmx-selection-bar="true"]') === null)
        else {
          await waitQ(host, '[data-helmx-selection-bar="true"]')
          assert.deepEqual(qa(q(host, '[data-helmx-selection-bar="true"]')!, 'button').map((b) => b.textContent?.trim()), expected)
        }
        // Source mode never exposes the DOM-range bridge
        await actRender(() => ref.current!.setMode('source'))
        assert.equal(ref.current!.selectDomRange(range), false)
      })
    }
  })

  test('toolbarLayout="blocks" keeps block-level tools only and routes Mod+Shift+K to a selection-anchored link popover', () =>
    withStatefulEditor('Hello brave world.', { variant: 'document', toolbarLayout: 'blocks', enableSelectionBar: true, loader: preloadLoader() }, async ({ host, ref, getVal, focus }) => {
      const labels = qa(host, '.helmx-md-toolbar button').map((b) => b.getAttribute('aria-label'))
      for (const l of ['Bold', 'Italic', 'Strikethrough', 'Inline code', 'Link']) assert.ok(!labels.includes(l), `toolbar still exposes ${l}`)
      for (const l of ['Heading 1', 'Heading 2', 'Heading 3', 'Code block', 'Bullet list', 'Ordered list', 'Task list', 'Blockquote', 'Horizontal rule', 'Insert table', 'Undo', 'Redo']) assert.ok(labels.includes(l), `missing ${l}`)
      assert.ok(q(host, '.helmx-md-toolbar-slot .helmx-md-toolbar') === q(host, '.helmx-md-toolbar') && q(host, 'button[aria-label="Bold"]') === null)
      await focus('start')
      const pm = q(host, '.helmx-md-prosemirror')!, text = q(pm, 'p')!.firstChild!
      const range = document.createRange(); range.setStart(text, 6); range.setEnd(text, 11)
      await actAsync(() => { ref.current!.selectDomRange(range); document.dispatchEvent(new Event('selectionchange')) })
      await waitQ(host, '[data-helmx-selection-bar="true"]')
      await actKey(pm, 'K', { code: 'KeyK', ctrlKey: true, shiftKey: true }); await waitQ(host, '.helmx-md-link-popover')
      assert.ok(q(host, '[data-helmx-selection-bar="true"]') === null)
      await actType(q<HTMLInputElement>(host, '.helmx-md-link-popover input'), './x.md'); await actClick(buttonByText(host, /^Apply$/)); await waitNoQ(host, '.helmx-md-link-popover')
      assert.equal(getVal(), 'Hello [brave](./x.md) world.')
      assert.ok(document.activeElement === pm)
    }))

  test('edits made before load and during creation reach the visual body with the latest metadata', async () => {
    const runtime = await preloadMarkdownEditorRuntime()
    const loading = deferred<MarkdownEditorRuntime>(), creating = deferred<string>(), release = deferred()
    const loader = createMarkdownEditorLoader(() => loading.promise)
    const header = '---\ntitle: Hello\n---\n\n'
    await withStatefulEditor(header + 'Body', { loader }, async ({ host, ref, getVal, ins }) => {
      await ins(' first')
      await actAsync(() => loading.resolve({
        async createMarkdownWysiwygEditor(options) {
          creating.resolve(options.initialMarkdown)
          await release.promise
          return runtime.createMarkdownWysiwygEditor(options)
        },
      }))
      const initial = await creating.promise
      await actRender(() => ref.current!.insertLink({ text: 'next', href: 'next.md', replaceBefore: 5 }))
      await actAsync(release.resolve)
      await waitNoQ(host, '.helmx-md-loading')
      assert.equal(initial, 'Body first')
      assert.equal(getVal(), header + 'Body [next](next.md)')
      assert.equal(ref.current!.getMarkdown(), getVal())
      assert.equal(q(host, '.helmx-md-prosemirror a')?.textContent, 'next')
    }, '.helmx-md-loading')
  })

  test('replacing an identical body still removes metadata from the controlled value', () =>
    withStatefulEditor('---\ntitle: Hello\n---\n\nBody', {}, async ({ host, ref, getVal }) => {
      await actRender(() => ref.current!.replaceAllPlainText('Body'))
      assert.equal(getVal(), 'Body')
      assert.equal(ref.current!.getMarkdown(), getVal())
      assert.ok(!q(host, '.helmx-md-frontmatter'))
    }),
  )

  test('a whole-document replacement before load separates YAML from the visual body', async () => {
    const runtime = await preloadMarkdownEditorRuntime()
    const loading = deferred<MarkdownEditorRuntime>()
    const loader = createMarkdownEditorLoader(() => loading.promise)
    const replacement = '---\ntitle: Example\n---\n\nBody'
    await withStatefulEditor('old', { variant: 'field', loader }, async ({ host, ref, getVal }) => {
      await actRender(() => ref.current!.replaceAllPlainText(replacement))
      await actAsync(() => loading.resolve(runtime))
      await waitNoQ(host, '.helmx-md-loading')
      assert.equal(getVal(), replacement)
      assert.equal(ref.current!.getMarkdown(), replacement)
      assert.ok(q(host, '.helmx-md-frontmatter'))
    }, '.helmx-md-loading')
  })

  test('Source accepts a controlled newline trim before switching to visual mode', async () => {
    const ref = React.createRef<MarkdownEditorHandle>()
    function Harness() {
      const [value, setValue] = React.useState('hello')
      return <MarkdownEditor ref={ref} variant="composer" defaultMode="source" value={value} onChange={text => setValue(text.replace(/\n$/, ''))} />
    }
    await withMountedRoot(<Harness />, async ({ host }) => {
      await actType(q<HTMLTextAreaElement>(host, '.helmx-md-source-textarea')!, 'world\n')
      await actRender(() => ref.current!.setMode('wysiwyg'))
      await waitQ(host, '.helmx-md-prosemirror')
      assert.equal(ref.current!.getMarkdown(), 'world')
    })
  })

  test('explicit Source focus overrides a pending caret in the same batch', () =>
    withStatefulEditor('abcDEF', { defaultMode: 'source' }, async ({ host, ref, getVal }) => {
      const ta = q<HTMLTextAreaElement>(host, '.helmx-md-source-textarea')!
      ta.setSelectionRange(3, 3)
      await actRender(() => {
        ref.current!.insertText('1')
        ref.current!.focus('start')
        ref.current!.insertText('2')
        ref.current!.focus('end')
        ref.current!.insertText('3')
      })
      assert.equal(getVal(), '2abc1DEF3')
      assert.equal(ta.selectionStart, getVal().length)
    }, '.helmx-md-source-textarea'),
  )

  test('batched Source commands use the pending caret and publish only the final cursor context', () => {
    const contexts: string[] = []
    return withStatefulEditor('a b', { defaultMode: 'source', onCursorContextChange: ctx => contexts.push(ctx.textBeforeCursor) }, async ({ host, ref, getVal }) => {
      const ta = q<HTMLTextAreaElement>(host, '.helmx-md-source-textarea')!
      ta.setSelectionRange(1, 1)
      await actRender(() => {
        ref.current!.insertText('1')
        ref.current!.insertText('2')
      })
      assert.equal(getVal(), 'a12 b')
      assert.equal(ta.selectionStart, 3)
      assert.ok(contexts.includes('a12') && !contexts.includes('a1'))
    }, '.helmx-md-source-textarea')
  })

  test('retry after creation failure uses the edited Source value and drops stale focus and callbacks', async () => {
    const runtime = await preloadMarkdownEditorRuntime()
    const failure = deferred<MarkdownWysiwygEditorInstance>()
    const started = deferred<MarkdownWysiwygEditorOptions>()
    let attempts = 0, ready = 0
    const loader = createMarkdownEditorLoader(async () => ({
      async createMarkdownWysiwygEditor(options) {
        if (++attempts > 1) return runtime.createMarkdownWysiwygEditor(options)
        started.resolve(options)
        return failure.promise
      },
    }))
    await withStatefulEditor('old', { loader, onReady: () => { ready++ } }, async ({ host, ref, getVal }) => {
      const stale = await started.promise
      await actRender(() => ref.current!.focus('end'))
      await actAsync(() => failure.reject(new Error('creation failed')))
      await waitQ(host, '.helmx-md-source-textarea')
      assert.ok(stale.signal?.aborted && host.textContent?.includes('creation failed'))
      await actType(q<HTMLTextAreaElement>(host, '.helmx-md-source-textarea')!, '# New')
      await actClick(buttonByText(host, 'WYSIWYG'))
      await waitQ(host, '.helmx-md-prosemirror h1')
      stale.onUserMarkdownChange('stale')
      assert.deepEqual([attempts, ready, getVal(), ref.current!.getMarkdown()], [2, 1, '# New', '# New'])
      assert.ok(document.activeElement !== q(host, '.helmx-md-prosemirror'))
      assert.ok(!host.textContent?.includes('creation failed'))
    }, '.helmx-md-loading')
  })

  test('metadata keeps unfinished lines across runtime load and editor creation', async () => {
    const runtime = await preloadMarkdownEditorRuntime()
    const loading = deferred<MarkdownEditorRuntime>(), creating = deferred(), release = deferred()
    const loader = createMarkdownEditorLoader(() => loading.promise)
    await withStatefulEditor('---\ntitle: Hello\n---\n\nBody', { loader }, async ({ host, getVal }) => {
      const field = q<HTMLTextAreaElement>(host, '.helmx-md-frontmatter-textarea')!
      await actType(field, 'title: Hello\n')
      await actAsync(() => loading.resolve({
        async createMarkdownWysiwygEditor(options) {
          creating.resolve()
          await release.promise
          return runtime.createMarkdownWysiwygEditor(options)
        },
      }))
      await creating.promise
      assert.equal(field.value, 'title: Hello\n')
      await actType(field, `${field.value}author: A\n`)
      await actAsync(release.resolve)
      await waitNoQ(host, '.helmx-md-loading')
      assert.equal(field.value, 'title: Hello\nauthor: A\n')
      await actType(field, `${field.value}priority: 1`)
      assert.equal(getVal(), '---\ntitle: Hello\nauthor: A\npriority: 1\n---\n\nBody')
    }, '.helmx-md-loading')
  })

  test('changes made during creation reach the same editor before onReady without emitting edits', async () => {
    const runtime = await preloadMarkdownEditorRuntime()
    const created = deferred(), release = deferred()
    const emitted: string[] = []
    let calls = 0
    const loader = createMarkdownEditorLoader(async () => ({
      async createMarkdownWysiwygEditor(options) {
        calls++
        const instance = await runtime.createMarkdownWysiwygEditor(options)
        created.resolve()
        await release.promise
        return instance
      },
    }))
    const ready: string[] = []
    const view = (updated: boolean) => (
      <MarkdownEditor loader={loader} value={updated ? 'New {{name}}' : 'Old'} readOnly={updated}
        placeholder={updated ? 'Updated' : 'Initial'} aria-label={updated ? 'New label' : 'Old label'}
        required={updated} highlightTemplateSlots={updated} onChange={text => emitted.push(text)}
        onReady={() => ready.push(document.querySelector('.helmx-md-prosemirror')?.getAttribute('aria-label') ?? '')} />
    )
    await withMountedRoot(view(false), async ({ host, rerender }) => {
      await created.promise
      const pm = q(host, '.helmx-md-prosemirror')!
      await rerender(view(true))
      await actAsync(release.resolve)
      await waitNoQ(host, '.helmx-md-loading')
      assert.deepEqual(ready, ['New label'])
      assert.deepEqual([pm.textContent, pm.getAttribute('contenteditable'), pm.getAttribute('aria-required'), pm.dataset.placeholder],
        ['New {{name}}', 'false', 'true', 'Updated'])
      assert.equal(q(pm, '.helmx-md-slot-pill')?.textContent, '{{name}}')
      await rerender(view(false))
      assert.ok(q(host, '.helmx-md-prosemirror') === pm)
      assert.deepEqual([calls, emitted, pm.textContent, pm.getAttribute('contenteditable'), pm.getAttribute('aria-required')], [1, [], 'Old', 'true', null])
    })
  })

  test('a late editor from a replaced loader cannot publish changes or displace the live instance', async () => {
    const runtime = await preloadMarkdownEditorRuntime()
    const created = deferred<MarkdownWysiwygEditorOptions>()
    const release = deferred()
    const events: string[] = []
    const slow = createMarkdownEditorLoader(async () => ({
      async createMarkdownWysiwygEditor(options) {
        const instance = await runtime.createMarkdownWysiwygEditor(options)
        created.resolve(options)
        await release.promise
        return { ...instance, destroy: () => { events.push('destroy'); instance.destroy() } }
      },
    }))
    const view = (value: string, loader?: typeof slow) => (
      <MarkdownEditor value={value} loader={loader} onChange={text => events.push(text)} onReady={() => events.push(value)}
        onSave={() => events.push('save')} onEditorKeyDown={() => { events.push('key') }} />
    )
    await withMountedRoot(view('first', slow), async ({ host, rerender }) => {
      const pending = await created.promise
      await rerender(view('second'))
      await waitForCondition(() => events.includes('second'))
      assert.ok(pending.signal?.aborted)
      pending.onUserMarkdownChange('stale')
      pending.onSave?.()
      pending.onKeyDown?.(new KeyboardEvent('keydown', { key: 'x' }), { textBeforeCursor: '', isAtDocStart: true, isAtDocEnd: true, inStructuredBlock: false })
      await actAsync(release.resolve)
      assert.deepEqual(events, ['second', 'destroy'])
      assert.deepEqual(qa(host, '.helmx-md-prosemirror').map(node => node.textContent), ['second'])
    })
  })

  test('loadingContent replaces the default spinner while the runtime hydrates and clears once ready', async () => {
    const pending = deferred<MarkdownEditorRuntime>()
    const realRuntime = await preloadMarkdownEditorRuntime()
    await withStatefulEditor('Kept body', {
      loader: createMarkdownEditorLoader(() => pending.promise), loadingContent: <div className="test-loading-keep">Kept body</div>,
    }, async ({ host }) => {
      const loading = q(host, '.helmx-md-loading')!
      assert.ok(loading !== null && q(loading, '.test-loading-keep') !== null && q(loading, '.helmx-loading-state') === null && q(loading, '.helmx-md-prosemirror') === null)
      await actAsync(() => pending.resolve(realRuntime))
      await waitForCondition(() => q(host, '.helmx-md-prosemirror') !== null && q(host, '.helmx-md-loading') === null)
      assert.ok(q(host, '.test-loading-keep') === null && q(host, '.helmx-md-prosemirror')?.textContent?.includes('Kept body'))
    }, '.helmx-md-loading')
  })

  test('IME composition never pops the slash menu or {{ quick-pick; compositionend re-syncs the triggers', async () => {
    await withStatefulEditor('', { variant: 'field', enableTemplateSlotInserter: true, loader: preloadLoader() }, async ({ host, pm, ins }) => {
      await actRender(() => { pm.dispatchEvent(new Event('compositionstart', { bubbles: true })) })
      await ins('Deploy {{'); assert.ok(q(host, '.helmx-md-quickpick') === null)
      await actRender(() => { pm.dispatchEvent(new Event('compositionend', { bubbles: true })) })
      await waitQ(host, '.helmx-md-quickpick')
      await actKey(pm, 'Escape'); await waitNoQ(host, '.helmx-md-quickpick')
    })
    await withStatefulEditor('', { variant: 'document', loader: preloadLoader() }, async ({ host, pm, ins }) => {
      await actRender(() => { pm.dispatchEvent(new Event('compositionstart', { bubbles: true })) })
      await ins('/warn'); assert.ok(q(host, '[data-md-slash-menu="true"]') === null)
      await actRender(() => { pm.dispatchEvent(new Event('compositionend', { bubbles: true })) })
      await waitQ(host, '[data-md-slash-menu="true"]')
      await actKey(pm, 'Enter'); await waitNoQ(host, '[data-md-slash-menu="true"]')
    })
  })

  test('shared highlight-shared and markdown-syntax single-source helpers enforce aliases, HTML line splitting, alerts, and fences', () => {
    assert.deepEqual(['docker', 'proto', 'ps1', 'ex', 'vue'].map(resolveHighlightLanguage), ['dockerfile', 'protobuf', 'powershell', 'elixir', 'xml'])
    assert.deepEqual(
      splitHighlightedHtmlLines('<span class="hljs-string">l1\nl2</span>\nplain\n', true),
      ['<span class="hljs-string">l1</span>', '<span class="hljs-string">l2</span>', 'plain'],
    )
    assert.deepEqual([...GITHUB_ALERT_KINDS], ['note', 'tip', 'important', 'warning', 'caution'])
    for (const kind of GITHUB_ALERT_KINDS) assert.ok(isGitHubAlertKind(kind) && GITHUB_ALERT_ICONS[kind].length > 0)
    assert.ok(!isGitHubAlertKind('info'))
    assert.equal(postProcessSerializedMarkdown('> \\[!IMPORTANT\\]'), '> [!IMPORTANT]')

    const backtick = matchMarkdownFenceOpen('```ts')!
    assert.deepEqual(backtick, { char: '`', length: 3, indent: 0 })
    assert.equal(matchMarkdownFenceOpen('```info`bad'), null)
    assert.equal(matchMarkdownFenceOpen('    ```ts'), null)
    assert.deepEqual(matchMarkdownFenceOpen('> ```py', { allowBlockquote: true }), { char: '`', length: 3, indent: 0 })
    assert.ok(isMarkdownFenceClose('````  ', backtick) && !isMarkdownFenceClose('```ts', backtick))
    assert.ok(isMarkdownFenceClose('> ```', backtick, { allowBlockquote: true, allowTabIndent: true }))
  })
})
