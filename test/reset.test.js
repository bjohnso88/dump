import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { DAY, freshDb, mockClaude, openApp } from './helpers.js';

const TZ = process.env.TZ;
const NOW = Date.parse('2026-06-10T17:00:00Z'); // a Wednesday
const OLD = NOW - 30 * DAY;
let db;
before(async () => { db = await freshDb(); mockClaude(() => null); });
after(() => db.close());
beforeEach(async () => { await db.clear(); at(NOW, 'America/Chicago'); });
afterEach(() => { mock.timers.reset(); if (TZ === undefined) delete process.env.TZ; else process.env.TZ = TZ; });

function at(now, tz) {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: Number(now) });
  process.env.TZ = tz;
}

test('stale starts at exactly 14 days, for both created and touched', async () => {
  const edge = NOW - 14 * DAY;
  await db.insert({ id: 'edge', text: 'exactly 14 days', created_at: edge });
  await db.insert({ id: 'young', text: '1 ms short', created_at: edge + 1 });
  await db.insert({ id: 'touched', text: 'old but touched', created_at: OLD, touched_at: edge + 1 });
  const app = await openApp(db.env);
  assert.deepEqual([...app.run('staleTodos().map((i) => i.id)')], ['edge']);
});

test('done, ideas, goals and to-dos snoozed past today are not stale; snoozed until today is', async () => {
  await db.insert({ id: 'done', text: 'a', created_at: OLD, done_at: NOW - DAY });
  await db.insert({ id: 'idea', text: 'b', created_at: OLD, kind: 'idea' });
  await db.insert({ id: 'goal', text: 'c', created_at: OLD, kind: 'goal' });
  await db.insert({ id: 'later', text: 'd', created_at: OLD, snoozed_until: '2026-06-11' });
  let app = await openApp(db.env);
  assert.equal(app.has('Reset'), false);
  await db.insert({ id: 'today', text: 'e', created_at: OLD, snoozed_until: '2026-06-10' });
  app = await openApp(db.env);
  assert.equal(app.has('Reset'), true);
  assert.deepEqual([...app.run('staleTodos().map((i) => i.id)')], ['today']);
});

test('"past today" follows the local day, not UTC', async () => {
  await db.insert({ id: 'x', text: 'water plants', created_at: OLD, snoozed_until: '2026-06-11' });
  at(Date.parse('2026-06-11T03:00:00Z'), 'America/Chicago'); // still June 10 there
  assert.equal((await openApp(db.env)).has('Reset'), false);
  at(Date.parse('2026-06-11T03:00:00Z'), 'Pacific/Auckland'); // already June 11 there
  assert.equal((await openApp(db.env)).has('Reset'), true);
});

test('the coming Sunday and 28 days out, in local time', async () => {
  const cases = [
    ['2026-06-10T17:00:00Z', 'America/Chicago', '2026-06-14', '2026-07-08'], // Wednesday
    ['2026-06-13T17:00:00Z', 'America/Chicago', '2026-06-14', '2026-07-11'], // Saturday
    ['2026-06-14T17:00:00Z', 'America/Chicago', '2026-06-14', '2026-07-12'], // Sunday = today
    ['2026-06-15T04:30:00Z', 'America/Chicago', '2026-06-14', '2026-07-12'], // 11:30pm Sunday, Monday in UTC
    ['2026-06-15T05:30:00Z', 'America/Chicago', '2026-06-21', '2026-07-13'], // 12:30am Monday
    ['2026-06-13T13:00:00Z', 'Pacific/Auckland', '2026-06-14', '2026-07-12'], // 1am Sunday, Saturday in UTC
    ['2026-03-07T18:00:00Z', 'America/Chicago', '2026-03-08', '2026-04-04'], // clocks change that Sunday
    ['2026-10-31T17:00:00Z', 'America/Chicago', '2026-11-01', '2026-11-28'],
    ['2026-12-30T18:00:00Z', 'America/Chicago', '2027-01-03', '2027-01-27'], // over new year
  ];
  for (const [now, tz, sunday, month] of cases) {
    at(Date.parse(now), tz);
    const app = await openApp(db.env);
    assert.deepEqual([app.run('comingSunday()'), app.run('inDays(28)')], [sunday, month], `${now} ${tz}`);
  }
});

test('at most 5, oldest first, one per screen, then a plain ending', async () => {
  for (const n of [4, 2, 7, 1, 6, 3, 5]) await db.insert({ id: 't' + n, text: 'task ' + n, created_at: OLD + n * 1000 });
  const app = await openApp(db.env);
  await app.tap('Reset');
  for (let n = 1; n <= 5; n++) {
    assert.match(app.view(), new RegExp(`^${n} of 5 task ${n} `));
    assert.equal(app.focused(), 'task ' + n);
    await app.tap(['Do it this week', 'Next month'][n % 2]);
  }
  assert.equal(app.card(), "Done. That's enough for today.");
  assert.equal(app.has('Do it this week'), false);
  await app.tap('Back to the list');
  assert.equal(app.has('Reset'), true); // two are still old
});

// A row with every field set, so an Undo that forgets one fails.
const full = {
  id: 'full', text: 'sort the garage', created_at: OLD, touched_at: OLD + DAY, due: '2026-06-10T09:00',
  due_at: Date.parse('2026-06-10T14:00:00Z'), size: 'big', reminded_at: NOW - 3600000, asked_at: OLD + 6 * DAY, ask_open: 1,
  steps: JSON.stringify([{ t: 'Open the door', done: true }, { t: 'Fill one bag', done: false }]), snoozed_until: '2026-06-01',
};

test('Do it this week: due Sunday, and Undo restores the whole row', async () => {
  await db.insert(full);
  const app = await openApp(db.env);
  const was = await db.row('full');
  await app.tap('Reset');
  await app.tap('Do it this week');
  const now = await db.row('full');
  assert.deepEqual([now.due, now.due_at, now.size, now.steps], ['2026-06-14', null, full.size, full.steps]);
  assert.equal(app.run('staleTodos().length'), 0);
  await app.undo();
  assert.deepEqual(await db.row('full'), was);
  assert.equal(app.card(), 'sort the garage'); // back on its card
  assert.match(app.view(), /^1 of 1/);
});

test('Next month: hidden 28 days, deadline moves along, and Undo restores the whole row', async () => {
  await db.insert(full);
  const app = await openApp(db.env);
  const was = await db.row('full');
  await app.tap('Reset');
  await app.tap('Next month');
  const now = await db.row('full');
  assert.deepEqual([now.snoozed_until, now.due], ['2026-07-08', '2026-07-08T09:00']);
  await app.undo();
  assert.deepEqual(await db.row('full'), was);
  assert.equal(app.card(), 'sort the garage');
});

test('Next month: no deadline stays no deadline, a later one stays put', async () => {
  await db.insert({ id: 'none', text: 'a', created_at: OLD });
  await db.insert({ id: 'far', text: 'b', created_at: OLD + 1, due: '2026-09-01' });
  const app = await openApp(db.env);
  await app.tap('Reset');
  await app.tap('Next month');
  await app.tap('Next month');
  assert.equal((await db.row('none')).due, null);
  assert.equal((await db.row('far')).due, '2026-09-01');
});

test('Drop it: Undo restores the whole row; without Undo it is deleted', async () => {
  await db.insert(full);
  const app = await openApp(db.env);
  const was = await db.row('full');
  await app.tap('Reset');
  await app.tap('Drop it');
  assert.equal(app.card(), "Done. That's enough for today.");
  await app.undo();
  assert.equal(app.card(), 'sort the garage');
  await app.wait();
  assert.deepEqual(await db.row('full'), was);
  assert.deepEqual({ ...app.run("find('full')").steps[0] }, { t: 'Open the door', done: true });

  await app.tap('Drop it');
  await app.wait();
  assert.equal(await db.row('full'), null);
});

test('a double tap decides one to-do, not two', async () => {
  for (const n of [1, 2]) await db.insert({ id: 't' + n, text: 'task ' + n, created_at: OLD + n });
  const app = await openApp(db.env);
  await app.tap('Reset');
  await app.tap('Drop it');
  await app.tap('Drop it', '#view', 200);
  assert.equal(app.card(), 'task 2');
  await app.undo();
  assert.equal(app.card(), 'task 1');
});

test('leaving halfway keeps the choices made and changes nothing else', async () => {
  for (const n of [1, 2, 3]) await db.insert({ id: 't' + n, text: 'task ' + n, created_at: OLD + n });
  const app = await openApp(db.env);
  const third = await db.row('t3');
  await app.tap('Reset');
  await app.tap('Do it this week');
  await app.tap('Drop it');
  app.run("setView('ideas')");
  app.events.pagehide(); // closing the app sends the waiting delete
  await app.wait();
  assert.equal((await db.row('t1')).due, '2026-06-14');
  assert.equal(await db.row('t2'), null);
  assert.deepEqual(await db.row('t3'), third);
  app.run("setView('todo')");
  await app.tap('Reset');
  assert.match(app.view(), /^1 of 1 task 3/);
});

test('Undo after leaving Reset restores the to-do without pulling you back in', async () => {
  await db.insert({ id: 'a', text: 'task a', created_at: OLD });
  const app = await openApp(db.env);
  const was = await db.row('a');
  await app.tap('Reset');
  await app.tap('Do it this week');
  app.run("setView('todo')");
  await app.undo();
  assert.deepEqual(await db.row('a'), was);
  assert.equal(app.card(), undefined);
  assert.equal(app.has('Reset'), true);
});

test('offline: says it could not save, keeps Undo, and carries on', async () => {
  await db.insert({ id: 'a', text: 'task a', created_at: OLD });
  await db.insert({ id: 'b', text: 'task b', created_at: OLD + 1 });
  const app = await openApp(db.env);
  const was = await db.row('a');
  await app.tap('Reset');
  app.net.offline = true;
  await app.tap('Do it this week');
  assert.match(app.toast(), /Couldn't save\. Check your signal\.Undo/);
  assert.equal(app.card(), 'task b');
  await app.undo();
  assert.equal(app.card(), 'task a');
  assert.equal(app.run("find('a')").due, null);
  assert.deepEqual(await db.row('a'), was);
});

test('a to-do finished on another device is skipped', async () => {
  await db.insert({ id: 'a', text: 'task a', created_at: OLD });
  await db.insert({ id: 'b', text: 'task b', created_at: OLD + 1 });
  const app = await openApp(db.env);
  await app.tap('Reset');
  await db.env.DB.prepare("UPDATE items SET done_at = ? WHERE id = 'a'").bind(NOW).run();
  await app.run('load()');
  assert.equal(app.card(), 'task b');
});

test('a list refresh that was already on its way does not undo a choice', async () => {
  await db.insert({ id: 'a', text: 'fix the gate', created_at: OLD });
  const app = await openApp(db.env);
  await app.tap('Reset');
  // The server reads the list before the tap, but its answer arrives after the save.
  let arrive;
  const late = new Promise((r) => { arrive = r; });
  let read;
  const wasRead = new Promise((r) => { read = r; });
  app.net.onReply = async (path) => { if (path.startsWith('/api/state')) { read(); await late; } };
  const loading = app.run('load()');
  await wasRead;
  await app.tap('Next month');
  arrive();
  await loading;
  assert.equal(app.run("find('a').snoozedUntil"), (await db.row('a')).snoozed_until);
  assert.equal(app.run('staleTodos().length'), 0);
});
