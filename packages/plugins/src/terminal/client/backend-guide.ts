/**
 * Backend status/badge formatters, blocked-node install guide builder, and cross-OS
 * workspace path display helpers for the `builtin:terminal` browser client (pure TS).
 */
import { resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'
import type { Profile } from '@helmx/protocol/browser'
import type { NodeTmuxCapabilities } from '../contracts.js'

const WINDOWS_DRIVE_ONLY_RE = /^[a-zA-Z]:$/
const WINDOWS_DRIVE_ROOT_RE = /^[a-zA-Z]:\\$/
const WINDOWS_UNC_ABSOLUTE_RE = /^\\\\[^\\/?#]+\\[^\\/?#]+(?:\\|$)/
const WINDOWS_UNC_SHARE_ROOT_RE = /^\\\\[^\\/?#]+\\[^\\/?#]+\\$/

const hasWindowsPathShape = (p: string): boolean => p.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/.test(p)
const isWindowsRootPath = (p: string): boolean =>
  p === '\\' || p === '\\\\' || WINDOWS_DRIVE_ROOT_RE.test(p) || WINDOWS_UNC_SHARE_ROOT_RE.test(p)

/** Trim whitespace and strip redundant trailing separators while keeping roots (`/`, `C:\`, `\\srv\share\`) intact. */
export function normalizeClientWorkspaceCwd(rawCwd: string): string {
  const trimmed = rawCwd.trim()
  const isWin = hasWindowsPathShape(trimmed)
  if (trimmed.length <= 1 || (isWin && isWindowsRootPath(trimmed)) || trimmed === '/') return trimmed
  let end = trimmed.length
  while (end > 1 && (trimmed[end - 1] === '/' || (isWin && trimmed[end - 1] === '\\'))) end -= 1
  const stripped = trimmed.slice(0, end)
  if (end === trimmed.length) return stripped
  if (WINDOWS_DRIVE_ONLY_RE.test(stripped)) return `${stripped}\\`
  if (WINDOWS_UNC_ABSOLUTE_RE.test(stripped) && stripped.slice(2).split('\\').length === 2) return `${stripped}\\`
  return stripped
}

export function extractClientFolderName(cwd: string): string {
  const normalized = normalizeClientWorkspaceCwd(cwd)
  const parts = normalized.split(hasWindowsPathShape(normalized) ? /[\\/]/ : '/').filter(Boolean)
  let leaf = parts.pop() ?? normalized
  if (WINDOWS_DRIVE_ONLY_RE.test(leaf) && normalized.endsWith('\\')) leaf = `${leaf}\\`
  return leaf || normalized || '/'
}

export function extractClientParentAndFolder(cwd: string): string {
  const normalized = normalizeClientWorkspaceCwd(cwd)
  const isWin = hasWindowsPathShape(normalized)
  const parts = normalized.split(isWin ? /[\\/]/ : '/').filter(Boolean)
  if (parts.length >= 2) return `${parts[parts.length - 2]!}${isWin ? '\\' : '/'}${parts[parts.length - 1]!}`
  return parts.pop() || normalized || '/'
}

export type ProbeCapabilitiesSummary = Pick<
  NodeTmuxCapabilities,
  | 'platform'
  | 'supported'
  | 'backend'
  | 'status'
  | 'available'
  | 'version'
  | 'arch'
  | 'buildCommit'
  | 'buildDate'
  | 'defaultShell'
  | 'managedBinDir'
  | 'installHint'
  | 'errorCode'
  | 'errorMessage'
>

const BACKEND_BADGE_COPY = {
  backendMissing: { en: 'not installed', 'zh-CN': '未安装' },
  backendIncompatible: { en: 'version not approved', 'zh-CN': '版本不符合要求' },
  backendProbeError: { en: 'probe failed', 'zh-CN': '探测失败' },
  tmuxReady: { en: 'tmux ready', 'zh-CN': 'tmux 就绪' },
  psmuxReady: { en: 'psmux ready', 'zh-CN': 'psmux 就绪' },
  platformUnsupported: { en: 'Platform unsupported', 'zh-CN': '平台不支持' },
} as const satisfies Record<string, LocalizedText>

const formatVersionBadge = (prefix: 'tmux' | 'psmux', version: string): string => {
  const trimmed = version.trim()
  return new RegExp(`^${prefix}\\b`, 'i').test(trimmed) ? trimmed : `${prefix} ${trimmed}`
}

export const formatTmuxVersionBadge = (version: string): string => formatVersionBadge('tmux', version)
export const formatPsmuxVersionBadge = (version: string): string => formatVersionBadge('psmux', version)

export function formatBackendCommitLabel(buildCommit: string | undefined): string | undefined {
  const trimmed = buildCommit?.trim() ?? ''
  return /^[0-9a-fA-F]{7,40}$/.test(trimmed) ? trimmed.slice(0, 7) : trimmed !== '' ? trimmed : undefined
}

export function formatDefaultShellLabel(defaultShell: string | undefined): string | undefined {
  const trimmed = defaultShell?.trim() ?? ''
  if (trimmed === '') return undefined
  const slashIdx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed
}

/** Upstream commit the managed Windows build is locked to (single source: `windows-probe.ts`). */
export const PSMUX_APPROVED_COMMIT = 'bfa1503cda5f10b87d168af7f51c2f7564447c07'
export const PSMUX_APPROVED_SHORT_COMMIT = PSMUX_APPROVED_COMMIT.slice(0, 7)
export const PSMUX_REJECTED_UPSTREAM_SHORT_COMMIT = '20aa1d7'
export const PSMUX_EXECUTABLE_NAME = 'psmux.exe'

export function buildManagedPsmuxInstallPath(managedBinDir: string | undefined, arch: string | undefined): string {
  const root = managedBinDir?.trim() || '<nodeDataDir>\\terminal\\bin'
  return `${root}\\psmux-${PSMUX_APPROVED_SHORT_COMMIT}-${arch?.trim() || 'x64'}\\${PSMUX_EXECUTABLE_NAME}`
}

type InstallPromptProbe = {
  nodeId: string
  capabilities: Pick<
    ProbeCapabilitiesSummary,
    'backend' | 'status' | 'version' | 'arch' | 'buildCommit' | 'errorMessage' | 'installHint' | 'managedBinDir'
  >
}

export function buildBackendInstallPrompt(probe: InstallPromptProbe): string {
  const { nodeId, capabilities: c } = probe
  const reason = c.status === 'incompatible' ? 'incompatible' : 'missing'
  const diag = [c.errorMessage?.trim(), c.installHint?.trim()]
    .filter((s): s is string => Boolean(s))
    .map((s) => `  - ${s}`)
    .join('\n')
  const detected = c.version ? ` (detected "${c.version.trim()}")` : ''
  const diagLines = diag !== '' ? ['Probe diagnostics:', diag] : []

  if (c.backend === 'psmux') {
    const arch = c.arch?.trim() || 'x64'
    const installPath = buildManagedPsmuxInstallPath(c.managedBinDir, arch)
    return [
      `Install the approved psmux build for Helmx builtin:terminal on node "${nodeId}" (native Windows${c.arch ? `, ${arch}` : ''}).`,
      `Current probe status: ${reason}${detected}.`,
      ...diagLines,
      '',
      'Requirements:',
      `1. psmux >= 3.4.1, or 3.4.0 built from the approved upstream commit ${PSMUX_APPROVED_COMMIT} (the probe whitelist gate enforces this).`,
      '2. There is currently NO official download for this approved build and NO pinned SHA256 manifest: upstream only publishes',
      `   v3.4.0 (${PSMUX_REJECTED_UPSTREAM_SHORT_COMMIT}, rejected by the gate) and the Helmx-hosted release + checksum manifest is not published yet.`,
      '   So the only verifiable source today is building from the locked commit yourself.',
      '   Do NOT install the upstream v3.4.0 release assets, winget or scoop packages: they are the rejected build and stay "incompatible".',
      `3. Build from a clean clone and verify the checked-out commit before building (\`-V\` embeds the git HEAD; a dirty or shallow tree hides it):`,
      '   git clone https://github.com/psmux/psmux.git && cd psmux',
      `   git checkout ${PSMUX_APPROVED_COMMIT}`,
      `   git rev-parse HEAD   # must print exactly ${PSMUX_APPROVED_COMMIT}`,
      '   cargo install --path . --locked',
      '   or in one step (still from a fresh clone so HEAD is the locked commit):',
      `   cargo install --git https://github.com/psmux/psmux.git --rev ${PSMUX_APPROVED_COMMIT}`,
      '4. Place the resulting psmux.exe in the managed directory on the node (create it if missing):',
      `   ${installPath}`,
      `   The file name MUST stay "${PSMUX_EXECUTABLE_NAME}" — do not rename it (psmux finds its server by image name).`,
      `5. Record the file hash for the report (Get-FileHash -Algorithm SHA256 "${installPath}"); it is informational only because no pinned manifest exists yet.`,
      '   If a Helmx-hosted release with a published SHA256 manifest becomes available, verify the download against that published hash instead of building.',
      '6. Do not set HELMX_PSMUX_PATH unless you intentionally override the lookup; it is fail-closed and must point at a file named exactly psmux.exe.',
      `7. Verify on the node: \`${installPath}\` -V must print a version >= 3.4.1, or 3.4.0 with commit ${PSMUX_APPROVED_SHORT_COMMIT}.`,
      `8. Re-run the probe from the Hub: helmx terminal probe --node-id ${nodeId} --refresh`,
      'Report the psmux -V output, the SHA256 you recorded and the probe result when done.',
    ].join('\n')
  }

  return [
    `Install tmux for Helmx builtin:terminal on node "${nodeId}" (POSIX).`,
    `Current probe status: ${reason}${detected}.`,
    ...diagLines,
    '',
    'Requirements: tmux >= 3.0 on the node PATH.',
    'Install with the node package manager, for example:',
    '  - Debian / Ubuntu: sudo apt update && sudo apt install -y tmux',
    '  - Fedora / RHEL: sudo dnf install -y tmux',
    '  - macOS: brew install tmux',
    '  - Arch: sudo pacman -S --needed tmux',
    'Verify with: tmux -V',
    `Then re-run the probe from the Hub: helmx terminal probe --node-id ${nodeId} --refresh`,
    'Report the tmux -V output and the probe result when done.',
  ].join('\n')
}

export const resolveDefaultProfileId = (profiles: ReadonlyArray<Pick<Profile, 'id'>> | undefined): string =>
  profiles?.find((p) => p.id === 'assistant')?.id ?? profiles?.[0]?.id ?? 'assistant'

export function resolveIsWindowsNode(
  nodePlatform: string | undefined,
  probe: { capabilities: ProbeCapabilitiesSummary } | null | undefined,
): boolean {
  const platform = nodePlatform?.trim() || probe?.capabilities.platform?.trim()
  return platform ? platform === 'win32' : probe?.capabilities.backend === 'psmux'
}

export const isProbeBlocked = (probe: { capabilities: ProbeCapabilitiesSummary }): boolean =>
  !probe.capabilities.supported || probe.capabilities.status !== 'ready' || !probe.capabilities.available

export const isProbeInstallable = (probe: { capabilities: ProbeCapabilitiesSummary }): boolean =>
  probe.capabilities.supported &&
  (probe.capabilities.status === 'missing' || probe.capabilities.status === 'incompatible')

export function resolveBackendBadgeLabel(
  probe: { capabilities: ProbeCapabilitiesSummary },
  locale: HelmxLocale,
): string {
  const c = probe.capabilities
  const tr = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  if (!c.supported) return tr(BACKEND_BADGE_COPY.platformUnsupported)
  if (c.status === 'ready' && c.available) {
    const version = c.version?.trim()
    if (!version) return tr(c.backend === 'psmux' ? BACKEND_BADGE_COPY.psmuxReady : BACKEND_BADGE_COPY.tmuxReady)
    return formatVersionBadge(c.backend, version)
  }
  if (c.status === 'missing') return tr(BACKEND_BADGE_COPY.backendMissing)
  if (c.status === 'incompatible') return tr(BACKEND_BADGE_COPY.backendIncompatible)
  return tr(BACKEND_BADGE_COPY.backendProbeError)
}
