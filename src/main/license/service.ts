import type BetterSqlite3 from "better-sqlite3";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { arch, hostname, platform } from "node:os";
import { dirname, join } from "node:path";
import type {
  ActivateLicenseInput,
  LicenseConfigDto,
  LicenseReason,
  LicenseStateDto,
  SaveLicenseConfigInput,
} from "@shared/ipc/license";
import {
  DEFAULT_PRODUCT_SLUG,
  getLimit,
  hasFeature,
  maskLicenseKeyLast4,
} from "@shared/license";
import * as settingsRepo from "../db/repositories/settings";
import { DomainError } from "../domain/errors";
import {
  computeDeviceId,
  evaluateLicenseMachine,
  extractResponseSignature,
  isUpdateAllowedByLicense,
  isValidEd25519PublicKey,
  isValidLicenseServerUrl,
  mapPlatform,
  normalizeServerUrl,
  parseLeasePayload,
  parseOfflineLicFile,
  resolveEarlierIso,
  validateLicenseKeyFormat,
  verifySignatureAgainstKeyring,
  type CachedLeaseRecord,
} from "../domain/license";
import { getSyncModeReadOnly } from "../domain/sync";
import {
  getBuildKeyring,
  getBuildLicenseServerUrl,
  getBuildProductSlug,
  type KeyringEntry,
} from "./buildConfig";

const KEY_SERVER_URL = "license_server_url";
const KEY_PRODUCT_SLUG = "license_product_slug";
const KEY_PUBLIC_KEY = "license_public_key";
const KEY_LICENSE_KEY = "license_key";
const KEY_TRIAL_STARTED_AT = "license_trial_started_at";
const KEY_DEVICE_SEED = "license_device_seed";
const KEY_LAST_CHECKED_AT = "license_last_checked_at";
const KEY_LAST_ERROR = "license_last_error";
const KEY_TERMINAL_SEAT_LIMIT = "license_terminal_seat_limit";

const LEASE_FILENAME = "license-lease.json";
const TRIAL_FILENAME = "trial-state.json";
const DEVICE_SEED_FILENAME = "device-seed";
const REQUEST_TIMEOUT_MS = 12_000;
const DAILY_VALIDATE_MS = 24 * 60 * 60 * 1000;
const HEARTBEAT_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface LicenseServiceDeps {
  leaseFilePath?: string | null;
  trialFilePath?: string | null;
  deviceSeedFilePath?: string | null;
  serverUrl?: string;
  productSlug?: string;
  keyring?: readonly KeyringEntry[];
  fetchImpl?: typeof fetch;
  now?: () => number;
  appVersion?: string;
  deviceName?: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
}

interface HttpResponseResult {
  kind: "ok" | "rejected" | "unknown";
  status: number;
  rawBody: string;
  signature: string;
  message: string;
}

function getElectronUserDataDir(): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require("electron") as { app?: { getPath: (name: string) => string } };
    if (electron.app?.getPath) {
      return electron.app.getPath("userData");
    }
  } catch {
    // Not running inside Electron (e.g. unit tests without injected paths)
  }
  return null;
}

function resolveUserDataFile(override: string | null | undefined, filename: string): string | null {
  if (override !== undefined) return override;
  const dir = getElectronUserDataDir();
  return dir ? join(dir, filename) : null;
}

function getAppVersionSafe(override?: string): string {
  if (override) return override;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require("electron") as { app?: { getVersion: () => string } };
    if (electron.app?.getVersion) {
      return electron.app.getVersion();
    }
  } catch {
    // Fallback
  }
  return "0.0.0";
}

function safeGetSetting(db: BetterSqlite3.Database, key: string): string | null {
  try {
    return settingsRepo.get(db, key);
  } catch {
    return null;
  }
}

function safeSetSetting(db: BetterSqlite3.Database, key: string, value: string): void {
  try {
    settingsRepo.set(db, key, value);
  } catch {
    // Ignore write failures when DB is closed or mock-stubbed
  }
}

function writePrivateFileAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  renameSync(tmpPath, filePath);
}

function readCachedLease(filePath: string | null): CachedLeaseRecord | null {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<CachedLeaseRecord>;
    if (
      typeof parsed.rawPayload === "string" &&
      typeof parsed.signature === "string" &&
      typeof parsed.lastVerifiedAt === "string"
    ) {
      return {
        rawPayload: parsed.rawPayload,
        signature: parsed.signature,
        licenseKey: typeof parsed.licenseKey === "string" ? parsed.licenseKey : null,
        activationToken: typeof parsed.activationToken === "string" ? parsed.activationToken : null,
        activatedAt: typeof parsed.activatedAt === "string" ? parsed.activatedAt : null,
        savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : parsed.lastVerifiedAt,
        lastVerifiedAt: parsed.lastVerifiedAt,
        source: parsed.source === "offline_file" ? "offline_file" : "online",
      };
    }
  } catch {
    // Ignore unreadable cache
  }
  return null;
}

function removeFileSafe(filePath: string | null): void {
  if (!filePath) return;
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors
  }
}

function readTrialFile(filePath: string | null): string | null {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { startedAt?: unknown };
    return typeof parsed.startedAt === "string" ? parsed.startedAt : null;
  } catch {
    return null;
  }
}

function writeTrialFile(filePath: string | null, startedAt: string): void {
  if (!filePath) return;
  try {
    writePrivateFileAtomic(filePath, JSON.stringify({ startedAt }, null, 2));
  } catch {
    // Ignore filesystem errors in restricted environments
  }
}

/**
 * Resolves the trial start timestamp from two independent places:
 *   1. SQLite `settings` table (`license_trial_started_at`)
 *   2. User-data file (`trial-state.json`, owner-only permissions)
 * Always uses the earlier valid timestamp.
 *
 * Note: this stops casual abuse (deleting one store), not a determined attacker.
 */
function readAuthoritativeTrialStart(db: BetterSqlite3.Database, deps: LicenseServiceDeps): string | null {
  const trialFilePath = resolveUserDataFile(deps.trialFilePath, TRIAL_FILENAME);
  const fromDb = safeGetSetting(db, KEY_TRIAL_STARTED_AT);
  const fromFile = readTrialFile(trialFilePath);
  const earlier = resolveEarlierIso(fromDb, fromFile);

  if (earlier) {
    if (fromDb !== earlier) safeSetSetting(db, KEY_TRIAL_STARTED_AT, earlier);
    if (fromFile !== earlier) writeTrialFile(trialFilePath, earlier);
  }
  return earlier;
}

/** Starts the 14-day full-feature trial after first-run shop setup if not already started. */
export function startTrialIfNeeded(
  db: BetterSqlite3.Database,
  deps: LicenseServiceDeps = {},
): string {
  const existing = readAuthoritativeTrialStart(db, deps);
  if (existing) return existing;

  const startedAt = new Date((deps.now ?? Date.now)()).toISOString();
  safeSetSetting(db, KEY_TRIAL_STARTED_AT, startedAt);
  const trialFilePath = resolveUserDataFile(deps.trialFilePath, TRIAL_FILENAME);
  writeTrialFile(trialFilePath, startedAt);
  return startedAt;
}

function getOrCreateDeviceId(db: BetterSqlite3.Database, deps: LicenseServiceDeps): string {
  const seedFilePath = resolveUserDataFile(deps.deviceSeedFilePath, DEVICE_SEED_FILENAME);
  let seed: string | null = null;
  if (seedFilePath && existsSync(seedFilePath)) {
    try {
      const value = readFileSync(seedFilePath, "utf8").trim();
      if (value.length >= 16) seed = value;
    } catch {
      // Ignore read errors
    }
  }
  if (!seed) {
    seed = safeGetSetting(db, KEY_DEVICE_SEED);
  }
  if (!seed) {
    seed = randomBytes(16).toString("hex");
    safeSetSetting(db, KEY_DEVICE_SEED, seed);
    if (seedFilePath) {
      try {
        writePrivateFileAtomic(seedFilePath, seed);
      } catch {
        // Ignore write failures
      }
    }
  }
  const productSlug = resolveEffectiveSettings(db, deps).productSlug;
  return computeDeviceId(`${platform()}:${arch()}:${hostname()}:${seed}`, productSlug);
}

interface EffectiveLicenseSettings {
  serverUrl: string;
  productSlug: string;
  keyring: KeyringEntry[];
  configured: boolean;
  buildManaged: boolean;
}

function resolveEffectiveSettings(
  db: BetterSqlite3.Database,
  deps: LicenseServiceDeps,
): EffectiveLicenseSettings {
  const env = deps.env ?? process.env;
  const buildUrl = deps.serverUrl !== undefined ? normalizeServerUrl(deps.serverUrl) : getBuildLicenseServerUrl(env);
  const buildKeyring = deps.keyring !== undefined ? [...deps.keyring] : getBuildKeyring(env);
  const buildSlug = deps.productSlug ?? getBuildProductSlug();

  const storedUrl = normalizeServerUrl(safeGetSetting(db, KEY_SERVER_URL) ?? "");
  const storedSlug = (safeGetSetting(db, KEY_PRODUCT_SLUG) ?? "").trim();
  const storedKey = (safeGetSetting(db, KEY_PUBLIC_KEY) ?? "").trim();

  const serverUrl = buildUrl || storedUrl;
  const productSlug = storedSlug || buildSlug || DEFAULT_PRODUCT_SLUG;
  const keyring =
    buildKeyring.length > 0
      ? buildKeyring
      : storedKey && isValidEd25519PublicKey(storedKey)
        ? [{ key_id: "local", public_key: storedKey }]
        : [];
  const buildManaged = Boolean(buildUrl && buildKeyring.length > 0);
  const configured = isValidLicenseServerUrl(serverUrl) && keyring.length > 0;

  return { serverUrl, productSlug, keyring, configured, buildManaged };
}

export function getLicenseConfig(
  db: BetterSqlite3.Database,
  deps: LicenseServiceDeps = {},
): LicenseConfigDto {
  const eff = resolveEffectiveSettings(db, deps);
  return {
    serverUrl: eff.serverUrl,
    productSlug: eff.productSlug,
    keyringCount: eff.keyring.length,
    configured: eff.configured,
    buildManaged: eff.buildManaged,
  };
}

export function saveLicenseConfig(
  db: BetterSqlite3.Database,
  input: SaveLicenseConfigInput,
  deps: LicenseServiceDeps = {},
): LicenseStateDto {
  if (input.serverUrl !== undefined) {
    const serverUrl = normalizeServerUrl(input.serverUrl);
    if (serverUrl && !isValidLicenseServerUrl(serverUrl)) {
      throw new DomainError(
        "VALIDATION",
        "Enter a valid http:// or https:// license server URL.",
        { serverUrl: "Must be a valid http:// or https:// URL without credentials." },
      );
    }
    safeSetSetting(db, KEY_SERVER_URL, serverUrl);
  }
  if (input.productSlug !== undefined) {
    safeSetSetting(db, KEY_PRODUCT_SLUG, input.productSlug.trim() || DEFAULT_PRODUCT_SLUG);
  }
  if (input.ed25519PublicKeyBase64 !== undefined) {
    const key = input.ed25519PublicKeyBase64.trim();
    if (key && !isValidEd25519PublicKey(key)) {
      throw new DomainError(
        "VALIDATION",
        "Enter a valid 32-byte Base64 (or PEM) Ed25519 public key.",
        { ed25519PublicKeyBase64: "Invalid Ed25519 public key." },
      );
    }
    safeSetSetting(db, KEY_PUBLIC_KEY, key);
  }
  safeSetSetting(db, KEY_LAST_ERROR, "");
  return getLicenseState(db, deps);
}

function isTerminalMode(db: BetterSqlite3.Database): boolean {
  try {
    return getSyncModeReadOnly(db) === "terminal";
  } catch {
    return false;
  }
}

export function getLicenseState(
  db: BetterSqlite3.Database,
  deps: LicenseServiceDeps = {},
): LicenseStateDto {
  const nowMs = (deps.now ?? Date.now)();
  const eff = resolveEffectiveSettings(db, deps);
  const deviceId = getOrCreateDeviceId(db, deps);
  const leasePath = resolveUserDataFile(deps.leaseFilePath, LEASE_FILENAME);
  const cached = readCachedLease(leasePath);
  const storedKey = safeGetSetting(db, KEY_LICENSE_KEY) ?? cached?.licenseKey ?? null;
  const trialStartedAt = readAuthoritativeTrialStart(db, deps);
  const lastCheckedAt = safeGetSetting(db, KEY_LAST_CHECKED_AT);
  const lastError = safeGetSetting(db, KEY_LAST_ERROR) || null;
  const terminal = isTerminalMode(db);
  const terminalSeatLimit = safeGetSetting(db, KEY_TERMINAL_SEAT_LIMIT) === "1";

  const evaluated = evaluateLicenseMachine({
    cached,
    keyring: eff.keyring,
    expectedProductSlug: eff.productSlug,
    expectedDeviceId: deviceId,
    trialStartedAt,
    terminalSeatLimitReason: terminal && terminalSeatLimit,
    nowMs,
  });

  return {
    status: evaluated.status,
    readOnly: evaluated.readOnly,
    reason: evaluated.reason,
    message: evaluated.message,
    deviceId,
    trialStartedAt,
    trialEndsAt: evaluated.trialEndsAt,
    trialDaysRemaining: evaluated.trialDaysRemaining,
    lease: evaluated.summary,
    keyLast4: evaluated.summary?.keyLast4 ?? maskLicenseKeyLast4(storedKey),
    hasStoredKey: Boolean(storedKey),
    lastCheckedAt,
    lastError,
    updatesUntil: evaluated.updatesUntil,
    unverifiedDays: evaluated.unverifiedDays,
    showUnverifiedNotice: evaluated.showUnverifiedNotice,
    isTerminal: terminal,
    config: {
      serverUrl: eff.serverUrl,
      productSlug: eff.productSlug,
      keyringCount: eff.keyring.length,
      configured: eff.configured,
      buildManaged: eff.buildManaged,
    },
  };
}

/** Fast check used by the central IPC read-only gate. */
export function isLicenseReadOnly(
  db: BetterSqlite3.Database,
  deps: LicenseServiceDeps = {},
): boolean {
  return getLicenseState(db, deps).readOnly;
}

/** Checks whether installing an update with the given release/build date is allowed by `updates_until`. */
export function checkUpdateAllowedByCurrentLicense(
  db: BetterSqlite3.Database,
  releaseDate: string | null | undefined,
  deps: LicenseServiceDeps = {},
): { allowed: boolean; message: string | null; endedDate: string | null } {
  const state = getLicenseState(db, deps);
  return isUpdateAllowedByLicense(state.updatesUntil, releaseDate);
}

function extractMessageFromBody(rawBody: string, fallback: string): string {
  try {
    const parsed = JSON.parse(rawBody) as { message?: unknown; error?: unknown };
    if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim();
    if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
  } catch {
    // Non-JSON body
  }
  return fallback;
}

async function postLicenseApi(
  serverUrl: string,
  endpoint: "/api/v1/activate" | "/api/v1/validate" | "/api/v1/heartbeat" | "/api/v1/deactivate",
  body: Record<string, unknown>,
  deps: LicenseServiceDeps,
): Promise<HttpResponseResult> {
  if (!isValidLicenseServerUrl(serverUrl)) {
    return {
      kind: "unknown",
      status: 0,
      rawBody: "",
      signature: "",
      message: "License server URL is not configured.",
    };
  }

  const fetchFn = deps.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetchFn(`${normalizeServerUrl(serverUrl)}${endpoint}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const rawBody = await response.text();
    const headerSig =
      response.headers.get("x-license-signature") ??
      response.headers.get("X-License-Signature");
    const signature = extractResponseSignature(headerSig, rawBody);

    // 5xx, 429, 408 are treated as unknown (never invalid).
    if (response.status >= 500 || response.status === 429 || response.status === 408) {
      return {
        kind: "unknown",
        status: response.status,
        rawBody,
        signature,
        message: "License server is temporarily busy. Your current license status is unchanged.",
      };
    }

    if (response.ok) {
      return { kind: "ok", status: response.status, rawBody, signature, message: "" };
    }

    return {
      kind: "rejected",
      status: response.status,
      rawBody,
      signature,
      message: extractMessageFromBody(rawBody, "License server rejected the request."),
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      kind: "unknown",
      status: 0,
      rawBody: "",
      signature: "",
      message: isAbort
        ? "License server timed out. Working offline."
        : "Could not reach the license server. Working offline.",
    };
  } finally {
    clearTimeout(timer);
  }
}

function verifySignedServerResponse(
  eff: EffectiveLicenseSettings,
  deviceId: string,
  expectedNonce: string | null,
  res: HttpResponseResult,
): { ok: true; parsed: NonNullable<ReturnType<typeof parseLeasePayload>> } | { ok: false; message: string } {
  const parsed = parseLeasePayload(res.rawBody);
  if (!parsed) {
    return { ok: false, message: "Server returned an unreadable license response." };
  }
  const matched = verifySignatureAgainstKeyring(
    res.rawBody,
    res.signature,
    eff.keyring,
    parsed.keyId,
  );
  if (!matched) {
    return { ok: false, message: "License response signature could not be verified." };
  }
  if (expectedNonce && parsed.nonce !== expectedNonce) {
    return { ok: false, message: "License response nonce mismatch." };
  }
  if (
    parsed.productSlug &&
    parsed.productSlug.toLowerCase() !== eff.productSlug.toLowerCase()
  ) {
    return {
      ok: false,
      message: `This license is for "${parsed.productSlug}", not "${eff.productSlug}".`,
    };
  }
  if (parsed.deviceId && parsed.deviceId !== deviceId) {
    return { ok: false, message: "License response is bound to a different computer." };
  }
  return { ok: true, parsed };
}

function persistLease(
  db: BetterSqlite3.Database,
  leasePath: string | null,
  record: CachedLeaseRecord,
  nowIso: string,
): void {
  if (leasePath) {
    writePrivateFileAtomic(leasePath, JSON.stringify(record, null, 2));
  }
  if (record.licenseKey) {
    safeSetSetting(db, KEY_LICENSE_KEY, record.licenseKey);
  }
  safeSetSetting(db, KEY_LAST_CHECKED_AT, nowIso);
  safeSetSetting(db, KEY_LAST_ERROR, "");
}

function reasonToUserMessage(reason: LicenseReason | null, fallback: string): string {
  switch (reason) {
    case "SEAT_LIMIT":
      return "All seats for this license key are currently in use. Deactivate another computer or purchase an extra counter seat.";
    case "REVOKED":
      return "This license key has been revoked.";
    case "SUSPENDED":
      return "This license key is suspended.";
    case "EXPIRED":
      return "This license key has expired.";
    case "UNKNOWN_KEY":
      return "License key was not recognized.";
    case "PRODUCT_MISMATCH":
      return "This license key is not valid for StockBill.";
    case "KEY_FORMAT":
      return "License key format is invalid.";
    case "DEVICE_NOT_ACTIVATED":
      return "This computer is not activated for this license key.";
    case "RATE_LIMITED":
    case "SERVER_ERROR":
      return "License server is temporarily busy. Please try again later.";
    default:
      return fallback;
  }
}

export async function activateLicense(
  db: BetterSqlite3.Database,
  input: ActivateLicenseInput,
  deps: LicenseServiceDeps = {},
): Promise<LicenseStateDto> {
  const eff = resolveEffectiveSettings(db, deps);
  if (!eff.configured) {
    throw new DomainError(
      "RULE",
      "License server URL and public keyring are not configured in this build.",
    );
  }

  const format = validateLicenseKeyFormat(input.licenseKey);
  if (!format.valid) {
    throw new DomainError("VALIDATION", format.reason ?? "Invalid license key format.", {
      licenseKey: format.reason ?? "Invalid license key format.",
    });
  }

  const deviceId = getOrCreateDeviceId(db, deps);
  const nonce = randomUUID();
  const deviceName = (input.deviceName?.trim() || deps.deviceName || hostname()).slice(0, 120);
  const nowIso = new Date((deps.now ?? Date.now)()).toISOString();
  const leasePath = resolveUserDataFile(deps.leaseFilePath, LEASE_FILENAME);

  const res = await postLicenseApi(
    eff.serverUrl,
    "/api/v1/activate",
    {
      product_slug: eff.productSlug,
      license_key: format.normalized,
      device_id: deviceId,
      device_name: deviceName,
      platform: mapPlatform(deps.platform),
      app_version: getAppVersionSafe(deps.appVersion),
      nonce,
    },
    deps,
  );

  if (res.kind === "unknown") {
    safeSetSetting(db, KEY_LAST_ERROR, res.message);
    throw new DomainError("RULE", res.message);
  }

  const verified = verifySignedServerResponse(eff, deviceId, nonce, res);
  if (!verified.ok) {
    safeSetSetting(db, KEY_LAST_ERROR, verified.message);
    throw new DomainError("RULE", verified.message);
  }

  const { parsed } = verified;
  if (parsed.reason === "RATE_LIMITED" || parsed.reason === "SERVER_ERROR") {
    const msg = reasonToUserMessage(parsed.reason, res.message);
    safeSetSetting(db, KEY_LAST_ERROR, msg);
    throw new DomainError("RULE", msg);
  }

  if (parsed.reason === "SEAT_LIMIT") {
    const msg = reasonToUserMessage("SEAT_LIMIT", res.message);
    safeSetSetting(db, KEY_LAST_ERROR, msg);
    if (isTerminalMode(db)) {
      safeSetSetting(db, KEY_TERMINAL_SEAT_LIMIT, "1");
    }
    throw new DomainError("RULE", msg);
  }

  if (parsed.valid === false || res.kind === "rejected") {
    const msg = parsed.message ?? reasonToUserMessage(parsed.reason, res.message);
    safeSetSetting(db, KEY_LAST_ERROR, msg);
    if (
      parsed.reason === "REVOKED" ||
      parsed.reason === "SUSPENDED" ||
      parsed.reason === "EXPIRED"
    ) {
      persistLease(
        db,
        leasePath,
        {
          rawPayload: res.rawBody,
          signature: res.signature,
          licenseKey: format.normalized,
          activationToken: parsed.activationToken ?? null,
          activatedAt: parsed.issuedAt ?? nowIso,
          savedAt: nowIso,
          lastVerifiedAt: nowIso,
          source: "online",
        },
        nowIso,
      );
      return getLicenseState(db, deps);
    }
    throw new DomainError("RULE", msg);
  }

  safeSetSetting(db, KEY_TERMINAL_SEAT_LIMIT, "0");
  persistLease(
    db,
    leasePath,
    {
      rawPayload: res.rawBody,
      signature: res.signature,
      licenseKey: format.normalized,
      activationToken: parsed.activationToken ?? null,
      activatedAt: parsed.issuedAt ?? nowIso,
      savedAt: nowIso,
      lastVerifiedAt: nowIso,
      source: "online",
    },
    nowIso,
  );

  return getLicenseState(db, deps);
}

export async function validateLicense(
  db: BetterSqlite3.Database,
  deps: LicenseServiceDeps = {},
): Promise<LicenseStateDto> {
  const eff = resolveEffectiveSettings(db, deps);
  const leasePath = resolveUserDataFile(deps.leaseFilePath, LEASE_FILENAME);
  const cached = readCachedLease(leasePath);
  const storedKey = safeGetSetting(db, KEY_LICENSE_KEY) ?? cached?.licenseKey ?? null;

  if (!eff.configured || !storedKey || cached?.source === "offline_file") {
    return getLicenseState(db, deps);
  }

  const deviceId = getOrCreateDeviceId(db, deps);
  const nonce = randomUUID();
  const nowIso = new Date((deps.now ?? Date.now)()).toISOString();

  const res = await postLicenseApi(
    eff.serverUrl,
    "/api/v1/validate",
    {
      product_slug: eff.productSlug,
      license_key: storedKey,
      device_id: deviceId,
      app_version: getAppVersionSafe(deps.appVersion),
      nonce,
    },
    deps,
  );

  safeSetSetting(db, KEY_LAST_CHECKED_AT, nowIso);

  // Unknown errors (network, timeout, 5xx) NEVER change the current state.
  if (res.kind === "unknown") {
    safeSetSetting(db, KEY_LAST_ERROR, res.message);
    return getLicenseState(db, deps);
  }

  // Unsigned, tampered, or wrong-nonce responses are treated as unknown and ignored.
  const verified = verifySignedServerResponse(eff, deviceId, nonce, res);
  if (!verified.ok) {
    safeSetSetting(db, KEY_LAST_ERROR, verified.message);
    return getLicenseState(db, deps);
  }

  const { parsed } = verified;
  if (parsed.reason === "RATE_LIMITED" || parsed.reason === "SERVER_ERROR") {
    return getLicenseState(db, deps);
  }

  if (
    parsed.reason === "REVOKED" ||
    parsed.reason === "SUSPENDED" ||
    parsed.reason === "EXPIRED" ||
    parsed.valid === true ||
    parsed.reason === "OK"
  ) {
    persistLease(
      db,
      leasePath,
      {
        rawPayload: res.rawBody,
        signature: res.signature,
        licenseKey: storedKey,
        activationToken: parsed.activationToken ?? cached?.activationToken ?? null,
        activatedAt: cached?.activatedAt ?? parsed.issuedAt ?? nowIso,
        savedAt: nowIso,
        lastVerifiedAt: nowIso,
        source: "online",
      },
      nowIso,
    );
  }

  return getLicenseState(db, deps);
}

export async function sendHeartbeat(
  db: BetterSqlite3.Database,
  deps: LicenseServiceDeps = {},
): Promise<LicenseStateDto> {
  const eff = resolveEffectiveSettings(db, deps);
  const leasePath = resolveUserDataFile(deps.leaseFilePath, LEASE_FILENAME);
  const cached = readCachedLease(leasePath);
  const storedKey = safeGetSetting(db, KEY_LICENSE_KEY) ?? cached?.licenseKey ?? null;

  if (!eff.configured || !storedKey || cached?.source === "offline_file") {
    return getLicenseState(db, deps);
  }

  const deviceId = getOrCreateDeviceId(db, deps);
  const nonce = randomUUID();
  const nowIso = new Date((deps.now ?? Date.now)()).toISOString();

  const res = await postLicenseApi(
    eff.serverUrl,
    "/api/v1/heartbeat",
    {
      product_slug: eff.productSlug,
      license_key: storedKey,
      device_id: deviceId,
      app_version: getAppVersionSafe(deps.appVersion),
      activation_token: cached?.activationToken ?? undefined,
      nonce,
    },
    deps,
  );

  if (res.kind === "unknown") {
    safeSetSetting(db, KEY_LAST_ERROR, res.message);
    return getLicenseState(db, deps);
  }

  const verified = verifySignedServerResponse(eff, deviceId, nonce, res);
  if (!verified.ok) {
    return getLicenseState(db, deps);
  }

  const { parsed } = verified;
  if (parsed.reason === "RATE_LIMITED" || parsed.reason === "SERVER_ERROR") {
    return getLicenseState(db, deps);
  }

  if (
    parsed.reason === "REVOKED" ||
    parsed.reason === "SUSPENDED" ||
    parsed.reason === "EXPIRED" ||
    parsed.valid === true ||
    parsed.reason === "OK"
  ) {
    persistLease(
      db,
      leasePath,
      {
        rawPayload: res.rawBody,
        signature: res.signature,
        licenseKey: storedKey,
        activationToken: parsed.activationToken ?? cached?.activationToken ?? null,
        activatedAt: cached?.activatedAt ?? parsed.issuedAt ?? nowIso,
        savedAt: nowIso,
        lastVerifiedAt: nowIso,
        source: "online",
      },
      nowIso,
    );
  }

  return getLicenseState(db, deps);
}

export async function deactivateLicense(
  db: BetterSqlite3.Database,
  deps: LicenseServiceDeps = {},
): Promise<LicenseStateDto> {
  const eff = resolveEffectiveSettings(db, deps);
  const leasePath = resolveUserDataFile(deps.leaseFilePath, LEASE_FILENAME);
  const cached = readCachedLease(leasePath);
  const storedKey = safeGetSetting(db, KEY_LICENSE_KEY) ?? cached?.licenseKey ?? null;
  const deviceId = getOrCreateDeviceId(db, deps);

  if (eff.configured && storedKey && cached?.source !== "offline_file") {
    const res = await postLicenseApi(
      eff.serverUrl,
      "/api/v1/deactivate",
      {
        product_slug: eff.productSlug,
        license_key: storedKey,
        device_id: deviceId,
        app_version: getAppVersionSafe(deps.appVersion),
        activation_token: cached?.activationToken ?? undefined,
      },
      deps,
    );
    if (res.kind === "unknown") {
      safeSetSetting(
        db,
        KEY_LAST_ERROR,
        "Removed locally while offline. Seat may still be freed later or from support.",
      );
    } else {
      safeSetSetting(db, KEY_LAST_ERROR, "");
    }
  }

  removeFileSafe(leasePath);
  safeSetSetting(db, KEY_LICENSE_KEY, "");
  safeSetSetting(db, KEY_TERMINAL_SEAT_LIMIT, "0");
  return getLicenseState(db, deps);
}

export function importOfflineLicenseContent(
  db: BetterSqlite3.Database,
  content: string,
  deps: LicenseServiceDeps = {},
): LicenseStateDto {
  const eff = resolveEffectiveSettings(db, deps);
  if (eff.keyring.length === 0) {
    throw new DomainError(
      "RULE",
      "Public verification keyring is not configured in this build.",
    );
  }

  const envelope = parseOfflineLicFile(content);
  if (!envelope) {
    throw new DomainError("VALIDATION", "The selected file is not a valid StockBill .lic file.");
  }

  const deviceId = getOrCreateDeviceId(db, deps);
  const nowIso = new Date((deps.now ?? Date.now)()).toISOString();
  const parsed = parseLeasePayload(envelope.rawPayload);
  if (!parsed) {
    throw new DomainError("VALIDATION", "The license file payload could not be read.");
  }
  const matched = verifySignatureAgainstKeyring(
    envelope.rawPayload,
    envelope.signature,
    eff.keyring,
    parsed.keyId,
  );
  if (!matched) {
    throw new DomainError("RULE", "License file signature could not be verified.");
  }
  if (parsed.productSlug && parsed.productSlug.toLowerCase() !== eff.productSlug.toLowerCase()) {
    throw new DomainError(
      "RULE",
      `This license is for "${parsed.productSlug}", not "${eff.productSlug}".`,
    );
  }
  if (parsed.deviceId && parsed.deviceId !== deviceId) {
    throw new DomainError("RULE", "This license file is bound to a different computer.");
  }

  const leasePath = resolveUserDataFile(deps.leaseFilePath, LEASE_FILENAME);
  safeSetSetting(db, KEY_TERMINAL_SEAT_LIMIT, "0");
  persistLease(
    db,
    leasePath,
    {
      rawPayload: envelope.rawPayload,
      signature: envelope.signature,
      licenseKey: parsed.licenseKey ?? null,
      activationToken: parsed.activationToken ?? null,
      activatedAt: parsed.issuedAt ?? nowIso,
      savedAt: nowIso,
      lastVerifiedAt: nowIso,
      source: "offline_file",
    },
    nowIso,
  );

  return getLicenseState(db, deps);
}

/** Starts background validation at launch, daily re-validation, and 6-hour heartbeat. */
export function startLicenseHeartbeat(
  db: BetterSqlite3.Database,
  deps: LicenseServiceDeps = {},
): () => void {
  const startupTimer = setTimeout(() => {
    void validateLicense(db, deps).catch(() => {
      // Never crash on startup if offline.
    });
  }, 1500);
  startupTimer.unref?.();

  const dailyTimer = setInterval(() => {
    void validateLicense(db, deps).catch(() => {});
  }, DAILY_VALIDATE_MS);
  dailyTimer.unref?.();

  const heartbeatTimer = setInterval(() => {
    void sendHeartbeat(db, deps).catch(() => {});
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();

  return () => {
    clearTimeout(startupTimer);
    clearInterval(dailyTimer);
    clearInterval(heartbeatTimer);
  };
}

export function hasActiveFeature(
  db: BetterSqlite3.Database,
  featureKey: string,
  deps: LicenseServiceDeps = {},
): boolean {
  const state = getLicenseState(db, deps);
  if (state.readOnly || state.status === "unlicensed") return false;
  if (state.status === "trial") return true;
  return hasFeature(state.lease, featureKey);
}

export function getActiveLimit<T = number>(
  db: BetterSqlite3.Database,
  limitKey: string,
  deps: LicenseServiceDeps = {},
): T | undefined {
  const state = getLicenseState(db, deps);
  if (state.readOnly || state.status === "trial" || state.status === "unlicensed") {
    return undefined;
  }
  return getLimit<T>(state.lease, limitKey);
}
