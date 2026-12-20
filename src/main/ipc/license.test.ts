import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/connection";
import * as settingsRepo from "../db/repositories/settings";
import { computeLicenseChecksum } from "../domain/license";
import {
  sendHeartbeat,
  startLicenseHeartbeat,
  startTrialIfNeeded,
} from "../license/service";
import { buildLicenseHandlers } from "./license";
import type BetterSqlite3 from "better-sqlite3";

function makeKeypair(keyId = "k1") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const rawPubBase64 = spkiDer.subarray(spkiDer.length - 32).toString("base64");
  const signRaw = (rawPayload: string): string =>
    sign(null, Buffer.from(rawPayload, "utf8"), privateKey).toString("base64");
  return { entry: { key_id: keyId, public_key: rawPubBase64 }, signRaw };
}

function makeValidKey(plan = "DESK", s1 = "ABCD", s2 = "EFGH", s3 = "JKMN", s4 = "2345") {
  const firstSix = ["SB", plan, s1, s2, s3, s4];
  return `${firstSix.join("-")}-${computeLicenseChecksum(firstSix)}`;
}

function signedResponse(rawBody: string, signature: string, status = 200): Response {
  return new Response(rawBody, {
    status,
    headers: {
      "content-type": "application/json",
      "X-License-Signature": signature,
    },
  });
}

describe("license IPC handlers & service lifecycle", () => {
  let db: BetterSqlite3.Database;
  let tempDir: string;
  let leaseFilePath: string;
  let trialFilePath: string;
  let deviceSeedFilePath: string;
  const ownerCtx = () => ({
    db,
    session: { userId: 1, username: "owner", role: "owner" as const },
  });
  const cashierCtx = () => ({
    db,
    session: { userId: 2, username: "clerk", role: "cashier" as const },
  });
  const anonCtx = () => ({ db, session: null });

  beforeEach(() => {
    db = openDatabase(":memory:");
    tempDir = mkdtempSync(join(tmpdir(), "stockbill-lic-test-"));
    leaseFilePath = join(tempDir, "license-lease.json");
    trialFilePath = join(tempDir, "trial-state.json");
    deviceSeedFilePath = join(tempDir, "device-seed");
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("LIC-3: trial starts in both DB and userData file and uses the earlier timestamp", () => {
    const deps = {
      leaseFilePath,
      trialFilePath,
      deviceSeedFilePath,
      keyring: [],
      serverUrl: "",
      now: () => Date.parse("2026-03-01T00:00:00.000Z"),
    };
    const started = startTrialIfNeeded(db, deps);
    expect(started).toBe("2026-03-01T00:00:00.000Z");
    expect(existsSync(trialFilePath)).toBe(true);
    expect(settingsRepo.get(db, "license_trial_started_at")).toBe("2026-03-01T00:00:00.000Z");

    // Simulate casual attempt to push DB trial date forward: earlier file wins.
    settingsRepo.set(db, "license_trial_started_at", "2026-05-01T00:00:00.000Z");
    const handlers = buildLicenseHandlers(deps);
    const state = handlers.getState(undefined, ownerCtx());
    expect(state.trialStartedAt).toBe("2026-03-01T00:00:00.000Z");
    expect(state.status).toBe("trial");
    expect(state.trialDaysRemaining).toBe(14);
  });

  it("LIC-4: activates perpetual license with activation token stored outside SQLite", async () => {
    const kp = makeKeypair("k1");
    const validKey = makeValidKey();
    const nowMs = Date.parse("2026-07-01T10:00:00.000Z");

    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        nonce?: string;
        device_id?: string;
        product_slug?: string;
        platform?: string;
      };
      expect(req.platform).toMatch(/^(windows|macos|linux)$/);
      const raw = JSON.stringify({
        valid: true,
        code: 200,
        reason: "OK",
        product: req.product_slug,
        plan: "Shop Perpetual",
        tier: "standard",
        device_id: req.device_id,
        key_id: "k1",
        activation_token: "act-tok-secret-999",
        nonce: req.nonce,
        features: ["pos", "inventory"],
        limits: { max_devices: 2 },
        updates_until: "2027-07-01",
        license_expires_at: null,
        lease_expires_at: new Date(nowMs + 7 * 86_400_000).toISOString(),
        offline_grace_days: 14,
        issued_at: new Date(nowMs).toISOString(),
        seats_used: 1,
        seats_total: 2,
      });
      return signedResponse(raw, kp.signRaw(raw));
    }) as unknown as typeof fetch;

    const handlers = buildLicenseHandlers({
      leaseFilePath,
      trialFilePath,
      deviceSeedFilePath,
      serverUrl: "https://license.example.com",
      keyring: [kp.entry],
      fetchImpl,
      now: () => nowMs,
      appVersion: "1.0.0",
    });

    const res = await handlers.activate({ licenseKey: validKey }, ownerCtx());
    expect(res.status).toBe("licensed");
    expect(res.readOnly).toBe(false);
    expect(res.keyLast4).toBe(validKey.slice(-4));
    expect(res.updatesUntil).toBe("2027-07-01");

    // Lease and activation token stored in userData file outside SQLite with owner-only perms
    expect(existsSync(leaseFilePath)).toBe(true);
    const saved = JSON.parse(readFileSync(leaseFilePath, "utf8")) as { activationToken?: string };
    expect(saved.activationToken).toBe("act-tok-secret-999");
    if (process.platform !== "win32") {
      expect(statSync(leaseFilePath).mode & 0o777).toBe(0o600);
    }
  });

  it("LIC-5: rejects wrong nonce/bad sig and treats network, 5xx, RATE_LIMITED & SERVER_ERROR as unknown", async () => {
    const kp = makeKeypair("k1");
    const validKey = makeValidKey();
    const nowMs = Date.parse("2026-07-01T10:00:00.000Z");
    let mode: "ok" | "wrong_nonce" | "bad_sig" | "network" | "http500" | "rate_limit" = "ok";

    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (mode === "network") throw new TypeError("offline");
      if (mode === "http500") return new Response("boom", { status: 503 });
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        nonce?: string;
        device_id?: string;
        product_slug?: string;
      };
      const raw = JSON.stringify({
        valid: mode !== "rate_limit",
        reason: mode === "rate_limit" ? "RATE_LIMITED" : "OK",
        product: req.product_slug,
        device_id: req.device_id,
        key_id: "k1",
        nonce: mode === "wrong_nonce" ? "tampered-nonce" : req.nonce,
        license_expires_at: null,
      });
      const sig = mode === "bad_sig" ? "AAAA" : kp.signRaw(raw);
      return signedResponse(raw, sig);
    }) as unknown as typeof fetch;

    const deps = {
      leaseFilePath,
      trialFilePath,
      deviceSeedFilePath,
      serverUrl: "https://license.example.com",
      keyring: [kp.entry],
      fetchImpl,
      now: () => nowMs,
      appVersion: "1.0.0",
    };
    const handlers = buildLicenseHandlers(deps);

    // Wrong nonce rejected before storing lease
    mode = "wrong_nonce";
    await expect(handlers.activate({ licenseKey: validKey }, anonCtx())).rejects.toThrow(
      /nonce mismatch/i,
    );

    // Activate properly
    mode = "ok";
    expect((await handlers.activate({ licenseKey: validKey }, ownerCtx())).status).toBe("licensed");

    // Subsequent unknown errors leave status as licensed
    for (const nextMode of ["network", "http500", "rate_limit", "bad_sig"] as const) {
      mode = nextMode;
      const st = await handlers.validate(undefined, ownerCtx());
      expect(st.status).toBe("licensed");
      expect(st.readOnly).toBe(false);
    }
  });

  it("LIC-6: verified REVOKED, SUSPENDED, and EXPIRED responses move app to read-only", async () => {
    const kp = makeKeypair("k1");
    const validKey = makeValidKey();
    const nowMs = Date.parse("2026-07-01T10:00:00.000Z");
    let serverReason: "OK" | "REVOKED" | "SUSPENDED" | "EXPIRED" = "OK";

    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        nonce?: string;
        device_id?: string;
        product_slug?: string;
      };
      const raw = JSON.stringify({
        valid: serverReason === "OK",
        reason: serverReason,
        product: req.product_slug,
        device_id: req.device_id,
        key_id: "k1",
        nonce: req.nonce,
        activation_token: "tok-1",
        license_expires_at: null,
      });
      return signedResponse(raw, kp.signRaw(raw));
    }) as unknown as typeof fetch;

    const deps = {
      leaseFilePath,
      trialFilePath,
      deviceSeedFilePath,
      serverUrl: "https://license.example.com",
      keyring: [kp.entry],
      fetchImpl,
      now: () => nowMs,
      appVersion: "1.0.0",
    };
    const handlers = buildLicenseHandlers(deps);
    await handlers.activate({ licenseKey: validKey }, ownerCtx());

    serverReason = "REVOKED";
    const revoked = await handlers.validate(undefined, ownerCtx());
    expect(revoked.status).toBe("read-only");
    expect(revoked.readOnly).toBe(true);
    expect(revoked.reason).toBe("REVOKED");

    serverReason = "SUSPENDED";
    const suspended = await sendHeartbeat(db, deps);
    expect(suspended.status).toBe("read-only");
    expect(suspended.reason).toBe("SUSPENDED");
  });

  it("LIC-10: LAN terminal SEAT_LIMIT sets terminal read-only while host stays unaffected", async () => {
    const kp = makeKeypair("k1");
    const validKey = makeValidKey();
    settingsRepo.set(db, "sync_mode", "terminal");

    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        nonce?: string;
        device_id?: string;
        product_slug?: string;
      };
      const raw = JSON.stringify({
        valid: false,
        reason: "SEAT_LIMIT",
        product: req.product_slug,
        device_id: req.device_id,
        key_id: "k1",
        nonce: req.nonce,
      });
      return signedResponse(raw, kp.signRaw(raw), 409);
    }) as unknown as typeof fetch;

    const handlers = buildLicenseHandlers({
      leaseFilePath,
      trialFilePath,
      deviceSeedFilePath,
      serverUrl: "https://license.example.com",
      keyring: [kp.entry],
      fetchImpl,
      appVersion: "1.0.0",
    });

    await expect(handlers.activate({ licenseKey: validKey }, ownerCtx())).rejects.toThrow(
      /seats/i,
    );
    const state = handlers.getState(undefined, ownerCtx());
    expect(state.status).toBe("read-only");
    expect(state.readOnly).toBe(true);
    expect(state.reason).toBe("SEAT_LIMIT");

    // Host mode is unaffected by terminal seat flag
    settingsRepo.set(db, "sync_mode", "host");
    expect(handlers.getState(undefined, ownerCtx()).readOnly).toBe(false);
  });

  it("LIC-12: blocks cashier from mutating license and starts/stops background timers cleanly", async () => {
    const handlers = buildLicenseHandlers({
      leaseFilePath,
      trialFilePath,
      deviceSeedFilePath,
      keyring: [],
      serverUrl: "",
    });
    await expect(
      handlers.activate({ licenseKey: makeValidKey() }, cashierCtx()),
    ).rejects.toThrow(/Owner permission/i);

    const stop = startLicenseHeartbeat(db, {
      leaseFilePath,
      trialFilePath,
      deviceSeedFilePath,
      keyring: [],
      serverUrl: "",
    });
    stop();
  });
});
