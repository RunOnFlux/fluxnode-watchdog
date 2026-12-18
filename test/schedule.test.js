const test = require('node:test');
const assert = require('node:assert');

const {
  createMaintenance,
  createWake,
  runLoop,
  healthCheck,
  nextUpdateDelay,
} = require('../schedule');

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test('maintenance is held during the work, and released after it, thrown or not', async () => {
  const maintenance = createMaintenance();
  assert.strictEqual(maintenance.holder(), null);
  const seen = await maintenance.during('FluxOS', async () => maintenance.holder());
  assert.strictEqual(seen, 'FluxOS');
  assert.strictEqual(maintenance.holder(), null);
  await assert.rejects(
    maintenance.during('fluxd', async () => {
      throw new Error('apt failed');
    }),
    /apt failed/,
  );
  assert.strictEqual(maintenance.holder(), null);
});

test('the health check takes no action while maintenance is held', async () => {
  const maintenance = createMaintenance();
  const logs = [];
  let checks = 0;
  const check = async () => {
    checks += 1;
  };
  await maintenance.during('FluxOS', () =>
    healthCheck({ maintenance, check, log: (line) => logs.push(line) }),
  );
  assert.strictEqual(checks, 0);
  assert.deepStrictEqual(logs, ['Watchdog checking skipped: FluxOS update in progress']);
  await healthCheck({ maintenance, check, log: (line) => logs.push(line) });
  assert.strictEqual(checks, 1);
});

test('maintenance that starts during a running check waits for the check to end', async () => {
  const maintenance = createMaintenance();
  const events = [];
  const check = healthCheck({
    maintenance,
    check: async () => {
      await tick(20);
      events.push('check acts');
    },
  });
  await tick(5);
  await maintenance.during('Fluxd', async () => {
    events.push('fluxd stopped');
    await tick(10);
  });
  await check;
  assert.deepStrictEqual(events, ['check acts', 'fluxd stopped']);
});

test('a check does not start while maintenance waits for a running check', async () => {
  const maintenance = createMaintenance();
  const logs = [];
  let checks = 0;
  const first = healthCheck({
    maintenance,
    check: async () => {
      checks += 1;
      await tick(20);
    },
  });
  await tick(5);
  const update = maintenance.during('Fluxd', () => tick(5));
  await healthCheck({
    maintenance,
    check: async () => {
      checks += 1;
    },
    log: (line) => logs.push(line),
  });
  await Promise.all([first, update]);
  assert.strictEqual(checks, 1);
  assert.deepStrictEqual(logs, ['Watchdog checking skipped: Fluxd update in progress']);
});

test('a check that throws still lets maintenance start', async () => {
  const maintenance = createMaintenance();
  const failed = healthCheck({
    maintenance,
    check: async () => {
      await tick(5);
      throw new Error('check failed');
    },
  });
  await tick(1);
  const ran = maintenance.during('FluxOS', async () => 'updated');
  await assert.rejects(failed, /check failed/);
  assert.strictEqual(await ran, 'updated');
});

test('an ask ends the wait at once', async () => {
  const wake = createWake();
  const waited = wake.wait(60_000);
  wake.ask();
  assert.strictEqual(await waited, true);
});

test('an ask while nothing waits ends the next wait at once, once', async () => {
  const wake = createWake();
  wake.ask();
  assert.strictEqual(await wake.wait(60_000), true);
  assert.strictEqual(await wake.wait(5), false);
});

test('a wait nobody asks to end runs out', async () => {
  assert.strictEqual(await createWake().wait(5), false);
});

test('a loop waits first, never overlaps its own job, and carries on after a throw', async () => {
  const waits = [];
  const results = [];
  const logs = [];
  let running = 0;
  let overlapped = false;
  let runs = 0;
  await runLoop({
    name: 'Update check',
    job: async () => {
      running += 1;
      overlapped ||= running > 1;
      runs += 1;
      await tick(2);
      running -= 1;
      if (runs === 2) throw new Error('boom');
      return { run: runs };
    },
    firstDelayMs: 7,
    delayMs: (result, error) => {
      results.push(error ? `error ${error.message}` : `result ${result.run}`);
      return 1;
    },
    wait: async (ms) => {
      waits.push(ms);
      await tick(1);
    },
    log: (line) => logs.push(line.split('\n')[0]),
    stopped: () => runs >= 3,
  });
  assert.strictEqual(overlapped, false);
  assert.deepStrictEqual(waits, [7, 1, 1]);
  assert.deepStrictEqual(results, ['result 1', 'error boom', 'result 3']);
  assert.deepStrictEqual(logs, ['Update check failed: Error: boom']);
});

test('the health check runs while an update is in its long part, and acts again after it', async () => {
  const maintenance = createMaintenance();
  const events = [];
  let updateDone = false;
  const update = runLoop({
    name: 'Update check',
    job: async () => {
      events.push('install');
      await tick(30);
      await maintenance.during('FluxOS', async () => {
        events.push('stopped');
        await tick(30);
      });
      events.push('answered');
      updateDone = true;
    },
    firstDelayMs: 0,
    delayMs: () => 0,
    wait: tick,
    stopped: () => updateDone,
  });
  let healthRuns = 0;
  const health = runLoop({
    name: 'Health check',
    job: () =>
      healthCheck({
        maintenance,
        check: async () => events.push('health check'),
        log: () => events.push('health skipped'),
      }),
    firstDelayMs: 5,
    delayMs: () => 5,
    wait: tick,
    stopped: () => {
      healthRuns += 1;
      return healthRuns > 20;
    },
  });
  await Promise.all([update, health]);
  const between = (from, to) => events.slice(events.indexOf(from) + 1, events.indexOf(to));
  assert.ok(between('install', 'stopped').includes('health check'), events.join(','));
  assert.ok(!between('stopped', 'answered').includes('health check'), events.join(','));
  assert.ok(between('stopped', 'answered').includes('health skipped'), events.join(','));
  assert.ok(events.slice(events.indexOf('answered')).includes('health check'), events.join(','));
});

test('a check that reached GitHub waits the interval; one that did not is retried sooner', () => {
  const intervalMs = 120 * 60_000;
  const retryMs = 5 * 60_000;
  assert.strictEqual(nextUpdateDelay({ failures: 0, intervalMs, retryMs }), intervalMs);
  assert.strictEqual(nextUpdateDelay({ failures: 1, intervalMs, retryMs }), 5 * 60_000);
  assert.strictEqual(nextUpdateDelay({ failures: 2, intervalMs, retryMs }), 10 * 60_000);
  assert.strictEqual(nextUpdateDelay({ failures: 4, intervalMs, retryMs }), 40 * 60_000);
  assert.strictEqual(nextUpdateDelay({ failures: 6, intervalMs, retryMs }), intervalMs);
});
