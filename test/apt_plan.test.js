const test = require('node:test');
const assert = require('node:assert');

const {
  simulateInstallCommand,
  aptInstallPlan,
  packageRecordsCommand,
  imageOnlyPlan,
  updateServices,
  updateDaemons,
} = require('../apt_plan');
const { createMaintenance, healthCheck } = require('../schedule');
const { waitForFluxOs } = require('../fluxos_ready');

// apt-get -s output captured from apt on Ubuntu 26.04, a local repository and
// an installed flux 9.1.0 and fluxbench 6.3.1.
const SIMULATION = `NOTE: This is only a simulation!
      apt-get needs root privileges for real execution.
Reading package lists...
Building dependency tree...
Reading state information...
`;

const BOTH_PUBLISHED = `${SIMULATION}The following additional packages will be installed:
  fluxbench
The following packages will be upgraded:
  flux fluxbench
2 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.
Inst fluxbench [6.3.1] (6.5.0 localhost [amd64]) []
Inst flux [9.1.0] (9.2.0 localhost [amd64])
Conf fluxbench (6.5.0 localhost [amd64])
Conf flux (9.2.0 localhost [amd64])
`;

const UNMET = `${SIMULATION}Some packages could not be installed. This may mean that you have
requested an impossible situation or if you are using the unstable
distribution that some required packages have not yet been created
or been moved out of Incoming.
The following information may help to resolve the situation:

The following packages have unmet dependencies:
 flux : Depends: fluxbench (>= 6.5.0) but 6.3.1 is to be installed
E: Unable to satisfy dependencies. Reached two conflicting assignments:
`;

const REMOVES = `${SIMULATION}The following packages will be REMOVED:
  fluxbench
The following packages will be upgraded:
  flux
1 upgraded, 0 newly installed, 1 to remove and 0 not upgraded.
Remv fluxbench [6.3.1]
Inst flux [9.1.0] (9.2.0 localhost [amd64])
Conf flux (9.2.0 localhost [amd64])
`;

const exit100 = Object.assign(new Error('Command failed: apt-get -s install flux'), { code: 100 });

test('both released: installable, and both are installed together', () => {
  const plan = aptInstallPlan({ error: null, stdout: BOTH_PUBLISHED, stderr: '' }, ['flux']);
  assert.strictEqual(plan.installable, true);
  assert.strictEqual(plan.reason, '');
  assert.deepStrictEqual(plan.installs, { fluxbench: '6.5.0', flux: '9.2.0' });
  assert.deepStrictEqual(plan.removes, []);
});

test('packages asked for together are installable when apt installs every one', () => {
  const plan = aptInstallPlan(ok(BOTH_PUBLISHED), ['flux', 'fluxbench']);
  assert.strictEqual(plan.installable, true);
  assert.deepStrictEqual(plan.installs, { fluxbench: '6.5.0', flux: '9.2.0' });
});

test('packages asked for together are not installable when apt leaves one out', () => {
  const plan = aptInstallPlan(ok(FLUX_ALONE), ['flux', 'fluxbench']);
  assert.strictEqual(plan.installable, false);
  assert.strictEqual(plan.reason, 'apt would not install fluxbench');
});

test('a release whose dependency is not out yet is not installable', () => {
  const plan = aptInstallPlan({ error: exit100, stdout: UNMET, stderr: '' }, ['flux']);
  assert.strictEqual(plan.installable, false);
  assert.match(plan.reason, /Depends: fluxbench \(>= 6\.5\.0\)/);
});

test('an install that would remove a package is not installable', () => {
  const plan = aptInstallPlan({ error: null, stdout: REMOVES, stderr: '' }, ['flux']);
  assert.strictEqual(plan.installable, false);
  assert.deepStrictEqual(plan.removes, ['fluxbench']);
  assert.match(plan.reason, /remove fluxbench/);
});

test('a plan that does not install the package asked for is not installable', () => {
  const stdout = `${SIMULATION}0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n`;
  const plan = aptInstallPlan({ error: null, stdout, stderr: '' }, ['flux']);
  assert.strictEqual(plan.installable, false);
  assert.match(plan.reason, /would not install flux/);
});

test('apt failing without naming a dependency gives its last error line', () => {
  const stderr = 'E: Could not get lock /var/lib/dpkg/lock-frontend\n';
  const plan = aptInstallPlan({ error: exit100, stdout: '', stderr }, ['flux']);
  assert.strictEqual(plan.installable, false);
  assert.strictEqual(
    plan.reason,
    'apt refused it: E: Could not get lock /var/lib/dpkg/lock-frontend',
  );
});

const ARCANE = { isArcane: true, fluxdServiceName: 'fluxd.service' };
const LEGACY = { isArcane: false, fluxdServiceName: 'zelcash.service' };
const ok = (stdout) => ({ error: null, stdout, stderr: '' });
const FLUX_ALONE = `${SIMULATION}The following packages will be upgraded:
  flux
1 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.
Inst flux [9.1.0] (9.1.1 localhost [amd64])
Conf flux (9.1.1 localhost [amd64])
`;

test('on ArcaneOS an install of flux alone restarts fluxd only', () => {
  assert.deepStrictEqual(updateServices(aptInstallPlan(ok(FLUX_ALONE), ['flux']), ARCANE), {
    stop: [['stop', 'fluxd.service']],
    start: [['start', '--no-block', 'fluxd.service']],
    answers: ['fluxd'],
  });
});

test('on ArcaneOS an install that upgrades fluxbench restarts fluxbenchd and starts FluxOS, whichever package was asked for', () => {
  for (const pkgs of [['flux'], ['fluxbench'], ['flux', 'fluxbench']]) {
    assert.deepStrictEqual(
      updateServices(aptInstallPlan(ok(BOTH_PUBLISHED), pkgs), ARCANE),
      {
        stop: [
          ['stop', 'fluxd.service'],
          ['stop', 'fluxbenchd.service'],
        ],
        start: [
          ['start', 'fluxbenchd.service'],
          ['start', '--no-block', 'fluxos.service'],
          ['start', '--no-block', 'fluxd.service'],
        ],
        answers: ['fluxd', 'fluxbench', 'FluxOS'],
      },
      pkgs.join(' '),
    );
  }
});

test("on a legacy node every install restarts fluxd's service only", () => {
  for (const [stdout, pkgs] of [
    [FLUX_ALONE, ['flux']],
    [BOTH_PUBLISHED, ['flux']],
    [BOTH_PUBLISHED, ['fluxbench']],
    [BOTH_PUBLISHED, ['flux', 'fluxbench']],
  ]) {
    assert.deepStrictEqual(
      updateServices(aptInstallPlan(ok(stdout), pkgs), LEGACY),
      {
        stop: [['stop', 'zelcash.service']],
        start: [['start', '--no-block', 'zelcash.service']],
        answers: ['fluxd', 'fluxbench'],
      },
      pkgs.join(' '),
    );
  }
});

// A daemon that refuses `refusals` asks, then answers.
function daemon(refusals) {
  let asked = 0;
  const answers = async () => {
    asked += 1;
    return asked > refusals;
  };
  answers.asked = () => asked;
  return answers;
}

const SERVICES = {
  stop: [['stop', 'fluxd.service']],
  start: [['start', '--no-block', 'fluxd.service']],
  answers: ['fluxd'],
};

// waitForFluxOs on a clock that only its own waits move.
const waitUpTo = (maxWaitMs) => (answers) => {
  let clock = 0;
  return waitForFluxOs(answers, {
    maxWaitMs,
    pollMs: 5,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
};

test('a daemon update stops, installs, starts, and is over once every daemon it stopped answers', async () => {
  const steps = [];
  const fluxd = daemon(2);
  const fluxbench = daemon(0);
  const result = await updateDaemons({
    services: { ...SERVICES, answers: ['fluxd', 'fluxbench'] },
    systemctl: async (calls) => steps.push(...calls.map((c) => c.join(' '))),
    install: async () => steps.push('install'),
    answers: { fluxd, fluxbench },
    wait: waitUpTo(1000),
  });
  assert.deepStrictEqual(steps, [
    'stop fluxd.service',
    'install',
    'start --no-block fluxd.service',
  ]);
  assert.strictEqual(result.answered, true);
  assert.deepStrictEqual(result.silent, []);
  assert.strictEqual(fluxd.asked(), 3);
  assert.strictEqual(fluxbench.asked(), 1, 'a daemon that answered is not asked again');
});

test('no health check runs while a started fluxd has not answered', async () => {
  const maintenance = createMaintenance();
  const logs = [];
  let checks = 0;
  const asked = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const fluxd = () => {
    asked.resolve();
    return answer.promise;
  };
  const update = maintenance.during('Fluxd', () =>
    updateDaemons({
      services: SERVICES,
      systemctl: async () => {},
      install: async () => {},
      answers: { fluxd },
      wait: waitUpTo(1000),
    }),
  );
  await asked.promise;
  await healthCheck({
    maintenance,
    check: async () => {
      checks += 1;
    },
    log: (line) => logs.push(line),
  });
  assert.strictEqual(checks, 0);
  assert.deepStrictEqual(logs, ['Watchdog checking skipped: Fluxd update in progress']);
  answer.resolve(true);
  assert.strictEqual((await update).answered, true);
  await healthCheck({
    maintenance,
    check: async () => {
      checks += 1;
    },
  });
  assert.strictEqual(checks, 1);
});

test('a daemon that never answers ends the update when the wait runs out, named', async () => {
  const result = await updateDaemons({
    services: { ...SERVICES, answers: ['fluxd', 'fluxbench'] },
    systemctl: async () => {},
    install: async () => {},
    answers: { fluxd: async () => false, fluxbench: async () => true },
    wait: waitUpTo(20),
  });
  assert.strictEqual(result.answered, false);
  assert.deepStrictEqual(result.silent, ['fluxd']);
});

test('a failed install still starts the services and waits for them, then fails', async () => {
  const steps = [];
  const fluxd = daemon(1);
  await assert.rejects(
    updateDaemons({
      services: SERVICES,
      systemctl: async (calls) => steps.push(...calls.map((c) => c.join(' '))),
      install: async () => {
        throw new Error('apt failed');
      },
      answers: { fluxd },
      wait: waitUpTo(1000),
    }),
    /apt failed/,
  );
  assert.deepStrictEqual(steps, ['stop fluxd.service', 'start --no-block fluxd.service']);
  assert.strictEqual(fluxd.asked(), 2);
});

test("the simulation runs in the C locale, so apt's messages are read the same on every node", () => {
  assert.strictEqual(
    simulateInstallCommand(['flux']),
    'LC_ALL=C apt-get -s install flux < /dev/null',
  );
});

test('packages installed together are simulated in one run', () => {
  assert.strictEqual(
    simulateInstallCommand(['flux', 'fluxbench']),
    'LC_ALL=C apt-get -s install flux fluxbench < /dev/null',
  );
});

// apt-cache show output captured on a production ArcaneOS node (flux 9.1.0, fluxbench 6.3.1, the
// noble suite of apt.runonflux.io); the 10.0.0 and 7.0.0 records are the same with the field the
// image-only releases carry.
const record = (pkg, version, extra = '') => `Package: ${pkg}
Version: ${version}
Source: ${pkg}
Maintainer: Flux Foundation <info@runonflux.io>
Homepage: https://runonflux.io
Vcs-Git: https://github.com/runonflux/${pkg === 'flux' ? 'fluxd' : pkg}.git
Architecture: amd64
Depends: libc6 (>= 2.17), libgcc1 (>= 1:3.0), libgomp1 (>= 4.9), libstdc++6 (>= 5.2)
${extra}Priority: optional
Section: utils
Filename: pool/main/${pkg[0]}/${pkg}/${pkg}_${version}_amd64.deb
Description: ${pkg}
Description-md5: 
`;
const IMAGE_ONLY = 'Flux-Image-Only: yes\n';
const shown = (...records) => ({ error: null, stdout: records.join('\n'), stderr: '' });
const BOTH_PLAN = {
  installable: true,
  installs: { flux: '10.0.0', fluxbench: '7.0.0' },
  removes: [],
  reason: '',
};

test('the package records asked for are the versions the plan installs', () => {
  assert.strictEqual(
    packageRecordsCommand(BOTH_PLAN),
    'LC_ALL=C apt-cache show --no-all-versions flux=10.0.0 fluxbench=7.0.0 < /dev/null',
  );
});

test('a plan installing releases without the field stays installable', () => {
  const plan = { ...BOTH_PLAN, installs: { flux: '9.1.0', fluxbench: '6.3.1' } };
  assert.deepStrictEqual(
    imageOnlyPlan(plan, shown(record('flux', '9.1.0'), record('fluxbench', '6.3.1'))),
    plan,
  );
});

test('a plan installing image-only releases is not installable, and names them', () => {
  const plan = imageOnlyPlan(
    BOTH_PLAN,
    shown(record('flux', '10.0.0', IMAGE_ONLY), record('fluxbench', '7.0.0', IMAGE_ONLY)),
  );
  assert.strictEqual(plan.installable, false);
  assert.strictEqual(plan.reason, 'flux and fluxbench ship only in the ArcaneOS image');
});

test('one image-only release among the planned installs makes the plan not installable', () => {
  const plan = imageOnlyPlan(
    BOTH_PLAN,
    shown(record('flux', '10.0.0'), record('fluxbench', '7.0.0', IMAGE_ONLY)),
  );
  assert.strictEqual(plan.installable, false);
  assert.strictEqual(plan.reason, 'fluxbench ships only in the ArcaneOS image');
});

test('a planned install apt shows no record for makes the plan not installable', () => {
  const plan = imageOnlyPlan(BOTH_PLAN, shown(record('flux', '10.0.0')));
  assert.strictEqual(plan.installable, false);
  assert.strictEqual(plan.reason, 'apt shows no package record for fluxbench');
});

test('records apt cannot show make the plan not installable', () => {
  const plan = imageOnlyPlan(BOTH_PLAN, {
    error: new Error('exit 100'),
    stdout: '',
    stderr: 'E: Could not open lock file',
  });
  assert.strictEqual(plan.installable, false);
  assert.strictEqual(
    plan.reason,
    'apt cannot show its package records: E: Could not open lock file',
  );
});

test('a plan that is already not installable is returned as it is', () => {
  const plan = { ...BOTH_PLAN, installable: false, reason: 'apt would remove fluxbench' };
  assert.deepStrictEqual(imageOnlyPlan(plan, shown()), plan);
});
