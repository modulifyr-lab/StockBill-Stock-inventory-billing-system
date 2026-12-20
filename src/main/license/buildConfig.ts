import { DEFAULT_PRODUCT_SLUG } from "@shared/license";

export interface KeyringEntry {
  key_id: string;
  public_key: string;
}

/**
 * Compile-time configuration injected by electron-vite `define` from build
 * environment variables. Only PUBLIC verification keys belong here — never
 * embed private signing keys or API secrets.
 */
declare const __STOCKBILL_LICENSE_SERVER_URL__: string | undefined;
declare const __STOCKBILL_LICENSE_KEYRING_JSON__: string | undefined;
declare const __STOCKBILL_UPDATE_FEED_URL__: string | undefined;

function readDefine(fn: () => string | undefined): string {
  try {
    return (fn() ?? "").trim();
  } catch {
    return "";
  }
}

export function getBuildProductSlug(): string {
  return DEFAULT_PRODUCT_SLUG;
}

export function getBuildLicenseServerUrl(env: Record<string, string | undefined> = process.env): string {
  const fromDefine = readDefine(() =>
    typeof __STOCKBILL_LICENSE_SERVER_URL__ !== "undefined"
      ? __STOCKBILL_LICENSE_SERVER_URL__
      : undefined,
  );
  const value = fromDefine || (env.STOCKBILL_LICENSE_SERVER_URL ?? "").trim();
  return value.replace(/\/+$/, "");
}

export function parseKeyringJson(raw: string): KeyringEntry[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) return [];
    const entries: KeyringEntry[] = [];
    for (const item of parsed) {
      if (
        typeof item === "object" &&
        item !== null &&
        typeof (item as { key_id?: unknown }).key_id === "string" &&
        typeof (item as { public_key?: unknown }).public_key === "string"
      ) {
        const key_id = (item as { key_id: string }).key_id.trim();
        const public_key = (item as { public_key: string }).public_key.trim();
        if (key_id && public_key) {
          entries.push({ key_id, public_key });
        }
      }
    }
    return entries;
  } catch {
    return [];
  }
}

export function getBuildKeyring(env: Record<string, string | undefined> = process.env): KeyringEntry[] {
  const fromDefine = readDefine(() =>
    typeof __STOCKBILL_LICENSE_KEYRING_JSON__ !== "undefined"
      ? __STOCKBILL_LICENSE_KEYRING_JSON__
      : undefined,
  );
  if (fromDefine) {
    return parseKeyringJson(fromDefine);
  }
  const fromEnvJson = env.STOCKBILL_LICENSE_KEYRING_JSON ?? "";
  if (fromEnvJson.trim()) {
    return parseKeyringJson(fromEnvJson);
  }
  const singleKey = (env.STOCKBILL_LICENSE_PUBLIC_KEY ?? "").trim();
  if (singleKey) {
    return [{ key_id: "default", public_key: singleKey }];
  }
  return [];
}

export function getBuildUpdateFeedUrl(env: Record<string, string | undefined> = process.env): string {
  const fromDefine = readDefine(() =>
    typeof __STOCKBILL_UPDATE_FEED_URL__ !== "undefined"
      ? __STOCKBILL_UPDATE_FEED_URL__
      : undefined,
  );
  const value = fromDefine || (env.STOCKBILL_UPDATE_FEED_URL ?? "").trim();
  return value.replace(/\/+$/, "");
}
