import type { ChannelName } from "./index";

export type ChannelAccess = "read" | "mutate";

export const CHANNELS = [
  "app:getVersion",
  "auth:status",
  "auth:setup",
  "auth:login",
  "auth:logout",
  "inventory:list",
  "inventory:alertSummary",
  "inventory:categories",
  "inventory:save",
  "inventory:delete",
  "inventory:adjustStock",
  "inventory:applyStocktake",
  "inventory:adjustments",
  "inventory:movements",
  "inventory:importCsv",
  "suppliers:listActive",
  "suppliers:productOptions",
  "suppliers:list",
  "suppliers:get",
  "suppliers:save",
  "suppliers:delete",
  "suppliers:setProducts",
  "invoices:create",
  "payments:record",
  "po:list",
  "po:suggestLowStock",
  "po:create",
  "po:updateStatus",
  "po:convertToInvoice",
  "customers:listActive",
  "customers:list",
  "customers:get",
  "customers:save",
  "customers:delete",
  "customers:recordPayment",
  "sales:picker",
  "sales:save",
  "sales:day",
  "sales:update",
  "sales:delete",
  "sales:getBill",
  "sales:createReturn",
  "sales:voidBill",
  "dashboard:get",
  "dashboard:getLowStock",
  "reports:get",
  "reports:exportCsv",
  "settings:get",
  "settings:save",
  "language:get",
  "language:set",
  "window:getMode",
  "window:setMode",
  "staff:list",
  "staff:create",
  "staff:toggleActive",
  "staff:updateRole",
  "staff:resetPassword",
  "backup:export",
  "backup:import",
  "backup:resetDemo",
  "backup:getAutoConfig",
  "backup:saveAutoConfig",
  "backup:chooseDirectory",
  "backup:runNow",
  "backup:restoreAuto",
  "audit:list",
  "expenses:list",
  "expenses:save",
  "expenses:delete",
  "shifts:current",
  "shifts:open",
  "shifts:close",
  "shifts:history",
  "updater:getState",
  "updater:saveConfig",
  "updater:check",
  "updater:download",
  "updater:install",
  "sync:getConfig",
  "sync:saveConfig",
  "sync:regenerateKey",
  "sync:testConnection",
  "sync:getStatus",
  "sync:triggerSync",
  "license:getState",
  "license:saveConfig",
  "license:activate",
  "license:validate",
  "license:deactivate",
  "license:chooseOfflineFile",
  "license:importOfflineFile",
  "pdf:saveCurrent",
] as const satisfies readonly ChannelName[];

/**
 * Exhaustive classification used by the central read-only license gate in `src/main/ipc/handle.ts`.
 * In read-only mode, every `mutate` channel is refused while every `read` channel remains available
 * (viewing, searching, printing/reprinting, CSV/PDF export, backup/restore, settings & license management).
 * Adding a new channel without classifying it here fails both TypeScript compilation and the gate test.
 */
export const CHANNEL_ACCESS: Record<ChannelName, ChannelAccess> = {
  "app:getVersion": "read",
  "auth:status": "read",
  "auth:setup": "read",
  "auth:login": "read",
  "auth:logout": "read",

  "inventory:list": "read",
  "inventory:alertSummary": "read",
  "inventory:categories": "read",
  "inventory:save": "mutate",
  "inventory:delete": "mutate",
  "inventory:adjustStock": "mutate",
  "inventory:applyStocktake": "mutate",
  "inventory:adjustments": "read",
  "inventory:movements": "read",
  "inventory:importCsv": "mutate",

  "suppliers:listActive": "read",
  "suppliers:productOptions": "read",
  "suppliers:list": "read",
  "suppliers:get": "read",
  "suppliers:save": "mutate",
  "suppliers:delete": "mutate",
  "suppliers:setProducts": "mutate",
  "invoices:create": "mutate",
  "payments:record": "mutate",

  "po:list": "read",
  "po:suggestLowStock": "read",
  "po:create": "mutate",
  "po:updateStatus": "mutate",
  "po:convertToInvoice": "mutate",

  "customers:listActive": "read",
  "customers:list": "read",
  "customers:get": "read",
  "customers:save": "mutate",
  "customers:delete": "mutate",
  "customers:recordPayment": "mutate",

  "sales:picker": "read",
  "sales:save": "mutate",
  "sales:day": "read",
  "sales:update": "mutate",
  "sales:delete": "mutate",
  "sales:getBill": "read",
  "sales:createReturn": "mutate",
  "sales:voidBill": "mutate",

  "dashboard:get": "read",
  "dashboard:getLowStock": "read",

  "reports:get": "read",
  "reports:exportCsv": "read",

  "settings:get": "read",
  "settings:save": "mutate",
  "language:get": "read",
  "language:set": "read",
  "window:getMode": "read",
  "window:setMode": "read",

  "staff:list": "read",
  "staff:create": "mutate",
  "staff:toggleActive": "mutate",
  "staff:updateRole": "mutate",
  "staff:resetPassword": "mutate",

  "backup:export": "read",
  "backup:import": "read",
  "backup:resetDemo": "mutate",
  "backup:getAutoConfig": "read",
  "backup:saveAutoConfig": "read",
  "backup:chooseDirectory": "read",
  "backup:runNow": "read",
  "backup:restoreAuto": "read",

  "audit:list": "read",

  "expenses:list": "read",
  "expenses:save": "mutate",
  "expenses:delete": "mutate",

  "shifts:current": "read",
  "shifts:open": "mutate",
  "shifts:close": "mutate",
  "shifts:history": "read",

  "updater:getState": "read",
  "updater:saveConfig": "read",
  "updater:check": "read",
  "updater:download": "read",
  "updater:install": "read",

  "sync:getConfig": "read",
  "sync:saveConfig": "read",
  "sync:regenerateKey": "read",
  "sync:testConnection": "read",
  "sync:getStatus": "read",
  "sync:triggerSync": "read",

  "license:getState": "read",
  "license:saveConfig": "read",
  "license:activate": "read",
  "license:validate": "read",
  "license:deactivate": "read",
  "license:chooseOfflineFile": "read",
  "license:importOfflineFile": "read",

  "pdf:saveCurrent": "read",
};

export function isMutatingChannel(channel: ChannelName): boolean {
  return CHANNEL_ACCESS[channel] === "mutate";
}

type Assert<T extends true> = T;

/**
 * Compile-time guarantee that the runtime list and the contract never drift.
 * If a channel is added to `IpcChannels` but not here (or the other way round)
 * this type resolves to `Assert<false>` and the typecheck fails.
 */
export type ChannelsMatchContract = Assert<
  ChannelName extends (typeof CHANNELS)[number]
    ? (typeof CHANNELS)[number] extends ChannelName
      ? true
      : false
    : false
>;
