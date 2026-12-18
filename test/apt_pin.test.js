const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IMAGE_ONLY_PIN, IMAGE_ONLY_PIN_PATH, ensureImageOnlyPin } = require('../apt_pin');

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'apt-pin-test-'));

// apt matches a regular expression in a version pin against the whole version string.
const pinned = (pkg, version) => {
  const record = IMAGE_ONLY_PIN.split('\n\n').find((r) => r.includes(`Package: ${pkg}\n`));
  const expression = /^Pin: version \/(.*)\/$/m.exec(record)[1];
  return new RegExp(expression).test(version);
};

test('the pin is the file apt reads its preferences from', () => {
  assert.strictEqual(IMAGE_ONLY_PIN_PATH, '/etc/apt/preferences.d/flux-image-only');
});

test('fluxd 10 onwards is pinned and earlier releases are not', () => {
  for (const v of ['10.0.0', '10.0.0+dev.20261215084017.4affcc342', '11.2.1', '100.0.0']) {
    assert.ok(pinned('flux', v), v);
  }
  for (const v of ['9.1.0', '9.2.0', '1.0.0', '6.4.0']) assert.ok(!pinned('flux', v), v);
});

test('fluxbench 7 onwards is pinned and earlier releases are not', () => {
  for (const v of ['7.0.0', '7.0.0+dev.20261215070511.38622ebc5', '8.1.0', '9.0.0', '10.0.0']) {
    assert.ok(pinned('fluxbench', v), v);
  }
  for (const v of ['6.4.0', '6.3.1', '6.10.0', '1.7.0']) assert.ok(!pinned('fluxbench', v), v);
});

test('every pin keeps its versions from being installed', () => {
  const records = IMAGE_ONLY_PIN.trim().split('\n\n');
  assert.strictEqual(records.length, 2);
  for (const record of records) assert.match(record, /^Pin-Priority: -1$/m);
});

test('a missing pin is written', () => {
  const file = path.join(scratch(), 'flux-image-only');
  assert.strictEqual(ensureImageOnlyPin(file), true);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), IMAGE_ONLY_PIN);
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o644);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['flux-image-only']);
});

test('a pin with other content is replaced', () => {
  const file = path.join(scratch(), 'flux-image-only');
  fs.writeFileSync(file, 'Package: flux\nPin: version 9.*\nPin-Priority: 1001\n');
  assert.strictEqual(ensureImageOnlyPin(file), true);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), IMAGE_ONLY_PIN);
});

test('a pin already in place is left as it is', () => {
  const file = path.join(scratch(), 'flux-image-only');
  fs.writeFileSync(file, IMAGE_ONLY_PIN);
  const before = fs.statSync(file).mtimeMs;
  assert.strictEqual(ensureImageOnlyPin(file), true);
  assert.strictEqual(fs.statSync(file).mtimeMs, before);
});

test('a pin that cannot be written is reported as missing', () => {
  const file = path.join(scratch(), 'absent-directory', 'flux-image-only');
  assert.strictEqual(ensureImageOnlyPin(file), false);
});
