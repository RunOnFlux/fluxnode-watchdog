const { version: packageVersion } = require('./package.json');

const { promisify } = require('util');
const { execFile } = require('child_process');
const os = require('os');
const moment = require('moment');
const fs = require('fs');
const fsPromises = require('fs/promises');
const axios = require('axios');
const path = require('node:path');
const { fluxdState, fluxdUnitChanging } = require('./fluxd_state');
const { fluxdStartReport } = require('./fluxd_start_report');
const { waitForFluxOs } = require('./fluxos_ready');
const { fluxosUnitStarting } = require('./fluxos_state');
const { enabledFluxbenchInstance } = require('./fluxbench_unit');
const { bandwidthReport } = require('./bandwidth_report');
const { compareVersions } = require('./versions');
const { ensureImageOnlyPin } = require('./apt_pin');
const { isSet, telegramAlerts, discordPayload, sendDiscord, sendTelegram } = require('./alerts');
const {
  simulateInstallCommand,
  aptInstallPlan,
  updateServices,
  updateDaemons,
} = require('./apt_plan');
const { runSyncCheck } = require('./fluxd_chain');
const { startCloudUiUpdate, failureReason } = require('./cloudui_update');
const {
  createMaintenance,
  createWake,
  runLoop,
  healthCheck,
  nextUpdateDelay,
} = require('./schedule');
const { rootArgs, GRACE_S } = require('./root_command');
const { updateFluxOs } = require('./fluxos_install');
const { checkFluxOs } = require('./fluxos_update_check');
const { installedModules } = require('./installed_modules');
const updateHold = require('./update_hold');
const { followHoldFile, teamHoldAlert } = require('./team_hold');

const execFilePromise = promisify(execFile);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Run a command using child_process.execFile
 * @param {string} userCmd - Command to run
 * @param {object} options - Options object
 * @param {string[]} options.params - Array of parameters
 * @param {boolean} options.runAsRoot - Run with sudo
 * @param {boolean} options.logError - Log errors (default true)
 * @param {number} options.timeout - Timeout in ms (default 900000 = 15 min)
 * @param {string} options.cwd - Working directory
 * @param {object} options.env - Environment variables
 * @returns {Promise<{error: Error|null, stdout: string, stderr: string}>}
 */
async function runCommand(userCmd, options = {}) {
  const res = { error: null, stdout: '', stderr: '' };
  const {
    runAsRoot,
    preserveEnv = false,
    logError = true,
    params = [],
    cwd,
    env,
    ...execOptions
  } = options;

  // Default max of 15 minutes
  if (!Object.prototype.hasOwnProperty.call(execOptions, 'timeout')) {
    execOptions.timeout = 900000;
  }

  if (!userCmd) {
    res.error = new Error('Command must be present');
    return res;
  }

  if (
    !Array.isArray(params) ||
    !params.every((p) => typeof p === 'string' || typeof p === 'number')
  ) {
    res.error = new Error('Invalid params for command, must be an Array of strings');
    return res;
  }

  let cmd;
  let cmdParams = [...params];
  if (runAsRoot) {
    // Root stops the command at the limit (root_command.js); this process's own timeout is
    // the backstop, past root's grace period.
    cmdParams = rootArgs([userCmd, ...params], execOptions.timeout, { preserveEnv });
    execOptions.timeout += (GRACE_S + 5) * 1000;
    cmd = 'sudo';
  } else {
    cmd = userCmd;
  }

  if (cwd) execOptions.cwd = cwd;
  if (env) execOptions.env = { ...process.env, ...env };

  // Set stdio to redirect stdin to /dev/null (ignore), while piping stdout and stderr
  // This prevents dpkg-preconfigure from trying to read from stdin
  if (!execOptions.stdio) {
    execOptions.stdio = ['ignore', 'pipe', 'pipe'];
  }

  try {
    const { stdout, stderr } = await execFilePromise(cmd, cmdParams, execOptions);
    res.stdout = stdout || '';
    res.stderr = stderr || '';
  } catch (err) {
    res.error = err;
    res.stdout = err.stdout || '';
    res.stderr = err.stderr || '';
    if (logError) {
      console.error(`Command error: ${cmd} ${cmdParams.join(' ')}`);
      console.error(err.message);
    }
  }

  return res;
}

/**
 * Run a shell command (for commands with pipes, redirects, etc.)
 * @param {string} command - Shell command string
 * @param {object} options - Options
 * @param {number} options.timeout - Timeout in ms
 * @param {boolean} options.runAsRoot - Run with sudo
 * @returns {Promise<{error: Error|null, stdout: string, stderr: string}>}
 */
async function runShellCommand(command, options = {}) {
  const { timeout = 900000, runAsRoot = false } = options;

  return runCommand('sh', {
    params: ['-c', command],
    runAsRoot,
    preserveEnv: runAsRoot,
    timeout,
    logError: false,
  });
}

console.log(`Watchdog ${packageVersion} Starting...`);
console.log('=================================================================');

const configPath = 'config.js';

const isArcane = Boolean(process.env.FLUXOS_PATH);
const fluxdConfigPath = process.env.FLUXD_CONFIG_PATH;
const fluxbenchPath = process.env.FLUXBENCH_PATH;
const fluxOsRootDir = process.env.FLUXOS_PATH || path.join(os.homedir(), 'zelflux');
const fluxOsConfigPath = path.join(fluxOsRootDir, 'config/userconfig.js');
// Beside the checkout, as the update's staging directories are: pm2 restarts a legacy
// watchdog on any change in its own directory.
const fluxOsUpdateHoldPath = `${fluxOsRootDir}.update-hold.json`;
// fluxd is started and restarted without waiting for it: as a notify unit it is
// active only once its RPC answers, a minute or two after it starts, and the
// next cycle reads its state anyway.
const fluxdServiceName = isArcane ? 'fluxd.service' : 'zelcash.service';
const historyFilePath = path.join(__dirname, 'history.json');

let arcaneVersionHistory = '';
let arcaneVersionHumanHistory = '';

let sync_lock = 0;
// The Flux team's hold as FluxOS last published it, null before it is read, and
// what the operator was last told of it.
let team_hold = null;
let team_hold_told = { key: null, alertedAt: null };
let tire_lock = 0;
let lock_zelback = 0;
let zelcashd_counter = 0;
let zelbench_counter = 0;
let zelbench_daemon_counter = 0;
let inactive_counter = 0;
let mongod_counter = 0;
let paid_local_time = 'N/A';
let expiried_time = 'N/A';
let watchdog_sleep = 'N/A';
let disc_count = 0;
let h_IP = 0;
let sleep_msg = 0;
// The benchmark time of the last failure each check has reported, so a failure
// is reported once rather than on every check.
let last_failure_benchmark_time = 0;
let last_low_eps_benchmark_time = 0;
// Whether the node's missing bandwidth figure has been reported.
let unmeasured_reported = false;
// When fluxd was first seen starting, and whether that start has been reported as slow.
let fluxd_start = { since: null, reported: false };

// Module-level variables for config - will be set during initialization
let daemon_cli;
let bench_cli;

// A fluxbenchd that serves its RPC on unix sockets binds no TCP listener; one
// that does not serves TCP only. The status socket exists only while the first
// kind is running, so its presence picks the transport. The watchdog only reads
// status, which is all this socket allows.
const FLUXBENCH_STATUS_SOCKET = '/run/fluxbenchd/status.sock';

function benchStatusCli() {
  return fs.existsSync(FLUXBENCH_STATUS_SOCKET)
    ? `${bench_cli} -rpcunixsocket=${FLUXBENCH_STATUS_SOCKET}`
    : bench_cli;
}

/**
 * The fluxbenchd@<account>.service instance enabled on this legacy node, or ''.
 * @returns {Promise<string>}
 */
async function legacyFluxbenchUnit() {
  return enabledFluxbenchInstance(
    await runCommand('systemctl', {
      params: ['show', '-p', 'Id', '-p', 'UnitFileState', 'fluxbenchd@*.service'],
      timeout: 30000,
      logError: false,
    }),
  );
}
let tire_name;
let config;
let eps_limit;
let web_hook_url;
let action;
let ping;
let label;

// Module-level variables for flux_check - used across try/catch blocks
let zelcash_height;
let fluxd_state;
let zelbench_getstatus_info;
let zelbench_benchmark_status;
let zelbench_status;
let zelback_status;
let zelbench_getbenchmarks_info;
let zelbench_eps;
let zelbench_time;
let zelbench_error;
let zelbench_unmeasured;
let zelcash_getzelnodestatus_info;
let zelcash_node_status;
let zelcash_last_paid_height;
let activesince;
let lastpaid;

function between(min, max) {
  return Math.floor(Math.random() * (max - min) + min);
}

const HEALTH_CHECK_INTERVAL_MS = 4 * 60 * 1000;
// Each node checks for updates at its own interval, 1 to 4 h, drawn again after every check.
const updateIntervalMs = () => between(60, 240) * 60 * 1000;
const UPDATE_RETRY_MS = 5 * 60 * 1000;
// GitHub is read over IPv4, which every node has: on a node whose IPv6 has a route but reaches
// nothing, a read that tries IPv6 can run out its time.
const GITHUB_CURL = 'curl -4 -sS';
// Held by an update while a component it updates is stopped or on its way back.
const maintenance = createMaintenance();
const updateWake = createWake();
process.on('SIGUSR2', () => {
  console.log('Update check asked for (SIGUSR2): it runs now, or once the check running ends');
  updateWake.ask();
});

// The CloudUI fetch takes the API host as an argument rather than knowing one. FluxOS
// holds the single value every node reaches, so it is read from there instead of being
// repeated here, where a second copy would be a second thing to change.
//
// Returns null when it cannot be read, so the caller skips the fetch rather than running
// a command that is certain to fail.
function cloudUiApiBaseUrl() {
  try {
    const fluxOsConfig = require(path.join(fluxOsRootDir, 'ZelBack', 'config', 'default.js'));

    return (fluxOsConfig.github && fluxOsConfig.github.apiBaseUrl) || null;
  } catch (error) {
    console.log(
      `cloudUiApiBaseUrl: could not read the API host from FluxOS config: ${error.message}`,
    );

    return null;
  }
}

// Starts FluxOS's CloudUI update in the background and returns at once. When the update
// ends, onSuccess runs if it succeeded, and why it failed is logged if it did not.
function updateCloudUI(apiBaseUrl, onSuccess) {
  const started = startCloudUiUpdate({ fluxOsRootDir, apiBaseUrl }, (result) => {
    if (!result.ok) {
      console.log(`CloudUI update failed: ${failureReason(result)}`);
      const lastLines = result.output.trim().split('\n').slice(-5).join('\n');
      if (lastLines) console.log(lastLines);

      return;
    }
    onSuccess();
  });
  if (!started) console.log('CloudUI update already running, not starting another.');
}

async function checkCloudUI() {
  const cloudUIDir = path.join(fluxOsRootDir, 'CloudUI');
  if (fs.existsSync(cloudUIDir)) {
    return;
  }
  const fluxOsPkgFile = path.join(fluxOsRootDir, 'package.json');
  const { stdout: zelflux_local_version } = await runShellCommand(
    `jq -r '.version' ${fluxOsPkgFile}`,
    { timeout: 5000 },
  );
  const version = zelflux_local_version.trim();
  console.log(`checkCloudUI: FluxOS version detected: ${version || 'N/A'}`);
  if (version && compareVersions(version, '8.0.0') >= 0) {
    const apiBaseUrl = cloudUiApiBaseUrl();
    if (!apiBaseUrl) {
      console.log('checkCloudUI: no API host available, skipping the CloudUI download.');

      return;
    }
    console.log(`checkCloudUI: FluxOS version ${version} >= 8.0.0. Downloading CloudUI...`);
    updateCloudUI(apiBaseUrl, () => console.log('checkCloudUI: CloudUI download completed.'));
  } else {
    console.log('checkCloudUI: FluxOS version < 8.0.0 or not detected. Skipping CloudUI download.');
  }
}

function startLoops() {
  runLoop({
    name: 'Health check',
    job: () => healthCheck({ maintenance, check: flux_check }),
    firstDelayMs: HEALTH_CHECK_INTERVAL_MS,
    delayMs: () => HEALTH_CHECK_INTERVAL_MS,
    wait: sleep,
    log: logJobFailure,
  });
  let failures = 0;
  runLoop({
    name: 'Update check',
    job: auto_update,
    firstDelayMs: updateIntervalMs(),
    delayMs: (result) => {
      failures = result?.reachedGitHub ? 0 : failures + 1;
      const delay = nextUpdateDelay({
        failures,
        intervalMs: updateIntervalMs(),
        retryMs: UPDATE_RETRY_MS,
      });
      if (failures > 0) {
        console.log(
          `Update check did not reach GitHub; the next one runs in ${Math.round(delay / 60_000)} min`,
        );
      }
      return delay;
    },
    wait: (ms) => updateWake.wait(ms),
    log: logJobFailure,
  });
}

function logJobFailure(message) {
  console.log(message);
  error(message);
}

function checkIfValidIP(str) {
  // Regular expression to check if string is a IP address
  const regexExp =
    /^(([0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])\.){3}([0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])$/gi;
  return regexExp.test(str);
}

async function Myip() {
  const check_list = ['ifconfig.me', 'api4.my-ip.io/ip', 'checkip.amazonaws.com', 'api.ipify.org'];
  let MyIP = null;
  for (const val of check_list) {
    const { stdout } = await runShellCommand(
      `curl -sk -m 10 https://${val} | tr -dc '[:alnum:].'`,
      { timeout: 15000 },
    );
    MyIP = stdout;

    if (checkIfValidIP(MyIP)) {
      break;
    }
  }

  if (MyIP != '') {
    h_IP = MyIP;
    /* console.log(`Saved IP for historical usage.`); */
  }

  if (MyIP == '') {
    MyIP = h_IP;
    console.log(`Info: Historical IP used.`);
  }

  return MyIP;
}

async function discord_hook(
  node_msg,
  web_hook_url,
  ping,
  title,
  color,
  field_name,
  thumbnail_png,
  label,
) {
  if (isSet(web_hook_url)) {
    try {
      const node_ip = await Myip();
      const { stdout: api_port } = await runShellCommand(
        `grep -w apiport ${fluxOsConfigPath} | grep -o '[[:digit:]]*'`,
        { timeout: 5000 },
      );
      let ui_port;
      if (api_port.trim() == '') {
        ui_port = 16126;
      } else {
        ui_port = Number(api_port.trim()) - 1;
      }

      const fields = [];
      if (isSet(label)) fields.push(['Name:', `${label}`]);
      fields.push(['URL:', `http://${node_ip}:${ui_port}`], [`${field_name}:`, node_msg]);
      await sendDiscord(
        web_hook_url,
        discordPayload({
          title: `:loudspeaker: **FluxNode ${title}**`,
          fields,
          color,
          ping: isSet(ping) ? ping : undefined,
        }),
      );
      console.log('Discord webhook message sent successfully');
    } catch (error) {
      console.error('Error sending Discord webhook message:', error.message);
    }
  }
}

function max() {
  const args = Array.prototype.slice.call(arguments);
  return Math.max.apply(
    Math,
    args.filter(function (val) {
      return !isNaN(val);
    }),
  );
}

async function Check_Sync(height, time) {
  // var exec_comment1=`curl -sk -m 8 https://explorer.flux.zelcore.io/api/status?q=getInfo | jq '.info.blocks'`
  const exec_comment2 = `curl -sk -m 8 https://explorer.runonflux.io/api/status?q=getInfo | jq '.info.blocks'`;
  const exec_comment3 = `curl -sk -m 8 https://explorer.zelcash.online/api/status?q=getInfo | jq '.info.blocks'`;
  // var explorer_block_height_01 = await runShellCommand(`${exec_comment1}`, { timeout: 10000 }).stdout;
  const { stdout: explorer_block_height_02 } = await runShellCommand(`${exec_comment2}`, {
    timeout: 10000,
  });
  const { stdout: explorer_block_height_03 } = await runShellCommand(`${exec_comment3}`, {
    timeout: 10000,
  });
  const explorer_block_height = max(explorer_block_height_02, explorer_block_height_03);
  const height_diff = Math.abs(explorer_block_height - height);

  if (explorer_block_height == 0) {
    console.log(`Info: Flux network height unavailable! Check Skipped...`);
    return;
  }

  if (height > explorer_block_height) {
    console.log(`Info: Flux node height > network height! Check Skipped...`);
    return;
  }

  if (height_diff < 12) {
    if (sync_lock != 0) {
      if (typeof action == 'undefined' || action == '1') {
        await discord_hook(
          'Flux daemon is synced!',
          web_hook_url,
          ping,
          'Fix Info',
          '#1F8B4C',
          'Info',
          'watchdog_fixed2.png',
          label,
        );

        // Sync Fixed notification telegram
        const emoji_title = '\u{1F4A1}';
        const emoji_fixed = '\u{2705}';
        const info_type = 'Fixed Info ' + emoji_fixed;
        const field_type = 'Info: ';
        const msg_text = 'Flux daemon is synced!';
        await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
      }
    }

    console.log(`Flux daemon is synced (${height}, diff: ${height_diff})`);
    sync_lock = 0;
  } else {
    console.log(`Flux daemon is not synced (${height}, diff: ${height_diff})`);
    if (sync_lock == 0) {
      await discord_hook(
        `Flux daemon is not synced!\nDaemon height: **${height}**\nNetwork height: **${explorer_block_height}**\nDiff: **${height_diff}**`,
        web_hook_url,
        ping,
        'Alert',
        '#EA1414',
        'Error',
        'watchdog_error1.png',
        label,
      );

      // Sync problem
      const emoji_title = '\u{1F6A8}';
      const emoji_bell = '\u{1F514}';
      const info_type = 'Alert ' + emoji_bell;
      const field_type = 'Error: ';
      const msg_text =
        'Flux daemon is not synced! \n<b>Daemon height: </b>' +
        height +
        '\n<b>Network height: </b>' +
        explorer_block_height +
        '\n<b>Diff: </b>' +
        height_diff;
      await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);

      if (typeof action == 'undefined' || action == '1') {
        await runCommand('systemctl', {
          params: ['stop', fluxdServiceName],
          runAsRoot: true,
          timeout: 30000,
        });
        await sleep(2 * 1_000);
        if (!isArcane)
          await runCommand('fuser', {
            params: ['-k', '16125/tcp'],
            runAsRoot: true,
            timeout: 8000,
            logError: false,
          });
        await runCommand('systemctl', {
          params: ['start', '--no-block', fluxdServiceName],
          runAsRoot: true,
          timeout: 30000,
        });
        console.log(time + ' => Flux daemon restarting...');
        await discord_hook(
          'Flux daemon restarted!',
          web_hook_url,
          ping,
          'Fix Action',
          '#FFFF00',
          'Info',
          'watchdog_fix1.png',
          label,
        );

        // Fix action telegram
        const emoji_title = '\u{26A1}';
        const emoji_fix = '\u{1F528}';
        const info_type = 'Fix Action ' + emoji_fix;
        const field_type = 'Info: ';
        const msg_text = 'Flux daemon restarted!';
        await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
      }

      sync_lock = 1;
    }
  }
}

async function initializeConfig() {
  if (fs.existsSync(configPath)) {
    const home_dir = os.homedir();
    let daemonConfigPath = `${home_dir}/.zelcash/zelcash.conf`;
    daemon_cli = 'zelcash-cli';

    if (fs.existsSync(`/usr/local/bin/flux-cli`)) {
      daemon_cli = isArcane ? `flux-cli -conf=${fluxdConfigPath}` : 'flux-cli';
    }

    if (!fs.existsSync(daemonConfigPath)) {
      daemonConfigPath = fluxdConfigPath || `${home_dir}/.flux/flux.conf`;
    }

    if (fs.existsSync(`/usr/local/bin/fluxbenchd`)) {
      bench_cli = 'fluxbench-cli';
    } else {
      bench_cli = 'zelbench-cli';
    }

    if (fs.existsSync(daemonConfigPath)) {
      const { stdout: tx_hash } = await runShellCommand(
        `grep -w zelnodeoutpoint "${daemonConfigPath}" | sed -e 's/zelnodeoutpoint=//'`,
        { timeout: 5000 },
      );
      const exec_comment = `${daemon_cli} decoderawtransaction $(${daemon_cli} getrawtransaction ${tx_hash.trim()} ) | jq '.vout[].value' | egrep '1000|12500|40000'`;
      const { stdout: type } = await runShellCommand(exec_comment, { timeout: 60000 });
      switch (Number(type.trim())) {
        case 1000:
          tire_name = 'CUMULUS';
          break;

        case 12500:
          tire_name = 'NIMBUS';
          break;

        case 40000:
          tire_name = 'STRATUS';
          break;

        default:
          tire_name = 'UNKNOW';
      }
    } else {
      tire_name = 'UNKNOW';
    }

    config = require('./config.js');
    eps_limit = config.tier_eps_min;
    web_hook_url = config.web_hook_url;
    action = config.action;
    ping = config.ping;
    label = config.label;

    console.log('Config file:');
    console.log(`Tier: ${tire_name}`);
    console.log(`Minimum eps: ${eps_limit}`);
    if (typeof action == 'undefined' || action == '1') {
      console.log('Fix action:  enabled');
    } else {
      console.log('Fix action:  disabled');
    }

    if (isSet(web_hook_url)) {
      console.log('Discord alert:  enabled');

      if (isSet(ping)) {
        console.log('Discord ping:  enabled');
      } else {
        console.log('Discord ping:  disabled');
      }
    } else {
      console.log('Discord alert:  disabled');
    }

    const telegram = telegramAlerts(config);
    if (telegram.enabled) {
      console.log('Telegram alert:  enabled');
    } else if (telegram.missing.length) {
      console.log(`Telegram alert:  disabled, ${telegram.missing.join(' and ')} not set`);
    } else {
      console.log('Telegram alert:  disabled');
    }

    if (isArcane) {
      console.log(`Update settings (config-dependent for ArcaneOS):`);
      if (config.zelcash_update == '1') {
        console.log('=> Flux daemon:  enabled');
      } else {
        console.log('=> Flux daemon:  disabled');
      }
      if (config.zelbench_update == '1') {
        console.log('=> Fluxbench: enabled');
      } else {
        console.log('=> Fluxbench: disabled');
      }
      if (config.zelflux_update == '1') {
        console.log('=> FluxOS:  enabled');
      } else {
        console.log('=> FluxOS:  disabled');
      }
    } else {
      console.log(`Update settings (always enabled for non-Arcane):`);
      console.log('=> Flux daemon:  enabled');
      console.log('=> Fluxbench: enabled');
      console.log('=> FluxOS:  enabled');
    }
    console.log('=================================================================');
  } else {
    const home_dir = os.homedir();
    let daemonConfigPath = `${home_dir}/.zelcash/zelcash.conf`;
    daemon_cli = 'zelcash-cli';
    bench_cli = 'zelbench-cli';

    if (fs.existsSync(`/usr/local/bin/flux-cli`)) {
      daemon_cli = isArcane ? `flux-cli -conf=${fluxdConfigPath}` : 'flux-cli';
    }

    if (!fs.existsSync(daemonConfigPath)) {
      daemonConfigPath = isArcane ? fluxdConfigPath : `${home_dir}/.flux/flux.conf`;
    }

    if (fs.existsSync(`/usr/local/bin/fluxbenchd`)) {
      bench_cli = 'fluxbench-cli';
    }

    if (fs.existsSync(daemonConfigPath)) {
      const { stdout: tx_hash } = await runShellCommand(
        `grep -w zelnodeoutpoint "${daemonConfigPath}" | sed -e 's/zelnodeoutpoint=//'`,
        { timeout: 5000 },
      );
      const exec_comment = `${daemon_cli} decoderawtransaction $(${daemon_cli} getrawtransaction ${tx_hash.trim()} ) | jq '.vout[].value' | egrep '1000|12500|40000'`;
      const { stdout: type } = await runShellCommand(`${exec_comment}`, { timeout: 60000 });

      switch (Number(type.trim())) {
        case 1000:
          tire_name = 'CUMULUS';
          eps_limit = 90;
          break;

        case 12500:
          tire_name = 'NIMBUS';
          eps_limit = 180;
          break;

        case 40000:
          tire_name = 'STRATUS';
          eps_limit = 300;
          break;

        default:
          tire_name = 'UNKNOW';
          eps_limit = 0;
      }
    } else {
      eps_limit = 0;
      tire_name = 'UNKNOW';
    }

    const dataToWrite = `module.exports = {
    tier_eps_min: '${eps_limit}',
    zelflux_update: '0',
    zelcash_update: '0',
    zelbench_update: '0',
    action: '1',
    ping: '0',
    web_hook_url: '0',
    telegram_alert: '0',
    telegram_bot_token: '0',
    telegram_chat_id: '0'
  }`;

    console.log('Creating config file...');
    console.log('========================');

    fs.writeFileSync(configPath, dataToWrite);

    config = require('./config.js');
    web_hook_url = config.web_hook_url;
    action = config.action;
    ping = config.ping;

    console.log('Config file:');
    console.log(`Tier: ${tire_name}`);
    console.log(`Minimum eps: ${eps_limit}`);
    if (typeof action == 'undefined' || action == '1') {
      console.log('Fix action:  enabled');
    } else {
      console.log('Fix action:  disabled');
    }

    if (isSet(web_hook_url)) {
      console.log('Discord alert:  enabled');

      if (isSet(ping)) {
        console.log('Discord ping:  enabled');
      } else {
        console.log('Discord ping:  disabled');
      }
    } else {
      console.log('Discord alert:  disabled');
    }

    const telegram = telegramAlerts(config);
    if (telegram.enabled) {
      console.log('Telegram alert:  enabled');
    } else if (telegram.missing.length) {
      console.log(`Telegram alert:  disabled, ${telegram.missing.join(' and ')} not set`);
    } else {
      console.log('Telegram alert:  disabled');
    }

    if (isArcane) {
      console.log(`Update settings (config-dependent for ArcaneOS):`);
      if (config.zelcash_update == '1') {
        console.log('=> Flux daemon:  enabled');
      } else {
        console.log('=> Flux daemon:  disabled');
      }
      if (config.zelbench_update == '1') {
        console.log('=> Fluxbench: enabled');
      } else {
        console.log('=> Fluxbench: disabled');
      }
      if (config.zelflux_update == '1') {
        console.log('=> FluxOS:  enabled');
      } else {
        console.log('=> FluxOS:  disabled');
      }
    } else {
      console.log(`Update settings (always enabled for non-Arcane):`);
      console.log('=> Flux daemon:  enabled');
      console.log('=> Fluxbench: enabled');
      console.log('=> FluxOS:  enabled');
    }
    console.log('=================================================================');
  }
}

async function send_telegram_msg(emoji_title, info_type, field_type, msg_text, label) {
  if (telegramAlerts(config).enabled) {
    try {
      const node_ip = await Myip();
      const { stdout: api_port } = await runShellCommand(
        `grep -w apiport ${fluxOsConfigPath} | grep -o '[[:digit:]]*'`,
        { timeout: 5000 },
      );
      let ui_port;
      if (api_port.trim() == '') {
        ui_port = 16126;
      } else {
        ui_port = Number(api_port.trim()) - 1;
      }

      let messageText;
      if (!isSet(label)) {
        messageText = `${emoji_title}<b> FluxNode Watchdog </b>${emoji_title}\n----------------------------------------\n<b>Type: </b>${info_type}\n<b>URL:</b> http://${node_ip}:${ui_port}\n<b>${field_type}</b>${msg_text}`;
      } else {
        messageText = `${emoji_title}<b> FluxNode Watchdog </b>${emoji_title}\n----------------------------------------\n<b>Type: </b>${info_type}\n<b>Name: </b>${label}\n<b>URL:</b> http://${node_ip}:${ui_port}\n<b>${field_type}</b>${msg_text}`;
      }

      await sendTelegram({
        token: config.telegram_bot_token,
        chatId: config.telegram_chat_id,
        text: messageText,
      });

      console.log('Telegram webhook message sent successfully');
    } catch (error) {
      console.error('Error sending Telegram message:', error.message);
    }
  }
}

function getFilesizeInBytes(filename) {
  try {
    const stats = fs.statSync(filename);
    const fileSizeInBytes = stats.size;
    return fileSizeInBytes;
  } catch {
    return 0;
  }
}

function error(args) {
  try {
    //console.error(args);
    // write to file
    const filepath = `watchdog_error.log`;
    const size = getFilesizeInBytes(filepath);
    let flag = 'a+';
    if (size > 25 * 1000 * 1000) {
      // 25MB
      flag = 'w'; // rewrite file
    }
    const data_error = moment.utc().format('YYYY-MM-DD HH:mm:ss');
    const stream = fs.createWriteStream(filepath, { flags: flag });
    stream.write(`${data_error} => ${args}\n`);
    stream.end();
  } catch (err) {
    console.error('This shall not have happened');
    console.error(err);
  }
}

/**
 * Checks for and installs every update.
 * @returns {Promise<{reachedGitHub: boolean}>} Whether every GitHub read the check needed
 *   answered: the release versions, and the fetch of a FluxOS that has one.
 */
async function auto_update() {
  const watchdogPath = process.env.FLUX_WATCHDOG_PATH || '/home/$USER/watchdog';

  const fluxOsStopCmd = isArcane ? 'systemctl stop fluxos.service' : 'pm2 stop flux';

  const fluxOsStartCmd = isArcane ? 'systemctl start --no-block fluxos.service' : 'pm2 start flux';

  const fluxWatchdogRestartCmd = isArcane
    ? 'systemctl restart flux-watchdog'
    : 'pm2 restart watchdog --watch';

  // The flags every install on this node uses: legacy FluxOS installs at each start with
  // --legacy-peer-deps, and ArcaneOS keeps npm's cache on /dat.
  const fluxOsNpmArgs = isArcane ? ['--cache', '/dat/usr/lib/npm'] : ['--legacy-peer-deps'];

  const fluxOsPkgFile = path.join(fluxOsRootDir, 'package.json');

  // A release (x.y.0) is announced; a patch is installed quietly.
  const announceFluxdUpdate = async (version) => {
    if (!version.trim().endsWith('.0')) return;
    await discord_hook(
      `Fluxnode daemon updated!\nVersion: **${version}**`,
      web_hook_url,
      ping,
      'Update',
      '#1F8B4C',
      'Info',
      'watchdog_update1.png',
      label,
    );
    const emoji_title = '\u{23F0}';
    const emoji_update = '\u{1F504}';
    const info_type = 'New Update ' + emoji_update;
    const field_type = 'Info: ';
    const msg_text = 'Fluxnode Daemon updated! \n<b>Version: </b>' + version;
    await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
  };
  const announceFluxbenchUpdate = async (version) => {
    if (!version.trim().endsWith('.0')) return;
    await discord_hook(
      `Fluxnode benchmark updated!\nVersion: **${version}**`,
      web_hook_url,
      ping,
      'Update',
      '#1F8B4C',
      'Info',
      'watchdog_update1.png',
      label,
    );
    const emoji_title = '\u{23F0}';
    const emoji_update = '\u{1F504}';
    const info_type = 'New Update ' + emoji_update;
    const field_type = 'Info: ';
    const msg_text = 'Fluxnode Benchmark updated! \n</pre><b>Version: </b>' + version;
    await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
  };
  const installedVersion = async (pkg) =>
    (
      await runShellCommand(`dpkg-query -W -f='\${Version}' ${pkg}`, { timeout: 30000 })
    ).stdout.trim();
  // fluxd and fluxbench each require the other's matching release, so apt may
  // have one before the other: an update stops services only when apt would
  // install the packages and remove nothing.
  const installPlan = async (pkgs) =>
    aptInstallPlan(await runShellCommand(simulateInstallCommand(pkgs), { timeout: 120000 }), pkgs);
  const systemctl = async (steps) => {
    for (const params of steps) {
      await runCommand('systemctl', { params, runAsRoot: true, timeout: 30000 });
    }
  };

  // apt decides what an update installs, so it also decides whether there is
  // one: its candidate is never below the installed version, so a candidate
  // that differs is an upgrade. The package lists are refreshed once per check.
  let aptListsRefreshed = false;
  const aptVersions = async (pkg) => {
    if (!aptListsRefreshed) {
      await runShellCommand('DEBIAN_FRONTEND=noninteractive apt-get update -y < /dev/null', {
        runAsRoot: true,
        timeout: 300000,
      });
      aptListsRefreshed = true;
    }
    const installed = (
      await runShellCommand(`dpkg-query -W -f='\${Version}' ${pkg}`, { timeout: 30000 })
    ).stdout.trim();
    const candidate = (
      await runShellCommand(`apt-cache show --no-all-versions ${pkg} | sed -n 's/^Version: //p'`, {
        timeout: 30000,
      })
    ).stdout.trim();
    return {
      installed,
      candidate,
      upgrade: Boolean(installed && candidate && candidate !== installed),
    };
  };

  delete require.cache[require.resolve('./config.js')];
  config = require('./config.js');
  const { stdout: remote_version } = await runShellCommand(
    `${GITHUB_CURL} -m 5 https://raw.githubusercontent.com/RunOnFlux/fluxnode-watchdog/master/package.json | jq -r '.version'`,
    { timeout: 7000 },
  );
  const { stdout: local_version } = await runShellCommand("jq -r '.version' package.json", {
    timeout: 5000,
  });
  let reachedGitHub = remote_version.trim() !== '';
  console.log(' UPDATE CHECKING....');
  console.log('=================================================================');
  console.log(`Watchdog current: ${remote_version.trim()} installed: ${local_version.trim()}`);
  if (remote_version.trim() != '' && local_version.trim() != '') {
    if (compareVersions(remote_version, local_version) > 0) {
      console.log('New watchdog version detected:');
      console.log('=================================================================');
      console.log('Local version: ' + local_version.trim());
      console.log('Remote version: ' + remote_version.trim());
      console.log('=================================================================');
      await runShellCommand(`cd ${watchdogPath} && git checkout . && git fetch && git pull -p`, {
        timeout: 120000,
      });
      const { stdout: local_ver } = await runShellCommand("jq -r '.version' package.json", {
        timeout: 5000,
      });
      if (local_ver.trim() == remote_version.trim()) {
        await discord_hook(
          `Fluxnode Watchdog updated!\nVersion: **${remote_version}**`,
          web_hook_url,
          ping,
          'Update',
          '#1F8B4C',
          'Info',
          'watchdog_update1.png',
          label,
        );

        // Update notification Watchdog telegram
        const emoji_title = '\u{23F0}';
        const emoji_update = '\u{1F504}';
        const info_type = 'New Update ' + emoji_update;
        const field_type = 'Info: ';
        const msg_text = 'Fluxnode Watchdog updated! \n<b>Version: </b>' + remote_version;
        await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);

        console.log('Update successfully.');
        if (isArcane) await sleep(5 * 1_000);
        await runShellCommand(fluxWatchdogRestartCmd, { timeout: 30000 });
      }
      await sleep(20 * 1_000);
      console.log(' ');
    }
  }
  // Installs a FluxOS commit's packages beside the running FluxOS and moves to the commit; a
  // commit whose update stopped FluxOS and failed is remembered.
  const installFluxOsCommit = async (commit) => {
    const result = await updateFluxOs({
      fluxOsRootDir,
      commit,
      npmArgs: fluxOsNpmArgs,
      // Past systemd's 90 s stop timeout: the swap waits until FluxOS has exited.
      stop: () => runShellCommand(fluxOsStopCmd, { timeout: 120000 }),
      start: () => runShellCommand(fluxOsStartCmd, { timeout: 30000 }),
      answersWith: fluxOsAnswersWith,
      during: (work) => maintenance.during('FluxOS', work),
    });
    if (result.outcome !== 'updated') {
      console.log(`FluxOS update not applied (${result.outcome}): ${result.reason}`);
      if (result.output) console.log(result.output);
    }
    try {
      updateHold.recordOutcome(fluxOsUpdateHoldPath, commit, result.outcome);
    } catch (holdError) {
      console.log(`FluxOS update outcome not remembered: ${holdError.message}`);
    }
    return result;
  };

  // FluxOS auto-update (always enabled for non-Arcane, config-dependent for Arcane)
  if (!isArcane || config.zelflux_update == '1') {
    const { stdout: zelflux_remote_version } = await runShellCommand(
      `${GITHUB_CURL} -m 5 https://raw.githubusercontent.com/RunOnFlux/flux/master/package.json | jq -r '.version'`,
      { timeout: 7000 },
    );
    const readLocalVersion = async () =>
      (await runShellCommand(`jq -r '.version' ${fluxOsPkgFile}`, { timeout: 5000 })).stdout.trim();
    const git = `git -C ${fluxOsRootDir}`;
    const gitOut = async (args) =>
      (await runShellCommand(`${git} ${args}`, { timeout: 5000 })).stdout.trim();
    if (zelflux_remote_version.trim() === '') reachedGitHub = false;
    const { fetchFailed } = await checkFluxOs({
      remoteVersion: zelflux_remote_version.trim(),
      localVersion: await readLocalVersion(),
      git: {
        fetch: async () => !(await runShellCommand(`${git} fetch`, { timeout: 120000 })).error,
        behind: async () => Number(await gitOut('rev-list --count HEAD..@{u}')),
        upstream: () => gitOut('rev-parse @{u}'),
        head: async () => {
          const { stdout, error: headError } = await runShellCommand(`${git} rev-parse HEAD`, {
            timeout: 5000,
          });
          return headError ? null : stdout.trim();
        },
      },
      heldUntil: (commit) => updateHold.heldUntil(fluxOsUpdateHoldPath, commit),
      hold: (commit) => {
        try {
          updateHold.hold(fluxOsUpdateHoldPath, commit);
        } catch (holdError) {
          console.log(`FluxOS hold not remembered: ${holdError.message}`);
        }
      },
      install: installFluxOsCommit,
      modules: () => installedModules(fluxOsRootDir),
      announce: async (version) => {
        await discord_hook(
          `FluxOS Gravity updated!\nVersion: **${version}**`,
          web_hook_url,
          ping,
          'Update',
          '#1F8B4C',
          'Info',
          'watchdog_update1.png',
          label,
        );
        const emoji_title = '\u{23F0}';
        const emoji_update = '\u{1F504}';
        const info_type = 'New Update ' + emoji_update;
        const field_type = 'Info: ';
        const msg_text = 'FluxOS Gravity updated!\n<b>Version: </b>' + version;
        await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
      },
    });
    if (fetchFailed) reachedGitHub = false;
  }
  await checkCloudUI();
  // FluxCloud UI version check (only if CloudUI is installed). A CloudUI without its
  // version file has no installed hash, so it never matches the release and is updated.
  const cloudui_dir = path.join(fluxOsRootDir, 'CloudUI');
  const cloudui_local_version_file = path.join(cloudui_dir, 'version');
  if (fs.existsSync(cloudui_dir)) {
    const cloudui_release_info = (
      await runShellCommand(
        `${GITHUB_CURL} -m 10 https://api.github.com/repos/RunOnFlux/fluxos-frontend/releases/latest`,
        { timeout: 12000 },
      )
    ).stdout;
    let cloudui_remote_hash = '';
    let cloudui_remote_tag = '';
    let cloudui_is_master = false;
    try {
      const cloudui_release = JSON.parse(cloudui_release_info);
      cloudui_is_master = cloudui_release.target_commitish === 'master';
      cloudui_remote_tag = cloudui_release.tag_name || '';
      if (cloudui_is_master && cloudui_release.assets && cloudui_release.assets.length > 0) {
        const dist_asset = cloudui_release.assets.find((a) => a.name === 'dist.tar.gz');
        if (dist_asset && dist_asset.digest) {
          cloudui_remote_hash = dist_asset.digest.replace('sha256:', '');
        }
      }
    } catch {
      console.log('FluxCloud UI: Failed to parse release info');
    }

    const cloudui_local_hash = fs.existsSync(cloudui_local_version_file)
      ? fs.readFileSync(cloudui_local_version_file, 'utf8').trim()
      : '';

    console.log(
      `FluxCloud UI current: ${cloudui_remote_tag} (${cloudui_remote_hash.substring(0, 8) || 'N/A'}) installed: ${cloudui_local_hash.substring(0, 8) || 'N/A'}`,
    );
    if (
      cloudui_is_master &&
      cloudui_remote_hash != '' &&
      cloudui_remote_hash !== cloudui_local_hash
    ) {
      console.log('New FluxCloud UI version detected:');
      console.log('=================================================================');
      console.log('Local hash: ' + (cloudui_local_hash || 'N/A'));
      console.log('Remote hash: ' + cloudui_remote_hash);
      console.log('Remote tag: ' + cloudui_remote_tag);
      console.log('=================================================================');
      const cloudui_api_base_url = cloudUiApiBaseUrl();
      if (!cloudui_api_base_url) {
        console.log('No API host available, skipping the FluxCloud UI update.');
      } else {
        updateCloudUI(cloudui_api_base_url, () => {
          const cloudui_lv = fs.existsSync(cloudui_local_version_file)
            ? fs.readFileSync(cloudui_local_version_file, 'utf8').trim()
            : '';
          if (cloudui_remote_hash == cloudui_lv) {
            console.log('FluxCloud UI updated successfully.');
          } else {
            console.log('FluxCloud UI update ended, but the installed version is not the release.');
          }
        });
      }
      console.log(' ');
    }
  }
  // fluxd and fluxbench auto-update (always enabled for non-Arcane, config-dependent for Arcane).
  // Their upgrades are installed together, so fluxd is stopped and started once: a fluxd that is
  // still starting cannot be stopped cleanly.
  const daemonPackages = [
    {
      pkg: 'flux',
      name: 'Flux daemon',
      enabled: !isArcane || config.zelcash_update == '1',
      announce: announceFluxdUpdate,
    },
    {
      pkg: 'fluxbench',
      name: 'Fluxbench',
      enabled: !isArcane || config.zelbench_update == '1',
      announce: announceFluxbenchUpdate,
    },
  ];
  // An ArcaneOS image takes no fluxd or fluxbench release through apt while the pin that keeps
  // the image-only releases off it is missing.
  const pinned = !isArcane || ensureImageOnlyPin();
  if (!pinned) console.log('Flux daemon and Fluxbench are not updated: the apt pin is missing.');
  const updates = [];
  for (const daemon of daemonPackages.filter((d) => d.enabled && pinned)) {
    const versions = await aptVersions(daemon.pkg);
    console.log(`${daemon.name} current: ${versions.candidate} installed: ${versions.installed}`);
    if (!versions.upgrade) continue;
    const plan = await installPlan([daemon.pkg]);
    if (plan.installable) {
      updates.push({ ...daemon, ...versions, plan });
    } else {
      console.log(`${daemon.name} ${versions.candidate} is not installed: ${plan.reason}`);
    }
  }
  const pkgs = updates.map((u) => u.pkg);
  const plan = updates.length > 1 ? await installPlan(pkgs) : updates[0]?.plan;
  if (plan && !plan.installable) {
    console.log(`${pkgs.join(' and ')} are not installed together: ${plan.reason}`);
  } else if (plan) {
    for (const update of updates) {
      console.log(`New ${update.name} version detected:`);
      console.log('=================================================================');
      console.log('Local version: ' + update.installed);
      console.log('Remote version: ' + update.candidate);
      console.log('=================================================================');
    }
    const before = {};
    for (const daemon of daemonPackages) before[daemon.pkg] = await installedVersion(daemon.pkg);
    const services = updateServices(plan, { isArcane, fluxdServiceName });
    const fluxOsUrl = await fluxOsVersionUrl();
    await maintenance.during(updates.map((u) => u.name).join(' and '), async () => {
      const { answered, waitedMs, silent } = await updateDaemons({
        services,
        systemctl,
        install: async () => {
          if (!isArcane)
            await runCommand('fuser', {
              params: ['-k', '16125/tcp'],
              runAsRoot: true,
              timeout: 8000,
              logError: false,
            });
          // A busy apt is waited for up to 300 s, and the command timeout allows for that wait
          // on top of the install's own 180 s.
          await runShellCommand(
            `DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install ${pkgs.join(' ')} -y < /dev/null`,
            { runAsRoot: true, timeout: 480000 },
          );
          await sleep(2 * 1_000);
        },
        answers: {
          fluxd: fluxdAnswers,
          fluxbench: fluxbenchAnswers,
          FluxOS: () => fluxOsAnswers(fluxOsUrl),
        },
        // The health check acts on a daemon that has not answered within the wait.
        wait: (answers) => waitForFluxOs(answers, { maxWaitMs: 10 * 60 * 1000 }),
      });
      const seconds = Math.round(waitedMs / 1000);
      console.log(
        answered
          ? `${services.answers.join(', ')} answered after ${seconds} s`
          : `${silent.join(', ')} not answering after ${seconds} s`,
      );
    });
    // apt also upgrades a package the other one's release requires, so every package whose
    // installed version changed is announced.
    let updated = false;
    for (const daemon of daemonPackages) {
      const after = await installedVersion(daemon.pkg);
      if (after && after !== before[daemon.pkg]) {
        updated = true;
        await daemon.announce(after);
      }
    }
    console.log(updated ? 'Update successfully.' : 'Script called.');
    console.log(' ');
    await sleep(2 * 1_000);
  }
  console.log('=================================================================');

  return { reachedGitHub };
}

async function flux_check() {
  // Reset per-cycle variables to prevent stale values from previous cycle
  zelcash_height = undefined;
  fluxd_state = undefined;
  zelbench_getstatus_info = undefined;
  zelbench_benchmark_status = undefined;
  zelbench_status = undefined;
  zelback_status = undefined;
  zelbench_getbenchmarks_info = undefined;
  zelbench_eps = undefined;
  zelbench_time = undefined;
  zelbench_error = undefined;
  zelbench_unmeasured = undefined;
  zelcash_getzelnodestatus_info = undefined;
  zelcash_node_status = undefined;
  zelcash_last_paid_height = undefined;
  activesince = undefined;
  lastpaid = undefined;

  // --no-block: fluxos is a notify unit, so its start returns only once FluxOS
  // and every unit it is ordered after have reported ready.
  const fluxOsRestartCmd = isArcane
    ? 'systemctl restart --no-block fluxos.service'
    : 'pm2 restart flux';

  const fluxbenchLogPath = isArcane
    ? path.join(fluxbenchPath, 'debug.log')
    : path.join(os.homedir(), '.fluxbenchmark/debug.log');

  delete require.cache[require.resolve('./config.js')];
  config = require('./config.js');
  web_hook_url = config.web_hook_url;
  action = config.action;
  ping = config.ping;
  label = config.label;

  const service_inactive = (
    await runShellCommand(
      `systemctl list-units --full -all | grep ${fluxdServiceName} | grep -o inactive`,
      { timeout: 30000 },
    )
  ).stdout;
  const data_time_utc = moment.utc().format('YYYY-MM-DD HH:mm:ss');
  const stillUtc = moment.utc(data_time_utc).toDate();
  const local = moment(stillUtc).local().format('YYYY-MM-DD HH:mm:ss');

  console.log('UTC: ' + data_time_utc + ' | LOCAL: ' + local);
  console.log('=================================================================');

  const update_info = (
    await runShellCommand(
      "ps -C apt,apt-get,dpkg >/dev/null && echo 'installing software' || echo 'all clear'",
      { timeout: 30000 },
    )
  ).stdout;
  if (update_info.trim() == 'installing software') {
    console.log('Update detected...');
    console.log('Watchdog in sleep mode => ' + data_time_utc);
    console.log('=================================================================');
    return;
  }

  if (service_inactive.trim() == 'inactive') {
    console.log('Flux daemon service status: inactive');
    console.log('Watchdog in sleep mode => ' + data_time_utc);
    ++inactive_counter;
    console.log(
      '============================================================[' + inactive_counter + ']',
    );
    if (inactive_counter > 6) {
      if (!isArcane)
        await runShellCommand('fuser -k 16125/tcp', { runAsRoot: true, timeout: 30000 });
      await runShellCommand(`systemctl start --no-block ${fluxdServiceName}`, {
        runAsRoot: true,
        timeout: 30000,
      });
      inactive_counter = 0;
    } else {
      return;
    }
  }

  if (zelbench_counter > 2 || zelcashd_counter > 2 || zelbench_daemon_counter > 2) {
    try {
      zelcash_height = (await runShellCommand(`${daemon_cli} getblockcount`, { timeout: 60000 }))
        .stdout;
      zelbench_getstatus_info = JSON.parse(
        (await runShellCommand(`${benchStatusCli()} getstatus`, { timeout: 60000 })).stdout,
      );
      zelbench_benchmark_status = zelbench_getstatus_info.benchmarking;
    } catch {
      // A read that fails leaves the node asleep: waking needs both answers.
    }

    if (watchdog_sleep != '1') {
      watchdog_sleep = '1';

      if (zelcashd_counter > 2) {
        error('Watchdog in sleep mode! Flux daemon status: not responding');
      } else {
        error('Watchdog in sleep mode! Fluxbench status: ' + zelbench_benchmark_status);
      }
    }

    if (
      typeof zelcash_height !== 'undefined' &&
      isNumber(zelcash_height) &&
      zelbench_benchmark_status != 'toaster' &&
      zelbench_benchmark_status != 'failed' &&
      typeof zelbench_benchmark_status !== 'undefined'
    ) {
      zelcashd_counter = 0;
      zelbench_counter = 0;
      zelbench_daemon_counter = 0;
      last_failure_benchmark_time = 0;
      last_low_eps_benchmark_time = 0;
      watchdog_sleep = 'N/A';
      sleep_msg = 0;
    } else {
      console.log('Watchdog in sleep mode => ' + data_time_utc);
      console.log('=================================================================');
      if (zelcashd_counter == 3 || zelbench_counter == 3) {
        if (sleep_msg == '0') {
          sleep_msg = 1;
          await discord_hook(
            'Watchdog in sleep mode..\nManual operation needed!',
            web_hook_url,
            ping,
            'Alert',
            '#EA1414',
            'Info',
            'watchdog_manual1.png',
            label,
          );
          // Watchdog in sleep mode notification telegram
          const emoji_title = '\u{1F6A8}';
          const emoji_bell = '\u{1F514}';
          const info_type = 'Alert ' + emoji_bell;
          const field_type = 'Info: ';
          const msg_text =
            '<b>Watchdog in sleep mode!</b>\n----------------------------------------\n\u{203C} <b>Manual operation needed</b> \u{203C}';
          await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
        }
      }
      return;
    }
  }

  try {
    zelbench_getstatus_info = JSON.parse(
      (await runShellCommand(`${benchStatusCli()} getstatus`, { timeout: 60000 })).stdout,
    );
    zelbench_status = zelbench_getstatus_info.status;
    zelback_status = zelbench_getstatus_info.zelback;

    if (typeof zelback_status == 'undefined') {
      zelback_status = zelbench_getstatus_info.flux;
    }
    zelbench_benchmark_status = zelbench_getstatus_info.benchmarking;
  } catch {
    // Unread, the statuses stay undefined and are reported as dead below.
  }

  try {
    zelbench_getbenchmarks_info = JSON.parse(
      (await runShellCommand(`${benchStatusCli()} getbenchmarks`, { timeout: 60000 })).stdout,
    );
    //  var zelbench_ddwrite = zelbench_getbenchmarks_info.ddwrite;
    zelbench_eps = zelbench_getbenchmarks_info.eps;
    zelbench_time = zelbench_getbenchmarks_info.time;
    zelbench_error = zelbench_getbenchmarks_info.error;
    zelbench_unmeasured = zelbench_getbenchmarks_info.unmeasured === true;
  } catch {
    // Unread, the benchmark figures stay undefined and the checks on them do nothing.
  }

  try {
    const blockcount = await runShellCommand(`${daemon_cli} getblockcount`, { timeout: 60000 });
    zelcash_height = blockcount.stdout;
    fluxd_state = fluxdState(blockcount);
  } catch {
    fluxd_state = { state: 'dead' };
  }

  // The next check judges what comes back.
  if (
    fluxd_state.state === 'dead' &&
    fluxdUnitChanging(
      await runShellCommand(`systemctl show ${fluxdServiceName} -p Job`, { timeout: 5000 }),
    )
  ) {
    console.log('Flux daemon status = being restarted. No action taken.');
    console.log('=================================================================');
    return;
  }

  const { report: fluxd_start_report, ...fluxd_start_record } = fluxdStartReport(
    fluxd_state,
    fluxd_start,
    Date.now(),
  );
  fluxd_start = fluxd_start_record;
  if (fluxd_start_report == 'slow') {
    const slow_msg =
      'Flux daemon still starting after an hour (' + fluxd_state.phase + '). No action taken.';
    error(slow_msg);
    console.log(slow_msg);
    await discord_hook(
      slow_msg,
      web_hook_url,
      ping,
      'Alert',
      '#EA1414',
      'Error',
      'watchdog_error1.png',
      label,
    );

    // Slow fluxd start notification telegram
    const emoji_title = '\u{1F6A8}';
    const emoji_bell = '\u{1F514}';
    const info_type = 'Alert ' + emoji_bell;
    const field_type = 'Error: ';
    await send_telegram_msg(emoji_title, info_type, field_type, slow_msg, label);
  } else if (fluxd_start_report == 'started') {
    await discord_hook(
      'Flux daemon started.',
      web_hook_url,
      ping,
      'Fix Info',
      '#1F8B4C',
      'Info',
      'watchdog_fixed2.png',
      label,
    );

    // Started fluxd notification telegram
    const emoji_title = '\u{1F4A1}';
    const emoji_fixed = '\u{2705}';
    const info_type = 'Fixed Info ' + emoji_fixed;
    const field_type = 'Info: ';
    const msg_text = 'Flux daemon started.';
    await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
  }

  try {
    zelcash_getzelnodestatus_info = JSON.parse(
      (await runShellCommand(`${daemon_cli} getzelnodestatus`, { timeout: 60000 })).stdout,
    );
    zelcash_node_status = zelcash_getzelnodestatus_info.status;
    zelcash_last_paid_height = zelcash_getzelnodestatus_info.last_paid_height;
    activesince = zelcash_getzelnodestatus_info.activesince;
    lastpaid = zelcash_getzelnodestatus_info.lastpaid;
  } catch {
    // Unread, the node status stays undefined and is reported as dead below.
  }

  const mongod_check = (await runShellCommand('pgrep mongod', { timeout: 30000 })).stdout;

  if (
    typeof zelbench_status == 'undefined' &&
    typeof zelcash_height !== 'undefined' &&
    isNumber(zelcash_height)
  ) {
    ++zelbench_daemon_counter;

    if (zelbench_daemon_counter == '1') {
      console.log('Flux benchmark crash detected!');
      error('Flux benchmark crash detected!');
      await discord_hook(
        'Flux benchmark crash detected!',
        web_hook_url,
        ping,
        'Alert',
        '#EA1414',
        'Error',
        'watchdog_error1.png',
        label,
      );

      // Daemon crash notification telegram
      const emoji_title = '\u{1F6A8}';
      const emoji_bell = '\u{1F514}';
      const info_type = 'Alert ' + emoji_bell;
      const field_type = 'Error: ';
      const msg_text = 'Flux benchmark crash detected!';
      await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
      await sleep(2 * 1_000);
    }

    if (typeof action == 'undefined' || action == '1') {
      const fluxbenchUnit = isArcane ? '' : await legacyFluxbenchUnit();
      if (isArcane) {
        // fluxos.service requires fluxbenchd.service, so FluxOS is down whenever
        // fluxbenchd has been stopped, and starting fluxbenchd does not start it.
        await runShellCommand('systemctl restart fluxbenchd.service', {
          runAsRoot: true,
          timeout: 30000,
        });
        await runShellCommand('systemctl start --no-block fluxos.service', {
          runAsRoot: true,
          timeout: 30000,
        });
      } else if (fluxbenchUnit) {
        await runCommand('systemctl', {
          params: ['restart', fluxbenchUnit],
          runAsRoot: true,
          timeout: 30000,
        });
      } else {
        await runShellCommand(`systemctl stop ${fluxdServiceName}`, {
          runAsRoot: true,
          timeout: 30000,
        });
        await sleep(2 * 1_000);
        await runShellCommand('fuser -k 16125/tcp', { runAsRoot: true, timeout: 30000 });
        await runShellCommand(`systemctl start ${fluxdServiceName}`, {
          runAsRoot: true,
          timeout: 30000,
        });
      }
      console.log(data_time_utc + ' => Flux benchmark restarting...');
      await discord_hook(
        'Flux benchmark restarted!',
        web_hook_url,
        ping,
        'Fix Action',
        '#FFFF00',
        'Info',
        'watchdog_fix1.png',
        label,
      );

      // Fix action daemon restarted notification telegram
      const emoji_title = '\u{26A1}';
      const emoji_fix = '\u{1F528}';
      const info_type = 'Fix Action ' + emoji_fix;
      const field_type = 'Info: ';
      const msg_text = 'Flux benchmark restarted!';
      await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
    }

    console.log('=================================================================');
    return;
  } else if (
    zelbench_daemon_counter != 0 &&
    ['CUMULUS', 'NIMBUS', 'STRATUS'].includes(zelbench_benchmark_status)
  ) {
    await discord_hook(
      'Flux benchmark fixed!',
      web_hook_url,
      ping,
      'Fix Info',
      '#1F8B4C',
      'Info',
      'watchdog_fixed2.png',
      label,
    );
    //Fixed benchmark notification telegram
    const emoji_title = '\u{1F4A1}';
    const emoji_fixed = '\u{2705}';
    const info_type = 'Fixed Info ' + emoji_fixed;
    const field_type = 'Info: ';
    const msg_text = 'Flux benchmark fixed!';
    await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
    zelbench_daemon_counter = 0;
    last_failure_benchmark_time = 0;
    last_low_eps_benchmark_time = 0;
  }

  if (zelcash_node_status == '' || typeof zelcash_node_status == 'undefined') {
    console.log('Fluxnode status = dead');
  } else {
    if (zelcash_node_status == 'expired') {
      console.log('Fluxnode status = ' + zelcash_node_status);

      if (expiried_time != '1') {
        expiried_time = '1';
        error('Fluxnode expired => UTC: ' + data_time_utc + ' | LOCAL: ' + local);
        await discord_hook(
          'Fluxnode expired\nUTC: ' + data_time_utc + '\nLOCAL: ' + local,
          web_hook_url,
          ping,
          'Alert',
          '#EA1414',
          'Error',
          'watchdog_error1.png',
          label,
        );

        //Expired notification telegram
        const emoji_title = '\u{1F6A8}';
        const emoji_bell = '\u{1F514}';
        const info_type = 'Alert ' + emoji_bell;
        const field_type = 'Error: ';
        const msg_text =
          'Fluxnode expired! \n<b>UTC: </b>' + data_time_utc + '\n<b>LOCAL: </b>' + local;
        await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
      }
    } else {
      expiried_time = 'N/A';
      console.log('Fluxnode status = ' + zelcash_node_status);
    }
  }

  if (zelback_status == '' || typeof zelback_status == 'undefined') {
    console.log('Fluxback status = dead');
  } else {
    if (zelback_status == 'disconnected') {
      if (
        isArcane &&
        fluxosUnitStarting(
          await runShellCommand(
            'systemctl show fluxos.service -p ActiveState -p SubState -p Job -p NRestarts',
            { timeout: 5000 },
          ),
        )
      ) {
        console.log('FluxOS status = starting');
      } else {
        ++disc_count;
        console.log('FluxOS status = ' + zelback_status);
        if (lock_zelback != '1' && disc_count == 2) {
          error('FluxOS disconnected!');
          const { stdout: flux_api_port } = await runShellCommand(
            `grep -w apiport ${fluxOsConfigPath} | grep -o '[[:digit:]]*'`,
            { timeout: 5000 },
          );
          const port_api = Number(flux_api_port.trim());
          const { stdout: error_output } = await runShellCommand(
            `curl -sSL -m 10 http://localhost:${port_api}/id/loginphrase`,
            { timeout: 15000 },
          );
          error(`Error: ${error_output}`);
          await discord_hook(
            'FluxOS disconnected!',
            web_hook_url,
            ping,
            'Alert',
            '#EA1414',
            'Error',
            'watchdog_error1.png',
            label,
          );

          // FluxOS disconnected notification telegram
          const emoji_title = '\u{1F6A8}';
          const emoji_bell = '\u{1F514}';
          const info_type = 'Alert ' + emoji_bell;
          const field_type = 'Error: ';
          const msg_text = 'FluxOS disconnected!';
          await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);

          await sleep(2 * 1_000);
          lock_zelback = 1;
        }

        if (typeof action == 'undefined' || action == '1') {
          if (disc_count == 2) {
            await runShellCommand(fluxOsRestartCmd, { runAsRoot: isArcane, timeout: 30000 });
            await sleep(2 * 1_000);
            console.log(data_time_utc + ' => FluxOS restarting...');
            await discord_hook(
              'FluxOS restarted!',
              web_hook_url,
              ping,
              'Fix Action',
              '#FFFF00',
              'Info',
              'watchdog_fix1.png',
              label,
            );

            // Fix action telegram
            const emoji_title = '\u{26A1}';
            const emoji_fix = '\u{1F528}';
            const info_type = 'Fix Action ' + emoji_fix;
            const field_type = 'Info: ';
            const msg_text = 'FluxOS restarted!';
            await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
          }
        }
      }
    } else {
      console.log('FluxOS status = ' + zelback_status);

      if (lock_zelback == 1) {
        await discord_hook(
          'FluxOS connection fixed!',
          web_hook_url,
          ping,
          'Fix Info',
          '#1F8B4C',
          'Info',
          'watchdog_fixed2.png',
          label,
        );

        // FluxOS fixed notification telegram
        const emoji_title = '\u{1F4A1}';
        const emoji_fixed = '\u{2705}';
        const info_type = 'Fixed Info ' + emoji_fixed;
        const field_type = 'Info: ';
        const msg_text = 'FluxOS connection fixed!';
        await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
      }
      lock_zelback = 0;
      disc_count = 0;
    }
  }

  if (zelbench_status == '' || typeof zelbench_status == 'undefined') {
    console.log('Fluxbench status = dead');
  } else {
    if (zelbench_status == 'online') {
      console.log('Fluxbench status = ' + zelbench_status);
    } else {
      console.log('Fluxbench status = ' + zelbench_status);
    }
  }

  if (zelbench_benchmark_status == '' || typeof zelbench_benchmark_status == 'undefined') {
    console.log('Fluxbench status = dead');
  } else {
    if (zelbench_benchmark_status == 'toaster' || zelbench_benchmark_status == 'failed') {
      console.log('Benchmark status = ' + zelbench_benchmark_status);
      await discord_hook(
        'Benchmark ' + zelbench_benchmark_status + ' \n**Reason:**\n' + zelbench_error,
        web_hook_url,
        ping,
        'Alert',
        '#EA1414',
        'Error',
        'watchdog_error1.png',
        label,
      );

      // Benchmark failed notification telegram
      const emoji_title = '\u{1F6A8}';
      const emoji_bell = '\u{1F514}';
      const info_type = 'Alert ' + emoji_bell;
      const field_type = 'Error: ';
      const msg_text =
        'Benchmark ' + zelbench_benchmark_status + ' \u{274C} \n<b>Reason:</b>\n' + zelbench_error;
      await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
    } else {
      console.log('Benchmark status = ' + zelbench_benchmark_status);
    }
  }

  if (zelbench_time != 'null' && zelbench_time != '' && typeof zelbench_time != 'undefined') {
    const durationInMinutes = '30';
    const timestamp = moment.unix(Number(zelbench_time));
    const bench_local_time = timestamp.format('DD/MM/YYYY HH:mm:ss');
    const next_benchmark_time = moment(timestamp, 'DD/MM/YYYY HH:mm:ss')
      .add(durationInMinutes, 'minutes')
      .format('DD/MM/YYYY HH:mm:ss');
    const start_date = moment(data_time_utc, 'YYYY-MM-DD HH:mm:ss');
    const end_date = moment(next_benchmark_time, 'YYYY-MM-DD HH:mm:ss');
    const time_left = moment(end_date.diff(start_date)).format('mm:ss');
    console.log('Last benchmark time = ' + bench_local_time);
    console.log('Next benchmark time = ' + next_benchmark_time + ' (left: ' + time_left + ')');
  }

  if (
    zelcash_last_paid_height != 'null' &&
    zelcash_last_paid_height != '' &&
    typeof zelcash_last_paid_height != 'undefined'
  ) {
    console.log('Last paid hight = ' + zelcash_last_paid_height);
  }

  if (lastpaid == 'null' || lastpaid == '' || typeof lastpaid == 'undefined') {
    console.log('Last paid time = ' + paid_local_time);
  } else {
    const timestamp_paid = moment.unix(Number(lastpaid));
    paid_local_time = timestamp_paid.format('DD/MM/YYYY HH:mm:ss');
    console.log('Last paid time = ' + paid_local_time);
  }

  if (activesince != 'null' && activesince != '' && typeof activesince != 'undefined') {
    const timestamp_active = moment.unix(Number(activesince));
    const active_local_time = timestamp_active.format('DD/MM/YYYY HH:mm:ss');
    console.log('Active since = ' + active_local_time);
  }

  if (typeof zelcash_height !== 'undefined' && isNumber(zelcash_height)) {
    if (zelcashd_counter != 0) {
      await discord_hook(
        'Flux daemon fixed!',
        web_hook_url,
        ping,
        'Fix Info',
        '#1F8B4C',
        'Info',
        'watchdog_fixed2.png',
        label,
      );

      // Daemon fixed notification telegram
      const emoji_title = '\u{1F4A1}';
      const emoji_fixed = '\u{2705}';
      const info_type = 'Fixed Info ' + emoji_fixed;
      const field_type = 'Info: ';
      const msg_text = 'Flux daemon fixed!';
      await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
    }
    zelcashd_counter = 0;
    console.log('Flux daemon status = running');
  } else if (fluxd_state && fluxd_state.state === 'starting') {
    // Still loading its chain: neither a crash nor a fix.
    console.log('Flux daemon status = starting (' + fluxd_state.phase + ')');
  } else {
    ++zelcashd_counter;
    console.log('Flux daemon status = dead');

    if (zelcashd_counter == '1') {
      error('Flux daemon crash detected!');
      await discord_hook(
        'Flux daemon crash detected!',
        web_hook_url,
        ping,
        'Alert',
        '#EA1414',
        'Error',
        'watchdog_error1.png',
        label,
      );

      // Daemon crash notification telegram
      const emoji_title = '\u{1F6A8}';
      const emoji_bell = '\u{1F514}';
      const info_type = 'Alert ' + emoji_bell;
      const field_type = 'Error: ';
      const msg_text = 'Flux daemon crash detected!';
      await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
      await sleep(2 * 1_000);
    }

    if (typeof action == 'undefined' || action == '1') {
      await runShellCommand(`systemctl stop ${fluxdServiceName}`, {
        runAsRoot: true,
        timeout: 30000,
      });
      await sleep(2 * 1_000);
      if (!isArcane)
        await runShellCommand('fuser -k 16125/tcp', { runAsRoot: true, timeout: 30000 });
      await runShellCommand(`systemctl start --no-block ${fluxdServiceName}`, {
        runAsRoot: true,
        timeout: 30000,
      });
      console.log(data_time_utc + ' => Flux daemon restarting...');
      await discord_hook(
        'Flux daemon restarted!',
        web_hook_url,
        ping,
        'Fix Action',
        '#FFFF00',
        'Info',
        'watchdog_fix1.png',
        label,
      );

      // Fix action daemon restarted notification telegram
      const emoji_title = '\u{26A1}';
      const emoji_fix = '\u{1F528}';
      const info_type = 'Fix Action ' + emoji_fix;
      const field_type = 'Info: ';
      const msg_text = 'Flux daemon restarted!';
      await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
    }
  }

  if (mongod_check == '') {
    ++mongod_counter;
    console.log('MongoDB status = dead');

    if (mongod_counter == '1') {
      error('MongoDB crash detected!');
      await discord_hook(
        'MongoDB crash detected!',
        web_hook_url,
        ping,
        'Alert',
        '#EA1414',
        'Error',
        'watchdog_error1.png',
        label,
      );

      // MongoDB crash notification telegram
      const emoji_title = '\u{1F6A8}';
      const emoji_bell = '\u{1F514}';
      const info_type = 'Alert ' + emoji_bell;
      const field_type = 'Error: ';
      const msg_text = 'MongoDB crash detected!';
      await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);

      await sleep(2 * 1_000);
    }

    if (mongod_counter < 3) {
      if (typeof action == 'undefined' || action == '1') {
        console.log(data_time_utc + ' => MongoDB restarting...');
        await runShellCommand('systemctl restart mongod', { runAsRoot: true, timeout: 30000 });
        await discord_hook(
          'MongoDB restarted!',
          web_hook_url,
          ping,
          'Fix Action',
          '#FFFF00',
          'Info',
          'watchdog_fix1.png',
          label,
        );

        // Fix action mongodb notification telegram
        const emoji_title = '\u{26A1}';
        const emoji_fix = '\u{1F528}';
        const info_type = 'Fix Action ' + emoji_fix;
        const field_type = 'Info: ';
        const msg_text = 'MongoDB restarted!';
        await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
      }
    }

    return;
  } else {
    if (mongod_counter != 0) {
      await discord_hook(
        'MongoDB connection fixed!',
        web_hook_url,
        ping,
        'Fix Info',
        '#1F8B4C',
        'Info',
        'watchdog_fixed2.png',
        label,
      );

      // Fixed notification mongodb telegram
      const emoji_title = '\u{1F4A1}';
      const emoji_fixed = '\u{2705}';
      const info_type = 'Fixed Info ' + emoji_fixed;
      const field_type = 'Info: ';
      const msg_text = 'MongoDB connection fixed!';
      await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
    }
    mongod_counter = 0;
  }

  if (zelbench_benchmark_status == 'toaster' || zelbench_benchmark_status == 'failed') {
    // Only act if this is a new benchmark failure (zelbench_time is newer than last failure)
    if (zelbench_time && Number(zelbench_time) > last_failure_benchmark_time) {
      ++zelbench_counter;
      last_failure_benchmark_time = Number(zelbench_time);
      const { stdout: error_line } = await runShellCommand(
        `egrep -a --color 'Failed' ${fluxbenchLogPath} | tail -1 | sed 's/[0-9]\\{4\\}-[0-9]\\{2\\}-[0-9]\\{2\\}.[0-9]\\{2\\}.[0-9]\\{2\\}.[0-9]\\{2\\}.//'`,
        { timeout: 30000 },
      );
      error('Benchmark problem detected! Fluxbench status: ' + zelbench_benchmark_status);
      error('Reason: ' + error_line.trim());
      console.log('Benchmark problem detected! Fluxbench status: ' + zelbench_benchmark_status);
      console.log('Reason: ' + error_line.trim());
      if (typeof action == 'undefined' || action == '1') {
        console.log(data_time_utc + ' => Fluxbench will retry the benchmark itself');
        await discord_hook(
          'Benchmark failed.\nFluxbench will retry it itself.',
          web_hook_url,
          ping,
          'Info',
          '#FFFF00',
          'Info',
          'watchdog_fix1.png',
          label,
        );

        // Fix action benchmark notification telegram
        const emoji_title = '\u{26A1}';
        const emoji_fix = '\u{1F528}';
        const info_type = 'Info ' + emoji_fix;
        const field_type = 'Info: ';
        const msg_text = 'Benchmark failed. Fluxbench will retry it itself.';
        await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
      }
    }
  } else if (
    zelbench_counter != 0 &&
    ['CUMULUS', 'NIMBUS', 'STRATUS'].includes(zelbench_benchmark_status)
  ) {
    await discord_hook(
      'Flux benchmark fixed!',
      web_hook_url,
      ping,
      'Fix Info',
      '#1F8B4C',
      'Info',
      'watchdog_fixed2.png',
      label,
    );

    //Fixed benchmark notification telegram
    const emoji_title = '\u{1F4A1}';
    const emoji_fixed = '\u{2705}';
    const info_type = 'Fixed Info ' + emoji_fixed;
    const field_type = 'Info: ';
    const msg_text = 'Flux benchmark fixed!';
    await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
    zelbench_counter = 0;
    last_failure_benchmark_time = 0;
  }

  const bandwidth_report = bandwidthReport(zelbench_unmeasured, unmeasured_reported);
  if (bandwidth_report == 'unmeasured') {
    unmeasured_reported = true;
    const unmeasured_msg =
      'Bandwidth unmeasured: no speedtest succeeded and no stored measurement is valid.';
    error(unmeasured_msg);
    console.log(unmeasured_msg);
    await discord_hook(
      unmeasured_msg,
      web_hook_url,
      ping,
      'Alert',
      '#EA1414',
      'Error',
      'watchdog_error1.png',
      label,
    );

    // Unmeasured bandwidth notification telegram
    const emoji_title = '\u{1F6A8}';
    const emoji_bell = '\u{1F514}';
    const info_type = 'Alert ' + emoji_bell;
    const field_type = 'Error: ';
    await send_telegram_msg(emoji_title, info_type, field_type, unmeasured_msg, label);
  } else if (bandwidth_report == 'measured') {
    unmeasured_reported = false;
    await discord_hook(
      'Bandwidth measured again.',
      web_hook_url,
      ping,
      'Fix Info',
      '#1F8B4C',
      'Info',
      'watchdog_fixed2.png',
      label,
    );

    // Measured bandwidth notification telegram
    const emoji_title = '\u{1F4A1}';
    const emoji_fixed = '\u{2705}';
    const info_type = 'Fixed Info ' + emoji_fixed;
    const field_type = 'Info: ';
    const msg_text = 'Bandwidth measured again.';
    await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
  }

  delete require.cache[require.resolve('./config.js')];
  config = require('./config.js');

  if (
    config.tier_eps_min != '' &&
    config.tier_eps_min != '0' &&
    zelbench_eps != '' &&
    zelbench_eps < config.tier_eps_min
  ) {
    // Only act if this is a new benchmark failure (zelbench_time is newer than last failure)
    if (zelbench_time && Number(zelbench_time) > last_low_eps_benchmark_time) {
      ++tire_lock;
      if (tire_lock < 4) {
        last_low_eps_benchmark_time = Number(zelbench_time);
        error(
          'Benchmark problem detected! CPU eps under minimum limit for ' +
            tire_name +
            '(' +
            eps_limit +
            '), current eps: ' +
            zelbench_eps.toFixed(2),
        );
        console.log('Benchmark problem detected!');
        console.log(
          'CPU eps under minimum limit for ' +
            tire_name +
            '(' +
            eps_limit +
            '), current eps: ' +
            zelbench_eps.toFixed(2),
        );
        if (typeof action == 'undefined' || action == '1') {
          console.log(
            data_time_utc + ' => No action taken: the CPU eps is under the configured minimum',
          );
          await discord_hook(
            'Benchmark CPU eps under the configured minimum.\nNo action taken.',
            web_hook_url,
            ping,
            'Info',
            '#FFFF00',
            'Info',
            'watchdog_fix1.png',
            label,
          );

          // Fix action benchmark notification telegram
          const emoji_title = '\u{26A1}';
          const emoji_fix = '\u{1F528}';
          const info_type = 'Info ' + emoji_fix;
          const field_type = 'Info: ';
          const msg_text = 'Benchmark CPU eps under the configured minimum. No action taken.';
          await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
        }
      }
    }
  } else {
    tire_lock = 0;
    last_low_eps_benchmark_time = 0;
  }
  if (zelcash_height != '' && typeof zelcash_height !== 'undefined' && isNumber(zelcash_height)) {
    await runSyncCheck({
      roll: () => between(1, 4),
      readChainInfo: () => runShellCommand(`${daemon_cli} getblockchaininfo`, { timeout: 60000 }),
      checkSync: () => Check_Sync(zelcash_height, data_time_utc),
      log: console.log,
    });
  }
  await tellTeamHold();
  console.log(
    '============================================================[' +
      zelbench_counter +
      '/' +
      zelcashd_counter +
      ']',
  );
}

async function saveHistoricValues() {
  const history = {
    arcaneVersionHistory,
    arcaneVersionHumanHistory,
  };

  try {
    await fsPromises.writeFile(historyFilePath, JSON.stringify(history, null, 2), 'utf-8');
    console.log('Saved historic values to history.json');
  } catch (error) {
    console.error('Failed to save history:', error.message);
  }
}

async function loadHistoricValues() {
  try {
    const content = await fsPromises.readFile(historyFilePath, 'utf-8');
    const history = JSON.parse(content);

    arcaneVersionHistory = history.arcaneVersionHistory || '';
    arcaneVersionHumanHistory = history.arcaneVersionHumanHistory || '';

    console.log('Successfully loaded historic values from history.json:');
    console.log(`FLUXOS_VERSION: ${arcaneVersionHistory}`);
    console.log(`FLUXOS_HUMAN_VERSION: ${arcaneVersionHumanHistory}`);
  } catch (error) {
    if (error.code === 'ENOENT') {
      console.warn('History file does not exist. Falling back to empty strings.');
      arcaneVersionHistory = '';
      arcaneVersionHumanHistory = '';
    } else {
      console.error('Error loading historic values:', error.message);
      arcaneVersionHistory = '';
      arcaneVersionHumanHistory = '';
    }
  }
}

async function parseEnvironmentFile(filePath) {
  try {
    const envContent = await fsPromises.readFile(filePath, 'utf-8');
    const variables = {};
    const lines = envContent.split('\n');
    lines.forEach((line) => {
      const match = line.match(/^(\w+)=["']?([^"']+)["']?$/);
      if (match) {
        const [, key, value] = match;
        variables[key] = value;
      }
    });
    return variables;
  } catch (error) {
    console.error(`Error reading or parsing environment file: ${error.message}`);
    return {};
  }
}

async function initializeHistoricValues() {
  const filePath = '/etc/environment';
  try {
    const variables = await parseEnvironmentFile(filePath);

    arcaneVersionHistory = variables.FLUXOS_VERSION || '';
    arcaneVersionHumanHistory = variables.FLUXOS_HUMAN_VERSION || '';

    console.log('Initialized values from /etc/environment:');
    console.log(`FLUXOS_VERSION: ${arcaneVersionHistory}`);
    console.log(`FLUXOS_HUMAN_VERSION: ${arcaneVersionHumanHistory}`);
  } catch (error) {
    console.error(`Failed to initialize historic values: ${error.message}`);
  }
}

async function arcaneUpdateDetection() {
  const filePath = '/etc/environment';
  try {
    const variables = await parseEnvironmentFile(filePath);
    const arcaneVersion = variables.FLUXOS_VERSION || '';
    const arcaneHumanVersion = variables.FLUXOS_HUMAN_VERSION || '';
    if (arcaneVersion && arcaneVersion !== arcaneVersionHistory) {
      console.log('New ArcaneOS version detected:');
      console.log('=================================================================');
      console.log('Local version: ' + arcaneVersionHistory.trim());
      console.log('Remote version: ' + arcaneVersion.trim());
      arcaneVersionHistory = arcaneVersion;
      arcaneVersionHumanHistory = arcaneHumanVersion;
      await saveHistoricValues();
      console.log('=================================================================');
      await discord_hook(
        `ArcaneOS updated!\nVersion: **${arcaneVersion} (${arcaneHumanVersion})**`,
        web_hook_url,
        ping,
        'Update',
        '#1F8B4C',
        'Info',
        'watchdog_update1.png',
        label,
      );
      const emoji_title = '\u{23F0}';
      const emoji_update = '\u{1F504}';
      const info_type = 'New Update ' + emoji_update;
      const field_type = 'Info: ';
      const msg_text = `ArcaneOS updated!\n<b>Version: </b>${arcaneVersion} (${arcaneHumanVersion})`;
      await send_telegram_msg(emoji_title, info_type, field_type, msg_text, label);
    }
  } catch (error) {
    console.error(`Failed to parse environment file: ${error.message}`);
  }
}

async function checkArcane() {
  await loadHistoricValues();
  if (!arcaneVersionHistory) {
    await initializeHistoricValues();
    await saveHistoricValues();
  }
  await arcaneUpdateDetection();
}

function isNumber(n) {
  return !isNaN(parseFloat(n)) && !isNaN(n - 0);
}

// Main entry point
async function main() {
  try {
    // Initialize configuration once at startup
    await initializeConfig();
  } catch (err) {
    console.error('Error during config initialization:', err);
    console.error('Watchdog will continue with default/existing config values');
    // Don't exit - watchdog should keep running even with config errors
  }

  try {
    // Check Arcane version if running on ArcaneOS
    if (isArcane) {
      await checkArcane();
    }
  } catch (err) {
    console.error('Error during checkArcane:', err);
    console.error('Watchdog will continue without Arcane checks');
    // Don't exit - watchdog should keep running
  }

  // fluxnode-watchdog runs on ArcaneOS only in images that install fluxd and fluxbench through
  // apt; the pin is in place before the first update check.
  if (isArcane) ensureImageOnlyPin();

  followHoldFile((hold) => {
    team_hold = hold;
    tellTeamHold().catch((error) => console.error('Telling the team hold failed:', error.message));
  });

  await holdForFluxOs();

  try {
    await checkCloudUI();
  } catch (err) {
    console.error('Error during checkCloudUI:', err);
  }

  startLoops();
}

/**
 * Tells the operator of the Flux team's hold on this node, as last read: when it
 * starts or changes, every day while it stands, and when it ends. Called when the
 * hold file changes, and by each health check for the daily reminder.
 */
async function tellTeamHold() {
  const { alert, text, last } = teamHoldAlert(team_hold_told, team_hold, Date.now());
  team_hold_told = last;
  if (alert === 'held') {
    console.log(text);
    await discord_hook(
      text,
      web_hook_url,
      ping,
      'Alert',
      '#EA1414',
      'Flux team hold',
      'watchdog_error1.png',
      label,
    );
    await send_telegram_msg('\u{1F6A8}', 'Alert \u{1F514}', 'Flux team hold: ', text, label);
  } else if (alert === 'released') {
    console.log(text);
    await discord_hook(
      text,
      web_hook_url,
      ping,
      'Fix Info',
      '#1F8B4C',
      'Flux team hold',
      'watchdog_fixed2.png',
      label,
    );
    await send_telegram_msg('\u{1F4A1}', 'Fixed Info \u{2705}', 'Flux team hold: ', text, label);
  }
}

async function fluxOsVersionUrl() {
  let port = 16127;
  try {
    const { stdout: api_port } = await runShellCommand(
      `grep -w apiport ${fluxOsConfigPath} | grep -o '[[:digit:]]*'`,
      { timeout: 5000 },
    );
    port = Number(api_port.trim()) || port;
  } catch (err) {
    console.error('Could not read the FluxOS api port, assuming 16127:', err);
  }

  return `http://localhost:${port}/flux/version`;
}

/**
 * Whether FluxOS's API answers, with `version` when one is given.
 * @param {string} url
 * @param {string} [version]
 * @returns {Promise<boolean>}
 */
async function fluxOsAnswers(url, version) {
  try {
    const res = await axios.get(url, { timeout: 5000 });
    if (!res.data || res.data.status !== 'success') return false;
    return version === undefined || String(res.data.data).trim() === version;
  } catch {
    return false;
  }
}

// fluxd answers once getblockcount gives a height or its warm-up reply.
async function fluxdAnswers() {
  try {
    return (
      fluxdState(await runShellCommand(`${daemon_cli} getblockcount`, { timeout: 60000 })).state !==
      'dead'
    );
  } catch {
    return false;
  }
}

// fluxbench answers once getstatus gives the status the health check reads.
async function fluxbenchAnswers() {
  try {
    const status = JSON.parse(
      (await runShellCommand(`${benchStatusCli()} getstatus`, { timeout: 60000 })).stdout,
    ).status;
    return typeof status !== 'undefined' && status !== '';
  } catch {
    return false;
  }
}

// An updated FluxOS that has not answered with its version within the hold is rolled back.
async function fluxOsAnswersWith(version) {
  const url = await fluxOsVersionUrl();
  const { answered, waitedMs } = await waitForFluxOs(() => fluxOsAnswers(url, version), {
    maxWaitMs: 10 * 60 * 1000,
  });
  const seconds = Math.round(waitedMs / 1000);
  console.log(
    answered
      ? `FluxOS ${version} answered after ${seconds} s`
      : `FluxOS ${version} has not answered in ${seconds} s`,
  );

  return answered;
}

// FluxOS has to have answered once before it is judged; a FluxOS that never
// answers is still checked after the longest hold.
async function holdForFluxOs() {
  const url = await fluxOsVersionUrl();
  console.log(`Waiting for FluxOS to answer at ${url} before the first check`);
  const { answered, waitedMs } = await waitForFluxOs(() => fluxOsAnswers(url));
  const seconds = Math.round(waitedMs / 1000);
  console.log(
    answered
      ? `FluxOS answered after ${seconds} s`
      : `FluxOS has not answered in ${seconds} s; checking anyway`,
  );
}

// Start the watchdog
main();
