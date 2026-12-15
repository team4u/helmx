/**
 * Cross-platform OS startup service management shared by `helmx-node` and the local Hub launcher:
 * macOS `launchd` / Linux `systemd --user` / Windows `schtasks`.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { atomicWriteFile } from './atomic-write.js';
import { execBounded } from './node-shell-config-io.js';
import { getEnvEntry } from './process-env.js';
import { skipLeadingUtf8Continuation } from './process-utils.js';

export interface OsServiceProfile {
  darwinLabel: string;
  linuxUnit: string;
  winTask: string;
  description: string;
  cliArgs: readonly string[];
  logPath: string;
}

export interface ServiceSpecOptions {
  platform?: NodeJS.Platform;
  nodePath?: string;
  envPath?: string;
  cliEntryPath: string;
  dataDir: string;
  profile: OsServiceProfile;
  serviceHome?: string;
}

export interface ServiceSpec {
  platform: NodeJS.Platform;
  nodePath: string;
  envPath?: string;
  configPath: string;
  targetPath: string;
  content: string;
  installCmd: string[];
  uninstallCmd: string[];
  statusCmd: string[];
}

export interface ServiceExec {
  run(command: string, args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean }>;
}

export const SERVICE_EXEC_TIMEOUT_MS = 30_000;
const SERVICE_EXEC_MAX_OUTPUT_CHARS = 65_536;
const SERVICE_EXEC_MAX_OUTPUT_BYTES = SERVICE_EXEC_MAX_OUTPUT_CHARS * 4;

const WINDOWS_CODEPAGE_ENCODINGS: Readonly<Record<number, string>> = {
  65001: 'utf-8', 936: 'gb18030', 54936: 'gb18030', 950: 'big5', 932: 'shift_jis', 949: 'euc-kr',
  1250: 'windows-1250', 1251: 'windows-1251', 1252: 'windows-1252', 1253: 'windows-1253',
  1254: 'windows-1254', 1255: 'windows-1255', 1256: 'windows-1256', 1257: 'windows-1257',
  1258: 'windows-1258', 874: 'windows-874', 866: 'ibm866',
};

const LOCALE_ENCODING_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^zh-(?:hant|tw|hk|mo)/, 'big5'],
  [/^zh/, 'gb18030'],
  [/^ja/, 'shift_jis'],
  [/^ko/, 'euc-kr'],
  [/^(?:ru|uk|be|bg|sr|mk)\b/, 'windows-1251'],
  [/^(?:pl|cs|sk|hu|ro|hr|sl)\b/, 'windows-1250'],
  [/^tr/, 'windows-1254'],
  [/^el/, 'windows-1253'],
  [/^(?:he|iw)/, 'windows-1255'],
  [/^(?:ar|fa|ur)\b/, 'windows-1256'],
  [/^vi/, 'windows-1258'],
  [/^th/, 'windows-874'],
  [/^(?:lt|lv|et)\b/, 'windows-1257'],
];

function resolveWindowsFallbackEncoding(locale: string | undefined, codePage: number | undefined): string {
  if (codePage !== undefined && WINDOWS_CODEPAGE_ENCODINGS[codePage] !== undefined) {
    return WINDOWS_CODEPAGE_ENCODINGS[codePage]!;
  }
  const normalized = (locale ?? '').trim().toLowerCase().replaceAll('_', '-');
  return LOCALE_ENCODING_RULES.find(([re]) => re.test(normalized))?.[1] ?? 'windows-1252';
}

export interface DecodeServiceOutputOptions {
  platform?: NodeJS.Platform;
  locale?: string;
  codePage?: number;
  truncated?: boolean;
}

/** Decode raw subprocess output bytes (strict UTF-8 first on Windows, falling back to codepage/locale). */
export function decodeServiceOutput(bytes: Uint8Array, options: DecodeServiceOutputOptions = {}): string {
  if (bytes.byteLength === 0) return '';
  if ((options.platform ?? process.platform) !== 'win32') return new TextDecoder('utf-8').decode(bytes);
  const utf8View = options.truncated === true ? skipLeadingUtf8Continuation(bytes) : bytes;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(utf8View);
  } catch {
    const locale = options.locale ?? Intl.DateTimeFormat().resolvedOptions().locale;
    return new TextDecoder(resolveWindowsFallbackEncoding(locale, options.codePage)).decode(bytes);
  }
}

/** Encode rendered service definition content (UTF-16 LE + BOM for Windows `schtasks /XML`). */
export function encodeServiceFileContent(platform: NodeJS.Platform, content: string): string | Uint8Array {
  return platform !== 'win32'
    ? content
    : Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(content, 'utf16le')]);
}

function decodeCapped(bytes: Buffer, truncated: boolean): string {
  if (bytes.byteLength === 0) return '';
  const decoded = decodeServiceOutput(bytes, { truncated });
  return decoded.length > SERVICE_EXEC_MAX_OUTPUT_CHARS
    ? decoded.slice(decoded.length - SERVICE_EXEC_MAX_OUTPUT_CHARS)
    : decoded;
}

/** Default `ServiceExec` using bounded async `spawn`, Windows codepage decoding, and a hard timeout. */
export const defaultServiceExec: ServiceExec = {
  async run(command, args) {
    const res = await execBounded(command, args, {
      timeoutMs: SERVICE_EXEC_TIMEOUT_MS,
      encoding: 'bytes',
      maxBytes: SERVICE_EXEC_MAX_OUTPUT_BYTES,
      unrefTimer: true,
    });
    const stdout = decodeCapped(res.stdoutBytes, res.stdoutTruncated);
    const stderr = decodeCapped(res.stderrBytes, res.stderrTruncated);
    const extraError = res.timedOut
      ? `command timed out (>${SERVICE_EXEC_TIMEOUT_MS}ms) and was killed: ${command}`
      : res.spawnError !== undefined
        ? `cannot execute ${command}: ${res.spawnError.message}`
        : undefined;
    return {
      code: res.timedOut ? null : res.code,
      stdout,
      stderr: extraError !== undefined ? `${stderr}${stderr !== '' ? '\n' : ''}${extraError}` : stderr,
      ...(res.timedOut ? { timedOut: true } : {}),
    };
  },
};

const XML_ESCAPE: Readonly<Record<string, string>> = { '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' };
const XML_UNESCAPE: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', apos: "'", quot: '"' };
const escapeXml = (s: string): string => s.replace(/[<>&'"]/g, (c) => XML_ESCAPE[c] ?? c);
const unescapeXml = (s: string): string => s.replace(/&(lt|gt|amp|apos|quot);/g, (m, n: string) => XML_UNESCAPE[n] ?? m);

function assertNoControlChars(value: string, label: string): void {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error(`${label} must not contain control characters`);
}

function quoteSystemdArg(arg: string): string {
  assertNoControlChars(arg, 'service argument');
  const literal = arg.replaceAll('%', '%%').replaceAll('$', () => '$$');
  return /^[A-Za-z0-9@:,.+/_=-]+$/.test(literal) && literal !== ''
    ? literal
    : `"${literal.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function formatSystemdEnvAssignment(key: string, value: string): string {
  assertNoControlChars(value, `service ${key}`);
  return `Environment="${key}=${value.replaceAll('%', '%%').replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function parseInstalledEnvPath(platform: NodeJS.Platform, content: string): string | undefined {
  if (platform === 'darwin') {
    const envDict = content.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/)?.[1];
    const raw = envDict?.match(/<key>PATH<\/key>\s*<string>([\s\S]*?)<\/string>/)?.[1];
    const value = raw !== undefined ? unescapeXml(raw) : '';
    return value !== '' ? value : undefined;
  }
  if (platform === 'linux') {
    const quoted = [...content.matchAll(/^Environment="PATH=((?:\\.|[^"\\\n\r])*)"[ \t\r]*$/gm)].at(-1);
    if (quoted !== undefined) {
      const value = quoted[1]!.replace(/\\([\\"])/g, '$1').replaceAll('%%', '%');
      return value !== '' ? value : undefined;
    }
    const unquoted = [...content.matchAll(/^Environment=PATH=(\S+)[ \t\r]*$/gm)].at(-1);
    if (unquoted !== undefined) {
      const value = unquoted[1]!.replaceAll('%%', '%');
      return value !== '' ? value : undefined;
    }
  }
  return undefined;
}

export interface ResolveStableNodePathOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  ephemeralRoots?: readonly string[];
}

function expandEphemeralRoots(options: ResolveStableNodePathOptions): string[] {
  const rawRoots = options.ephemeralRoots ?? [
    os.tmpdir(),
    options.env?.['TMPDIR'] ?? '',
    options.env?.['XDG_RUNTIME_DIR'] ?? '',
    '/tmp',
  ];
  const roots = new Set<string>();
  for (const raw of rawRoots) {
    if (!raw || !path.posix.isAbsolute(raw)) continue;
    const lexical = path.posix.resolve(raw);
    roots.add(lexical);
    try { roots.add(path.posix.resolve(fs.realpathSync.native(lexical))); } catch { /* ignore */ }
  }
  return [...roots];
}

/** Prefer a stable non-ephemeral `node` entrypoint on `PATH` resolving to the same binary as `execPath`. */
export function resolveStableNodePath(
  execPath: string,
  envPath: string | undefined,
  options: ResolveStableNodePathOptions = {},
): string {
  if ((options.platform ?? process.platform) === 'win32' || !envPath) return execPath;
  let canonicalExec: string;
  try {
    canonicalExec = fs.realpathSync.native(execPath);
  } catch {
    return execPath;
  }
  const ephemeralRoots = expandEphemeralRoots(options);
  for (const rawDir of envPath.split(':')) {
    if (!rawDir || !path.posix.isAbsolute(rawDir)) continue;
    const candidate = path.posix.resolve(rawDir, 'node');
    if (ephemeralRoots.some((r) => r === '/' || candidate === r || candidate.startsWith(`${r}/`))) continue;
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.realpathSync.native(candidate) === canonicalExec) return candidate;
    } catch { /* skip */ }
  }
  return execPath;
}

function quoteWindowsArg(arg: string): string {
  assertNoControlChars(arg, 'service argument');
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`;
}

/** Pure template renderer for macOS `launchd`, Linux `systemd --user`, and Windows `schtasks`. */
export function renderServiceSpec(options: ServiceSpecOptions): ServiceSpec {
  const platform = options.platform ?? process.platform;
  const nodePath = options.nodePath ?? process.execPath;
  const home = options.serviceHome ?? os.homedir();
  const { cliEntryPath, dataDir, profile } = options;
  const envPath = options.envPath !== undefined && options.envPath !== '' ? options.envPath : undefined;
  if (envPath !== undefined && platform !== 'win32') assertNoControlChars(envPath, 'service PATH');
  const join = platform === 'win32' ? path.win32.join : path.posix.join;

  if (platform === 'darwin') {
    const configPath = join(dataDir, 'service', `${profile.darwinLabel}.plist`);
    const targetPath = join(home, 'Library', 'LaunchAgents', `${profile.darwinLabel}.plist`);
    const programArgs = [nodePath, cliEntryPath, ...profile.cliArgs];
    const envBlock = envPath !== undefined
      ? `  <key>EnvironmentVariables</key>\n  <dict>\n    <key>PATH</key>\n    <string>${escapeXml(envPath)}</string>\n  </dict>\n`
      : '';
    const content = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>${profile.darwinLabel}</string>\n  <key>ProgramArguments</key>\n  <array>\n    ${programArgs.map((a) => `<string>${escapeXml(a)}</string>`).join('\n    ')}\n  </array>\n${envBlock}  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n  <key>StandardOutPath</key>\n  <string>${escapeXml(profile.logPath)}</string>\n  <key>StandardErrorPath</key>\n  <string>${escapeXml(profile.logPath)}</string>\n</dict>\n</plist>\n`;
    return {
      platform: 'darwin', nodePath, ...(envPath !== undefined ? { envPath } : {}), configPath, targetPath, content,
      installCmd: ['launchctl', 'load', '-w', targetPath],
      uninstallCmd: ['launchctl', 'unload', '-w', targetPath],
      statusCmd: ['launchctl', 'list', profile.darwinLabel],
    };
  }

  if (platform === 'win32') {
    const configPath = join(dataDir, 'service', `${profile.winTask}.xml`);
    const targetPath = join(home, `${profile.winTask}.xml`);
    const argumentsText = [cliEntryPath, ...profile.cliArgs].map(quoteWindowsArg).join(' ');
    const account = [process.env.USERDOMAIN, process.env.USERNAME ?? os.userInfo().username].filter(Boolean).join('\\');
    const content = [
      '<?xml version="1.0" encoding="UTF-16"?>',
      '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
      `  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${escapeXml(account)}</UserId></LogonTrigger></Triggers>`,
      `  <Principals><Principal id="Author"><UserId>${escapeXml(account)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
      '  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure></Settings>',
      `  <Actions Context="Author"><Exec><Command>${escapeXml(nodePath)}</Command><Arguments>${escapeXml(argumentsText)}</Arguments></Exec></Actions>`,
      '</Task>', '',
    ].join('\r\n');
    return {
      platform: 'win32', nodePath, configPath, targetPath, content,
      installCmd: ['schtasks', '/Create', '/F', '/TN', profile.winTask, '/XML', targetPath],
      uninstallCmd: ['schtasks', '/Delete', '/F', '/TN', profile.winTask],
      statusCmd: ['schtasks', '/Query', '/TN', profile.winTask, '/FO', 'CSV', '/NH'],
    };
  }

  if (platform === 'linux') {
    const configPath = join(dataDir, 'service', profile.linuxUnit);
    const targetPath = join(home, '.config', 'systemd', 'user', profile.linuxUnit);
    const execStart = [nodePath, cliEntryPath, ...profile.cliArgs].map(quoteSystemdArg).join(' ');
    const envLine = envPath !== undefined ? `${formatSystemdEnvAssignment('PATH', envPath)}\n` : '';
    const content = `[Unit]\nDescription=${profile.description}\nAfter=network.target\n\n[Service]\nType=simple\nExecStart=${execStart}\n${envLine}Restart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n`;
    return {
      platform: 'linux', nodePath, ...(envPath !== undefined ? { envPath } : {}), configPath, targetPath, content,
      installCmd: ['systemctl', '--user', 'enable', profile.linuxUnit],
      uninstallCmd: ['systemctl', '--user', 'disable', '--now', profile.linuxUnit],
      statusCmd: ['systemctl', '--user', 'is-active', profile.linuxUnit],
    };
  }

  throw new Error(`unsupported platform ${JSON.stringify(platform)}: OS service management only supports darwin, linux, and win32`);
}

export interface ServiceOperationOptions {
  platform?: NodeJS.Platform;
  nodePath?: string;
  envPath?: string;
  env?: NodeJS.ProcessEnv;
  beforeStart?: () => Promise<void>;
  afterStart?: (context: { exec: ServiceExec; desc: ServiceSpec; profile: OsServiceProfile; started: boolean }) => Promise<void>;
  ephemeralRoots?: readonly string[];
  execCommand?: ServiceExec;
  serviceHome?: string;
  lingerDir?: string;
  lingerUsername?: string;
}

export interface LinuxLingerCheck {
  enabled: boolean;
  username: string;
  warning?: string;
}

const LINUX_TRANSITIONAL_STATES = new Set(['activating', 'reloading', 'deactivating']);
const LINUX_ACTIVE_OR_TRANSITIONAL_STATES = new Set(['active', ...LINUX_TRANSITIONAL_STATES]);
const isSafeLingerUsername = (u: string): boolean => u !== '' && !u.startsWith('-') && !/[\s\x00-\x1f\x7f]/.test(u);
const lingerManualCommand = (u: string): string => (u === 'root' ? 'loginctl enable-linger root' : `sudo loginctl enable-linger ${u}`);

/** Check whether systemd user lingering is enabled on Linux (`/var/lib/systemd/linger/<user>`). */
export async function checkLinuxLinger(options?: {
  platform?: NodeJS.Platform;
  username?: string;
  lingerDir?: string;
}): Promise<LinuxLingerCheck | undefined> {
  if ((options?.platform ?? process.platform) !== 'linux') return undefined;
  let username = options?.username;
  if (!username) {
    try { username = os.userInfo().username; } catch { username = process.env['USER']; }
  }
  if (!username) return undefined;
  try {
    await fsp.stat(path.join(options?.lingerDir ?? '/var/lib/systemd/linger', username));
    return { enabled: true, username };
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        enabled: false,
        username,
        warning: `systemd user lingering is disabled for ${username}; service will stop on SSH logout and will not start at boot before login — run: ${lingerManualCommand(username)}`,
      };
    }
    return undefined;
  }
}

export interface LinuxUnitState {
  activeState: string;
  subState: string;
  result: string;
  execMainStatus?: number;
}

/** Query systemd user unit state fields via `systemctl --user show`. */
export async function readLinuxUnitState(exec: ServiceExec, linuxUnit: string): Promise<LinuxUnitState | null> {
  const res = await exec.run('systemctl', ['--user', 'show', linuxUnit, '--no-pager', '-p', 'ActiveState', '-p', 'SubState', '-p', 'Result', '-p', 'ExecMainStatus']);
  if (res.code !== 0 || res.timedOut === true) return null;
  const fields = new Map<string, string>();
  for (const line of res.stdout.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0) fields.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  const activeState = fields.get('ActiveState');
  if (!activeState) return null;
  const rawExec = fields.get('ExecMainStatus');
  const parsedExec = rawExec !== undefined && /^\d+$/.test(rawExec) ? Number(rawExec) : undefined;
  return {
    activeState,
    subState: fields.get('SubState') ?? '',
    result: fields.get('Result') ?? '',
    ...(parsedExec !== undefined && Number.isSafeInteger(parsedExec) ? { execMainStatus: parsedExec } : {}),
  };
}

export function isLinuxUnitCrashed(state: LinuxUnitState): boolean {
  return state.activeState === 'failed' || state.activeState === 'inactive' || (state.activeState === 'activating' && state.subState === 'auto-restart');
}

/** Collect recent Linux user-unit logs from `journalctl`, falling back to `systemctl status`. */
export async function readLinuxServiceLogs(exec: ServiceExec, linuxUnit: string, lines = 30): Promise<string> {
  const journal = await exec.run('journalctl', ['--user', '-u', linuxUnit, '-n', String(lines), '--no-pager']);
  if (journal.code === 0 && journal.timedOut !== true) {
    const trimmed = journal.stdout.trim();
    if (trimmed !== '' && !/^--\s*No entries\s*--$/i.test(trimmed)) return trimmed;
  }
  const status = await exec.run('systemctl', ['--user', 'status', linuxUnit, '--no-pager', '-l']);
  if (status.timedOut === true) return '';
  const combined = `${status.stdout}${status.stderr !== '' ? `\n${status.stderr}` : ''}`.trim();
  if (combined === '') return '';
  const allLines = combined.split(/\r?\n/);
  return allLines.slice(Math.max(0, allLines.length - lines)).join('\n');
}

export interface ServiceOperationResult {
  ok: boolean;
  platform: NodeJS.Platform;
  nodePath?: string;
  envPath?: string;
  configPath: string;
  targetPath?: string;
  content: string;
  installed: boolean;
  started?: boolean;
  startWarning?: string;
  lingerEnabled?: boolean;
  lingerAutoEnabled?: boolean;
  lingerWarning?: string;
  message: string;
}

type ExecResult = { code: number | null; stdout: string; stderr: string; timedOut?: boolean };

function describeFailure(command: readonly string[], result: ExecResult): string {
  const argv = command.join(' ');
  const output = result.stderr.trim() || result.stdout.trim();
  if (result.timedOut === true) return `${argv} timed out`;
  if (result.code === null) return `${argv} failed to execute: ${output || 'unknown error'}`;
  return `${argv} exited with code ${result.code}${output ? `: ${output}` : ''}`;
}

async function runChecked(exec: ServiceExec, cmd: readonly string[], step: string): Promise<void> {
  const res = await exec.run(cmd[0]!, cmd.slice(1));
  if (res.code !== 0 || res.timedOut === true) throw new Error(`${step}failed: ${describeFailure(cmd, res)}`);
}

const toHostFsPath = (file: string, targetPlatform: NodeJS.Platform): string =>
  targetPlatform === 'win32' && process.platform !== 'win32' ? file.replaceAll('\\', '/') : file;

function prepareServiceOp(
  cliEntryPath: string,
  dataDir: string,
  profile: OsServiceProfile,
  options: ServiceOperationOptions,
  forInstall: boolean,
) {
  const platform = options.platform ?? process.platform;
  const envPath = !forInstall || platform === 'win32'
    ? undefined
    : options.envPath ?? (options.env !== undefined ? getEnvEntry(options.env, 'PATH', platform) : platform === process.platform ? getEnvEntry(process.env, 'PATH', platform) : undefined);
  const nodePath = options.nodePath ?? (forInstall && platform !== 'win32' && platform === process.platform
    ? resolveStableNodePath(process.execPath, envPath, {
        platform, env: options.env ?? process.env,
        ...(options.ephemeralRoots !== undefined ? { ephemeralRoots: options.ephemeralRoots } : {}),
      })
    : undefined);
  const desc = renderServiceSpec({
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(nodePath !== undefined ? { nodePath } : {}),
    ...(envPath !== undefined ? { envPath } : {}),
    ...(options.serviceHome !== undefined ? { serviceHome: options.serviceHome } : {}),
    cliEntryPath, dataDir, profile,
  });
  return {
    exec: options.execCommand ?? defaultServiceExec,
    desc,
    base: { platform: desc.platform, configPath: desc.configPath, targetPath: desc.targetPath, content: desc.content },
  };
}

/** Install and enable the OS service: stop active service -> beforeStart -> write files -> register & start. */
export async function installOsService(
  cliEntryPath: string,
  dataDir: string,
  profile: OsServiceProfile,
  options: ServiceOperationOptions = {},
): Promise<ServiceOperationResult> {
  const { exec, desc, base } = prepareServiceOp(cliEntryPath, dataDir, profile, options, true);

  if (desc.platform === 'linux') {
    const probe = await exec.run('systemctl', ['--user', 'is-active', profile.linuxUnit]);
    if (probe.timedOut !== true && LINUX_ACTIVE_OR_TRANSITIONAL_STATES.has(probe.stdout.trim())) {
      await runChecked(exec, ['systemctl', '--user', 'stop', profile.linuxUnit], 'service stop ');
    }
  } else if (desc.platform === 'darwin') {
    const probe = await exec.run(desc.statusCmd[0]!, desc.statusCmd.slice(1));
    if (probe.code === 0 && probe.timedOut !== true) {
      await runChecked(exec, desc.uninstallCmd, 'service reload (unload) ');
    }
  } else {
    const probe = await exec.run(desc.statusCmd[0]!, desc.statusCmd.slice(1));
    if (parseRunningState('win32', probe, profile.darwinLabel) === 'running') {
      await runChecked(exec, ['schtasks', '/End', '/TN', profile.winTask], 'service stop ');
    }
  }

  await options.beforeStart?.();

  const hostConfigPath = toHostFsPath(desc.configPath, desc.platform);
  const hostTargetPath = toHostFsPath(desc.targetPath, desc.platform);
  const encodedContent = encodeServiceFileContent(desc.platform, desc.content);
  const msgOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

  try {
    await fsp.mkdir(path.dirname(hostConfigPath), { recursive: true });
  } catch (error) {
    throw new Error(`failed to create service config directory (${path.dirname(desc.configPath)}): ${msgOf(error)}`);
  }
  try {
    await atomicWriteFile(hostConfigPath, encodedContent, { mode: 0o644 });
  } catch (error) {
    throw new Error(`failed to write service config (${desc.configPath}): ${msgOf(error)}`);
  }
  try {
    await fsp.mkdir(path.dirname(hostTargetPath), { recursive: true });
    await atomicWriteFile(hostTargetPath, encodedContent, { mode: 0o644 });
  } catch (error) {
    throw new Error(`failed to write platform service file (${desc.targetPath}): ${msgOf(error)}; local copy saved at ${desc.configPath}`);
  }

  let linger = desc.platform === 'linux'
    ? await checkLinuxLinger({
        platform: desc.platform,
        ...(options.lingerDir !== undefined ? { lingerDir: options.lingerDir } : {}),
        ...(options.lingerUsername !== undefined ? { username: options.lingerUsername } : {}),
      })
    : undefined;
  let lingerAutoEnabled = false;
  if (linger !== undefined && !linger.enabled && isSafeLingerUsername(linger.username)) {
    const enableCmd = ['loginctl', '--no-ask-password', 'enable-linger', linger.username];
    const res = await exec.run(enableCmd[0]!, enableCmd.slice(1));
    if (res.code === 0 && res.timedOut !== true) {
      linger = { enabled: true, username: linger.username };
      lingerAutoEnabled = true;
    } else {
      linger = {
        enabled: false,
        username: linger.username,
        warning: `systemd user lingering is disabled for ${linger.username} (auto-enable failed: ${describeFailure(enableCmd, res)}); service will stop on SSH logout and will not start at boot before login — run: ${lingerManualCommand(linger.username)}`,
      };
    }
  }

  let started = false;
  let startWarning: string | undefined;
  if (desc.platform === 'linux') {
    await runChecked(exec, ['systemctl', '--user', 'daemon-reload'], 'systemd daemon-reload ');
    await runChecked(exec, desc.installCmd, 'service registration ');
    await runChecked(exec, ['systemctl', '--user', 'restart', profile.linuxUnit], 'service restart ');
    started = true;
  } else if (desc.platform === 'darwin') {
    await runChecked(exec, desc.installCmd, 'service registration ');
    started = true;
  } else {
    await runChecked(exec, desc.installCmd, 'service registration ');
    const runCmd = ['schtasks', '/Run', '/TN', profile.winTask];
    const runResult = await exec.run(runCmd[0]!, runCmd.slice(1));
    if (runResult.code === 0 && runResult.timedOut !== true) started = true;
    else startWarning = `service registered for logon, but immediate start failed (${describeFailure(runCmd, runResult)}); run "schtasks /Run /TN ${profile.winTask}" from an interactive session or re-login`;
  }

  if (started && options.afterStart !== undefined) {
    await options.afterStart({ exec, desc, profile, started });
  }

  return {
    ok: true, ...base, nodePath: desc.nodePath,
    ...(desc.envPath !== undefined ? { envPath: desc.envPath } : {}),
    installed: true, started,
    ...(startWarning !== undefined ? { startWarning } : {}),
    ...(linger !== undefined ? {
      lingerEnabled: linger.enabled,
      ...(lingerAutoEnabled ? { lingerAutoEnabled: true } : {}),
      ...(linger.warning !== undefined ? { lingerWarning: linger.warning } : {}),
    } : {}),
    message: `service installed (${desc.platform})`,
  };
}

/** Uninstall the OS service: deregister first, then delete service files. */
export async function uninstallOsService(
  cliEntryPath: string,
  dataDir: string,
  profile: OsServiceProfile,
  options: ServiceOperationOptions = {},
): Promise<ServiceOperationResult> {
  const { exec, desc, base } = prepareServiceOp(cliEntryPath, dataDir, profile, options, false);
  const res = await exec.run(desc.uninstallCmd[0]!, desc.uninstallCmd.slice(1));
  if (res.code !== 0 || res.timedOut === true) {
    throw new Error(`platform deregistration failed: ${describeFailure(desc.uninstallCmd, res)}; retained config (${desc.configPath}) for retry`);
  }
  for (const file of [desc.targetPath, desc.configPath]) {
    try {
      await fsp.rm(toHostFsPath(file, desc.platform), { force: true });
    } catch (error) {
      throw new Error(`failed to remove config file after deregistration (${file}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { ok: true, ...base, installed: false, message: `service uninstalled (${desc.platform})` };
}

export type ServiceRunningState = 'running' | 'stopped' | 'unknown';

export interface OsServiceStatus {
  installed: boolean | null;
  running: ServiceRunningState;
  platform: NodeJS.Platform;
  envPath?: string;
  configPath: string;
  targetPath: string;
  lingerEnabled?: boolean;
  lingerWarning?: string;
  detail?: string;
}

function parseRunningState(platform: NodeJS.Platform, result: ExecResult, darwinLabel: string): ServiceRunningState {
  if (result.timedOut === true) return 'unknown';
  const text = `${result.stdout}\n${result.stderr}`.trim();
  if (platform === 'linux') {
    const state = result.stdout.trim();
    if (result.code === 0 && state === 'active') return 'running';
    return state === 'inactive' || state === 'failed' || state === 'dead' ? 'stopped' : 'unknown';
  }
  if (platform === 'darwin') {
    if (/could not find|no such process/i.test(text)) return 'stopped';
    if (result.code !== 0) return 'unknown';
    if (/"PID"\s*=\s*\d+|pid\s*=\s*\d+|state\s*=\s*running/.test(text)) return 'running';
    const row = text.split('\n').map((l) => l.trim()).find((l) => l.endsWith(darwinLabel));
    if (row !== undefined) {
      const pidField = row.split('\t').map((f) => f.trim()).find((f) => f !== '') ?? '-';
      return /^\d+$/.test(pidField) ? 'running' : 'stopped';
    }
    return 'unknown';
  }
  if (platform === 'win32') {
    if (result.code !== 0) return 'unknown';
    if (/正在运行|Running/i.test(text) && !/Ready|就绪/i.test(text)) return 'running';
    if (/Ready|就绪/i.test(text)) return 'stopped';
  }
  return 'unknown';
}

/** Query service installation and running state, surfacing query command failures honestly as `unknown`. */
export async function getOsServiceStatus(
  cliEntryPath: string,
  dataDir: string,
  profile: OsServiceProfile,
  options: ServiceOperationOptions = {},
): Promise<OsServiceStatus> {
  const { exec, desc } = prepareServiceOp(cliEntryPath, dataDir, profile, options, false);
  const hostTargetPath = toHostFsPath(desc.targetPath, desc.platform);
  const targetExists = await fsp.stat(hostTargetPath).then(() => true, (error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new Error(`failed to stat platform service file (${desc.targetPath}): ${error instanceof Error ? error.message : String(error)}`);
  });

  const diagnostics: string[] = [];
  let envPath: string | undefined;
  if (targetExists && (desc.platform === 'darwin' || desc.platform === 'linux')) {
    try {
      envPath = parseInstalledEnvPath(desc.platform, await fsp.readFile(hostTargetPath, 'utf8'));
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        diagnostics.push(`failed to read active service file (${desc.targetPath}): ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  const result = await exec.run(desc.statusCmd[0]!, desc.statusCmd.slice(1));
  const detail = `${result.stdout}${result.stderr}`.trim();
  const running = parseRunningState(desc.platform, result, profile.darwinLabel);
  const linuxState = desc.platform === 'linux' ? result.stdout.trim() : '';
  const missing = /could not find|not found|no such process|cannot find|找不到|不存在/i.test(detail);
  const installed: boolean | null = desc.platform === 'linux' ? targetExists : result.code === 0 ? true : missing ? false : null;

  if (desc.platform === 'linux' && result.timedOut !== true && result.code !== null && LINUX_TRANSITIONAL_STATES.has(linuxState)) {
    diagnostics.push(`service is in transitional state "${linuxState}" (check "journalctl --user -u ${profile.linuxUnit}" for restart loops)`);
  } else if (result.code === null || result.timedOut === true || (result.code !== 0 && running === 'unknown')) {
    diagnostics.push(`status query command failed: ${describeFailure(desc.statusCmd, result)}`);
  }
  if (!targetExists && result.code === 0) {
    diagnostics.push(`platform reports service exists, but active unit file is missing (${desc.targetPath})`);
  }

  const linger = desc.platform === 'linux' && installed === true
    ? await checkLinuxLinger({
        platform: desc.platform,
        ...(options.lingerDir !== undefined ? { lingerDir: options.lingerDir } : {}),
        ...(options.lingerUsername !== undefined ? { username: options.lingerUsername } : {}),
      })
    : undefined;
  const fullDetail = diagnostics.length > 0 ? [detail, ...diagnostics].filter(Boolean).join('\n') : detail;

  return {
    installed, running, platform: desc.platform, configPath: desc.configPath, targetPath: desc.targetPath,
    ...(envPath !== undefined ? { envPath } : {}),
    ...(linger !== undefined ? { lingerEnabled: linger.enabled, ...(linger.warning !== undefined ? { lingerWarning: linger.warning } : {}) } : {}),
    ...(fullDetail !== '' ? { detail: fullDetail } : {}),
  };
}
