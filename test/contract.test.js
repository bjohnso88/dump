// A separate dashboard reads and writes the items table directly in D1, using these columns.
// If this fails, the dashboard is about to break: change it together with the migration.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers.js';

const COLUMNS = ['id', 'text', 'kind', 'created_at', 'done_at', 'due', 'due_at', 'size', 'touched_at', 'ask_open', 'snoozed_until'];
let db;
before(async () => { db = await freshDb(); });
after(() => db.close());

const read = () => db.env.DB.prepare(`SELECT ${COLUMNS.join(', ')} FROM items WHERE id = 'dash-1'`).first();
const exec = (sql, ...v) => db.env.DB.prepare(sql).bind(...v).run();

test('the dashboard can insert a to-do, mark it done, undo that and delete it', async () => {
  const now = Date.now();
  const row = {
    id: 'dash-1', text: 'buy stamps', kind: 'todo', created_at: now, done_at: null, due: '2026-06-12T15:00',
    due_at: Date.parse('2026-06-12T20:00:00Z'), size: null, touched_at: now, ask_open: 0, snoozed_until: null,
  };
  await exec(`INSERT INTO items (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`, ...Object.values(row));
  assert.deepEqual(await read(), row);

  await exec("UPDATE items SET done_at = ?, touched_at = ?, ask_open = 0 WHERE id = 'dash-1'", now + 1, now + 1);
  assert.deepEqual(await read(), { ...row, done_at: now + 1, touched_at: now + 1 });

  await exec("UPDATE items SET done_at = NULL, touched_at = ? WHERE id = 'dash-1'", now);
  assert.deepEqual(await read(), row);

  await exec("DELETE FROM items WHERE id = 'dash-1'");
  assert.equal(await read(), null);
});

test('id, text, created_at and touched_at are enough; the rest have defaults', async () => {
  await exec("INSERT INTO items (id, text, created_at, touched_at) VALUES ('dash-1', 'buy stamps', 1, 1)");
  assert.deepEqual(await read(), {
    id: 'dash-1', text: 'buy stamps', kind: 'todo', created_at: 1, done_at: null, due: null, due_at: null,
    size: null, touched_at: 1, ask_open: 0, snoozed_until: null,
  });
});
