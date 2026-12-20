/**
 * composer-shell-props & composer-model 共享装配管线契约测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { COMPOSER_MENU_SLOT, CORE_WORKSPACE_REF_PROVIDER, type ContextReference, type Profile } from '@helmx/protocol/browser'
import { insertTriggerSymbol, type QualifiedCommand } from '../src/lib/commands-model.js'
import { resolveSlashTemplateApplication, resolveStarterApplication } from '../src/conversation/composer-model.js'
import {
  buildComposerCompletionGroup,
  buildComposerDndGroup,
  buildComposerDraftGroup,
  buildComposerPlusMenuGroup,
  useComposerShellWiring,
  useComposerTemplateControls,
  useTemplateExitFocus,
  validateComposerTemplate,
  type ComposerShellWiringInput,
  type ComposerShellWiringResult,
  type ComposerTemplateHandleLike,
  type UseComposerCompletionsResult,
} from '../src/conversation/composer-shell-props.js'
import { createTemplateSession, type TemplateSessionState } from '../src/conversation/template-slots-model.js'
import type { UseComposerAttachmentsResult } from '../src/conversation/use-composer-attachments.js'
import { ensureHappyDom, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()
const e = React.createElement
afterEach(() => resetHappyDom())

const noop = (): void => {}
const fileHandlers: UseComposerAttachmentsResult = {
  fileInputRef: { current: null }, dragging: true, openFilePicker: () => {}, onPaste: () => {},
  onDragEnter: () => {}, onDragOver: () => {}, onDragLeave: () => {}, onDrop: () => {}, onFileInputChange: () => {},
}
const completions: UseComposerCompletionsResult = {
  slashOpen: true, popoverQuery: 'sk', slashMenuItems: [{ id: 'skill:a', label: 'A' }],
  completionOpen: false, completionTrigger: '@',
  completionSnapshot: { hasSources: false, items: [], total: 0, truncated: false, loading: false, errors: [] },
  detectPopover: noop, handleTextareaKeyUp: () => {}, handleTextareaClick: () => {},
  shouldDeferKeyToPopover: () => false, applySlashPick: () => {}, closeSlashPopover: () => {},
  applyCompletionPick: () => {}, selectCompletionCategory: () => {}, clearCompletionCategory: () => {},
  closeCompletionPopover: () => {}, resetPopovers: noop,
}
const textareaRef = { current: null }
const onKeyDown = (): void => {}

test('shell prop builders: draft, dnd, plusMenu, and completion groups forward state and handler identities', () => {
  const calls: string[] = []
  const draft = buildComposerDraftGroup({
    textareaRef, ariaLabel: 'aria', value: 'hello', placeholder: 'ph',
    onDraftTextChange: (next) => calls.push(`draft:${next}`), onKeyDown,
    completions: { ...completions, detectPopover: (v, c) => calls.push(`detect:${v}@${c}`) }, fileHandlers,
  })
  assert.ok(draft.textareaRef === textareaRef && draft.onKeyDown === onKeyDown && draft.onKeyUp === completions.handleTextareaKeyUp && draft.onClick === completions.handleTextareaClick && draft.onPaste === fileHandlers.onPaste)
  assert.deepEqual([draft.ariaLabel, draft.value, draft.placeholder, 'readOnly' in draft], ['aria', 'hello', 'ph', false])
  draft.onTextChange('hello @al', 9)
  assert.deepEqual(calls, ['draft:hello @al', 'detect:hello @al@9'])
  assert.equal(buildComposerDraftGroup({ textareaRef, ariaLabel: 'aria', value: '', placeholder: 'ph', readOnly: true, onDraftTextChange: noop, onKeyDown, completions, fileHandlers }).readOnly, true)

  const dnd = buildComposerDndGroup(fileHandlers)
  assert.ok(dnd.dragging && dnd.onDragEnter === fileHandlers.onDragEnter && dnd.onDragOver === fileHandlers.onDragOver && dnd.onDragLeave === fileHandlers.onDragLeave && dnd.onDrop === fileHandlers.onDrop)

  const renderSlot = () => null
  const commands: [] = []
  const onRunCommand = () => {}
  const menu = buildComposerPlusMenuGroup(fileHandlers, { uploadButtonLabel: 'upload', uploadDisabled: true, renderSlot, commands, commandsDisabled: false, onRunCommand })
  assert.ok(menu.fileInputRef === fileHandlers.fileInputRef && menu.onOpenFilePicker === fileHandlers.openFilePicker && menu.onFileInputChange === fileHandlers.onFileInputChange)
  assert.ok(menu.renderSlot === renderSlot && menu.commands === commands && menu.onRunCommand === onRunCommand)
  assert.deepEqual([menu.uploadButtonLabel, menu.uploadDisabled, menu.commandsDisabled], ['upload', true, false])
  const standbyMenu = buildComposerPlusMenuGroup(fileHandlers, { uploadButtonLabel: 'choose', disabled: true })
  assert.deepEqual([standbyMenu.disabled, 'commands' in standbyMenu, 'uploadDisabled' in standbyMenu], [true, false, false])

  const group = buildComposerCompletionGroup(completions)
  assert.deepEqual([group.slashOpen, group.popoverQuery, group.completionOpen, group.completionTrigger], [true, 'sk', false, '@'])
  assert.ok(
    group.slashMenuItems === completions.slashMenuItems && group.detectPopover === completions.detectPopover && group.onPickSlash === completions.applySlashPick &&
    group.onCloseSlash === completions.closeSlashPopover && group.completionSnapshot === completions.completionSnapshot &&
    group.onPickCompletion === completions.applyCompletionPick && group.onSelectCompletionCategory === completions.selectCompletionCategory &&
    group.onClearCompletionCategory === completions.clearCompletionCategory && group.onCloseCompletion === completions.closeCompletionPopover,
  )
})

test('insertTriggerSymbol keeps a word separator, replaces the selection and clamps the caret', () => {
  assert.deepEqual(insertTriggerSymbol('hello world', 11, 11, '/'), { next: 'hello world /', nextCaret: 13 })
  assert.deepEqual(insertTriggerSymbol('hello ', 6, 6, '@'), { next: 'hello @', nextCaret: 7 })
  assert.deepEqual(insertTriggerSymbol('abc', 0, 0, '/'), { next: '/abc', nextCaret: 1 })
  assert.deepEqual(insertTriggerSymbol('keep prefix and suffix', 5, 11, '/'), { next: 'keep / and suffix', nextCaret: 6 })
  assert.deepEqual(insertTriggerSymbol('ab', 99, 99, '@'), { next: 'ab @', nextCaret: 4 })
  assert.deepEqual(insertTriggerSymbol('ab', -3, -3, '/'), { next: '/ab', nextCaret: 1 })
})

test('resolveStarterApplication & resolveSlashTemplateApplication: plain insert, onlyIfEmpty, autoSend, and slotted template guards', () => {
  assert.deepEqual(resolveStarterApplication('', true, null, 'hello'), { kind: 'blocked', reasonKey: 'composer.draft.handleBeforeStarter' })
  assert.deepEqual(resolveSlashTemplateApplication('/tpl', true, null, 'hello'), { kind: 'blocked', reasonKey: 'composer.draft.handleBeforeStarter' })
  assert.deepEqual(resolveStarterApplication('  ', false, null, 'summarize', { onlyIfEmpty: true, autoSend: true }), { kind: 'plain', text: 'summarize', nextCaret: 9, shouldAutoSend: true })
  assert.deepEqual(resolveStarterApplication('existing', false, null, 'summarize', { onlyIfEmpty: true }), { kind: 'blocked', reasonKey: 'composer.draft.handleBeforeStarter' })
  assert.deepEqual(resolveStarterApplication('hello world', false, { selectionStart: 6, selectionEnd: 11 }, 'helmx', { autoSend: true }), { kind: 'plain', text: 'hello helmx', nextCaret: 11, shouldAutoSend: false })
  assert.deepEqual(resolveStarterApplication('a', false, null, 'b', { autoSend: true }), { kind: 'plain', text: 'ab', nextCaret: 2, shouldAutoSend: false })
  assert.equal(resolveStarterApplication('replace me', false, { selectionStart: 0, selectionEnd: 10 }, 'Fix {{target}}').kind, 'template')
  assert.deepEqual(resolveStarterApplication('keep me', false, { selectionStart: 7, selectionEnd: 7 }, 'Fix {{target}}'), { kind: 'blocked', reasonKey: 'composer.draft.clearTextBeforeTemplate' })
  assert.deepEqual(resolveStarterApplication('keep me', false, null, 'Fix {{target}}', { onlyIfEmpty: true }), { kind: 'blocked', reasonKey: 'composer.draft.handleBeforeStarter' })

  assert.deepEqual(resolveSlashTemplateApplication('/rev', false, { selectionStart: 4, selectionEnd: 4 }, 'Review diff', { autoSend: true }), { kind: 'plain', text: 'Review diff', nextCaret: 11, shouldAutoSend: true })
  assert.deepEqual(resolveSlashTemplateApplication('prefix /rev', false, { selectionStart: 11, selectionEnd: 11 }, 'Review diff', { autoSend: true }), { kind: 'plain', text: 'prefix Review diff', nextCaret: 18, shouldAutoSend: false })
  assert.equal(resolveSlashTemplateApplication('/fix', false, { selectionStart: 4, selectionEnd: 4 }, 'Fix {{bug}}').kind, 'template')
  assert.deepEqual(resolveSlashTemplateApplication('prefix /fix', false, { selectionStart: 11, selectionEnd: 11 }, 'Fix {{bug}}'), { kind: 'blocked', reasonKey: 'composer.draft.clearTextBeforeTemplate' })
})

test('useComposerShellWiring: plusMenu dedupe, IME Enter guard, and active vs standby per-side differences', async () => {
  const conv = makeConversation(7, { title: 'Conv 7', profileId: 'coder', cwd: '/repo', model: 'p/m', thinkingLevel: 'off', createdAt: 0, updatedAt: 0 })
  const profile: Profile = { id: 'coder', name: 'Coder' }
  const slotCmd: QualifiedCommand = { pluginId: 'builtin:has-slot', spec: { id: 'a', title: 'A', slash: 'a', actionId: 'a' } }
  const plainCmd: QualifiedCommand = { pluginId: 'builtin:no-slot', spec: { id: 'b', title: 'B', slash: 'b', actionId: 'b' } }
  const refs: ContextReference[] = [
    { provider: CORE_WORKSPACE_REF_PROVIDER, id: 'src/app.ts:10-20', label: 'app.ts' },
    { provider: 'builtin:notes', id: 'note-1', label: 'Note 1', target: 'screen:builtin:notes/library' },
  ]
  const store = makeTestStore({
    conversations: [conv], profiles: [profile], plugins: [makePlugin({ id: 'builtin:notes' })],
    uiContributions: [
      { pluginId: 'builtin:has-slot', surface: 'commandPalette', spec: slotCmd.spec },
      { pluginId: 'builtin:notes', surface: 'screen', spec: { id: 'library', label: { en: 'Library', 'zh-CN': '笔记库' }, client: { module: 'index.tsx', export: 'Library' } } },
      { pluginId: 'builtin:no-slot', surface: 'commandPalette', spec: plainCmd.spec },
      { pluginId: 'builtin:has-slot', surface: 'plugin.slot', spec: { target: COMPOSER_MENU_SLOT, id: 'menu', client: { module: 'index.tsx', export: 'Menu' } } },
    ],
  })

  const ta = document.createElement('textarea')
  document.body.appendChild(ta)
  let latest!: ComposerShellWiringResult
  const [submits, extraKeys]: [string[], string[]] = [[], []]
  const Probe = ({ props }: { props: ComposerShellWiringInput }) => { latest = useComposerShellWiring(props); return null }
  const baseInput = (): ComposerShellWiringInput => ({
    textareaRef: { current: ta }, draftText: '', readLiveDraft: () => '', setDraftState: noop,
    ariaLabel: 'input', placeholder: 'ph', conversation: conv, profile, skillScope: undefined,
    slashPluginCommands: [slotCmd, plainCmd], onRunPluginCommand: noop, onRunPluginCommandDirect: noop,
    resetKey: 7, references: refs, onStageReference: noop, onRemoveReference: noop,
    referencesDisabled: true, shortcutActive: false, onFiles: noop, renderMenuSlot: () => null,
    onSubmitEnter: () => submits.push('enter'), onExtraKeyDown: (ev) => extraKeys.push(ev.key),
  })
  const fakeKey = (init: Record<string, unknown>) => ({
    key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, defaultPrevented: false,
    preventDefault: noop, stopPropagation: noop, nativeEvent: { defaultPrevented: false, isComposing: false, keyCode: 13 }, ...init,
  }) as unknown as React.KeyboardEvent<HTMLTextAreaElement>

  try {
    await withStoreRoot(store, e(Probe, { props: baseInput() }), async ({ rerender }) => {
      assert.deepEqual(['readOnly' in latest.shellProps.draft, 'disabled' in latest.shellProps.plusMenu, 'uploadDisabled' in latest.shellProps.plusMenu, latest.shellProps.shortcuts?.active], [false, false, false, false])
      assert.deepEqual(latest.shellProps.plusMenu.commands?.map((c) => c.pluginId), ['builtin:no-slot'])
      assert.deepEqual([latest.shellProps.references?.length, typeof latest.shellProps.references?.[0]?.onPreview, typeof latest.shellProps.references?.[1]?.onPreview, latest.shellProps.references?.[0]?.removeDisabled], [2, 'function', 'function', true])

      latest.shellProps.draft.onKeyDown(fakeKey({ nativeEvent: { defaultPrevented: false, isComposing: true, keyCode: 229 } }))
      assert.deepEqual(submits, [])
      latest.shellProps.draft.onKeyDown(fakeKey({}))
      assert.deepEqual(submits, ['enter'])
      latest.shellProps.draft.onKeyDown(fakeKey({ key: 'Escape', nativeEvent: { defaultPrevented: false, isComposing: false, keyCode: 27 } }))
      assert.deepEqual(extraKeys, ['Escape'])

      await rerender(e(Probe, { props: { ...baseInput(), conversation: undefined, locked: true, referencesDisabled: undefined, shortcutActive: undefined, onExtraKeyDown: undefined } }))
      assert.deepEqual([latest.shellProps.draft.readOnly, latest.shellProps.plusMenu.disabled, latest.shellProps.plusMenu.uploadDisabled, 'active' in (latest.shellProps.shortcuts ?? {})], [true, true, true, false])
      assert.deepEqual([latest.shellProps.references?.[0]?.onPreview, typeof latest.shellProps.references?.[1]?.onPreview, latest.shellProps.references?.[0]?.removeDisabled], [undefined, 'function', true])
    })
  } finally { ta.remove() }
})

test('useTemplateExitFocus: focuses textarea at end/start after exiting template session, and supports cancellation', async () => {
  const ta = Object.assign(document.createElement('textarea'), { value: 'rendered text' })
  document.body.appendChild(ta)
  const taRef = { current: ta as HTMLTextAreaElement | null }
  const session = createTemplateSession('Fix {{item}}')!.session
  let schedule!: (mode: 'end' | 'start' | null) => void
  const Probe = ({ s }: { s: TemplateSessionState | undefined }) => { schedule = useTemplateExitFocus(s, taRef); return null }
  try {
    await withMountedRoot(e(Probe, { s: session }), async ({ rerender }) => {
      ta.blur(); schedule('end'); await rerender(e(Probe, { s: undefined }))
      assert.ok(document.activeElement === ta && ta.selectionStart === ta.value.length)

      await rerender(e(Probe, { s: session }))
      ta.blur(); schedule('start'); await rerender(e(Probe, { s: undefined }))
      assert.ok(document.activeElement === ta && ta.selectionStart === 0)

      await rerender(e(Probe, { s: session }))
      ta.blur(); schedule('end'); schedule(null); await rerender(e(Probe, { s: undefined }))
      assert.ok(document.activeElement !== ta)
    })
  } finally { ta.remove() }
})

test('validateComposerTemplate & useComposerTemplateControls: validation, slot updates, exit-to-text, and clear', async () => {
  let validCalls = 0
  let validResult = false
  const handleRef = { current: { validateAndFocusMissing: () => { validCalls += 1; return validResult } } as ComposerTemplateHandleLike | null }
  const session = createTemplateSession('Fix {{item}}')!.session
  assert.equal(validateComposerTemplate(undefined, handleRef), true)
  assert.equal(validCalls, 0)
  assert.equal(validateComposerTemplate(session, { current: null }), true)
  assert.equal(validateComposerTemplate(session, handleRef), false)
  validResult = true
  assert.equal(validateComposerTemplate(session, handleRef), true)
  assert.equal(validCalls, 2)

  const ta = Object.assign(document.createElement('textarea'), { value: '' })
  document.body.appendChild(ta)
  const taRef = { current: ta as HTMLTextAreaElement | null }
  const sessionRef = { current: session as TemplateSessionState | undefined }
  const patches: Array<{ text?: string; templateSession: TemplateSessionState | undefined }> = []
  let cleared = 0
  let controls!: ReturnType<typeof useComposerTemplateControls>
  const Probe = ({ s }: { s: TemplateSessionState | undefined }) => {
    controls = useComposerTemplateControls({
      templateSession: s,
      textareaRef: taRef,
      readSession: () => sessionRef.current,
      onPatch: (patch) => { patches.push(patch); sessionRef.current = patch.templateSession },
      onClear: () => { cleared += 1; sessionRef.current = undefined },
    })
    return null
  }
  try {
    await withMountedRoot(e(Probe, { s: session }), async ({ rerender }) => {
      controls.updateTemplateSlot('item', 'bug')
      assert.equal(patches.at(-1)?.text, 'Fix bug')
      assert.ok(sessionRef.current !== undefined)
      ta.value = patches.at(-1)!.text!
      ta.blur()
      controls.exitTemplateToPlainText()
      await rerender(e(Probe, { s: undefined }))
      assert.ok(document.activeElement === ta && ta.selectionStart === ta.value.length)

      sessionRef.current = session
      await rerender(e(Probe, { s: session }))
      ta.blur()
      controls.clearTemplateSession()
      await rerender(e(Probe, { s: undefined }))
      assert.equal(cleared, 1)
      assert.ok(document.activeElement === ta && ta.selectionStart === 0)
    })
  } finally { ta.remove() }
})
