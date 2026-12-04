/**
 * Kernel-owned `nodes` managed skill (`managedByPlugin: core:nodes`).
 *
 * Lives under the `core:nodes` kernel domain so remote compute node inspection,
 * enrollment, upgrades, one-shot foreground forwarding, and cross-node execution
 * guidance stays aligned with core operations.
 */
import type { SkillBundleAsset } from '@helmx/protocol'
import { renderSkillTemplate } from './template.js'

export const NODES_SKILL_ID = 'nodes'
export const NODES_SKILL_OWNER = 'core:nodes'

const NODES_SKILL_TEMPLATE = `---
name: {{SKILL_ID}}
description: Use when inspecting remote compute nodes, checking or running node upgrades, enrolling or removing nodes, managing one-shot foreground node forwards, or running cross-node env exec via core:nodes.* actions and CLI.
managedByPlugin: {{MANAGED_BY}}
---

# Compute Nodes & Cross-Node Execution

Use this skill whenever inspecting registered compute nodes (\`local\` or remote \`@helmx/node\` daemons), enrolling a new node, checking or applying node upgrades, troubleshooting node connectivity, running one-shot foreground TCP forwards, or executing commands across nodes.

## Golden Rule: Action-First Inside Agent Turns

Inside Agent turns, ALWAYS call \`core:nodes.*\` via \`run_action({ actionId: "core:nodes.<id>", input })\` instead of shelling out to \`helmx nodes ...\` in \`bash\`:
- Inspect exact schemas read-only via \`run_action({ actionId: "core:nodes.<id>", describe: true })\`.
- Reserve \`bash\` strictly for CLI-only node operations without an action: \`helmx nodes issue\`, \`helmx nodes forward\`, and \`helmx env exec\`.
- **Honest failure (never fall back to \`local\`)**: if a target node is offline (\`409 node_offline\`) or draining (\`node_draining\`), report the failure and diagnostics directly instead of substituting the Hub host.

## Read-Only Node Actions (\`core:nodes.*\`)

- \`core:nodes.list\` (\`{}\`) — list all registered compute nodes with online status, platform, version, auto-upgrade state, and health metrics.
- \`core:nodes.endpoints\` (\`{}\`) — inspect Hub listen summary and reachable enrollment URLs for joining new nodes.
- \`core:nodes.dirs\` (\`{ id, path?, includeFiles? }\`) — list immediate subdirectories (and optionally regular files) of a directory on an online compute node (defaults to node home directory; enforces \`Profile.restrictToCwd\` when enabled).
- \`core:nodes.upgrade_check\` (\`{ id?, registryUrl? }\`) — check available \`@helmx/node\` updates for a remote node (omitting \`id\` defaults to the current conversation's bound node).
- \`core:nodes.forwards\` (\`{}\`) — list active one-shot foreground TCP port-forwarding sessions.
- \`core:nodes.forward_inspect\` (\`{ id }\`) — inspect one active foreground TCP port-forwarding session by \`forwardId\`.

## Mutating Node Actions (\`core:nodes.*\`)

- \`core:nodes.upgrade\` (\`{ id, targetVersion?, registryUrl? }\`) — execute a self-upgrade on an online registered remote node.
- \`core:nodes.auto_upgrade_retry\` (\`{ id }\`) — immediately retry Hub-managed automatic version-follow upgrade for an eligible online remote node (ignores cooldown).
- \`core:nodes.remove\` (\`{ id }\`) — remove a registered remote BYOM node and disconnect it immediately.
- \`core:nodes.forward_stop\` (\`{ id }\`) — stop an active one-shot foreground TCP port-forwarding session (closes Hub listener and node tunnels).

## CLI-Only Operations & Enrollment Runbook

1. **Enroll a remote machine (security red line — \`nodes.issue\` has \`action: false\`)**:
   - Inspect reachable URLs via \`core:nodes.endpoints\`, then issue a one-time join token from a terminal or explicit CLI step:
     \`helmx nodes issue <nodeId> [--hub <url>]\` (plaintext \`<nodeId>:<secret>\` is returned once; omit \`--hub\` for Hub auto-selection).
   - On the target machine: install \`npm install -g @helmx/node\`, then prefer the persistent OS service \`helmx-node service install --hub <url> --token <nodeId>:<secret>\` (pre-verifies registration without storing plaintext tokens in service unit files and auto-enables Linux user \`linger\` when permitted) or run standalone \`helmx-node start -d --hub <url> --token <nodeId>:<secret>\`.
2. **One-shot foreground TCP forward vs persistent rules**:
   - Ephemeral terminal forward (closes on Ctrl-C): \`helmx nodes forward [<nodeId> | --current] <[listenHost:]listenPort> <[targetHost:]targetPort>\` (bare \`listenPort\` binds \`127.0.0.1\` on the Hub host).
   - For **durable** Hub-managed port forwarding rules that survive Hub restarts, check \`<available_skills>\` for an installed persistent port forwarding skill instead of leaving foreground processes running. Both share the Hub host's listen ports and must not collide.
3. **Direct cross-node command execution & directory browsing**:
   - \`helmx env exec [--node <id>] [--cwd <dir>] [--timeout <ms>] [--stream] [--current] -- <command...>\` executes directly on the target node (timeout is in milliseconds).
   - \`helmx nodes dirs <nodeId> [--path <dir>] [--include-files]\` lists immediate subdirectories (and optionally regular files) on the target node (equivalent to \`core:nodes.dirs\`).
`

const nodesSkillVars: Record<string, string> = {
  SKILL_ID: NODES_SKILL_ID,
  MANAGED_BY: NODES_SKILL_OWNER,
}

export const NODES_SKILL_MD: string = renderSkillTemplate(
  NODES_SKILL_TEMPLATE,
  nodesSkillVars,
)

export const NODES_SKILL_ASSET: SkillBundleAsset = {
  id: NODES_SKILL_ID,
  skillMd: NODES_SKILL_MD,
  references: {},
}
