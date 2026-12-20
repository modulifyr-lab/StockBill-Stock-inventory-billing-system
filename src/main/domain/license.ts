import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import type {
  LicenseLeaseSummaryDto,
  LicenseReason,
  LicenseSource,
  LicenseStatus,
} from "@shared/ipc/license";
import {
  DEFAULT_OFFLINE_GRACE_DAYS,
  TRIAL_DAYS,
  UNVERIFIED_NOTICE_DAYS,
  maskLicenseKey,
  maskLicenseKeyLast4,
  normalizeLicenseKey,
} from "@shared/license";
import type { KeyringEntry } from "../license/buildConfig";

export { maskLicenseKey, maskLicenseKeyLast4 };

/** SPKI DER header for a raw 32-byte Ed25519 public key (RFC 8410). */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export const DAY_MS = 24 * 60 * 60 * 1000;
export const LICENSE_KEY_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const ALPHABET_RE = new RegExp(`^[${LICENSE_KEY_ALPHABET}]+$`);

const KNOWN_REASONS = new Set<LicenseReason>([
  "OK",
  "EXPIRED",
  "REVOKED",
  "SUSPENDED",
  "SEAT_LIMIT",
  "UNKNOWN_KEY",
  "PRODUCT_MISMATCH",
  "KEY_FORMAT",
  "DEVICE_NOT_ACTIVATED",
  "RATE_LIMITED",
  "SERVER_ERROR",
]);

export function mapPlatform(nodePlatform: NodeJS.Platform = process.platform): "windows" | "macos" | "linux" {
  if (nodePlatform === "win32") return "windows";
  if (nodePlatform === "darwin") return "macos";
  return "linux";
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed.replace(/\/+$/, "");
}

/** Validates that a license server URL uses http or https without embedded credentials. */
export function isValidLicenseServerUrl(raw: string): boolean {
  const normalized = normalizeServerUrl(raw);
  if (!normalized) return false;
  try {
    const url = new URL(normalized);
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    if (!url.hostname) return false;
    if (url.username || url.password) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Computes the 4-character checksum for a 6-segment key prefix:
 * SHA-256("LIC-CHK-v1:" + first6.join("-")), first 4 bytes mapped modulo alphabet length.
 */
export function computeLicenseChecksum(firstSixSegments: readonly string[]): string {
  const digest = createHash("sha256")
    .update(`LIC-CHK-v1:${firstSixSegments.join("-")}`, "utf8")
    .digest();
  let checksum = "";
  for (let i = 0; i < 4; i++) {
    const byte = digest[i] ?? 0;
    checksum += LICENSE_KEY_ALPHABET[byte % LICENSE_KEY_ALPHABET.length];
  }
  return checksum;
}

/**
 * Validates the 7-segment StockBill license key format and SHA-256 checksum locally
 * before making any network request:
 * PREFIX-PLAN-XXXX-XXXX-XXXX-XXXX-CHECK
 */
export function validateLicenseKeyFormat(raw: string): {
  valid: boolean;
  normalized: string;
  reason?: string;
} {
  const normalized = normalizeLicenseKey(raw);
  if (!normalized) {
    return { valid: false, normalized, reason: "License key is required." };
  }
  const parts = normalized.split("-");
  if (parts.length !== 7) {
    return {
      valid: false,
      normalized,
      reason: "Enter a 7-part license key (PREFIX-PLAN-XXXX-XXXX-XXXX-XXXX-CHECK).",
    };
  }
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i] ?? "";
    if (i < 2) {
      if (seg.length < 2 || seg.length > 10 || !ALPHABET_RE.test(seg)) {
        return {
          valid: false,
          normalized,
          reason: "License key contains invalid characters.",
        };
      }
    } else if (seg.length !== 4 || !ALPHABET_RE.test(seg)) {
      return {
        valid: false,
        normalized,
        reason: "Each of the last 5 key segments must be 4 valid characters.",
      };
    }
  }
  const expectedChecksum = computeLicenseChecksum(parts.slice(0, 6));
  if (parts[6] !== expectedChecksum) {
    return {
      valid: false,
      normalized,
      reason: "License key checksum does not match. Check for a typo and try again.",
    };
  }
  return { valid: true, normalized };
}

function decodeBase64Flexible(input: string): Buffer | null {
  const cleaned = input.trim().replace(/^ed25519:/i, "").replace(/\s+/g, "");
  if (!cleaned) return null;
  const standard = cleaned.replace(/-/g, "+").replace(/_/g, "/");
  const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4);
  if (!/^[A-Za-z0-9+/]+=*$/.test(padded)) return null;
  const buf = Buffer.from(padded, "base64");
  return buf.length > 0 ? buf : null;
}

/** Parses a 32-byte raw Base64, SPKI DER Base64, or PEM Ed25519 public key. */
export function decodeEd25519PublicKey(keyInput: string): KeyObject | null {
  const trimmed = keyInput.trim();
  if (!trimmed) return null;

  try {
    if (trimmed.includes("BEGIN PUBLIC KEY")) {
      const key = createPublicKey(trimmed);
      return key.asymmetricKeyType === "ed25519" ? key : null;
    }

    const bytes = decodeBase64Flexible(trimmed);
    if (!bytes) return null;

    if (bytes.length === 32) {
      const der = Buffer.concat([ED25519_SPKI_PREFIX, bytes]);
      return createPublicKey({ key: der, format: "der", type: "spki" });
    }

    if (bytes.length === 44 && bytes.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) {
      return createPublicKey({ key: bytes, format: "der", type: "spki" });
    }

    const key = createPublicKey({ key: bytes, format: "der", type: "spki" });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
}

export function isValidEd25519PublicKey(keyInput: string): boolean {
  return decodeEd25519PublicKey(keyInput) !== null;
}

export function verifyEd25519Signature(
  rawPayload: string,
  signatureBase64: string,
  publicKeyInput: string,
): boolean {
  if (!rawPayload || !signatureBase64) return false;
  const publicKey = decodeEd25519PublicKey(publicKeyInput);
  if (!publicKey) return false;
  const sigBytes = decodeBase64Flexible(signatureBase64);
  if (!sigBytes || sigBytes.length !== 64) return false;
  try {
    return verify(null, Buffer.from(rawPayload, "utf8"), publicKey, sigBytes);
  } catch {
    return false;
  }
}

/**
 * Verifies an Ed25519 signature over exact raw response bytes against the embedded public keyring.
 * If `keyId` is specified in the payload, only that key entry is accepted; otherwise all entries are tried.
 */
export function verifySignatureAgainstKeyring(
  rawPayload: string,
  signatureBase64: string,
  keyring: readonly KeyringEntry[],
  keyId?: string | null,
): KeyringEntry | null {
  if (!rawPayload || !signatureBase64 || keyring.length === 0) return null;
  if (keyId) {
    const matched = keyring.find((k) => k.key_id === keyId);
    if (!matched) return null;
    return verifyEd25519Signature(rawPayload, signatureBase64, matched.public_key) ? matched : null;
  }
  for (const entry of keyring) {
    if (verifyEd25519Signature(rawPayload, signatureBase64, entry.public_key)) {
      return entry;
    }
  }
  return null;
}

/** Extracts an Ed25519 signature from either the response header or the JSON body `signature` field. */
export function extractResponseSignature(headerSig: string | null | undefined, rawBody: string): string {
  const fromHeader = (headerSig ?? "").trim();
  if (fromHeader) return fromHeader;
  try {
    const parsed = JSON.parse(rawBody) as { signature?: unknown };
    if (typeof parsed.signature === "string" && parsed.signature.trim()) {
      return parsed.signature.trim();
    }
  } catch {
    // Non-JSON body
  }
  return "";
}

export interface ParsedLeasePayload {
  valid?: boolean;
  code?: string | null;
  reason: LicenseReason | null;
  message?: string | null;
  nonce?: string | null;
  keyId?: string | null;
  activationToken?: string | null;
  productSlug?: string | null;
  deviceId?: string | null;
  licenseKey?: string | null;
  planName?: string | null;
  planCode?: string | null;
  tier?: string | null;
  issuedAt?: string | null;
  updatesUntil?: string | null;
  licenseExpiresAt: string | null;
  leaseExpiresAt: string | null;
  offlineGraceDays: number;
  features: string[];
  limits: Record<string, number | string | boolean>;
  seatsUsed: number | null;
  seatsTotal: number | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function pickString(sources: Record<string, unknown>[], keys: string[]): string | null {
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
  }
  return null;
}

function pickNullableString(sources: Record<string, unknown>[], keys: string[]): string | null {
  for (const source of sources) {
    for (const key of keys) {
      if (!(key in source)) continue;
      const value = source[key];
      if (value === null) return null;
      if (typeof value === "string" && value.trim().length > 0) {
        return value.trim();
      }
    }
  }
  return null;
}

function pickNumber(sources: Record<string, unknown>[], keys: string[]): number | null {
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === "number" && Number.isFinite(value)) return value;
      if (typeof value === "string" && value.trim() !== "") {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
  }
  return null;
}

function pickBoolean(sources: Record<string, unknown>[], keys: string[]): boolean | undefined {
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === "boolean") return value;
    }
  }
  return undefined;
}

function normalizeFeaturesArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  }
  const obj = asRecord(raw);
  if (obj) {
    return Object.entries(obj)
      .filter(([, enabled]) => Boolean(enabled))
      .map(([name]) => name);
  }
  return [];
}

function normalizeLimits(raw: unknown): Record<string, number | string | boolean> {
  const result: Record<string, number | string | boolean> = {};
  const obj = asRecord(raw);
  if (!obj) return result;
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      result[key] = value;
    } else if (typeof value === "string" || typeof value === "boolean") {
      result[key] = value;
    }
  }
  return result;
}

function normalizeReason(raw: string | null): LicenseReason | null {
  if (!raw) return null;
  const upper = raw.trim().toUpperCase() as LicenseReason;
  return KNOWN_REASONS.has(upper) ? upper : null;
}

export function parseLeasePayload(rawPayload: string): ParsedLeasePayload | null {
  let root: unknown;
  try {
    root = JSON.parse(rawPayload);
  } catch {
    return null;
  }
  const rootObj = asRecord(root);
  if (!rootObj) return null;

  const leaseObj = asRecord(rootObj.lease);
  const licenseObj = asRecord(rootObj.license);
  const planObj = asRecord(rootObj.plan) ?? asRecord(leaseObj?.plan) ?? asRecord(licenseObj?.plan);
  const sources = [rootObj, leaseObj, licenseObj, planObj].filter(
    (item): item is Record<string, unknown> => item !== null,
  );

  const rawGrace = pickNumber(sources, ["offline_grace_days", "offlineGraceDays", "grace_days"]);
  const offlineGraceDays =
    rawGrace !== null && rawGrace >= 0 ? Math.min(Math.floor(rawGrace), 3650) : DEFAULT_OFFLINE_GRACE_DAYS;

  const featuresRaw =
    rootObj.features ?? leaseObj?.features ?? licenseObj?.features ?? planObj?.features;
  const limitsRaw =
    rootObj.limits ?? leaseObj?.limits ?? licenseObj?.limits ?? planObj?.limits;

  const reason = normalizeReason(pickString(sources, ["reason", "status"]));
  const planString = typeof rootObj.plan === "string" ? rootObj.plan.trim() : null;

  return {
    valid: pickBoolean(sources, ["valid", "ok"]),
    code: pickString(sources, ["code"]),
    reason,
    message: pickString(sources, ["message", "error"]),
    nonce: pickString(sources, ["nonce"]),
    keyId: pickString(sources, ["key_id", "keyId"]),
    activationToken: pickString(sources, ["activation_token", "activationToken"]),
    productSlug: pickString(sources, ["product", "product_slug", "productSlug"]),
    deviceId: pickString(sources, ["device_id", "deviceId"]),
    licenseKey: pickString(sources, ["license_key", "licenseKey", "key"]),
    planName:
      pickString(sources, ["plan_name", "planName"]) ??
      (planObj ? pickString([planObj], ["name", "title", "code"]) : null) ??
      planString,
    planCode:
      pickString(sources, ["plan_code", "planCode"]) ??
      (planObj ? pickString([planObj], ["code", "slug"]) : null) ??
      planString,
    tier: pickString(sources, ["tier"]),
    issuedAt: pickString(sources, ["issued_at", "issuedAt", "server_time"]),
    updatesUntil: pickNullableString(sources, ["updates_until", "updatesUntil"]),
    licenseExpiresAt: pickNullableString(sources, [
      "license_expires_at",
      "licenseExpiresAt",
      "expires_at",
    ]),
    leaseExpiresAt: pickNullableString(sources, ["lease_expires_at", "leaseExpiresAt"]),
    offlineGraceDays,
    features: normalizeFeaturesArray(featuresRaw),
    limits: normalizeLimits(limitsRaw),
    seatsUsed: pickNumber(sources, ["seats_used", "seatsUsed", "active_devices"]),
    seatsTotal: pickNumber(sources, ["seats_total", "seatsTotal", "max_devices", "seat_limit"]),
  };
}

export interface ParsedOfflineLicFile {
  rawPayload: string;
  signature: string;
}

export function parseOfflineLicFile(content: string): ParsedOfflineLicFile | null {
  const trimmed = content.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const obj = asRecord(parsed);
  if (!obj) return null;
  const signature = pickString([obj], [
    "signature",
    "x_license_signature",
    "xLicenseSignature",
    "sig",
  ]);
  if (!signature) return null;

  const payloadField =
    obj.rawPayload ??
    obj.raw_payload ??
    obj.signed_payload ??
    obj.signedPayload ??
    obj.payload ??
    obj.data ??
    obj.lease;

  if (typeof payloadField === "string" && payloadField.trim().length > 0) {
    return { rawPayload: payloadField, signature };
  }
  if (typeof payloadField === "object" && payloadField !== null) {
    return { rawPayload: JSON.stringify(payloadField), signature };
  }
  return null;
}

export function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  // Date-only values (YYYY-MM-DD) are inclusive through the end of that UTC day.
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso.trim())) {
    const ms = Date.parse(`${iso.trim()}T23:59:59.999Z`);
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Resolves the authoritative trial start timestamp from two independent stores
 * by taking whichever valid date is earlier.
 * Note: this stops casual abuse (like deleting one store), not a determined attacker.
 */
export function resolveEarlierIso(a: string | null | undefined, b: string | null | undefined): string | null {
  const msA = parseIsoMs(a);
  const msB = parseIsoMs(b);
  if (msA === null && msB === null) return null;
  if (msA === null) return new Date(msB!).toISOString();
  if (msB === null) return new Date(msA).toISOString();
  return new Date(Math.min(msA, msB)).toISOString();
}

export function isUpdateAllowedByLicense(
  updatesUntil: string | null | undefined,
  releaseDate: string | null | undefined,
): { allowed: boolean; message: string | null; endedDate: string | null } {
  if (!updatesUntil) {
    return { allowed: true, message: null, endedDate: null };
  }
  const updatesUntilMs = parseIsoMs(updatesUntil);
  if (updatesUntilMs === null) {
    return { allowed: true, message: null, endedDate: null };
  }
  const endedDate = updatesUntil.trim().slice(0, 10);
  if (!releaseDate) {
    return { allowed: true, message: null, endedDate };
  }
  const releaseMs = parseIsoMs(releaseDate);
  if (releaseMs === null) {
    return { allowed: true, message: null, endedDate };
  }
  if (releaseMs > updatesUntilMs) {
    return {
      allowed: false,
      message: `Updates ended on ${endedDate}, renew to get this version.`,
      endedDate,
    };
  }
  return { allowed: true, message: null, endedDate };
}

export interface CachedLeaseRecord {
  rawPayload: string;
  signature: string;
  licenseKey: string | null;
  activationToken: string | null;
  activatedAt: string | null;
  savedAt: string;
  lastVerifiedAt: string;
  source: LicenseSource;
}

export interface EvaluateLicenseMachineInput {
  cached: CachedLeaseRecord | null;
  keyring: readonly KeyringEntry[];
  expectedProductSlug: string;
  expectedDeviceId: string;
  trialStartedAt: string | null;
  terminalSeatLimitReason?: boolean;
  nowMs?: number;
}

export interface EvaluateLicenseMachineResult {
  status: LicenseStatus;
  readOnly: boolean;
  reason: LicenseReason | null;
  message: string | null;
  summary: LicenseLeaseSummaryDto | null;
  parsed: ParsedLeasePayload | null;
  trialEndsAt: string | null;
  trialDaysRemaining: number | null;
  updatesUntil: string | null;
  unverifiedDays: number;
  showUnverifiedNotice: boolean;
}

/**
 * Pure licensing state machine. Evaluates cached signed lease, perpetual offline
 * verification notice (60+ days, never blocks), updates_until window, verified
 * REVOKED/SUSPENDED/EXPIRED states, LAN terminal SEAT_LIMIT, and 14-day trial.
 */
export function evaluateLicenseMachine(
  input: EvaluateLicenseMachineInput,
): EvaluateLicenseMachineResult {
  const nowMs = input.nowMs ?? Date.now();
  const trialStartMs = parseIsoMs(input.trialStartedAt);
  const trialEndsMs = trialStartMs !== null ? trialStartMs + TRIAL_DAYS * DAY_MS : null;
  const trialEndsAt = trialEndsMs !== null ? new Date(trialEndsMs).toISOString() : null;
  const trialDaysRemaining =
    trialEndsMs !== null ? Math.max(0, Math.ceil((trialEndsMs - nowMs) / DAY_MS)) : null;

  const fallbackTrialResult = (): EvaluateLicenseMachineResult => {
    if (input.terminalSeatLimitReason) {
      return {
        status: "read-only",
        readOnly: true,
        reason: "SEAT_LIMIT",
        message: "All license seats are currently in use. This counter terminal is running read-only.",
        summary: null,
        parsed: null,
        trialEndsAt,
        trialDaysRemaining,
        updatesUntil: null,
        unverifiedDays: 0,
        showUnverifiedNotice: false,
      };
    }

    if (trialEndsMs !== null) {
      if (nowMs <= trialEndsMs) {
        return {
          status: "trial",
          readOnly: false,
          reason: null,
          message: `Trial active: ${trialDaysRemaining} day${trialDaysRemaining === 1 ? "" : "s"} remaining.`,
          summary: null,
          parsed: null,
          trialEndsAt,
          trialDaysRemaining,
          updatesUntil: null,
          unverifiedDays: 0,
          showUnverifiedNotice: false,
        };
      }
      return {
        status: "read-only",
        readOnly: true,
        reason: "EXPIRED",
        message: "Your 14-day trial has ended. Activate a license key to keep editing and recording sales.",
        summary: null,
        parsed: null,
        trialEndsAt,
        trialDaysRemaining: 0,
        updatesUntil: null,
        unverifiedDays: 0,
        showUnverifiedNotice: false,
      };
    }

    return {
      status: "unlicensed",
      readOnly: false,
      reason: null,
      message: null,
      summary: null,
      parsed: null,
      trialEndsAt: null,
      trialDaysRemaining: null,
      updatesUntil: null,
      unverifiedDays: 0,
      showUnverifiedNotice: false,
    };
  };

  const { cached } = input;
  if (!cached) {
    return fallbackTrialResult();
  }

  const parsed = parseLeasePayload(cached.rawPayload);
  if (!parsed) {
    return fallbackTrialResult();
  }

  const matchedKey = verifySignatureAgainstKeyring(
    cached.rawPayload,
    cached.signature,
    input.keyring,
    parsed.keyId,
  );
  if (!matchedKey) {
    // Do not trust an unverified/tampered cached lease.
    return fallbackTrialResult();
  }

  if (
    parsed.productSlug &&
    input.expectedProductSlug &&
    parsed.productSlug.toLowerCase() !== input.expectedProductSlug.toLowerCase()
  ) {
    return fallbackTrialResult();
  }

  if (parsed.deviceId && parsed.deviceId !== input.expectedDeviceId) {
    return fallbackTrialResult();
  }

  const lastVerifiedMs = parseIsoMs(cached.lastVerifiedAt) ?? parseIsoMs(cached.savedAt) ?? nowMs;
  const unverifiedDays = Math.max(0, Math.floor((nowMs - lastVerifiedMs) / DAY_MS));
  const showUnverifiedNotice =
    cached.source === "online" && unverifiedDays >= UNVERIFIED_NOTICE_DAYS;

  const leaseExpiresMs = parseIsoMs(parsed.leaseExpiresAt);
  const licenseExpiresMs = parseIsoMs(parsed.licenseExpiresAt);
  const updatesUntilMs = parseIsoMs(parsed.updatesUntil);
  const rawKey = cached.licenseKey ?? parsed.licenseKey;
  const keyLast4 = maskLicenseKeyLast4(rawKey);

  const summary: LicenseLeaseSummaryDto = {
    planName: parsed.planName ?? parsed.planCode ?? null,
    planCode: parsed.planCode ?? null,
    tier: parsed.tier ?? null,
    keyLast4,
    licenseKeyMasked: maskLicenseKey(rawKey),
    deviceId: parsed.deviceId ?? input.expectedDeviceId,
    productSlug: parsed.productSlug ?? input.expectedProductSlug,
    activatedAt: cached.activatedAt ?? parsed.issuedAt ?? cached.savedAt,
    issuedAt: parsed.issuedAt ?? null,
    updatesUntil: parsed.updatesUntil ?? null,
    licenseExpiresAt: parsed.licenseExpiresAt ?? null,
    leaseExpiresAt: parsed.leaseExpiresAt ?? null,
    offlineGraceDays: parsed.offlineGraceDays,
    lastVerifiedAt: cached.lastVerifiedAt,
    unverifiedDays,
    showUnverifiedNotice,
    reason: parsed.reason,
    source: cached.source,
    features: parsed.features,
    limits: parsed.limits,
    seatsUsed: parsed.seatsUsed,
    seatsTotal: parsed.seatsTotal,
    keyId: parsed.keyId ?? matchedKey.key_id,
  };

  // Explicit verified revocation / suspension / expiration -> read-only mode.
  if (
    parsed.reason === "REVOKED" ||
    parsed.reason === "SUSPENDED" ||
    parsed.reason === "EXPIRED" ||
    parsed.valid === false
  ) {
    const reason = parsed.reason ?? "EXPIRED";
    const defaultMsg =
      reason === "REVOKED"
        ? "This license has been revoked. StockBill is now in read-only mode."
        : reason === "SUSPENDED"
          ? "This license is suspended. StockBill is now in read-only mode."
          : "This license has expired. StockBill is now in read-only mode.";
    return {
      status: "read-only",
      readOnly: true,
      reason,
      message: parsed.message ?? defaultMsg,
      summary,
      parsed,
      trialEndsAt,
      trialDaysRemaining,
      updatesUntil: parsed.updatesUntil ?? null,
      unverifiedDays,
      showUnverifiedNotice,
    };
  }

  // Time-limited license expired -> read-only mode.
  if (licenseExpiresMs !== null && nowMs > licenseExpiresMs) {
    return {
      status: "read-only",
      readOnly: true,
      reason: "EXPIRED",
      message: "This license has expired. StockBill is now in read-only mode.",
      summary,
      parsed,
      trialEndsAt,
      trialDaysRemaining,
      updatesUntil: parsed.updatesUntil ?? null,
      unverifiedDays,
      showUnverifiedNotice,
    };
  }

  // Perpetual license (`license_expires_at === null`): stays usable offline indefinitely.
  if (licenseExpiresMs === null) {
    if (updatesUntilMs !== null && nowMs > updatesUntilMs) {
      const ended = parsed.updatesUntil?.slice(0, 10) ?? "";
      return {
        status: "updates-expired",
        readOnly: false,
        reason: "OK",
        message: `Updates ended on ${ended}. StockBill keeps working normally on this version.`,
        summary,
        parsed,
        trialEndsAt,
        trialDaysRemaining,
        updatesUntil: parsed.updatesUntil ?? null,
        unverifiedDays,
        showUnverifiedNotice,
      };
    }

    return {
      status: "licensed",
      readOnly: false,
      reason: "OK",
      message: showUnverifiedNotice
        ? `Could not verify license online. Last verified ${unverifiedDays} days ago.`
        : null,
      summary,
      parsed,
      trialEndsAt,
      trialDaysRemaining,
      updatesUntil: parsed.updatesUntil ?? null,
      unverifiedDays,
      showUnverifiedNotice,
    };
  }

  // Active time-limited license: if past check lease interval while offline, mark licensed-unverified (not read-only).
  if (leaseExpiresMs !== null && nowMs > leaseExpiresMs) {
    return {
      status: "licensed-unverified",
      readOnly: false,
      reason: "OK",
      message: `Working offline. Last verified ${unverifiedDays} day${unverifiedDays === 1 ? "" : "s"} ago.`,
      summary,
      parsed,
      trialEndsAt,
      trialDaysRemaining,
      updatesUntil: parsed.updatesUntil ?? null,
      unverifiedDays,
      showUnverifiedNotice,
    };
  }

  return {
    status: "licensed",
    readOnly: false,
    reason: "OK",
    message: null,
    summary,
    parsed,
    trialEndsAt,
    trialDaysRemaining,
    updatesUntil: parsed.updatesUntil ?? null,
    unverifiedDays,
    showUnverifiedNotice,
  };
}

/** Computes a stable privacy-safe device ID hash from a machine identifier + product slug. */
export function computeDeviceId(machineIdentifier: string, productSlug: string): string {
  return createHash("sha256")
    .update(`${productSlug}:${machineIdentifier}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}
