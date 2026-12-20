import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { getLimit, hasFeature } from "@shared/license";
import {
  DAY_MS,
  computeDeviceId,
  computeLicenseChecksum,
  evaluateLicenseMachine,
  extractResponseSignature,
  isUpdateAllowedByLicense,
  isValidLicenseServerUrl,
  maskLicenseKeyLast4,
  resolveEarlierIso,
  validateLicenseKeyFormat,
  verifySignatureAgainstKeyring,
} from "./license";

function makeKeypair(keyId = "k1") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const rawPubBase64 = spkiDer.subarray(spkiDer.length - 32).toString("base64");
  const signRaw = (rawPayload: string): string =>
    sign(null, Buffer.from(rawPayload, "utf8"), privateKey).toString("base64");
  return {
    entry: { key_id: keyId, public_key: rawPubBase64 },
    rawPubBase64,
    signRaw,
  };
}

function makeValidKey(prefix = "SB", plan = "DESK", s1 = "ABCD", s2 = "EFGH", s3 = "JKMN", s4 = "2345") {
  const firstSix = [prefix, plan, s1, s2, s3, s4];
  const check = computeLicenseChecksum(firstSix);
  return `${firstSix.join("-")}-${check}`;
}

describe("license domain: key format, checksum & keyring", () => {
  it("LIC-1: validates 7-segment key format and SHA-256 checksum locally", () => {
    const validKey = makeValidKey();
    expect(validateLicenseKeyFormat(validKey.toLowerCase())).toEqual({
      valid: true,
      normalized: validKey,
    });
    expect(maskLicenseKeyLast4(validKey)).toBe(validKey.slice(-4));

    // Wrong checksum
    const badCheck = validKey.slice(0, -1) + (validKey.endsWith("A") ? "B" : "A");
    expect(validateLicenseKeyFormat(badCheck).valid).toBe(false);

    // Wrong segment count (5 instead of 7)
    expect(validateLicenseKeyFormat("SB-SHOP-ABCD-EFGH-JKMN").valid).toBe(false);

    // Disallowed alphabet chars (I, O, 0, 1)
    expect(validateLicenseKeyFormat("SB-SHOP-IIII-0000-1111-OOOO-ABCD").valid).toBe(false);

    // Unsafe server URL schemes rejected
    expect(isValidLicenseServerUrl("https://license.example.com")).toBe(true);
    expect(isValidLicenseServerUrl("file:///etc/passwd")).toBe(false);
    expect(isValidLicenseServerUrl("https://user:pass@license.example.com")).toBe(false);
  });

  it("LIC-2: verifies Ed25519 signature against keyring (header and body) and rejects tampered or unknown key_id", () => {
    const k1 = makeKeypair("k1");
    const k2 = makeKeypair("k2");
    const rogue = makeKeypair("rogue");
    const keyring = [k1.entry, k2.entry];

    const raw = JSON.stringify({
      valid: true,
      reason: "OK",
      product: "stockbill",
      key_id: "k2",
    });
    const sig = k2.signRaw(raw);

    expect(extractResponseSignature(sig, raw)).toBe(sig);
    expect(
      extractResponseSignature(null, JSON.stringify({ valid: true, signature: sig })),
    ).toBe(sig);

    expect(verifySignatureAgainstKeyring(raw, sig, keyring, "k2")?.key_id).toBe("k2");
    expect(verifySignatureAgainstKeyring(raw, sig, keyring, "k1")).toBeNull();
    expect(verifySignatureAgainstKeyring(raw + " ", sig, keyring, "k2")).toBeNull();
    expect(verifySignatureAgainstKeyring(raw, rogue.signRaw(raw), keyring, "k2")).toBeNull();
    expect(verifySignatureAgainstKeyring(raw, rogue.signRaw(raw), keyring, "rogue")).toBeNull();
  });
});

describe("license domain: state machine & offline rules", () => {
  const deviceId = computeDeviceId("machine-abc", "stockbill");
  const startMs = Date.parse("2026-01-01T00:00:00.000Z");

  it("LIC-3: starts 14-day trial using earlier dual-store timestamp and moves to read-only when ended", () => {
    const earlier = resolveEarlierIso("2026-01-10T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    expect(earlier).toBe("2026-01-01T00:00:00.000Z");

    const day5 = evaluateLicenseMachine({
      cached: null,
      keyring: [],
      expectedProductSlug: "stockbill",
      expectedDeviceId: deviceId,
      trialStartedAt: earlier,
      nowMs: startMs + 5 * DAY_MS,
    });
    expect(day5.status).toBe("trial");
    expect(day5.readOnly).toBe(false);
    expect(day5.trialDaysRemaining).toBe(9);

    const day15 = evaluateLicenseMachine({
      cached: null,
      keyring: [],
      expectedProductSlug: "stockbill",
      expectedDeviceId: deviceId,
      trialStartedAt: earlier,
      nowMs: startMs + 15 * DAY_MS,
    });
    expect(day15.status).toBe("read-only");
    expect(day15.readOnly).toBe(true);
    expect(day15.reason).toBe("EXPIRED");
  });

  it("LIC-7: perpetual license stays licensed offline for a simulated full year with quiet 60-day notice", () => {
    const kp = makeKeypair("k1");
    const rawPayload = JSON.stringify({
      valid: true,
      reason: "OK",
      product: "stockbill",
      plan: "Shop Perpetual",
      tier: "standard",
      device_id: deviceId,
      key_id: "k1",
      features: ["pos", "lan_sync"],
      limits: { max_devices: 2 },
      license_expires_at: null,
      updates_until: null,
      lease_expires_at: new Date(startMs + 7 * DAY_MS).toISOString(),
      offline_grace_days: 14,
    });
    const cached = {
      rawPayload,
      signature: kp.signRaw(rawPayload),
      licenseKey: makeValidKey(),
      activationToken: "tok-123",
      activatedAt: new Date(startMs).toISOString(),
      savedAt: new Date(startMs).toISOString(),
      lastVerifiedAt: new Date(startMs).toISOString(),
      source: "online" as const,
    };

    const day30 = evaluateLicenseMachine({
      cached,
      keyring: [kp.entry],
      expectedProductSlug: "stockbill",
      expectedDeviceId: deviceId,
      trialStartedAt: new Date(startMs - 30 * DAY_MS).toISOString(),
      nowMs: startMs + 30 * DAY_MS,
    });
    expect(day30.status).toBe("licensed");
    expect(day30.readOnly).toBe(false);
    expect(day30.showUnverifiedNotice).toBe(false);
    expect(hasFeature(day30.summary, "lan_sync")).toBe(true);
    expect(getLimit<number>(day30.summary, "max_devices")).toBe(2);

    const day365 = evaluateLicenseMachine({
      cached,
      keyring: [kp.entry],
      expectedProductSlug: "stockbill",
      expectedDeviceId: deviceId,
      trialStartedAt: new Date(startMs - 30 * DAY_MS).toISOString(),
      nowMs: startMs + 365 * DAY_MS,
    });
    expect(day365.status).toBe("licensed");
    expect(day365.readOnly).toBe(false);
    expect(day365.showUnverifiedNotice).toBe(true);
    expect(day365.unverifiedDays).toBe(365);
  });

  it("LIC-8: updates_until blocks only updates newer than the window while app keeps working", () => {
    const kp = makeKeypair("k1");
    const rawPayload = JSON.stringify({
      valid: true,
      reason: "OK",
      product: "stockbill",
      device_id: deviceId,
      key_id: "k1",
      license_expires_at: null,
      updates_until: "2026-12-31",
    });
    const cached = {
      rawPayload,
      signature: kp.signRaw(rawPayload),
      licenseKey: makeValidKey(),
      activationToken: "tok",
      activatedAt: new Date(startMs).toISOString(),
      savedAt: new Date(startMs).toISOString(),
      lastVerifiedAt: new Date(startMs).toISOString(),
      source: "online" as const,
    };

    const afterUpdates = evaluateLicenseMachine({
      cached,
      keyring: [kp.entry],
      expectedProductSlug: "stockbill",
      expectedDeviceId: deviceId,
      trialStartedAt: null,
      nowMs: Date.parse("2027-02-01T00:00:00.000Z"),
    });
    expect(afterUpdates.status).toBe("updates-expired");
    expect(afterUpdates.readOnly).toBe(false);

    expect(isUpdateAllowedByLicense("2026-12-31", "2026-12-31").allowed).toBe(true);
    const blocked = isUpdateAllowedByLicense("2026-12-31", "2027-01-15");
    expect(blocked.allowed).toBe(false);
    expect(blocked.message).toBe("Updates ended on 2026-12-31, renew to get this version.");
  });

  it("LIC-9: time-limited lease becomes licensed-unverified offline and read-only after license expiry", () => {
    const kp = makeKeypair("k1");
    const rawPayload = JSON.stringify({
      valid: true,
      reason: "OK",
      product: "stockbill",
      device_id: deviceId,
      key_id: "k1",
      lease_expires_at: new Date(startMs + 2 * DAY_MS).toISOString(),
      license_expires_at: new Date(startMs + 30 * DAY_MS).toISOString(),
    });
    const cached = {
      rawPayload,
      signature: kp.signRaw(rawPayload),
      licenseKey: makeValidKey(),
      activationToken: "tok",
      activatedAt: new Date(startMs).toISOString(),
      savedAt: new Date(startMs).toISOString(),
      lastVerifiedAt: new Date(startMs).toISOString(),
      source: "online" as const,
    };

    const unverified = evaluateLicenseMachine({
      cached,
      keyring: [kp.entry],
      expectedProductSlug: "stockbill",
      expectedDeviceId: deviceId,
      trialStartedAt: null,
      nowMs: startMs + 10 * DAY_MS,
    });
    expect(unverified.status).toBe("licensed-unverified");
    expect(unverified.readOnly).toBe(false);

    const expired = evaluateLicenseMachine({
      cached,
      keyring: [kp.entry],
      expectedProductSlug: "stockbill",
      expectedDeviceId: deviceId,
      trialStartedAt: null,
      nowMs: startMs + 31 * DAY_MS,
    });
    expect(expired.status).toBe("read-only");
    expect(expired.readOnly).toBe(true);
    expect(expired.reason).toBe("EXPIRED");
  });

  it("LIC-10: SEAT_LIMIT forces a counter terminal into read-only mode", () => {
    const seatLimited = evaluateLicenseMachine({
      cached: null,
      keyring: [],
      expectedProductSlug: "stockbill",
      expectedDeviceId: deviceId,
      trialStartedAt: null,
      terminalSeatLimitReason: true,
      nowMs: startMs,
    });
    expect(seatLimited.status).toBe("read-only");
    expect(seatLimited.readOnly).toBe(true);
    expect(seatLimited.reason).toBe("SEAT_LIMIT");
  });
});
