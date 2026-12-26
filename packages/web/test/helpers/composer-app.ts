import { act, createElement } from 'react'
import type { ConversationSummary } from '@helmx/protocol'
import type { ComposerProps } from '../../src/conversation/Composer.js'
import type { ModelDescriptor } from '../../src/lib/api.js'
import type { HelmxExternalStore } from '../../src/lib/helmx-store.js'
import { makeConversation, makeTestStore, type TestStoreOverrides } from './fixtures.js'
import { actKey } from './dom-harness.js'
import { findVisibleComposerEditor, typeComposerText, waitForComposerEditor } from './composer-editor-harness.js'

const { withStoreRoot } = await import('./host-store.js')
const { Composer } = await import('../../src/conversation/Composer.js')

export const pickerModels: ModelDescriptor[] = [
  { id: 'faux/glm-4.6', provider: 'faux', modelId: 'glm-4.6', available: true, thinkingLevels: ['off', 'low', 'high'] },
  { id: 'anthropic/claude-opus-4-6', provider: 'anthropic', modelId: 'claude-opus-4-6', available: true, thinkingLevels: ['off', 'medium', 'max'] },
]

export const coderConversation = (id: number, extra: Partial<ConversationSummary> = {}) =>
  makeConversation(id, { title: `会话 ${id}`, profileId: 'coder', cwd: '/w', model: 'p/m', thinkingLevel: 'off', createdAt: 0, updatedAt: 0, ...extra })

export const composerStore = (conversation: ConversationSummary, options: TestStoreOverrides = {}) =>
  makeTestStore({ conversations: [conversation], primaryTarget: { kind: 'conversation', conversationId: conversation.id }, ...options })

// A conversation change or template can replace the textarea. Keep the initial handle for focus/identity tests only.
function editorControls(host: HTMLElement, initialEditor: HTMLTextAreaElement) {
  function ta() {
    const el = findVisibleComposerEditor(host)
    if (!el) throw new Error('the composer editor must exist')
    return el
  }
  return {
    host, initialEditor, ta,
    text: () => ta().value,
    type: (text: string) => typeComposerText(ta(), text),
    key: (key: string, init?: KeyboardEventInit) => actKey(ta(), key, init),
  }
}

export type ComposerApp = ReturnType<typeof editorControls> & {
  store: HelmxExternalStore
  show: (conversation: ConversationSummary, prefill?: ComposerProps['prefill']) => Promise<void>
}

export function withComposerEditor(
  store: HelmxExternalStore, initial: ConversationSummary, run: (app: ComposerApp) => Promise<void>,
  { keyed, ...props }: { keyed?: boolean } & Omit<ComposerProps, 'conversation' | 'prefill'> = {},
) {
  const render = (conversation: ConversationSummary, prefill: ComposerProps['prefill'] = null) =>
    createElement(Composer, { key: keyed ? `composer-${conversation.id}` : undefined, conversation, prefill, ...props })
  return withStoreRoot(store, render(initial), async ({ host, rerender }) => {
    const editor = await waitForComposerEditor(host)
    await run({ store, ...editorControls(host, editor), show: (c, prefill) => rerender(render(c, prefill)) })
  })
}

export function openModelPopover(host: HTMLElement) {
  act(() => host.querySelector<HTMLButtonElement>('button.composer-model-button')!.click())
  return document.body.querySelector<HTMLElement>('.composer-model-popover')!
}
