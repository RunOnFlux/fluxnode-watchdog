const test = require('node:test');
const assert = require('node:assert');

const {
  createMaintenance,
  createWake,
  runLoop,
  healthCheck,
  nextUpdateDelay,
} = require('../schedule');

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
  const acting = Promise.withResolvers();
  const check = healthCheck({
    maintenance,
    check: async () => {
      await acting.promise;
      events.push('check acts');
    },
  });
  const update = maintenance.during('Fluxd', async () => {
    events.push('fluxd stopped');
  });
  acting.resolve();
  await Promise.all([check, update]);
  assert.deepStrictEqual(events, ['check acts', 'fluxd stopped']);
});

test('a check does not start while maintenance waits for a running check', async () => {
  const maintenance = createMaintenance();
  const logs = [];
  let checks = 0;
  const acting = Promise.withResolvers();
  const first = healthCheck({
    maintenance,
    check: async () => {
      checks += 1;
      await acting.promise;
    },
  });
  const update = maintenance.during('Fluxd', async () => {});
  await healthCheck({
    maintenance,
    check: async () => {
      checks += 1;
    },
    log: (line) => logs.push(line),
  });
  acting.resolve();
  await Promise.all([first, update]);
  assert.strictEqual(checks, 1);
  assert.deepStrictEqual(logs, ['Watchdog checking skipped: Fluxd update in progress']);
});

test('a check that throws still lets maintenance start', async () => {
  const maintenance = createMaintenance();
  const acting = Promise.withResolvers();
  const failed = assert.rejects(
    healthCheck({ maintenance, check: () => acting.promise }),
    /check failed/,
  );
  const ran = maintenance.during('FluxOS', async () => 'updated');
  acting.reject(new Error('check failed'));
  await failed;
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
      // Ends in a later turn of the event loop than `wait` does: a loop that did not wait for
      // its job would start the next one first.
      await new Promise((resolve) => setImmediate(resolve));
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
  const installing = Promise.withResolvers();
  const installed = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const answered = Promise.withResolvers();
  let updateDone = false;
  const update = runLoop({
    name: 'Update check',
    job: async () => {
      events.push('install');
      installing.resolve();
      await installed.promise;
      await maintenance.during('FluxOS', async () => {
        events.push('stopped');
        stopped.resolve();
        await answered.promise;
      });
      events.push('answered');
      updateDone = true;
    },
    firstDelayMs: 0,
    delayMs: () => 0,
    wait: async () => {},
    stopped: () => updateDone,
  });

  // The health loop's wait ends when the test says so, and `idle` once the loop waits again.
  let due;
  let idle;
  let healthDone = false;
  const health = runLoop({
    name: 'Health check',
    job: () =>
      healthCheck({
        maintenance,
        check: async () => events.push('health check'),
        log: () => events.push('health skipped'),
      }),
    firstDelayMs: 0,
    delayMs: () => 0,
    wait: () => {
      due = Promise.withResolvers();
      idle?.resolve();
      return due.promise;
    },
    stopped: () => healthDone,
  });
  const nextHealthCheck = async () => {
    idle = Promise.withResolvers();
    due.resolve();
    await idle.promise;
  };

  await installing.promise;
  await nextHealthCheck();
  installed.resolve();
  await stopped.promise;
  await nextHealthCheck();
  answered.resolve();
  await update;
  healthDone = true;
  due.resolve();
  await health;
  assert.deepStrictEqual(events, [
    'install',
    'health check',
    'stopped',
    'health skipped',
    'answered',
    'health check',
  ]);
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
