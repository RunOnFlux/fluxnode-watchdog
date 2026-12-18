const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('node:path');

const { heldUntil, hold, recordOutcome, HOLD_MS } = require('../update_hold');

function holdFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'update-hold-test-')), 'hold.json');
}

test('a commit that stopped FluxOS and failed is held for the hold', () => {
  for (const outcome of ['rolled-back', 'checkout-failed', 'not-answering']) {
    const file = holdFile();
    recordOutcome(file, 'abc', outcome, 1000);
    assert.strictEqual(heldUntil(file, 'abc', 1000), 1000 + HOLD_MS, outcome);
    assert.strictEqual(heldUntil(file, 'abc', 1000 + HOLD_MS - 1), 1000 + HOLD_MS, outcome);
    assert.strictEqual(heldUntil(file, 'abc', 1000 + HOLD_MS), null, outcome);
  }
});

test('a newer commit is not held', () => {
  const file = holdFile();
  recordOutcome(file, 'abc', 'rolled-back', 1000);
  assert.strictEqual(heldUntil(file, 'def', 1000), null);
});

test('an outcome that never stopped FluxOS holds nothing', () => {
  for (const outcome of ['not-staged', 'not-fast-forward', 'rollback-failed']) {
    const file = holdFile();
    recordOutcome(file, 'abc', outcome, 1000);
    assert.strictEqual(heldUntil(file, 'abc', 1000), null, outcome);
  }
});

test('an update that succeeds clears the hold', () => {
  const file = holdFile();
  recordOutcome(file, 'abc', 'rolled-back', 1000);
  recordOutcome(file, 'def', 'updated', 2000);
  assert.strictEqual(heldUntil(file, 'abc', 2000), null);
});

test('a missing or unreadable record holds nothing', () => {
  const file = holdFile();
  assert.strictEqual(heldUntil(file, 'abc', 1000), null);
  fs.writeFileSync(file, 'not json');
  assert.strictEqual(heldUntil(file, 'abc', 1000), null);
});

test('a commit held directly is held for the hold', () => {
  const file = holdFile();
  hold(file, 'abc', 1000);
  assert.strictEqual(heldUntil(file, 'abc', 1000), 1000 + HOLD_MS);
  assert.strictEqual(heldUntil(file, 'def', 1000), null);
});
