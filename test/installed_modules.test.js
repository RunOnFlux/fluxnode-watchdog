const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('node:path');

const { installedModules } = require('../installed_modules');

const pkg = (version, extra = {}) => ({ version, integrity: `sha512-${version}`, ...extra });

const LOCK = {
  '': { name: 'flux' },
  'node_modules/axios': pkg('1.21.1'),
  'node_modules/axios/node_modules/agent-base': pkg('7.1.4'),
  'node_modules/mocha': pkg('11.0.0', { dev: true }),
  'node_modules/fsevents': pkg('2.3.3', { optional: true }),
  'node_modules/react': pkg('19.0.0', { peer: true }),
  'node_modules/local': { link: true, resolved: 'lib/local' },
};
const INSTALLED = {
  'node_modules/axios': pkg('1.21.1'),
  'node_modules/axios/node_modules/agent-base': pkg('7.1.4'),
};

function tree({ lock = LOCK, installed = INSTALLED } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'installed-modules-test-'));
  if (lock)
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ packages: lock }));
  if (installed) {
    fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.writeFileSync(
      path.join(dir, 'node_modules', '.package-lock.json'),
      JSON.stringify({ packages: installed }),
    );
  }
  return dir;
}

test('a production install matches its lock without dev, optional, peer or linked packages', () => {
  assert.deepStrictEqual(installedModules(tree()), { state: 'match' });
});

test('an optional package that was installed must be at the lock version', () => {
  const installed = { ...INSTALLED, 'node_modules/fsevents': pkg('2.3.2') };
  assert.strictEqual(installedModules(tree({ installed })).state, 'mismatch');
});

test('a package the lock needs that is not installed is a mismatch', () => {
  const installed = { 'node_modules/axios': pkg('1.21.1') };
  assert.deepStrictEqual(installedModules(tree({ installed })), {
    state: 'mismatch',
    reason: '1 missing (node_modules/axios/node_modules/agent-base)',
  });
});

test('a package at another version or integrity is a mismatch', () => {
  const older = { ...INSTALLED, 'node_modules/axios': pkg('1.13.6') };
  assert.deepStrictEqual(installedModules(tree({ installed: older })), {
    state: 'mismatch',
    reason: '1 at another version (node_modules/axios 1.13.6 for 1.21.1)',
  });
  const repacked = {
    ...INSTALLED,
    'node_modules/axios': { ...pkg('1.21.1'), integrity: 'sha512-x' },
  };
  assert.strictEqual(installedModules(tree({ installed: repacked })).state, 'mismatch');
});

test('an installed package the lock does not list is a mismatch', () => {
  const installed = { ...INSTALLED, 'node_modules/left-pad': pkg('1.3.0') };
  assert.deepStrictEqual(installedModules(tree({ installed })), {
    state: 'mismatch',
    reason: '1 not in the lock (node_modules/left-pad)',
  });
});

test('a lock or install record without packages is not compared', () => {
  for (const file of ['package-lock.json', path.join('node_modules', '.package-lock.json')]) {
    const dir = tree();
    fs.writeFileSync(
      path.join(dir, file),
      JSON.stringify({ lockfileVersion: 1, dependencies: {} }),
    );
    const result = installedModules(dir);
    assert.strictEqual(result.state, 'unknown', file);
    assert.match(result.reason, /has no packages/, file);
  }
});

test("without the lock or npm's record of the install nothing is known", () => {
  assert.strictEqual(installedModules(tree({ installed: null })).state, 'unknown');
  assert.strictEqual(installedModules(tree({ lock: null })).state, 'unknown');
});
