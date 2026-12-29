import { createMentionsPlugin } from '@helmx/plugins/mentions'
import { createWorkflowPlugin } from '@helmx/plugins/workflow'
import { createWorktreePlugin } from '@helmx/plugins/worktree'
import { createChangesPlugin } from '@helmx/plugins/changes'
import { createSwarmPlugin } from '@helmx/plugins/swarm'
import { createCollaborationPlugin } from '@helmx/plugins/collaboration'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID } from '@helmx/plugins/projects'
import { createMemoryPlugin } from '@helmx/plugins/memory'
import { createOpenUiPlugin } from '@helmx/plugins/openui'
import { createVisualPlugin } from '@helmx/plugins/visual'
import { createMermaidPlugin } from '@helmx/plugins/mermaid'
import { createTriggersPlugin } from '@helmx/plugins/triggers'
import { createPrivacyPlugin } from '@helmx/plugins/privacy'
import { createMagpiePlugin } from '@helmx/plugins/magpie'
import { createTokenSpeedPlugin } from '@helmx/plugins/token-speed'
import { createContextReceiptPlugin } from '@helmx/plugins/context-receipt'
import { createTiersPlugin } from '@helmx/plugins/tiers'
import { createTitlePlugin } from '@helmx/plugins/title'
import { createFollowUpPlugin } from '@helmx/plugins/follow-up'
import { createPlanPlugin } from '@helmx/plugins/plan'
import { createStepsPlugin } from '@helmx/plugins/steps'
import { createPortForwardPlugin } from '@helmx/plugins/port-forward'
import { createNotesPlugin } from '@helmx/plugins/notes'
import { createSkillKitsPlugin } from '@helmx/plugins/skill-kits'
import { createBtwPlugin } from '@helmx/plugins/btw'
import { createTerminalPlugin } from '@helmx/plugins/terminal'
import { createAcpPlugin } from '@helmx/plugins/acp'

export const REQUIRED_BUILTINS = new Map([[createProjectsPlugin, PROJECTS_PLUGIN_ID]])

export const BUILTIN_PLUGIN_FACTORIES = [
  createMentionsPlugin, createWorkflowPlugin, createWorktreePlugin, createChangesPlugin,
  createSwarmPlugin, createCollaborationPlugin, createProjectsPlugin, createMemoryPlugin, createOpenUiPlugin, createVisualPlugin, createMermaidPlugin,
  createTriggersPlugin, createMagpiePlugin, createPrivacyPlugin, createTokenSpeedPlugin, createContextReceiptPlugin,
  createTiersPlugin, createTitlePlugin, createFollowUpPlugin, createPlanPlugin, createStepsPlugin,
  createPortForwardPlugin, createNotesPlugin, createSkillKitsPlugin, createBtwPlugin,
  createTerminalPlugin, createAcpPlugin,
] as const
