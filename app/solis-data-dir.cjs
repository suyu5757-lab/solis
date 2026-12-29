'use strict';

/**
 * Resolves the packaged macOS data directory with a safe fallback from `Solis`
 * to legacy `Coopanion` when the user has not yet run `pnpm run solis:migrate`.
 */
const fs = require('node:fs');
const path = require('node:path');

/**
 * @param {{ appDataDir: string, fsImpl?: typeof fs }} options
 * @returns {{ dataDir: string, solisDir: string, legacyDir: string, reusedLegacy: boolean }}
 */
function resolvePackagedDataDir(options) {
  const fsImpl = options.fsImpl ?? fs;
  const solisDir = path.join(options.appDataDir, 'Solis');
  const legacyDir = path.join(options.appDataDir, 'Coopanion');
  const solisReady = fsImpl.existsSync(path.join(solisDir, 'home'));
  const legacyReady = fsImpl.existsSync(path.join(legacyDir, 'home'));
  if (!solisReady && legacyReady) {
    return { dataDir: legacyDir, solisDir, legacyDir, reusedLegacy: true };
  }
  return { dataDir: solisDir, solisDir, legacyDir, reusedLegacy: false };
}

module.exports = { resolvePackagedDataDir };
