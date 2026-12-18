/** Match exhausted allocation, including gateways that drop the upstream error code. */
export function isModelQuotaExhausted(message: string | undefined): boolean {
  return message !== undefined && /\binsufficient_quota\b|"code"\s*:\s*"?1308(?![0-9])|\b(?:quota exceeded|out of its allowance|out of budget|monthly usage limit reached)\b|已达到\s*\d+\s*小时的使用上限|\b(?:GoUsageLimitError|FreeUsageLimitError|subscription_sharing_(?:usage_limit_exceeded|workplace_individual_usage_limit_exceeded))\b/i.test(message)
}
