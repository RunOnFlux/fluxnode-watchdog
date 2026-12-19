/**
 * The Flux team's hold on this node, and when to tell the operator.
 *
 * FluxOS publishes the hold in HOLD_FILE: the groups of the signed network policy
 * that hold the node, each with what is wrong and where the operator reaches the
 * team, and whether the node is out of service. It writes the file whenever the
 * hold changes and removes it when the node is held by no group, so a missing
 * file is a node not held. The watchdog follows the file and never asks FluxOS.
 *
 * The operator is told when a hold starts, when its groups change or it takes the
 * node out of service, again every REMINDER_MS while it stands, and once when it
 * ends.
 */

const fs = require('node:fs');
const path = require('node:path');

const HOLD_FILE = '/run/fluxos/teamhold.json';
const REMINDER_MS = 24 * 60 * 60 * 1000;
const NOT_HELD = Object.freeze({ held: false, outOfService: false, groups: [] });

/**
 * The hold the file says: not held when there is no file, null when it cannot be read.
 * @param {string} [file]
 * @returns {object|null}
 */
function readHoldFile(file = HOLD_FILE) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return NOT_HELD;
    console.error(`Team hold file ${file} cannot be read: ${error.message}`);
    return null;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    console.error(`Team hold file ${file} is malformed: ${error.message}`);
    return null;
  }
}

/**
 * Calls `onHold` with the hold the file says at once, and again each time the
 * file or its directory changes. The file's directory is watched for the file's
 * renames and removals, and its parent for the directory being made.
 * @param {(hold: object|null) => void} onHold
 * @param {{file?: string, watch?: typeof fs.watch}} [options]
 * @returns {() => void} Stops following.
 */
function followHoldFile(onHold, { file = HOLD_FILE, watch = fs.watch } = {}) {
  const dir = path.dirname(file);
  const name = path.basename(file);
  let dirWatcher = null;
  const read = () => onHold(readHoldFile(file));
  const watchDir = () => {
    if (dirWatcher) return;
    try {
      dirWatcher = watch(dir, (event, changed) => {
        if (changed === null || changed === name) read();
      });
      dirWatcher.on('error', () => {
        dirWatcher.close();
        dirWatcher = null;
        read();
      });
    } catch {
      dirWatcher = null;
    }
  };
  let parentWatcher = null;
  try {
    parentWatcher = watch(path.dirname(dir), (event, changed) => {
      if (changed !== null && changed !== path.basename(dir)) return;
      if (dirWatcher && !fs.existsSync(dir)) {
        dirWatcher.close();
        dirWatcher = null;
      }
      watchDir();
      read();
    });
  } catch (error) {
    console.error(`Team hold file ${file} is not followed: ${error.message}`);
  }
  watchDir();
  read();
  return () => {
    dirWatcher?.close();
    parentWatcher?.close();
  };
}

/**
 * @param {object} hold The hold, held.
 * @returns {string} What identifies its groups, their messages, and the switch.
 */
function holdKey(hold) {
  const groups = hold.groups
    .map((g) => [g.group, g.message, g.contact].join('\u001f'))
    .join('\u001e');
  return `${hold.outOfService === true}\u001d${groups}`;
}

/**
 * What the operator reads.
 * @param {object} hold The hold, held.
 * @param {boolean} still Whether this is a reminder.
 * @returns {string}
 */
function holdText(hold, still) {
  const messages = hold.groups.map((g) => g.message).join(' ');
  const contacts = [...new Set(hold.groups.map((g) => g.contact))].join(', ');
  const again = still ? 'still ' : '';
  if (hold.outOfService === true) {
    return `Your Flux node is ${again}held out of service by the Flux team: ${messages} Contact the team: ${contacts}`;
  }
  return (
    `Your Flux node is ${again}held by the Flux team: ${messages} It takes no new apps and is handing its apps ` +
    `back to the network. If it is not put right, the Flux team will take it out of service. Contact the team: ${contacts}`
  );
}

/**
 * What to tell the operator about the hold as last read.
 * @param {{key: string|null, alertedAt: number|null}} last What was last told.
 * @param {object|null} hold The hold; null when it has not been read.
 * @param {number} now Epoch ms.
 * @returns {{alert: ('held'|'released'|null), text: (string|null),
 *   last: {key: string|null, alertedAt: number|null}}}
 */
function teamHoldAlert(last, hold, now) {
  if (hold === null) return { alert: null, text: null, last };
  if (!hold.held || !Array.isArray(hold.groups) || hold.groups.length === 0) {
    const released = last.key !== null;
    return {
      alert: released ? 'released' : null,
      text: released ? 'The Flux team no longer holds this node.' : null,
      last: { key: null, alertedAt: null },
    };
  }
  const key = holdKey(hold);
  const changed = key !== last.key;
  const due = last.alertedAt === null || now - last.alertedAt >= REMINDER_MS;
  if (!changed && !due) return { alert: null, text: null, last };
  return { alert: 'held', text: holdText(hold, !changed), last: { key, alertedAt: now } };
}

module.exports = { HOLD_FILE, REMINDER_MS, followHoldFile, readHoldFile, teamHoldAlert };
