const fs = require('fs');
const path = require('node:path');
const { execFileSync } = require('child_process');

/**
 * Tells a test when every process a command started is dead. The command opens `file`, a FIFO,
 * for writing before it starts anything (`exec 9>file` in a shell), so all it starts holds it
 * too; the kernel closes it as the last of them exits, and `dead` resolves.
 *
 * @param {string} dir - Where the FIFO is made.
 * @returns {{file: string, dead: Promise<void>}}
 */
function lifeline(dir) {
  const file = path.join(dir, 'lifeline');
  execFileSync('mkfifo', [file]);
  const dead = new Promise((resolve, reject) => {
    fs.createReadStream(file).on('end', resolve).on('error', reject).resume();
  });
  return { file, dead };
}

module.exports = { lifeline };
