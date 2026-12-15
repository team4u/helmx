/**
 * Unified lexical target-path resolution primitive (shared by file APIs and exec).
 */
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileError, err, ok, type Result as SdkResult } from '@earendil-works/pi-durable/env';
import { normalizeTargetPath, type TargetPlatform } from '@helmx/protocol';

export function resolveTargetPath(
  cwd: string,
  path: string,
  platform: TargetPlatform,
): SdkResult<string, FileError> {
  let normalized = path;
  if (normalized === '~') {
    normalized = homedir();
  } else if (normalized.startsWith('~/') || (platform === 'win32' && normalized.startsWith('~\\'))) {
    normalized = (platform === 'win32' ? win32.join : posix.join)(homedir(), normalized.slice(2));
  } else if (normalized.startsWith('file://')) {
    try {
      normalized = fileURLToPath(normalized, { windows: platform === 'win32' });
    } catch {
      // Keep malformed URLs as plain paths so filesystem methods preserve their non-throwing contract.
    }
  }
  const rules = platform === 'win32' ? win32 : posix;
  const target = normalizeTargetPath(normalized, platform === 'win32' ? 'win32' : 'posix');
  if (!target.ok) {
    return err(new FileError('invalid', platform === 'win32' ? target.reason : 'Invalid POSIX target path', path));
  }
  if (rules.isAbsolute(target.path)) return ok(rules.resolve(target.path));
  const base = normalizeTargetPath(cwd, platform === 'win32' ? 'win32' : 'posix');
  if (!base.ok) {
    return err(
      new FileError(
        'invalid',
        platform === 'win32' ? `Failed to resolve session cwd: ${base.reason}` : 'Invalid POSIX target path',
        path,
      ),
    );
  }
  return ok(rules.resolve(base.path, target.path));
}
