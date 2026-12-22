/**
 * Holds back a FluxOS commit whose update stopped FluxOS and failed, so each update check
 * does not stop FluxOS for the same commit again. Each commit has a hold of its own: a newer
 * commit is tried at once, and a held one again once its hold has passed.
 */

const fs = require('fs');

const HOLD_MS = 24 * 60 * 60 * 1000;

// The updateFluxOs outcomes that stopped FluxOS and left it off the commit.
const HELD_OUTCOMES = new Set(['checkout-failed', 'rolled-back', 'not-answering']);

/**
 * The commits held at `now`, each with when its hold began. A record that cannot be read
 * holds none.
 * @param {string} file
 * @param {number} now
 * @returns {Map<string, number>}
 */
function readHeld(file, now) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return new Map();
  }
  return new Map(
    Object.entries(record ?? {}).filter(([, at]) => Number.isFinite(at) && at + HOLD_MS > now),
  );
}

function writeHeld(file, held) {
  if (held.size === 0) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, JSON.stringify(Object.fromEntries(held)));
}

/**
 * @param {string} file - Where the failed commits are remembered.
 * @param {string} commit
 * @param {number} [now]
 * @returns {number|null} When the commit's hold ends, in ms since the epoch; null when it
 *   is not held.
 */
function heldUntil(file, commit, now = Date.now()) {
  const at = readHeld(file, now).get(commit);

  return at === undefined ? null : at + HOLD_MS;
}

/**
 * Holds `commit` from now.
 * @param {string} file
 * @param {string} commit
 * @param {number} [now]
 */
function hold(file, commit, now = Date.now()) {
  writeHeld(file, readHeld(file, now).set(commit, now));
}

/**
 * Remembers a commit whose update stopped FluxOS and failed; an update that succeeded
 * ends that commit's hold.
 * @param {string} file
 * @param {string} commit
 * @param {string} outcome - updateFluxOs's outcome.
 * @param {number} [now]
 */
function recordOutcome(file, commit, outcome, now = Date.now()) {
  if (HELD_OUTCOMES.has(outcome)) {
    hold(file, commit, now);
  } else if (outcome === 'updated') {
    const held = readHeld(file, now);
    held.delete(commit);
    writeHeld(file, held);
  }
}

module.exports = { heldUntil, hold, recordOutcome, HOLD_MS };
