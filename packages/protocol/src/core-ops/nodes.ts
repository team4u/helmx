/**
 * Declarative Core Operation specifications for the `nodes` domain.
 */
import { REQUEST_SCHEMAS } from '../request-schemas.js'
import { s } from '../schema-builder.js'
import {
  CORE_ARRAY_OUTPUT_SCHEMA,
  CORE_FORWARD_ID_INPUT_SCHEMA,
  CORE_NODE_ID_INPUT_SCHEMA,
  CORE_NODE_ID_SCHEMA,
  CORE_OK_OUTPUT_SCHEMA,
  cloneProtocolJsonSchema,
  defineCoreOp,
  extendCoreObjectSchema,
  reqPos,
  type CoreOperationSpec,
} from './types.js'

const NODE_PATH_VALIDATOR = { pathValidators: { id: 'nodeId' as const } }
const FORWARD_PATH_VALIDATOR = { pathValidators: { id: 'forwardId' as const } }

export const NODE_CORE_OPERATIONS = [
  defineCoreOp('nodes.list', {
    description: 'List registered compute nodes, online status, platform, and health metrics',
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    cli: { command: ['nodes', 'list'] },
    action: { idempotent: true },
  }),
  defineCoreOp('nodes.endpoints', {
    description: 'List Hub listener summary and reachable node enrollment endpoints',
    cli: { command: ['nodes', 'endpoints'] },
    action: { idempotent: true },
  }),
  defineCoreOp('nodes.dirs', {
    description:
      'List immediate subdirectories (and optionally regular files) of a directory on a compute node (defaults to node home directory when path is omitted)',
    inputSchema: s.object({
      id: CORE_NODE_ID_SCHEMA,
      path: s.optional(s.string({ minLength: 1, maxLength: 4096 })),
      includeFiles: s.optional(s.boolean()),
    }),
    http: NODE_PATH_VALIDATOR,
    cli: { command: ['nodes', 'dirs'], positional: reqPos('id', 'nodeId') },
    action: { idempotent: true },
  }),
  defineCoreOp('nodes.issue', {
    description: 'Issue a one-time node access token and enrollment command guide',
    inputSchema: cloneProtocolJsonSchema(REQUEST_SCHEMAS.nodeIssue),
    http: { status: 201, responseHeaders: { 'cache-control': 'no-store' }, redactResponse: false },
    cli: { command: ['nodes', 'issue'], positional: reqPos('nodeId', 'nodeId'), flagAliases: { hubUrl: 'hub' } },
    // SECURITY: plaintext join tokens must NEVER be exposed as `core:*` actions reachable by models/plugins.
    action: false,
  }),
  defineCoreOp('nodes.remove', {
    description: 'Remove a registered remote BYOM node and disconnect it immediately',
    inputSchema: CORE_NODE_ID_INPUT_SCHEMA,
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: NODE_PATH_VALIDATOR,
    cli: { command: ['nodes', 'remove'], positional: reqPos('id', 'nodeId') },
  }),
  defineCoreOp('nodes.upgrade_check', {
    description: 'Check available @helmx/node updates for a remote node (defaults to current conversation node when omitted)',
    inputSchema: s.object({ id: s.optional(CORE_NODE_ID_SCHEMA), registryUrl: s.optional(s.string()) }),
    http: NODE_PATH_VALIDATOR,
    cli: { command: ['nodes', 'upgrade'], flagAliases: { registryUrl: 'registry' }, sharedCommand: true },
    action: { idempotent: true },
  }),
  defineCoreOp('nodes.upgrade', {
    description: 'Execute a self-upgrade on a registered online remote node',
    inputSchema: extendCoreObjectSchema(REQUEST_SCHEMAS.nodeUpgrade, { id: CORE_NODE_ID_SCHEMA }, ['id']),
    http: NODE_PATH_VALIDATOR,
    cli: {
      command: ['nodes', 'upgrade'],
      flagAliases: { targetVersion: 'version', registryUrl: 'registry' },
      timeoutMs: 0,
      sharedCommand: true,
    },
  }),
  defineCoreOp('nodes.auto_upgrade_retry', {
    description: 'Retry Hub-managed automatic version-follow upgrade immediately for an online remote node',
    inputSchema: CORE_NODE_ID_INPUT_SCHEMA,
    http: NODE_PATH_VALIDATOR,
    cli: { command: ['nodes', 'retry-upgrade'], positional: reqPos('id', 'nodeId') },
  }),
  defineCoreOp('nodes.forwards', {
    description: 'List active TCP port-forwarding sessions',
    outputSchema: CORE_ARRAY_OUTPUT_SCHEMA,
    cli: { command: ['nodes', 'forwards'] },
    action: { idempotent: true },
  }),
  defineCoreOp('nodes.forward_inspect', {
    description: 'Inspect a single active TCP port-forwarding session by forwardId',
    inputSchema: CORE_FORWARD_ID_INPUT_SCHEMA,
    http: FORWARD_PATH_VALIDATOR,
    cli: { command: ['nodes', 'forward-inspect'], positional: reqPos('id', 'forwardId') },
    action: { idempotent: true },
  }),
  defineCoreOp('nodes.forward_stop', {
    description: 'Stop an active TCP port-forwarding session (closes Hub listener and node tunnels)',
    inputSchema: CORE_FORWARD_ID_INPUT_SCHEMA,
    outputSchema: CORE_OK_OUTPUT_SCHEMA,
    http: FORWARD_PATH_VALIDATOR,
    cli: { command: ['nodes', 'forward-stop'], positional: reqPos('id', 'forwardId') },
  }),
] as const satisfies readonly CoreOperationSpec[]

export type NodeCoreOperation = (typeof NODE_CORE_OPERATIONS)[number]
export type NodeCoreOperationKey = NodeCoreOperation['key']
