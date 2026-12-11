const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('node:path');

const { checkFluxOs } = require('../fluxos_update_check');
const updateHold = require('../update_hold');

const MATCH = { state: 'match' };
const MISMATCH = { state: 'mismatch', reason: '1 missing (node_modules/axios)' };

// A node on 8.25.0 whose branch has 8.26.0 at commit `new`, checked out at `old`.
function node(overrides = {}) {
  const calls = [];
  const options = {
    remoteVersion: '8.26.0',
    localVersion: '8.25.0',
    git: {
      fetch: async () => {
        calls.push('fetch');
        return true;
      },
      behind: async () => 3,
      upstream: async () => 'new',
      head: async () => 'old',
    },
    heldUntil: () => null,
    hold: (commit) => calls.push(`hold ${commit}`),
    install: async (commit) => {
      calls.push(`install ${commit}`);
      return { outcome: 'updated', version: '8.26.0' };
    },
    modules: () => MATCH,
    announce: async (version) => {
      calls.push(`announce ${version}`);
    },
    log: (line) => calls.push(line),
    ...overrides,
  };
  return {
    options,
    calls,
    acts: () => calls.filter((c) => /^(fetch|install|announce|hold) /.test(`${c} `)),
  };
}

test('a newer release is installed and announced', async () => {
  const { options, acts, calls } = node();
  assert.deepStrictEqual(await checkFluxOs(options), { fetchFailed: false });
  assert.deepStrictEqual(acts(), ['fetch', 'install new', 'announce 8.26.0']);
  assert.ok(calls.includes('Update successfully.'));
});

// A node() whose install ends at `version`.
function nodeInstalling(version, overrides) {
  const made = node(overrides);
  made.options.install = async (commit) => {
    made.calls.push(`install ${commit}`);
    return { outcome: 'updated', version };
  };
  return made;
}

test('a patch release is installed and not announced', async () => {
  const { options, acts } = nodeInstalling('8.26.1', { remoteVersion: '8.26.1' });
  await checkFluxOs(options);
  assert.deepStrictEqual(acts(), ['fetch', 'install new']);
});

test('the version announced is the one installed, not the one released', async () => {
  const newer = nodeInstalling('8.27.0', { remoteVersion: '8.26.1' });
  await checkFluxOs(newer.options);
  assert.deepStrictEqual(newer.acts(), ['fetch', 'install new', 'announce 8.27.0']);

  const patch = nodeInstalling('8.26.1', { remoteVersion: '8.26.0' });
  await checkFluxOs(patch.options);
  assert.deepStrictEqual(patch.acts(), ['fetch', 'install new']);
});

test('a commit that leaves the version as it was is installed and not announced', async () => {
  const { options, acts, calls } = nodeInstalling('8.25.0');
  await checkFluxOs(options);
  assert.deepStrictEqual(acts(), ['fetch', 'install new']);
  assert.ok(calls.includes('Update successfully.'));
});

test('an update that did not end updated is not announced', async () => {
  for (const outcome of [
    'not-fast-forward',
    'not-staged',
    'not-stopped',
    'checkout-failed',
    'rolled-back',
    'not-answering',
    'rollback-failed',
  ]) {
    const { options, acts, calls } = node();
    options.install = async (commit) => {
      calls.push(`install ${commit}`);
      return { outcome };
    };
    await checkFluxOs(options);
    assert.deepStrictEqual(acts(), ['fetch', 'install new'], outcome);
    assert.ok(!calls.includes('Update successfully.'), outcome);
  }
});

test('a release that is not newer is not fetched', async () => {
  for (const [remoteVersion, localVersion] of [
    ['8.25.0', '8.25.0'],
    ['8.24.0', '8.25.0'],
    ['', '8.25.0'],
    ['8.26.0', ''],
  ]) {
    const { options, acts } = node({ remoteVersion, localVersion });
    await checkFluxOs(options);
    assert.deepStrictEqual(acts(), [], `${remoteVersion} over ${localVersion}`);
  }
});

test('a failed fetch installs nothing', async () => {
  const { options, acts, calls } = node();
  options.git.fetch = async () => false;
  assert.deepStrictEqual(await checkFluxOs(options), { fetchFailed: true });
  assert.deepStrictEqual(acts(), []);
  assert.ok(calls.includes('FluxOS update skipped: fetch failed'));
});

test('a branch with nothing new installs nothing', async () => {
  const { options, acts, calls } = node();
  options.git.behind = async () => 0;
  await checkFluxOs(options);
  assert.deepStrictEqual(acts(), ['fetch']);
  assert.ok(calls.includes('FluxOS update skipped: nothing new on this branch'));
});

test('a held commit is not installed', async () => {
  const { options, acts, calls } = node({
    heldUntil: (commit) => (commit === 'new' ? Date.UTC(2026, 11, 19) : null),
  });
  await checkFluxOs(options);
  assert.deepStrictEqual(acts(), ['fetch']);
  assert.ok(
    calls.includes(
      'FluxOS update skipped: new failed on this node; it is tried again after 2026-12-19T00:00:00.000Z',
    ),
  );
});

test('a repair that leaves the packages unlike the lock holds the commit', async () => {
  const { options, acts, calls } = node({ remoteVersion: '8.25.0', modules: () => MISMATCH });
  await checkFluxOs(options);
  assert.deepStrictEqual(acts(), ['install old', 'hold old']);
  assert.ok(!calls.includes('FluxOS packages repaired.'));
});

test('a repair that matches the lock holds nothing', async () => {
  const states = [MISMATCH, MATCH];
  const { options, acts, calls } = node({ remoteVersion: '8.25.0', modules: () => states.shift() });
  await checkFluxOs(options);
  assert.deepStrictEqual(acts(), ['install old']);
  assert.ok(calls.includes('FluxOS packages repaired.'));
});

test('packages are checked when an update is skipped', async () => {
  const states = [MISMATCH, MATCH];
  const { options, acts } = node({ modules: () => states.shift() });
  options.git.fetch = async () => false;
  await checkFluxOs(options);
  assert.deepStrictEqual(acts(), ['install old']);
});

test('packages are not repaired after an update was tried', async () => {
  const { options, acts, calls } = node({
    modules: () => MISMATCH,
  });
  options.install = async (commit) => {
    calls.push(`install ${commit}`);
    return { outcome: 'rolled-back' };
  };
  await checkFluxOs(options);
  assert.deepStrictEqual(acts(), ['fetch', 'install new']);
});

test('packages are left alone when they match, cannot be compared, or the commit is unread or held', async () => {
  const cases = [
    ['match', { modules: () => MATCH }],
    ['unknown', { modules: () => ({ state: 'unknown', reason: 'no lock' }) }],
    [
      'held',
      { modules: () => MISMATCH, heldUntil: (c) => (c === 'old' ? Date.now() + 1000 : null) },
    ],
  ];
  for (const [name, overrides] of cases) {
    const { options, acts } = node({ remoteVersion: '8.25.0', ...overrides });
    await checkFluxOs(options);
    assert.deepStrictEqual(acts(), [], name);
  }
  const { options, acts } = node({ remoteVersion: '8.25.0', modules: () => MISMATCH });
  options.git.head = async () => null;
  await checkFluxOs(options);
  assert.deepStrictEqual(acts(), [], 'unread');
});

test('an update and a package repair that both fail are each tried once in the hold', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'update-check-test-')), 'hold.json');
  const { options, acts, calls } = node({
    modules: () => MISMATCH,
    heldUntil: (commit) => updateHold.heldUntil(file, commit),
  });
  options.install = async (commit) => {
    calls.push(`install ${commit}`);
    updateHold.recordOutcome(file, commit, 'not-answering');
    return { outcome: 'not-answering' };
  };
  for (let check = 0; check < 5; check += 1) await checkFluxOs(options);
  assert.deepStrictEqual(
    acts().filter((act) => act.startsWith('install')),
    ['install new', 'install old'],
  );
});
