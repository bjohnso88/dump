import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { DAY, freshDb, mockClaude, worker } from './helpers.js';

const { sizeNew, backfill, tick } = worker;
const MIN = 60000;
const NOW = Date.parse('2026-06-10T17:00:00Z'); // Wednesday noon in Chicago
const quick = { due_date: '', due_time: '', size: 'quick' };
let db, env, calls;
before(async () => { db = await freshDb(); env = { ...db.env, ANTHROPIC_API_KEY: 'mock' }; });
after(() => db.close());
const set = (k, v) => env.DB.prepare('INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)').bind(k, v).run();
beforeEach(async () => {
  await db.clear();
  await set('tz', 'America/Chicago');
  await set('backfill', 'done');
  calls = mockClaude(() => quick);
});
const asked = () => calls.map((c) => c.text);

test('sizes open to-dos from 10 minutes to 2 days old, edges included', async () => {
  await db.insert({ id: 'a', text: 'too new', created_at: NOW - 10 * MIN + 1 });
  await db.insert({ id: 'b', text: 'just old enough', created_at: NOW - 10 * MIN });
  await db.insert({ id: 'c', text: 'just young enough', created_at: NOW - 2 * DAY });
  await db.insert({ id: 'd', text: 'too old', created_at: NOW - 2 * DAY - 1 });
  assert.deepEqual(await sizeNew(env, NOW), { sized: 2, failed: 0 });
  assert.deepEqual(asked(), ['just young enough', 'just old enough']);
  assert.equal((await db.row('b')).size, 'quick');
  assert.equal((await db.row('b')).touched_at, NOW - 10 * MIN); // sizing isn't you touching it
});

test('leaves done items, ideas, goals and sized to-dos alone', async () => {
  const created_at = NOW - DAY;
  await db.insert({ id: 'a', text: 'a', created_at, done_at: NOW });
  await db.insert({ id: 'b', text: 'b', created_at, kind: 'idea' });
  await db.insert({ id: 'c', text: 'c', created_at, kind: 'goal' });
  await db.insert({ id: 'd', text: 'd', created_at, size: 'big' });
  await sizeNew(env, NOW);
  assert.deepEqual(asked(), []);
  assert.equal((await db.row('d')).size, 'big');
});

test('at most 3 per run', async () => {
  for (let n = 1; n <= 7; n++) await db.insert({ id: 't' + n, text: 't' + n, created_at: NOW - DAY + n });
  const per = [];
  for (let run = 0; run < 4; run++) { const n = calls.length; await sizeNew(env, NOW + run * 5 * MIN); per.push(calls.length - n); }
  assert.deepEqual(per, [3, 3, 1, 0]);
});

test('tries each one only once, even if it fails, and failures do not block the rest', async () => {
  calls = mockClaude((text) => (text === 'later' ? quick : null));
  for (const n of [1, 2, 3]) await db.insert({ id: 'bad' + n, text: 'bad', created_at: NOW - DAY });
  await db.insert({ id: 'ok', text: 'later', created_at: NOW - DAY + 1 });
  assert.deepEqual(await sizeNew(env, NOW), { sized: 0, failed: 3 });
  assert.deepEqual(await sizeNew(env, NOW + 5 * MIN), { sized: 1, failed: 0 });
  assert.deepEqual(await sizeNew(env, NOW + 10 * MIN), { sized: 0, failed: 0 });
  assert.equal(calls.length, 4);
});

test('a crash in the middle of a try still counts as the try', async () => {
  await db.insert({ id: 'a', text: 'a', created_at: NOW - DAY });
  const broken = { ...env, DB: { prepare: (q) => { if (q.startsWith('UPDATE items')) throw new Error('crash'); return env.DB.prepare(q); } } };
  await assert.rejects(sizeNew(broken, NOW), /crash/);
  await sizeNew(env, NOW + 5 * MIN);
  assert.equal(calls.length, 1);
});

test('one that was finished and reopened is not tried again; old tries are forgotten', async () => {
  calls = mockClaude(() => null);
  await db.insert({ id: 'a', text: 'a', created_at: NOW - DAY });
  await sizeNew(env, NOW);
  await env.DB.prepare("UPDATE items SET done_at = 1 WHERE id = 'a'").run();
  await db.insert({ id: 'b', text: 'b', created_at: NOW - DAY });
  await sizeNew(env, NOW);
  await env.DB.prepare("UPDATE items SET done_at = NULL WHERE id = 'a'").run();
  await sizeNew(env, NOW);
  assert.deepEqual(asked(), ['a', 'b']);
  await db.insert({ id: 'c', text: 'c', created_at: NOW + 2 * DAY });
  await sizeNew(env, NOW + 3 * DAY);
  const { v } = await env.DB.prepare("SELECT v FROM settings WHERE k = 'size_tried'").first();
  assert.deepEqual(Object.keys(JSON.parse(v)), ['c']);
});

test('fills a blank date from the text, relative to the day it was written', async () => {
  calls = mockClaude(() => ({ due_date: '2026-06-11', due_time: '15:00', size: 'medium' }));
  await db.insert({ id: 'a', text: 'call the vet thursday 3pm', created_at: NOW - DAY });
  await sizeNew(env, NOW);
  const r = await db.row('a');
  assert.match(calls[0].prompt, /Tue 2026-06-09 12:00/);
  assert.deepEqual([r.size, r.due, r.due_at, r.reminded_at], ['medium', '2026-06-11T15:00', Date.parse('2026-06-11T20:00:00Z'), null]);
});

test('never overwrites a due date that is set, even in the past', async () => {
  calls = mockClaude(() => ({ due_date: '2026-06-20', due_time: '15:00', size: 'medium' }));
  const due = { due: '2026-06-10T09:00', due_at: Date.parse('2026-06-10T14:00:00Z') };
  await db.insert({ id: 'a', text: 'a', created_at: NOW - DAY, ...due });
  await sizeNew(env, NOW);
  const r = await db.row('a');
  assert.deepEqual([r.size, r.due, r.due_at, r.reminded_at], ['medium', due.due, due.due_at, null]);
});

test('never overwrites a size or date set while Claude was thinking', async () => {
  for (const id of ['a', 'b']) await db.insert({ id, text: id, created_at: NOW - DAY });
  // The edits land between reading the rows and writing the answer.
  const slow = { ...env, DB: { prepare: (q) => env.DB.prepare(q), batch: async (writes) => {
    await env.DB.prepare("UPDATE items SET size = 'big' WHERE id = 'a'").run();
    await env.DB.prepare("UPDATE items SET due = '2026-07-01' WHERE id = 'b'").run();
    return env.DB.batch(writes);
  } } };
  calls = mockClaude(() => ({ due_date: '2026-06-20', due_time: '', size: 'quick' }));
  await sizeNew(slow, NOW);
  assert.deepEqual([(await db.row('a')).size, (await db.row('a')).due], ['big', null]);
  assert.deepEqual([(await db.row('b')).size, (await db.row('b')).due], ['quick', '2026-07-01']);
});

test('a deadline that already passed is filled in but never pings', async () => {
  calls = mockClaude(() => ({ due_date: '2026-06-10', due_time: '09:00', size: 'quick' }));
  await db.insert({ id: 'a', text: 'post the form 9am', created_at: NOW - DAY });
  await sizeNew(env, NOW);
  assert.equal((await db.row('a')).reminded_at, NOW);
  await set('morning_date', '2026-06-10'); // the morning nudge already went out
  assert.equal(await tick(env, NOW), 'nothing');
});

test('off without a Claude key, and nothing is used up', async () => {
  await db.insert({ id: 'a', text: 'a', created_at: NOW - DAY });
  assert.equal(await sizeNew(db.env, NOW), 'off');
  assert.deepEqual(await sizeNew(env, NOW), { sized: 1, failed: 0 });
});

test('the backfill still works: 8 per run, fills blanks, then switches off and hands over', async () => {
  await env.DB.prepare("DELETE FROM settings WHERE k = 'backfill'").run();
  calls = mockClaude((text) => (text === 'nope' ? null : { due_date: '2026-06-01', due_time: '10:00', size: 'medium' }));
  await db.insert({ id: 'nope', text: 'nope', created_at: NOW - DAY });
  await db.insert({ id: 'dated', text: 'dated', created_at: NOW - 20 * DAY, due: '2026-08-01' });
  for (let n = 0; n < 8; n++) await db.insert({ id: 'o' + n, text: 'o' + n, created_at: NOW - 10 * DAY + n });
  assert.equal(await sizeNew(env, NOW), 'off');
  assert.deepEqual(await backfill(env, NOW), { sized: 8, skipped: 0 });
  assert.deepEqual(await backfill(env, NOW), { sized: 1, skipped: 1 });
  assert.equal(await backfill(env, NOW), 'done');
  assert.equal((await db.row('dated')).due, '2026-08-01');
  const o = await db.row('o0');
  assert.deepEqual([o.size, o.due, o.reminded_at], ['medium', '2026-06-01T10:00', NOW]);
  await sizeNew(env, NOW);
  assert.equal(asked().filter((t) => t === 'nope').length, 1); // the backfill's try counts
});

test('the cron runs reminders, the backfill and sizing', async () => {
  await db.insert({ id: 'a', text: 'a', created_at: Date.now() - DAY });
  let done;
  await worker.default.scheduled({}, env, { waitUntil: (p) => { done = p; } });
  await done;
  assert.equal((await db.row('a')).size, 'quick');
});

test('a date you removed does not come back, but the size is still filled', async () => {
  await db.insert({ id: 'a', text: 'call the plumber friday', created_at: NOW - 20 * MIN, touched_at: NOW - 15 * MIN });
  await sizeNew(env, NOW);
  const r = await db.row('a');
  assert.deepEqual([r.size, r.due, r.due_at], ['quick', null, null]);
});
