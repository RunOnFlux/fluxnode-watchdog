/**
 * The sudo argument list that runs a command as root under a time limit root enforces.
 *
 * A timeout on sudo's own process stops sudo and leaves the command it started running: an
 * `apt-get update` started by `sh -c` outlives it and holds apt's lock for as long as its fetch
 * stalls. GNU timeout runs as root, puts the command in a process group of its own and signals
 * the whole group: SIGTERM at the limit, SIGKILL once the grace period has passed. A command
 * stopped this way exits 124; any other exit status is the command's own.
 */

const GRACE_S = 10;

/**
 * @param {string[]} command - Command and arguments.
 * @param {number} timeoutMs - The limit.
 * @param {object} [options]
 * @param {boolean} [options.preserveEnv] - Keep the caller's environment (sudo -E).
 * @returns {string[]} Arguments for sudo.
 */
function rootArgs(command, timeoutMs, { preserveEnv = false } = {}) {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  return [
    ...(preserveEnv ? ['-E'] : []),
    'timeout',
    '-k',
    String(GRACE_S),
    String(seconds),
    ...command,
  ];
}

module.exports = { rootArgs, GRACE_S };
