/**
 * composer-shell-props & composer-model 共享装配管线契约测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import {
  COMPOSER_MENU_SLOT,
  CORE_WORKSPACE_REF_PROVIDER,
  type ContextReference,
  type Profile,
} from '@helmx/protocol/browser'
import type { QualifiedCommand } from '../src/lib/commands-model.js'
import { resolveSlashTemplateApplication, resolveStarterApplication } from '../src/conversation/composer-model.js'
import {
  buildComposerCompletionGroup,
  buildComposerDndGroup,
  buildComposerDraftGroup,
  buildComposerPlusMenuGroup,
  useComposerShellWiring,
  useTemplateExitFocus,
  type ComposerShellWiringInput,
  type ComposerShellWiringResult,
  type UseComposerCompletionsResult,
} from '../src/conversation/composer-shell-props.js'
import { createTemplateSession, type TemplateSessionState } from '../src/conversation/template-slots-model.js'
import type { UseComposerAttachmentsResult } from '../src/conversation/use-composer-attachments.js'
import { ensureHappyDom, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const e = React.createElement

afterEach(() => resetHappyDom())

const noop = (): void => {}
const openFilePicker = (): void => {}
const onPaste = (): void => {}
const onDragEnter = (): void => {}
const onDragOver = (): void => {}
const onDragLeave = (): void => {}
const onDrop = (): void => {}
const onFileInputChange = (): void => {}
const fileHandlers: UseComposerAttachmentsResult = {
  fileInputRef: { current: null },
  dragging: true,
  openFilePicker,
  onPaste,
  onDragEnter,
  onDragOver,
  onDragLeave,
  onDrop,
  onFileInputChange,
}

const handleTextareaKeyUp = (): void => {}
const handleTextareaClick = (): void => {}
const applySlashPick = (): void => {}
const closeSlashPopover = (): void => {}
const applyCompletionPick = (): void => {}
const selectCompletionCategory = (): void => {}
const clearCompletionCategory = (): void => {}
const closeCompletionPopover = (): void => {}
const completions: UseComposerCompletionsResult = {
  slashOpen: true,
  popoverQuery: 'sk',
  slashMenuItems: [{ id: 'skill:a', label: 'A' }],
  completionOpen: false,
  completionTrigger: '@',
  completionSnapshot: { hasSources: false, items: [], total: 0, truncated: false, loading: false, errors: [] },
  detectPopover: noop,
  handleTextareaKeyUp,
  handleTextareaClick,
  shouldDeferKeyToPopover: () => false,
  applySlashPick,
  closeSlashPopover,
  applyCompletionPick,
  selectCompletionCategory,
  clearCompletionCategory,
  closeCompletionPopover,
  resetPopovers: noop,
}
const textareaRef = { current: null }
const onKeyDown = (): void => {}

test('draft group: a text change writes the draft first and then re-detects popovers with the caret; handlers pass through by identity', () => {
  const calls: string[] = []
  const draft = buildComposerDraftGroup({
    textareaRef,
    ariaLabel: 'aria',
    value: 'hello',
    placeholder: 'ph',
    onDraftTextChange: (next) => calls.push(`draft:${next}`),
    onKeyDown,
    completions: { ...completions, detectPopover: (v, c) => calls.push(`detect:${v}@${c}`) },
    fileHandlers,
  })
  assert.ok(draft.textareaRef === textareaRef && draft.onKeyDown === onKeyDown)
  assert.equal(draft.ariaLabel, 'aria')
  assert.equal(draft.value, 'hello')
  assert.equal(draft.placeholder, 'ph')
  assert.equal('readOnly' in draft, false)
  assert.ok(draft.onKeyUp === handleTextareaKeyUp && draft.onClick === handleTextareaClick && draft.onPaste === onPaste)
  draft.onTextChange('hello @al', 9)
  assert.deepEqual(calls, ['draft:hello @al', 'detect:hello @al@9'])

  const readOnlyDraft = buildComposerDraftGroup({
    textareaRef,
    ariaLabel: 'aria',
    value: '',
    placeholder: 'ph',
    readOnly: true,
    onDraftTextChange: noop,
    onKeyDown,
    completions,
    fileHandlers,
  })
  assert.equal(readOnlyDraft.readOnly, true)
})

test('dnd group: the five drag attributes are the attachment hook handlers themselves', () => {
  const dnd = buildComposerDndGroup(fileHandlers)
  assert.equal(dnd.dragging, true)
  assert.ok(dnd.onDragEnter === onDragEnter && dnd.onDragOver === onDragOver && dnd.onDragLeave === onDragLeave &&
    dnd.onDrop === onDrop)
})

test('plus menu: the file binding comes from the attachment hook while label, flags and menu content come from the caller', () => {
  const renderSlot = (): null => null
  const commands: [] = []
  const onRunCommand = (): void => {}
  const menu = buildComposerPlusMenuGroup(fileHandlers, {
    uploadButtonLabel: 'upload',
    uploadDisabled: true,
    renderSlot,
    commands,
    commandsDisabled: false,
    onRunCommand,
  })
  assert.ok(menu.fileInputRef === fileHandlers.fileInputRef && menu.onOpenFilePicker === openFilePicker &&
    menu.onFileInputChange === onFileInputChange)
  assert.equal(menu.uploadButtonLabel, 'upload')
  assert.equal(menu.uploadDisabled, true)
  assert.ok(menu.renderSlot === renderSlot && menu.commands === commands && menu.onRunCommand === onRunCommand)
  assert.equal(menu.commandsDisabled, false)
  const standbyMenu = buildComposerPlusMenuGroup(fileHandlers, { uploadButtonLabel: 'choose', disabled: true })
  assert.equal(standbyMenu.disabled, true)
  assert.equal('commands' in standbyMenu, false)
  assert.equal('uploadDisabled' in standbyMenu, false)
})

test('completion group: hook state and pick / close actions map one-to-one onto the shell prop names', () => {
  const group = buildComposerCompletionGroup(completions)
  assert.equal(group.slashOpen, true)
  assert.equal(group.popoverQuery, 'sk')
  assert.ok(group.slashMenuItems === completions.slashMenuItems && group.onPickSlash === applySlashPick &&
    group.onCloseSlash === closeSlashPopover)
  assert.equal(group.completionOpen, false)
  assert.equal(group.completionTrigger, '@')
  assert.ok(
    group.completionSnapshot === completions.completionSnapshot &&
      group.onPickCompletion === applyCompletionPick &&
      group.onSelectCompletionCategory === selectCompletionCategory &&
      group.onClearCompletionCategory === clearCompletionCategory &&
      group.onCloseCompletion === closeCompletionPopover,
  )
})

test('resolveStarterApplication & resolveSlashTemplateApplication: plain insert, onlyIfEmpty, autoSend, and slotted template guards', () => {
  assert.deepEqual(
    resolveStarterApplication('', true, null, 'hello'),
    { kind: 'blocked', reasonKey: 'composer.draft.handleBeforeStarter' },
  )
  assert.deepEqual(
    resolveSlashTemplateApplication('/tpl', true, null, 'hello'),
    { kind: 'blocked', reasonKey: 'composer.draft.handleBeforeStarter' },
  )
  assert.deepEqual(resolveStarterApplication('  ', false, null, 'summarize', { onlyIfEmpty: true, autoSend: true }), {
    kind: 'plain',
    text: 'summarize',
    nextCaret: 9,
    shouldAutoSend: true,
  })
  assert.deepEqual(resolveStarterApplication('existing', false, null, 'summarize', { onlyIfEmpty: true }), {
    kind: 'blocked',
    reasonKey: 'composer.draft.handleBeforeStarter',
  })
  assert.deepEqual(resolveStarterApplication(
    'hello world',
    false,
    { selectionStart: 6, selectionEnd: 11 },
    'helmx',
    { autoSend: true },
  ), {
    kind: 'plain',
    text: 'hello helmx',
    nextCaret: 11,
    shouldAutoSend: false,
  })
  assert.deepEqual(
    resolveStarterApplication('a', false, null, 'b', { autoSend: true }),
    { kind: 'plain', text: 'ab', nextCaret: 2, shouldAutoSend: false },
  )
  assert.equal(
    resolveStarterApplication('replace me', false, { selectionStart: 0, selectionEnd: 10 }, 'Fix {{target}}').kind,
    'template',
  )
  assert.deepEqual(resolveStarterApplication(
    'keep me',
    false,
    { selectionStart: 7, selectionEnd: 7 },
    'Fix {{target}}',
  ), {
    kind: 'blocked',
    reasonKey: 'composer.draft.clearTextBeforeTemplate',
  })
  assert.deepEqual(resolveStarterApplication('keep me', false, null, 'Fix {{target}}', { onlyIfEmpty: true }), {
    kind: 'blocked',
    reasonKey: 'composer.draft.handleBeforeStarter',
  })
  assert.deepEqual(resolveSlashTemplateApplication(
    '/rev',
    false,
    { selectionStart: 4, selectionEnd: 4 },
    'Review diff',
    { autoSend: true },
  ), {
    kind: 'plain',
    text: 'Review diff',
    nextCaret: 11,
    shouldAutoSend: true,
  })
  assert.deepEqual(resolveSlashTemplateApplication(
    'prefix /rev',
    false,
    { selectionStart: 11, selectionEnd: 11 },
    'Review diff',
    { autoSend: true },
  ), {
    kind: 'plain',
    text: 'prefix Review diff',
    nextCaret: 18,
    shouldAutoSend: false,
  })
  assert.equal(
    resolveSlashTemplateApplication('/fix', false, { selectionStart: 4, selectionEnd: 4 }, 'Fix {{bug}}').kind,
    'template',
  )
  assert.deepEqual(resolveSlashTemplateApplication(
    'prefix /fix',
    false,
    { selectionStart: 11, selectionEnd: 11 },
    'Fix {{bug}}',
  ), {
    kind: 'blocked',
    reasonKey: 'composer.draft.clearTextBeforeTemplate',
  })
})

test('useComposerShellWiring: enforces shared plusMenu dedupe, IME Enter guard, and active vs standby per-side differences', async () => {
  const conv = makeConversation(
    7,
    {
      title: 'Conv 7',
      profileId: 'coder',
      cwd: '/repo',
      model: 'p/m',
      thinkingLevel: 'off',
      createdAt: 0,
      updatedAt: 0,
    },
  )
  const profile: Profile = { id: 'coder', name: 'Coder' }
  const slotCmd: QualifiedCommand = {
    pluginId: 'builtin:has-slot',
    spec: { id: 'a', title: 'A', slash: 'a', actionId: 'a' },
  }
  const plainCmd: QualifiedCommand = {
    pluginId: 'builtin:no-slot',
    spec: { id: 'b', title: 'B', slash: 'b', actionId: 'b' },
  }
  const refs: ContextReference[] = [
    { provider: CORE_WORKSPACE_REF_PROVIDER, id: 'src/app.ts:10-20', label: 'app.ts' },
    { provider: 'builtin:notes', id: 'note-1', label: 'Note 1', target: 'screen:builtin:notes/library' },
  ]
  const store = makeTestStore({
    conversations: [conv],
    profiles: [profile],
    plugins: [makePlugin({ id: 'builtin:notes' })],
    uiContributions: [
      { pluginId: 'builtin:has-slot', surface: 'commandPalette', spec: slotCmd.spec },
      {
        pluginId: 'builtin:notes',
        surface: 'screen',
        spec: { id: 'library', label: { en: 'Library', 'zh-CN': '笔记库' }, client: { module: 'index.tsx', export: 'Library' } },
      },
      { pluginId: 'builtin:no-slot', surface: 'commandPalette', spec: plainCmd.spec },
      {
        pluginId: 'builtin:has-slot',
        surface: 'plugin.slot',
        spec: { target: COMPOSER_MENU_SLOT, id: 'menu', client: { module: 'index.tsx', export: 'Menu' } },
      },
    ],
  })

  const ta = document.createElement('textarea')
  document.body.appendChild(ta)
  let latest: ComposerShellWiringResult | null = null
  const submits: string[] = []
  const extraKeys: string[] = []
  const Probe = ({ props }: { props: ComposerShellWiringInput }): React.ReactNode => {
    latest = useComposerShellWiring(props)
    return null
  }
  const baseInput = (): ComposerShellWiringInput => ({
    textareaRef: { current: ta as HTMLTextAreaElement | null },
    draftText: '',
    readLiveDraft: () => '',
    setDraftState: noop,
    ariaLabel: 'input',
    placeholder: 'ph',
    conversation: conv,
    profile,
    skillScope: undefined,
    slashPluginCommands: [slotCmd, plainCmd],
    onRunPluginCommand: noop,
    onRunPluginCommandDirect: noop,
    resetKey: 7,
    references: refs,
    onStageReference: noop,
    onRemoveReference: noop,
    referencesDisabled: true,
    shortcutActive: false,
    onFiles: noop,
    renderMenuSlot: () => null,
    onSubmitEnter: () => submits.push('enter'),
    onExtraKeyDown: (ev) => extraKeys.push(ev.key),
  })

  try {
    await withMountedRoot(e(
      HostStoreProviders,
      { value: store },
      e(Probe, { props: baseInput() }),
    ), async ({ rerender }) => {
      const active = latest!
      assert.equal('readOnly' in active.shellProps.draft, false)
      assert.equal('disabled' in active.shellProps.plusMenu, false)
      assert.equal('uploadDisabled' in active.shellProps.plusMenu, false)
      assert.equal(active.shellProps.shortcuts?.active, false)
      assert.deepEqual(active.shellProps.plusMenu.commands?.map((c) => c.pluginId), ['builtin:no-slot'])
      assert.equal(active.shellProps.references?.length, 2)
      assert.equal(typeof active.shellProps.references?.[0]?.onPreview, 'function')
      assert.equal(typeof active.shellProps.references?.[1]?.onPreview, 'function')
      assert.equal(active.shellProps.references?.[0]?.removeDisabled, true)

      const fakeKey = (init: Record<string, unknown>) =>
        ({
          key: 'Enter',
          shiftKey: false,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          defaultPrevented: false,
          preventDefault: noop,
          stopPropagation: noop,
          nativeEvent: { defaultPrevented: false, isComposing: false, keyCode: 13 },
          ...init,
        }) as unknown as React.KeyboardEvent<HTMLTextAreaElement>
      active.shellProps.draft.onKeyDown(fakeKey({ nativeEvent: {
        defaultPrevented: false,
        isComposing: true,
        keyCode: 229,
      } }))
      assert.deepEqual(submits, [])
      active.shellProps.draft.onKeyDown(fakeKey({}))
      assert.deepEqual(submits, ['enter'])
      active.shellProps.draft.onKeyDown(fakeKey({
        key: 'Escape',
        nativeEvent: { defaultPrevented: false, isComposing: false, keyCode: 27 },
      }))
      assert.deepEqual(extraKeys, ['Escape'])

      await rerender(
        e(
          HostStoreProviders,
          { value: store },
          e(Probe, {
            props: {
              ...baseInput(),
              conversation: undefined,
              locked: true,
              referencesDisabled: undefined,
              shortcutActive: undefined,
              onExtraKeyDown: undefined,
            },
          }),
        ),
      )
      const standby = latest!
      assert.equal(standby.shellProps.draft.readOnly, true)
      assert.equal(standby.shellProps.plusMenu.disabled, true)
      assert.equal(standby.shellProps.plusMenu.uploadDisabled, true)
      assert.equal('active' in (standby.shellProps.shortcuts ?? {}), false)
      assert.equal(standby.shellProps.references?.[0]?.onPreview, undefined)
      assert.equal(typeof standby.shellProps.references?.[1]?.onPreview, 'function')
      assert.equal(standby.shellProps.references?.[0]?.removeDisabled, true)
    })
  } finally {
    ta.remove()
  }
})

test('useTemplateExitFocus: focuses textarea at end/start after exiting or clearing a template session, and supports cancellation', async () => {
  const ta = document.createElement('textarea')
  ta.value = 'rendered text'
  document.body.appendChild(ta)
  const taRef = { current: ta as HTMLTextAreaElement | null }
  const session = createTemplateSession('Fix {{item}}')!.session
  let schedule: ((mode: 'end' | 'start' | null) => void) | null = null
  const Probe = ({ activeSession }: { activeSession: TemplateSessionState | undefined }): React.ReactNode => {
    schedule = useTemplateExitFocus(activeSession, taRef)
    return null
  }
  try {
    await withMountedRoot(e(Probe, { activeSession: session }), async ({ rerender }) => {
      ta.blur()
      schedule!('end')
      await rerender(e(Probe, { activeSession: undefined }))
      assert.ok(document.activeElement === ta && ta.selectionStart === ta.value.length)

      await rerender(e(Probe, { activeSession: session }))
      ta.blur()
      schedule!('start')
      await rerender(e(Probe, { activeSession: undefined }))
      assert.ok(document.activeElement === ta && ta.selectionStart === 0)

      await rerender(e(Probe, { activeSession: session }))
      ta.blur()
      schedule!('end')
      schedule!(null)
      await rerender(e(Probe, { activeSession: undefined }))
      assert.ok(document.activeElement !== ta)
    })
  } finally {
    ta.remove()
  }
})
