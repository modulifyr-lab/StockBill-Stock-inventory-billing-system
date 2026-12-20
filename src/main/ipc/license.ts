import type BetterSqlite3 from "better-sqlite3";
import { dialog, BrowserWindow } from "electron";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import type {
  ChooseOfflineLicenseResult,
  LicenseStateDto,
} from "@shared/ipc/license";
import { DomainError } from "../domain/errors";
import { getSessionRole } from "../session";
import {
  activateLicense,
  deactivateLicense,
  getLicenseState,
  importOfflineLicenseContent,
  saveLicenseConfig,
  validateLicense,
  type LicenseServiceDeps,
} from "../license/service";
import { handle, type HandlerContext } from "./handle";

const MAX_LIC_FILE_BYTES = 256 * 1024;

export const saveLicenseConfigSchema = z.object({
  serverUrl: z.string().trim().max(500).optional(),
  productSlug: z.string().trim().max(80).optional(),
  ed25519PublicKeyBase64: z.string().trim().max(2048).optional(),
});

export const activateLicenseSchema = z.object({
  licenseKey: z.string().trim().min(1, "License key is required.").max(120),
  deviceName: z.string().trim().max(120).optional(),
});

export const importOfflineLicenseSchema = z.object({
  content: z
    .string()
    .min(1, "License file content is empty.")
    .max(MAX_LIC_FILE_BYTES, "License file is too large."),
  filename: z.string().trim().max(255).optional(),
});

function assertOwnerIfSignedIn(ctx: HandlerContext): void {
  if (ctx.session !== null && getSessionRole(ctx.session) !== "owner") {
    throw new DomainError("FORBIDDEN", "Owner permission is required for this action.");
  }
}

export function buildLicenseHandlers(deps: LicenseServiceDeps = {}) {
  return {
    getState: (_input: void, ctx: HandlerContext): LicenseStateDto => {
      return getLicenseState(ctx.db, deps);
    },

    saveConfig: (
      input: z.infer<typeof saveLicenseConfigSchema>,
      ctx: HandlerContext,
    ): LicenseStateDto => {
      return saveLicenseConfig(ctx.db, input, deps);
    },

    activate: async (
      input: z.infer<typeof activateLicenseSchema>,
      ctx: HandlerContext,
    ): Promise<LicenseStateDto> => {
      assertOwnerIfSignedIn(ctx);
      return activateLicense(ctx.db, input, deps);
    },

    validate: async (_input: void, ctx: HandlerContext): Promise<LicenseStateDto> => {
      return validateLicense(ctx.db, deps);
    },

    deactivate: async (_input: void, ctx: HandlerContext): Promise<LicenseStateDto> => {
      return deactivateLicense(ctx.db, deps);
    },

    chooseOfflineFile: async (
      _input: void,
      ctx: HandlerContext,
    ): Promise<ChooseOfflineLicenseResult> => {
      assertOwnerIfSignedIn(ctx);
      const ownerWindow = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      const dialogOptions = {
        title: "Select StockBill License File (.lic)",
        properties: ["openFile" as const],
        filters: [
          { name: "License Files", extensions: ["lic", "json"] },
          { name: "All Files", extensions: ["*"] },
        ],
      };
      const result = ownerWindow
        ? await dialog.showOpenDialog(ownerWindow, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);

      if (result.canceled || result.filePaths.length === 0) {
        return { canceled: true };
      }

      const filePath = result.filePaths[0];
      if (!filePath) {
        return { canceled: true };
      }
      const stats = statSync(filePath);
      if (stats.size > MAX_LIC_FILE_BYTES) {
        throw new DomainError("VALIDATION", "The selected license file is too large.");
      }

      const content = readFileSync(filePath, "utf8");
      return {
        canceled: false,
        filename: basename(filePath),
        content,
      };
    },

    importOfflineFile: (
      input: z.infer<typeof importOfflineLicenseSchema>,
      ctx: HandlerContext,
    ): LicenseStateDto => {
      assertOwnerIfSignedIn(ctx);
      return importOfflineLicenseContent(ctx.db, input.content, deps);
    },
  };
}

/** Registers licensing IPC handlers (always executed locally on each PC). */
export function register(_db: BetterSqlite3.Database): void {
  const handlers = buildLicenseHandlers();

  handle("license:getState", z.void(), { auth: false }, handlers.getState);
  handle(
    "license:saveConfig",
    saveLicenseConfigSchema,
    { auth: true, roles: ["owner"] },
    handlers.saveConfig,
  );
  handle("license:activate", activateLicenseSchema, { auth: false }, handlers.activate);
  handle("license:validate", z.void(), { auth: false }, handlers.validate);
  handle(
    "license:deactivate",
    z.void(),
    { auth: true, roles: ["owner"] },
    handlers.deactivate,
  );
  handle("license:chooseOfflineFile", z.void(), { auth: false }, handlers.chooseOfflineFile);
  handle(
    "license:importOfflineFile",
    importOfflineLicenseSchema,
    { auth: false },
    handlers.importOfflineFile,
  );
}
