export const DEFAULT_PRODUCT_SLUG = "stockbill";
export const TRIAL_DAYS = 14;
export const DEFAULT_OFFLINE_GRACE_DAYS = 14;
export const UNVERIFIED_NOTICE_DAYS = 60;

/**
 * Shared display-only helpers. All license verification, checksum validation,
 * and state decisions live strictly in the Electron main process.
 */
export function normalizeLicenseKey(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, "");
}

/** Shows only the last 4 characters of a license key for safe UI display. */
export function maskLicenseKeyLast4(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const normalized = normalizeLicenseKey(raw).replace(/-/g, "");
  if (normalized.length < 4) return "••••";
  return normalized.slice(-4);
}

/** Backward-compatible alias for displaying a masked license key. */
export function maskLicenseKey(raw: string | null | undefined): string | null {
  const last4 = maskLicenseKeyLast4(raw);
  return last4 ? `••••-••••-${last4}` : null;
}

export interface LeaseEntitlementsLike {
  features?: Record<string, boolean> | string[] | null;
  limits?: Record<string, unknown> | null;
}

export function hasFeature(
  lease: LeaseEntitlementsLike | null | undefined,
  key: string,
): boolean {
  if (!lease?.features) return false;
  if (Array.isArray(lease.features)) {
    return lease.features.includes(key);
  }
  return Boolean(lease.features[key]);
}

export function getLimit<T = number>(
  lease: LeaseEntitlementsLike | null | undefined,
  key: string,
): T | undefined {
  if (!lease?.limits || !(key in lease.limits)) {
    return undefined;
  }
  const value = lease.limits[key];
  if (value === null || value === undefined) {
    return undefined;
  }
  return value as T;
}
