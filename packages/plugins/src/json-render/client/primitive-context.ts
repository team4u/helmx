/** Shared render context, prop evaluators, and remote-synced state hook for builtin:json-render primitives. */
import { useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'
import { evaluateSpecValue, type EvalScope } from './evaluator.ts'
import type { NormalizedSpecNode } from './spec-normalize.ts'

export interface SpecRenderContext {
  scope: EvalScope
  locale: HelmxLocale
  conversationId?: number
  browseNodeId?: string
  pluginId?: string
  renderChildren(children: NormalizedSpecNode[]): ReactNode
  runAction(rawAction: unknown, scope: EvalScope, pendingKey: string): void
  isPending(pendingKey: string): boolean
  isSucceeded?(pendingKey: string): boolean
  notify?(message: string, tone: 'info' | 'warning' | 'error'): void
}

export const tr = (ctx: SpecRenderContext, text: LocalizedText): string => resolveLocalizedText(text, ctx.locale)
export const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : fallback)
export const bool = (v: unknown): boolean => v === true
export const ownProp = <T,>(record: Record<string, T>, key: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined
export const asPlainObject = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
export const evalIn = <T,>(template: unknown, scope: EvalScope): T => evaluateSpecValue<T>(template, scope)
export const evalProp = <T = unknown,>(node: NormalizedSpecNode, ctx: SpecRenderContext, key: string): T =>
  evaluateSpecValue<T>(node.props[key], ctx.scope)
export const propStr = (node: NormalizedSpecNode, ctx: SpecRenderContext, key: string, fallback = ''): string =>
  str(evaluateSpecValue(node.props[key], ctx.scope), fallback)
export const strictEquals = (a: unknown, b: unknown): boolean => a === b
export const setsEqual = (a: Set<string>, b: Set<string>): boolean => a.size === b.size && [...a].every((v) => b.has(v))
export const isComposingKey = (e: { keyCode?: number; nativeEvent?: { isComposing?: boolean; keyCode?: number } }): boolean =>
  Boolean(e.nativeEvent?.isComposing || e.keyCode === 229 || e.nativeEvent?.keyCode === 229)

/** Preserves uncommitted local input across parent re-renders while re-syncing whenever `remote` changes. */
export function useRemoteSyncedState<T>(remote: T, areEqual: (a: T, b: T) => boolean): [T, Dispatch<SetStateAction<T>>] {
  const [local, setLocal] = useState<T>(remote)
  const prevRemoteRef = useRef<T>(remote)
  useEffect(() => {
    if (!areEqual(prevRemoteRef.current, remote)) {
      prevRemoteRef.current = remote
      setLocal(remote)
    }
  }, [remote, areEqual])
  return [local, setLocal]
}
