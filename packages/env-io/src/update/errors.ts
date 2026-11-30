/**
 * Error contracts shared by every consumer of the update engine.
 *
 * Both classes are part of the cross-process contract: `@helmx/node` maps
 * `UpgradeRejectedError` to RPC `invalid` / 4xx and walks `cause` chains for
 * `UpgradeCommitUnconfirmedError` to decide "never roll back". Consumers must import
 * them from this package only, so a single process never holds two module copies
 * (duplicate classes would break `instanceof` identity checks).
 */

/** Policy/input rejection (callers map to 4xx / RPC `invalid`). */
export class UpgradeRejectedError extends Error {}

export interface UpgradeCooldownDetails {
  readonly version: string;
  readonly blockedAt: string;
  readonly retryAfterMs: number;
}

/**
 * Failure-cooldown rejection (subclass of `UpgradeRejectedError` so callers catching
 * `UpgradeRejectedError` remain valid while RPC/Hub layers can inspect `retryAfterMs`).
 */
export class UpgradeCooldownError extends UpgradeRejectedError {
  readonly version: string;
  readonly blockedAt: string;
  readonly retryAfterMs: number;

  constructor(message: string, details: UpgradeCooldownDetails) {
    super(message);
    this.version = details.version;
    this.blockedAt = details.blockedAt;
    this.retryAfterMs = details.retryAfterMs;
  }
}

/**
 * Thrown when `activate` was written to the candidate IPC channel, so the candidate may have already
 * committed upstream while local confirmation was lost. Callers must NOT abort or roll back.
 */
export class UpgradeCommitUnconfirmedError extends Error {}
