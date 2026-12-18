/**
 * Whether a checkout's installed node_modules is what its package-lock.json says a production
 * install holds. npm records the tree it installed in `node_modules/.package-lock.json`; every
 * package the lock needs in production must be there at the lock's version and integrity, and
 * nothing may be there that the lock does not list. A dev, optional or peer package may be
 * absent: production and `--legacy-peer-deps` installs leave them out.
 */

const fs = require('fs');
const path = require('node:path');

// A lock or install record without `packages` (lockfileVersion 1) names no install paths, so
// it cannot be compared.
function readPackages(file) {
  const { packages } = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!packages || typeof packages !== 'object') throw new Error(`${file} has no packages`);
  return packages;
}

const isInstallPath = (key) => key.startsWith('node_modules/') || key.includes('/node_modules/');

/**
 * @param {string} dir - The checkout.
 * @returns {{state: 'match'|'mismatch'|'unknown', reason?: string}} `unknown` when the lock or
 *   npm's record of the install cannot be read or has no `packages`: nothing is known to be
 *   wrong.
 */
function installedModules(dir) {
  let lock;
  let installed;
  try {
    lock = readPackages(path.join(dir, 'package-lock.json'));
    installed = readPackages(path.join(dir, 'node_modules', '.package-lock.json'));
  } catch (error) {
    return { state: 'unknown', reason: error.message };
  }

  const missing = [];
  const wrong = [];
  for (const [key, wanted] of Object.entries(lock)) {
    if (!isInstallPath(key) || wanted.link) continue;
    const have = installed[key];
    if (!have) {
      if (!(wanted.dev || wanted.optional || wanted.peer || wanted.devOptional)) missing.push(key);
      continue;
    }
    const integrityDiffers =
      wanted.integrity && have.integrity && have.integrity !== wanted.integrity;
    if (have.version !== wanted.version || integrityDiffers) {
      wrong.push(`${key} ${have.version} for ${wanted.version}`);
    }
  }
  const extra = Object.keys(installed).filter((key) => isInstallPath(key) && !lock[key]);

  if (!missing.length && !wrong.length && !extra.length) return { state: 'match' };
  const parts = [
    missing.length && `${missing.length} missing (${missing[0]})`,
    wrong.length && `${wrong.length} at another version (${wrong[0]})`,
    extra.length && `${extra.length} not in the lock (${extra[0]})`,
  ].filter(Boolean);
  return { state: 'mismatch', reason: parts.join(', ') };
}

module.exports = { installedModules };
