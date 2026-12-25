import assert from 'node:assert/strict'
import type { ScreenProps } from '@helmx/protocol'
import type { WorkflowPresetView, WorkflowRunSummary } from '../../src/contracts.js'
import {
  React, act, actClick, createWorkflowHostHarness, flushAct, importWorkflowClientModule, mountSharedPluginNamespaces,
} from './workflow-client-harness.js'

type LibraryScreen = (props: ScreenProps & { inlineDialog?: boolean }) => React.ReactElement

export async function loadLibrary() {
  mountSharedPluginNamespaces({ realHooks: true })
  const module = await importWorkflowClientModule('library.tsx', undefined, { realHooks: true })
  const WorkflowLibraryScreen = module['WorkflowLibraryScreen'] as LibraryScreen
  return { WorkflowLibraryScreen, mountLibrary: mountLibrary.bind(null, WorkflowLibraryScreen) }
}

export const makeWfRun = (id: string, name: string, over: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary => ({ id, name, status: 'running', createdAt: 1000, updatedAt: 1000, ...over })
export const makeWfPreset = (id: string, name: string, workflowName: string, over: Partial<WorkflowPresetView> = {}): WorkflowPresetView => ({ id, name, workflowName, createdAt: 1000, updatedAt: 2000, health: { status: 'ok' }, ...over })

export function makeScreenProps(initial: Record<string, string> = {}) {
  const params: Record<string, string> = { ...initial }
  const setParamsRecords: Array<{ patch: Record<string, string | undefined>; options?: { push?: boolean } }> = []
  return {
    pluginId: 'builtin:workflow', screenId: 'library', isSplit: false,
    get params() { return { ...params } },
    setParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) => {
      setParamsRecords.push({ patch, options })
      for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete params[k]; else params[k] = v }
    },
    setParamsRecords,
  }
}

export const submitRunButton = (scope: ParentNode): HTMLButtonElement => {
  const btn = scope.querySelector<HTMLButtonElement>('.wf-lib-run-actions button[data-action="run"]')
  assert.ok(btn !== null)
  return btn
}

export async function clickOverflowMenuItem(drawer: ParentNode, root: ParentNode, moreLabel: string, itemText: string): Promise<void> {
  const moreBtn = drawer.querySelector<HTMLButtonElement>(`button[aria-label="${moreLabel}"]`)!
  await act(async () => { moreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
  await flushAct()
  await actClick([...root.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes(itemText))!)
}

async function mountLibrary(
  WorkflowLibraryScreen: LibraryScreen,
  options: Omit<Parameters<typeof createWorkflowHostHarness>[0], 'conversationId'> & { conversationId?: number },
  params: Record<string, string> = {},
  fn: (ctx: {
    h: ReturnType<typeof createWorkflowHostHarness>
    props: ReturnType<typeof makeScreenProps>
    ui: { container: HTMLElement; rerender: (node: React.ReactElement) => void }
    navigate: (params?: Record<string, string>) => Promise<void>
    rerender: (nextParams?: Record<string, string | undefined>, ticks?: number) => Promise<void>
  }) => Promise<void>,
  opts: { inlineDialog?: boolean; initialTicks?: number } = {},
): Promise<void> {
  const { conversationId = 1, ...rest } = options
  const h = createWorkflowHostHarness({ conversations: [], locale: 'en', ...rest, conversationId })
  const props = makeScreenProps(params)
  const renderEl = (pr = props) => React.createElement(WorkflowLibraryScreen, (opts.inlineDialog ?? true) ? { ...pr, inlineDialog: true } : pr)
  await h.withMounted(renderEl(), async (ui) => {
    await flushAct(opts.initialTicks ?? 2)
    const render = async (next: typeof props, ticks: number) => {
      await act(async () => { ui.rerender(renderEl(next)) })
      await flushAct(ticks)
    }
    await fn({ h, props, ui,
      rerender: async (patch, ticks = 1) => {
        if (patch !== undefined) props.setParams(patch)
        await render(props, ticks)
      },
      // 跨页时先卸载已关闭的抽屉，再用新参数创建独立的页面状态。
      navigate: async (next) => {
        if (next !== undefined) await render(props, 1)
        await render(makeScreenProps(next ?? props.params), 2)
      },
    })
  })
}
