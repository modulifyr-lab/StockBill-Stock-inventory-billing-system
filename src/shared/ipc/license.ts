export type LicenseStatus =
  | "trial"
  | "licensed"
  | "licensed-unverified"
  | "updates-expired"
  | "read-only"
  | "unlicensed";

export type LicenseReason =
  | "OK"
  | "EXPIRED"
  | "REVOKED"
  | "SUSPENDED"
  | "SEAT_LIMIT"
  | "UNKNOWN_KEY"
  | "PRODUCT_MISMATCH"
  | "KEY_FORMAT"
  | "DEVICE_NOT_ACTIVATED"
  | "RATE_LIMITED"
  | "SERVER_ERROR";

export type LicenseSource = "online" | "offline_file";

export interface LicenseConfigDto {
  serverUrl: string;
  productSlug: string;
  /** Number of public keys currently loaded in the build/override keyring. */
  keyringCount: number;
  configured: boolean;
  /** True when server URL / keyring come from build-time configuration. */
  buildManaged: boolean;
}

export interface SaveLicenseConfigInput {
  serverUrl?: string;
  productSlug?: string;
  ed25519PublicKeyBase64?: string;
}

export interface LicenseLeaseSummaryDto {
  planName: string | null;
  planCode: string | null;
  tier: string | null;
  keyLast4: string | null;
  licenseKeyMasked: string | null;
  deviceId: string | null;
  productSlug: string | null;
  activatedAt: string | null;
  issuedAt: string | null;
  updatesUntil: string | null;
  licenseExpiresAt: string | null;
  leaseExpiresAt: string | null;
  offlineGraceDays: number;
  lastVerifiedAt: string | null;
  unverifiedDays: number;
  showUnverifiedNotice: boolean;
  reason: LicenseReason | null;
  source: LicenseSource;
  features: string[];
  limits: Record<string, number | string | boolean>;
  seatsUsed: number | null;
  seatsTotal: number | null;
  keyId: string | null;
}

export interface LicenseStateDto {
  status: LicenseStatus;
  readOnly: boolean;
  reason: LicenseReason | null;
  message: string | null;
  deviceId: string;
  trialStartedAt: string | null;
  trialEndsAt: string | null;
  trialDaysRemaining: number | null;
  lease: LicenseLeaseSummaryDto | null;
  keyLast4: string | null;
  hasStoredKey: boolean;
  lastCheckedAt: string | null;
  lastError: string | null;
  updatesUntil: string | null;
  unverifiedDays: number;
  showUnverifiedNotice: boolean;
  isTerminal: boolean;
  config: LicenseConfigDto;
}

export interface ActivateLicenseInput {
  licenseKey: string;
  deviceName?: string;
}

export interface ImportOfflineLicenseInput {
  content: string;
  filename?: string;
}

export interface ChooseOfflineLicenseResult {
  canceled: boolean;
  filename?: string;
  content?: string;
}

export interface LicenseChannels {
  "license:getState": { in: void; out: LicenseStateDto };
  "license:saveConfig": { in: SaveLicenseConfigInput; out: LicenseStateDto };
  "license:activate": { in: ActivateLicenseInput; out: LicenseStateDto };
  "license:validate": { in: void; out: LicenseStateDto };
  "license:deactivate": { in: void; out: LicenseStateDto };
  "license:chooseOfflineFile": { in: void; out: ChooseOfflineLicenseResult };
  "license:importOfflineFile": { in: ImportOfflineLicenseInput; out: LicenseStateDto };
}
