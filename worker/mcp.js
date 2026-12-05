// The Claude connector: a remote MCP server (Streamable HTTP, stateless, JSON replies) on /mcp.
// Claude does the thinking ("what should I do today?", "plan my afternoon"); these tools only read
// and change the list. Every change goes through the same /api routes the app uses (`api` below),
// so the app's rules (smart dates, idempotent adds, reminder resets) hold here too.
import { localParts } from './time.js';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DAY = 86400000;

const INSTRUCTIONS = `Dump is Bix's personal to-do app: one calm list, built for someone with ADHD.
Kinds: "todo" (the daily list), "idea" (maybe someday, no pressure), "goal" (long term: real, just not now).
Start with get_list: it gives the local date and time and every open item.
When asked to plan, organize or schedule the day: weigh due dates, how long things have sat, size and the person's energy; pick a few things, not everything; suggest a tiny first step. If a calendar connector is available, read today's events and fit tasks around them.
Ask before changing, dropping or deleting anything the person didn't mention. Adding things they asked for needs no extra check.
Giving a to-do a due time ("2026-12-05T14:00") makes Dump send a push reminder at that time (quiet 10pm-8am, at most 4 a day), so a time is how to schedule something.
set_today_plan puts your top picks on the app's Today view.
Keep replies short and kind. No guilt about old tasks: offer to push back, shrink (break into steps) or drop.`;

const kindProp = { type: 'string', enum: ['todo', 'idea', 'goal'] };
const sizeProp = { type: 'string', enum: ['quick', 'medium', 'big'], description: 'quick: under 15 min, medium: under 2 hours, big: more' };
const dueProp = {
  type: ['string', 'null'],
  description: 'Local date "YYYY-MM-DD" or date and time "YYYY-MM-DDTHH:MM" (24h). A time also schedules a push reminder. null clears it.',
};
const stepsProp = {
  type: 'array', maxItems: 10,
  description: 'Checklist under the task, in order. Each step at most 8 words, starts with a verb. Replaces any existing steps; [] clears.',
  items: { anyOf: [{ type: 'string' }, { type: 'object', properties: { t: { type: 'string' }, done: { type: 'boolean' } }, required: ['t'] }] },
};

const TOOLS = [
  {
    name: 'get_list',
    title: 'Get my Dump list',
    description: 'The current local date/time and the open items in Dump (to-dos by default), with due dates, sizes, steps, age, and whether they are pushed back. Optionally ideas, long-term goals, and things finished in the last 7 days. Call this first.',
    inputSchema: {
      type: 'object',
      properties: {
        kinds: { type: 'array', items: kindProp, description: 'Which lists to include. Default ["todo"].' },
        include_done: { type: 'boolean', description: 'Also include items finished in the last 7 days. Default false.' },
        search: { type: 'string', description: 'Only items whose text contains this (case-insensitive).' },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'add_items',
    title: 'Add to Dump',
    description: 'Add one or more items. Dump reads a deadline from the text itself ("call dentist tomorrow 3pm") and sizes to-dos, unless you pass due/size.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array', minItems: 1, maxItems: 25,
          items: {
            type: 'object',
            properties: { text: { type: 'string', description: 'Short, in the person\'s own words.' }, kind: kindProp, due: dueProp, size: sizeProp, steps: stepsProp },
            required: ['text'],
          },
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'update_item',
    title: 'Change a Dump item',
    description: 'Change an item: text, due date/time, size, kind, steps, or push it back to a later day. Only the fields you pass change.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        text: { type: 'string' },
        due: dueProp,
        size: sizeProp,
        kind: kindProp,
        steps: stepsProp,
        pushed_back_until: { type: ['string', 'null'], description: 'Hide this to-do until local day "YYYY-MM-DD"; null brings it back now.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'complete_item',
    title: 'Mark done',
    description: 'Mark an item done (or not done again with done: false).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, done: { type: 'boolean', description: 'Default true.' } }, required: ['id'] },
  },
  {
    name: 'delete_item',
    title: 'Delete from Dump',
    description: 'Delete an item for good. Ask the person first unless they asked for this item to go.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    annotations: { destructiveHint: true },
  },
  {
    name: 'set_today_plan',
    title: 'Set today\'s top picks',
    description: 'Show up to 3 to-dos as today\'s top picks in the Dump app (the same view as its Prioritize button), best first, each with a short why, plus one tiny first step for #1. Replaces any earlier pick for today.',
    inputSchema: {
      type: 'object',
      properties: {
        top: {
          type: 'array', minItems: 1, maxItems: 3,
          items: { type: 'object', properties: { id: { type: 'string' }, why: { type: 'string', description: 'At most 8 words.' } }, required: ['id', 'why'] },
        },
        first_step: { type: 'string', description: 'One tiny physical first step for #1, at most 10 words, starting with a verb.' },
        energy: { type: 'string', enum: ['low', 'med', 'high'] },
      },
      required: ['top', 'first_step'],
    },
  },
];

const PROMPTS = [
  {
    name: 'plan_my_day',
    title: 'Plan my day',
    description: 'Look at Dump (and your calendar, if connected) and suggest a calm plan for today.',
    arguments: [{ name: 'energy', description: 'low, med or high', required: false }],
  },
];

// ---------- tool handlers ----------
const fmtItem = (it, now, pick) => {
  const out = { id: it.id, text: it.text, kind: it.kind };
  if (it.due) out.due = it.due;
  if (it.size) out.size = it.size;
  if (it.steps) out.steps = it.steps.map((s) => (s.done ? '[x] ' : '[ ] ') + s.t);
  if (it.snoozedUntil) out.pushed_back_until = it.snoozedUntil;
  out.age_days = Math.max(0, Math.floor((now - it.createdAt) / DAY));
  if (it.doneAt) out.done_on = new Date(it.doneAt).toISOString().slice(0, 10);
  if (it.askOpen) out.dump_asked_still_want_this = true;
  const p = pick?.top.findIndex((t) => t.id === it.id);
  if (p >= 0) out.today_pick = p + 1;
  return out;
};

const cleanSteps = (steps) => (Array.isArray(steps)
  ? steps.map((s) => (typeof s === 'string' ? { t: s, done: false } : { t: String(s?.t || ''), done: !!s?.done }))
  : undefined);

class ToolError extends Error {}
const must = (r, what) => {
  if (r.status === 404) throw new ToolError(`No item with that id (${what}). Call get_list for current ids.`);
  if (r.status >= 400) throw new ToolError(`Dump refused ${what}: ${r.data?.error || r.status}`);
  return r.data;
};

async function runTool(name, a, { api, tz }) {
  const now = Date.now();
  if (name === 'get_list') {
    const st = must(await api('GET', '/state'), 'get_list');
    const L = localParts(now, tz);
    const kinds = Array.isArray(a.kinds) && a.kinds.length ? a.kinds : ['todo'];
    const q = String(a.search || '').toLowerCase();
    const pick = st.pick && localParts(st.pick.at, tz).date === L.date ? st.pick : null;
    const items = st.items
      .filter((it) => kinds.includes(it.kind))
      .filter((it) => !it.doneAt || (a.include_done && now - it.doneAt < 7 * DAY))
      .filter((it) => !q || it.text.toLowerCase().includes(q))
      .sort((x, y) => (!!x.doneAt - !!y.doneAt) || (x.due || '9999').localeCompare(y.due || '9999') || x.createdAt - y.createdAt)
      .map((it) => fmtItem(it, now, pick));
    return {
      now: `${L.weekday} ${L.date} ${L.time}`, time_zone: tz,
      todays_plan: pick ? { first_step: pick.firstStep, top: pick.top } : null,
      count: items.length, items,
    };
  }

  if (name === 'add_items') {
    const added = [];
    for (const x of (a.items || []).slice(0, 25)) {
      const text = String(x?.text || '').trim();
      if (!text) continue;
      let it = must(await api('POST', '/items', { text, kind: x.kind || 'todo' }), 'add');
      const patch = {};
      if (x.due !== undefined) patch.due = x.due;
      if (x.size) patch.size = x.size;
      if (x.steps) patch.steps = cleanSteps(x.steps);
      if (Object.keys(patch).length) it = must(await api('PATCH', `/items/${encodeURIComponent(it.id)}`, patch), 'add');
      // Fill whatever is still blank (deadline from the text, size), like the app's smart add.
      if (it.kind === 'todo' && (!it.due || !it.size)) {
        const r = await api('POST', `/items/${encodeURIComponent(it.id)}/smart`, {});
        if (r.status < 400) it = r.data;
      }
      added.push(fmtItem(it, now));
    }
    return { added };
  }

  if (name === 'update_item') {
    const patch = {};
    if (a.text !== undefined) patch.text = a.text;
    if (a.due !== undefined) patch.due = a.due;
    if (a.size !== undefined) patch.size = a.size;
    if (a.kind !== undefined) patch.kind = a.kind;
    if (a.steps !== undefined) patch.steps = cleanSteps(a.steps);
    if (a.pushed_back_until !== undefined) patch.snoozedUntil = a.pushed_back_until;
    if (!Object.keys(patch).length) throw new ToolError('Nothing to change.');
    const path = `/items/${encodeURIComponent(a.id)}`;
    let it = must(await api('PATCH', path, patch), 'update');
    // Like the app: a pushed-back deadline earlier than the new day moves to that day, keeping its time.
    if (patch.snoozedUntil && it.due && it.due.slice(0, 10) < patch.snoozedUntil) {
      it = must(await api('PATCH', path, { due: patch.snoozedUntil + it.due.slice(10) }), 'update');
    }
    return { updated: fmtItem(it, now) };
  }

  if (name === 'complete_item') {
    const it = must(await api('PATCH', `/items/${encodeURIComponent(a.id)}`, { doneAt: a.done === false ? null : now }), 'complete');
    return { updated: fmtItem(it, now) };
  }

  if (name === 'delete_item') {
    must(await api('DELETE', `/items/${encodeURIComponent(a.id)}`), 'delete');
    return { deleted: a.id };
  }

  if (name === 'set_today_plan') {
    const st = must(await api('GET', '/state'), 'set_today_plan');
    const open = new Map(st.items.filter((it) => it.kind === 'todo' && !it.doneAt).map((it) => [it.id, it]));
    const top = [];
    for (const t of a.top || []) {
      if (!open.has(t.id)) throw new ToolError(`${t.id} isn't an open to-do. Call get_list for current ids.`);
      if (!top.some((x) => x.id === t.id)) top.push({ id: t.id, why: String(t.why || '').slice(0, 80) });
    }
    if (!top.length) throw new ToolError('Give at least one to-do.');
    must(await api('POST', '/pick/set', {
      top: top.slice(0, 3), firstStep: String(a.first_step || '').slice(0, 100), energy: a.energy || 'med',
    }), 'set_today_plan');
    return { shown_in_app: top.slice(0, 3).map((t) => ({ ...t, text: open.get(t.id).text })) };
  }

  throw new ToolError(`Unknown tool ${name}`);
}

function getPrompt(name, args = {}) {
  if (name !== 'plan_my_day') return null;
  const energy = ['low', 'med', 'high'].includes(args.energy) ? args.energy : null;
  return {
    description: 'Plan my day',
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: `Help me plan today.${energy ? ` My energy is ${energy}.` : ' Ask me how my energy is if it matters.'}
1. Get my Dump list (get_list). If you can see my calendar, check today's events too.
2. Tell me, briefly, what you'd do today and in what order, fitted around my calendar: 3 things at most, plus any quick wins. Flag anything overdue or due soon.
3. Suggest times for the ones that need one, and anything worth pushing back, breaking into steps, or dropping.
4. Once I say OK: set due times for what I agree to (so Dump reminds me), push back what we agreed, and put the top picks in the app with set_today_plan.`,
      },
    }],
  };
}

// ---------- JSON-RPC over Streamable HTTP ----------
const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

async function handleMessage(msg, ctx) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg?.id ?? null, -32600, 'Invalid request');
  }
  const { id, method, params = {} } = msg;
  if (id === undefined || id === null) return null; // notification: nothing to answer

  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      return rpcResult(id, {
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
        serverInfo: { name: 'dump', title: 'Dump', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping': return rpcResult(id, {});
    case 'tools/list': return rpcResult(id, { tools: TOOLS });
    case 'prompts/list': return rpcResult(id, { prompts: PROMPTS });
    case 'prompts/get': {
      const p = getPrompt(params.name, params.arguments);
      return p ? rpcResult(id, p) : rpcError(id, -32602, 'Unknown prompt');
    }
    case 'resources/list': return rpcResult(id, { resources: [] });
    case 'tools/call': {
      if (!TOOLS.some((t) => t.name === params.name)) return rpcError(id, -32602, `Unknown tool ${params.name}`);
      try {
        const out = await runTool(params.name, params.arguments || {}, ctx);
        return rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], structuredContent: out });
      } catch (e) {
        if (!(e instanceof ToolError)) console.log('mcp tool error', params.name, e.stack);
        return rpcResult(id, { content: [{ type: 'text', text: e instanceof ToolError ? e.message : 'Dump hit an error. Try again.' }], isError: true });
      }
    }
    default: return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export async function handleMcp(req, ctx) {
  const cors = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'www-authenticate, mcp-session-id' };
  // Stateless server: no server-to-client stream, no sessions.
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { allow: 'POST', ...cors } });
  let body;
  try { body = await req.json(); } catch {
    return new Response(JSON.stringify(rpcError(null, -32700, 'Parse error')), { status: 400, headers: { 'content-type': 'application/json', ...cors } });
  }
  const batch = Array.isArray(body);
  const replies = (await Promise.all((batch ? body : [body]).map((m) => handleMessage(m, ctx)))).filter(Boolean);
  if (!replies.length) return new Response(null, { status: 202, headers: cors });
  return new Response(JSON.stringify(batch ? replies : replies[0]), {
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors },
  });
}
