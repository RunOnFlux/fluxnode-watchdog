/**
 * The watchdog runs two loops: the health check and the update check, each on its own
 * schedule and each never overlapping itself, so a long update never holds the health check
 * back. An update holds maintenance while a component it updates is stopped or on its way back;
 * the health check takes no action on the node while maintenance is held.
 */

/**
 * @returns {{holder: () => (string|null), during: <T>(name: string, work: () => Promise<T>) => Promise<T>}}
 */
function createMaintenance() {
  let holder = null;
  return {
    holder: () => holder,
    async during(name, work) {
      holder = name;
      try {
        return await work();
      } finally {
        holder = null;
      }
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
  const holder = maintenance.holder();
  if (holder) {
    log(`Watchdog checking skipped: ${holder} update in progress`);
    return;
  }
  await check();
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
