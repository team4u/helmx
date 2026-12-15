/** builtin:json-render: declarative safe JSON card rendering for chat ```ui blocks + generative-ui skill + validate_spec action. */
import { HelmxError, s, type Infer, type JsonSchema, type PluginDefinition } from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import {
  SPEC_ACTION_TYPES,
  SPEC_COMPONENT_NAMES,
  SPEC_LIMITS,
  VALIDATE_SPEC_MAX_INPUT_BYTES,
  validateSpec,
  type SpecIssue,
} from './json-render/spec-contract.js'
import { injectContractReference } from './json-render/skill-contract-gen.js'

const JSON_RENDER_PLUGIN_ID = 'builtin:json-render'
export const JSON_RENDER_VALIDATE_ACTION_ID = 'validate_spec' as const
/** 右侧工作台「固定卡片」面板（@workspace 实现 client/workspace/workbench.tsx）。 */
export const JSON_RENDER_WORKBENCH_PANEL = Object.freeze({
  id: 'pinned-cards',
  label: { en: 'JSON Cards', 'zh-CN': 'JSON 卡片' } as const,
  icon: 'layout',
  order: 18,
  client: { module: 'workspace/workbench.tsx', export: 'JsonRenderWorkbenchPanel' } as const,
})

export const JSON_RENDER_VALIDATE_INPUT_SCHEMA = s.object({
  /** Parsed Spec object (tree shorthand or flat form). CLI: `--spec-file <path>` reads a JSON file into this field. */
  spec: s.optional(s.anyObject({ description: 'Spec object to validate (tree shorthand or flat form)' })),
  /** Raw Spec JSON text; parse errors are reported as issues. CLI positional accepts inline JSON or a file path. */
  specJson: s.optional(s.string({ maxLength: VALIDATE_SPEC_MAX_INPUT_BYTES, description: 'Raw JSON Spec text (inline or a file path via positional); parse errors are reported as issues' })),
  /** Check `helmx:action` references against the live action catalog (default true). */
  checkActions: s.optional(s.boolean({ description: 'Verify helmx:action pluginId:actionId references against the live action catalog (default true)' })),
})

export type JsonRenderValidateInput = Infer<typeof JSON_RENDER_VALIDATE_INPUT_SCHEMA>

const ISSUE_SCHEMA = s.object({
  path: s.string({ description: 'JSON Path of the issue (RFC 6901 style)' }),
  code: s.string({ description: 'Machine-readable issue code' }),
  message: s.string({ description: 'Human-readable diagnostic (English)' }),
  severity: s.enum(['error', 'warning'] as const),
})

export const JSON_RENDER_VALIDATE_OUTPUT_SCHEMA = s.object({
  ok: s.boolean({ description: 'True when the Spec has no error-level issues' }),
  issues: s.array(ISSUE_SCHEMA, { description: 'Diagnostics ordered by traversal; invalid subtrees degrade locally while valid siblings are kept' }),
  stats: s.object({
    nodes: s.integer({ minimum: 0, description: 'Normalized node count (Tabs subtrees included)' }),
    depth: s.integer({ minimum: 0, description: 'Maximum nesting depth reached' }),
    components: s.array(s.string(), { description: 'Component names used by the Spec' }),
  }),
  limits: s.record(s.number(), { description: 'Resource budgets applied during validation' }),
  components: s.array(s.string(), { description: 'Registered component names' }),
  actionTypes: s.array(s.string(), { description: 'Registered action directive types' }),
})

export type JsonRenderValidateOutput = Infer<typeof JSON_RENDER_VALIDATE_OUTPUT_SCHEMA>

export interface ValidateSpecEnvironment {
  /** Live `pluginId:actionId` catalog; unset skips reference diagnosis. */
  knownActions?: ReadonlySet<string>
  /** Actions a card must never invoke (internal visibility); hit => `dangerous_input`. */
  forbiddenActions?: ReadonlySet<string>
  /** Live `ActionManifest.readOnly` by `pluginId:actionId` (delegates already resolved by `listActions()`); only feeds root `refresh` pre-feedback. */
  actionReadOnly?: ReadonlyMap<string, boolean>
}

/**
 * Validation core shared by the plugin action (HTTP / CLI / run_action / Web workbench). Pure, no React.
 * Accepts exactly one of `spec` (object) or `specJson` (raw text); raw parse failures become a `spec_not_object` issue.
 */
export function runValidateSpec(input: JsonRenderValidateInput, env: ValidateSpecEnvironment = {}): JsonRenderValidateOutput {
  const hasInline = input.spec !== undefined
  const raw = input.specJson
  const hasRaw = raw !== undefined && raw.trim() !== ''
  if (!hasInline && !hasRaw) {
    throw new HelmxError('validation_error', 'validate_spec requires either spec (object) or specJson (raw JSON text)', 400)
  }
  if (hasInline && hasRaw) {
    throw new HelmxError('validation_error', 'validate_spec accepts only one of spec or specJson', 400)
  }

  let spec: unknown = input.spec
  let issues: SpecIssue[] | undefined
  if (hasRaw && raw !== undefined) {
    if (raw.length > VALIDATE_SPEC_MAX_INPUT_BYTES) {
      issues = [{ path: '', code: 'spec_too_large', message: `Spec text is ${raw.length} characters (max ${VALIDATE_SPEC_MAX_INPUT_BYTES})`, severity: 'error' }]
    } else {
      try {
        spec = JSON.parse(raw)
      } catch (err) {
        issues = [{ path: '', code: 'spec_not_object', message: `Spec text is not valid JSON: ${err instanceof Error ? err.message : String(err)}`, severity: 'error' }]
      }
    }
  }

  // checkActions:false → 纯结构检查：不查动作目录（存在性 / internal / readOnly 均跳过），服务端运行时仍是权威。
  const checkActions = input.checkActions !== false
  const res = issues === undefined
    ? validateSpec(spec, {
      knownActions: checkActions ? env.knownActions : undefined,
      forbiddenActions: checkActions ? env.forbiddenActions : undefined,
      actionReadOnly: checkActions ? env.actionReadOnly : undefined,
    })
    : { ok: false, issues, stats: { nodes: 0, depth: 0, components: [] } }
  return {
    ok: res.ok,
    issues: res.issues,
    stats: res.stats,
    limits: SPEC_LIMITS as unknown as Record<string, number>,
    components: [...SPEC_COMPONENT_NAMES],
    actionTypes: [...SPEC_ACTION_TYPES],
  }
}

export function createJsonRenderPlugin(): PluginDefinition {
  return {
    id: JSON_RENDER_PLUGIN_ID,
    name: { en: 'JSON Card Rendering', 'zh-CN': 'JSON 卡片渲染' },
    description: {
      en: 'Chat ```ui code-block rendering: turns model-emitted safe JSON specs into interactive cards (form/list/chart primitives), validates specs via validate_spec, and maintains the generative-ui skill with the plugin lifecycle.',
      'zh-CN': '聊天 ```ui 代码块渲染：把模型输出的安全 JSON Spec 渲染为交互卡片（表单/列表/图表原语），经 validate_spec 校验 Spec，并随插件启停维护 generative-ui 技能。',
    },
    icon: 'layout',
    version: '0.2.0',
    ...resolvePluginClientAssets(JSON_RENDER_PLUGIN_ID, 'json-render', 'json_render_client_missing'),
    definePlugin(ctx) {
      ctx.ui.markdownCodeBlock({
        id: 'json-cards',
        languages: ['ui', 'json-render'],
        client: { module: 'index.tsx', export: 'JsonRenderCodeBlock' },
      })
      ctx.ui.workbenchPanel({ ...JSON_RENDER_WORKBENCH_PANEL })
      ctx.service({
        id: 'generative-ui-skill',
        async start() {
          const asset = loadManagedSkillAsset({
            pluginId: JSON_RENDER_PLUGIN_ID,
            skillId: 'generative-ui',
            relativeDir: 'json-render/skill',
            missingErrorCode: 'json_render_skill_missing',
            // 新旧同源：components/state-and-actions/examples 为主契约；primitives/actions 保留为索引，避免改坏既有调用者（#19）。
            references: ['components.md', 'state-and-actions.md', 'examples.md', 'primitives.md', 'actions.md'],
          })
          if (asset.references?.['components.md'] !== undefined) {
            asset.references['components.md'] = injectContractReference(asset.references['components.md'])
          }
          await ctx.host.skills.ensureSkill(asset)
        },
        async stop() {},
      })
      ctx.action<JsonRenderValidateInput, JsonRenderValidateOutput>({
        id: JSON_RENDER_VALIDATE_ACTION_ID,
        description: 'Validate a JSON Render card spec (tree shorthand or flat form) against the shared component/action contract and resource budgets; reports path-level diagnostics without rendering',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        cli: {
          command: ['json-render', 'validate'],
          positional: [{ field: 'specJson', required: false }],
          jsonFileFields: ['spec'],
          description: 'Validate a ui card spec: pass raw JSON inline, a file path, or --spec-file <path>',
        },
        inputSchema: JSON_RENDER_VALIDATE_INPUT_SCHEMA as JsonSchema,
        outputSchema: JSON_RENDER_VALIDATE_OUTPUT_SCHEMA as JsonSchema,
        handler: (input) => {
          const knownActions = new Set<string>()
          const forbiddenActions = new Set<string>()
          // 真实宿主目录（listActions 已解析 delegate，读到的是最终执行目标的 readOnly/idempotent 语义）。
          const actionReadOnly = new Map<string, boolean>()
          for (const manifest of ctx.host.listActions()) {
            const qualified = `${manifest.pluginId}:${manifest.id}`
            if (manifest.visibility === 'internal') forbiddenActions.add(qualified)
            else knownActions.add(qualified)
            actionReadOnly.set(qualified, manifest.readOnly === true)
          }
          return runValidateSpec(input, { knownActions, forbiddenActions, actionReadOnly })
        },
      })
    },
  }
}
