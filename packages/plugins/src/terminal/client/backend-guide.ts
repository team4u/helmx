/**
 * Backend status/badge formatters, blocked-node install guide builder, and cross-OS
 * workspace path display helpers for the `builtin:terminal` browser client.
 *
 * Pure TypeScript module (no React components; Fast Refresh safe). Only type-level
 * imports cross out of `client/` so the plugin client bundler keeps all runtime code
 * inside `clientRoot`.
 */
import { resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'
import type { Profile } from '@helmx/protocol/browser'
import type { NodeTmuxCapabilities } from '../contracts.js'

// ---------------------------------------------------------------------------
// Cross-OS workspace path helpers (mirror `presets.ts` `normalizeWorkspaceCwd` /
// `extractTerminalFolderName` so browser chips and titles agree with the server)
// ---------------------------------------------------------------------------

const WINDOWS_DRIVE_ONLY_RE = /^[a-zA-Z]:$/
const WINDOWS_DRIVE_ROOT_RE = /^[a-zA-Z]:\\$/
/** `\\server\share[\...]`: exactly two leading separators, non-empty server and share. */
const WINDOWS_UNC_ABSOLUTE_RE = /^\\\\[^\\/?#]+\\[^\\/?#]+(?:\\|$)/
const WINDOWS_UNC_SHARE_ROOT_RE = /^\\\\[^\\/?#]+\\[^\\/?#]+\\$/

/** Only Windows drive (`C:\` / `C:/`) and UNC (`\\server\share`) shapes treat `\` as a separator. */
function hasWindowsPathShape(p: string): boolean {
  return p.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/.test(p)
}

function isWindowsRootPath(p: string): boolean {
  return p === '\\' || p === '\\\\' || WINDOWS_DRIVE_ROOT_RE.test(p) || WINDOWS_UNC_SHARE_ROOT_RE.test(p)
}

/**
 * Trim whitespace and strip redundant trailing separators while keeping every root intact
 * (`/`, `C:\`, `\\server\share\`). POSIX names keep a literal `\` (`proj\` is a sibling of `proj`);
 * Windows accepts `/` and `\` interchangeably.
 */
export function normalizeClientWorkspaceCwd(rawCwd: string): string {
  const trimmed = rawCwd.trim()
  const isWin = hasWindowsPathShape(trimmed)
  const isSep = isWin ? (ch: string): boolean => ch === '/' || ch === '\\' : (ch: string): boolean => ch === '/'
  // `C:\` and `\\server\share\` are complete roots: stripping their separator would turn them into
  // drive-relative / server-only fragments that no longer denote a directory.
  if (trimmed.length <= 1 || (isWin && isWindowsRootPath(trimmed)) || trimmed === '/') return trimmed
  let end = trimmed.length
  while (end > 1 && isSep(trimmed[end - 1]!)) end -= 1
  const stripped = trimmed.slice(0, end)
  if (end === trimmed.length) return stripped
  // Redundant trailing separators were removed: `C:\\\\` is still the drive root and
  // `\\\\srv\\share\\\\` still the share root (a bare `C:` without any separator stays drive-relative).
  // Both checks run on the original spelling (never on a `/` -> `\\` rewrite): a POSIX `//server/share/`
  // or a mixed-separator `\\srv/share/` is not a backslash UNC root, exactly like the server.
  if (WINDOWS_DRIVE_ONLY_RE.test(stripped)) return `${stripped}\\`
  // A UNC path whose body is exactly `server\share` (one separator after the leading `\\`) is the share root.
  if (WINDOWS_UNC_ABSOLUTE_RE.test(stripped) && stripped.slice(2).split('\\').length === 2) {
    return `${stripped}\\`
  }
  return stripped
}

export function extractClientFolderName(cwd: string): string {
  const normalized = normalizeClientWorkspaceCwd(cwd)
  const parts = normalized.split(hasWindowsPathShape(normalized) ? /[\\/]/ : '/').filter(Boolean)
  let leaf = parts.pop() ?? normalized
  // `C:\` splits to `['C:']`; restore the separator so the label shows a real root, not a drive-relative fragment.
  if (WINDOWS_DRIVE_ONLY_RE.test(leaf) && normalized.endsWith('\\')) leaf = `${leaf}\\`
  return leaf || normalized || '/'
}

export function extractClientParentAndFolder(cwd: string): string {
  const normalized = normalizeClientWorkspaceCwd(cwd)
  const isWin = hasWindowsPathShape(normalized)
  const sep = isWin ? '\\' : '/'
  const parts = normalized.split(isWin ? /[\\/]/ : '/').filter(Boolean)
  if (parts.length >= 2) {
    // `\\srv\share\sub` collapses to `share\sub` (the server is already in the `@ node` suffix).
    const parent = parts[parts.length - 2]!
    const folder = parts[parts.length - 1]!
    return `${parent}${sep}${folder}`
  }
  return parts.pop() || normalized || '/'
}

// ---------------------------------------------------------------------------
// Backend status, badge labels & Windows psmux install guide
// ---------------------------------------------------------------------------

export type ProbeCapabilitiesSummary = Pick<
  NodeTmuxCapabilities,
  'platform' | 'supported' | 'backend' | 'status' | 'available' | 'version' | 'arch'
  | 'buildCommit' | 'buildDate' | 'defaultShell' | 'managedBinDir' | 'installHint' | 'errorCode' | 'errorMessage'
>

const BACKEND_BADGE_COPY = {
  backendMissing: { en: 'not installed', 'zh-CN': '未安装' },
  backendIncompatible: { en: 'version not approved', 'zh-CN': '版本不符合要求' },
  backendProbeError: { en: 'probe failed', 'zh-CN': '探测失败' },
  tmuxReady: { en: 'tmux ready', 'zh-CN': 'tmux 就绪' },
  psmuxReady: { en: 'psmux ready', 'zh-CN': 'psmux 就绪' },
  platformUnsupported: { en: 'Platform unsupported', 'zh-CN': '平台不支持' },
} as const satisfies Record<string, LocalizedText>

export function formatTmuxVersionBadge(version: string): string {
  const trimmed = version.trim()
  return /^tmux\b/i.test(trimmed) ? trimmed : `tmux ${trimmed}`
}

/** `psmux -V` prints `psmux 3.4.0 (<commit> <date>)`; keep the version only for the backend badge. */
export function formatPsmuxVersionBadge(version: string): string {
  const trimmed = version.trim()
  return /^psmux\b/i.test(trimmed) ? trimmed : `psmux ${trimmed}`
}

/** Short build commit for the backend badge (`bfa1503`); blank when the build did not report one. */
export function formatBackendCommitLabel(buildCommit: string | undefined): string | undefined {
  const trimmed = buildCommit?.trim() ?? ''
  return /^[0-9a-fA-F]{7,40}$/.test(trimmed) ? trimmed.slice(0, 7) : trimmed !== '' ? trimmed : undefined
}

/** File name of the default shell (`pwsh.exe` / `powershell.exe` / `/bin/zsh`), tolerating both separators. */
export function formatDefaultShellLabel(defaultShell: string | undefined): string | undefined {
  const trimmed = defaultShell?.trim() ?? ''
  if (trimmed === '') return undefined
  const slashIdx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed
}

/** Upstream commit the managed Windows build is locked to (single source: `windows-probe.ts`). */
export const PSMUX_APPROVED_COMMIT = 'bfa1503cda5f10b87d168af7f51c2f7564447c07'
export const PSMUX_APPROVED_SHORT_COMMIT = PSMUX_APPROVED_COMMIT.slice(0, 7)
/**
 * Commit of the upstream `v3.4.0` release tag. It predates the approved commit and fails the whitelist
 * gate (control-mode hangs, plaintext debug logs); named in the install guide so the assistant never
 * installs the official v3.4.0 release assets by mistake.
 */
export const PSMUX_REJECTED_UPSTREAM_SHORT_COMMIT = '20aa1d7'
export const PSMUX_EXECUTABLE_NAME = 'psmux.exe'

/**
 * Recommended on-node install location, mirroring the server's `recommendedManagedPsmuxPath`:
 * `<managedBinDir>\psmux-<commit>-<arch>\psmux.exe`. The image name must stay `psmux.exe` — psmux
 * looks its server up by image name, so a renamed binary starts a server it can never find again.
 */
export function buildManagedPsmuxInstallPath(
  managedBinDir: string | undefined,
  arch: string | undefined,
): string {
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

function buildPsmuxInstallPrompt(
  nodeId: string,
  capabilities: InstallPromptProbe['capabilities'],
  reason: string,
  diag: string,
): string {
  const arch = capabilities.arch?.trim() || 'x64'
  const installPath = buildManagedPsmuxInstallPath(capabilities.managedBinDir, arch)
  return [
    `Install the approved psmux build for Helmx builtin:terminal on node "${nodeId}" (native Windows${capabilities.arch ? `, ${arch}` : ''}).`,
    `Current probe status: ${reason}${capabilities.version ? ` (detected "${capabilities.version.trim()}")` : ''}.`,
    ...(diag !== '' ? ['Probe diagnostics:', diag] : []),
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

function buildTmuxInstallPrompt(
  nodeId: string,
  capabilities: InstallPromptProbe['capabilities'],
  reason: string,
  diag: string,
): string {
  return [
    `Install tmux for Helmx builtin:terminal on node "${nodeId}" (POSIX).`,
    `Current probe status: ${reason}${capabilities.version ? ` (detected "${capabilities.version.trim()}")` : ''}.`,
    ...(diag !== '' ? ['Probe diagnostics:', diag] : []),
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

/**
 * Structured, locale-aware install guide for a blocked backend. One builder feeds both the
 * "Ask assistant to install" standby prompt and the "Copy install guide" clipboard payload so the
 * agent and the human always receive the same instructions. The prompt is deliberately written in
 * English regardless of locale: it is consumed by the assistant on the target node.
 */
export function buildBackendInstallPrompt(probe: InstallPromptProbe): string {
  const { nodeId, capabilities } = probe
  const reason = capabilities.status === 'incompatible' ? 'incompatible' : 'missing'
  const diag = [capabilities.errorMessage?.trim(), capabilities.installHint?.trim()]
    .filter((s): s is string => s !== undefined && s !== '')
    .map((s) => `  - ${s}`)
    .join('\n')
  return capabilities.backend === 'psmux'
    ? buildPsmuxInstallPrompt(nodeId, capabilities, reason, diag)
    : buildTmuxInstallPrompt(nodeId, capabilities, reason, diag)
}

/** Default standby profile for one-click assistant install requests (`assistant`, else the first profile). */
export function resolveDefaultProfileId(profiles: ReadonlyArray<Pick<Profile, 'id'>> | undefined): string {
  return profiles?.find((p) => p.id === 'assistant')?.id ?? profiles?.[0]?.id ?? 'assistant'
}

/**
 * Whether the create form should present Windows path conventions for the selected node: the host
 * node slice `platform` wins, the probe's platform is the fallback, and a `psmux` backend is always
 * native Windows (POSIX nodes never run psmux).
 */
export function resolveIsWindowsNode(
  nodePlatform: string | undefined,
  probe: { capabilities: ProbeCapabilitiesSummary } | null | undefined,
): boolean {
  const platform = nodePlatform?.trim() || probe?.capabilities.platform?.trim()
  if (platform !== undefined && platform !== '') return platform === 'win32'
  return probe?.capabilities.backend === 'psmux'
}

/**
 * The node cannot host terminals right now. Requires an explicit `ready` status in addition to
 * `supported` / `available`, so a probe whose status is missing, incompatible or merely unknown can
 * never unblock creation even if some other path set `available: true`.
 */
export function isProbeBlocked(probe: { capabilities: ProbeCapabilitiesSummary }): boolean {
  const caps = probe.capabilities
  return !caps.supported || caps.status !== 'ready' || !caps.available
}

/** `missing` / `incompatible` are installable by an assistant; probe `error` and unsupported platforms are not. */
export function isProbeInstallable(probe: { capabilities: ProbeCapabilitiesSummary }): boolean {
  return (
    probe.capabilities.supported &&
    (probe.capabilities.status === 'missing' || probe.capabilities.status === 'incompatible')
  )
}

/** Label of a backend badge: `tmux 3.5a` / `psmux 3.4.0`, or the localized ready / blocked state. */
export function resolveBackendBadgeLabel(
  probe: { capabilities: ProbeCapabilitiesSummary },
  locale: HelmxLocale,
): string {
  const caps = probe.capabilities
  const tr = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  // An unsupported platform is reported first, whatever a malformed payload may claim about status /
  // availability: never show a backend as ready on a node that cannot host terminals at all.
  if (!caps.supported) return tr(BACKEND_BADGE_COPY.platformUnsupported)
  if (caps.status === 'ready' && caps.available) {
    const version = caps.version?.trim()
    if (!version) return caps.backend === 'psmux' ? tr(BACKEND_BADGE_COPY.psmuxReady) : tr(BACKEND_BADGE_COPY.tmuxReady)
    return caps.backend === 'psmux' ? formatPsmuxVersionBadge(version) : formatTmuxVersionBadge(version)
  }
  if (caps.status === 'missing') return tr(BACKEND_BADGE_COPY.backendMissing)
  if (caps.status === 'incompatible') return tr(BACKEND_BADGE_COPY.backendIncompatible)
  return tr(BACKEND_BADGE_COPY.backendProbeError)
}
