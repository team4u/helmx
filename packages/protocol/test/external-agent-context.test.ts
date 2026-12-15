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

const makeAction = (pluginId: string, id: string, extra?: Partial<Pick<McpProjectableAction, 'exposeAsTool' | 'toolName'>>): McpProjectableAction => ({
  pluginId, id, ...extra,
})

describe('external-agent-context & MCP tool projection', () => {
  it('exposes stable constants, capability type contract, and sanitizeMcpBaseToolName rules', () => {
    assert.deepEqual([HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, MCP_DIRECT_TOOL_LIMIT, MCP_META_TOOL_NAME], ['helmx.external-agent-context', 12, 'helmx_action'])
    const syncCap: ExternalAgentContextCapability = {
      buildContext(input) {
        const resolved = input.mcp.resolveActionTool('builtin:swarm.board_read')
        return [
          { id: 'swarm-open', scope: 'session_open', priority: 10, text: resolved?.kind === 'direct' ? resolved.toolName : 'none' },
          { id: 'plan-readonly', scope: 'turn_constraint', coversReadOnly: true, text: input.readOnly ? 'read-only' : '' },
        ]
      },
    }
    assert.equal(typeof syncCap.buildContext, 'function')

    assert.equal(sanitizeMcpBaseToolName(makeAction('builtin:swarm', 'board_read', { exposeAsTool: true, toolName: 'swarm_explicit' })), 'swarm_explicit')
    assert.equal(sanitizeMcpBaseToolName(makeAction('builtin:swarm', 'board_read', { exposeAsTool: false, toolName: 'ignored' })), 'swarm_board_read')
    assert.equal(sanitizeMcpBaseToolName(makeAction('ext:notes', 'search.items')), 'ext_notes_search_items')
    assert.equal(sanitizeMcpBaseToolName(makeAction('core:asks', 'create')), 'core_asks_create')
    const fallbackA = sanitizeMcpBaseToolName(makeAction('...', '///'))
    assert.match(fallbackA, /^action_[0-9a-f]{6}$/)
    assert.equal(fallbackA, sanitizeMcpBaseToolName(makeAction('...', '///')))
  })

  it('projects <=12 actions directly and >12 actions into helmx_action while keeping up to 12 exposeAsTool (non-core first)', () => {
    const small: McpProjectableAction[] = [
      makeAction('builtin:swarm', 'board_read'),
      makeAction('builtin:swarm', 'board_post', { exposeAsTool: true, toolName: 'swarm_post' }),
      ...Array.from({ length: MCP_DIRECT_TOOL_LIMIT - 2 }, (_, idx) => makeAction('ext:notes', `op_${idx + 1}`)),
    ]
    const smallProj = resolveMcpToolProjection(small)
    assert.deepEqual([smallProj.includeMeta, smallProj.directToolMap.size], [false, MCP_DIRECT_TOOL_LIMIT])
    assert.deepEqual(
      ['swarm_board_read', 'swarm_post', 'ext_notes_op_1', 'ext_notes_op_10'].map((k) => smallProj.directToolMap.get(k)?.id),
      ['board_read', 'board_post', 'op_1', 'op_10'],
    )

    const plainOnly = Array.from({ length: MCP_DIRECT_TOOL_LIMIT + 2 }, (_, i) => makeAction('ext:many', `op_${String(i + 1).padStart(2, '0')}`))
    const plainProj = resolveMcpToolProjection(plainOnly)
    assert.deepEqual([plainProj.includeMeta, plainProj.directToolMap.size], [true, 0])

    const pad = (i: number) => String(i + 1).padStart(2, '0')
    const hybrid: McpProjectableAction[] = [
      ...Array.from({ length: 8 }, (_, i) => makeAction('core:demo', `op_${pad(i)}`, { exposeAsTool: true, toolName: `core_demo_op_${pad(i)}` })),
      ...Array.from({ length: 8 }, (_, i) => makeAction('ext:zeta', `tool_${pad(i)}`, { exposeAsTool: true, toolName: `zeta_tool_${pad(i)}` })),
      makeAction('ext:conflict', 'meta_named', { exposeAsTool: true, toolName: MCP_META_TOOL_NAME }),
      makeAction('ext:plain', 'helper'),
    ]
    const hybridProj = resolveMcpToolProjection(hybrid)
    assert.equal(hybridProj.includeMeta, true)
    assert.equal(hybridProj.directToolMap.has(MCP_META_TOOL_NAME), false)
    assert.deepEqual([...hybridProj.directToolMap.keys()], [
      'zeta_tool_01', 'zeta_tool_02', 'zeta_tool_03', 'zeta_tool_04', 'zeta_tool_05', 'zeta_tool_06', 'zeta_tool_07', 'zeta_tool_08',
      'core_demo_op_01', 'core_demo_op_02', 'core_demo_op_03', 'core_demo_op_04',
    ])
  })

  it('disambiguates colliding names within 64 chars and resolves disconnected/direct/meta/unpermitted lookups', () => {
    const colliding = [makeAction('builtin:foo', 'bar_baz'), makeAction('builtin:foo_bar', 'baz'), makeAction('ext:unique', 'action')]
    const first = buildDirectMcpToolMap(colliding)
    assert.deepEqual([...first.keys()], [...buildDirectMcpToolMap(colliding).keys()])
    assert.deepEqual([first.size, first.get('ext_unique_action')?.pluginId, first.has('foo_bar_baz')], [3, 'ext:unique', false])
    const disamb = [...first.keys()].filter((n) => n !== 'ext_unique_action')
    assert.equal(disamb.length, 2)
    assert.notEqual(disamb[0], disamb[1])
    for (const name of disamb) assert.ok(name.length <= 64 && /^foo_bar_baz_[0-9a-f]{6}$/.test(name))

    const longPrefix = 'a'.repeat(58)
    const longMap = buildDirectMcpToolMap([
      makeAction('ext:long', `${longPrefix}_1`, { exposeAsTool: true, toolName: 'x'.repeat(64) }),
      makeAction('ext:long', `${longPrefix}_2`, { exposeAsTool: true, toolName: 'x'.repeat(64) }),
    ])
    assert.equal(longMap.size, 2)
    for (const name of longMap.keys()) assert.ok(name.length === 64 && /^x{57}_[0-9a-f]{6}$/.test(name))

    const smallPermitted = [
      makeAction('builtin:swarm', 'board_read'),
      makeAction('builtin:swarm', 'board_post', { exposeAsTool: true, toolName: 'swarm_post' }),
      makeAction('builtin:foo', 'bar_baz'), makeAction('builtin:foo_bar', 'baz'),
    ]
    const disconnected = createExternalMcpActionToolResolver(smallPermitted, false)
    assert.deepEqual([disconnected.connected, disconnected.resolveActionTool('builtin:swarm.board_read'), disconnected.resolveActionTool('builtin:swarm.board_post')], [false, undefined, undefined])

    const directResolver = createExternalMcpActionToolResolver(smallPermitted, true)
    assert.equal(directResolver.connected, true)
    assert.deepEqual(directResolver.resolveActionTool('builtin:swarm.board_read'), { kind: 'direct', toolName: 'swarm_board_read' })
    assert.deepEqual(directResolver.resolveActionTool('builtin:swarm.board_post'), { kind: 'direct', toolName: 'swarm_post' })
    const fooA = directResolver.resolveActionTool('builtin:foo.bar_baz')
    const fooB = directResolver.resolveActionTool('builtin:foo_bar.baz')
    assert.ok(fooA?.kind === 'direct' && fooB?.kind === 'direct' && fooA.toolName !== fooB.toolName)
    if (fooA?.kind === 'direct' && fooB?.kind === 'direct') {
      assert.match(fooA.toolName, /^foo_bar_baz_[0-9a-f]{6}$/)
      assert.match(fooB.toolName, /^foo_bar_baz_[0-9a-f]{6}$/)
    }
    assert.equal(directResolver.resolveActionTool('ext:other.missing'), undefined)

    const largePermitted = [
      makeAction('builtin:swarm', 'board_post', { exposeAsTool: true, toolName: 'swarm_board_post' }),
      makeAction('ext:conflict', 'meta_named', { exposeAsTool: true, toolName: MCP_META_TOOL_NAME }),
      ...Array.from({ length: MCP_DIRECT_TOOL_LIMIT + 2 }, (_, i) => makeAction('ext:notes', `note_${String(i + 1).padStart(2, '0')}`)),
    ]
    const metaResolver = createExternalMcpActionToolResolver(largePermitted, true)
    assert.equal(metaResolver.connected, true)
    assert.deepEqual(metaResolver.resolveActionTool('builtin:swarm.board_post'), { kind: 'direct', toolName: 'swarm_board_post' })
    assert.deepEqual(metaResolver.resolveActionTool('ext:notes.note_01'), { kind: 'meta', metaToolName: MCP_META_TOOL_NAME, actionId: 'ext:notes.note_01' })
    assert.deepEqual(metaResolver.resolveActionTool('ext:conflict.meta_named'), { kind: 'meta', metaToolName: MCP_META_TOOL_NAME, actionId: 'ext:conflict.meta_named' })
    assert.equal(metaResolver.resolveActionTool('ext:notes.unpermitted'), undefined)
  })
})
