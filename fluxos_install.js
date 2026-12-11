/**
 * Updates the FluxOS checkout to a commit while FluxOS keeps running for all but the swap.
 *
 * The new commit's dependencies are installed into a staging directory beside the checkout
 * (`<root>.next`) while the old FluxOS still serves. Only once that install has finished is
 * FluxOS stopped: the checkout moves to the commit, the staged `node_modules` is renamed into
 * place and the old one aside (`<root>.prev`), and FluxOS is started. Both directories sit
 * beside the checkout so the renames stay on one filesystem and never show in its git status.
 *
 * A checkout with commits of its own, a commit whose package.json names no version, or a
 * staging install that fails or times out, leaves FluxOS untouched. A FluxOS that answered
 * before the update and does not answer with the new version in time is rolled back: the checkout returns to its commit,
 * the previous `node_modules` is renamed back, and the old version is started. Nothing is moved
 * unless the stop succeeded, and whatever fails while FluxOS is stopped, it is started again.
 */

const fs = require('fs');
const path = require('node:path');
const { promisify } = require('util');
const { execFile } = require('child_process');
const { runProcessGroup, failureReason, DEFAULT_GRACE_MS } = require('./process_group');

const execFilePromise = promisify(execFile);

// Nothing is down while the staging install runs, so it may take as long as a slow link
// needs; the first install from a new lock rebuilds every package.
const STAGE_TIMEOUT_MS = 20 * 60 * 1000;
const GIT_TIMEOUT_MS = 2 * 60 * 1000;

// Every registry connection stays on IPv4, which every node has. Falling back to an IPv6
// that does not route leaves a connection waiting minutes, and npm holds only so many open.
const NPM_NODE_OPTIONS = '--dns-result-order=ipv4first --no-network-family-autoselection';

function npmEnv(env) {
  return { ...env, NODE_OPTIONS: [env.NODE_OPTIONS, NPM_NODE_OPTIONS].filter(Boolean).join(' ') };
}

function stageDirFor(fluxOsRootDir) {
  return `${fluxOsRootDir}.next`;
}

function previousDirFor(fluxOsRootDir) {
  return `${fluxOsRootDir}.prev`;
}

async function git(fluxOsRootDir, args) {
  const { stdout } = await execFilePromise('git', ['-C', fluxOsRootDir, ...args], {
    timeout: GIT_TIMEOUT_MS,
  });

  return stdout.trim();
}

/**
 * Whether the commit holds the file; asked by exit status alone.
 * @returns {Promise<boolean>}
 */
async function commitHasFile(fluxOsRootDir, commit, file) {
  try {
    await git(fluxOsRootDir, ['cat-file', '-e', `${commit}:${file}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `ancestor` is an ancestor of `commit`; asked by exit status alone.
 * @returns {Promise<boolean>}
 */
async function isAncestor(fluxOsRootDir, ancestor, commit) {
  try {
    await git(fluxOsRootDir, ['merge-base', '--is-ancestor', ancestor, commit]);
    return true;
  } catch {
    return false;
  }
}

async function writeFromCommit(fluxOsRootDir, commit, file, stageDir) {
  const { stdout } = await execFilePromise(
    'git',
    ['-C', fluxOsRootDir, 'show', `${commit}:${file}`],
    { timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
  );
  fs.writeFileSync(path.join(stageDir, file), stdout);
}

/**
 * Installs the commit's production dependencies into the staging directory. `npm ci` from
 * the commit's lock when it has one, `npm install` from its package.json otherwise.
 * @param {object} options
 * @param {string} options.fluxOsRootDir
 * @param {string} options.commit
 * @param {string[]} [options.npmArgs] - Flags this node's installs always use.
 * @param {string} [options.npm] - The npm executable.
 * @param {number} [options.timeoutMs]
 * @param {number} [options.graceMs]
 * @param {object} [options.env] - The environment npm runs with, IPv4 added.
 * @returns {Promise<{ok: boolean, reason?: string, output?: string}>}
 */
async function stageModules({
  fluxOsRootDir,
  commit,
  npmArgs = [],
  npm = 'npm',
  timeoutMs = STAGE_TIMEOUT_MS,
  graceMs = DEFAULT_GRACE_MS,
  env = process.env,
}) {
  const stageDir = stageDirFor(fluxOsRootDir);
  const hasLock = await commitHasFile(fluxOsRootDir, commit, 'package-lock.json');
  try {
    // A previous node_modules left by a rollback that could not reset belongs to no version
    // in use; dropping it first keeps the install to one copy beside the live one.
    fs.rmSync(previousDirFor(fluxOsRootDir), { recursive: true, force: true });
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.mkdirSync(stageDir, { recursive: true });
    await writeFromCommit(fluxOsRootDir, commit, 'package.json', stageDir);
    if (hasLock) await writeFromCommit(fluxOsRootDir, commit, 'package-lock.json', stageDir);
  } catch (error) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    return { ok: false, reason: error.message };
  }

  const result = await runProcessGroup({
    command: [npm, hasLock ? 'ci' : 'install', '--omit=dev', ...npmArgs],
    cwd: stageDir,
    env: npmEnv(env),
    timeoutMs,
    graceMs,
  });
  if (!result.ok) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    return { ok: false, reason: failureReason(result), output: result.output };
  }
  if (!fs.existsSync(path.join(stageDir, 'node_modules'))) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    return { ok: false, reason: 'the install left no node_modules' };
  }

  return { ok: true };
}

/**
 * Renames the staged node_modules into the checkout and the live one aside. Called with
 * FluxOS stopped.
 */
function swapInStagedModules(fluxOsRootDir) {
  const live = path.join(fluxOsRootDir, 'node_modules');
  const previousDir = previousDirFor(fluxOsRootDir);
  const previous = path.join(previousDir, 'node_modules');
  fs.rmSync(previousDir, { recursive: true, force: true });
  fs.mkdirSync(previousDir, { recursive: true });
  if (fs.existsSync(live)) fs.renameSync(live, previous);
  try {
    fs.renameSync(path.join(stageDirFor(fluxOsRootDir), 'node_modules'), live);
  } catch (error) {
    if (fs.existsSync(previous)) fs.renameSync(previous, live);
    throw error;
  }
  fs.rmSync(stageDirFor(fluxOsRootDir), { recursive: true, force: true });
}

/**
 * Renames the previous node_modules back into the checkout, by renames alone: the live one
 * goes aside first and comes back if the previous one cannot be put in place. Called with
 * FluxOS stopped.
 */
function restorePreviousModules(fluxOsRootDir) {
  const live = path.join(fluxOsRootDir, 'node_modules');
  const previousDir = previousDirFor(fluxOsRootDir);
  const previous = path.join(previousDir, 'node_modules');
  if (!fs.existsSync(previous)) return;
  const discarded = path.join(previousDir, 'discarded');
  const hadLive = fs.existsSync(live);
  if (hadLive) fs.renameSync(live, discarded);
  try {
    fs.renameSync(previous, live);
  } catch (error) {
    if (hadLive) fs.renameSync(discarded, live);
    throw error;
  }
  fs.rmSync(previousDir, { recursive: true, force: true });
}

/**
 * Stops FluxOS, runs `work` once the stop has succeeded, and starts FluxOS again whatever
 * happened.
 * @returns {Promise<*>} What `work` returned, or `{stopError}` when the stop failed and `work`
 *   did not run.
 */
async function whileStopped({ stop, start }, work) {
  try {
    const stopped = await stop();
    if (stopped?.error) return { stopError: stopped.error };
    return await work();
  } finally {
    await start();
  }
}

/**
 * Moves the checkout to `commit`: a fast-forward of the branch it is on, so the code is
 * exactly the commit whose dependencies were staged.
 */
async function checkoutCommit(fluxOsRootDir, commit) {
  await git(fluxOsRootDir, ['checkout', '.']);
  await git(fluxOsRootDir, ['merge', '--ff-only', commit]);
}

/**
 * @param {object} options
 * @param {string} options.fluxOsRootDir
 * @param {string} options.commit - The commit to update to, already fetched.
 * @param {() => Promise<{error?: Error}|void>} options.stop - Stops FluxOS; an error means it
 *   may still be running.
 * @param {() => Promise<void>} options.start - Starts FluxOS.
 * @param {(version: string) => Promise<boolean>} options.answersWith - Waits until FluxOS
 *   answers with this version, and says whether it did.
 * @param {() => Promise<boolean>} [options.answersNow] - Whether FluxOS answers now, with any
 *   version. A FluxOS that did not answer before the update is not rolled back.
 * @param {string[]} [options.npmArgs]
 * @param {string} [options.npm]
 * @param {number} [options.stageTimeoutMs]
 * @param {<T>(work: () => Promise<T>) => Promise<T>} [options.during] - Runs everything from the
 *   stop to the outcome; the install before it runs outside.
 * @returns {Promise<{outcome: 'updated'|'not-fast-forward'|'not-staged'|'checkout-failed'|
 *   'not-stopped'|'not-answering'|'rolled-back'|'rollback-failed',
 *   reason?: string, output?: string}>}
 */
async function updateFluxOs({
  fluxOsRootDir,
  commit,
  stop,
  start,
  answersWith,
  answersNow = async () => true,
  npmArgs = [],
  npm = 'npm',
  stageTimeoutMs = STAGE_TIMEOUT_MS,
  during = (work) => work(),
}) {
  if (!(await isAncestor(fluxOsRootDir, 'HEAD', commit))) {
    return {
      outcome: 'not-fast-forward',
      reason: `the checkout has commits of its own that ${commit} does not hold`,
    };
  }
  // The version the updated FluxOS must answer with.
  let version;
  try {
    ({ version } = JSON.parse(await git(fluxOsRootDir, ['show', `${commit}:package.json`])));
  } catch (error) {
    return { outcome: 'not-staged', reason: `${commit}'s package.json: ${error.message}` };
  }
  if (typeof version !== 'string' || version === '') {
    return { outcome: 'not-staged', reason: `${commit}'s package.json names no version` };
  }
  const staged = await stageModules({
    fluxOsRootDir,
    commit,
    npmArgs,
    npm,
    timeoutMs: stageTimeoutMs,
  });
  if (!staged.ok) return { outcome: 'not-staged', reason: staged.reason, output: staged.output };

  const before = await git(fluxOsRootDir, ['rev-parse', 'HEAD']);
  const previousVersion = JSON.parse(
    fs.readFileSync(path.join(fluxOsRootDir, 'package.json'), 'utf8'),
  ).version;

  const answeredBefore = await answersNow();
  return during(async () => {
    // The packages move first: a rename rarely fails and undoes itself when it does, while git,
    // which fails more often, changes nothing when it cannot take its lock.
    const swapped = await whileStopped({ stop, start }, async () => {
      try {
        swapInStagedModules(fluxOsRootDir);
      } catch (error) {
        fs.rmSync(stageDirFor(fluxOsRootDir), { recursive: true, force: true });
        return { ok: false, reason: error.message };
      }
      try {
        await checkoutCommit(fluxOsRootDir, commit);
        return { ok: true };
      } catch (error) {
        const reasons = [error.message];
        try {
          restorePreviousModules(fluxOsRootDir);
        } catch (restoreError) {
          reasons.push(`the previous node_modules could not be restored: ${restoreError.message}`);
        }
        try {
          await git(fluxOsRootDir, ['reset', '--hard', before]);
        } catch (resetError) {
          reasons.push(`the reset to ${before} failed: ${resetError.message}`);
        }
        return { ok: false, reason: reasons.join('; ') };
      }
    });
    if (swapped.stopError) {
      fs.rmSync(stageDirFor(fluxOsRootDir), { recursive: true, force: true });
      return {
        outcome: 'not-stopped',
        reason: `FluxOS did not stop: ${swapped.stopError.message}`,
      };
    }
    if (!swapped.ok) return { outcome: 'checkout-failed', reason: swapped.reason };

    if (await answersWith(version)) {
      fs.rmSync(previousDirFor(fluxOsRootDir), { recursive: true, force: true });
      return { outcome: 'updated' };
    }
    // The previous version is no better: the new one, which may be the fix, is kept.
    if (!answeredBefore) {
      fs.rmSync(previousDirFor(fluxOsRootDir), { recursive: true, force: true });
      return {
        outcome: 'not-answering',
        reason: `FluxOS ${previousVersion} did not answer before the update, and ${version}, kept, has not answered either`,
      };
    }

    // The previous modules go back only with the previous code: a checkout that cannot be
    // reset keeps the new modules its code needs.
    const rolledBack = await whileStopped({ stop, start }, async () => {
      try {
        await git(fluxOsRootDir, ['reset', '--hard', before]);
        restorePreviousModules(fluxOsRootDir);
      } catch (error) {
        return {
          outcome: 'rollback-failed',
          reason: `FluxOS ${version} did not answer and ${previousVersion} could not be restored: ${error.message}`,
        };
      }
      return {
        outcome: 'rolled-back',
        reason: `FluxOS ${version} did not answer; ${previousVersion} restored`,
      };
    });
    if (rolledBack.stopError) {
      return {
        outcome: 'rollback-failed',
        reason: `FluxOS ${version} did not answer and did not stop for the rollback: ${rolledBack.stopError.message}`,
      };
    }
    return rolledBack;
  });
}

module.exports = {
  updateFluxOs,
  stageModules,
  stageDirFor,
  previousDirFor,
  STAGE_TIMEOUT_MS,
};
