/**
 * The FluxOS part of an update check. A newer release on the branch the checkout tracks is
 * installed unless its commit is held. A check that installs nothing compares the installed
 * packages with the checkout's lock, and reinstalls them for its commit when they differ.
 */

const { compareVersions } = require('./versions');

/**
 * @typedef {object} FluxOsGit
 * @property {() => Promise<boolean>} fetch - Fetches the tracked branch; whether it succeeded.
 * @property {() => Promise<number>} behind - Commits upstream that HEAD lacks.
 * @property {() => Promise<string>} upstream - The tracked branch's commit.
 * @property {() => Promise<string|null>} head - The checkout's commit; null when unread.
 */

/**
 * @param {object} options
 * @param {string} options.remoteVersion - The released version; '' when unread.
 * @param {string} options.localVersion - The installed version; '' when unread.
 * @param {FluxOsGit} options.git
 * @param {(commit: string) => (number|null)} options.heldUntil - When a commit's hold ends.
 * @param {(commit: string) => void} options.hold - Holds a commit whose package repair left the
 *   packages unlike the lock, so FluxOS is not stopped for it again at every check.
 * @param {(commit: string) => Promise<{outcome: string, version?: string}>} options.install -
 *   Updates FluxOS to the commit, packages first; `version` is the one installed.
 * @param {() => {state: 'match'|'mismatch'|'unknown', reason?: string}} options.modules - The
 *   installed packages against the checkout's lock.
 * @param {(version: string) => Promise<void>} options.announce - Tells the operator of the
 *   release installed: a new x.y.0. A patch, or a commit that leaves the version as it was, is
 *   installed quietly.
 * @param {(message: string) => void} [options.log]
 * @returns {Promise<{fetchFailed: boolean}>} Whether a newer release's fetch failed.
 */
async function checkFluxOs({
  remoteVersion,
  localVersion,
  git,
  heldUntil,
  hold,
  install,
  modules,
  announce,
  log = console.log,
}) {
  log(`FluxOS current: ${remoteVersion} installed: ${localVersion}`);
  let tried = false;
  let fetchFailed = false;
  if (
    remoteVersion !== '' &&
    localVersion !== '' &&
    compareVersions(remoteVersion, localVersion) > 0
  ) {
    log('New FluxOS version detected:');
    log('=================================================================');
    log('Local version: ' + localVersion);
    log('Remote version: ' + remoteVersion);
    log('=================================================================');
    // Fetch while FluxOS is still running: it is stopped only when the branch it is on has new
    // commits and their dependencies are installed.
    const fetched = await git.fetch();
    fetchFailed = !fetched;
    // Commits upstream that HEAD lacks; a branch's own local commits are not counted.
    const behind = await git.behind();
    const target = await git.upstream();
    const held = heldUntil(target);
    if (!fetched || !(behind > 0)) {
      log(
        fetched
          ? 'FluxOS update skipped: nothing new on this branch'
          : 'FluxOS update skipped: fetch failed',
      );
    } else if (held) {
      log(
        `FluxOS update skipped: ${target} failed on this node; it is tried again after ${new Date(held).toISOString()}`,
      );
    } else {
      tried = true;
      log(`Installing FluxOS ${target} dependencies beside the running one`);
      const result = await install(target);
      if (result.outcome === 'updated') {
        const { version } = result;
        if (version.endsWith('.0') && compareVersions(version, localVersion) > 0) {
          await announce(version);
        }
        log('Update successfully.');
      }
    }
    log(' ');
  }
  if (!tried) await repairModules({ git, heldUntil, hold, install, modules, log });
  return { fetchFailed };
}

/**
 * Packages that do not match the checkout's lock are installed again for the commit it is on.
 */
async function repairModules({ git, heldUntil, hold, install, modules, log }) {
  const installed = modules();
  if (installed.state === 'match') return;
  if (installed.state === 'unknown') {
    log(`FluxOS packages not checked against its lock: ${installed.reason}`);
    return;
  }
  const commit = await git.head();
  if (commit === null) {
    log(`FluxOS packages do not match its lock, and its commit is unread: ${installed.reason}`);
    return;
  }
  const held = heldUntil(commit);
  if (held) {
    log(
      `FluxOS packages do not match its lock; ${commit} failed on this node and is tried again after ${new Date(held).toISOString()}`,
    );
    return;
  }
  log(
    `FluxOS packages do not match its lock (${installed.reason}): installing ${commit}'s beside the running one`,
  );
  const result = await install(commit);
  if (result.outcome !== 'updated') return;
  const after = modules();
  if (after.state === 'mismatch') {
    hold(commit);
    log(
      `FluxOS packages still do not match its lock after the repair (${after.reason}): ${commit} is held`,
    );
    return;
  }
  log('FluxOS packages repaired.');
}

module.exports = { checkFluxOs };
