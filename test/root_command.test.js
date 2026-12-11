const test = require('node:test');
const assert = require('node:assert');
const { execFile, execFileSync } = require('child_process');

const { rootArgs, GRACE_S } = require('../root_command');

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

function running(pattern) {
  try {
    return execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

test('a command past its limit is stopped with the processes it started', async () => {
  const marker = `sleep ${30 + Math.floor(Math.random() * 1000)}.5`;
  const started = Date.now();
  const { code } = await runUnderTimeout(`${marker} & wait`, 1000);
  assert.strictEqual(code, 124);
  assert.ok(Date.now() - started < 5000, 'stopped at the limit');
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(running(marker), '', 'the process the command started still runs');
});

test("a command's own exit status and output pass through", async () => {
  const { code, stdout } = await runUnderTimeout('echo ok; exit 3', 10000);
  assert.strictEqual(code, 3);
  assert.strictEqual(stdout.trim(), 'ok');
});
