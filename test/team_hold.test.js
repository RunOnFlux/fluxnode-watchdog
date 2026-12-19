const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { REMINDER_MS, followHoldFile, readHoldFile, teamHoldAlert } = require('../team_hold');

const CONTACT = 'https://discord.gg/runonflux';
const NONE = { key: null, alertedAt: null };
const HELD_TEXT =
  'held by the Flux team: Loses packets. It takes no new apps and is handing its apps back to the network. ' +
  `If it is not put right, the Flux team will take it out of service. Contact the team: ${CONTACT}`;

function hold(groups, outOfService = false) {
  return {
    held: groups.length > 0,
    since: groups.length ? '2026-12-19T10:00:00.000Z' : null,
    outOfService,
    groups: groups.map(([group, message, contact = CONTACT]) => ({
      group,
      message,
      contact,
      untilHeight: 2310000,
      outOfService,
    })),
  };
}

test('a node not held is told nothing', () => {
  assert.strictEqual(teamHoldAlert(NONE, hold([]), 0).alert, null);
});

test('a hold is told when it starts, with its warning, message and contact', () => {
  const r = teamHoldAlert(NONE, hold([['line', 'Loses packets.']]), 1000);
  assert.strictEqual(r.alert, 'held');
  assert.strictEqual(r.text, `Your Flux node is ${HELD_TEXT}`);
  assert.strictEqual(r.last.alertedAt, 1000);
});

test('the same hold is not told again, a changed message is', () => {
  const first = teamHoldAlert(NONE, hold([['line', 'Loses packets.']]), 0);
  assert.strictEqual(
    teamHoldAlert(first.last, hold([['line', 'Loses packets.']]), 600000).alert,
    null,
  );
  const changed = teamHoldAlert(first.last, hold([['line', 'Loses most packets.']]), 1200000);
  assert.strictEqual(changed.alert, 'held');
  assert.match(changed.text, /^Your Flux node is held by the Flux team: Loses most packets\./);
});

test('a hold that takes the node out of service is told at once', () => {
  const first = teamHoldAlert(NONE, hold([['line', 'Loses packets.']]), 0);
  const out = teamHoldAlert(first.last, hold([['line', 'Loses packets.']], true), 60000);
  assert.strictEqual(out.alert, 'held');
  assert.strictEqual(
    out.text,
    `Your Flux node is held out of service by the Flux team: Loses packets. Contact the team: ${CONTACT}`,
  );
});

test('a hold that stands is told again every day', () => {
  const first = teamHoldAlert(NONE, hold([['line', 'Loses packets.']]), 0);
  assert.strictEqual(
    teamHoldAlert(first.last, hold([['line', 'Loses packets.']]), REMINDER_MS - 1).alert,
    null,
  );
  const reminder = teamHoldAlert(first.last, hold([['line', 'Loses packets.']]), REMINDER_MS);
  assert.strictEqual(reminder.alert, 'held');
  assert.strictEqual(reminder.text, `Your Flux node is still ${HELD_TEXT}`);
  assert.strictEqual(
    teamHoldAlert(reminder.last, hold([['line', 'Loses packets.']]), REMINDER_MS + 60000).alert,
    null,
  );
});

test('a hold that ends is told once, and no reading decides nothing', () => {
  const first = teamHoldAlert(NONE, hold([['line', 'Loses packets.']]), 0);
  const unread = teamHoldAlert(first.last, null, REMINDER_MS);
  assert.strictEqual(unread.alert, null);
  assert.deepStrictEqual(unread.last, first.last);
  const released = teamHoldAlert(unread.last, hold([]), REMINDER_MS);
  assert.strictEqual(released.alert, 'released');
  assert.deepStrictEqual(released.last, NONE);
  assert.strictEqual(teamHoldAlert(released.last, hold([]), REMINDER_MS + 1).alert, null);
});

test('each contact is named once', () => {
  const two = hold([
    ['a', 'One.'],
    ['b', 'Two.', 'https://t.me/flux'],
    ['c', 'Three.'],
  ]);
  assert.match(
    teamHoldAlert(NONE, two, 0).text,
    /One\. Two\. Three\. .* Contact the team: https:\/\/discord\.gg\/runonflux, https:\/\/t\.me\/flux$/,
  );
});

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'team-hold-'));
}

test('no file is a node not held, and a malformed file is no reading', () => {
  const dir = tmp();
  const file = path.join(dir, 'teamhold.json');
  assert.deepStrictEqual(readHoldFile(file), { held: false, outOfService: false, groups: [] });
  assert.deepStrictEqual(readHoldFile(path.join(dir, 'missing', 'teamhold.json')).held, false);
  fs.writeFileSync(file, '{"held":');
  assert.strictEqual(readHoldFile(file), null);
  fs.writeFileSync(file, JSON.stringify(hold([['line', 'Loses packets.']])));
  assert.strictEqual(readHoldFile(file).held, true);
});

test('the file is followed: written in a directory made later, changed and removed', async () => {
  const parent = tmp();
  const dir = path.join(parent, 'fluxos');
  const file = path.join(dir, 'teamhold.json');
  const seen = [];
  let wake = () => {};
  const stop = followHoldFile(
    (h) => {
      seen.push(h);
      wake();
    },
    { file },
  );
  const until = (predicate) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out: ${JSON.stringify(seen)}`)), 5000);
      const check = () => {
        if (predicate(seen.at(-1))) {
          clearTimeout(timer);
          resolve();
        }
      };
      wake = check;
      check();
    });
  try {
    await until((h) => h && h.held === false);
    fs.mkdirSync(dir);
    const write = (h) => {
      const tmpFile = path.join(dir, '.teamhold.json.1.tmp');
      fs.writeFileSync(tmpFile, JSON.stringify(h));
      fs.renameSync(tmpFile, file);
    };
    write(hold([['line', 'Loses packets.']]));
    await until((h) => h && h.held === true && h.outOfService === false);
    write(hold([['line', 'Loses packets.']], true));
    await until((h) => h && h.outOfService === true);
    fs.rmSync(file);
    await until((h) => h && h.held === false);
  } finally {
    stop();
  }
});
