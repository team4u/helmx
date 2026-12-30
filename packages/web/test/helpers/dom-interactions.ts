/**
 * High-level semantic DOM queries & interaction helpers for `packages/web/test`.
 * Deliberately avoids static imports of `@helmx/plugin-client` / Radix / `react-dom/client`
 * so tests can import it safely before dynamic UI imports.
 */
import { actClick, actEvent, actKey, flushMacrotask, queryByText, waitForCondition, type TextMatcher } from './dom-harness.js'

export interface ByRoleOptions { name?: TextMatcher; exact?: boolean; selector?: string }
export interface ByLabelOptions { selector?: string; exact?: boolean }
export type TouchPoint = { clientX: number; clientY: number }
export type TouchEventKind = 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel'

const IMPLICIT_ROLE_SELECTORS: Readonly<Record<string, string>> = {
  button: 'button, [role="button"]',
  link: 'a[href], [role="link"]',
  textbox: 'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), textarea, [role="textbox"]',
}

const matchName = (value: string | null | undefined, matcher: TextMatcher, exact = false): boolean => {
  const normalized = (value ?? '').trim()
  return typeof matcher === 'string' ? (exact ? normalized === matcher : normalized.includes(matcher)) : matcher.test(normalized)
}

function accessibleName(el: Element): string {
  const ariaLabel = el.getAttribute('aria-label')?.trim()
  if (ariaLabel) return ariaLabel
  const labelledBy = el.getAttribute('aria-labelledby')?.trim()
  if (labelledBy) {
    const joined = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent?.trim() ?? '').filter(Boolean).join(' ')
    if (joined) return joined
  }
  return (el.textContent ?? '').trim()
}

export function queryAllByRole<T extends Element = HTMLElement>(scope: ParentNode, role: string, options: ByRoleOptions = {}): T[] {
  const nodes = Array.from(scope.querySelectorAll<T>(options.selector ?? IMPLICIT_ROLE_SELECTORS[role] ?? `[role="${role}"]`))
  return options.name === undefined ? nodes : nodes.filter((el) => matchName(accessibleName(el), options.name!, options.exact))
}

export const queryByRole = <T extends Element = HTMLElement>(scope: ParentNode, role: string, options: ByRoleOptions = {}): T | null =>
  queryAllByRole<T>(scope, role, options)[0] ?? null

export function getByRole<T extends Element = HTMLElement>(scope: ParentNode, role: string, options: ByRoleOptions = {}): T {
  const found = queryByRole<T>(scope, role, options)
  if (found !== null) return found
  const names = queryAllByRole(scope, role, { selector: options.selector }).map((el) => JSON.stringify(accessibleName(el))).join(', ')
  throw new Error(`getByRole: no role="${role}"${options.name !== undefined ? ` matching ${String(options.name)}` : ''} (found: [${names}])`)
}

export async function findByRole<T extends Element = HTMLElement>(scope: ParentNode, role: string, options: ByRoleOptions & { timeoutMs?: number } = {}): Promise<T> {
  const { timeoutMs, ...queryOpts } = options
  await waitForCondition(() => queryByRole(scope, role, queryOpts) !== null, timeoutMs)
  return getByRole<T>(scope, role, queryOpts)
}

export function queryByLabel<T extends Element = HTMLElement>(scope: ParentNode, label: TextMatcher, options: ByLabelOptions = {}): T | null {
  for (const el of Array.from(scope.querySelectorAll<T>(options.selector ?? '*'))) {
    if (matchName(el.getAttribute('aria-label'), label, options.exact) || (el.getAttribute('aria-labelledby') && matchName(accessibleName(el), label, options.exact))) return el
  }
  const controlSel = options.selector ?? 'input, textarea, select, [contenteditable="true"], button'
  for (const labelEl of Array.from(scope.querySelectorAll<HTMLLabelElement>('label'))) {
    if (!matchName(labelEl.textContent, label, options.exact)) continue
    const target = labelEl.htmlFor ? document.getElementById(labelEl.htmlFor) : labelEl.querySelector(controlSel)
    if (target !== null) return target as unknown as T
  }
  return null
}

export const getByLabel = <T extends Element = HTMLElement>(scope: ParentNode, label: TextMatcher, options: ByLabelOptions = {}): T => {
  const found = queryByLabel<T>(scope, label, options)
  if (found === null) throw new Error(`getByLabel: no element labelled ${String(label)}`)
  return found
}

export const queryByPlaceholder = <T extends HTMLInputElement | HTMLTextAreaElement = HTMLInputElement>(scope: ParentNode, matcher: TextMatcher, exact = false): T | null =>
  Array.from(scope.querySelectorAll<T>('input[placeholder], textarea[placeholder]')).find((el) => matchName(el.getAttribute('placeholder'), matcher, exact)) ?? null

export const getByPlaceholder = <T extends HTMLInputElement | HTMLTextAreaElement = HTMLInputElement>(scope: ParentNode, matcher: TextMatcher, exact = false): T => {
  const found = queryByPlaceholder<T>(scope, matcher, exact)
  if (found === null) throw new Error(`getByPlaceholder: no control matching placeholder ${String(matcher)}`)
  return found
}

export const getByText = <T extends Element = HTMLElement>(scope: ParentNode, matcher: TextMatcher, selector = '*'): T => {
  const found = queryByText<T>(scope, matcher, selector)
  if (found === null) throw new Error(`getByText: no element matching ${String(matcher)}`)
  return found
}

export async function actPointerDown(el: Element | null | undefined, init: PointerEventInit = {}): Promise<void> {
  if (!el) throw new Error('actPointerDown: target element not found')
  await actEvent(el, new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true, ...init }))
}

export async function actDoubleClick(el: Element | null | undefined, init: MouseEventInit = {}): Promise<void> {
  if (!el) throw new Error('actDoubleClick: target element not found')
  await actEvent(el, new MouseEvent('dblclick', { bubbles: true, cancelable: true, ...init }))
}

export async function actHover(el: Element | null | undefined): Promise<void> {
  if (!el) throw new Error('actHover: target element not found')
  await actEvent(el, new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
  await actEvent(el, new MouseEvent('mouseenter', { bubbles: true }))
}

export async function actHashChange(hash: string): Promise<void> {
  window.history.replaceState(null, '', hash)
  await actEvent(window, new HashChangeEvent('hashchange'))
}

function createTouchEvent(target: EventTarget, type: TouchEventKind, points: readonly TouchPoint[], timeStamp?: number): Event {
  const touchItems = points.map((pt, idx) => ({
    identifier: idx + 1, target, clientX: pt.clientX, clientY: pt.clientY,
    pageX: pt.clientX, pageY: pt.clientY, screenX: pt.clientX, screenY: pt.clientY,
    radiusX: 4, radiusY: 4, rotationAngle: 0, force: 1,
  }))
  const active = type === 'touchend' || type === 'touchcancel' ? [] : touchItems
  const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as Record<string, unknown>
  Object.defineProperty(ev, 'touches', { value: active, configurable: true })
  Object.defineProperty(ev, 'targetTouches', { value: active, configurable: true })
  Object.defineProperty(ev, 'changedTouches', { value: touchItems, configurable: true })
  if (timeStamp !== undefined) Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true })
  return ev as unknown as Event
}

export const dispatchTouch = (target: EventTarget, type: TouchEventKind, points: readonly TouchPoint[], timeStamp?: number): void => {
  target.dispatchEvent(createTouchEvent(target, type, points, timeStamp))
}

export const actTouch = (target: EventTarget, type: TouchEventKind, points: readonly TouchPoint[], timeStamp?: number): Promise<void> =>
  actEvent(target, createTouchEvent(target, type, points, timeStamp))

export async function actSwipe(target: EventTarget, points: readonly [[number, number], [number, number], [number, number]], startTimeMs?: number): Promise<void> {
  await actTouch(target, 'touchstart', [{ clientX: points[0][0], clientY: points[0][1] }], startTimeMs)
  await actTouch(target, 'touchmove', [{ clientX: points[1][0], clientY: points[1][1] }], startTimeMs !== undefined ? startTimeMs + 30 : undefined)
  await actTouch(target, 'touchend', [{ clientX: points[2][0], clientY: points[2][1] }], startTimeMs !== undefined ? startTimeMs + 110 : undefined)
}

/** 点击已打开的菜单项并等菜单收尾。Radix 选中后的焦点归还与关闭都经 `setTimeout(0)` 延后：等到触发器
 * 闭合或离档（选中项也可能直接卸载触发器，如「在右侧打开」移走标签、「重命名」让行进入编辑态，此时
 * 属性不再更新），再让出一次宏任务，紧接着的再次打开才不会被仍在收尾的关闭流程吞掉。只认触发器状态
 * 而非菜单项卸载——选中导航类菜单项（如「新建话题」）后菜单内容会按现有行为留在文档里。
 * 没有触发器可传时，以菜单项离档或所属菜单进入 `data-state="closed"` 为准。 */
export async function clickMenuItem(item: Element | null | undefined, trigger?: Element | null): Promise<void> {
  await actClick(item)
  const el = item!
  await waitForCondition(() => !el.isConnected || (trigger ? !trigger.isConnected || trigger.getAttribute('aria-expanded') !== 'true' : el.closest('[role="menu"]')?.getAttribute('data-state') === 'closed'))
  await flushMacrotask(20)
}

/** 按 Escape 关闭菜单并等收尾。Radix 关闭后的焦点归还经 `setTimeout(0)` 延后：归还若落在下一个浮层挂载之后，
 * 会被新浮层判定为外部聚焦而将其关闭。让出一次宏任务，确保归还先于下一次交互完成。 */
export async function escapeMenu(menu: Element | null | undefined): Promise<void> {
  if (!menu) throw new Error('escapeMenu: menu element not found')
  await actKey(menu, 'Escape')
  await flushMacrotask(20)
}

export async function openMenuAndClick(trigger: Element | null | undefined, matcher: TextMatcher, options: { scope?: ParentNode; exact?: boolean; clickTrigger?: boolean } = {}): Promise<HTMLElement> {
  if (!trigger) throw new Error('openMenuAndClick: trigger element not found')
  await actPointerDown(trigger)
  if (options.clickTrigger) await actClick(trigger)
  const item = await findByRole(options.scope ?? document.body, 'menuitem', { name: matcher, exact: options.exact })
  await clickMenuItem(item, trigger)
  return item
}

export async function openListboxAndClick(trigger: Element | null | undefined, matcher: TextMatcher, options: { scope?: ParentNode; exact?: boolean } = {}): Promise<HTMLElement> {
  if (!trigger) throw new Error('openListboxAndClick: trigger element not found')
  await actClick(trigger)
  const item = await findByRole(options.scope ?? document.body, 'option', { name: matcher, exact: options.exact })
  await actClick(item)
  return item
}
