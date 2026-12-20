import type {
  ActivateLicenseInput,
  ChooseOfflineLicenseResult,
  ImportOfflineLicenseInput,
  LicenseLeaseSummaryDto,
  LicenseStateDto,
  SaveLicenseConfigInput,
} from "@shared/ipc/license";
import {
  DEFAULT_OFFLINE_GRACE_DAYS,
  DEFAULT_PRODUCT_SLUG,
  TRIAL_DAYS,
  maskLicenseKey,
  maskLicenseKeyLast4,
} from "@shared/license";
import type { MockModule } from "../mockApi";
import { requireOwnerRole } from "./auth";

const TRIAL_KEY = "stockbill:mock:trialStart";
const LEASE_KEY = "stockbill:mock:licenseLease";
const DEVICE_ID_KEY = "stockbill:mock:deviceId";

interface MockStoredLease {
  licenseKey: string | null;
  planName: string;
  planCode: string;
  tier: string;
  source: "online" | "offline_file";
  activatedAt: string;
  issuedAt: string;
  lastVerifiedAt: string;
  updatesUntil: string | null;
  leaseExpiresAt: string;
  licenseExpiresAt: string | null;
  offlineGraceDays: number;
  features: string[];
  limits: Record<string, number | string | boolean>;
  seatsUsed: number;
  seatsTotal: number;
}

function getDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY);
    if (existing) return existing;
    const generated = "web" + Math.random().toString(16).slice(2, 18).padEnd(16, "0");
    localStorage.setItem(DEVICE_ID_KEY, generated);
    return generated;
  } catch {
    return "web-preview-device-0001";
  }
}

function getOrStartTrial(): string {
  try {
    const existing = localStorage.getItem(TRIAL_KEY);
    if (existing) return existing;
    const now = new Date().toISOString();
    localStorage.setItem(TRIAL_KEY, now);
    return now;
  } catch {
    return new Date().toISOString();
  }
}

function readLease(): MockStoredLease | null {
  try {
    const raw = localStorage.getItem(LEASE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as MockStoredLease;
  } catch {
    return null;
  }
}

function buildState(): LicenseStateDto {
  const deviceId = getDeviceId();
  const stored = readLease();
  const trialStartedAt = getOrStartTrial();
  const trialEndsMs = Date.parse(trialStartedAt) + TRIAL_DAYS * 86_400_000;
  const trialEndsAt = new Date(trialEndsMs).toISOString();
  const trialDaysRemaining = Math.max(0, Math.ceil((trialEndsMs - Date.now()) / 86_400_000));

  if (!stored) {
    return {
      status: trialDaysRemaining > 0 ? "trial" : "read-only",
      readOnly: trialDaysRemaining <= 0,
      reason: trialDaysRemaining > 0 ? null : "EXPIRED",
      message:
        trialDaysRemaining > 0
          ? `Trial active: ${trialDaysRemaining} days remaining.`
          : "Your 14-day trial has ended.",
      deviceId,
      trialStartedAt,
      trialEndsAt,
      trialDaysRemaining,
      lease: null,
      keyLast4: null,
      hasStoredKey: false,
      lastCheckedAt: null,
      lastError: null,
      updatesUntil: null,
      unverifiedDays: 0,
      showUnverifiedNotice: false,
      isTerminal: false,
      config: {
        serverUrl: "",
        productSlug: DEFAULT_PRODUCT_SLUG,
        keyringCount: 0,
        configured: false,
        buildManaged: false,
      },
    };
  }

  const keyLast4 = maskLicenseKeyLast4(stored.licenseKey);
  const lease: LicenseLeaseSummaryDto = {
    planName: stored.planName,
    planCode: stored.planCode,
    tier: stored.tier,
    keyLast4,
    licenseKeyMasked: maskLicenseKey(stored.licenseKey),
    deviceId,
    productSlug: DEFAULT_PRODUCT_SLUG,
    activatedAt: stored.activatedAt,
    issuedAt: stored.issuedAt,
    updatesUntil: stored.updatesUntil,
    licenseExpiresAt: stored.licenseExpiresAt,
    leaseExpiresAt: stored.leaseExpiresAt,
    offlineGraceDays: stored.offlineGraceDays,
    lastVerifiedAt: stored.lastVerifiedAt,
    unverifiedDays: 0,
    showUnverifiedNotice: false,
    reason: "OK",
    source: stored.source,
    features: stored.features,
    limits: stored.limits,
    seatsUsed: stored.seatsUsed,
    seatsTotal: stored.seatsTotal,
    keyId: "preview-key",
  };

  return {
    status: "licensed",
    readOnly: false,
    reason: "OK",
    message: null,
    deviceId,
    trialStartedAt,
    trialEndsAt,
    trialDaysRemaining,
    lease,
    keyLast4,
    hasStoredKey: Boolean(stored.licenseKey),
    lastCheckedAt: stored.lastVerifiedAt,
    lastError: null,
    updatesUntil: stored.updatesUntil,
    unverifiedDays: 0,
    showUnverifiedNotice: false,
    isTerminal: false,
    config: {
      serverUrl: "",
      productSlug: DEFAULT_PRODUCT_SLUG,
      keyringCount: 1,
      configured: true,
      buildManaged: false,
    },
  };
}

const licenseMock: MockModule = {
  "license:getState": (): LicenseStateDto => buildState(),

  "license:saveConfig": (payload: unknown): LicenseStateDto => {
    requireOwnerRole();
    void (payload as SaveLicenseConfigInput);
    return buildState();
  },

  "license:activate": (payload: unknown): LicenseStateDto => {
    const input = payload as ActivateLicenseInput;
    const key = input.licenseKey.trim().toUpperCase();
    if (!key) {
      throw { code: "VALIDATION", message: "License key is required." };
    }
    const now = new Date();
    const nextYear = new Date(now.getTime() + 365 * 86_400_000).toISOString().slice(0, 10);
    const lease: MockStoredLease = {
      licenseKey: key,
      planName: "Shop Perpetual",
      planCode: "SHOP",
      tier: "standard",
      source: "online",
      activatedAt: now.toISOString(),
      issuedAt: now.toISOString(),
      lastVerifiedAt: now.toISOString(),
      updatesUntil: nextYear,
      leaseExpiresAt: new Date(now.getTime() + DEFAULT_OFFLINE_GRACE_DAYS * 86_400_000).toISOString(),
      licenseExpiresAt: null,
      offlineGraceDays: DEFAULT_OFFLINE_GRACE_DAYS,
      features: ["pos", "inventory", "lan_sync"],
      limits: { max_devices: 2 },
      seatsUsed: 1,
      seatsTotal: 2,
    };
    localStorage.setItem(LEASE_KEY, JSON.stringify(lease));
    return buildState();
  },

  "license:validate": (): LicenseStateDto => buildState(),

  "license:deactivate": (): LicenseStateDto => {
    requireOwnerRole();
    localStorage.removeItem(LEASE_KEY);
    return buildState();
  },

  "license:chooseOfflineFile": (): ChooseOfflineLicenseResult => ({ canceled: true }),

  "license:importOfflineFile": (payload: unknown): LicenseStateDto => {
    const input = payload as ImportOfflineLicenseInput;
    if (!input.content.trim()) {
      throw { code: "VALIDATION", message: "License file content is empty." };
    }
    const now = new Date();
    const nextYear = new Date(now.getTime() + 365 * 86_400_000).toISOString().slice(0, 10);
    const lease: MockStoredLease = {
      licenseKey: null,
      planName: "Offline License",
      planCode: "OFFLINE",
      tier: "standard",
      source: "offline_file",
      activatedAt: now.toISOString(),
      issuedAt: now.toISOString(),
      lastVerifiedAt: now.toISOString(),
      updatesUntil: nextYear,
      leaseExpiresAt: nextYear,
      licenseExpiresAt: null,
      offlineGraceDays: DEFAULT_OFFLINE_GRACE_DAYS,
      features: ["pos", "inventory"],
      limits: { max_devices: 1 },
      seatsUsed: 1,
      seatsTotal: 1,
    };
    localStorage.setItem(LEASE_KEY, JSON.stringify(lease));
    return buildState();
  },
};

export default licenseMock;
