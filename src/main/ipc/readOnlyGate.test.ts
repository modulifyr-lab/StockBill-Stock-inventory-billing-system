import type BetterSqlite3 from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { CHANNEL_ACCESS, CHANNELS, isMutatingChannel } from "@shared/ipc/channels";

vi.mock("electron", () => ({
  app: { getVersion: () => "0.0.0", getPath: () => "/tmp" },
  dialog: { showOpenDialog: vi.fn() },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));

import { openDatabase } from "../db/connection";
import { createHandler, setReadOnlyChecker } from "./handle";

describe("LIC-11: central read-only mode IPC gate", () => {
  afterEach(() => {
    setReadOnlyChecker(null);
  });

  it("LIC-11: every IPC channel has an explicit read or mutate classification", () => {
    for (const channel of CHANNELS) {
      const access = CHANNEL_ACCESS[channel];
      expect(access === "read" || access === "mutate", `${channel} must be classified`).toBe(true);
    }
    expect(Object.keys(CHANNEL_ACCESS).sort()).toEqual([...CHANNELS].sort());
  });

  it("LIC-11: in read-only mode every mutating channel is refused and every read channel remains accessible", async () => {
    const db: BetterSqlite3.Database = openDatabase(":memory:");
    const ownerCtx = {
      db,
      session: { userId: 1, username: "owner", role: "owner" as const },
    };
    setReadOnlyChecker(() => true);

    try {
      for (const channel of CHANNELS) {
        const wrapped = createHandler(
          z.unknown(),
          { auth: false, channel },
          () => ({ allowed: true }),
        );
        const result = await wrapped(undefined, ownerCtx);
        if (isMutatingChannel(channel)) {
          expect(result.ok, `${channel} should be blocked in read-only mode`).toBe(false);
          if (!result.ok) {
            expect(result.error.code, `${channel} error code`).toBe("LICENSE_READ_ONLY");
          }
        } else {
          expect(result.ok, `${channel} should stay allowed in read-only mode`).toBe(true);
        }
      }
    } finally {
      db.close();
    }
  });
});
