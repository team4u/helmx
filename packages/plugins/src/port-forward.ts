/**
 * `builtin:port-forward`: persistent Hub-side TCP port forwarding to local and
 * remote compute nodes via EnvFabric `openTunnel`, with management UI, node
 * detail slot, and settings panel.
 */
import { randomUUID } from 'node:crypto'
import {
  HELMX_SEARCH_CAPABILITY_ID, HelmxError, NODE_DETAIL_SECTION_SLOT, SCHEMA_PRIMITIVES, s,
  type Infer, type LocalizedText, type PluginDefinition, type PluginSearchItem, type PluginSearchProvider,
} from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import { ensureCompanionSkill } from './companion-skill.js'
import { compactOneLine, descendingSuggestScore, normalizeSearchLimit, rankSearchCandidates } from './search-utils.js'
import { actionResource, canAccess, fixedResource } from './resource-access.js'
import { createSerialQueue } from './shared-helpers.js'
import {
  DELETE_OUTPUT_SCHEMA, LIST_OUTPUT_SCHEMA, MAX_PORT_FORWARD_RULES, MUTATION_OUTPUT_SCHEMA,
  PAUSE_RUNTIME_OUTPUT_SCHEMA, PORT_FORWARD_ACTIVITY_DOC, PORT_FORWARD_PLUGIN_ID, PORT_FORWARD_RULES_DOC,
  PORT_FORWARD_RUNTIME_DOC, PORT_FORWARD_SCREEN_ID, PORT_FORWARD_SKILL_ID, RESERVED_HUB_PORTS, STOP_ALL_OUTPUT_SCHEMA,
  type PortForwardActivityDoc, type PortForwardListenerState, type PortForwardPluginConfig, type PortForwardRule,
  type PortForwardRulesDoc, type PortForwardRuntimeDoc, type PortForwardRuntimeEntry, type PortForwardViewItem, type StoredRule,
} from './port-forward/contracts.js'
import { PortForwardManager } from './port-forward/forward-manager.js'
import {
  assertListenHostAllowed, assertNoListenConflict, defaultRuleName, formatEndpoint, hubListenPort,
  normalizeHost, normalizeNodeId, normalizePort, normalizeRuleName, sameForwardingEndpoints, sanitizeRulesDoc,
} from './port-forward/validation.js'

export {
  MAX_PORT_FORWARD_RULES, PORT_FORWARD_ACTIVITY_DOC, PORT_FORWARD_PLUGIN_ID, PORT_FORWARD_RULES_DOC,
  PORT_FORWARD_RUNTIME_DOC, PORT_FORWARD_SCREEN_ID, PORT_FORWARD_SKILL_ID, RESERVED_HUB_PORTS,
  type PortForwardActivityDoc, type PortForwardListenerState, type PortForwardPluginConfig, type PortForwardRule,
  type PortForwardRulesDoc, type PortForwardRuntimeDoc, type PortForwardRuntimeEntry, type PortForwardViewItem,
}

const collection = fixedResource(PORT_FORWARD_PLUGIN_ID, 'rules', 'manage')
const ruleResource = actionResource(PORT_FORWARD_PLUGIN_ID, 'rule', 'manage', ({ id }: { id: string }) => id.trim(), collection.resolve())

const portField = (description: string) => s.integer({ minimum: 1, maximum: 65535, description })
const idSchema = (description: string) => s.object({ id: s.string({ minLength: 1, description }) })

const CREATE_INPUT_SCHEMA = s.object({
  name: s.optional(s.string({ description: 'Optional human-readable label for the rule' })),
  nodeId: s.string({ minLength: 1, description: 'Target compute node ID (e.g. local or remote nodeId)' }),
  listenHost: s.optional(s.string({ description: 'Hub listen IP/host address (defaults to 127.0.0.1)' })),
  listenPort: portField('Hub TCP listen port (1-65535, excluding reserved Hub ports)'),
  targetHost: s.optional(s.string({ description: 'Target host resolved from the destination node perspective (defaults to 127.0.0.1)' })),
  targetPort: portField('Target TCP port on the destination node (1-65535)'),
  enabled: s.optional(s.boolean({ description: 'Whether to start listening immediately and auto-start on Hub boot (defaults to true)' })),
})

const UPDATE_INPUT_SCHEMA = s.object({
  id: s.string({ minLength: 1, description: 'Rule ID to update' }),
  name: s.optional(s.string({ description: 'Updated rule label' })),
  nodeId: s.optional(s.string({ minLength: 1, description: 'Updated target compute node ID' })),
  listenHost: s.optional(s.string({ description: 'Updated Hub listen IP/host address' })),
  listenPort: s.optional(portField('Updated Hub TCP listen port (1-65535)')),
  targetHost: s.optional(s.string({ description: 'Updated target host on destination node' })),
  targetPort: s.optional(portField('Updated target TCP port on destination node (1-65535)')),
  enabled: s.optional(s.boolean({ description: 'Updated persisted desired enabled state' })),
})

const DELETE_INPUT_SCHEMA = idSchema('Rule ID to delete')

const SEARCH_KEYWORDS = ['port', 'forward', 'forwarding', 'tunnel', 'tcp', 'proxy', 'mapping', '端口转发', '端口映射', '隧道']
const STATE_PRIORITY: Record<PortForwardListenerState, number> = { error: 0, listening: 1, stopped: 2 }
const STATE_BADGE: Record<PortForwardListenerState, LocalizedText> = {
  listening: { en: 'Listening', 'zh-CN': '监听中' },
  error: { en: 'Error', 'zh-CN': '异常' },
  stopped: { en: 'Stopped', 'zh-CN': '已停止' },
}
const LABEL: LocalizedText = { en: 'Port Forwarding', 'zh-CN': '端口映射' }

function normalizeRuleFields(
  input: Partial<Infer<typeof CREATE_INPUT_SCHEMA>>,
  hubPort: number | undefined,
  prev?: PortForwardRule,
): Pick<PortForwardRule, 'name' | 'nodeId' | 'listenHost' | 'listenPort' | 'targetHost' | 'targetPort' | 'enabled'> {
  const nodeId = !prev || input.nodeId !== undefined ? normalizeNodeId(input.nodeId) : prev.nodeId
  const listenHost = !prev || input.listenHost !== undefined ? normalizeHost(input.listenHost, 'listenHost', '127.0.0.1') : prev.listenHost
  const listenPort = !prev || input.listenPort !== undefined ? normalizePort(input.listenPort, 'listenPort', hubPort) : prev.listenPort
  const targetHost = !prev || input.targetHost !== undefined ? normalizeHost(input.targetHost, 'targetHost', '127.0.0.1') : prev.targetHost
  const targetPort = !prev || input.targetPort !== undefined ? normalizePort(input.targetPort, 'targetPort') : prev.targetPort
  const enabled = input.enabled ?? prev?.enabled ?? true
  const name = !prev || input.name !== undefined
    ? normalizeRuleName(input.name, defaultRuleName(nodeId, listenPort, targetHost, targetPort))
    : prev.name
  return { name, nodeId, listenHost, listenPort, targetHost, targetPort, enabled }
}

export function createPortForwardPlugin(): PluginDefinition {
  return {
    id: PORT_FORWARD_PLUGIN_ID,
    name: LABEL,
    description: {
      en: 'Persistent Hub-side TCP port forwarding to local and remote nodes via EnvFabric tunnels, with a full management screen.',
      'zh-CN': '基于 EnvFabric 隧道的持久化 TCP 端口映射与管理界面，支持将本地或远端节点服务安全映射至 Hub 本机端口。',
    },
    icon: 'network',
    version: '0.1.0',
    ...resolvePluginClientAssets(PORT_FORWARD_PLUGIN_ID, 'port-forward', 'port_forward_plugin_client_missing'),
    definePlugin(ctx) {
      ctx.configSchema(s.object({
        allowPublicBind: s.optional(s.boolean({
          default: false,
          'x-helmx': {
            title: { en: 'Allow non-loopback bind addresses', 'zh-CN': '允许绑定非回环地址' },
            description: {
              en: 'Allow port-forward rules to listen on non-loopback addresses such as 0.0.0.0 or ::. Disabled by default to prevent exposing node services to external networks.',
              'zh-CN': '允许端口映射规则监听 0.0.0.0 或 :: 等非回环地址。默认关闭，以防将节点内网服务暴露到外部网络。',
            },
          },
        })),
      }))

      const rulesDoc = ctx.doc<{ items: StoredRule[] }>('bindings', { items: [] }, { public: false })
      const writeQueue = createSerialQueue()
      const readRules = (): StoredRule[] => sanitizeRulesDoc(rulesDoc.get()).items
      const persistRules = async (items: StoredRule[]): Promise<void> => {
        rulesDoc.set({ items })
        publishRules(items)
        manager.syncActivity()
        await rulesDoc.flush()
      }
      const getAllowPublicBind = (): boolean => (ctx.getConfig() as PortForwardPluginConfig).allowPublicBind === true
      const assertRule = (rule: PortForwardRule, tick: 'read' | 'manage') => {
        ctx.host.assertResourceAccess(ruleResource.resolve(rule, {}), tick)
        ctx.host.assertResourceAccess([{ provider: 'core:nodes', kind: 'node', id: rule.nodeId }], tick)
      }
      const assertManage = (rule: PortForwardRule) => assertRule(rule, 'manage')
      const captureDelegation = () => {
        const delegation = ctx.host.captureDelegation()
        if (delegation.conversationId !== undefined) ctx.host.guardConversationAccess(delegation.conversationId, 'run')
        return delegation
      }
      const visible = (rule: PortForwardRule) => canAccess(() => assertRule(rule, 'read'))
      const visibleRules = () => readRules().filter(visible)
      const visibleIds = () => new Set(visibleRules().map(rule => rule.id))
      const publicRules = ctx.doc<PortForwardRulesDoc>(PORT_FORWARD_RULES_DOC, { items: [] }, {
        public: true, durable: false, project: ({ items }) => ({ items: items.filter(visible) }),
      })
      const publishRules = (items: StoredRule[]) => publicRules.set({ items: items.map(({ delegation: _, ...rule }) => rule) })
      const runtimeDoc = ctx.doc<PortForwardRuntimeDoc>(PORT_FORWARD_RUNTIME_DOC, { byId: {} }, {
        public: true, durable: false, project: ({ byId }) => {
          const ids = visibleIds()
          return { byId: Object.fromEntries(Object.entries(byId).filter(([id]) => ids.has(id))) }
        },
      })
      const activityDoc = ctx.doc<PortForwardActivityDoc>(PORT_FORWARD_ACTIVITY_DOC, { errorCount: 0, tone: 'neutral', items: [] }, {
        public: true, durable: false, project: value => {
          const ids = visibleIds()
          const items = value.items.filter(item => ids.has(item.id))
          return { items, errorCount: items.length, tone: items.length ? 'error' : 'neutral' }
        },
      })
      const manager = new PortForwardManager({ host: ctx.host, runtimeDoc, activityDoc, getRules: readRules, getAllowPublicBind, assertManage })

      const toViewItem = ({ delegation: _delegation, ...rule }: StoredRule): PortForwardViewItem => {
        assertRule(rule, 'read')
        let nodeOnline: boolean | undefined
        try { nodeOnline = ctx.host.nodeIpc.isOnline(rule.nodeId) } catch (err) {
          if (!(err instanceof HelmxError && err.code === 'node_ipc_unavailable')) throw err
        }
        return { ...rule, ...manager.getRuntimeEntry(rule.id), ...(nodeOnline !== undefined ? { nodeOnline } : {}) }
      }

      const withRule = <T>(rawId: string, fn: (rule: StoredRule, items: StoredRule[]) => Promise<T>) =>
        writeQueue.enqueue(() => {
          const items = readRules()
          const id = rawId.trim()
          const rule = items.find(r => r.id === id)
          if (!rule) throw new HelmxError('not_found', `Port-forward rule '${id}' not found`, 404, { id })
          assertManage(rule)
          return fn(rule, items)
        })
      const replaceRule = (items: StoredRule[], next: StoredRule) =>
        persistRules(items.map(rule => rule.id === next.id ? next : rule))

      ctx.service({
        id: 'port-forward-runtime',
        prepare() { manager.resetForStart(); publishRules(readRules()) },
        start: () => ensureCompanionSkill(ctx, PORT_FORWARD_SKILL_ID),
        reconcile: () => writeQueue.enqueue(() => manager.reconcile()),
        async stop() {
          await manager.stop()
          await writeQueue.drain()
        },
        inUse: () => manager.inUseItems(),
      })

      ctx.action({
        id: 'list', readOnly: true, exposeToPrompt: false,
        description: 'List accessible port-forward rules merged with live Hub listener runtime state',
        idempotent: true,
        inputSchema: SCHEMA_PRIMITIVES.emptyObject, outputSchema: LIST_OUTPUT_SCHEMA,
        handler: () => ({ items: visibleRules().map(toViewItem), allowPublicBind: getAllowPublicBind() }),
      })

      ctx.action<Infer<typeof CREATE_INPUT_SCHEMA>, Infer<typeof MUTATION_OUTPUT_SCHEMA>>({
        id: 'create', resource: collection, exposeToPrompt: false,
        description: 'Create a persistent Hub-to-node TCP port-forward rule and optionally start listening immediately',
        inputSchema: CREATE_INPUT_SCHEMA, outputSchema: MUTATION_OUTPUT_SCHEMA,
        handler: (input) =>
          writeQueue.enqueue(async () => {
            const fields = normalizeRuleFields(input, hubListenPort(ctx.host))
            assertListenHostAllowed(fields.listenHost, getAllowPublicBind())
            const now = Date.now()
            const rule: StoredRule = { id: randomUUID(), ...fields, createdAt: now, updatedAt: now, delegation: captureDelegation() }
            assertManage(rule)
            const prevItems = readRules()
            if (prevItems.length >= MAX_PORT_FORWARD_RULES) {
              throw new HelmxError('validation_error', `At most ${MAX_PORT_FORWARD_RULES} port-forward rules are allowed`, 400, { maxRules: MAX_PORT_FORWARD_RULES })
            }
            assertNoListenConflict(fields, prevItems, undefined, visible)
            await persistRules([...prevItems, rule])
            if (rule.enabled) {
              try { await manager.startRule(rule) } catch (err) {
                await persistRules(prevItems)
                manager.clearEntry(rule.id)
                throw err
              }
            }
            return { item: toViewItem(rule) }
          }),
      })

      ctx.action<Infer<typeof UPDATE_INPUT_SCHEMA>, Infer<typeof MUTATION_OUTPUT_SCHEMA>>({
        id: 'update', resource: ruleResource, exposeToPrompt: false,
        description: 'Update an existing port-forward rule configuration and reconcile its live Hub listener',
        inputSchema: UPDATE_INPUT_SCHEMA, outputSchema: MUTATION_OUTPUT_SCHEMA,
        handler: (input) =>
          withRule(input.id, async (prev, items) => {
            const fields = normalizeRuleFields(input, hubListenPort(ctx.host), prev)
            if (fields.enabled || input.listenHost !== undefined) assertListenHostAllowed(fields.listenHost, getAllowPublicBind())
            const nextRule: StoredRule = { ...prev, ...fields, updatedAt: Date.now(), delegation: captureDelegation() }
            assertManage(nextRule)
            assertNoListenConflict(fields, items, prev.id, visible)
            const changed = !sameForwardingEndpoints(prev, nextRule)
            if (!nextRule.enabled || changed) await manager.stopRule(prev.id)
            try {
              if (nextRule.enabled) await manager.startRule(nextRule)
              assertManage(prev)
              assertManage(nextRule)
            } catch (err) {
              if (changed) {
                await manager.stopRule(prev.id)
                if (prev.enabled) await manager.startRule(prev, { suppressErrorThrow: true })
              }
              throw err
            }
            await replaceRule(items, nextRule)
            return { item: toViewItem(nextRule) }
          }),
      })

      ctx.action({
        id: 'delete', resource: ruleResource, exposeToPrompt: false,
        description: 'Stop any active listener/tunnels for a port-forward rule and delete it permanently',
        inputSchema: DELETE_INPUT_SCHEMA, outputSchema: DELETE_OUTPUT_SCHEMA,
        handler: (input) =>
          withRule(input.id, async (rule, items) => {
            await manager.stopRule(rule.id, { removeEntry: true })
            assertManage(rule)
            await persistRules(items.filter((r) => r.id !== rule.id))
            return { deleted: rule.id }
          }),
      })

      for (const [id, description, enabled] of [
        ['start', 'Start listening on a port-forward rule and persist enabled=true', true],
        ['stop', 'Stop listening on a port-forward rule, close active tunnels, and persist enabled=false', false],
      ] as const) {
        ctx.action({
          id, description, resource: ruleResource, exposeToPrompt: false,
          inputSchema: idSchema(`Rule ID to ${id}`), outputSchema: MUTATION_OUTPUT_SCHEMA,
          handler: (input) => withRule(input.id, async (rule, items) => {
            const changed = rule.enabled !== enabled
            const withDesiredState = () => changed ? { ...rule, enabled, updatedAt: Date.now() } : rule
            let nextRule: StoredRule
            if (enabled) {
              assertListenHostAllowed(rule.listenHost, getAllowPublicBind())
              assertNoListenConflict(rule, items, rule.id, visible)
              nextRule = { ...withDesiredState(), delegation: captureDelegation() }
              await manager.startRule(nextRule)
            } else {
              await manager.stopRule(rule.id)
              nextRule = withDesiredState()
            }
            assertManage(nextRule)
            if (changed || enabled) await replaceRule(items, nextRule)
            return { item: toViewItem(nextRule) }
          }),
        })
      }

      ctx.action({
        id: 'stop_all', resource: collection, exposeToPrompt: false,
        description: 'Persistently disable all port-forward rules and close all listeners and active tunnels',
        cli: { command: ['port-forward', 'stop-all'] },
        inputSchema: SCHEMA_PRIMITIVES.emptyObject, outputSchema: STOP_ALL_OUTPUT_SCHEMA,
        handler: () =>
          writeQueue.enqueue(async () => {
            const items = readRules()
            items.forEach(assertManage)
            const now = Date.now()
            let stopped = 0
            const nextItems = items.map((r) => {
              if (r.enabled || manager.getRuntimeEntry(r.id).listenerState === 'listening') stopped += 1
              return r.enabled ? { ...r, enabled: false, updatedAt: now } : r
            })
            await Promise.all(items.map((r) => manager.stopRule(r.id)))
            if (nextItems.some((r, idx) => r !== items[idx])) {
              items.forEach(assertManage)
              await persistRules(nextItems)
            }
            return { stopped }
          }),
      })

      ctx.action({
        id: 'pause_runtime', resource: collection, exposeToPrompt: false,
        description: 'Close all active Hub listeners and forwarded tunnels in memory without modifying persisted enabled flags',
        cli: { command: ['port-forward', 'pause-runtime'] },
        inputSchema: SCHEMA_PRIMITIVES.emptyObject, outputSchema: PAUSE_RUNTIME_OUTPUT_SCHEMA,
        handler: () => writeQueue.enqueue(async () => {
          readRules().forEach(assertManage)
          return manager.pauseAllRuntime()
        }),
      })

      const toSearchItem = (rule: PortForwardRule, score: number): PluginSearchItem => {
        const listenAddr = formatEndpoint(rule.listenHost, rule.listenPort)
        const targetAddr = formatEndpoint(rule.targetHost, rule.targetPort)
        return {
          id: `rule:${rule.id}`, kind: 'resource', icon: 'network', breadcrumb: [LABEL], score,
          title: compactOneLine(ctx.host.redact(rule.name)) ?? listenAddr,
          subtitle: ctx.host.redact(`${listenAddr} -> ${rule.nodeId} (${targetAddr})`),
          badge: STATE_BADGE[manager.getRuntimeEntry(rule.id).listenerState],
          target: `screen:${PORT_FORWARD_PLUGIN_ID}/${PORT_FORWARD_SCREEN_ID}?edit=${encodeURIComponent(rule.id)}`,
        }
      }

      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        meta: { label: LABEL, icon: 'network', surfaces: ['nodes'] },
        search(input, signal) {
          if (signal.aborted) return []
          const activeNodeId = input.surface?.kind === 'nodes' ? input.surface.entityId : undefined
          return rankSearchCandidates<PortForwardRule, PluginSearchItem>({
            query: input.query, limit: input.limit, signal, items: visibleRules(),
            fields: (rule) => ({
              // Keep random UUID in secondary so direct lookup works without fuzzy-subsequence false positives.
              primary: [compactOneLine(ctx.host.redact(rule.name))],
              secondary: [
                rule.id, rule.nodeId, String(rule.listenPort), String(rule.targetPort),
                rule.listenHost, rule.targetHost, formatEndpoint(rule.listenHost, rule.listenPort), formatEndpoint(rule.targetHost, rule.targetPort),
              ],
              keywords: SEARCH_KEYWORDS,
            }),
            tieBreaker: (rule) => `${rule.name}:${rule.id}`,
            scoreBoost: (rule) => (activeNodeId !== undefined && rule.nodeId === activeNodeId ? 6 : 0),
            toResult: toSearchItem,
          })
        },
        suggest(input, signal) {
          if (signal.aborted) return []
          const maxResults = normalizeSearchLimit(input.limit)
          if (maxResults === 0) return []
          const activeNodeId = input.surface.kind === 'nodes' ? input.surface.entityId : undefined
          const ordered = visibleRules()
            .map((rule) => ({ rule, state: manager.getRuntimeEntry(rule.id).listenerState }))
            .sort((a, b) => {
              if (activeNodeId !== undefined) {
                const diff = (a.rule.nodeId === activeNodeId ? 0 : 1) - (b.rule.nodeId === activeNodeId ? 0 : 1)
                if (diff !== 0) return diff
              }
              return STATE_PRIORITY[a.state] - STATE_PRIORITY[b.state] || a.rule.name.localeCompare(b.rule.name) || a.rule.id.localeCompare(b.rule.id)
            })
          const results: PluginSearchItem[] = []
          for (let i = 0; i < ordered.length && results.length < maxResults; i += 1) {
            if (signal.aborted) return []
            results.push(toSearchItem(ordered[i]!.rule, descendingSuggestScore(results.length)))
          }
          return results
        },
      })

      const screenTarget = `screen:${PORT_FORWARD_PLUGIN_ID}/${PORT_FORWARD_SCREEN_ID}`
      ctx.ui.sidebarItem({
        id: 'port-forward-manager', label: LABEL, icon: 'network', target: screenTarget, order: 17,
        badge: { doc: PORT_FORWARD_ACTIVITY_DOC, countField: 'errorCount', toneField: 'tone' },
      })
      ctx.ui.screen({
        id: PORT_FORWARD_SCREEN_ID, label: LABEL, keywords: SEARCH_KEYWORDS, icon: 'network',
        description: {
          en: 'Manage persistent Hub-to-node TCP port-forward rules, live listeners, and active tunnels.',
          'zh-CN': '管理持久化 Hub 到计算节点的 TCP 端口映射规则、监听状态与活跃隧道。',
        },
        activity: { doc: PORT_FORWARD_ACTIVITY_DOC, itemsField: 'items', itemParam: 'edit', quietNotify: false },
        client: { module: 'manager.tsx', export: 'PortForwardManagerScreen' },
      })
      ctx.ui.command({
        id: 'port-forward-create', icon: 'network', target: `${screenTarget}?create=1`,
        title: { en: 'Create Port-Forward Rule', 'zh-CN': '新建端口映射' },
        description: {
          en: 'Open the drawer to forward a Hub port to a compute node service.',
          'zh-CN': '打开抽屉新建 Hub 到计算节点的 TCP 端口映射规则。',
        },
        keywords: ['port', 'forward', 'tunnel', 'tcp', 'proxy', 'create', 'new', '端口转发', '新建映射', '隧道'],
      })
      ctx.ui.slot({
        id: 'node-port-forwards', target: NODE_DETAIL_SECTION_SLOT, order: 20,
        client: { module: 'node-slot.tsx', export: 'NodePortForwardsSection' },
      })
    },
  }
}
