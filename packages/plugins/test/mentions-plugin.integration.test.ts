/**
 * 跨 Profile 点名协作集成验收（builtin:mentions）。
 *
 * 验收对象（docs/plugins/mentions.md「跨 Profile 点名与协同目录」契约；实现
 * 合入前本文件预期红，绝不以 mock 服务端或伪数据冒充通过）：
 * 1. plugins.listUi 暴露 builtin:mentions 的 composer.completer（trigger '@'，
 *    source 为 action list_mentionable），且动作清单声明 idempotent:true
 *    （补全源高频只读查询的硬性前置）。
 * 2. 真 HTTP POST /api/actions/builtin%3Amentions/list_mentionable：
 *    按 query 过滤候选、insertText 为 '@<id> '（尾随空格）、动作只读
 *    （不派生会话、零模型调用）、显式校验真实会话（不存在 404）、
 *    外层 body.conversationId 存在时优先作为可信上下文（不接受 input
 *    伪造目标会话）。
 * 3. 真 runCli 动态命令 helmx mentions list_mentionable（manifest 经真 HTTP
 *    拉取，不 mock 服务端响应）：--current（读 HELMX_CONVERSATION_ID）与
 *    无上下文 --input 显式 conversationId 均正确；空查询命中完整目录排除
 *    规则（当前 Profile / humanSelectable:false / 停用插件托管角色）；
 *    --current 存在时优先使用 HELMX_CONVERSATION_ID，不接受 input 冒充目标。
 * 4. 父会话输入「让 @reviewer 审查」→ faux 脚本显式调用
 *    subagent({agentType:'reviewer'}) → 真子会话（parentConversationId 与
 *    profileId 如实落库，携带 parentToolCallId）→ 父收尾轮模型上下文含
 *    <available_profiles> 协作目录（含 reviewer 职责摘要、排除内部与孤儿
 *    角色），子会话拿到自己的 profile SYSTEM 且无团队目录。
 *
 * 诚实性纪律：
 * - 所有「模型输出」均来自 faux.setResponses 脚本，faux 只证明链路连接，
 *   不证明真实 LLM 会按自然语言自主决策委派；
 * - 不创建人类直连其他 Profile 的旧会话冒充委派，派生关系以
 *   parentConversationId 真实落库为准；
 * - 不 mock WorkflowService / spawnAgent / HTTP 层。
 *
 * 工作流 agent({attachments}) 附件链路由另一专项端到端测试覆盖，此处不重复。
 *
 * runner: tsx --test；每项显式 timeout: 60_000。
 */
import { test } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  fauxAssistantMessage,
  type FauxResponseStep,
} from '@earendil-works/pi-ai/providers/faux'

import { CORE_CONVERSATION_REF_PROVIDER, CORE_WORKSPACE_REF_PROVIDER, HelmxError, type ContextReference } from '@helmx/protocol'
import { ARTIFACT_MAX_RESOLVE_READ_BYTES } from '../src/mentions.js'
import { createHelmx } from '../../hub/src/app.js'
import { startHub } from '@helmx/hub-http'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { makeFauxProvider, type FauxProviderHandle,
  fauxToolMsg,
} from './helpers/plugin-test-env.js'

import assert from 'node:assert/strict'

// ---------------------------------------------------------------------------
// 资产标记：各 Profile SYSTEM 首个非标题自然段携带唯一标记，
// 供「目录摘要提取」与「子会话 SYSTEM 注入」双向断言。
// ---------------------------------------------------------------------------

const REVIEWER_SIGN = 'REVIEWER-SIGN-c6d9f2'
const TESTER_SIGN = 'TESTER-SIGN-a41f77'
const ORPHAN_SIGN = 'ORPHAN-SIGN-88ab03'

interface CapturedRequest {
  systemSections: string[]
  userTexts: string[]
}

interface CollabEnv {
  dataDir: string
  faux: FauxProviderHandle
  app: Awaited<ReturnType<typeof createHelmx>>
  /** 每次模型请求的 system sections 与用户文本（faux TranscriptContext 捕获）。 */
  requests: CapturedRequest[]
  /** 首次启动播种的 assistant 入口会话 ID（点名协作的父会话）。 */
  rootId: number
  /** 与 rootId 不同的真实会话（冲突校验用）。 */
  secondConvId: number
  /** 记录请求上下文并返回给定响应的 faux 脚本步骤。 */
  scriptedStep(make: () => ReturnType<typeof fauxAssistantMessage>): FauxResponseStep
  submitAndWait(text: string): Promise<void>
  close(): Promise<void>
}

async function makeCollabEnv(): Promise<CollabEnv> {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-profile-collab-'))
  const faux = makeFauxProvider()
  // 真实组合入口：真 SQLite + 真 KernelRuntime + 真 builtin:mentions/workflow/memory。
  const app = await createHelmx({ buildProvider: createPluginBuildProvider(), dataDir, cwd: dataDir, model: 'faux/faux-1', providers: [faux.provider] })
  const kernel = app.kernel

  // 委派目标与被排除角色（save 的 system 字段原子同步至 SYSTEM.md）。
  await kernel.profiles.save({
    id: 'reviewer',
    name: '代码审查员',
    system: `# 代码审查员\n\n你是严谨的代码审查员，负责审查代码变更并给出通过或阻塞结论。${REVIEWER_SIGN}\n`,
  })
  await kernel.profiles.save({
    id: 'tester',
    name: '测试验证员',
    system: `# 测试验证员\n\n你负责运行测试并验证行为是否符合预期。${TESTER_SIGN}\n`,
  })
  // 所属插件未启用的受管角色：不应被目录推荐。
  await kernel.profiles.save({
    id: 'orphan-worker',
    name: '孤儿托管角色',
    managedByPlugin: 'community:reporter',
    system: `# 孤儿托管角色\n\n由未启用插件托管，不应被推荐委派。${ORPHAN_SIGN}\n`,
  })

  const initial = kernel.conversations
    .listConversations()
    .find((c) => c.profileId === 'assistant' && c.parentConversationId === undefined)
  if (initial === undefined) throw new Error('首次启动应播种 assistant 入口会话')
  const second = await kernel.conversations.createConversation({ title: '冲突校验会话', profileId: 'assistant' })

  const requests: CapturedRequest[] = []
  const record = (context: { messages: Array<{ role: string; content: unknown; sections?: Record<string, string> }> }) => {
    requests.push({
      systemSections: context.messages
        .filter((m) => m.role === 'system')
        .flatMap((m) => Object.values(m.sections ?? {})),
      userTexts: context.messages
        .filter((m) => m.role === 'user')
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))),
    })
  }
  const scriptedStep = (make: () => ReturnType<typeof fauxAssistantMessage>): FauxResponseStep =>
    (context) => {
      record(context as never)
      return make()
    }

  return {
    dataDir,
    faux,
    app,
    requests,
    rootId: initial.id,
    secondConvId: second.id,
    scriptedStep,
    async submitAndWait(text) {
      await kernel.conversations.submitInput(initial.id, text)
      await kernel.conversations.waitForIdle(initial.id)
    },
    async close() {
      await app.close().catch(() => {})
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

/** HTTP 环境：真 startHub（port 0，不占固定端口）+ 真 setup 鉴权。 */
async function makeCollabHttpEnv() {
  const base = await makeCollabEnv()
  const hub = await startHub({ kernel: base.app.kernel as never, port: 0 })
  const setup = await fetch(`${hub.url}/api/auth/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: '点名协作集成密码十位' }),
  })
  assert.equal(setup.status, 200, 'auth setup 应成功')
  const token = (JSON.parse(await setup.text()) as { token: string }).token
  const callAction = async (actionId: string, body: unknown): Promise<{ status: number; body: string }> => {
    const actionPath = `/api/actions/${encodeURIComponent('builtin:mentions')}/${encodeURIComponent(actionId)}`
    const response = await fetch(`${hub.url}${actionPath}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.text() }
  }
  const call = (body: unknown) => callAction('list_mentionable', body)
  return {
    ...base,
    hub,
    token,
    call,
    callAction,
    async close() {
      await hub.close()
      await base.close()
    },
  }
}

interface MentionItem {
  id: string
  label: string
  insertText: string
  hint?: unknown
  icon?: unknown
  reference?: {
    provider: string
    id: string
    label: string
    hint?: string
    icon?: string
    target?: string
  }
}

function parseItems(raw: string): MentionItem[] {
  const parsed = JSON.parse(raw) as { items?: unknown }
  assert.ok(Array.isArray(parsed.items), `动作输出应含 items 数组：${raw}`)
  for (const item of parsed.items as MentionItem[]) {
    assert.equal(typeof item.id, 'string', '候选 id 必须是非空字符串')
    assert.equal(typeof item.label, 'string', '候选 label 必须是非空字符串')
    assert.equal(typeof item.insertText, 'string', '候选 insertText 必须是字符串')
  }
  return parsed.items as MentionItem[]
}

// ---------------------------------------------------------------------------
// 1. UI 贡献与动作清单：composer.completer('@') + idempotent 动作
// ---------------------------------------------------------------------------

test('协作1: builtin:mentions 注册 @ 补全源（role-mentions、workspace-files、artifact-mentions 与 conversation-at-mentions）与幂等动作清单', async () => {
  const env = await makeCollabEnv()
  try {
    const host = env.app.kernel.plugins!

    const completers = host.listUi().filter(
      (u) => u.pluginId === 'builtin:mentions' && u.surface === 'composer.completer',
    )
    assert.equal(completers.length, 4, 'plugins.listUi 应包含 builtin:mentions 的 4 个 @ composer.completer 贡献')

    type CompleterSpec = {
      id?: unknown
      label?: unknown
      trigger?: unknown
      priority?: unknown
      source?: { kind?: unknown; actionId?: unknown; actionPluginId?: unknown }
    }
    const byId = new Map(completers.map((c) => [String((c.spec as CompleterSpec).id), c.spec as CompleterSpec]))

    const roleSpec = byId.get('role-mentions')
    assert.ok(roleSpec !== undefined, '应包含 role-mentions 补全源')
    assert.ok(roleSpec.label !== null && typeof roleSpec.label === 'object', '补全源 label 应为 LocalizedText 资源对象')
    const roleLabel = roleSpec.label as { en?: unknown; 'zh-CN'?: unknown }
    assert.equal(typeof roleLabel.en, 'string')
    assert.ok((roleLabel.en as string).length > 0)
    assert.equal(typeof roleLabel['zh-CN'], 'string')
    assert.ok((roleLabel['zh-CN'] as string).length > 0)
    assert.equal(roleSpec.trigger, '@', "点名补全源 trigger 应为 '@'")
    assert.equal(roleSpec.priority, 100)
    assert.equal(roleSpec.source?.kind, 'action')
    assert.equal(roleSpec.source?.actionId, 'list_mentionable')

    const filesSpec = byId.get('workspace-files')
    assert.ok(filesSpec !== undefined, '应包含 workspace-files 补全源')
    assert.deepEqual(filesSpec.label, { en: 'Workspace Files', 'zh-CN': '工作区文件' })
    assert.equal(filesSpec.trigger, '@')
    assert.equal(filesSpec.priority, 60)
    assert.equal(filesSpec.source?.kind, 'action')
    assert.equal(filesSpec.source?.actionId, 'list_workspace_files')

    const artifactSpec = byId.get('artifact-mentions')
    assert.ok(artifactSpec !== undefined, '应包含 artifact-mentions 补全源')
    assert.deepEqual(artifactSpec.label, { en: 'Artifacts', 'zh-CN': '当前会话产物' })
    assert.equal(artifactSpec.trigger, '@')
    assert.equal(artifactSpec.priority, 50)
    assert.equal(artifactSpec.source?.kind, 'action')
    assert.equal(artifactSpec.source?.actionId, 'list_artifacts')

    const convAtSpec = byId.get('conversation-at-mentions')
    assert.ok(convAtSpec !== undefined, '应包含 conversation-at-mentions 补全源')
    assert.deepEqual(convAtSpec.label, { en: 'Conversations', 'zh-CN': '引用会话' })
    assert.equal(convAtSpec.trigger, '@')
    assert.equal(convAtSpec.priority, 40)
    assert.equal(convAtSpec.source?.kind, 'action')
    assert.equal(convAtSpec.source?.actionId, 'list_conversations')
    assert.equal(byId.has('conversation-mentions'), false, '不再注册 # 会话补全源')

    for (const actionId of ['list_mentionable', 'list_workspace_files', 'list_conversations', 'list_artifacts']) {
      const manifest = host
        .listActions()
        .find((a) => a.pluginId === 'builtin:mentions' && a.id === actionId)
      assert.ok(manifest !== undefined, `动作清单应包含 builtin:mentions/${actionId}`)
      assert.equal(manifest.idempotent, true, `${actionId} 必须声明 idempotent:true`)
      assert.equal(manifest.visibility, 'public', `${actionId} 必须声明 visibility:'public'`)
    }
  } finally {
    await env.close()
  }
})

// ---------------------------------------------------------------------------
// 2. 真 HTTP 动作：过滤 / insertText / 只读 / 会话校验 / 上下文冲突
// ---------------------------------------------------------------------------

test('协作2: HTTP list_mentionable——query 过滤/结构化 reference/只读零副作用/会话校验/上下文身份优先', async () => {
  const env = await makeCollabHttpEnv()
  try {
    const kernel = env.app.kernel
    const convCountBefore = kernel.conversations.listConversations().length
    const modelCallsBefore = env.faux.state.callCount

    // --- query 'review'：只匹配 reviewer；返回空 insertText + 结构化 profile ContextReference
    const review = await env.call({ input: { query: 'review', conversationId: env.rootId } })
    assert.equal(review.status, 200, review.body)
    const reviewItems = parseItems(review.body)
    assert.equal(reviewItems.length, 1, `query 'review' 应只匹配 reviewer：${JSON.stringify(reviewItems)}`)
    assert.equal(reviewItems[0]!.id, 'reviewer')
    assert.equal(reviewItems[0]!.insertText, '', '统一走 ContextReference 胶囊，正文不残留纯文本')
    assert.equal(reviewItems[0]!.reference?.provider, 'builtin:mentions')
    assert.equal(reviewItems[0]!.reference?.id, 'profile:reviewer')
    assert.equal(reviewItems[0]!.reference?.target, 'agent:reviewer')
    assert.ok(reviewItems[0]!.label.length > 0, '候选 label 应非空')

    // --- query 'test'：只匹配 tester（同一过滤规则，非前缀巧合）
    const tested = await env.call({ input: { query: 'test', conversationId: env.rootId } })
    assert.equal(tested.status, 200, tested.body)
    const testItems = parseItems(tested.body)
    assert.equal(testItems.length, 1, `query 'test' 应只匹配 tester：${JSON.stringify(testItems)}`)
    assert.equal(testItems[0]!.id, 'tester')
    assert.equal(testItems[0]!.insertText, '')
    assert.equal(testItems[0]!.reference?.id, 'profile:tester')
    assert.equal(testItems[0]!.reference?.target, 'agent:tester')

    // --- 只读性：不派生会话、零模型调用
    assert.equal(kernel.conversations.listConversations().length, convCountBefore, 'list_mentionable 不得派生新会话')
    assert.equal(env.faux.state.callCount, modelCallsBefore, 'list_mentionable 不得发起模型调用')

    // --- 会话校验：不存在的会话显式 404（动作必须校验真实会话）
    const missing = await env.call({ input: { query: 'review', conversationId: 999999 } })
    assert.equal(missing.status, 404, `不存在的会话应显式 404：${missing.body}`)
    assert.match(
      (JSON.parse(missing.body) as { error: { code: string } }).error.code,
      /not_found/,
      '错误码应指向会话不存在',
    )

    // --- 上下文身份优先：外层 body.conversationId 决定真实会话，input.conversationId 只在无上下文时生效
    const contextWins = await env.call({
      input: { query: 'review', conversationId: env.rootId },
      conversationId: env.secondConvId,
    })
    assert.equal(contextWins.status, 200, contextWins.body)
    const contextItems = parseItems(contextWins.body)
    assert.equal(contextItems.length, 1)
    assert.equal(contextItems[0]!.id, 'reviewer', '有调用上下文时不能被 input.conversationId 冒充')

    // --- Schema 边界：query 非字符串 400 validation_error（HTTP/CLI 同一校验器）
    const bad = await env.call({ input: { query: 42, conversationId: env.rootId } })
    assert.equal(bad.status, 400, `非法入参应 400：${bad.body}`)
    assert.equal((JSON.parse(bad.body) as { error: { code: string } }).error.code, 'validation_error')

    // --- 待命草稿态（无会话上下文）：显式 profileId 正常列出，无效 profileId 显式 404，零会话/模型副作用
    const standby = await env.call({ input: { query: 'review', profileId: 'assistant' } })
    assert.equal(standby.status, 200, standby.body)
    const standbyItems = parseItems(standby.body)
    assert.deepEqual(standbyItems.map((i) => i.id), ['reviewer'])
    assert.equal(standbyItems[0]!.insertText, '')
    assert.equal(standbyItems[0]!.reference?.id, 'profile:reviewer')
    const missingProfile = await env.call({ input: { query: '', profileId: 'no-such-profile' } })
    assert.equal(missingProfile.status, 404, missingProfile.body)
    assert.equal(kernel.conversations.listConversations().length, convCountBefore, '待命态 list_mentionable 不得派生新会话')
    assert.equal(env.faux.state.callCount, modelCallsBefore, '待命态 list_mentionable 不得发起模型调用')
  } finally {
    await env.close()
  }
})

// ---------------------------------------------------------------------------
// 3. 真 CLI 动态命令：--current / 无上下文 --input / 目录排除 / 冲突
// ---------------------------------------------------------------------------

test('协作3: CLI 动态命令 helmx mentions list_mentionable——--current/无上下文 --input/目录排除规则/上下文身份优先', async () => {
  const env = await makeCollabHttpEnv()
  const { runCli } = await import('../../cli/src/index.js')
  const run = async (argv: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<{ code: number; out: string; err: string }> => {
    let out = ''
    let err = ''
    const code = await runCli(argv, {
      // 不继承 process.env：HELMX_CONVERSATION_ID 只在显式给定时存在。
      env: {
        HELMX_HUB_URL: env.hub.url,
        HELMX_DATA_DIR: env.dataDir,
        HELMX_TOKEN: env.token,
        PATH: process.env.PATH,
        ...extraEnv,
      },
      stdout: (t) => (out += t),
      stderr: (t) => (err += t),
    })
    return { code, out, err }
  }
  try {
    // --- --current（HELMX_CONVERSATION_ID 真实解析）+ --query 动态旗标
    const current = await run(
      ['mentions', 'list_mentionable', '--query', 'review', '--current', '--json'],
      { HELMX_CONVERSATION_ID: String(env.rootId) },
    )
    assert.equal(current.code, 0, current.err)
    const currentItems = parseItems(current.out)
    assert.equal(currentItems.length, 1, `--current + --query review 应只匹配 reviewer：${current.out}`)
    assert.equal(currentItems[0]!.id, 'reviewer')
    assert.equal(currentItems[0]!.insertText, '')
    assert.equal(currentItems[0]!.reference?.id, 'profile:reviewer')

    // --- 无会话上下文：input.conversationId 显式指定同样正确
    const explicit = await run([
      'mentions', 'list_mentionable', '--json',
      '--input', JSON.stringify({ query: 'review', conversationId: env.rootId }),
    ])
    assert.equal(explicit.code, 0, explicit.err)
    const explicitItems = parseItems(explicit.out)
    assert.equal(explicitItems.length, 1)
    assert.equal(explicitItems[0]!.id, 'reviewer')
    assert.equal(explicitItems[0]!.insertText, '')
    assert.equal(explicitItems[0]!.reference?.id, 'profile:reviewer')

    // --- 空查询：完整目录排除规则（当前 Profile / 内部角色 / 停用插件托管角色；含默认启用的 builtin:notes 托管角色）
    const broad = await run([
      'mentions', 'list_mentionable', '--json',
      '--input', JSON.stringify({ query: '', conversationId: env.rootId }),
    ])
    assert.equal(broad.code, 0, broad.err)
    const ids = parseItems(broad.out).map((i) => i.id).sort()
    assert.deepEqual(ids, ['notes', 'reviewer', 'tester'], `点名目录应恰含可委派角色：${JSON.stringify(ids)}`)

    // --- 无任何会话目标：显式非零（动作必须校验真实会话，不猜测缺省）
    const noTarget = await run(['mentions', 'list_mentionable', '--query', 'review', '--json'])
    assert.notEqual(noTarget.code, 0, '缺少会话目标应显式失败')

    // --- --current 与 --input 目标同时存在时，外层当前会话优先，不允许 input 冒充身份
    const contextWins = await run(
      [
        'mentions', 'list_mentionable', '--current', '--json',
        '--input', JSON.stringify({ query: 'review', conversationId: env.secondConvId }),
      ],
      { HELMX_CONVERSATION_ID: String(env.rootId) },
    )
    assert.equal(contextWins.code, 0, contextWins.err)
    assert.deepEqual(parseItems(contextWins.out).map((i) => i.id), ['reviewer'])
  } finally {
    await env.close()
  }
})

// ---------------------------------------------------------------------------
// 4. 点名委派真链路：subagent(agentType) → 真子会话 → 父目录/子 SYSTEM 隔离
// ---------------------------------------------------------------------------

test('协作4: 点名委派真链路——subagent(agentType reviewer) 派生真子会话，父收尾上下文含协作目录；默认第 1 层子代理剥离派工工具不含协作目录', async () => {
  const env = await makeCollabEnv()
  try {
    const kernel = env.app.kernel
    const CHILD_REPLY = '审查完成：REVIEWER-OK-5b82'
    // faux 脚本（队列按请求顺序消费）：父工具轮（显式点名委派，模拟模型读到
    // 协作目录后调用 subagent）→ 子代理回合 → 父收尾总结轮。
    env.faux.setResponses([
      env.scriptedStep(() => fauxToolMsg('subagent', { agentType: 'reviewer', prompt: '审查', background: false })),
      env.scriptedStep(() => fauxAssistantMessage(CHILD_REPLY)),
      env.scriptedStep(() => fauxAssistantMessage('已收到审查结论，主会话总结完成')),
    ])

    await env.submitAndWait('让 @reviewer 审查')

    // --- 真派生关系：恰一个 reviewer 子会话挂在 root 下（非人类直连会话）
    const children = kernel.conversations.listConversations().filter((c) => c.parentConversationId === env.rootId)
    assert.equal(children.length, 1, `应派生恰一个真子会话，实得 ${JSON.stringify(children.map((c) => ({ id: c.id, profileId: c.profileId })))}`)
    assert.equal(children[0]!.profileId, 'reviewer', '子会话应按 agentType 绑定 reviewer Profile')
    assert.ok(
      children[0]!.parentToolCallId !== undefined && children[0]!.parentToolCallId !== '',
      '子会话应携带 parentToolCallId（真实工具调用运行期关联）',
    )
    const reviewerConvs = kernel.conversations.listConversations().filter((c) => c.profileId === 'reviewer')
    assert.equal(reviewerConvs.length, 1)
    assert.equal(reviewerConvs[0]!.parentConversationId, env.rootId, '不得以人类直连 reviewer 会话冒充委派')

    // --- 请求分类：父工具轮 + 子代理轮 + 父收尾轮，恰三次模型调用
    assert.equal(env.requests.length, 3, `应恰三次模型请求（父/子/父），实得 ${env.requests.length}`)
    const childRequests = env.requests.filter((r) => r.systemSections.some((s) => s.startsWith('# 代码审查员')))
    assert.equal(childRequests.length, 1, `reviewer SYSTEM 应注入恰一次（子代理回合）：${JSON.stringify(env.requests)}`)
    const childReq = childRequests[0]!
    // 深度契约（默认上限 1）：主会话直接派生的第 1 层子代理默认即为编排叶子，
    // 被 builtin:workflow 剥离派工工具，因此不注入协作目录（见 subagent-depth.test.ts）。
    assert.ok(
      childReq.systemSections.every((s) => !s.includes('<available_profiles>')),
      '默认第 1 层子代理作为叶子剥离派工工具，不注入协作目录',
    )
    assert.ok(
      childReq.systemSections.every((s) => !s.includes('@reviewer')),
      '子会话目录不得含自身 Profile（排除当前会话 Profile）',
    )
    assert.ok(childReq.userTexts.some((t) => t.includes('审查')), '子会话用户消息应为委派 prompt')

    // --- 父收尾上下文：<available_profiles> 协作目录（含点名格式与职责摘要，
    //     排除当前 Profile / 内部角色 / 停用插件托管角色）
    const parentLast = env.requests[env.requests.length - 1]!
    assert.notEqual(parentLast, childReq, '最后一次请求应为父会话收尾轮')
    assert.ok(parentLast.systemSections.some((s) => s.includes('# System Prompt')), '父会话仍使用 assistant SYSTEM')
    const catalog = parentLast.systemSections.find((s) => s.includes('<available_profiles>'))
    assert.ok(catalog !== undefined, '父会话模型上下文应含 <available_profiles> 协作目录')
    assert.ok(catalog!.includes('@reviewer'), '目录应含 @reviewer 点名格式')
    assert.ok(catalog!.includes(REVIEWER_SIGN), '目录应含 reviewer 职责摘要（SYSTEM 首个非标题自然段提取）')
    assert.ok(!catalog!.includes(ORPHAN_SIGN), '目录不得含停用插件托管角色')
    assert.ok(!catalog!.includes('@assistant'), '目录不得含当前会话自身 Profile')
    assert.ok(parentLast.userTexts.some((t) => t.includes('让 @reviewer 审查')), '父会话应保留原始点名输入')
  } finally {
    await env.close()
  }
})

// ---------------------------------------------------------------------------
// 5. 工作区文件 `@` 补全端到端：真 HTTP + 真 CLI + 待命态 + 远端离线 409 + 停用清理
// ---------------------------------------------------------------------------

test('协作5: list_workspace_files——真 HTTP/CLI 补全、忽略目录、待命 profileId、远端离线 409 与停用清理', async () => {
  const env = await makeCollabHttpEnv()
  const workspaceDir = mkdtempSync(join(tmpdir(), 'helmx-mentions-int-ws-'))
  const { runCli } = await import('../../cli/src/index.js')
  const run = async (argv: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<{ code: number; out: string; err: string }> => {
    let out = ''
    let err = ''
    const code = await runCli(argv, {
      env: {
        HELMX_HUB_URL: env.hub.url,
        HELMX_DATA_DIR: env.dataDir,
        HELMX_TOKEN: env.token,
        PATH: process.env.PATH,
        ...extraEnv,
      },
      stdout: (t) => (out += t),
      stderr: (t) => (err += t),
    })
    return { code, out, err }
  }
  try {
    mkdirSync(join(workspaceDir, 'src', 'mentions'), { recursive: true })
    mkdirSync(join(workspaceDir, 'docs'), { recursive: true })
    mkdirSync(join(workspaceDir, 'node_modules', 'dep'), { recursive: true })
    mkdirSync(join(workspaceDir, '.git'), { recursive: true })
    mkdirSync(join(workspaceDir, 'dist'), { recursive: true })
    writeFileSync(join(workspaceDir, 'README.md'), '# Workspace\n')
    writeFileSync(join(workspaceDir, 'src', 'mentions.ts'), 'export const ok = true\n')
    writeFileSync(join(workspaceDir, 'src', 'mentions', 'catalog.ts'), 'export {}\n')
    writeFileSync(join(workspaceDir, 'docs', 'notes.txt'), 'notes\n')
    writeFileSync(join(workspaceDir, 'node_modules', 'dep', 'index.js'), '')
    writeFileSync(join(workspaceDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(workspaceDir, 'dist', 'out.js'), '')

    const kernel = env.app.kernel
    const wsConv = await kernel.conversations.createConversation({
      title: '工作区补全会话',
      profileId: 'assistant',
      cwd: workspaceDir,
    })
    await kernel.profiles.save({
      id: 'ws-standby-empty',
      name: '无目录待命角色',
    })
    await kernel.profiles.save({
      id: 'ws-standby-bound',
      name: '绑定本地目录角色',
      cwd: workspaceDir,
    })
    await kernel.profiles.save({
      id: 'ws-remote-offline',
      name: '远端离线角色',
      nodeId: 'remote-offline-node',
      cwd: '/srv/remote-project',
    })

    // 1. 真 HTTP：上下文 conversationId 列出本地工作区文件，含 reference 且过滤忽略目录
    const listed = await env.callAction('list_workspace_files', {
      input: { query: '' },
      conversationId: wsConv.id,
    })
    assert.equal(listed.status, 200, listed.body)
    const parsedListed = JSON.parse(listed.body) as {
      items: Array<{
        id: string
        label: string
        insertText: string
        hint: string
        icon: string
        reference?: { provider: string; id: string; label: string; hint: string; icon: string }
      }>
    }
    assert.deepEqual(
      parsedListed.items.map((i) => i.id),
      ['README.md', 'docs/notes.txt', 'src/mentions.ts', 'src/mentions/catalog.ts'],
    )
    assert.equal(parsedListed.items[0]!.insertText, '')
    assert.equal(parsedListed.items[0]!.icon, 'file-text')
    assert.deepEqual(parsedListed.items[0]!.reference, {
      provider: CORE_WORKSPACE_REF_PROVIDER,
      id: 'README.md',
      label: 'README.md',
      hint: 'README.md',
      icon: 'file-text',
    })
    const tsItem = parsedListed.items.find((i) => i.id === 'src/mentions.ts')!
    assert.equal(tsItem.icon, 'file-code')
    assert.equal(tsItem.reference?.provider, CORE_WORKSPACE_REF_PROVIDER)

    // 2. 真 HTTP：query 过滤排序
    const queried = await env.callAction('list_workspace_files', {
      input: { query: 'mentions', conversationId: wsConv.id },
    })
    assert.equal(queried.status, 200, queried.body)
    assert.deepEqual(
      parseItems(queried.body).map((i) => i.id),
      ['src/mentions.ts', 'src/mentions/catalog.ts'],
    )

    // 3. 真 HTTP：待命 profileId（无 cwd 返回空列表；有 cwd 正常返回；不存在 404；缺上下文 400）
    const emptyStandby = await env.callAction('list_workspace_files', {
      input: { profileId: 'ws-standby-empty' },
    })
    assert.equal(emptyStandby.status, 200, emptyStandby.body)
    assert.deepEqual(parseItems(emptyStandby.body), [])

    const boundStandby = await env.callAction('list_workspace_files', {
      input: { profileId: 'ws-standby-bound', query: 'readme' },
    })
    assert.equal(boundStandby.status, 200, boundStandby.body)
    assert.deepEqual(parseItems(boundStandby.body).map((i) => i.id), ['README.md'])

    const missingProfile = await env.callAction('list_workspace_files', {
      input: { profileId: 'ghost-profile' },
    })
    assert.equal(missingProfile.status, 404, missingProfile.body)

    const noTarget = await env.callAction('list_workspace_files', { input: {} })
    assert.equal(noTarget.status, 400, noTarget.body)
    assert.equal((JSON.parse(noTarget.body) as { error: { code: string } }).error.code, 'validation_error')

    // 4. 真 HTTP：远端离线节点显式 409 node_offline（绝不回退本机）
    const offline = await env.callAction('list_workspace_files', {
      input: { profileId: 'ws-remote-offline' },
    })
    assert.equal(offline.status, 409, offline.body)
    assert.equal((JSON.parse(offline.body) as { error: { code: string } }).error.code, 'node_offline')

    // 5. 真 CLI：helmx mentions list_workspace_files --current / --profile-id
    const cliCurrent = await run(
      ['mentions', 'list_workspace_files', '--current', '--query', 'mentions', '--json'],
      { HELMX_CONVERSATION_ID: String(wsConv.id) },
    )
    assert.equal(cliCurrent.code, 0, cliCurrent.err)
    assert.deepEqual(
      parseItems(cliCurrent.out).map((i) => i.id),
      ['src/mentions.ts', 'src/mentions/catalog.ts'],
    )

    const cliStandby = await run([
      'mentions',
      'list_workspace_files',
      '--profile-id',
      'ws-standby-empty',
      '--json',
    ])
    assert.equal(cliStandby.code, 0, cliStandby.err)
    assert.deepEqual(parseItems(cliStandby.out), [])

    // 6. 停用 builtin:mentions 后补全源与动作彻底消失
    await kernel.plugins!.disable('builtin:mentions')
    assert.deepEqual(
      kernel.plugins!.listUi().filter((u) => u.pluginId === 'builtin:mentions'),
      [],
      '停用后两个 composer.completer 贡献均应消失',
    )
    assert.deepEqual(
      kernel.plugins!.listActions().filter((a) => a.pluginId === 'builtin:mentions'),
      [],
      '停用后两个 action 均应消失',
    )
    const afterDisable = await env.callAction('list_workspace_files', {
      input: { conversationId: wsConv.id },
    })
    assert.ok(afterDisable.status === 404 || afterDisable.status === 409, `停用后调用应失败：${afterDisable.status} ${afterDisable.body}`)
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true })
    await env.close()
  }
})

// ---------------------------------------------------------------------------
// 6. `@` 会话与当前会话产物补全 + Resolver 端到端：真 HTTP/CLI、文本脱敏、二进制元数据、跨会话拦截、停用清理
// ---------------------------------------------------------------------------

test('协作6: list_conversations(@) 与 list_artifacts + ContextResolver 端到端闭环', async () => {
  const env = await makeCollabHttpEnv()
  const { runCli } = await import('../../cli/src/index.js')
  const run = async (argv: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<{ code: number; out: string; err: string }> => {
    let out = ''
    let err = ''
    const code = await runCli(argv, {
      env: {
        HELMX_HUB_URL: env.hub.url,
        HELMX_DATA_DIR: env.dataDir,
        HELMX_TOKEN: env.token,
        PATH: process.env.PATH,
        ...extraEnv,
      },
      stdout: (t) => (out += t),
      stderr: (t) => (err += t),
    })
    return { code, out, err }
  }
  try {
    const kernel = env.app.kernel
    const secretMarker = 'INTEGRATION-SECRET-5501'
    kernel.stash.addRedaction(secretMarker)

    const textArtifact = await kernel.conversations.createArtifact(env.rootId, {
      name: `summary-${secretMarker}.md`,
      mimeType: 'text/markdown',
      bytes: Buffer.from(`# Summary\nline2\nsecret=${secretMarker}\n`, 'utf8'),
    })
    const pngArtifact = await kernel.conversations.createArtifact(env.rootId, {
      name: 'chart.png',
      mimeType: 'image/png',
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    })
    const otherArtifact = await kernel.conversations.createArtifact(env.secondConvId, {
      name: 'other-conv.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('only in secondConv', 'utf8'),
    })

    // 1. `@` 剥离前缀检索会话，保留 `#` 同样可用
    const atConvRes = await env.callAction('list_conversations', {
      input: { query: `@${env.secondConvId}` },
      conversationId: env.rootId,
    })
    assert.equal(atConvRes.status, 200, atConvRes.body)
    const convItems = JSON.parse(atConvRes.body) as {
      items: Array<{ id: string; reference: ContextReference }>
    }
    assert.deepEqual(convItems.items.map((i) => i.id), [String(env.secondConvId)])
    assert.equal(convItems.items[0]!.reference.provider, CORE_CONVERSATION_REF_PROVIDER)
    assert.equal(convItems.items[0]!.reference.target, `conversation:${env.secondConvId}`)

    // 2. HTTP & CLI list_artifacts：只返回当前会话产物并脱敏文件名，context.conversationId 优先于 spoofed input
    const httpArts = await env.callAction('list_artifacts', {
      input: { query: '', conversationId: env.secondConvId },
      conversationId: env.rootId,
    })
    assert.equal(httpArts.status, 200, httpArts.body)
    const artItems = JSON.parse(httpArts.body) as {
      items: Array<{ id: string; label: string; insertText: string; reference: ContextReference }>
    }
    assert.deepEqual(artItems.items.map((i) => i.id).sort(), [pngArtifact.id, textArtifact.id].sort())
    assert.equal(artItems.items.some((i) => i.id === otherArtifact.id), false)
    const textItem = artItems.items.find((i) => i.id === textArtifact.id)!
    assert.equal(textItem.label, 'summary-[REDACTED].md')
    assert.equal(textItem.insertText, '')
    assert.equal(textItem.reference.provider, 'builtin:mentions')
    assert.equal(textItem.reference.id, `artifact:${textArtifact.id}`)
    assert.equal(textItem.reference.target, `artifact:${textArtifact.id}`)

    const cliArts = await run(
      ['mentions', 'list_artifacts', '--current', '--query', 'chart', '--json'],
      { HELMX_CONVERSATION_ID: String(env.rootId) },
    )
    assert.equal(cliArts.code, 0, cliArts.err)
    assert.deepEqual(parseItems(cliArts.out).map((i) => i.id), [pngArtifact.id])

    // 3. submitInput 真实注入安全文本（脱敏）与二进制元数据
    env.faux.setResponses([
      env.scriptedStep(() => fauxAssistantMessage('已收到文本与二进制产物上下文')),
    ])
    const pngItem = artItems.items.find((i) => i.id === pngArtifact.id)!
    await kernel.conversations.submitInput(env.rootId, '请核对这两个产物', {
      references: [textItem.reference, pngItem.reference],
    })
    await kernel.conversations.waitForIdle(env.rootId)

    const userPrompt = env.requests[env.requests.length - 1]!.userTexts.at(-1) ?? ''
    assert.ok(userPrompt.includes('<referenced_context>'))
    assert.ok(userPrompt.includes(`provider="builtin:mentions" id="artifact:${textArtifact.id}"`))
    assert.ok(userPrompt.includes('secret=[REDACTED]'))
    assert.equal(userPrompt.includes(secretMarker), false, '模型上下文不得暴露 SecretStash 明文')
    assert.ok(userPrompt.includes('Binary Artifact: chart.png'))
    assert.ok(userPrompt.includes('image/png'))
    assert.ok(userPrompt.includes(`[chart.png](artifact:${pngArtifact.id})`))

    // 4. 跨无关会话引用产物：submitInput 统一返回不泄漏存在性的 scope 内 404 not_found
    await assert.rejects(
      () =>
        kernel.conversations.submitInput(env.rootId, '尝试越界读取', {
          references: [
            {
              provider: 'builtin:mentions',
              id: `artifact:${otherArtifact.id}`,
              label: 'other-conv.txt',
              target: `artifact:${otherArtifact.id}`,
            },
          ],
        }),
      (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404,
    )

    // 5. 停用 builtin:mentions 后，动作/completer/resolver 立即失效，绝不静默回退
    await kernel.plugins!.disable('builtin:mentions')
    assert.deepEqual(kernel.plugins!.listUi().filter((u) => u.pluginId === 'builtin:mentions'), [])
    assert.deepEqual(kernel.plugins!.listActions().filter((a) => a.pluginId === 'builtin:mentions'), [])
    const disabledArts = await env.callAction('list_artifacts', { input: { conversationId: env.rootId } })
    assert.ok(disabledArts.status === 404 || disabledArts.status === 409, `停用后调用应失败：${disabledArts.status} ${disabledArts.body}`)
    await assert.rejects(
      () =>
        kernel.conversations.submitInput(env.rootId, '停用后引用', {
          references: [textItem.reference],
        }),
      (err: unknown) => err instanceof HelmxError && err.code === 'reference_provider_unavailable' && err.status === 404,
    )
  } finally {
    await env.close()
  }
})

test('协作7: ContextResolver 产物读取硬上限——精确边界、登记尺寸异常膨胀、缺失错误区分与零越界读取', async () => {
  const env = await makeCollabHttpEnv()
  try {
    const kernel = env.app.kernel
    const exactLimitArtifact = await kernel.conversations.createArtifact(env.rootId, {
      name: 'exact-1mib.txt',
      mimeType: 'text/plain',
      bytes: Buffer.alloc(ARTIFACT_MAX_RESOLVE_READ_BYTES, 0x78),
    })
    const staleTextArtifact = await kernel.conversations.createArtifact(env.rootId, {
      name: 'stale-text.log',
      mimeType: 'text/plain',
      bytes: Buffer.from('small-registered', 'utf8'),
    })
    const staleOctetArtifact = await kernel.conversations.createArtifact(env.rootId, {
      name: 'stale-octet.bin',
      mimeType: 'application/octet-stream',
      bytes: Buffer.from('small-bin', 'utf8'),
    })
    const missingFileArtifact = await kernel.conversations.createArtifact(env.rootId, {
      name: 'vanished.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('will-vanish', 'utf8'),
    })
    const otherConvArtifact = await kernel.conversations.createArtifact(env.secondConvId, {
      name: 'other-secret.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('secret-in-other-conv', 'utf8'),
    })

    // 在磁盘上将已登记小尺寸产物膨胀至超过 1 MiB（SQLite 元数据仍为 16/9 字节），并删除 vanished.txt 磁盘文件
    const inflatedBytes = ARTIFACT_MAX_RESOLVE_READ_BYTES + 64
    writeFileSync(join(env.dataDir, staleTextArtifact.path), Buffer.alloc(inflatedBytes, 0x79))
    writeFileSync(join(env.dataDir, staleOctetArtifact.path), Buffer.alloc(inflatedBytes, 0x7a))
    rmSync(join(env.dataDir, missingFileArtifact.path))

    // 观察内核 ArtifactService.readBufferForMetadata：确认插件仅传 maxBytes=1 MiB，且绝不在跨会话或超限场景读取越界/超限载荷
    const observedReadCalls: Array<{ artifactId: string; maxBytes?: number; returnedBytes?: number }> = []
    const origReadBufferForMetadata = kernel.artifacts.readBufferForMetadata.bind(kernel.artifacts)
    kernel.artifacts.readBufferForMetadata = async (metadata, options) => {
      const entry: { artifactId: string; maxBytes?: number; returnedBytes?: number } = {
        artifactId: metadata.id,
        ...(options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
      }
      observedReadCalls.push(entry)
      const bytes = await origReadBufferForMetadata(metadata, options)
      entry.returnedBytes = bytes.byteLength
      return bytes
    }

    // 1. 精确 1 MiB 边界正常内联读取，且仅读取受限 1 MiB；膨胀的文本与 octet-stream 经同一服务端硬上限降级为准确超限摘要
    env.faux.setResponses([
      env.scriptedStep(() => fauxAssistantMessage('已收到边界与膨胀产物引用')),
    ])
    await kernel.conversations.submitInput(env.rootId, '核对边界与膨胀产物', {
      references: [
        {
          provider: 'builtin:mentions',
          id: `artifact:${exactLimitArtifact.id}`,
          label: exactLimitArtifact.name,
          target: `artifact:${exactLimitArtifact.id}`,
        },
        {
          provider: 'builtin:mentions',
          id: `artifact:${staleTextArtifact.id}`,
          label: staleTextArtifact.name,
          target: `artifact:${staleTextArtifact.id}`,
        },
        {
          provider: 'builtin:mentions',
          id: `artifact:${staleOctetArtifact.id}`,
          label: staleOctetArtifact.name,
          target: `artifact:${staleOctetArtifact.id}`,
        },
      ],
    })
    await kernel.conversations.waitForIdle(env.rootId)

    const userPrompt = env.requests[env.requests.length - 1]!.userTexts.at(-1) ?? ''
    assert.ok(userPrompt.includes('xxxxxxxx'), '精确 1 MiB 文本应正常读取并内联')
    assert.ok(
      userPrompt.includes(`Truncated from ${ARTIFACT_MAX_RESOLVE_READ_BYTES} bytes`),
      '精确 1 MiB 文本应按 24 KiB 单引用预算安全截断并附 readMoreHint',
    )
    assert.ok(userPrompt.includes(`read_artifact({ id: "${exactLimitArtifact.id}"`))
    assert.ok(userPrompt.includes('Oversized Text Artifact: stale-text.log'))
    assert.ok(userPrompt.includes(`${inflatedBytes} bytes`))
    assert.ok(userPrompt.includes(`read_artifact({ id: "${staleTextArtifact.id}"`))
    assert.ok(userPrompt.includes('Oversized Artifact: stale-octet.bin'))
    assert.ok(userPrompt.includes(`helmx artifacts get ${staleOctetArtifact.id}`))

    const exactCall = observedReadCalls.find((c) => c.artifactId === exactLimitArtifact.id)
    assert.equal(exactCall?.maxBytes, ARTIFACT_MAX_RESOLVE_READ_BYTES)
    assert.equal(exactCall?.returnedBytes, ARTIFACT_MAX_RESOLVE_READ_BYTES)
    const staleTextCall = observedReadCalls.find((c) => c.artifactId === staleTextArtifact.id)
    assert.equal(staleTextCall?.maxBytes, ARTIFACT_MAX_RESOLVE_READ_BYTES)
    assert.equal(staleTextCall?.returnedBytes, undefined, '超限读取应在服务端抛 413 而非返回载荷')

    // 2. 磁盘文件缺失等 I/O 异常必须明确报错（404 artifact_file_missing），不得伪装成超限摘要
    await assert.rejects(
      () =>
        kernel.conversations.submitInput(env.rootId, '缺失产物文件', {
          references: [
            {
              provider: 'builtin:mentions',
              id: `artifact:${missingFileArtifact.id}`,
              label: missingFileArtifact.name,
              target: `artifact:${missingFileArtifact.id}`,
            },
          ],
        }),
      (err: unknown) => err instanceof HelmxError && err.code === 'artifact_file_missing' && err.status === 404,
    )

    // 3. 跨无关会话引用统一返回 404 not_found，且绝不触发 readBufferForMetadata 读取越界数据
    const readCountBeforeCross = observedReadCalls.length
    await assert.rejects(
      () =>
        kernel.conversations.submitInput(env.rootId, '越界产物', {
          references: [
            {
              provider: 'builtin:mentions',
              id: `artifact:${otherConvArtifact.id}`,
              label: otherConvArtifact.name,
              target: `artifact:${otherConvArtifact.id}`,
            },
          ],
        }),
      (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404,
    )
    assert.equal(observedReadCalls.length, readCountBeforeCross, '跨会话拒绝前不得触发底层文件读取')
  } finally {
    await env.close()
  }
})

test('协作9: 角色 ContextReference 真链路注入——提交 profile:<id> 注入显式角色委派块，缺失角色报 404，停用插件报 404', async () => {
  const env = await makeCollabEnv()
  try {
    const kernel = env.app.kernel
    env.faux.setResponses([env.scriptedStep(() => fauxAssistantMessage('已按显式点名处理'))])

    await kernel.conversations.submitInput(env.rootId, '帮我审查当前分支的并发安全边界', {
      references: [
        {
          provider: 'builtin:mentions',
          id: 'profile:reviewer',
          label: '@reviewer · 代码审查员',
          icon: 'bot',
          target: 'agent:reviewer',
        },
      ],
    })
    await kernel.conversations.waitForIdle(env.rootId)

    const userPrompt = env.requests[env.requests.length - 1]!.userTexts.at(-1) ?? ''
    assert.ok(userPrompt.includes('<referenced_context>'))
    assert.ok(userPrompt.includes('provider="builtin:mentions" id="profile:reviewer"'))
    assert.ok(userPrompt.includes('Explicitly Mentioned Role: @reviewer'))
    assert.ok(userPrompt.includes('agentType="reviewer"'))
    assert.ok(userPrompt.includes('帮我审查当前分支的并发安全边界'))

    await assert.rejects(
      () =>
        kernel.conversations.submitInput(env.rootId, '点名不存在角色', {
          references: [
            {
              provider: 'builtin:mentions',
              id: 'profile:nonexistent-role',
              label: '@nonexistent-role',
              icon: 'bot',
              target: 'agent:nonexistent-role',
            },
          ],
        }),
      (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404,
    )

    await kernel.plugins!.disable('builtin:mentions')
    await assert.rejects(
      () =>
        kernel.conversations.submitInput(env.rootId, '停用插件后提交角色引用', {
          references: [
            {
              provider: 'builtin:mentions',
              id: 'profile:reviewer',
              label: '@reviewer · 代码审查员',
              icon: 'bot',
              target: 'agent:reviewer',
            },
          ],
        }),
      (err: unknown) => err instanceof HelmxError && err.code === 'reference_provider_unavailable' && err.status === 404,
    )
  } finally {
    await env.close()
  }
})
