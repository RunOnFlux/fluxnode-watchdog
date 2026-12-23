const test = require('node:test');
const assert = require('node:assert');

const { enabledFluxbenchInstance } = require('../fluxbench_unit');

// `systemctl show -p Id -p UnitFileState 'fluxbenchd@*.service'` output, as
// systemd 249 to 259 print it.
const show = (...units) => ({
  stdout: units.map(([id, state]) => `Id=${id}\nUnitFileState=${state}\n`).join('\n'),
});

test('the enabled instance is the node’s', () => {
  assert.strictEqual(
    enabledFluxbenchInstance(show(['fluxbenchd@zelcash.service', 'enabled'])),
    'fluxbenchd@zelcash.service',
  );
});

test('an instance that is loaded and not enabled is passed over', () => {
  assert.strictEqual(
    enabledFluxbenchInstance(
      show(['fluxbenchd@nobody.service', 'disabled'], ['fluxbenchd@zelcash.service', 'enabled']),
    ),
    'fluxbenchd@zelcash.service',
  );
  assert.strictEqual(
    enabledFluxbenchInstance(show(['fluxbenchd@zelcash.service', 'disabled'])),
    '',
  );
  assert.strictEqual(enabledFluxbenchInstance(show(['fluxbenchd@zelcash.service', 'static'])), '');
});

test('no instance loaded is none enabled', () => {
  assert.strictEqual(enabledFluxbenchInstance({ stdout: '' }), '');
  assert.strictEqual(enabledFluxbenchInstance({}), '');
  assert.strictEqual(enabledFluxbenchInstance(), '');
});

test('systemd prints the properties in its own order', () => {
  assert.strictEqual(
    enabledFluxbenchInstance({ stdout: 'UnitFileState=enabled\nId=fluxbenchd@flux.service\n' }),
    'fluxbenchd@flux.service',
  );
});

test('a unit of another name is not an instance', () => {
  assert.strictEqual(enabledFluxbenchInstance(show(['fluxbenchd.service', 'enabled'])), '');
});
