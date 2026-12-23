const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('node:path');
const { execFile } = require('child_process');

const { rootArgs, GRACE_S } = require('../root_command');
const { lifeline } = require('./lifeline');

test('a root command runs under timeout, its limit in whole seconds', () => {
  assert.deepStrictEqual(rootArgs(['systemctl', 'restart', 'zelcash'], 30000), [
    'timeout',
    '-k',
    String(GRACE_S),
    '30',
    'systemctl',
    'restart',
    'zelcash',
  ]);
  assert.deepStrictEqual(
    rootArgs(['sh', '-c', 'apt-get update -y'], 300500, { preserveEnv: true }),
    ['-E', 'timeout', '-k', String(GRACE_S), '301', 'sh', '-c', 'apt-get update -y'],
  );
  assert.strictEqual(rootArgs(['true'], 0)[3], '1');
});

// The arguments sudo would run, run without sudo: what GNU timeout does to the command is the
// same whoever runs it.
function runUnderTimeout(script, timeoutMs) {
  const [cmd, ...args] = rootArgs(['sh', '-c', script], timeoutMs);
  return new Promise((resolve) => {
    execFile(cmd, args, (error, stdout) => resolve({ code: error ? error.code : 0, stdout }));
  });
}

// The child would run for 30 s: the test ends in time only when it was stopped.
test(
  'a command past its limit is stopped with the processes it started',
  { timeout: 10000 },
  async () => {
    const { file, dead } = lifeline(fs.mkdtempSync(path.join(os.tmpdir(), 'root-command-test-')));
    const { code } = await runUnderTimeout(`exec 9>${file}; sleep 30 & wait`, 1000);
    assert.strictEqual(code, 124);
    await dead;
  },
);

test("a command's own exit status and output pass through", async () => {
  const { code, stdout } = await runUnderTimeout('echo ok; exit 3', 10000);
  assert.strictEqual(code, 3);
  assert.strictEqual(stdout.trim(), 'ok');
});
