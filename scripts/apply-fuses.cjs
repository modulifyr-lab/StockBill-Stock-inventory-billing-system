/* eslint-disable @typescript-eslint/no-require-imports */
const { FuseV1Options, FuseVersion, flipFuses } = require("@electron/fuses");
const path = require("node:path");

/**
 * electron-builder afterPack hook.
 * Hardens the shipped Electron binary by flipping security fuses before packaging.
 * Honest scope: this raises the effort of casual tampering/code injection, not unbreakability.
 */
exports.default = async function applyFuses(context) {
  const { appOutDir, electronPlatformName, packager } = context;
  const appName = packager.appInfo.productFilename;

  let electronBinaryPath;
  if (electronPlatformName === "darwin") {
    electronBinaryPath = path.join(appOutDir, `${appName}.app`);
  } else if (electronPlatformName === "win32") {
    electronBinaryPath = path.join(appOutDir, `${appName}.exe`);
  } else {
    electronBinaryPath = path.join(appOutDir, appName);
  }

  await flipFuses(electronBinaryPath, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });
};
