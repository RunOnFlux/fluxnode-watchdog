/**
 * The simulation aptInstallPlan reads. It runs in the C locale, so apt's
 * messages, which aptInstallPlan matches, are the same on every node.
 * @param {string[]} pkgs - the packages installed together
 * @returns {string} shell command
 */
function simulateInstallCommand(pkgs) {
  return `LC_ALL=C apt-get -s install ${pkgs.join(' ')} < /dev/null`;
}

/**
 * What `apt-get -s install <pkgs>` would do, read from its output.
 *
 * The simulation prints one line per action: `Inst <pkg> [<installed>] (<new> ...)`,
 * `Remv <pkg> [<installed>]` and `Conf ...`. A package whose dependencies apt
 * cannot meet (one released before the package it depends on) makes apt print
 * the unmet dependencies and exit non-zero.
 * @param {{error: Error|null, stdout: string, stderr: string}} result - the simulation's run
 * @param {string[]} pkgs - the packages asked for
 * @returns {{installable: boolean, installs: Object<string, string>, removes: string[], reason: string}}
 *   `installable` only when apt would install every package in `pkgs` and
 *   remove nothing; `reason` says why not, and is '' when it is.
 */
function aptInstallPlan(result, pkgs) {
  const installs = {};
  const removes = [];
  for (const line of (result.stdout || '').split('\n')) {
    const inst = /^Inst (\S+) (?:\[[^\]]*\] )?\((\S+)/.exec(line);
    if (inst) installs[inst[1]] = inst[2];
    const remv = /^Remv (\S+)/.exec(line);
    if (remv) removes.push(remv[1]);
  }

  const missing = pkgs.filter((pkg) => !installs[pkg]);
  let reason = '';
  if (result.error) {
    const unmet = (result.stdout + result.stderr)
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /Depends:|Breaks:|Conflicts:/.test(l));
    reason = unmet.length
      ? `apt cannot meet its dependencies: ${unmet.join('; ')}`
      : `apt refused it: ${(result.stderr || result.error.message).trim().split('\n').pop()}`;
  } else if (removes.length) {
    reason = `apt would remove ${removes.join(', ')}`;
  } else if (missing.length) {
    reason = `apt would not install ${missing.join(', ')}`;
  }
  return { installable: reason === '', installs, removes, reason };
}

/**
 * The package records of the versions `plan` installs, which imageOnlyPlan reads.
 * @param {{installs: Object<string, string>}} plan - from aptInstallPlan
 * @returns {string} shell command
 */
function packageRecordsCommand(plan) {
  const versions = Object.entries(plan.installs).map(([pkg, version]) => `${pkg}=${version}`);
  return `LC_ALL=C apt-cache show --no-all-versions ${versions.join(' ')} < /dev/null`;
}

/**
 * `plan` on ArcaneOS, where a release whose package record carries `Flux-Image-Only: yes` ships
 * in the image and is never installed through apt. A plan that installs one is not installable,
 * and neither is one whose records cannot be read.
 * @param {{installable: boolean, installs: Object<string, string>, reason: string}} plan - from
 *   aptInstallPlan
 * @param {{error: Error|null, stdout: string, stderr: string}} result - the run of
 *   packageRecordsCommand(plan)
 * @returns {{installable: boolean, installs: Object<string, string>, reason: string}}
 */
function imageOnlyPlan(plan, result) {
  if (!plan.installable) return plan;
  if (result.error) {
    const why = (result.stderr || result.error.message).trim().split('\n').pop();
    return { ...plan, installable: false, reason: `apt cannot show its package records: ${why}` };
  }
  const shown = new Set();
  const imageOnly = [];
  for (const record of (result.stdout || '').split(/\n\s*\n/)) {
    const pkg = /^Package:\s*(\S+)/m.exec(record);
    if (!pkg) continue;
    shown.add(pkg[1]);
    if (/^Flux-Image-Only:\s*yes\s*$/im.test(record)) imageOnly.push(pkg[1]);
  }
  const unshown = Object.keys(plan.installs).filter((pkg) => !shown.has(pkg));
  if (unshown.length) {
    return {
      ...plan,
      installable: false,
      reason: `apt shows no package record for ${unshown.join(', ')}`,
    };
  }
  if (!imageOnly.length) return plan;
  return {
    ...plan,
    installable: false,
    reason: `${imageOnly.join(' and ')} ${imageOnly.length > 1 ? 'ship' : 'ships'} only in the ArcaneOS image`,
  };
}

/**
 * The systemctl calls around an install of `plan`, stops before it and starts
 * after it, in order. fluxd is always restarted. On ArcaneOS fluxbenchd is its
 * own service, so an install that upgrades fluxbench, whichever package was
 * asked for, also restarts fluxbenchd and starts FluxOS, which an image that
 * requires fluxbenchd stops with it. Elsewhere starting fluxd's service starts
 * fluxbenchd. `answers` names every daemon the update stops, each of which has
 * to answer before the update is over.
 * @param {{installs: Object<string, string>}} plan - from aptInstallPlan
 * @param {{isArcane: boolean, fluxdServiceName: string}} node
 * @returns {{stop: string[][], start: string[][], answers: string[]}} systemctl
 *   arguments, and the daemons that answer after the start
 */
function updateServices(plan, { isArcane, fluxdServiceName }) {
  const fluxbench = isArcane && Boolean(plan.installs.fluxbench);
  const stop = [['stop', fluxdServiceName]];
  const start = [];
  const answers = ['fluxd'];
  if (fluxbench) {
    stop.push(['stop', 'fluxbenchd.service']);
    start.push(['start', 'fluxbenchd.service'], ['start', '--no-block', 'fluxos.service']);
    answers.push('fluxbench', 'FluxOS');
  } else if (!isArcane) {
    answers.push('fluxbench');
  }
  start.push(['start', '--no-block', fluxdServiceName]);

  return { stop, start, answers };
}

/**
 * Stops the services an install needs stopped, installs, starts them again whatever the install
 * did, and returns once every daemon the update stopped answers, or the wait runs out. An install
 * that failed is thrown after the wait.
 * @param {object} options
 * @param {{stop: string[][], start: string[][], answers: string[]}} options.services - from
 *   updateServices
 * @param {(steps: string[][]) => Promise<void>} options.systemctl
 * @param {() => Promise<void>} options.install
 * @param {Object<string, () => Promise<boolean>>} options.answers - Whether each daemon answers,
 *   by the names in `services.answers`.
 * @param {(answers: () => Promise<boolean>) => Promise<{answered: boolean, waitedMs: number}>}
 *   options.wait - Asks `answers` until it resolves true or the wait runs out.
 * @returns {Promise<{answered: boolean, waitedMs: number, silent: string[]}>} `silent` names the
 *   daemons that had not answered when the wait ended.
 */
async function updateDaemons({ services, systemctl, install, answers, wait }) {
  let failure;
  try {
    await systemctl(services.stop);
    await install();
  } catch (error) {
    failure = error;
  } finally {
    await systemctl(services.start);
  }
  let silent = services.answers;
  const { answered, waitedMs } = await wait(async () => {
    const results = await Promise.all(silent.map((name) => answers[name]()));
    silent = silent.filter((_, i) => !results[i]);
    return silent.length === 0;
  });
  if (failure) throw failure;

  return { answered, waitedMs, silent };
}

module.exports = {
  simulateInstallCommand,
  aptInstallPlan,
  packageRecordsCommand,
  imageOnlyPlan,
  updateServices,
  updateDaemons,
};
