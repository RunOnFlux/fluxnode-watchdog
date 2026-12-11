const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('node:path');
const { execFileSync } = require('child_process');

const { updateFluxOs, stageModules, stageDirFor, previousDirFor } = require('../fluxos_install');

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

/**
 * A checkout on 1.0.0 with node_modules installed, and a fetched commit ahead of it on
 * 2.0.0. `withLock` puts a package-lock.json in the new commit.
 */
function checkout({ withLock = true } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxos-install-test-'));
  const root = path.join(base, 'fluxos');
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'master');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules\n');
  writeJson(path.join(root, 'package.json'), { name: 'flux', version: '1.0.0' });
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'one');
  const before = git(root, 'rev-parse', 'HEAD');

  writeJson(path.join(root, 'package.json'), { name: 'flux', version: '2.0.0' });
  if (withLock) writeJson(path.join(root, 'package-lock.json'), { lockfileVersion: 3 });
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'two');
  const commit = git(root, 'rev-parse', 'HEAD');
  git(root, 'reset', '-q', '--hard', before);

  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules', 'marker'), '1.0.0');

  return { base, root, before, commit };
}

/**
 * An npm that records its arguments and installs a node_modules naming the package.json
 * version it was run against. `extra` runs before it exits.
 */
function fakeNpm(base, extra = '') {
  const npm = path.join(base, 'npm');
  const log = path.join(base, 'npm.log');
  fs.writeFileSync(
    npm,
    `#!/bin/sh
echo "$@" >> ${log}
mkdir -p node_modules
sed -n 's/.*"version": "\\(.*\\)".*/\\1/p' package.json > node_modules/marker
${extra}
`,
    { mode: 0o755 },
  );

  return { npm, log };
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function recorder() {
  const events = [];
  return {
    events,
    stop: async () => {
      events.push('stop');
    },
    start: async () => {
      events.push('start');
    },
  };
}

function marker(root) {
  return fs.readFileSync(path.join(root, 'node_modules', 'marker'), 'utf8').trim();
}

test('stages with npm ci from the commit lock, and the node flags', async () => {
  const { base, root, commit } = checkout();
  const { npm, log } = fakeNpm(base);
  const result = await stageModules({
    fluxOsRootDir: root,
    commit,
    npm,
    npmArgs: ['--legacy-peer-deps'],
  });
  assert.deepStrictEqual(result, { ok: true });
  assert.strictEqual(fs.readFileSync(log, 'utf8').trim(), 'ci --omit=dev --legacy-peer-deps');
  assert.strictEqual(
    fs.readFileSync(path.join(stageDirFor(root), 'node_modules', 'marker'), 'utf8').trim(),
    '2.0.0',
  );
  assert.strictEqual(marker(root), '1.0.0');
});

test('staging drops a previous node_modules left beside the checkout', async () => {
  const { base, root, commit } = checkout();
  const { npm } = fakeNpm(base);
  fs.mkdirSync(path.join(previousDirFor(root), 'node_modules'), { recursive: true });
  const result = await stageModules({ fluxOsRootDir: root, commit, npm });
  assert.deepStrictEqual(result, { ok: true });
  assert.strictEqual(fs.existsSync(previousDirFor(root)), false);
});

test("npm stays on IPv4, with the node's own NODE_OPTIONS kept", async () => {
  const { base, root, commit } = checkout();
  const seen = path.join(base, 'node_options');
  const { npm } = fakeNpm(base, `echo "$NODE_OPTIONS" > ${seen}`);
  const result = await stageModules({
    fluxOsRootDir: root,
    commit,
    npm,
    env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=512' },
  });
  assert.deepStrictEqual(result, { ok: true });
  assert.strictEqual(
    fs.readFileSync(seen, 'utf8').trim(),
    '--max-old-space-size=512 --dns-result-order=ipv4first --no-network-family-autoselection',
  );
});

test('stages with npm install when the commit has no lock', async () => {
  const { base, root, commit } = checkout({ withLock: false });
  const { npm, log } = fakeNpm(base);
  const result = await stageModules({ fluxOsRootDir: root, commit, npm });
  assert.deepStrictEqual(result, { ok: true });
  assert.strictEqual(fs.readFileSync(log, 'utf8').trim(), 'install --omit=dev');
});

test('updates: FluxOS is stopped only after staging, and runs the new code and modules', async () => {
  const { base, root, commit } = checkout();
  const { npm, log } = fakeNpm(base);
  const { events, stop, start } = recorder();
  const result = await updateFluxOs({
    fluxOsRootDir: root,
    commit,
    npm,
    stop: async () => {
      assert.ok(fs.existsSync(log), 'FluxOS was stopped before its dependencies were staged');
      await stop();
    },
    start,
    answersWith: async (version) => {
      events.push(`answers ${version}`);
      return true;
    },
  });
  assert.deepStrictEqual(result, { outcome: 'updated' });
  assert.deepStrictEqual(events, ['stop', 'start', 'answers 2.0.0']);
  assert.strictEqual(git(root, 'rev-parse', 'HEAD'), commit);
  assert.strictEqual(marker(root), '2.0.0');
  assert.strictEqual(fs.existsSync(stageDirFor(root)), false);
  assert.strictEqual(fs.existsSync(previousDirFor(root)), false);
});

test('a failed staging install leaves FluxOS running on its code and modules', async () => {
  const { base, root, before, commit } = checkout();
  const { npm } = fakeNpm(base, 'echo "npm ERR! network"; exit 1');
  const { events, stop, start } = recorder();
  const result = await updateFluxOs({
    fluxOsRootDir: root,
    commit,
    npm,
    stop,
    start,
    answersWith: async () => true,
  });
  assert.strictEqual(result.outcome, 'not-staged');
  assert.strictEqual(result.reason, 'exited with code 1');
  assert.match(result.output, /npm ERR! network/);
  assert.deepStrictEqual(events, []);
  assert.strictEqual(git(root, 'rev-parse', 'HEAD'), before);
  assert.strictEqual(marker(root), '1.0.0');
  assert.strictEqual(fs.existsSync(stageDirFor(root)), false);
});

test('a staging timeout stops every process npm started and leaves FluxOS running', async () => {
  const { base, root, before, commit } = checkout();
  const pidFile = path.join(base, 'child.pid');
  // npm's child holds the output pipe open: the update returns only once it is stopped.
  const { npm } = fakeNpm(base, `sleep 300 & echo $! > ${pidFile}; wait`);
  const { events, stop, start } = recorder();
  const update = updateFluxOs({
    fluxOsRootDir: root,
    commit,
    npm,
    stageTimeoutMs: 500,
    stop,
    start,
    answersWith: async () => true,
  });
  let deadline;
  try {
    const result = await Promise.race([
      update,
      new Promise((resolve) => {
        deadline = setTimeout(() => resolve(null), 5000);
      }),
    ]);
    assert.ok(result, "the update was still waiting on npm's child 5 s after it started");
    assert.strictEqual(result.outcome, 'not-staged');
    assert.strictEqual(result.reason, 'timed out after 500 milliseconds');
    assert.strictEqual(alive(Number(fs.readFileSync(pidFile, 'utf8'))), false);
    assert.deepStrictEqual(events, []);
    assert.strictEqual(git(root, 'rev-parse', 'HEAD'), before);
    assert.strictEqual(marker(root), '1.0.0');
  } finally {
    clearTimeout(deadline);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    if (alive(pid)) process.kill(pid, 'SIGKILL');
  }
});

test('a FluxOS that does not answer with the new version is rolled back', async () => {
  const { base, root, before, commit } = checkout();
  const { npm } = fakeNpm(base);
  const { events, stop, start } = recorder();
  const result = await updateFluxOs({
    fluxOsRootDir: root,
    commit,
    npm,
    stop,
    start,
    answersWith: async () => false,
  });
  assert.deepStrictEqual(result, {
    outcome: 'rolled-back',
    reason: 'FluxOS 2.0.0 did not answer; 1.0.0 restored',
  });
  assert.deepStrictEqual(events, ['stop', 'start', 'stop', 'start']);
  assert.strictEqual(git(root, 'rev-parse', 'HEAD'), before);
  assert.strictEqual(marker(root), '1.0.0');
  assert.strictEqual(fs.existsSync(previousDirFor(root)), false);
});

test('a checkout with commits of its own is left running without staging', async () => {
  const { base, root, before, commit } = checkout();
  fs.writeFileSync(path.join(root, 'local.txt'), 'a branch commit of its own');
  git(root, 'add', 'local.txt');
  git(root, 'commit', '-q', '-m', 'local');
  const head = git(root, 'rev-parse', 'HEAD');
  assert.notStrictEqual(head, before);
  const { npm, log } = fakeNpm(base);
  const { events, stop, start } = recorder();
  const result = await updateFluxOs({
    fluxOsRootDir: root,
    commit,
    npm,
    stop,
    start,
    answersWith: async () => true,
  });
  assert.strictEqual(result.outcome, 'not-fast-forward');
  assert.deepStrictEqual(events, []);
  assert.strictEqual(fs.existsSync(log), false);
  assert.strictEqual(git(root, 'rev-parse', 'HEAD'), head);
  assert.strictEqual(marker(root), '1.0.0');
});

test('a checkout that fails after the stop restarts the installed version', async () => {
  const { base, root, before, commit } = checkout();
  const { npm } = fakeNpm(base);
  const { events, stop, start } = recorder();
  const result = await updateFluxOs({
    fluxOsRootDir: root,
    commit,
    npm,
    stop: async () => {
      await stop();
      // A tracked file git cannot overwrite, made unwritable by its directory.
      fs.chmodSync(root, 0o555);
    },
    start: async () => {
      fs.chmodSync(root, 0o755);
      await start();
    },
    answersWith: async () => true,
  });
  assert.strictEqual(result.outcome, 'checkout-failed');
  assert.deepStrictEqual(events, ['stop', 'start']);
  assert.strictEqual(git(root, 'rev-parse', 'HEAD'), before);
  assert.strictEqual(marker(root), '1.0.0');
  assert.strictEqual(fs.existsSync(stageDirFor(root)), false);
});

test('a checkout that git cannot lock restarts the installed version', async () => {
  const { base, root, before, commit } = checkout();
  const { npm } = fakeNpm(base);
  const { events, stop, start } = recorder();
  // A lock left by a git that died: every git write in the checkout fails, the reset too.
  fs.writeFileSync(path.join(root, '.git', 'index.lock'), '');
  const result = await updateFluxOs({
    fluxOsRootDir: root,
    commit,
    npm,
    stop,
    start,
    answersWith: async () => true,
  });
  assert.strictEqual(result.outcome, 'checkout-failed');
  assert.match(result.reason, /the reset to \w+ failed: .*index\.lock/s);
  assert.deepStrictEqual(events, ['stop', 'start']);
  assert.strictEqual(git(root, 'rev-parse', 'HEAD'), before);
  assert.strictEqual(marker(root), '1.0.0');
});

test('a rollback that git cannot lock restarts the new version with its own modules', async () => {
  const { base, root, commit } = checkout();
  const { npm } = fakeNpm(base);
  const { events, stop, start } = recorder();
  const result = await updateFluxOs({
    fluxOsRootDir: root,
    commit,
    npm,
    stop,
    start,
    answersWith: async () => {
      fs.writeFileSync(path.join(root, '.git', 'index.lock'), '');
      return false;
    },
  });
  assert.strictEqual(result.outcome, 'rollback-failed');
  assert.match(
    result.reason,
    /FluxOS 2\.0\.0 did not answer and 1\.0\.0 could not be restored: .*index\.lock/s,
  );
  assert.deepStrictEqual(events, ['stop', 'start', 'stop', 'start']);
  assert.strictEqual(git(root, 'rev-parse', 'HEAD'), commit);
  assert.strictEqual(marker(root), '2.0.0');
});

test('FluxOS is started again whatever fails while it is stopped', async () => {
  const { base, root, commit } = checkout();
  const { npm } = fakeNpm(base);
  const { events, start } = recorder();
  await assert.rejects(
    updateFluxOs({
      fluxOsRootDir: root,
      commit,
      npm,
      stop: async () => {
        events.push('stop');
        throw new Error('stop failed');
      },
      start,
      answersWith: async () => true,
    }),
    /stop failed/,
  );
  assert.deepStrictEqual(events, ['stop', 'start']);
});

test('a commit whose package.json names no version leaves FluxOS untouched', async () => {
  const { base, root, before } = checkout();
  writeJson(path.join(root, 'package.json'), { name: 'flux' });
  git(root, 'commit', '-q', '-am', 'no version');
  const commit = git(root, 'rev-parse', 'HEAD');
  git(root, 'reset', '-q', '--hard', before);
  const { npm, log } = fakeNpm(base);
  const { events, stop, start } = recorder();
  const result = await updateFluxOs({
    fluxOsRootDir: root,
    commit,
    npm,
    stop,
    start,
    answersWith: async () => true,
  });
  assert.deepStrictEqual(result, {
    outcome: 'not-staged',
    reason: `${commit}'s package.json names no version`,
  });
  assert.deepStrictEqual(events, []);
  assert.strictEqual(fs.existsSync(log), false);
  assert.strictEqual(git(root, 'rev-parse', 'HEAD'), before);
  assert.strictEqual(marker(root), '1.0.0');
});

test('a stop that fails moves nothing and starts FluxOS again', async () => {
  const { base, root, before, commit } = checkout();
  const { npm } = fakeNpm(base);
  const { events, start } = recorder();
  const result = await updateFluxOs({
    fluxOsRootDir: root,
    commit,
    npm,
    stop: async () => {
      events.push('stop');
      return { error: new Error('Command failed: systemctl stop fluxos.service') };
    },
    start,
    answersWith: async () => true,
  });
  assert.deepStrictEqual(result, {
    outcome: 'not-stopped',
    reason: 'FluxOS did not stop: Command failed: systemctl stop fluxos.service',
  });
  assert.deepStrictEqual(events, ['stop', 'start']);
  assert.strictEqual(git(root, 'rev-parse', 'HEAD'), before);
  assert.strictEqual(marker(root), '1.0.0');
  assert.strictEqual(fs.existsSync(stageDirFor(root)), false);
  assert.strictEqual(fs.existsSync(previousDirFor(root)), false);
});

test('a stop that fails before the rollback leaves the new version with its own modules', async () => {
  const { base, root, commit } = checkout();
  const { npm } = fakeNpm(base);
  const { events, start } = recorder();
  let stops = 0;
  const result = await updateFluxOs({
    fluxOsRootDir: root,
    commit,
    npm,
    stop: async () => {
      events.push('stop');
      stops += 1;
      return stops === 2 ? { error: new Error('timed out') } : {};
    },
    start,
    answersWith: async () => false,
  });
  assert.deepStrictEqual(result, {
    outcome: 'rollback-failed',
    reason: 'FluxOS 2.0.0 did not answer and did not stop for the rollback: timed out',
  });
  assert.deepStrictEqual(events, ['stop', 'start', 'stop', 'start']);
  assert.strictEqual(git(root, 'rev-parse', 'HEAD'), commit);
  assert.strictEqual(marker(root), '2.0.0');
});

test('a FluxOS that did not answer before the update keeps the new version', async () => {
  const { base, root, commit } = checkout();
  const { npm } = fakeNpm(base);
  const { events, stop, start } = recorder();
  const result = await updateFluxOs({
    fluxOsRootDir: root,
    commit,
    npm,
    stop,
    start,
    answersNow: async () => false,
    answersWith: async () => false,
  });
  assert.deepStrictEqual(result, {
    outcome: 'not-answering',
    reason:
      'FluxOS 1.0.0 did not answer before the update, and 2.0.0, kept, has not answered either',
  });
  assert.deepStrictEqual(events, ['stop', 'start']);
  assert.strictEqual(git(root, 'rev-parse', 'HEAD'), commit);
  assert.strictEqual(marker(root), '2.0.0');
  assert.strictEqual(fs.existsSync(previousDirFor(root)), false);
});

test('a FluxOS that answered before the update and not after is rolled back', async () => {
  const { base, root, before, commit } = checkout();
  const { npm } = fakeNpm(base);
  const { events, stop, start } = recorder();
  const result = await updateFluxOs({
    fluxOsRootDir: root,
    commit,
    npm,
    stop,
    start,
    answersNow: async () => {
      events.push('answers now');
      return true;
    },
    answersWith: async () => false,
  });
  assert.strictEqual(result.outcome, 'rolled-back');
  assert.deepStrictEqual(events, ['answers now', 'stop', 'start', 'stop', 'start']);
  assert.strictEqual(git(root, 'rev-parse', 'HEAD'), before);
  assert.strictEqual(marker(root), '1.0.0');
});

test('a staged swap that fails leaves the code where it was, even when git then fails', async () => {
  const { base, root, before, commit } = checkout();
  const { npm } = fakeNpm(base);
  const { events, start } = recorder();
  // git fails from the moment a merge completes, as a disk that fills during it would.
  const hook = path.join(root, '.git', 'hooks', 'post-merge');
  fs.writeFileSync(hook, `#!/bin/sh\ntouch "${path.join(root, '.git', 'index.lock')}"\n`, {
    mode: 0o755,
  });
  const result = await updateFluxOs({
    fluxOsRootDir: root,
    commit,
    npm,
    stop: async () => {
      events.push('stop');
      fs.rmSync(path.join(stageDirFor(root), 'node_modules'), { recursive: true });
    },
    start,
    answersWith: async () => true,
  });
  assert.strictEqual(result.outcome, 'checkout-failed');
  assert.deepStrictEqual(events, ['stop', 'start']);
  assert.strictEqual(git(root, 'rev-parse', 'HEAD'), before);
  assert.strictEqual(marker(root), '1.0.0');
});

test('an update to the commit the checkout is on reinstalls its packages', async () => {
  const { base, root, before } = checkout();
  fs.writeFileSync(path.join(root, 'node_modules', 'marker'), 'stale');
  const { npm } = fakeNpm(base);
  const { events, stop, start } = recorder();
  const result = await updateFluxOs({
    fluxOsRootDir: root,
    commit: before,
    npm,
    stop,
    start,
    answersWith: async (version) => {
      events.push(`answers ${version}`);
      return true;
    },
  });
  assert.deepStrictEqual(result, { outcome: 'updated' });
  assert.deepStrictEqual(events, ['stop', 'start', 'answers 1.0.0']);
  assert.strictEqual(git(root, 'rev-parse', 'HEAD'), before);
  assert.strictEqual(marker(root), '1.0.0');
  assert.strictEqual(fs.existsSync(previousDirFor(root)), false);
});

test('everything from the stop to the outcome runs inside `during`, the install before it', async () => {
  const { base, root, commit } = checkout();
  const { npm, log } = fakeNpm(base);
  const events = [];
  let inside = false;
  const result = await updateFluxOs({
    fluxOsRootDir: root,
    commit,
    npm,
    stop: async () => events.push(`stop ${inside}`),
    start: async () => events.push(`start ${inside}`),
    answersWith: async () => {
      events.push(`answers ${inside}`);
      return false;
    },
    during: async (work) => {
      events.push(`during, installed ${fs.existsSync(log)}`);
      inside = true;
      try {
        return await work();
      } finally {
        inside = false;
      }
    },
  });
  assert.strictEqual(result.outcome, 'rolled-back');
  assert.deepStrictEqual(events, [
    'during, installed true',
    'stop true',
    'start true',
    'answers true',
    'stop true',
    'start true',
  ]);
});
