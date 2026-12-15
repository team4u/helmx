/** Strict SemVer & npm dist-tag gates wrapping `@helmx/protocol` with `UpgradeRejectedError`. */
import { compareStrictSemver, isStrictSemver, stripSemverVPrefix } from '@helmx/protocol';
import { UpgradeRejectedError } from './errors.js';

export { compareStrictSemver, isStrictSemver };

const DIST_TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function assertStrictSemver(input: string, label = 'version'): string {
  if (!isStrictSemver(input)) {
    throw new UpgradeRejectedError(
      `invalid SemVer version (${label}): "${input}" (expected strict x.y.z[-pre][+build] without v prefix)`,
    );
  }
  return input;
}

export function compareSemver(a: string, b: string): number {
  assertStrictSemver(a, 'a');
  assertStrictSemver(b, 'b');
  return compareStrictSemver(a, b);
}

export const normalizeTargetVersion = (input: string): string =>
  assertStrictSemver(stripSemverVPrefix(input), 'targetVersion');

export function assertDistTag(tag: string, label = 'dist-tag'): string {
  if (!DIST_TAG_PATTERN.test(tag)) {
    throw new UpgradeRejectedError(
      `invalid ${label}: "${tag}" (expected a single npm dist-tag segment such as "latest" or "beta")`,
    );
  }
  if (isStrictSemver(tag)) {
    throw new UpgradeRejectedError(
      `invalid ${label}: "${tag}" looks like a version, not a dist-tag (request the exact version instead)`,
    );
  }
  return tag;
}
