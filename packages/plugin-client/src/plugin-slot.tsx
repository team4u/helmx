/**
 * `<PluginSlot />`: rendering primitive for inter-plugin child slots with cycle & max-depth guards.
 * Exports only components and TS types (Fast Refresh compliant).
 */
import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import type { ComposerController, ConversationScopeTarget } from '@helmx/protocol/browser'
import { HelmxIcon } from '@helmx/ui'
import { usePluginClientHost, type PluginSlotPortItem } from './host-port.js'
import { usePluginTranslator } from './i18n.js'
import { useKeyedHostSubscription } from './internal/hooks.js'
import { PluginClientContext } from './plugin-context.js'

const EMPTY_SLOT_ITEMS: ReadonlyArray<PluginSlotPortItem> = []
const MAX_SLOT_DEPTH = 16

export interface PluginSlotProps {
  name: string
  slotProps?: Record<string, unknown>
  mode?: 'list' | 'single'
  fallback?: ReactNode
  className?: string
  inline?: boolean
  ownerPluginId?: string
  conversationId?: number
  scopeTarget?: ConversationScopeTarget
  composer?: ComposerController
}

interface SlotAncestry {
  chain: ReadonlyArray<readonly [contributorPluginId: string, contributionId: string, conversationId: number | undefined]>
  depth: number
}

const SlotAncestryContext = createContext<SlotAncestry>({ chain: [], depth: 0 })

function isValidQualifiedSlotTarget(target: string): boolean {
  const slash = target.indexOf('/')
  if (slash <= 0 || slash >= target.length - 1 || target.indexOf('/', slash + 1) >= 0) return false
  return /^[A-Za-z0-9:_-]+$/.test(target.slice(0, slash)) && /^[A-Za-z0-9._-]+$/.test(target.slice(slash + 1))
}

function SlotWarnCallout({ text, slot, cycle }: { text: string; slot?: string; cycle?: string }): ReactNode {
  return (
    <div className="callout callout-warn" role="alert" data-helmx-slot={slot} data-helmx-slot-cycle={cycle}>
      <HelmxIcon name="alert-triangle" size={13} />
      <span>{text}</span>
    </div>
  )
}

function SlotContributionItem({
  item, qualified, ancestry, slotProps, conversationId, composer,
}: {
  item: PluginSlotPortItem; qualified: string; ancestry: SlotAncestry
  slotProps?: Record<string, unknown>; conversationId?: number; composer?: ComposerController
}): ReactNode {
  const host = usePluginClientHost()
  const nextAncestry = useMemo<SlotAncestry>(
    () => ({ chain: [...ancestry.chain, [item.pluginId, item.contributionId, conversationId] as const], depth: ancestry.depth + 1 }),
    [ancestry, item.pluginId, item.contributionId, conversationId],
  )
  return (
    <SlotAncestryContext.Provider value={nextAncestry}>
      {host.slots.renderItem(item, { slotProps, conversationId, composer, label: `Slot ${qualified}/${item.contributionId}` })}
    </SlotAncestryContext.Provider>
  )
}

export function PluginSlot({
  name, slotProps, mode = 'list', fallback, className, inline = false,
  ownerPluginId, conversationId: explicitConversationId, scopeTarget, composer: explicitComposer,
}: PluginSlotProps): ReactNode {
  const t = usePluginTranslator()
  const clientCtx = useContext(PluginClientContext)
  const host = usePluginClientHost()
  const owner = ownerPluginId ?? clientCtx?.pluginId
  const conversationId = explicitConversationId ?? clientCtx?.conversationId
  const composer = explicitComposer ?? clientCtx?.composer
  const ancestry = useContext(SlotAncestryContext)

  const pluginsSnapshot = useSyncExternalStore(host.subscribePlugins, host.getPluginsSnapshot, host.getPluginsSnapshot)
  const summary = useKeyedHostSubscription(host, conversationId, host.subscribeConversationSummary, host.getConversationSummary, undefined)
  const detailFallback = useKeyedHostSubscription(
    host, summary === undefined ? conversationId : undefined, host.subscribeConversationDetail, host.getConversationDetail, undefined,
  )

  const hasValidOwner = owner !== undefined && owner.trim().length > 0
  const qualified = hasValidOwner ? (name.includes('/') ? name : `${owner}/${name}`) : ''
  const validQualified = hasValidOwner && isValidQualifiedSlotTarget(qualified) ? qualified : null

  const items = useMemo(() => {
    void pluginsSnapshot; void summary; void detailFallback
    return validQualified !== null ? host.slots.collectItems(validQualified, conversationId, scopeTarget) : EMPTY_SLOT_ITEMS
  }, [host, validQualified, conversationId, scopeTarget, pluginsSnapshot, summary, detailFallback])

  if (!hasValidOwner) {
    return (
      <SlotWarnCallout
        text={t({
          en: 'PluginSlot has no host plugin context (use it inside PluginUiView or pass ownerPluginId explicitly)',
          'zh-CN': 'PluginSlot 缺少宿主插件上下文（请在 PluginUiView 内使用或显式传入 ownerPluginId）',
        })}
      />
    )
  }

  if (validQualified === null) {
    return (
      <SlotWarnCallout
        text={t({
          en: `PluginSlot target "${qualified}" is invalid (expected <slotName> or <ownerPluginId>/<slotName>)`,
          'zh-CN': `PluginSlot 目标「${qualified}」非法（应为 <slotName> 或 <ownerPluginId>/<slotName>）`,
        })}
      />
    )
  }

  const visible = mode === 'single' ? items.slice(0, 1) : items
  if (visible.length === 0) return fallback !== undefined ? <>{fallback}</> : null

  if (ancestry.depth >= MAX_SLOT_DEPTH) {
    return (
      <SlotWarnCallout
        slot={qualified}
        text={t({
          en: `Plugin slot nesting exceeded the maximum depth of ${MAX_SLOT_DEPTH}; rendering aborted`,
          'zh-CN': `插件插槽嵌套超过最大深度 ${MAX_SLOT_DEPTH}，已中止渲染`,
        })}
      />
    )
  }

  const Container = inline ? 'span' : 'div'
  const normalizedClassName = className !== undefined && className.trim().length > 0 ? className : undefined

  return (
    <Container
      className={normalizedClassName}
      style={normalizedClassName === undefined ? { display: 'contents' as const } : undefined}
      data-helmx-slot={qualified}
    >
      {visible.map((item) => {
        const key = `${item.pluginId}/${item.contributionId}`
        // A nested conversation pane can render the same contribution for a different conversation.
        if (ancestry.chain.some(([pid, cid, id]) => pid === item.pluginId && cid === item.contributionId && id === conversationId)) {
          return (
            <SlotWarnCallout
              key={key} cycle={key}
              text={t({
                en: `Plugin slot cycle detected (${key}); recursion aborted`,
                'zh-CN': `检测到插件插槽循环引用（${key}），已中止递归`,
              })}
            />
          )
        }
        return (
          <SlotContributionItem
            key={key} item={item} qualified={qualified} ancestry={ancestry}
            slotProps={slotProps} conversationId={conversationId} composer={composer}
          />
        )
      })}
    </Container>
  )
}
