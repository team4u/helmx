/**
 * composer-shell-props & composer-model 共享装配管线契约测试：
 * - buildComposer*Group：草稿先写后检、dnd/plusMenu/completions 身份透传与缺省键语义；
 * - resolveStarterApplication / resolveSlashTemplateApplication：纯文本、带变量模板、onlyIfEmpty、autoSend 与冲突阻止；
 * - useComposerShellWiring：活跃会话 vs 待命页差异锁（locked、workspace/external 引用预览、plusMenu 槽位去重、IME Enter 与额外键派发）；
 * - useTemplateExitFocus：退出模板编辑与清空模板后焦点与光标恢复。
 */
import './helpers/register-happy-dom.js'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import * as React from 'react'
import { act } from 'react'
import {
  COMPOSER_MENU_SLOT,
  CORE_WORKSPACE_REF_PROVIDER,
  type ContextReference,
  type ConversationSummary,
  type Profile,
} from '@helmx/protocol/browser'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')

import type { QualifiedCommand } from '../src/lib/commands-model.js'
import {
  resolveSlashTemplateApplication,
  resolveStarterApplication,
} from '../src/conversation/composer-model.js'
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

afterEach(() => {
  resetHappyDom()
})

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
    onDraftTextChange: (next) => {
      calls.push(`draft:${next}`)
    },
    onKeyDown,
    completions: {
      ...completions,
      detectPopover: (value, caret) => {
        calls.push(`detect:${value}@${caret}`)
      },
    },
    fileHandlers,
  })
  assert.ok(draft.textareaRef === textareaRef)
  assert.equal(draft.ariaLabel, 'aria')
  assert.equal(draft.value, 'hello')
  assert.equal(draft.placeholder, 'ph')
  assert.equal('readOnly' in draft, false, 'readOnly stays absent when unset (shell applies `?? false`)')
  assert.ok(draft.onKeyDown === onKeyDown)
  assert.ok(draft.onKeyUp === handleTextareaKeyUp)
  assert.ok(draft.onClick === handleTextareaClick)
  assert.ok(draft.onPaste === onPaste)
  draft.onTextChange('hello @al', 9)
  assert.deepEqual(
    calls,
    ['draft:hello @al', 'detect:hello @al@9'],
    'the draft is persisted before popover detection',
  )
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
  assert.ok(dnd.onDragEnter === onDragEnter)
  assert.ok(dnd.onDragOver === onDragOver)
  assert.ok(dnd.onDragLeave === onDragLeave)
  assert.ok(dnd.onDrop === onDrop)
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
  assert.ok(menu.fileInputRef === fileHandlers.fileInputRef)
  assert.ok(menu.onOpenFilePicker === openFilePicker)
  assert.ok(menu.onFileInputChange === onFileInputChange)
  assert.equal(menu.uploadButtonLabel, 'upload')
  assert.equal(menu.uploadDisabled, true)
  assert.ok(menu.renderSlot === renderSlot)
  assert.ok(menu.commands === commands)
  assert.equal(menu.commandsDisabled, false)
  assert.ok(menu.onRunCommand === onRunCommand)
  const standbyMenu = buildComposerPlusMenuGroup(fileHandlers, { uploadButtonLabel: 'choose', disabled: true })
  assert.equal(standbyMenu.disabled, true)
  assert.equal('commands' in standbyMenu, false, 'keys the caller did not set stay absent')
  assert.equal('uploadDisabled' in standbyMenu, false)
})

test('completion group: hook state and pick / close actions map one-to-one onto the shell prop names', () => {
  const group = buildComposerCompletionGroup(completions)
  assert.equal(group.slashOpen, true)
  assert.equal(group.popoverQuery, 'sk')
  assert.ok(group.slashMenuItems === completions.slashMenuItems)
  assert.ok(group.onPickSlash === applySlashPick)
  assert.ok(group.onCloseSlash === closeSlashPopover)
  assert.equal(group.completionOpen, false)
  assert.equal(group.completionTrigger, '@')
  assert.ok(group.completionSnapshot === completions.completionSnapshot)
  assert.ok(group.onPickCompletion === applyCompletionPick)
  assert.ok(group.onCloseCompletion === closeCompletionPopover)
})

test('resolveStarterApplication & resolveSlashTemplateApplication: plain insert, onlyIfEmpty, autoSend, and slotted template guards', () => {
  // Active template session blocks both paths
  assert.deepEqual(resolveStarterApplication('', true, null, 'hello'), {
    kind: 'blocked',
    reasonKey: 'composer.draft.handleBeforeStarter',
  })
  assert.deepEqual(resolveSlashTemplateApplication('/tpl', true, null, 'hello'), {
    kind: 'blocked',
    reasonKey: 'composer.draft.handleBeforeStarter',
  })

  // onlyIfEmpty plain starter: empty accepts + honors autoSend; non-empty blocks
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

  // Caret/selection insert vs detached append; autoSend only fires when draft text was empty
  assert.deepEqual(
    resolveStarterApplication('hello world', false, { selectionStart: 6, selectionEnd: 11 }, 'helmx', { autoSend: true }),
    { kind: 'plain', text: 'hello helmx', nextCaret: 11, shouldAutoSend: false },
  )
  assert.deepEqual(resolveStarterApplication('a', false, null, 'b', { autoSend: true }), {
    kind: 'plain',
    text: 'ab',
    nextCaret: 2,
    shouldAutoSend: false,
  })

  // Slotted template: opens when remaining text is empty (including full selection), blocks otherwise
  const slottedOk = resolveStarterApplication('replace me', false, { selectionStart: 0, selectionEnd: 10 }, 'Fix {{target}}')
  assert.equal(slottedOk.kind, 'template')
  assert.deepEqual(
    resolveStarterApplication('keep me', false, { selectionStart: 7, selectionEnd: 7 }, 'Fix {{target}}'),
    { kind: 'blocked', reasonKey: 'composer.draft.clearTextBeforeTemplate' },
  )
  assert.deepEqual(
    resolveStarterApplication('keep me', false, null, 'Fix {{target}}', { onlyIfEmpty: true }),
    { kind: 'blocked', reasonKey: 'composer.draft.handleBeforeStarter' },
  )

  // Slash template: replaces /token, enables autoSend only when remaining text is empty, blocks slotted when prefix remains
  assert.deepEqual(
    resolveSlashTemplateApplication('/rev', false, { selectionStart: 4, selectionEnd: 4 }, 'Review diff', { autoSend: true }),
    { kind: 'plain', text: 'Review diff', nextCaret: 11, shouldAutoSend: true },
  )
  assert.deepEqual(
    resolveSlashTemplateApplication('prefix /rev', false, { selectionStart: 11, selectionEnd: 11 }, 'Review diff', { autoSend: true }),
    { kind: 'plain', text: 'prefix Review diff', nextCaret: 18, shouldAutoSend: false },
  )
  const slashSlotOk = resolveSlashTemplateApplication('/fix', false, { selectionStart: 4, selectionEnd: 4 }, 'Fix {{bug}}')
  assert.equal(slashSlotOk.kind, 'template')
  assert.deepEqual(
    resolveSlashTemplateApplication('prefix /fix', false, { selectionStart: 11, selectionEnd: 11 }, 'Fix {{bug}}'),
    { kind: 'blocked', reasonKey: 'composer.draft.clearTextBeforeTemplate' },
  )
})

test('useComposerShellWiring: enforces shared plusMenu dedupe, IME Enter guard, and active vs standby per-side differences', () => {
  const conv: ConversationSummary = {
    id: 7,
    title: 'Conv 7',
    profileId: 'coder',
    tags: [],
    cwd: '/repo',
    model: 'p/m',
    thinkingLevel: 'off',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 0,
    updatedAt: 0,
  }
  const profile: Profile = { id: 'coder', name: 'Coder' }
  const slotCmd: QualifiedCommand = { pluginId: 'builtin:has-slot', spec: { id: 'a', title: 'A', slash: 'a', actionId: 'a' } }
  const plainCmd: QualifiedCommand = { pluginId: 'builtin:no-slot', spec: { id: 'b', title: 'B', slash: 'b', actionId: 'b' } }
  const refs: ContextReference[] = [
    { provider: CORE_WORKSPACE_REF_PROVIDER, id: 'src/app.ts:10-20', label: 'app.ts' },
    { provider: 'builtin:notes', id: 'note-1', label: 'Note 1', target: '#/plugin/builtin:notes?note=1' },
  ]
  const store = makeTestStore({
    conversations: [conv],
    profiles: [profile],
    uiContributions: [
      { pluginId: 'builtin:has-slot', surface: 'commandPalette', spec: slotCmd.spec },
      { pluginId: 'builtin:no-slot', surface: 'commandPalette', spec: plainCmd.spec },
      {
        pluginId: 'builtin:has-slot',
        surface: 'plugin.slot',
        spec: { target: COMPOSER_MENU_SLOT, id: 'menu', client: { module: 'index.tsx', export: 'Menu' } },
      },
    ],
  })

  const host = document.createElement('div')
  document.body.appendChild(host)
  const ta = document.createElement('textarea')
  document.body.appendChild(ta)
  const taRef = { current: ta as HTMLTextAreaElement | null }
  let latest: ComposerShellWiringResult | null = null
  const submits: string[] = []
  const extraKeys: string[] = []

  const Probe = ({ props }: { props: ComposerShellWiringInput }): React.ReactNode => {
    latest = useComposerShellWiring(props)
    return null
  }
  const root = createRoot(host)
  const baseInput = (): ComposerShellWiringInput => ({
    textareaRef: taRef,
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
    onExtraKeyDown: (e) => extraKeys.push(e.key),
  })

  try {
    // 1. Active conversation mode: omits locked keys, keeps explicit referencesDisabled & workspace preview
    act(() => {
      root.render(React.createElement(HostStoreProviders, { value: store }, React.createElement(Probe, { props: baseInput() })))
    })
    assert.ok(latest !== null)
    const active = latest as ComposerShellWiringResult
    assert.equal('readOnly' in active.shellProps.draft, false)
    assert.equal('disabled' in active.shellProps.plusMenu, false)
    assert.equal('uploadDisabled' in active.shellProps.plusMenu, false)
    assert.equal(active.shellProps.shortcuts?.active, false)
    assert.deepEqual(
      active.shellProps.plusMenu.commands?.map((c) => c.pluginId),
      ['builtin:no-slot'],
      'plugins providing COMPOSER_MENU_SLOT are deduped out of plusMenu.commands',
    )
    assert.equal(active.shellProps.references?.length, 2)
    assert.equal(typeof active.shellProps.references?.[0]?.onPreview, 'function', 'active composer previews workspace refs')
    assert.equal(typeof active.shellProps.references?.[1]?.onPreview, 'function', 'external target ref previews in split')
    assert.equal(active.shellProps.references?.[0]?.removeDisabled, true)

    // IME Enter does not submit; plain Enter submits; Escape delegates to onExtraKeyDown
    const fakeKey = (init: Record<string, unknown>) =>
      ({
        key: 'Enter',
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        defaultPrevented: false,
        preventDefault: () => {},
        stopPropagation: () => {},
        nativeEvent: { defaultPrevented: false, isComposing: false, keyCode: 13 },
        ...init,
      }) as unknown as React.KeyboardEvent<HTMLTextAreaElement>
    active.shellProps.draft.onKeyDown(fakeKey({ nativeEvent: { defaultPrevented: false, isComposing: true, keyCode: 229 } }))
    assert.deepEqual(submits, [], 'IME Enter must not trigger submit')
    active.shellProps.draft.onKeyDown(fakeKey({}))
    assert.deepEqual(submits, ['enter'])
    active.shellProps.draft.onKeyDown(fakeKey({ key: 'Escape', nativeEvent: { defaultPrevented: false, isComposing: false, keyCode: 27 } }))
    assert.deepEqual(extraKeys, ['Escape'])

    // 2. Standby locked mode (unanchored): locks draft/menu/refs, omits workspace preview & shortcuts.active
    act(() => {
      root.render(
        React.createElement(
          HostStoreProviders,
          { value: store },
          React.createElement(Probe, {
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
    })
    const standby = latest as ComposerShellWiringResult
    assert.equal(standby.shellProps.draft.readOnly, true)
    assert.equal(standby.shellProps.plusMenu.disabled, true)
    assert.equal(standby.shellProps.plusMenu.uploadDisabled, true)
    assert.equal('active' in (standby.shellProps.shortcuts ?? {}), false)
    assert.equal(standby.shellProps.references?.[0]?.onPreview, undefined, 'unanchored standby omits workspace preview')
    assert.equal(typeof standby.shellProps.references?.[1]?.onPreview, 'function', 'standby keeps external ref preview')
    assert.equal(standby.shellProps.references?.[0]?.removeDisabled, true)
  } finally {
    act(() => root.unmount())
    ta.remove()
    host.remove()
  }
})

test('useTemplateExitFocus: focuses textarea at end/start after exiting or clearing a template session, and supports cancellation', () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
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
  const root = createRoot(host)
  try {
    act(() => root.render(React.createElement(Probe, { activeSession: session })))
    ta.blur()
    act(() => {
      schedule!('end')
      root.render(React.createElement(Probe, { activeSession: undefined }))
    })
    assert.ok(document.activeElement === ta, 'focuses textarea on edit-as-text exit')
    assert.equal(ta.selectionStart, ta.value.length, 'places caret at end')

    act(() => root.render(React.createElement(Probe, { activeSession: session })))
    ta.blur()
    act(() => {
      schedule!('start')
      root.render(React.createElement(Probe, { activeSession: undefined }))
    })
    assert.ok(document.activeElement === ta, 'focuses textarea on clear')
    assert.equal(ta.selectionStart, 0, 'places caret at start')

    // Cancellation (e.g. conversation switch) prevents stray focus
    act(() => root.render(React.createElement(Probe, { activeSession: session })))
    ta.blur()
    act(() => {
      schedule!('end')
      schedule!(null)
      root.render(React.createElement(Probe, { activeSession: undefined }))
    })
    assert.ok(document.activeElement !== ta, 'cancelled focus request does not focus textarea')
  } finally {
    act(() => root.unmount())
    ta.remove()
    host.remove()
  }
})
