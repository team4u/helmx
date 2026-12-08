/**
 * Declarative Core Operation specifications for the `nodes` domain.
 * Drives HTTP (`/api/nodes*`), `core:nodes.*` actions, and static `helmx nodes *` CLI commands.
 */
import { CORE_HTTP_ROUTES } from '../core-rpc-routes.js'
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { s } from '../schema-builder.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_EMPTY_INPUT_SCHEMA,
  CORE_FORWARD_ID_SCHEMA,
  CORE_NODE_ID_SCHEMA,
  CORE_OBJECT_OUTPUT_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  cloneProtocolJsonSchema,
  extendCoreObjectSchema,
  type CoreOperationSpec,
} from './types.js'

export const NODE_CORE_OPERATIONS = [
  {
    key: 'nodes.list',
    domain: 'nodes',
    id: 'list',
    description: 'List registered compute nodes, online status, platform, and health metrics',
    inputSchema: CORE_EMPTY_INPUT_SCHEMA,
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['nodes.list'],
    },
    cli: {
      command: ['nodes', 'list'],
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'nodes.endpoints',
    domain: 'nodes',
    id: 'endpoints',
    description: 'List Hub listener summary and reachable node enrollment endpoints',
    inputSchema: CORE_EMPTY_INPUT_SCHEMA,
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['nodes.endpoints'],
    },
    cli: {
      command: ['nodes', 'endpoints'],
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'nodes.dirs',
    domain: 'nodes',
    id: 'dirs',
    description:
      'List immediate subdirectories (and optionally regular files) of a directory on a compute node (defaults to node home directory when path is omitted)',
    inputSchema: s.object({
      id: CORE_NODE_ID_SCHEMA,
      path: s.optional(s.string({ minLength: 1, maxLength: 4096 })),
      includeFiles: s.optional(s.boolean()),
    }),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['nodes.dirs'],
      pathValidators: { id: 'nodeId' },
    },
    cli: {
      command: ['nodes', 'dirs'],
      positional: [{ field: 'id', required: true, label: 'nodeId' }],
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'nodes.issue',
    domain: 'nodes',
    id: 'issue',
    description: 'Issue a one-time node access token and enrollment command guide',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.nodeIssue),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['nodes.issue'],
      status: 201,
      responseHeaders: { 'cache-control': 'no-store' },
      redactResponse: false,
    },
    cli: {
      command: ['nodes', 'issue'],
      positional: [{ field: 'nodeId', required: true, label: 'nodeId' }],
      flagAliases: { hubUrl: 'hub' },
    },
    // SECURITY: plaintext join tokens must NEVER be exposed as `core:*` actions reachable by models/plugins.
    action: false,
  },
  {
    key: 'nodes.remove',
    domain: 'nodes',
    id: 'remove',
    description: 'Remove a registered remote BYOM node and disconnect it immediately',
    inputSchema: s.object({ id: CORE_NODE_ID_SCHEMA }),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['nodes.remove'],
      pathValidators: { id: 'nodeId' },
    },
    cli: {
      command: ['nodes', 'remove'],
      positional: [{ field: 'id', required: true, label: 'nodeId' }],
    },
    action: {
      exposeToPrompt: false,
    },
  },
  {
    key: 'nodes.upgrade_check',
    domain: 'nodes',
    id: 'upgrade_check',
    description: 'Check available @helmx/node updates for a remote node (defaults to current conversation node when omitted)',
    inputSchema: s.object({
      id: s.optional(CORE_NODE_ID_SCHEMA),
      registryUrl: s.optional(s.string()),
    }),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['nodes.upgrade_check'],
      pathValidators: { id: 'nodeId' },
    },
    cli: {
      command: ['nodes', 'upgrade'],
      flagAliases: { registryUrl: 'registry' },
      sharedCommand: true,
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'nodes.upgrade',
    domain: 'nodes',
    id: 'upgrade',
    description: 'Execute a self-upgrade on a registered online remote node',
    inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.nodeUpgrade, { id: CORE_NODE_ID_SCHEMA }, ['id']),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['nodes.upgrade'],
      pathValidators: { id: 'nodeId' },
    },
    cli: {
      command: ['nodes', 'upgrade'],
      flagAliases: { targetVersion: 'version', registryUrl: 'registry' },
      timeoutMs: 0,
      sharedCommand: true,
    },
    action: {
      exposeToPrompt: false,
    },
  },
  {
    key: 'nodes.auto_upgrade_retry',
    domain: 'nodes',
    id: 'auto_upgrade_retry',
    description: 'Retry Hub-managed automatic version-follow upgrade immediately for an online remote node',
    inputSchema: s.object({ id: CORE_NODE_ID_SCHEMA }),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['nodes.auto_upgrade_retry'],
      pathValidators: { id: 'nodeId' },
    },
    cli: {
      command: ['nodes', 'retry-upgrade'],
      positional: [{ field: 'id', required: true, label: 'nodeId' }],
    },
    action: {
      exposeToPrompt: false,
    },
  },
  {
    key: 'nodes.forwards',
    domain: 'nodes',
    id: 'forwards',
    description: 'List active TCP port-forwarding sessions',
    inputSchema: CORE_EMPTY_INPUT_SCHEMA,
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['nodes.forwards'],
    },
    cli: {
      command: ['nodes', 'forwards'],
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'nodes.forward_inspect',
    domain: 'nodes',
    id: 'forward_inspect',
    description: 'Inspect a single active TCP port-forwarding session by forwardId',
    inputSchema: s.object({ id: CORE_FORWARD_ID_SCHEMA }),
    outputSchema: CORE_OBJECT_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['nodes.forward_inspect'],
      pathValidators: { id: 'forwardId' },
    },
    cli: {
      command: ['nodes', 'forward-inspect'],
      positional: [{ field: 'id', required: true, label: 'forwardId' }],
    },
    action: {
      idempotent: true,
      exposeToPrompt: false,
    },
  },
  {
    key: 'nodes.forward_stop',
    domain: 'nodes',
    id: 'forward_stop',
    description: 'Stop an active TCP port-forwarding session (closes Hub listener and node tunnels)',
    inputSchema: s.object({ id: CORE_FORWARD_ID_SCHEMA }),
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: {
      ...CORE_HTTP_ROUTES['nodes.forward_stop'],
      pathValidators: { id: 'forwardId' },
    },
    cli: {
      command: ['nodes', 'forward-stop'],
      positional: [{ field: 'id', required: true, label: 'forwardId' }],
    },
    action: {
      exposeToPrompt: false,
    },
  },
] as const satisfies readonly CoreOperationSpec[]

export type NodeCoreOperation = (typeof NODE_CORE_OPERATIONS)[number]
export type NodeCoreOperationKey = NodeCoreOperation['key']
