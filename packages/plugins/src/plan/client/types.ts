/**
 * Client-local constants & contract types for builtin:plan.
 * 类型以 `../contracts.js` 为唯一事实来源（仅 `import type`，编译期擦除，不会把服务端运行时代码拉进浏览器 bundle）；
 * 常量是运行时值，受 clientRoot 包含性约束必须留在 client 目录内（禁止从 client 外做运行时导入）。
 */
import type {
  PlanApprovedInfo,
  PlanBadgeEntry,
  PlanBadgesDoc,
  PlanDraftSummary,
  PlanHandoffDraft,
  PlanHandoffKind,
  PlanHandoffResult,
  PlanHandoffSource,
  PlanMode,
  PlanProposeOutcome,
  PlanSessionView,
  PlanToolPresentationMeta,
} from '../contracts.js'

export type {
  PlanApprovedInfo,
  PlanBadgeEntry,
  PlanBadgesDoc,
  PlanDraftSummary,
  PlanHandoffDraft,
  PlanHandoffKind,
  PlanHandoffResult,
  PlanHandoffSource,
  PlanMode,
  PlanProposeOutcome,
  PlanSessionView,
  PlanToolPresentationMeta,
}

export const PLAN_PLUGIN_ID = 'builtin:plan' as const
export const PLAN_SESSION_DOC = 'plan' as const
export const PLAN_BADGES_DOC = 'plan-badges' as const
export const PLAN_PANEL_ID = 'plan' as const
export const PLAN_COMMAND_ID = 'toggle-plan' as const
export const PLAN_COMMAND_SLASH = 'plan' as const
export const PLAN_ACTION_HANDOFF = 'handoff' as const
export const PLAN_ACTION_HANDOFF_DRAFT = 'handoff_draft' as const
export const PLAN_HANDOFF_COMMAND_ID = 'handoff' as const
export const PLAN_HANDOFF_COMMAND_SLASH = 'handoff' as const
export const PLAN_TOOL_SAVE = 'plan_save' as const
export const PLAN_TOOL_PROPOSE = 'plan_propose' as const
/** 与 contracts 同值的客户端镜像：标题长度（`PLAN_TITLE_MAX_CHARS`）与已确认开场消息的 UTF-8 字节上限（`PLAN_HANDOFF_MAX_BYTES`，handoff_draft 输出与 handoff draft 入参共用）。 */
export const PLAN_HANDOFF_TITLE_MAX_CHARS = 120
export const PLAN_HANDOFF_DRAFT_MAX_BYTES = 131_072
