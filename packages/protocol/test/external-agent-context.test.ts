import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  MCP_DIRECT_TOOL_LIMIT,
  MCP_META_TOOL_NAME,
  buildDirectMcpToolMap,
  createExternalMcpActionToolResolver,
  resolveMcpToolProjection,
  sanitizeMcpBaseToolName,
  type ExternalAgentContextCapability,
  type McpProjectableAction,
} from '../src/index.js'

function makeAction(
  pluginId: string,
  id: string,
  extra?: Partial<Pick<McpProjectableAction, 'exposeAsTool' | 'toolName'>>,
): McpProjectableAction {
  return {
    pluginId,
    id,
    ...extra,
  }
}

describe('external-agent-context & MCP tool projection', () => {
  it('exposes stable capability ID and MCP constants', () => {
    assert.equal(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, 'helmx.external-agent-context')
    assert.equal(MCP_DIRECT_TOOL_LIMIT, 12)
    assert.equal(MCP_META_TOOL_NAME, 'helmx_action')

    const syncCap: ExternalAgentContextCapability = {
      buildContext(input) {
        const resolved = input.mcp.resolveActionTool('builtin:swarm.board_read')
        return [
          {
            id: 'swarm-open',
            scope: 'session_open',
            priority: 10,
            text: resolved?.kind === 'direct' ? resolved.toolName : 'none',
          },
          {
            id: 'plan-readonly',
            scope: 'turn_constraint',
            coversReadOnly: true,
            text: input.readOnly ? 'read-only' : '',
          },
        ]
      },
    }
    assert.equal(typeof syncCap.buildContext, 'function')
  })

  it('sanitizeMcpBaseToolName prefers explicit exposeAsTool toolName, strips builtin:, and falls back deterministically', () => {
    assert.equal(
      sanitizeMcpBaseToolName(makeAction('builtin:swarm', 'board_read', { exposeAsTool: true, toolName: 'swarm_explicit' })),
      'swarm_explicit',
    )
    // exposeAsTool false ignores toolName
    assert.equal(
      sanitizeMcpBaseToolName(makeAction('builtin:swarm', 'board_read', { exposeAsTool: false, toolName: 'ignored' })),
      'swarm_board_read',
    )
    assert.equal(sanitizeMcpBaseToolName(makeAction('ext:notes', 'search.items')), 'ext_notes_search_items')
    assert.equal(sanitizeMcpBaseToolName(makeAction('core:asks', 'create')), 'core_asks_create')

    // All non-alphanumeric characters -> deterministic action_<6hex>
    const fallbackA = sanitizeMcpBaseToolName(makeAction('...', '///'))
    const fallbackB = sanitizeMcpBaseToolName(makeAction('...', '///'))
    assert.match(fallbackA, /^action_[0-9a-f]{6}$/)
    assert.equal(fallbackA, fallbackB)
  })

  it('<= 12 permitted actions project directly without meta tool', () => {
    const actions: McpProjectableAction[] = [
      makeAction('builtin:swarm', 'board_read'),
      makeAction('builtin:swarm', 'board_post', { exposeAsTool: true, toolName: 'swarm_post' }),
      ...Array.from({ length: MCP_DIRECT_TOOL_LIMIT - 2 }, (_, idx) =>
        makeAction('ext:notes', `op_${idx + 1}`),
      ),
    ]
    assert.equal(actions.length, MCP_DIRECT_TOOL_LIMIT)

    const { directToolMap, includeMeta } = resolveMcpToolProjection(actions)
    assert.equal(includeMeta, false)
    assert.equal(directToolMap.size, MCP_DIRECT_TOOL_LIMIT)
    assert.equal(directToolMap.get('swarm_board_read')?.id, 'board_read')
    assert.equal(directToolMap.get('swarm_post')?.id, 'board_post')
    assert.equal(directToolMap.get('ext_notes_op_1')?.id, 'op_1')
    assert.equal(directToolMap.get('ext_notes_op_10')?.id, 'op_10')
  })

  it('> 12 permitted actions fold into helmx_action meta tool while keeping up to 12 exposeAsTool actions direct (non-core first)', () => {
    // 1. No exposeAsTool actions -> only meta tool
    const plainOnly = Array.from({ length: MCP_DIRECT_TOOL_LIMIT + 2 }, (_, idx) =>
      makeAction('ext:many', `op_${String(idx + 1).padStart(2, '0')}`),
    )
    const plainProjection = resolveMcpToolProjection(plainOnly)
    assert.equal(plainProjection.includeMeta, true)
    assert.equal(plainProjection.directToolMap.size, 0)

    // 2. Hybrid: > 12 total actions with 8 core:* exposeAsTool + 8 ext:* exposeAsTool + 1 toolName === helmx_action
    const hybrid: McpProjectableAction[] = [
      ...Array.from({ length: 8 }, (_, idx) => {
        const n = String(idx + 1).padStart(2, '0')
        return makeAction('core:demo', `op_${n}`, { exposeAsTool: true, toolName: `core_demo_op_${n}` })
      }),
      ...Array.from({ length: 8 }, (_, idx) => {
        const n = String(idx + 1).padStart(2, '0')
        return makeAction('ext:zeta', `tool_${n}`, { exposeAsTool: true, toolName: `zeta_tool_${n}` })
      }),
      makeAction('ext:conflict', 'meta_named', { exposeAsTool: true, toolName: MCP_META_TOOL_NAME }),
      makeAction('ext:plain', 'helper'),
    ]

    const hybridProjection = resolveMcpToolProjection(hybrid)
    assert.equal(hybridProjection.includeMeta, true)
    assert.deepEqual([...hybridProjection.directToolMap.keys()], [
      'zeta_tool_01',
      'zeta_tool_02',
      'zeta_tool_03',
      'zeta_tool_04',
      'zeta_tool_05',
      'zeta_tool_06',
      'zeta_tool_07',
      'zeta_tool_08',
      'core_demo_op_01',
      'core_demo_op_02',
      'core_demo_op_03',
      'core_demo_op_04',
    ])
    assert.equal(hybridProjection.directToolMap.has(MCP_META_TOOL_NAME), false)
  })

  it('buildDirectMcpToolMap disambiguates base-name collisions deterministically within 64 chars', () => {
    const colliding: McpProjectableAction[] = [
      makeAction('builtin:foo', 'bar_baz'),
      makeAction('builtin:foo_bar', 'baz'),
      makeAction('ext:unique', 'action'),
    ]
    const first = buildDirectMcpToolMap(colliding)
    const second = buildDirectMcpToolMap(colliding)

    assert.equal(first.size, 3)
    assert.deepEqual([...first.keys()], [...second.keys()])
    assert.equal(first.get('ext_unique_action')?.pluginId, 'ext:unique')
    assert.equal(first.has('foo_bar_baz'), false)

    const disambiguatedNames = [...first.keys()].filter((name) => name !== 'ext_unique_action')
    assert.equal(disambiguatedNames.length, 2)
    assert.notEqual(disambiguatedNames[0], disambiguatedNames[1])
    for (const name of disambiguatedNames) {
      assert.match(name, /^foo_bar_baz_[0-9a-f]{6}$/)
      assert.ok(name.length <= 64)
    }

    // Long (> 57 char) colliding names stay capped at <= 64 chars
    const longPrefix = 'a'.repeat(58)
    const longColliding: McpProjectableAction[] = [
      makeAction('ext:long', `${longPrefix}_1`, { exposeAsTool: true, toolName: 'x'.repeat(64) }),
      makeAction('ext:long', `${longPrefix}_2`, { exposeAsTool: true, toolName: 'x'.repeat(64) }),
    ]
    const longMap = buildDirectMcpToolMap(longColliding)
    assert.equal(longMap.size, 2)
    for (const name of longMap.keys()) {
      assert.equal(name.length, 64)
      assert.match(name, /^x{57}_[0-9a-f]{6}$/)
    }
  })

  it('createExternalMcpActionToolResolver handles disconnected, direct, meta, collision, and unpermitted lookups', () => {
    const smallPermitted: McpProjectableAction[] = [
      makeAction('builtin:swarm', 'board_read'),
      makeAction('builtin:swarm', 'board_post', { exposeAsTool: true, toolName: 'swarm_post' }),
      makeAction('builtin:foo', 'bar_baz'),
      makeAction('builtin:foo_bar', 'baz'),
    ]

    // 1. Disconnected always returns undefined
    const disconnected = createExternalMcpActionToolResolver(smallPermitted, false)
    assert.equal(disconnected.connected, false)
    assert.equal(disconnected.resolveActionTool('builtin:swarm.board_read'), undefined)
    assert.equal(disconnected.resolveActionTool('builtin:swarm.board_post'), undefined)

    // 2. Connected (<= 12) returns direct tool names (including explicit & disambiguated) and undefined for unpermitted
    const directResolver = createExternalMcpActionToolResolver(smallPermitted, true)
    assert.equal(directResolver.connected, true)
    assert.deepEqual(directResolver.resolveActionTool('builtin:swarm.board_read'), {
      kind: 'direct',
      toolName: 'swarm_board_read',
    })
    assert.deepEqual(directResolver.resolveActionTool('builtin:swarm.board_post'), {
      kind: 'direct',
      toolName: 'swarm_post',
    })
    const fooA = directResolver.resolveActionTool('builtin:foo.bar_baz')
    const fooB = directResolver.resolveActionTool('builtin:foo_bar.baz')
    assert.equal(fooA?.kind, 'direct')
    assert.equal(fooB?.kind, 'direct')
    if (fooA?.kind === 'direct' && fooB?.kind === 'direct') {
      assert.notEqual(fooA.toolName, fooB.toolName)
      assert.match(fooA.toolName, /^foo_bar_baz_[0-9a-f]{6}$/)
      assert.match(fooB.toolName, /^foo_bar_baz_[0-9a-f]{6}$/)
    }
    assert.equal(directResolver.resolveActionTool('ext:other.missing'), undefined)

    // 3. Connected (> 12) resolves kept exposeAsTool as direct, remaining permitted as meta, unpermitted as undefined
    const largePermitted: McpProjectableAction[] = [
      makeAction('builtin:swarm', 'board_post', { exposeAsTool: true, toolName: 'swarm_board_post' }),
      makeAction('ext:conflict', 'meta_named', { exposeAsTool: true, toolName: MCP_META_TOOL_NAME }),
      ...Array.from({ length: MCP_DIRECT_TOOL_LIMIT + 2 }, (_, idx) =>
        makeAction('ext:notes', `note_${String(idx + 1).padStart(2, '0')}`),
      ),
    ]
    const metaResolver = createExternalMcpActionToolResolver(largePermitted, true)
    assert.equal(metaResolver.connected, true)
    assert.deepEqual(metaResolver.resolveActionTool('builtin:swarm.board_post'), {
      kind: 'direct',
      toolName: 'swarm_board_post',
    })
    assert.deepEqual(metaResolver.resolveActionTool('ext:notes.note_01'), {
      kind: 'meta',
      metaToolName: MCP_META_TOOL_NAME,
      actionId: 'ext:notes.note_01',
    })
    assert.deepEqual(metaResolver.resolveActionTool('ext:conflict.meta_named'), {
      kind: 'meta',
      metaToolName: MCP_META_TOOL_NAME,
      actionId: 'ext:conflict.meta_named',
    })
    assert.equal(metaResolver.resolveActionTool('ext:notes.unpermitted'), undefined)
  })
})
