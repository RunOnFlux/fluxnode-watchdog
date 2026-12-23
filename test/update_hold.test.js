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

test('an update that succeeds clears its own hold', () => {
  const file = holdFile();
  recordOutcome(file, 'abc', 'rolled-back', 1000);
  recordOutcome(file, 'abc', 'updated', 2000);
  assert.strictEqual(heldUntil(file, 'abc', 2000), null);
});

test('a missing or unreadable record holds nothing', () => {
  const file = holdFile();
  assert.strictEqual(heldUntil(file, 'abc', 1000), null);
  for (const content of ['not json', 'null', '{"abc":"soon"}']) {
    fs.writeFileSync(file, content);
    assert.strictEqual(heldUntil(file, 'abc', 1000), null, content);
  }
  hold(file, 'abc', 1000);
  assert.strictEqual(heldUntil(file, 'abc', 1000), 1000 + HOLD_MS);
});

test('a commit held directly is held for the hold', () => {
  const file = holdFile();
  hold(file, 'abc', 1000);
  assert.strictEqual(heldUntil(file, 'abc', 1000), 1000 + HOLD_MS);
  assert.strictEqual(heldUntil(file, 'def', 1000), null);
});

test('two failed commits are each held, from their own time', () => {
  const file = holdFile();
  recordOutcome(file, 'a', 'not-answering', 1000);
  recordOutcome(file, 'b', 'not-answering', 2000);
  hold(file, 'c', 3000);
  assert.strictEqual(heldUntil(file, 'a', 4000), 1000 + HOLD_MS);
  assert.strictEqual(heldUntil(file, 'b', 4000), 2000 + HOLD_MS);
  assert.strictEqual(heldUntil(file, 'c', 4000), 3000 + HOLD_MS);
});

test('an update that succeeds leaves another commit held', () => {
  const file = holdFile();
  recordOutcome(file, 'a', 'rolled-back', 1000);
  recordOutcome(file, 'b', 'updated', 2000);
  assert.strictEqual(heldUntil(file, 'a', 3000), 1000 + HOLD_MS);
});

test('a hold that has passed is dropped from the record', () => {
  const file = holdFile();
  hold(file, 'a', 1000);
  hold(file, 'b', 1000 + HOLD_MS);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { b: 1000 + HOLD_MS });
});
