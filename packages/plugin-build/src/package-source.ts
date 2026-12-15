/**
 * External plugin package source grammar parser (`npm:<spec>`, `git:<repo>[@<ref>][#<subdir>]`,
 * `https://...`, and local absolute or `./` / `../` paths).
 */
import { resolve } from 'node:path';
import { HelmxError, isAbsoluteTargetPath, isReservedPluginNamespace, type PluginPackageSource } from '@helmx/protocol';

const badSource = (msg: string, raw: string, extra?: Record<string, unknown>) =>
  new HelmxError('validation_error', msg, 400, { raw, ...extra });

function assertNpmSpec(spec: string, raw: string): void {
  const fail = (detail: string) => badSource(`Invalid npm specifier (${detail}): ${spec}`, raw, { spec });
  if (!spec || !/^\S+$/.test(spec) || /[\x00-\x1f\x7f]/.test(spec)) throw fail('empty, whitespace, or control character');
  if (spec.startsWith('-')) throw fail('cannot start with "-"');
  if (isReservedPluginNamespace(spec) || /^(?:builtin|core)%3a/i.test(spec)) throw fail('cannot use reserved builtin: or core: namespace');
  if (spec.includes('\\') || spec.includes('..')) throw fail('contains backslash or ".." traversal');
  if (spec.includes(':')) throw fail('URL/file/protocol schemes are not allowed');
  if (/^[/.~_]/.test(spec)) throw fail('local paths are not allowed');
  if (spec.startsWith('@')) {
    const slash = spec.indexOf('/');
    if (slash <= 1 || slash === spec.length - 1) throw fail('expected @scope/name');
    const rest = spec.slice(slash + 1);
    if (rest.includes('/')) throw fail('unexpected "/" after package name');
    const pkgName = rest.split('@')[0] ?? '';
    if (!pkgName || pkgName.startsWith('.') || pkgName.startsWith('_')) throw fail('invalid scoped package name');
    return;
  }
  if (spec.includes('/')) throw fail('unscoped package name cannot contain "/"');
  if (!(spec.split('@')[0] ?? '')) throw fail('missing package name');
}

function assertGitRepo(repo: string, raw: string): void {
  const fail = (detail: string) => badSource(`Invalid git repository address (${detail}): ${repo}`, raw, { repo });
  if (!repo) throw fail('empty address');
  if (repo.includes('\\') || repo.includes('\0')) throw fail('contains backslash or NUL');
  if (/\s/.test(repo)) throw fail('contains whitespace');
  if (repo.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(repo) || repo.startsWith('\\\\')) {
    throw fail('absolute path (pass local plugin paths directly without git:)');
  }
  if (repo.includes('..')) throw fail('contains .. segment');
  if (/^http:\/\//i.test(repo)) throw fail('plaintext http:// (use https)');
  if (/^file:/i.test(repo)) throw fail('file: protocol');
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(repo)) {
    if (!/^https:\/\//i.test(repo)) throw fail('only https:// is allowed (use user@host:path for SCP)');
    let parsed: URL;
    try {
      parsed = new URL(repo);
    } catch {
      throw fail('unparseable URL');
    }
    if (!parsed.hostname.trim()) throw fail('missing hostname');
    return;
  }
  const scp = /^([a-zA-Z0-9._~-]+@)?([a-zA-Z0-9._~-]+(?::\d+)?):(.+)$/.exec(repo);
  if (scp) {
    if (!scp[3] || scp[3].startsWith('/')) throw fail('invalid SCP path segment');
    return;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(repo)) throw fail('unknown protocol');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._~-]*\/[a-zA-Z0-9._~\/:@!$'()*+,;%=-]+$/.test(repo)) {
    throw fail('expected https URL, SCP user@host:path, or host/path');
  }
}

function assertRelativeSubdir(subdir: string, label: string, raw: string): void {
  if (!subdir || subdir.startsWith('/') || subdir.includes('..') || subdir.includes('\\')) {
    throw badSource(`${label} subdirectory must be a relative path inside the repository: ${raw}`, raw);
  }
}

function splitGitTail(rest: string, raw: string): { repo: string; ref?: string; subdirectory?: string } {
  const hashIdx = rest.indexOf('#');
  const subdirectory = hashIdx >= 0 ? rest.slice(hashIdx + 1) : undefined;
  let head = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
  if (subdirectory !== undefined) {
    if (!subdirectory) throw badSource(`Git source subdirectory is empty (expected path after '#'): ${raw}`, raw);
    if (subdirectory.includes('#')) throw badSource(`Git source contains multiple '#' characters (only one subdirectory fragment is allowed): ${raw}`, raw);
    assertRelativeSubdir(subdirectory, 'Git source', raw);
  }
  let ref: string | undefined;
  const firstColon = head.indexOf(':');
  const atIdx = head.lastIndexOf('@');
  if (atIdx > 0 && (firstColon < 0 || atIdx > firstColon)) {
    ref = head.slice(atIdx + 1);
    head = head.slice(0, atIdx);
    if (!ref) throw badSource(`Git source ref is empty (expected branch/tag/commit after '@'): ${raw}`, raw);
    if (ref.includes('#')) throw badSource(`Invalid git source ref (cannot contain '#'): ${raw}`, raw);
  }
  if (!head) throw badSource(`Git source is missing repository address: ${raw}`, raw);
  return { repo: head, ref, subdirectory };
}

function findTrailingRefAt(repo: string): number {
  try {
    const { pathname } = new URL(repo);
    const at = pathname.lastIndexOf('@');
    if (at < 0 || pathname.slice(at + 1).includes('/')) return -1;
    const beforePath = repo.lastIndexOf(pathname);
    return beforePath < 0 ? -1 : beforePath + at;
  } catch {
    return -1;
  }
}

export function parsePluginSource(raw: string, cwd: string): PluginPackageSource {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new HelmxError('validation_error', 'Plugin package source must be a non-empty string', 400);
  }
  if (raw !== raw.trim()) throw badSource(`Plugin package source cannot have leading or trailing whitespace: ${raw}`, raw);
  if (isReservedPluginNamespace(raw) || /^(?:builtin|core)%3a/i.test(raw)) {
    throw badSource(
      `Plugin package source cannot use reserved builtin: or core: namespace (built-in plugins and kernel core namespaces are not package-managed): ${raw}`,
      raw,
    );
  }
  if (raw.startsWith('file://')) {
    throw badSource(`file:// URLs are not supported (pass an absolute path or ./ ../ relative path directly): ${raw}`, raw);
  }
  if (raw.startsWith('npm:')) {
    const spec = raw.slice(4);
    assertNpmSpec(spec, raw);
    return { kind: 'npm', raw, spec };
  }
  if (raw.startsWith('git+')) {
    throw badSource(`git+ URL scheme is not supported (use git:<repo>[@<ref>] or https Git URL): ${raw}`, raw);
  }
  if (raw.startsWith('git:')) {
    const parsed = splitGitTail(raw.slice(4), raw);
    assertGitRepo(parsed.repo, raw);
    return { kind: 'git', raw, ...parsed };
  }
  if (/^https:\/\//i.test(raw)) {
    const hashIdx = raw.indexOf('#');
    let repo = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
    const fragment = hashIdx >= 0 ? raw.slice(hashIdx + 1) : undefined;
    let ref: string | undefined;
    let subdirectory: string | undefined;
    if (fragment !== undefined) {
      const parts = fragment.split('#');
      if (parts.length > 2) throw badSource(`Git URL has too many '#' fragments (at most ref and subdirectory): ${raw}`, raw);
      if (parts.length === 2) {
        if (!parts[0]) throw badSource(`Git URL ref is empty: ${raw}`, raw);
        ref = parts[0];
        subdirectory = parts[1];
      } else if (fragment.includes('/')) {
        subdirectory = fragment;
      } else {
        ref = fragment;
      }
      if (subdirectory !== undefined) assertRelativeSubdir(subdirectory, 'Git URL', raw);
    }
    const atOutsideUser = findTrailingRefAt(repo);
    if (atOutsideUser >= 0) {
      if (ref !== undefined) throw badSource(`Git URL cannot specify both '#ref' and '@ref': ${raw}`, raw);
      ref = repo.slice(atOutsideUser + 1);
      repo = repo.slice(0, atOutsideUser);
      if (!ref || ref.includes('/')) throw badSource(`Invalid trailing @ref in git URL: ${raw}`, raw);
    }
    assertGitRepo(repo, raw);
    return { kind: 'git', raw, repo, ref, subdirectory };
  }
  if (isAbsoluteTargetPath(raw) || raw.startsWith('./') || raw.startsWith('../')) {
    const resolved = resolve(cwd, raw);
    if (resolved.includes('\0')) throw badSource(`Local path contains illegal character: ${raw}`, raw);
    return { kind: 'local', raw, path: resolved };
  }
  if (/^http:\/\//i.test(raw)) {
    throw badSource(`Plaintext http:// git URLs are not supported (use https or git:): ${raw}`, raw);
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    throw badSource(`Unsupported plugin package protocol (expected npm:, git:, https Git URL, or local path): ${raw}`, raw);
  }
  throw badSource(
    `Unrecognized plugin package source: ${raw} (expected npm:<spec>, git:<repo>[@<ref>], https Git URL, or local absolute/relative path)`,
    raw,
  );
}
