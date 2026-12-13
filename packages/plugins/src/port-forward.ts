/**
 * `builtin:port-forward`: persistent Hub-side TCP port forwarding to local and
 * remote compute nodes via EnvFabric `openTunnel`, with management UI, node
 * detail slot, and settings panel.
 */
import { randomUUID } from 'node:crypto'
import {
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  NODE_DETAIL_SECTION_SLOT,
  SCHEMA_PRIMITIVES,
  s,
  type Infer,
  type PluginDefinition,
  type PluginSearchItem,
  type PluginSearchProvider,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { compactOneLine, descendingSuggestScore, normalizeSearchLimit, rankSearchCandidates } from './search-utils.js'
import { createSerialQueue } from './shared-helpers.js'
import {
  DELETE_OUTPUT_SCHEMA,
  LIST_OUTPUT_SCHEMA,
  MAX_PORT_FORWARD_RULES,
  MUTATION_OUTPUT_SCHEMA,
  PAUSE_RUNTIME_OUTPUT_SCHEMA,
  PORT_FORWARD_ACTIVITY_DOC,
  PORT_FORWARD_PLUGIN_ID,
  PORT_FORWARD_RULES_DOC,
  PORT_FORWARD_RUNTIME_DOC,
  PORT_FORWARD_SCREEN_ID,
  PORT_FORWARD_SKILL_ID,
  RESERVED_HUB_PORTS,
  STOP_ALL_OUTPUT_SCHEMA,
  type PortForwardActivityDoc,
  type PortForwardListenerState,
  type PortForwardPluginConfig,
  type PortForwardRule,
  type PortForwardRulesDoc,
  type PortForwardRuntimeDoc,
  type PortForwardRuntimeEntry,
  type PortForwardViewItem,
} from './port-forward/contracts.js'
import { PortForwardManager } from './port-forward/forward-manager.js'
import {
  assertListenHostAllowed,
  assertNoListenConflict,
  defaultRuleName,
  normalizeHost,
  normalizeNodeId,
  normalizePort,
  normalizeRuleName,
  sanitizeRulesDoc,
} from './port-forward/validation.js'

export {
  MAX_PORT_FORWARD_RULES,
  PORT_FORWARD_ACTIVITY_DOC,
  PORT_FORWARD_PLUGIN_ID,
  PORT_FORWARD_RULES_DOC,
  PORT_FORWARD_RUNTIME_DOC,
  PORT_FORWARD_SCREEN_ID,
  PORT_FORWARD_SKILL_ID,
  RESERVED_HUB_PORTS,
  type PortForwardActivityDoc,
  type PortForwardListenerState,
  type PortForwardPluginConfig,
  type PortForwardRule,
  type PortForwardRulesDoc,
  type PortForwardRuntimeDoc,
  type PortForwardRuntimeEntry,
  type PortForwardViewItem,
}

const CREATE_INPUT_SCHEMA = s.object({
  name: s.optional(s.string({ description: 'Optional human-readable label for the rule' })),
  nodeId: s.string({ minLength: 1, description: 'Target compute node ID (e.g. local or remote nodeId)' }),
  listenHost: s.optional(s.string({ description: 'Hub listen IP/host address (defaults to 127.0.0.1)' })),
  listenPort: s.integer({ minimum: 1, maximum: 65535, description: 'Hub TCP listen port (1-65535, excluding reserved Hub ports)' }),
  targetHost: s.optional(s.string({ description: 'Target host resolved from the destination node perspective (defaults to 127.0.0.1)' })),
  targetPort: s.integer({ minimum: 1, maximum: 65535, description: 'Target TCP port on the destination node (1-65535)' }),
  enabled: s.optional(s.boolean({ description: 'Whether to start listening immediately and auto-start on Hub boot (defaults to true)' })),
})

const UPDATE_INPUT_SCHEMA = s.object({
  id: s.string({ minLength: 1, description: 'Rule ID to update' }),
  name: s.optional(s.string({ description: 'Updated rule label' })),
  nodeId: s.optional(s.string({ minLength: 1, description: 'Updated target compute node ID' })),
  listenHost: s.optional(s.string({ description: 'Updated Hub listen IP/host address' })),
  listenPort: s.optional(s.integer({ minimum: 1, maximum: 65535, description: 'Updated Hub TCP listen port (1-65535)' })),
  targetHost: s.optional(s.string({ description: 'Updated target host on destination node' })),
  targetPort: s.optional(s.integer({ minimum: 1, maximum: 65535, description: 'Updated target TCP port on destination node (1-65535)' })),
  enabled: s.optional(s.boolean({ description: 'Updated persisted desired enabled state' })),
})

const idSchema = (desc: string) => s.object({ id: s.string({ minLength: 1, description: desc }) })
const DELETE_INPUT_SCHEMA = idSchema('Rule ID to delete')
const START_INPUT_SCHEMA = idSchema('Rule ID to start')
const STOP_INPUT_SCHEMA = idSchema('Rule ID to stop')

const SEARCH_KEYWORDS = ['port', 'forward', 'forwarding', 'tunnel', 'tcp', 'proxy', 'mapping', '端口转发', '端口映射', '隧道']
const STATE_PRIORITY: Record<PortForwardListenerState, number> = { error: 0, listening: 1, stopped: 2 }

function requireRuleIndex(items: PortForwardRule[], id: string): number {
  const index = items.findIndex((r) => r.id === id)
  if (index === -1) throw new HelmxError('not_found', `Port-forward rule '${id}' not found`, 404, { id })
  return index
}

const formatEndpoint = (host: string, port: number): string =>
  host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`

export function createPortForwardPlugin(): PluginDefinition {
  return {
    id: PORT_FORWARD_PLUGIN_ID,
    name: { en: 'Port Forwarding', 'zh-CN': '端口映射' },
    description: {
      en: 'Persistent Hub-side TCP port forwarding to local and remote nodes via EnvFabric tunnels, with a full management screen.',
      'zh-CN': '基于 EnvFabric 隧道的持久化 TCP 端口映射与管理界面，支持将本地或远端节点服务安全映射至 Hub 本机端口。',
    },
    icon: 'network',
    version: '0.1.0',
    ...resolvePluginClientAssets(PORT_FORWARD_PLUGIN_ID, 'port-forward', 'port_forward_plugin_client_missing'),
    definePlugin(ctx) {
      ctx.configSchema({
        allowPublicBind: {
          type: 'boolean',
          default: false,
          label: { en: 'Allow non-loopback bind addresses', 'zh-CN': '允许绑定非回环地址' },
          description: {
            en: 'Allow port-forward rules to listen on non-loopback addresses such as 0.0.0.0 or ::. Disabled by default to prevent exposing node services to external networks.',
            'zh-CN': '允许端口映射规则监听 0.0.0.0 或 :: 等非回环地址。默认关闭，以防将节点内网服务暴露到外部网络。',
          },
        },
      })

      const rulesDoc = ctx.doc<PortForwardRulesDoc>(PORT_FORWARD_RULES_DOC, { items: [] }, { public: true })
      const runtimeDoc = ctx.doc<PortForwardRuntimeDoc>(PORT_FORWARD_RUNTIME_DOC, { byId: {} }, { public: true, durable: false })
      const activityDoc = ctx.doc<PortForwardActivityDoc>(
        PORT_FORWARD_ACTIVITY_DOC,
        { errorCount: 0, tone: 'neutral', items: [] },
        { public: true, durable: false },
      )

      const writeQueue = createSerialQueue()
      let cachedRules: PortForwardRule[] | undefined

      const readRules = (): PortForwardRule[] => (cachedRules ??= sanitizeRulesDoc(rulesDoc.get()).items)
      const persistRules = async (items: PortForwardRule[]): Promise<void> => {
        const sanitized = sanitizeRulesDoc({ items })
        rulesDoc.set(sanitized)
        cachedRules = sanitized.items
        try {
          await rulesDoc.flush()
        } catch (err) {
          cachedRules = undefined
          throw err
        }
      }
      const getAllowPublicBind = (): boolean => (ctx.getConfig() as PortForwardPluginConfig).allowPublicBind === true

      const manager = new PortForwardManager({
        host: ctx.host,
        runtimeDoc,
        activityDoc,
        getRules: readRules,
        getAllowPublicBind,
      })

      const toViewItem = (rule: PortForwardRule): PortForwardViewItem => {
        let nodeOnline: boolean | undefined
        try {
          nodeOnline = ctx.host.nodeIpc.isOnline(rule.nodeId)
        } catch (err) {
          if (!(err instanceof HelmxError && err.code === 'node_ipc_unavailable')) throw err
        }
        return { ...rule, ...manager.getRuntimeEntry(rule.id), ...(nodeOnline !== undefined ? { nodeOnline } : {}) }
      }

      ctx.service({
        id: 'port-forward-runtime',
        prepare() {
          manager.resetForStart()
          cachedRules = sanitizeRulesDoc(rulesDoc.get()).items
        },
        async start() {
          await ctx.host.skills.ensureSkill(
            loadManagedSkillAsset({
              pluginId: PORT_FORWARD_PLUGIN_ID,
              skillId: PORT_FORWARD_SKILL_ID,
              relativeDir: 'port-forward/skill',
              missingErrorCode: 'port_forward_skill_missing',
            }),
          )
        },
        reconcile: () => manager.reconcile(),
        async stop() {
          await manager.stop()
          await writeQueue.drain()
          cachedRules = undefined
        },
        inUse: () => manager.inUseItems(),
      })

      ctx.action<Infer<typeof SCHEMA_PRIMITIVES.emptyObject>, Infer<typeof LIST_OUTPUT_SCHEMA>>({
        id: 'list',
        description: 'List all configured port-forward rules merged with live Hub listener runtime state',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: SCHEMA_PRIMITIVES.emptyObject,
        outputSchema: LIST_OUTPUT_SCHEMA,
        handler: () => ({ items: readRules().map(toViewItem), allowPublicBind: getAllowPublicBind() }),
      })

      ctx.action<Infer<typeof CREATE_INPUT_SCHEMA>, Infer<typeof MUTATION_OUTPUT_SCHEMA>>({
        id: 'create',
        description: 'Create a persistent Hub-to-node TCP port-forward rule and optionally start listening immediately',
        exposeToPrompt: false,
        inputSchema: CREATE_INPUT_SCHEMA,
        outputSchema: MUTATION_OUTPUT_SCHEMA,
        handler: (input) =>
          writeQueue.enqueue(async () => {
            const nodeId = normalizeNodeId(input.nodeId)
            const listenHost = normalizeHost(input.listenHost, 'listenHost', '127.0.0.1')
            const listenPort = normalizePort(input.listenPort, 'listenPort')
            const targetHost = normalizeHost(input.targetHost, 'targetHost', '127.0.0.1')
            const targetPort = normalizePort(input.targetPort, 'targetPort')
            const enabled = input.enabled !== false
            const name = normalizeRuleName(input.name, defaultRuleName(nodeId, listenPort, targetHost, targetPort))

            assertListenHostAllowed(listenHost, getAllowPublicBind())
            const prevItems = readRules()
            if (prevItems.length >= MAX_PORT_FORWARD_RULES) {
              throw new HelmxError('validation_error', `At most ${MAX_PORT_FORWARD_RULES} port-forward rules are allowed`, 400, {
                maxRules: MAX_PORT_FORWARD_RULES,
              })
            }
            assertNoListenConflict({ listenHost, listenPort }, prevItems)

            const now = Date.now()
            const rule: PortForwardRule = {
              id: randomUUID(),
              name,
              nodeId,
              listenHost,
              listenPort,
              targetHost,
              targetPort,
              enabled,
              createdAt: now,
              updatedAt: now,
            }
            await persistRules([...prevItems, rule])
            if (rule.enabled) {
              try {
                await manager.startRule(rule)
              } catch (err) {
                await persistRules(prevItems)
                manager.clearEntry(rule.id)
                throw err
              }
            }
            return { item: toViewItem(rule) }
          }),
      })

      ctx.action<Infer<typeof UPDATE_INPUT_SCHEMA>, Infer<typeof MUTATION_OUTPUT_SCHEMA>>({
        id: 'update',
        description: 'Update an existing port-forward rule configuration and reconcile its live Hub listener',
        exposeToPrompt: false,
        inputSchema: UPDATE_INPUT_SCHEMA,
        outputSchema: MUTATION_OUTPUT_SCHEMA,
        handler: (input) =>
          writeQueue.enqueue(async () => {
            const id = input.id.trim()
            const items = readRules()
            const index = requireRuleIndex(items, id)
            const prev = items[index]!

            const nodeId = input.nodeId !== undefined ? normalizeNodeId(input.nodeId) : prev.nodeId
            const listenHost = input.listenHost !== undefined ? normalizeHost(input.listenHost, 'listenHost', '127.0.0.1') : prev.listenHost
            const listenPort = input.listenPort !== undefined ? normalizePort(input.listenPort, 'listenPort') : prev.listenPort
            const targetHost = input.targetHost !== undefined ? normalizeHost(input.targetHost, 'targetHost', '127.0.0.1') : prev.targetHost
            const targetPort = input.targetPort !== undefined ? normalizePort(input.targetPort, 'targetPort') : prev.targetPort
            const enabled = input.enabled ?? prev.enabled
            const name = input.name !== undefined ? normalizeRuleName(input.name, defaultRuleName(nodeId, listenPort, targetHost, targetPort)) : prev.name

            if (enabled || input.listenHost !== undefined) assertListenHostAllowed(listenHost, getAllowPublicBind())
            assertNoListenConflict({ listenHost, listenPort }, items, prev.id)

            const nextRule: PortForwardRule = { ...prev, name, nodeId, listenHost, listenPort, targetHost, targetPort, enabled, updatedAt: Date.now() }
            const endpointChanged =
              prev.nodeId !== nextRule.nodeId ||
              prev.listenHost !== nextRule.listenHost ||
              prev.listenPort !== nextRule.listenPort ||
              prev.targetHost !== nextRule.targetHost ||
              prev.targetPort !== nextRule.targetPort

            if (!nextRule.enabled) {
              await manager.stopRule(id)
            } else if (endpointChanged || !prev.enabled) {
              if (endpointChanged) await manager.stopRule(id)
              try {
                await manager.startRule(nextRule)
              } catch (err) {
                if (prev.enabled && endpointChanged) await manager.startRule(prev, { suppressErrorThrow: true })
                throw err
              }
            } else {
              await manager.startRule(nextRule)
            }

            await persistRules(items.map((r, idx) => (idx === index ? nextRule : r)))
            manager.syncActivity()
            return { item: toViewItem(nextRule) }
          }),
      })

      ctx.action<Infer<typeof DELETE_INPUT_SCHEMA>, Infer<typeof DELETE_OUTPUT_SCHEMA>>({
        id: 'delete',
        description: 'Stop any active listener/tunnels for a port-forward rule and delete it permanently',
        exposeToPrompt: false,
        inputSchema: DELETE_INPUT_SCHEMA,
        outputSchema: DELETE_OUTPUT_SCHEMA,
        handler: (input) =>
          writeQueue.enqueue(async () => {
            const id = input.id.trim()
            const items = readRules()
            requireRuleIndex(items, id)
            await manager.stopRule(id, { removeEntry: true })
            await persistRules(items.filter((r) => r.id !== id))
            return { deleted: id }
          }),
      })

      ctx.action<Infer<typeof START_INPUT_SCHEMA>, Infer<typeof MUTATION_OUTPUT_SCHEMA>>({
        id: 'start',
        description: 'Start listening on a port-forward rule and persist enabled=true',
        exposeToPrompt: false,
        inputSchema: START_INPUT_SCHEMA,
        outputSchema: MUTATION_OUTPUT_SCHEMA,
        handler: (input) =>
          writeQueue.enqueue(async () => {
            const items = readRules()
            const index = requireRuleIndex(items, input.id.trim())
            const rule = items[index]!
            assertListenHostAllowed(rule.listenHost, getAllowPublicBind())
            assertNoListenConflict(rule, items, rule.id)
            const nextRule: PortForwardRule = rule.enabled ? rule : { ...rule, enabled: true, updatedAt: Date.now() }
            await manager.startRule(nextRule)
            if (!rule.enabled) await persistRules(items.map((r, idx) => (idx === index ? nextRule : r)))
            return { item: toViewItem(nextRule) }
          }),
      })

      ctx.action<Infer<typeof STOP_INPUT_SCHEMA>, Infer<typeof MUTATION_OUTPUT_SCHEMA>>({
        id: 'stop',
        description: 'Stop listening on a port-forward rule, close active tunnels, and persist enabled=false',
        exposeToPrompt: false,
        inputSchema: STOP_INPUT_SCHEMA,
        outputSchema: MUTATION_OUTPUT_SCHEMA,
        handler: (input) =>
          writeQueue.enqueue(async () => {
            const id = input.id.trim()
            const items = readRules()
            const index = requireRuleIndex(items, id)
            const rule = items[index]!
            await manager.stopRule(id)
            const nextRule: PortForwardRule = rule.enabled ? { ...rule, enabled: false, updatedAt: Date.now() } : rule
            if (rule.enabled) await persistRules(items.map((r, idx) => (idx === index ? nextRule : r)))
            return { item: toViewItem(nextRule) }
          }),
      })

      ctx.action<Infer<typeof SCHEMA_PRIMITIVES.emptyObject>, Infer<typeof STOP_ALL_OUTPUT_SCHEMA>>({
        id: 'stop_all',
        description: 'Persistently disable all port-forward rules and close all listeners and active tunnels',
        exposeToPrompt: false,
        cli: { command: ['port-forward', 'stop-all'] },
        inputSchema: SCHEMA_PRIMITIVES.emptyObject,
        outputSchema: STOP_ALL_OUTPUT_SCHEMA,
        handler: () =>
          writeQueue.enqueue(async () => {
            const items = readRules()
            const now = Date.now()
            let stopped = 0
            const nextItems = items.map((r) => {
              if (r.enabled || manager.getRuntimeEntry(r.id).listenerState === 'listening') stopped += 1
              return r.enabled ? { ...r, enabled: false, updatedAt: now } : r
            })
            await Promise.all(items.map((r) => manager.stopRule(r.id)))
            if (nextItems.some((r, idx) => r !== items[idx])) await persistRules(nextItems)
            return { stopped }
          }),
      })

      ctx.action<Infer<typeof SCHEMA_PRIMITIVES.emptyObject>, Infer<typeof PAUSE_RUNTIME_OUTPUT_SCHEMA>>({
        id: 'pause_runtime',
        description: 'Close all active Hub listeners and forwarded tunnels in memory without modifying persisted enabled flags',
        exposeToPrompt: false,
        cli: { command: ['port-forward', 'pause-runtime'] },
        inputSchema: SCHEMA_PRIMITIVES.emptyObject,
        outputSchema: PAUSE_RUNTIME_OUTPUT_SCHEMA,
        handler: () => manager.pauseAllRuntime(),
      })

      const label = { en: 'Port Forwarding', 'zh-CN': '端口映射' }
      const toPortForwardSearchItem = (rule: PortForwardRule, score: number): PluginSearchItem => {
        const listenAddr = formatEndpoint(rule.listenHost, rule.listenPort)
        const targetAddr = formatEndpoint(rule.targetHost, rule.targetPort)
        const state = manager.getRuntimeEntry(rule.id).listenerState
        return {
          id: `rule:${rule.id}`,
          kind: 'resource',
          title: compactOneLine(ctx.host.redact(rule.name)) ?? listenAddr,
          subtitle: ctx.host.redact(`${listenAddr} -> ${rule.nodeId} (${targetAddr})`),
          breadcrumb: [label],
          icon: 'network',
          badge:
            state === 'listening'
              ? { en: 'Listening', 'zh-CN': '监听中' }
              : state === 'error'
                ? { en: 'Error', 'zh-CN': '异常' }
                : { en: 'Stopped', 'zh-CN': '已停止' },
          target: `screen:${PORT_FORWARD_PLUGIN_ID}/${PORT_FORWARD_SCREEN_ID}?edit=${encodeURIComponent(rule.id)}`,
          score,
        }
      }

      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        meta: { label, icon: 'network', surfaces: ['nodes'] },
        search(input, signal) {
          if (signal.aborted) return []
          const activeNodeId = input.surface?.kind === 'nodes' ? input.surface.entityId : undefined
          return rankSearchCandidates<PortForwardRule, PluginSearchItem>({
            query: input.query,
            limit: input.limit,
            signal,
            items: readRules(),
            fields: (rule) => ({
              // Why: rule.id is a random UUID; keep it in secondary so direct/prefix ID lookup still
              // works without triggering acronym or fuzzy-subsequence false positives on random hex.
              primary: [compactOneLine(ctx.host.redact(rule.name))],
              secondary: [
                rule.id,
                rule.nodeId,
                String(rule.listenPort),
                String(rule.targetPort),
                rule.listenHost,
                rule.targetHost,
                formatEndpoint(rule.listenHost, rule.listenPort),
                formatEndpoint(rule.targetHost, rule.targetPort),
              ],
              keywords: SEARCH_KEYWORDS,
            }),
            tieBreaker: (rule) => `${rule.name}:${rule.id}`,
            scoreBoost: (rule) => (activeNodeId !== undefined && rule.nodeId === activeNodeId ? 6 : 0),
            toResult: toPortForwardSearchItem,
          })
        },
        suggest(input, signal) {
          if (signal.aborted) return []
          const maxResults = normalizeSearchLimit(input.limit)
          if (maxResults === 0) return []
          const activeNodeId = input.surface.kind === 'nodes' ? input.surface.entityId : undefined
          const ordered = readRules()
            .map((rule) => ({ rule, state: manager.getRuntimeEntry(rule.id).listenerState }))
            .sort((a, b) => {
              if (activeNodeId !== undefined) {
                const diff = (a.rule.nodeId === activeNodeId ? 0 : 1) - (b.rule.nodeId === activeNodeId ? 0 : 1)
                if (diff !== 0) return diff
              }
              return (
                STATE_PRIORITY[a.state] - STATE_PRIORITY[b.state] ||
                a.rule.name.localeCompare(b.rule.name) ||
                a.rule.id.localeCompare(b.rule.id)
              )
            })
          const results: PluginSearchItem[] = []
          for (let i = 0; i < ordered.length && results.length < maxResults; i += 1) {
            if (signal.aborted) return []
            results.push(toPortForwardSearchItem(ordered[i]!.rule, descendingSuggestScore(results.length)))
          }
          return results
        },
      })

      ctx.ui.sidebarItem({
        id: 'port-forward-manager',
        label,
        icon: 'network',
        target: `screen:${PORT_FORWARD_PLUGIN_ID}/${PORT_FORWARD_SCREEN_ID}`,
        order: 17,
        badge: {
          doc: PORT_FORWARD_ACTIVITY_DOC,
          countField: 'errorCount',
          toneField: 'tone',
        },
      })
      ctx.ui.screen({
        id: PORT_FORWARD_SCREEN_ID,
        label,
        description: {
          en: 'Manage persistent Hub-to-node TCP port-forward rules, live listeners, and active tunnels.',
          'zh-CN': '管理持久化 Hub 到计算节点的 TCP 端口映射规则、监听状态与活跃隧道。',
        },
        keywords: SEARCH_KEYWORDS,
        icon: 'network',
        activity: {
          doc: PORT_FORWARD_ACTIVITY_DOC,
          itemsField: 'items',
          itemParam: 'edit',
          quietNotify: false,
        },
        client: { module: 'manager.tsx', export: 'PortForwardManagerScreen' },
      })
      ctx.ui.settingsPanel({
        id: 'port-forward-settings',
        label,
        description: {
          en: 'Summary of port-forward rules, active listeners, and connection counts.',
          'zh-CN': '查看端口映射规则总数、监听状态与活跃连接数概览。',
        },
        keywords: ['port', 'forward', 'tunnel', 'tcp', 'proxy', '端口转发', '端口映射', '隧道'],
        order: 45,
        client: { module: 'settings.tsx', export: 'PortForwardSettingsPanel' },
      })
      ctx.ui.command({
        id: 'port-forward-create',
        title: { en: 'Create Port-Forward Rule', 'zh-CN': '新建端口映射' },
        description: {
          en: 'Open the drawer to forward a Hub port to a compute node service.',
          'zh-CN': '打开抽屉新建 Hub 到计算节点的 TCP 端口映射规则。',
        },
        icon: 'network',
        target: `screen:${PORT_FORWARD_PLUGIN_ID}/${PORT_FORWARD_SCREEN_ID}?create=1`,
        keywords: ['port', 'forward', 'tunnel', 'tcp', 'proxy', 'create', 'new', '端口转发', '新建映射', '隧道'],
      })
      ctx.ui.slot({
        id: 'node-port-forwards',
        target: NODE_DETAIL_SECTION_SLOT,
        order: 20,
        client: { module: 'node-slot.tsx', export: 'NodePortForwardsSection' },
      })
    },
  }
}
