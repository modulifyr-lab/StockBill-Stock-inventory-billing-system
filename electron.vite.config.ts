import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";

const root = process.cwd();
const shared = resolve(root, "src/shared");

// Build-time public configuration injected into the MAIN process bundle only.
// Never put private signing keys, admin keys, or upload tokens here.
const licenseServerUrl = JSON.stringify(process.env.STOCKBILL_LICENSE_SERVER_URL ?? "");
const licenseKeyringJson = JSON.stringify(process.env.STOCKBILL_LICENSE_KEYRING_JSON ?? "[]");
const updateFeedUrl = JSON.stringify(process.env.STOCKBILL_UPDATE_FEED_URL ?? "");

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    define: {
      __STOCKBILL_LICENSE_SERVER_URL__: licenseServerUrl,
      __STOCKBILL_LICENSE_KEYRING_JSON__: licenseKeyringJson,
      __STOCKBILL_UPDATE_FEED_URL__: updateFeedUrl,
    },
    resolve: {
      alias: {
        "@shared": shared,
      },
    },
    build: {
      sourcemap: false,
      rollupOptions: {
        external: ["better-sqlite3"],
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        "@shared": shared,
      },
    },
    build: {
      sourcemap: false,
    },
  },
  renderer: {
    base: "./",
    root: "src/renderer",
    resolve: {
      alias: {
        "@shared": shared,
        "@": resolve(root, "src/renderer"),
      },
    },
    plugins: [react()],
    build: {
      sourcemap: false,
      rollupOptions: {
        input: resolve(root, "src/renderer/index.html"),
      },
    },
  },
});
