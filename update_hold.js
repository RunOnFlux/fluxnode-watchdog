/**
 * Holds back a FluxOS commit whose update stopped FluxOS and failed, so each update check
 * does not stop FluxOS for the same commit again. The hold is on that commit alone: a newer
 * commit is tried at once, and the held one again once the hold has passed.
 */

const fs = require('fs');

const HOLD_MS = 24 * 60 * 60 * 1000;

// The updateFluxOs outcomes that stopped FluxOS and left it off the commit.
const HELD_OUTCOMES = new Set(['checkout-failed', 'rolled-back', 'not-answering']);

/**
 * @param {string} file - Where the failed commit is remembered.
 * @param {string} commit
 * @param {number} [now]
 * @returns {number|null} When the commit's hold ends, in ms since the epoch; null when it
 *   is not held.
 */
function heldUntil(file, commit, now = Date.now()) {
  let failed;
  try {
    failed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (failed?.commit !== commit || !Number.isFinite(failed.at)) return null;
  const until = failed.at + HOLD_MS;

  return until > now ? until : null;
}

/**
 * Holds `commit` from now.
 * @param {string} file
 * @param {string} commit
 * @param {number} [now]
 */
function hold(file, commit, now = Date.now()) {
  fs.writeFileSync(file, JSON.stringify({ commit, at: now }));
}

/**
 * Remembers a commit whose update stopped FluxOS and failed; an update that succeeded
 * clears what was remembered.
 * @param {string} file
 * @param {string} commit
 * @param {string} outcome - updateFluxOs's outcome.
 * @param {number} [now]
 */
function recordOutcome(file, commit, outcome, now = Date.now()) {
  if (HELD_OUTCOMES.has(outcome)) {
    hold(file, commit, now);
  } else if (outcome === 'updated') {
    fs.rmSync(file, { force: true });
  }
}

module.exports = { heldUntil, hold, recordOutcome, HOLD_MS };
