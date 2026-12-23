const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('node:path');

const { runProcessGroup } = require('../process_group');
const { lifeline } = require('./lifeline');

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'process-group-test-'));

// Each stray would run for 30 s: a test ends sooner only when the stray was killed.
const strayTest = { timeout: 10000 };

test('a command that exits leaves nothing of its group running', strayTest, async () => {
  const { file, dead } = lifeline(tempDir());
  const result = await runProcessGroup({
    command: ['sh', '-c', `exec 9>${file}; sleep 30 >/dev/null 2>&1 &`],
    timeoutMs: 5000,
  });
  assert.strictEqual(result.timedOut, false);
  await dead;
});

test(
  'a timeout stops a process that ignores SIGTERM and does not hold the output',
  strayTest,
  async () => {
    const { file, dead } = lifeline(tempDir());
    const result = await runProcessGroup({
      command: ['sh', '-c', `exec 9>${file}; (trap "" TERM; sleep 30) >/dev/null 2>&1 & sleep 30`],
      timeoutMs: 300,
    });
    assert.strictEqual(result.timedOut, true);
    await dead;
  },
);

test(
  'a timeout stops a process that ignores SIGTERM and holds the output, once the grace period has passed',
  strayTest,
  async () => {
    const { file, dead } = lifeline(tempDir());
    const result = await runProcessGroup({
      command: ['sh', '-c', `exec 9>${file}; (trap "" TERM; sleep 30) & sleep 30`],
      timeoutMs: 300,
      graceMs: 300,
    });
    assert.strictEqual(result.timedOut, true);
    await dead;
  },
);
