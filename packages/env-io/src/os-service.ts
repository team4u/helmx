/**
 * Cross-platform OS startup service management shared by `helmx-node` and the local Hub launcher:
 * macOS `launchd` / Linux `systemd --user` / Windows `schtasks`.
 *
 * Renders the unit/plist/XML spec from a product-neutral `OsServiceProfile`, writes a copy under
 * `<dataDir>/service/`, copies it to the OS target location, and invokes the platform registration
 * command. All failures throw explicitly with step and command diagnostics while leaving written
 * configs intact for retry or uninstall.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { atomicWriteFile } from './atomic-write.js';
import { killProcessTree } from './node-shell-config-io.js';
import { getEnvEntry } from './process-env.js';

/**
 * Product-specific service identity and invocation. `cliArgs` typically runs the product's CLI in
 * the foreground (`start --data-dir <dir>`): launchd `KeepAlive` / systemd `Restart=always` own
 * supervision and restart, so the managed process must stay attached.
 */
export interface OsServiceProfile {
  /** macOS launchd Label (reverse-DNS style, also the plist basename). */
  darwinLabel: string;
  /** Linux systemd --user unit filename. */
  linuxUnit: string;
  /** Windows schtasks task name. */
  winTask: string;
  /** Linux unit `Description=`. */
  description: string;
  /** Arguments after the CLI entrypoint (e.g. `['start', '--data-dir', dir]`). */
  cliArgs: readonly string[];
  /** macOS log file for `StandardOutPath`/`StandardErrorPath` (Linux logs go to the journal). */
  logPath: string;
}

export interface ServiceSpecOptions {
  /** Override `process.platform` (used by unit tests rendering all three platform templates). */
  platform?: NodeJS.Platform;
  /** Node executable path (defaults to `process.execPath`). */
  nodePath?: string;
  /** Invoking shell PATH snapshot written into macOS launchd / Linux systemd service definitions. */
  envPath?: string;
  /** Product CLI entrypoint (compiled `cli.js` or source `cli.ts`). */
  cliEntryPath: string;
  dataDir: string;
  /** Product identity and invocation. */
  profile: OsServiceProfile;
  /** User home directory under which OS service files live (tests inject a temp directory). */
  serviceHome?: string;
}

export interface ServiceSpec {
  platform: NodeJS.Platform;
  /** Node executable path written into the service definition. */
  nodePath: string;
  /** PATH snapshot written into the service definition (omitted on Windows or when unset). */
  envPath?: string;
  /** Local copy stored inside `dataDir`. */
  configPath: string;
  /** OS-active service definition path (launchd plist / systemd unit / Windows task XML). */
  targetPath: string;
  /** Rendered service definition contents. */
  content: string;
  /** Platform registration command argv. */
  installCmd: string[];
  /** Platform deregistration command argv. */
  uninstallCmd: string[];
  /** Platform status query command argv. */
  statusCmd: string[];
}

export interface ServiceExec {
  /** Execute command and return `{ code, stdout, stderr, timedOut }` (`code: null` on spawn/timeout failure). */
  run(command: string, args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean }>;
}

export const SERVICE_EXEC_TIMEOUT_MS = 30_000;
const SERVICE_EXEC_MAX_OUTPUT_CHARS = 65_536;
const SERVICE_EXEC_MAX_OUTPUT_BYTES = SERVICE_EXEC_MAX_OUTPUT_CHARS * 4;

const WINDOWS_CODEPAGE_ENCODINGS: Readonly<Record<number, string>> = {
  65001: 'utf-8',
  936: 'gb18030',
  54936: 'gb18030',
  950: 'big5',
  932: 'shift_jis',
  949: 'euc-kr',
  1250: 'windows-1250',
  1251: 'windows-1251',
  1252: 'windows-1252',
  1253: 'windows-1253',
  1254: 'windows-1254',
  1255: 'windows-1255',
  1256: 'windows-1256',
  1257: 'windows-1257',
  1258: 'windows-1258',
  874: 'windows-874',
  866: 'ibm866',
};

function resolveWindowsFallbackEncoding(locale: string | undefined, codePage: number | undefined): string {
  if (codePage !== undefined) {
    const mapped = WINDOWS_CODEPAGE_ENCODINGS[codePage];
    if (mapped !== undefined) return mapped;
  }
  const normalized = (locale ?? '').trim().toLowerCase().replaceAll('_', '-');
  if (normalized.startsWith('zh-hant') || normalized.startsWith('zh-tw') || normalized.startsWith('zh-hk') || normalized.startsWith('zh-mo')) {
    return 'big5';
  }
  if (normalized.startsWith('zh')) return 'gb18030';
  if (normalized.startsWith('ja')) return 'shift_jis';
  if (normalized.startsWith('ko')) return 'euc-kr';
  if (/^(ru|uk|be|bg|sr|mk)\b/.test(normalized)) return 'windows-1251';
  if (/^(pl|cs|sk|hu|ro|hr|sl)\b/.test(normalized)) return 'windows-1250';
  if (normalized.startsWith('tr')) return 'windows-1254';
  if (normalized.startsWith('el')) return 'windows-1253';
  if (normalized.startsWith('he') || normalized.startsWith('iw')) return 'windows-1255';
  if (/^(ar|fa|ur)\b/.test(normalized)) return 'windows-1256';
  if (normalized.startsWith('vi')) return 'windows-1258';
  if (normalized.startsWith('th')) return 'windows-874';
  if (/^(lt|lv|et)\b/.test(normalized)) return 'windows-1257';
  return 'windows-1252';
}

export interface DecodeServiceOutputOptions {
  platform?: NodeJS.Platform;
  /** Locale override used on Windows when output is not valid UTF-8 (defaults to runtime locale). */
  locale?: string;
  /** Explicit Windows code page override (e.g. `936` for GBK/CP936). */
  codePage?: number;
  /** True when leading bytes were dropped to stay within the output byte cap. */
  truncated?: boolean;
}

/**
 * Decode raw subprocess output bytes. On Windows, native tools such as `schtasks.exe` write to
 * redirected pipes using the host ANSI/OEM code page (e.g. CP936/GBK on Simplified Chinese Windows)
 * rather than UTF-8; strict UTF-8 is tried first (lossless for ASCII and UTF-8) before falling back
 * to the Windows code page / locale encoding.
 */
export function decodeServiceOutput(bytes: Uint8Array, options: DecodeServiceOutputOptions = {}): string {
  if (bytes.byteLength === 0) return '';
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    return new TextDecoder('utf-8').decode(bytes);
  }
  // When leading bytes were truncated at a fixed cap, skip up to 3 leading UTF-8 continuation bytes
  // so valid UTF-8 output does not fail strict validation merely due to a mid-character boundary cut.
  let utf8Start = 0;
  if (options.truncated === true) {
    while (utf8Start < Math.min(3, bytes.byteLength) && (bytes[utf8Start]! & 0xc0) === 0x80) {
      utf8Start += 1;
    }
  }
  const utf8View = utf8Start > 0 ? bytes.subarray(utf8Start) : bytes;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(utf8View);
  } catch {
    const locale = options.locale ?? Intl.DateTimeFormat().resolvedOptions().locale;
    const encoding = resolveWindowsFallbackEncoding(locale, options.codePage);
    return new TextDecoder(encoding).decode(bytes);
  }
}

/**
 * Encode rendered service definition content for writing to disk.
 * Windows `schtasks /Create /XML` loads the XML file into a UTF-16 COM `BSTR` before MSXML parses
 * it; emitting UTF-16 LE with BOM matches `<?xml version="1.0" encoding="UTF-16"?>` and preserves
 * non-ASCII paths/usernames regardless of the host Windows ANSI code page.
 */
export function encodeServiceFileContent(platform: NodeJS.Platform, content: string): string | Uint8Array {
  if (platform !== 'win32') return content;
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(content, 'utf16le')]);
}

interface BoundedByteBuffer {
  chunks: Buffer[];
  totalBytes: number;
  truncated: boolean;
}

function appendBoundedBytes(buf: BoundedByteBuffer, chunk: Buffer): void {
  if (chunk.byteLength === 0) return;
  if (chunk.byteLength >= SERVICE_EXEC_MAX_OUTPUT_BYTES) {
    buf.chunks = [chunk.subarray(chunk.byteLength - SERVICE_EXEC_MAX_OUTPUT_BYTES)];
    buf.totalBytes = SERVICE_EXEC_MAX_OUTPUT_BYTES;
    buf.truncated = true;
    return;
  }
  buf.chunks.push(chunk);
  buf.totalBytes += chunk.byteLength;
  while (buf.totalBytes > SERVICE_EXEC_MAX_OUTPUT_BYTES && buf.chunks.length > 0) {
    const excess = buf.totalBytes - SERVICE_EXEC_MAX_OUTPUT_BYTES;
    const head = buf.chunks[0]!;
    if (head.byteLength <= excess) {
      buf.chunks.shift();
      buf.totalBytes -= head.byteLength;
    } else {
      buf.chunks[0] = head.subarray(excess);
      buf.totalBytes -= excess;
    }
    buf.truncated = true;
  }
}

function decodeBoundedBuffer(buf: BoundedByteBuffer): string {
  if (buf.totalBytes === 0) return '';
  const combined = buf.chunks.length === 1 ? buf.chunks[0]! : Buffer.concat(buf.chunks, buf.totalBytes);
  const decoded = decodeServiceOutput(combined, { truncated: buf.truncated });
  return decoded.length > SERVICE_EXEC_MAX_OUTPUT_CHARS
    ? decoded.slice(decoded.length - SERVICE_EXEC_MAX_OUTPUT_CHARS)
    : decoded;
}

/** Default `ServiceExec` using async `spawn` with bounded output, Windows code-page decoding, and a hard timeout. */
export const defaultServiceExec: ServiceExec = {
  async run(command, args) {
    return await new Promise((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(command, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
      } catch (error) {
        resolve({ code: null, stdout: '', stderr: `spawn ${command} failed: ${error instanceof Error ? error.message : String(error)}`, timedOut: false });
        return;
      }
      const stdoutBuf: BoundedByteBuffer = { chunks: [], totalBytes: 0, truncated: false };
      const stderrBuf: BoundedByteBuffer = { chunks: [], totalBytes: 0, truncated: false };
      let settled = false;
      let killed = false;
      child.stdout?.on('data', (chunk: Buffer | string) => {
        appendBoundedBytes(stdoutBuf, typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
      });
      child.stderr?.on('data', (chunk: Buffer | string) => {
        appendBoundedBytes(stderrBuf, typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
      });
      const finish = (code: number | null, errorText?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const stdout = decodeBoundedBuffer(stdoutBuf);
        const stderr = decodeBoundedBuffer(stderrBuf);
        resolve({
          code,
          stdout,
          stderr: errorText !== undefined ? `${stderr}${stderr !== '' ? '\n' : ''}${errorText}` : stderr,
          ...(killed ? { timedOut: true } : {}),
        });
      };
      const timer = setTimeout(() => {
        if (settled) return;
        killed = true;
        if (child.pid !== undefined) killProcessTree(child.pid);
        else child.kill('SIGKILL');
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        finish(null, `command timed out (>${SERVICE_EXEC_TIMEOUT_MS}ms) and was killed: ${command}`);
      }, SERVICE_EXEC_TIMEOUT_MS);
      timer.unref?.();
      child.on('error', (error) => {
        finish(null, `cannot execute ${command}: ${error.message}`);
      });
      child.on('close', (code) => {
        finish(killed ? null : code, killed ? `command timed out (>${SERVICE_EXEC_TIMEOUT_MS}ms) and was killed: ${command}` : undefined);
      });
    });
  },
};

const XML_ENTITY_MAP: Readonly<Record<string, string>> = {
  lt: '<',
  gt: '>',
  amp: '&',
  apos: "'",
  quot: '"',
};

function escapeXml(unsafe: string): string {
  return unsafe.replace(/[<>&'"]/g, (c) => {
    switch (c) {
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '&':
        return '&amp;';
      case "'":
        return '&apos;';
      case '"':
        return '&quot;';
      default:
        return c;
    }
  });
}

function unescapeXml(escaped: string): string {
  // Single-pass replacement ensures literal `&amp;lt;` decodes to `&lt;`, never `<`.
  return escaped.replace(/&(lt|gt|amp|apos|quot);/g, (match, name: string) => XML_ENTITY_MAP[name] ?? match);
}

function assertNoControlChars(value: string, label: string): void {
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${label} must not contain control characters`);
  }
}

/** Escape quotes, systemd `%` specifiers, and `$` env expansions for `ExecStart`. */
function quoteSystemdArg(arg: string): string {
  assertNoControlChars(arg, 'service argument');
  const literal = arg.replaceAll('%', '%%').replaceAll('$', () => '$$');
  return /^[A-Za-z0-9@:,.+/_=-]+$/.test(literal) && literal !== ''
    ? literal
    : `"${literal.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/** Format a systemd `Environment="KEY=VALUE"` assignment (`$` is literal in `Environment=`; `%`, `\`, `"` are escaped). */
function formatSystemdEnvAssignment(key: string, value: string): string {
  assertNoControlChars(value, `service ${key}`);
  const escaped = value.replaceAll('%', '%%').replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  return `Environment="${key}=${escaped}"`;
}

/** Extract the `PATH` snapshot configured in an installed launchd plist or systemd unit file. */
function parseInstalledEnvPath(platform: NodeJS.Platform, content: string): string | undefined {
  if (platform === 'darwin') {
    const envDictMatch = content.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/);
    if (!envDictMatch) return undefined;
    const pathMatch = envDictMatch[1]!.match(/<key>PATH<\/key>\s*<string>([\s\S]*?)<\/string>/);
    if (!pathMatch) return undefined;
    const value = unescapeXml(pathMatch[1]!);
    return value !== '' ? value : undefined;
  }
  if (platform === 'linux') {
    const quotedMatches = [...content.matchAll(/^Environment="PATH=((?:\\.|[^"\\\n\r])*)"[ \t\r]*$/gm)];
    const lastQuoted = quotedMatches[quotedMatches.length - 1];
    if (lastQuoted !== undefined) {
      const unquoted = lastQuoted[1]!.replace(/\\([\\"])/g, '$1').replaceAll('%%', '%');
      return unquoted !== '' ? unquoted : undefined;
    }
    const unquotedMatches = [...content.matchAll(/^Environment=PATH=(\S+)[ \t\r]*$/gm)];
    const lastUnquoted = unquotedMatches[unquotedMatches.length - 1];
    if (lastUnquoted !== undefined) {
      const value = lastUnquoted[1]!.replaceAll('%%', '%');
      return value !== '' ? value : undefined;
    }
    return undefined;
  }
  return undefined;
}

export interface ResolveStableNodePathOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Override volatile directory roots skipped when scanning PATH (tests inject temp paths). */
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
    try {
      roots.add(path.posix.resolve(fs.realpathSync.native(lexical)));
    } catch {
      // Root may not exist on disk; lexical prefix exclusion still applies.
    }
  }
  return [...roots];
}

function isUnderAnyRoot(candidate: string, roots: readonly string[]): boolean {
  return roots.some((root) => (root === '/' ? true : candidate === root || candidate.startsWith(`${root}/`)));
}

/**
 * Prefer a stable `node` entrypoint on `PATH` (e.g. `/opt/homebrew/bin/node`) over a versioned
 * `process.execPath` inside Homebrew's Cellar, only replacing when it resolves to the same binary
 * and does not live inside a volatile session directory (such as `fnm_multishells`).
 */
export function resolveStableNodePath(
  execPath: string,
  envPath: string | undefined,
  options: ResolveStableNodePathOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32' || !envPath) return execPath;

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
    if (isUnderAnyRoot(candidate, ephemeralRoots)) continue;
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.realpathSync.native(candidate) === canonicalExec) {
        return candidate;
      }
    } catch {
      // Missing, broken symlink, or not executable; continue scanning PATH.
    }
  }
  return execPath;
}

function quoteWindowsArg(arg: string): string {
  assertNoControlChars(arg, 'service argument');
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`;
}

/** Pure template renderer for all three platform service specifications. */
export function renderServiceSpec(options: ServiceSpecOptions): ServiceSpec {
  const platform = options.platform ?? process.platform;
  const nodePath = options.nodePath ?? process.execPath;
  const home = options.serviceHome ?? os.homedir();
  const { cliEntryPath, dataDir, profile } = options;
  const envPath = options.envPath !== undefined && options.envPath !== '' ? options.envPath : undefined;
  if (envPath !== undefined && platform !== 'win32') {
    assertNoControlChars(envPath, 'service PATH');
  }
  // Rendered paths go into the TARGET platform's spec (systemd unit, launchd plist, schtasks argv),
  // so separators follow the injected platform, never the host (identical on real installations).
  const join = platform === 'win32' ? path.win32.join : path.posix.join;

  if (platform === 'darwin') {
    const configPath = join(dataDir, 'service', `${profile.darwinLabel}.plist`);
    const targetPath = join(home, 'Library', 'LaunchAgents', `${profile.darwinLabel}.plist`);
    const programArgs = [nodePath, cliEntryPath, ...profile.cliArgs];
    const envBlock =
      envPath !== undefined
        ? `  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(envPath)}</string>
  </dict>\n`
        : '';
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${profile.darwinLabel}</string>
  <key>ProgramArguments</key>
  <array>
    ${programArgs.map((a) => `<string>${escapeXml(a)}</string>`).join('\n    ')}
  </array>
${envBlock}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(profile.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(profile.logPath)}</string>
</dict>
</plist>
`;
    return {
      platform: 'darwin',
      nodePath,
      ...(envPath !== undefined ? { envPath } : {}),
      configPath,
      targetPath,
      content,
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
      '</Task>',
      '',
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
    const content = `[Unit]
Description=${profile.description}
After=network.target

[Service]
Type=simple
ExecStart=${execStart}
${envLine}Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
    return {
      platform: 'linux',
      nodePath,
      ...(envPath !== undefined ? { envPath } : {}),
      configPath,
      targetPath,
      content,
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
  /** Override the PATH snapshot written during `installOsService`. */
  envPath?: string;
  /** Invoking shell environment used by `installOsService` to snapshot `PATH` and resolve stable `node`. */
  env?: NodeJS.ProcessEnv;
  /** Hook invoked by `installOsService` after stopping any active OS service and before writing/starting the new service. */
  beforeStart?: () => Promise<void>;
  /** Hook invoked by `installOsService` after the platform start command succeeds (`started === true`). */
  afterStart?: (context: {
    exec: ServiceExec;
    desc: ServiceSpec;
    profile: OsServiceProfile;
    started: boolean;
  }) => Promise<void>;
  /** Test-only override for volatile directories excluded when resolving `node` on `PATH`. */
  ephemeralRoots?: readonly string[];
  /** Test-only override for running OS service commands without side effects. */
  execCommand?: ServiceExec;
  /** Service target root directory (defaults to `os.homedir()`; tests must inject a temp dir). */
  serviceHome?: string;
  /** Test-only override for `/var/lib/systemd/linger`. */
  lingerDir?: string;
  /** Test-only override for username checked under `lingerDir`. */
  lingerUsername?: string;
}

export interface LinuxLingerCheck {
  enabled: boolean;
  username: string;
  warning?: string;
}

const LINUX_TRANSITIONAL_STATES = new Set(['activating', 'reloading', 'deactivating']);
const LINUX_ACTIVE_OR_TRANSITIONAL_STATES = new Set(['active', ...LINUX_TRANSITIONAL_STATES]);

function isSafeLingerUsername(username: string): boolean {
  return username !== '' && !username.startsWith('-') && !/[\s\x00-\x1f\x7f]/.test(username);
}

function lingerManualCommand(username: string): string {
  return username === 'root' ? 'loginctl enable-linger root' : `sudo loginctl enable-linger ${username}`;
}

/**
 * Check whether systemd user lingering is enabled on Linux (`/var/lib/systemd/linger/<user>`).
 * Returns `undefined` on non-Linux platforms, unresolvable user, or unreadable linger directory.
 */
export async function checkLinuxLinger(options?: {
  platform?: NodeJS.Platform;
  username?: string;
  lingerDir?: string;
}): Promise<LinuxLingerCheck | undefined> {
  if ((options?.platform ?? process.platform) !== 'linux') return undefined;
  let username = options?.username;
  if (!username) {
    try {
      username = os.userInfo().username;
    } catch {
      username = process.env['USER'];
    }
  }
  if (!username) return undefined;
  const target = path.join(options?.lingerDir ?? '/var/lib/systemd/linger', username);
  try {
    await fsp.stat(target);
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

/** Query systemd user unit state fields via `systemctl --user show`; returns `null` when unavailable. */
export async function readLinuxUnitState(exec: ServiceExec, linuxUnit: string): Promise<LinuxUnitState | null> {
  const res = await exec.run('systemctl', [
    '--user',
    'show',
    linuxUnit,
    '--no-pager',
    '-p',
    'ActiveState',
    '-p',
    'SubState',
    '-p',
    'Result',
    '-p',
    'ExecMainStatus',
  ]);
  if (res.code !== 0 || res.timedOut === true) return null;
  const fields = new Map<string, string>();
  for (const line of res.stdout.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    fields.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  const activeState = fields.get('ActiveState');
  if (activeState === undefined || activeState === '') return null;
  const rawExecStatus = fields.get('ExecMainStatus');
  const parsedExecStatus = rawExecStatus !== undefined && /^\d+$/.test(rawExecStatus) ? Number(rawExecStatus) : undefined;
  return {
    activeState,
    subState: fields.get('SubState') ?? '',
    result: fields.get('Result') ?? '',
    ...(parsedExecStatus !== undefined && Number.isSafeInteger(parsedExecStatus) ? { execMainStatus: parsedExecStatus } : {}),
  };
}

/** Returns true when a systemd unit has exited/failed or entered `activating (auto-restart)` crash-looping. */
export function isLinuxUnitCrashed(state: LinuxUnitState): boolean {
  return (
    state.activeState === 'failed' ||
    state.activeState === 'inactive' ||
    (state.activeState === 'activating' && state.subState === 'auto-restart')
  );
}

/** Collect recent Linux user-unit logs from `journalctl`, falling back to `systemctl status` when journal is empty/unavailable. */
export async function readLinuxServiceLogs(exec: ServiceExec, linuxUnit: string, lines = 30): Promise<string> {
  const journal = await exec.run('journalctl', ['--user', '-u', linuxUnit, '-n', String(lines), '--no-pager']);
  if (journal.code === 0 && journal.timedOut !== true) {
    const trimmed = journal.stdout.trim();
    if (trimmed !== '' && !/^--\s*No entries\s*--$/i.test(trimmed)) {
      return trimmed;
    }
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

/** Format actionable failure diagnostics from command stdout/stderr/timeout. */
function describeFailure(command: readonly string[], result: { code: number | null; stdout: string; stderr: string; timedOut?: boolean }): string {
  const argvText = command.join(' ');
  const output = result.stderr.trim() !== '' ? result.stderr.trim() : result.stdout.trim();
  if (result.timedOut === true) return `${argvText} timed out`;
  if (result.code === null) return `${argvText} failed to execute: ${output !== '' ? output : 'unknown error'}`;
  return `${argvText} exited with code ${result.code}${output !== '' ? `: ${output}` : ''}`;
}

function assertCommandOk(command: readonly string[], result: { code: number | null; stdout: string; stderr: string; timedOut?: boolean }, step: string): void {
  if (result.code === 0 && result.timedOut !== true) return;
  throw new Error(`${step}failed: ${describeFailure(command, result)}`);
}

function readOnlySpecOptionsOf(
  cliEntryPath: string,
  dataDir: string,
  profile: OsServiceProfile,
  options: ServiceOperationOptions,
): ServiceSpecOptions {
  return {
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.nodePath !== undefined ? { nodePath: options.nodePath } : {}),
    ...(options.serviceHome !== undefined ? { serviceHome: options.serviceHome } : {}),
    cliEntryPath,
    dataDir,
    profile,
  };
}

function resolveInstallEnvPath(platform: NodeJS.Platform, options: ServiceOperationOptions): string | undefined {
  if (platform === 'win32') return undefined;
  if (options.envPath !== undefined) return options.envPath;
  if (options.env !== undefined) return getEnvEntry(options.env, 'PATH', platform);
  if (platform === process.platform) return getEnvEntry(process.env, 'PATH', platform);
  return undefined;
}

function resolveInstallNodePath(
  platform: NodeJS.Platform,
  envPath: string | undefined,
  options: ServiceOperationOptions,
): string | undefined {
  if (options.nodePath !== undefined) return options.nodePath;
  if (platform !== 'win32' && platform === process.platform) {
    return resolveStableNodePath(process.execPath, envPath, {
      platform,
      env: options.env ?? process.env,
      ...(options.ephemeralRoots !== undefined ? { ephemeralRoots: options.ephemeralRoots } : {}),
    });
  }
  return undefined;
}

function installSpecOptionsOf(
  cliEntryPath: string,
  dataDir: string,
  profile: OsServiceProfile,
  options: ServiceOperationOptions,
): ServiceSpecOptions {
  const platform = options.platform ?? process.platform;
  const envPath = resolveInstallEnvPath(platform, options);
  const nodePath = resolveInstallNodePath(platform, envPath, options);
  return {
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(nodePath !== undefined ? { nodePath } : {}),
    ...(envPath !== undefined ? { envPath } : {}),
    ...(options.serviceHome !== undefined ? { serviceHome: options.serviceHome } : {}),
    cliEntryPath,
    dataDir,
    profile,
  };
}

/** Per-call context shared by every service operation: command runner, rendered spec, and result identity fields. */
interface ServiceOperationContext {
  exec: ServiceExec;
  desc: ServiceSpec;
  /** Fields carried verbatim by every `ServiceOperationResult`, successful or not. */
  base: Pick<ServiceOperationResult, 'platform' | 'configPath' | 'targetPath' | 'content'>;
}

function prepareServiceOperation(
  specOptions: ServiceSpecOptions,
  options: ServiceOperationOptions,
): ServiceOperationContext {
  const desc = renderServiceSpec(specOptions);
  return {
    exec: options.execCommand ?? defaultServiceExec,
    desc,
    base: { platform: desc.platform, configPath: desc.configPath, targetPath: desc.targetPath, content: desc.content },
  };
}

function toHostFsPath(file: string, targetPlatform: NodeJS.Platform): string {
  // When cross-simulating win32 service specs on a POSIX host (tests), map `\` back to `/`
  // so host fs operations stay under the injected temp dir instead of creating literal `\` names in cwd.
  if (targetPlatform === 'win32' && process.platform !== 'win32') {
    return file.replaceAll('\\', '/');
  }
  return file;
}

/** Install and enable the OS service: stop active service -> beforeStart -> write files -> register & start. */
export async function installOsService(
  cliEntryPath: string,
  dataDir: string,
  profile: OsServiceProfile,
  options: ServiceOperationOptions = {},
): Promise<ServiceOperationResult> {
  const { exec, desc, base } = prepareServiceOperation(installSpecOptionsOf(cliEntryPath, dataDir, profile, options), options);

  // Stop any active OS service before `beforeStart` or writing files so OS supervisors
  // (`KeepAlive` / `Restart=always`) do not race to relaunch while `beforeStart` stops standalone processes.
  if (desc.platform === 'linux') {
    const probe = await exec.run('systemctl', ['--user', 'is-active', profile.linuxUnit]);
    if (probe.timedOut !== true && LINUX_ACTIVE_OR_TRANSITIONAL_STATES.has(probe.stdout.trim())) {
      const stopCmd = ['systemctl', '--user', 'stop', profile.linuxUnit];
      const stopResult = await exec.run(stopCmd[0]!, stopCmd.slice(1));
      assertCommandOk(stopCmd, stopResult, 'service stop ');
    }
  } else if (desc.platform === 'darwin') {
    const probe = await exec.run(desc.statusCmd[0]!, desc.statusCmd.slice(1));
    if (probe.code === 0 && probe.timedOut !== true) {
      const unloadResult = await exec.run(desc.uninstallCmd[0]!, desc.uninstallCmd.slice(1));
      assertCommandOk(desc.uninstallCmd, unloadResult, 'service reload (unload) ');
    }
  } else {
    const probe = await exec.run(desc.statusCmd[0]!, desc.statusCmd.slice(1));
    if (parseRunningState('win32', probe, profile.darwinLabel) === 'running') {
      const stopCmd = ['schtasks', '/End', '/TN', profile.winTask];
      const stopResult = await exec.run(stopCmd[0]!, stopCmd.slice(1));
      assertCommandOk(stopCmd, stopResult, 'service stop ');
    }
  }

  if (options.beforeStart !== undefined) {
    await options.beforeStart();
  }

  const hostConfigPath = toHostFsPath(desc.configPath, desc.platform);
  const hostTargetPath = toHostFsPath(desc.targetPath, desc.platform);
  const encodedContent = encodeServiceFileContent(desc.platform, desc.content);

  try {
    await fsp.mkdir(path.dirname(hostConfigPath), { recursive: true });
  } catch (error) {
    throw new Error(`failed to create service config directory (${path.dirname(desc.configPath)}): ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    await atomicWriteFile(hostConfigPath, encodedContent, { mode: 0o644 });
  } catch (error) {
    throw new Error(`failed to write service config (${desc.configPath}): ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    await fsp.mkdir(path.dirname(hostTargetPath), { recursive: true });
    await atomicWriteFile(hostTargetPath, encodedContent, { mode: 0o644 });
  } catch (error) {
    throw new Error(
      `failed to write platform service file (${desc.targetPath}): ${error instanceof Error ? error.message : String(error)}; local copy saved at ${desc.configPath}`,
    );
  }

  let linger =
    desc.platform === 'linux'
      ? await checkLinuxLinger({
          platform: desc.platform,
          ...(options.lingerDir !== undefined ? { lingerDir: options.lingerDir } : {}),
          ...(options.lingerUsername !== undefined ? { username: options.lingerUsername } : {}),
        })
      : undefined;
  let lingerAutoEnabled = false;
  if (linger !== undefined && !linger.enabled && isSafeLingerUsername(linger.username)) {
    // Enable lingering before `systemctl --user` so systemd-logind keeps `user@<uid>.service`
    // and its user D-Bus session alive across SSH disconnects and reboots.
    const enableCmd = ['loginctl', '--no-ask-password', 'enable-linger', linger.username];
    const enableResult = await exec.run(enableCmd[0]!, enableCmd.slice(1));
    if (enableResult.code === 0 && enableResult.timedOut !== true) {
      linger = { enabled: true, username: linger.username };
      lingerAutoEnabled = true;
    } else {
      linger = {
        enabled: false,
        username: linger.username,
        warning: `systemd user lingering is disabled for ${linger.username} (auto-enable failed: ${describeFailure(enableCmd, enableResult)}); service will stop on SSH logout and will not start at boot before login — run: ${lingerManualCommand(linger.username)}`,
      };
    }
  }

  let started = false;
  let startWarning: string | undefined;
  if (desc.platform === 'linux') {
    const reloadCmd = ['systemctl', '--user', 'daemon-reload'];
    const reload = await exec.run(reloadCmd[0]!, reloadCmd.slice(1));
    assertCommandOk(reloadCmd, reload, 'systemd daemon-reload ');

    const installResult = await exec.run(desc.installCmd[0]!, desc.installCmd.slice(1));
    assertCommandOk(desc.installCmd, installResult, 'service registration ');

    const restartCmd = ['systemctl', '--user', 'restart', profile.linuxUnit];
    const restartResult = await exec.run(restartCmd[0]!, restartCmd.slice(1));
    assertCommandOk(restartCmd, restartResult, 'service restart ');
    started = true;
  } else if (desc.platform === 'darwin') {
    const installResult = await exec.run(desc.installCmd[0]!, desc.installCmd.slice(1));
    assertCommandOk(desc.installCmd, installResult, 'service registration ');
    started = true;
  } else {
    const installResult = await exec.run(desc.installCmd[0]!, desc.installCmd.slice(1));
    assertCommandOk(desc.installCmd, installResult, 'service registration ');

    const runCmd = ['schtasks', '/Run', '/TN', profile.winTask];
    const runResult = await exec.run(runCmd[0]!, runCmd.slice(1));
    if (runResult.code === 0 && runResult.timedOut !== true) {
      started = true;
    } else {
      startWarning = `service registered for logon, but immediate start failed (${describeFailure(runCmd, runResult)}); run "schtasks /Run /TN ${profile.winTask}" from an interactive session or re-login`;
    }
  }

  if (started && options.afterStart !== undefined) {
    await options.afterStart({ exec, desc, profile, started });
  }

  return {
    ok: true,
    ...base,
    nodePath: desc.nodePath,
    ...(desc.envPath !== undefined ? { envPath: desc.envPath } : {}),
    installed: true,
    started,
    ...(startWarning !== undefined ? { startWarning } : {}),
    ...(linger !== undefined
      ? {
          lingerEnabled: linger.enabled,
          ...(lingerAutoEnabled ? { lingerAutoEnabled: true } : {}),
          ...(linger.warning !== undefined ? { lingerWarning: linger.warning } : {}),
        }
      : {}),
    message: `service installed (${desc.platform})`,
  };
}

/**
 * Uninstall the OS service: deregister first, then delete service files.
 * Preserves configs and throws explicitly if deregistration fails.
 */
export async function uninstallOsService(
  cliEntryPath: string,
  dataDir: string,
  profile: OsServiceProfile,
  options: ServiceOperationOptions = {},
): Promise<ServiceOperationResult> {
  const { exec, desc, base } = prepareServiceOperation(readOnlySpecOptionsOf(cliEntryPath, dataDir, profile, options), options);

  const uninstallResult = await exec.run(desc.uninstallCmd[0]!, desc.uninstallCmd.slice(1));
  if (uninstallResult.code !== 0 || uninstallResult.timedOut === true) {
    throw new Error(
      `platform deregistration failed: ${describeFailure(desc.uninstallCmd, uninstallResult)}; retained config (${desc.configPath}) for retry`,
    );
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
  /** `null` indicates the platform query failed so installation state is unknown. */
  installed: boolean | null;
  running: ServiceRunningState;
  platform: NodeJS.Platform;
  /** PATH snapshot parsed from the active service file on macOS/Linux (if present). */
  envPath?: string;
  configPath: string;
  targetPath: string;
  lingerEnabled?: boolean;
  lingerWarning?: string;
  /** Raw platform status output and diagnostics. */
  detail?: string;
}

/** Parse OS status command output into `running`, `stopped`, or `unknown`. */
function parseRunningState(platform: NodeJS.Platform, result: { code: number | null; stdout: string; stderr: string; timedOut?: boolean }, darwinLabel: string): ServiceRunningState {
  if (result.timedOut === true) return 'unknown';
  const text = `${result.stdout}\n${result.stderr}`.trim();
  if (platform === 'linux') {
    const state = result.stdout.trim();
    if (result.code === 0 && state === 'active') return 'running';
    if (state === 'inactive' || state === 'failed' || state === 'dead') return 'stopped';
    return 'unknown';
  }
  if (platform === 'darwin') {
    if (/could not find|no such process/i.test(text)) return 'stopped';
    if (result.code !== 0) return 'unknown';
    if (/"PID"\s*=\s*\d+|pid\s*=\s*\d+|state\s*=\s*running/.test(text)) return 'running';
    const row = text
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.endsWith(darwinLabel));
    if (row !== undefined) {
      const pidField = row.split('\t').map((f) => f.trim()).filter((f) => f !== '')[0] ?? '-';
      if (/^\d+$/.test(pidField)) return 'running';
      return 'stopped';
    }
    return 'unknown';
  }
  if (platform === 'win32') {
    // `schtasks` emits localized status labels; match native Windows output.
    if (result.code !== 0) return 'unknown';
    if (/正在运行|Running/i.test(text) && !/Ready|就绪/i.test(text)) return 'running';
    if (/Ready|就绪/i.test(text)) return 'stopped';
    return 'unknown';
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
  const { exec, desc } = prepareServiceOperation(readOnlySpecOptionsOf(cliEntryPath, dataDir, profile, options), options);
  const base = { platform: desc.platform, configPath: desc.configPath, targetPath: desc.targetPath };

  const hostTargetPath = toHostFsPath(desc.targetPath, desc.platform);
  const targetExists = await fsp
    .stat(hostTargetPath)
    .then(() => true)
    .catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw new Error(`failed to stat platform service file (${desc.targetPath}): ${error instanceof Error ? error.message : String(error)}`);
    });

  const diagnostics: string[] = [];
  let envPath: string | undefined;
  if (targetExists && (desc.platform === 'darwin' || desc.platform === 'linux')) {
    try {
      const rawContent = await fsp.readFile(hostTargetPath, 'utf8');
      envPath = parseInstalledEnvPath(desc.platform, rawContent);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        diagnostics.push(
          `failed to read active service file (${desc.targetPath}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  const result = await exec.run(desc.statusCmd[0]!, desc.statusCmd.slice(1));
  const detail = `${result.stdout}${result.stderr}`.trim();
  const running = parseRunningState(desc.platform, result, profile.darwinLabel);
  const linuxState = desc.platform === 'linux' ? result.stdout.trim() : '';
  const missing = /could not find|not found|no such process|cannot find|找不到|不存在/i.test(detail);
  const installed: boolean | null = desc.platform === 'linux'
    ? targetExists
    : result.code === 0 ? true : missing ? false : null;
  if (desc.platform === 'linux' && result.timedOut !== true && result.code !== null && LINUX_TRANSITIONAL_STATES.has(linuxState)) {
    diagnostics.push(`service is in transitional state "${linuxState}" (check "journalctl --user -u ${profile.linuxUnit}" for restart loops)`);
  } else if (result.code === null || result.timedOut === true || (result.code !== 0 && running === 'unknown')) {
    diagnostics.push(`status query command failed: ${describeFailure(desc.statusCmd, result)}`);
  }
  if (!targetExists && result.code === 0) {
    diagnostics.push(`platform reports service exists, but active unit file is missing (${desc.targetPath})`);
  }

  const linger =
    desc.platform === 'linux' && installed === true
      ? await checkLinuxLinger({
          platform: desc.platform,
          ...(options.lingerDir !== undefined ? { lingerDir: options.lingerDir } : {}),
          ...(options.lingerUsername !== undefined ? { username: options.lingerUsername } : {}),
        })
      : undefined;

  return {
    installed,
    running,
    ...(envPath !== undefined ? { envPath } : {}),
    ...(linger !== undefined
      ? {
          lingerEnabled: linger.enabled,
          ...(linger.warning !== undefined ? { lingerWarning: linger.warning } : {}),
        }
      : {}),
    ...base,
    ...(diagnostics.length > 0 ? { detail: [detail, ...diagnostics].filter((s) => s !== '').join('\n') } : detail !== '' ? { detail } : {}),
  };
}
