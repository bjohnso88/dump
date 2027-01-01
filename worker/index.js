// Dump v2 Worker: serves the app (static assets), a small JSON API on D1, and the reminder cron.
import { smartParse, prioritize, breakDown } from './claude.js';
import { sendToAll } from './push.js';
import { serveStatic } from './static.js';
import { readDeadline } from './dates.js';
import { safeTz, localParts, localToUtc, dueToUtc, DUE_RE } from './time.js';
import { handleOAuth, checkAccess, unauthorized, sameSecret } from './oauth.js';
import { handleMcp } from './mcp.js';

const DAY = 86400000;
const QUIET_START = 22 * 60, QUIET_END = 8 * 60; // 10pm to 8am, local
const DAILY_MAX = 4;
const SIZES = ['quick', 'medium', 'big'];

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

// Constant-time compare (sameSecret), never ===.
const authed = (req, env) => sameSecret((req.headers.get('authorization') || '').replace(/^Bearer /, ''), env.AUTH_TOKEN || '');

// ---------- settings ----------
async function getSettings(env) {
  const { results } = await env.DB.prepare('SELECT k, v FROM settings').all();
  return Object.fromEntries(results.map((r) => [r.k, r.v]));
}
const setSetting = (env, k, v) =>
  env.DB.prepare('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, v).run();

// ---------- items ----------
// 'todo' (daily list), 'idea' (maybe someday), 'goal' (Long term tab: yes, just not soon)
const kindOf = (k) => (k === 'idea' || k === 'goal' ? k : 'todo');
const toItem = (r) => r && ({
  id: r.id, text: r.text, kind: r.kind, createdAt: r.created_at, doneAt: r.done_at,
  due: r.due, size: r.size, touchedAt: r.touched_at, askOpen: !!r.ask_open, steps: parseSteps(r.steps),
  snoozedUntil: r.snoozed_until || null, remindedAt: r.reminded_at,
});
function parseSteps(v) {
  try { const a = JSON.parse(v || 'null'); return Array.isArray(a) && a.length ? a : null; } catch { return null; }
}
// Checklist from the app: [{t, done}], at most 10 steps. Anything else clears it.
function cleanSteps(a) {
  if (!Array.isArray(a)) return null;
  const out = a.slice(0, 10).map((x) => ({ t: String(x?.t || '').trim().slice(0, 120), done: !!x?.done })).filter((x) => x.t);
  return out.length ? JSON.stringify(out) : null;
}
const getRow = (env, id) => env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(id).first();
// Open to-dos that are on the list today (pushed-back ones wait until their day).
const openTodos = async (env, today) =>
  (await env.DB.prepare(`SELECT * FROM items WHERE kind = 'todo' AND done_at IS NULL
     AND (snoozed_until IS NULL OR snoozed_until <= ?) ORDER BY created_at LIMIT 100`).bind(today).all()).results;

// Fallback when Claude is unavailable: due soonest, then oldest.
function plainPick(list) {
  const sorted = [...list].sort((a, b) =>
    (a.due || '9999').localeCompare(b.due || '9999') || a.created_at - b.created_at);
  return {
    top: sorted.slice(0, 3).map((it) => ({ id: it.id, why: it.due ? 'Has a due date' : 'Been waiting a while' })),
    firstStep: 'Open it up and give it two minutes.',
  };
}

async function makePick(env, energy, tz) {
  const L = localParts(Date.now(), tz);
  const list = await openTodos(env, L.date);
  const pick = (await prioritize(env, list, energy, L, tz)) || plainPick(list);
  const out = { ...pick, energy, at: Date.now() };
  await setSetting(env, 'last_pick', JSON.stringify(out));
  return out;
}

// ---------- API ----------
async function route(req, env, url, ctx) {
  const m = req.method;
  const p = url.pathname.replace(/^\/api/, '');
  const body = m === 'GET' || m === 'DELETE' ? {} : await req.json().catch(() => ({}));
  const now = Date.now();
  const s = await getSettings(env);
  const tz = safeTz(s.tz);

  if (m === 'GET' && p === '/state') {
    const qtz = url.searchParams.get('tz');
    if (qtz && safeTz(qtz) === qtz && qtz !== s.tz) await setSetting(env, 'tz', qtz);
    const { results } = await env.DB.prepare(
      'SELECT * FROM items WHERE done_at IS NULL OR done_at > ? ORDER BY created_at').bind(now - 8 * DAY).all();
    return json({
      items: results.map(toItem),
      pick: s.last_pick ? JSON.parse(s.last_pick) : null,
      morning: s.morning || '08:30',
      vapidKey: env.VAPID_PUBLIC_KEY || null,
    });
  }

  if (m === 'POST' && p === '/items') {
    const text = String(body.text || '').trim().slice(0, 500);
    if (!text) return json({ error: 'empty' }, 400);
    const id = String(body.id || crypto.randomUUID());
    const kind = kindOf(body.kind);
    await env.DB.prepare('INSERT OR IGNORE INTO items (id, text, kind, created_at, touched_at) VALUES (?, ?, ?, ?, ?)')
      .bind(id, text, kind, body.createdAt || now, now).run();
    return json(toItem(await getRow(env, id)));
  }

  if (m === 'POST' && p === '/import') {
    const stmts = (body.items || []).slice(0, 2000).filter((i) => i && i.text).map((i) =>
      env.DB.prepare('INSERT OR IGNORE INTO items (id, text, kind, created_at, done_at, touched_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(String(i.id), String(i.text).slice(0, 500), kindOf(i.kind),
          Math.floor(Number(i.id)) || now, i.doneAt || null, now));
    if (stmts.length) await env.DB.batch(stmts);
    return json({ ok: true, count: stmts.length });
  }

  let mm = p.match(/^\/items\/([^/]+)(\/smart|\/steps)?$/);
  if (mm) {
    const id = decodeURIComponent(mm[1]);
    const row = await getRow(env, id);
    if (!row) return json({ error: 'gone' }, 404);

    if (m === 'DELETE' && !mm[2]) {
      await env.DB.prepare('DELETE FROM items WHERE id = ?').bind(id).run();
      return json({ ok: true });
    }

    if (m === 'POST' && mm[2] === '/smart') {
      // Deadline: Claude if it has a key and finds one, else the built-in reader (worker/dates.js).
      const L = localParts(now, tz);
      const got = await smartParse(env, row.text, L, tz);
      const found = got?.due || readDeadline(row.text, L);
      // On add, only fill blanks, never overwrite something set by hand.
      // After you edit the text, a date written in the new text wins.
      const due = body.edit && found ? found : (row.due ?? found ?? null);
      const dueChanged = due !== row.due;
      await env.DB.prepare(`UPDATE items SET due = ?, due_at = ?, size = ?${dueChanged ? ', reminded_at = NULL' : ''} WHERE id = ?`)
        .bind(due, dueToUtc(due, tz), row.size ?? got?.size ?? null, id).run();
      return json(toItem(await getRow(env, id)));
    }

    if (m === 'POST' && mm[2] === '/steps') {
      // Break a task into a checklist of small steps. The task itself stays as the heading.
      const steps = await breakDown(env, row.text);
      if (!steps) return json({ error: 'no steps' }, 502);
      await env.DB.prepare('UPDATE items SET steps = ?, touched_at = ?, ask_open = 0 WHERE id = ?')
        .bind(JSON.stringify(steps.map((t) => ({ t, done: false }))), now, id).run();
      return json(toItem(await getRow(env, id)));
    }

    if (m === 'PATCH' && !mm[2]) {
      // Any edit counts as a touch. Reset's Undo sends touchedAt, askOpen and remindedAt to put them back.
      const sets = ['touched_at = ?', 'ask_open = ?'];
      const vals = [Number(body.touchedAt) || now, body.askOpen ? 1 : 0];
      if ('text' in body && String(body.text).trim()) { sets.push('text = ?'); vals.push(String(body.text).trim().slice(0, 500)); }
      if ('kind' in body) { sets.push('kind = ?'); vals.push(kindOf(body.kind)); }
      if ('doneAt' in body) { sets.push('done_at = ?'); vals.push(body.doneAt ? Number(body.doneAt) : null); }
      if ('size' in body) { sets.push('size = ?'); vals.push(SIZES.includes(body.size) ? body.size : null); }
      if ('steps' in body) { sets.push('steps = ?'); vals.push(cleanSteps(body.steps)); }
      if ('snoozedUntil' in body) {
        sets.push('snoozed_until = ?');
        vals.push(/^\d{4}-\d{2}-\d{2}$/.test(body.snoozedUntil || '') ? body.snoozedUntil : null);
      }
      if ('due' in body) {
        const due = DUE_RE.test(body.due || '') ? body.due : null;
        sets.push('due = ?', 'due_at = ?', 'reminded_at = ?');
        vals.push(due, dueToUtc(due, tz), Number(body.remindedAt) || null);
      }
      await env.DB.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, id).run();
      return json(toItem(await getRow(env, id)));
    }
  }

  if (m === 'POST' && p === '/prioritize') {
    const energy = ['low', 'med', 'high'].includes(body.energy) ? body.energy : 'med';
    return json(await makePick(env, energy, tz));
  }

  // Top picks chosen elsewhere (the Claude connector's set_today_plan). Ids must be open to-dos.
  if (m === 'POST' && p === '/pick/set') {
    const top = [];
    for (const t of (body.top || []).slice(0, 3)) {
      const row = await getRow(env, String(t?.id || ''));
      if (row && row.kind === 'todo' && !row.done_at) top.push({ id: row.id, why: String(t.why || '').slice(0, 80) });
    }
    if (!top.length) return json({ error: 'no open to-dos' }, 400);
    const energy = ['low', 'med', 'high'].includes(body.energy) ? body.energy : 'med';
    const out = { top, firstStep: String(body.firstStep || '').slice(0, 100), energy, at: now };
    await setSetting(env, 'last_pick', JSON.stringify(out));
    return json(out);
  }

  if (m === 'POST' && p === '/pick/clear') {
    await env.DB.prepare("DELETE FROM settings WHERE k = 'last_pick'").run();
    return json({ ok: true });
  }

  if (m === 'POST' && p === '/settings') {
    if (/^\d{2}:\d{2}$/.test(body.morning || '')) {
      await setSetting(env, 'morning', body.morning);
      return json({ ok: true, morning: body.morning });
    }
    return json({ error: 'bad time' }, 400);
  }

  if (m === 'POST' && p === '/push/subscribe') {
    if (!body.endpoint || !body.keys?.p256dh || !body.keys?.auth) return json({ error: 'bad sub' }, 400);
    await env.DB.prepare('INSERT INTO subs (endpoint, json, created_at) VALUES (?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET json = excluded.json')
      .bind(body.endpoint, JSON.stringify({ endpoint: body.endpoint, keys: body.keys }), now).run();
    if (body.hello) ctx.waitUntil(sendToAll(env, { title: 'Dump', body: 'Reminders are on.', tag: 'hello' }));
    return json({ ok: true });
  }

  // Send a notification right now (no quiet hours, not counted toward the daily 4) and report
  // what each push service answered, so "I'm not getting notifications" can be told apart from
  // "Apple refused them".
  if (m === 'POST' && p === '/push/test') {
    const msg = { title: 'Dump test', body: 'If you see this, reminders work.', tag: 'test-' + now };
    if (body.delay) {
      // Sent 10 seconds later so you can leave the app or lock the phone first: iPhones often
      // show no banner for the app that's open. The result goes to the logs ("push result").
      const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM subs').first();
      ctx.waitUntil(new Promise((r) => setTimeout(r, 10000)).then(() => sendToAll(env, msg)));
      return json({ devices: n, delayed: true });
    }
    const results = await sendToAll(env, msg);
    return json({ devices: results.length, results });
  }

  return json({ error: 'not found' }, 404);
}

// ---------- Cron: at most one notification per run ----------
async function nextMessage(env, s, tz, L, now) {
  // 1. A task's due time
  const due = await env.DB.prepare(
    `SELECT * FROM items WHERE kind = 'todo' AND done_at IS NULL AND due_at IS NOT NULL AND reminded_at IS NULL
     AND due_at <= ? AND due_at > ? ORDER BY due_at LIMIT 1`).bind(now, now - 12 * 3600000).first();
  if (due) {
    await env.DB.prepare('UPDATE items SET reminded_at = ? WHERE id = ?').bind(now, due.id).run();
    return { title: 'Now-ish', body: due.text, tag: `due-${due.id}` };
  }

  // 2. Morning nudge (within 3 hours of the time you set)
  const [mh, mmin] = (s.morning || '08:30').split(':').map(Number);
  const mAt = mh * 60 + mmin;
  if (s.morning_date !== L.date && L.minutes >= mAt) {
    await setSetting(env, 'morning_date', L.date);
    if (L.minutes < mAt + 180) {
      const pick = await makePick(env, 'med', tz);
      if (pick.top.length) {
        const { results } = await env.DB.prepare(
          `SELECT id, text FROM items WHERE id IN (${pick.top.map(() => '?').join(',')})`).bind(...pick.top.map((t) => t.id)).all();
        const byId = Object.fromEntries(results.map((r) => [r.id, r.text]));
        const names = pick.top.map((t) => byId[t.id]).filter(Boolean);
        return { title: 'Good morning', body: `Your top 3 today: ${names.join(' · ')}`, tag: 'morning' };
      }
    }
  }

  // 3. One gentle "still want this?" per day, once per task ever
  if (s.stale_date !== L.date) {
    const old = await env.DB.prepare(
      `SELECT * FROM items WHERE kind = 'todo' AND done_at IS NULL AND asked_at IS NULL AND touched_at <= ?
       AND (snoozed_until IS NULL OR snoozed_until <= ?) ORDER BY touched_at LIMIT 1`).bind(now - 5 * DAY, L.date).first();
    if (old) {
      await env.DB.prepare('UPDATE items SET asked_at = ?, ask_open = 1 WHERE id = ?').bind(now, old.id).run();
      await setSetting(env, 'stale_date', L.date);
      return { title: 'Still want this?', body: `${old.text}: do it, break it down, or drop it.`, tag: `stale-${old.id}` };
    }
  }
  return null;
}

export async function tick(env, now = Date.now()) {
  const s = await getSettings(env);
  const tz = safeTz(s.tz);
  const L = localParts(now, tz);
  if (L.minutes >= QUIET_START || L.minutes < QUIET_END) return 'quiet';
  const dayStart = localToUtc(L.date, '00:00', tz);
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM sent WHERE at >= ?').bind(dayStart).first();
  if (n >= DAILY_MAX) return 'cap';
  const msg = await nextMessage(env, s, tz, L, now);
  if (!msg) return 'nothing';
  await env.DB.prepare('INSERT INTO sent (at, title, body) VALUES (?, ?, ?)').bind(now, msg.title, msg.body).run();
  await sendToAll(env, msg);
  return msg;
}

// Size one to-do with Claude, and fill in a date if its text names one. Dates are read relative to
// when it was written, not today. Only fills blanks, checked again at write time because you may
// have edited it while Claude was thinking. A to-do edited since it was added gets no date: you may
// have removed it on purpose. Returns false when Claude couldn't size it.
async function sizeRow(env, row, tz, now) {
  const L = localParts(row.created_at, tz);
  const got = await smartParse(env, row.text, L, tz);
  if (!got?.size) return false;
  const due = got.due ?? readDeadline(row.text, L);
  const dueAt = dueToUtc(due, tz);
  // A deadline that already passed gets no "Now-ish" ping.
  const past = dueAt != null && dueAt < now;
  await env.DB.batch([
    // The minute covers a server stamp slightly later than the phone's.
    env.DB.prepare(`UPDATE items SET due = ?, due_at = ?, reminded_at = ?
      WHERE id = ? AND size IS NULL AND due IS NULL AND touched_at <= created_at + 60000`).bind(due, dueAt, past ? now : null, row.id),
    env.DB.prepare('UPDATE items SET size = ? WHERE id = ? AND size IS NULL').bind(got.size, row.id),
  ]);
  return true;
}

// One-time catch-up: give older to-dos (added before the Claude key existed) a size, and a
// date if their text names one. Runs a few per cron tick, sends nothing, and switches itself off when nothing is left.
export async function backfill(env, now = Date.now()) {
  const s = await getSettings(env);
  if (s.backfill === 'done' || !env.ANTHROPIC_API_KEY) return 'off';
  const tz = safeTz(s.tz);
  const skip = JSON.parse(s.backfill_skip || '[]');
  const { results } = await env.DB.prepare(
    `SELECT * FROM items WHERE kind = 'todo' AND done_at IS NULL AND size IS NULL AND created_at < ?
     ORDER BY created_at LIMIT 50`).bind(now - 10 * 60000).all();
  const batch = results.filter((r) => !skip.includes(r.id)).slice(0, 8);
  if (!batch.length) {
    await setSetting(env, 'backfill', 'done');
    return 'done';
  }
  let sized = 0;
  for (const row of batch) {
    if (await sizeRow(env, row, tz, now)) sized++;
    else skip.push(row.id); // don't retry this one forever
  }
  await setSetting(env, 'backfill_skip', JSON.stringify(skip));
  return { sized, skipped: batch.length - sized };
}

// To-dos that arrive without smart add (the dashboard writes straight to D1) get a size here.
// Up to 3 per run, 10 minutes to 2 days old, one try each. Waits until the backfill above is done,
// because that covers the same to-dos while it is still running.
export async function sizeNew(env, now = Date.now()) {
  const s = await getSettings(env);
  if (s.backfill !== 'done' || !env.ANTHROPIC_API_KEY) return 'off';
  const tz = safeTz(s.tz);
  const from = now - 2 * DAY;
  const skip = JSON.parse(s.backfill_skip || '[]');
  // { id: created_at } of everything tried. Once too old to be picked again, it can be forgotten.
  const tried = Object.fromEntries(Object.entries(JSON.parse(s.size_tried || '{}')).filter(([, at]) => at >= from));
  const { results } = await env.DB.prepare(
    `SELECT * FROM items WHERE kind = 'todo' AND done_at IS NULL AND size IS NULL
     AND created_at >= ? AND created_at <= ? ORDER BY created_at`).bind(from, now - 10 * 60000).all();
  const batch = results.filter((r) => !(r.id in tried) && !skip.includes(r.id)).slice(0, 3);
  let sized = 0;
  for (const row of batch) {
    tried[row.id] = row.created_at;
    await setSetting(env, 'size_tried', JSON.stringify(tried)); // before the call, so a crash still counts as the one try
    if (await sizeRow(env, row, tz, now)) sized++;
  }
  return { sized, failed: batch.length - sized };
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      // The Claude connector: OAuth login pages and the MCP endpoint (worker/oauth.js, worker/mcp.js).
      const oauth = await handleOAuth(req, env, url);
      if (oauth) return oauth;
      if (url.pathname === '/mcp') {
        if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
          'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id' } });
        if (!(await checkAccess(req, env))) return unauthorized(url);
        const tz = safeTz((await getSettings(env)).tz) || 'UTC';
        // Tools call the same routes the app uses, already authorized.
        const api = async (method, path, body) => {
          const r = await route(new Request(`${url.origin}/api${path}`, {
            method, headers: { 'content-type': 'application/json' },
            body: body && method !== 'GET' && method !== 'DELETE' ? JSON.stringify(body) : undefined,
          }), env, new URL(`${url.origin}/api${path}`), ctx);
          return { status: r.status, data: await r.json().catch(() => null) };
        };
        return await handleMcp(req, { api, tz });
      }
    } catch (e) {
      console.log('connector error', e.stack);
      return json({ error: 'server' }, 500);
    }
    if (!url.pathname.startsWith('/api/')) return serveStatic(url);
    if (!authed(req, env)) return json({ error: 'bad key' }, 401);
    try {
      return await route(req, env, url, ctx);
    } catch (e) {
      console.log('api error', e.stack);
      return json({ error: 'server' }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      console.log('tick', JSON.stringify(await tick(env)));
      console.log('backfill', JSON.stringify(await backfill(env)));
      console.log('size', JSON.stringify(await sizeNew(env)));
    })());
  },
};
