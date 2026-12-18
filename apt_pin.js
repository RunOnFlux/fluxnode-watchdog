const fs = require('node:fs');

/** Where apt reads the image-only pin. */
const IMAGE_ONLY_PIN_PATH = '/etc/apt/preferences.d/flux-image-only';

/**
 * apt preferences that keep fluxd 10 and fluxbench 7 onwards off an ArcaneOS image that installs
 * fluxd and fluxbench through apt. Those releases ship only in the ArcaneOS image and do not run
 * on an older one; apt never installs a version whose pin priority is below zero.
 */
const IMAGE_ONLY_PIN = `Explanation: fluxd 10 onwards ships only in the ArcaneOS image
Package: flux
Pin: version /^[1-9][0-9]+\\./
Pin-Priority: -1

Explanation: fluxbench 7 onwards ships only in the ArcaneOS image
Package: fluxbench
Pin: version /^([7-9]|[1-9][0-9]+)\\./
Pin-Priority: -1
`;

/**
 * Makes `pinPath` hold IMAGE_ONLY_PIN, replacing it whole and durably when it does not.
 * @param {string} [pinPath]
 * @returns {boolean} whether the file holds the pin
 */
function ensureImageOnlyPin(pinPath = IMAGE_ONLY_PIN_PATH) {
  try {
    if (fs.readFileSync(pinPath, 'utf8') === IMAGE_ONLY_PIN) return true;
  } catch {
    // absent or unreadable: written below
  }
  const temporary = `${pinPath}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'w', 0o644);
    try {
      fs.writeFileSync(fd, IMAGE_ONLY_PIN);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, pinPath);
    return fs.readFileSync(pinPath, 'utf8') === IMAGE_ONLY_PIN;
  } catch (error) {
    console.log(`The apt pin ${pinPath} cannot be written: ${error.message}`);
    return false;
  }
}

module.exports = { IMAGE_ONLY_PIN, IMAGE_ONLY_PIN_PATH, ensureImageOnlyPin };
