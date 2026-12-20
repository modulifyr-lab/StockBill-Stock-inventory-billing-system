import React, { useEffect, useState } from "react";
import type { LicenseStateDto } from "@shared/ipc/license";
import { call } from "../api";
import { useTranslation } from "../i18n";
import { ConfirmDialog } from "./ConfirmDialog";
import { Button, Field, TextInput } from "./Controls";
import { Panel } from "./Panel";
import { Stamp } from "./Stamp";
import { useToast } from "./Toast";

function statusMeta(status: LicenseStateDto["status"]): {
  kind: "paid" | "due" | "nearing" | "neutral";
  labelKey:
    | "lic.statusTrial"
    | "lic.statusLicensed"
    | "lic.statusUnverified"
    | "lic.statusUpdatesExpired"
    | "lic.statusReadOnly"
    | "lic.statusUnlicensed";
} {
  switch (status) {
    case "licensed":
      return { kind: "paid", labelKey: "lic.statusLicensed" };
    case "trial":
      return { kind: "nearing", labelKey: "lic.statusTrial" };
    case "licensed-unverified":
      return { kind: "nearing", labelKey: "lic.statusUnverified" };
    case "updates-expired":
      return { kind: "nearing", labelKey: "lic.statusUpdatesExpired" };
    case "read-only":
      return { kind: "due", labelKey: "lic.statusReadOnly" };
    default:
      return { kind: "neutral", labelKey: "lic.statusUnlicensed" };
  }
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso.trim())) return iso.trim();
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().slice(0, 10);
}

export function LicenseSettingsPanel(): React.JSX.Element {
  const { t } = useTranslation();
  const { success, error: toastError } = useToast();

  const [state, setState] = useState<LicenseStateDto | null>(null);
  const [licenseKeyInput, setLicenseKeyInput] = useState("");
  const [busy, setBusy] = useState<"activate" | "validate" | "import" | "deactivate" | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [confirmDeactivate, setConfirmDeactivate] = useState(false);
  const [copiedDeviceId, setCopiedDeviceId] = useState(false);

  const publish = (next: LicenseStateDto) => {
    setState(next);
    window.dispatchEvent(new CustomEvent("stockbill:license-updated", { detail: next }));
  };

  useEffect(() => {
    let cancelled = false;
    call("license:getState", undefined)
      .then((res) => {
        if (!cancelled && res && typeof res === "object" && "status" in res) {
          setState(res);
        }
      })
      .catch(() => {
        // Ignore partial mocks that do not implement license:getState
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!state) {
    return <></>;
  }

  const meta = statusMeta(state.status);
  const lease = state.lease;

  async function handleActivate(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    setPanelError(null);
    setBusy("activate");
    try {
      const next = await call("license:activate", { licenseKey: licenseKeyInput });
      setLicenseKeyInput("");
      publish(next);
      success(t("lic.activated"));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not activate license.";
      setPanelError(msg);
      toastError(msg);
    } finally {
      setBusy(null);
    }
  }

  async function handleCheckNow(): Promise<void> {
    setPanelError(null);
    setBusy("validate");
    try {
      const next = await call("license:validate", undefined);
      publish(next);
      success(t("lic.checked"));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not check license.";
      setPanelError(msg);
      toastError(msg);
    } finally {
      setBusy(null);
    }
  }

  async function handleImportFile(): Promise<void> {
    setPanelError(null);
    setBusy("import");
    try {
      const picked = await call("license:chooseOfflineFile", undefined);
      if (picked.canceled || !picked.content) return;
      const next = await call("license:importOfflineFile", {
        content: picked.content,
        filename: picked.filename,
      });
      publish(next);
      success(t("lic.imported"));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not import .lic file.";
      setPanelError(msg);
      toastError(msg);
    } finally {
      setBusy(null);
    }
  }

  async function handleDeactivate(): Promise<void> {
    setPanelError(null);
    setBusy("deactivate");
    try {
      const next = await call("license:deactivate", undefined);
      publish(next);
      setConfirmDeactivate(false);
      success(t("lic.deactivated"));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not deactivate this computer.";
      setPanelError(msg);
      toastError(msg);
    } finally {
      setBusy(null);
    }
  }

  async function handleCopyDeviceId(): Promise<void> {
    try {
      await navigator.clipboard.writeText(state!.deviceId);
      setCopiedDeviceId(true);
      setTimeout(() => setCopiedDeviceId(false), 1800);
    } catch {
      // Ignore clipboard failures
    }
  }

  const noticeText =
    panelError ??
    (state.showUnverifiedNotice
      ? t("lic.unverifiedNote", { days: state.unverifiedDays })
      : state.reason === "SEAT_LIMIT"
        ? t("lic.seatLimitBanner")
        : state.status === "read-only"
          ? state.message ?? t("lic.readOnlyBanner")
          : state.status === "updates-expired" && state.updatesUntil
            ? t("lic.updatesExpiredBanner", { date: formatDate(state.updatesUntil) })
            : !state.config.configured
              ? t("lic.notConfiguredHint")
              : state.message);

  return (
    <div id="license-section" style={{ marginTop: "var(--space-6)" }}>
      <Panel
        title={
          <span
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "var(--space-4)",
              width: "100%",
            }}
          >
            <span>{t("lic.panelTitle")}</span>
            <Stamp kind={meta.kind}>{t(meta.labelKey)}</Stamp>
          </span>
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-4)" }}>
          {noticeText && (
            <div
              role={panelError || state.status === "read-only" ? "alert" : "status"}
              style={{
                padding: "var(--space-3)",
                border: `var(--border-thin) solid ${panelError || state.status === "read-only" ? "var(--red)" : "var(--rule)"}`,
                color: panelError || state.status === "read-only" ? "var(--red)" : "var(--ink-soft)",
                fontSize: "var(--text-sm)",
                background: "var(--paper)",
              }}
            >
              {noticeText}
            </div>
          )}

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
              gap: "var(--space-3)",
              padding: "var(--space-3)",
              border: "var(--border-thin) solid var(--rule)",
              background: "var(--paper)",
              fontSize: "var(--text-sm)",
            }}
          >
            <div>
              <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-soft)", textTransform: "uppercase" }}>
                {t("lic.plan")}
              </div>
              <div style={{ fontWeight: 600, marginTop: "2px" }}>
                {lease
                  ? [lease.planName ?? lease.planCode, lease.tier].filter(Boolean).join(" · ") || "—"
                  : state.status === "trial"
                    ? t("lic.statusTrial")
                    : "—"}
              </div>
            </div>

            <div>
              <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-soft)", textTransform: "uppercase" }}>
                {t("lic.licenseKey")}
              </div>
              <div style={{ fontFamily: "var(--font-mono)", marginTop: "2px" }}>
                {state.keyLast4 ? `••••-${state.keyLast4}` : "—"}
              </div>
            </div>

            <div>
              <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-soft)", textTransform: "uppercase" }}>
                {lease ? t("lic.activatedAt") : t("lic.trialEnds")}
              </div>
              <div style={{ fontFamily: "var(--font-mono)", marginTop: "2px" }}>
                {lease
                  ? formatDate(lease.activatedAt)
                  : state.trialEndsAt
                    ? `${formatDate(state.trialEndsAt)} (${t("lic.trialDaysLeft", { days: state.trialDaysRemaining ?? 0 })})`
                    : "—"}
              </div>
            </div>

            <div>
              <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-soft)", textTransform: "uppercase" }}>
                {t("lic.updatesUntil")}
              </div>
              <div style={{ fontFamily: "var(--font-mono)", marginTop: "2px" }}>
                {state.updatesUntil
                  ? formatDate(state.updatesUntil)
                  : lease
                    ? t("lic.updatesLifetime")
                    : "—"}
              </div>
            </div>

            <div>
              <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-soft)", textTransform: "uppercase" }}>
                {t("lic.seats")}
              </div>
              <div style={{ fontFamily: "var(--font-mono)", marginTop: "2px" }}>
                {lease && lease.seatsTotal !== null
                  ? `${lease.seatsUsed ?? 1} / ${lease.seatsTotal}`
                  : "—"}
              </div>
            </div>

            <div>
              <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-soft)", textTransform: "uppercase" }}>
                {t("lic.lastVerified")}
              </div>
              <div style={{ fontFamily: "var(--font-mono)", marginTop: "2px" }}>
                {formatDate(lease?.lastVerifiedAt ?? state.lastCheckedAt)}
              </div>
            </div>

            <div style={{ gridColumn: "1 / -1" }}>
              <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-soft)", textTransform: "uppercase" }}>
                {t("lic.deviceId")}
              </div>
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: "var(--space-2)",
                  marginTop: "2px",
                }}
              >
                <span style={{ fontFamily: "var(--font-mono)", fontWeight: 600, wordBreak: "break-all" }}>
                  {state.deviceId}
                </span>
                <Button
                  type="button"
                  onClick={() => void handleCopyDeviceId()}
                  style={{ padding: "0 var(--space-2)", fontSize: "var(--text-xs)" }}
                >
                  {copiedDeviceId ? t("lic.copied") : t("lic.copyDeviceId")}
                </Button>
              </div>
            </div>
          </div>

          <form
            onSubmit={(e) => void handleActivate(e)}
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "flex-end",
              gap: "var(--space-2)",
            }}
          >
            <div style={{ flex: "1 1 300px" }}>
              <Field label={t("lic.keyLabel")}>
                <TextInput
                  value={licenseKeyInput}
                  onChange={(e) => setLicenseKeyInput(e.target.value.toUpperCase())}
                  placeholder={t("lic.keyPlaceholder")}
                  style={{ fontFamily: "var(--font-mono)" }}
                />
              </Field>
            </div>
            <Button
              type="submit"
              variant="primary"
              disabled={busy !== null || !licenseKeyInput.trim()}
            >
              {busy === "activate" ? t("lic.activating") : t("lic.activateBtn")}
            </Button>
            <Button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleCheckNow()}
            >
              {busy === "validate" ? t("lic.checking") : t("lic.checkNowBtn")}
            </Button>
            <Button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleImportFile()}
            >
              {busy === "import" ? t("lic.importing") : t("lic.importLicBtn")}
            </Button>
            {(lease || state.hasStoredKey) && (
              <Button
                type="button"
                variant="danger"
                disabled={busy !== null}
                onClick={() => setConfirmDeactivate(true)}
              >
                {busy === "deactivate" ? t("lic.deactivating") : t("lic.deactivateBtn")}
              </Button>
            )}
          </form>
        </div>
      </Panel>

      <ConfirmDialog
        open={confirmDeactivate}
        title={t("lic.deactivateTitle")}
        message={t("lic.deactivateMsg")}
        confirmLabel={busy === "deactivate" ? t("lic.deactivating") : t("lic.deactivateBtn")}
        busy={busy === "deactivate"}
        destructive
        onConfirm={() => void handleDeactivate()}
        onCancel={() => {
          if (busy !== "deactivate") setConfirmDeactivate(false);
        }}
      />
    </div>
  );
}
