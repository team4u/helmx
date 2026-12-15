/** Shared update-engine error contracts (single module copy for `instanceof` checks). */
export class UpgradeRejectedError extends Error {}

export interface UpgradeCooldownDetails {
  readonly version: string;
  readonly blockedAt: string;
  readonly retryAfterMs: number;
}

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

export class UpgradeCommitUnconfirmedError extends Error {}
