/**
 * The watchdog runs two loops: the health check and the update check, each on its own
 * schedule and each never overlapping itself, so a long update never holds the health check
 * back. An update holds maintenance while a component it updates is stopped or on its way back.
 * Maintenance and the health check exclude each other: a check does not start while maintenance
 * is held, and maintenance waits for a running check to end before its work starts.
 */

/**
 * @returns {{holder: () => (string|null),
 *   during: <T>(name: string, work: () => Promise<T>) => Promise<T>,
 *   checking: (work: () => Promise<*>) => Promise<boolean>}}
 *   `during` names the holder at once and runs `work` once no check is running. `checking` runs
 *   `work` unless maintenance is held, and resolves whether it ran.
 */
function createMaintenance() {
  let holder = null;
  let running = null;
  return {
    holder: () => holder,
    async during(name, work) {
      holder = name;
      try {
        if (running) await running;
        return await work();
      } finally {
        holder = null;
      }
    },
    async checking(work) {
      if (holder) return false;
      const done = (async () => work())();
      running = done.then(
        () => {},
        () => {},
      );
      try {
        await done;
      } finally {
        running = null;
      }
      return true;
    },
  };
}

/**
 * A wait that an ask ends at once. An ask while nothing waits ends the next wait at once, so an
 * ask during a check is a check straight after it.
 * @returns {{ask: () => void, wait: (ms: number) => Promise<boolean>}} `wait` resolves true when
 *   it was asked, false when the time ran out.
 */
function createWake({ setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let asked = false;
  let wake = null;
  return {
    ask() {
      asked = true;
      if (wake) wake();
    },
    wait(ms) {
      if (asked) {
        asked = false;
        return Promise.resolve(true);
      }
      return new Promise((resolve) => {
        const timer = setTimer(() => {
          wake = null;
          resolve(false);
        }, ms);
        wake = () => {
          clearTimer(timer);
          wake = null;
          asked = false;
          resolve(true);
        };
      });
    },
  };
}

/**
 * Runs `job` after each wait, for ever: a job that throws is logged and the loop goes on.
 * @param {object} options
 * @param {string} options.name
 * @param {() => Promise<*>} options.job
 * @param {number} options.firstDelayMs - The wait before the first run.
 * @param {(result: *, error: (Error|undefined)) => number} options.delayMs - The wait after a
 *   run, from what it returned or threw.
 * @param {(ms: number) => Promise<*>} options.wait
 * @param {(message: string) => void} [options.log]
 * @param {() => boolean} [options.stopped] - Ends the loop before its next wait.
 */
async function runLoop({
  name,
  job,
  firstDelayMs,
  delayMs,
  wait,
  log = console.log,
  stopped = () => false,
}) {
  let delay = firstDelayMs;
  while (!stopped()) {
    await wait(delay);
    let result;
    let error;
    try {
      result = await job();
    } catch (jobError) {
      error = jobError;
      log(`${name} failed: ${jobError.stack || jobError}`);
    }
    delay = delayMs(result, error);
  }
}

/**
 * The health check, or a log line instead while maintenance is held.
 */
async function healthCheck({ maintenance, check, log = console.log }) {
  const ran = await maintenance.checking(check);
  if (!ran) log(`Watchdog checking skipped: ${maintenance.holder()} update in progress`);
}

/**
 * When the next update check runs. A check that reached GitHub waits the scheduled interval; one
 * that did not is retried after `retryMs`, doubling with each failure in a row, up to the interval.
 * @param {object} options
 * @param {number} options.failures - Checks in a row that did not reach GitHub.
 * @param {number} options.intervalMs
 * @param {number} options.retryMs
 * @returns {number}
 */
function nextUpdateDelay({ failures, intervalMs, retryMs }) {
  if (failures === 0) return intervalMs;
  return Math.min(intervalMs, retryMs * 2 ** (failures - 1));
}

module.exports = { createMaintenance, createWake, runLoop, healthCheck, nextUpdateDelay };
