/**
 * Doctor target path rule shared by the kernel HTTP / `core:plugins.doctor` target resolvers and the
 * `@helmx/plugin-build` static doctor (browser-safe: judged by the path's own form only).
 *
 * A doctor target directory must be a cross-platform absolute path: POSIX `/`, Windows drive
 * `^[a-zA-Z]:[\\/]`, or full UNC `\\\\server\\share` (see `isAbsoluteTargetPath`), without `..`
 * traversal segments (split on both `/` and `\`). Invalid paths fail explicitly with
 * `HelmxError('validation_error', 400)` so one rule governs every entry point.
 */
import { HelmxError } from './error.js'
import { isAbsoluteTargetPath } from './target-path.js'

/** Validates a doctor target directory path; `field` names the input field (e.g. `'dir'` / `'path'`) for diagnostics. */
export function assertDoctorTargetDir(dir: string, field: string): void {
  if (!isAbsoluteTargetPath(dir) || dir.split(/[\\/]/).includes('..')) {
    throw new HelmxError(
      'validation_error',
      `Doctor target '${field}' must be a cross-platform absolute directory path without '..' segments (starting with '/' or drive letter): ${dir}`,
      400,
      { dir },
    )
  }
}
