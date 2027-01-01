// Test setup: a fresh local D1 with every migration applied, the real Worker, and the real app.js
// running in a tiny fake page. Claude is mocked; any other outside request throws.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { getPlatformProxy } from 'wrangler';

export const DAY = 86400000;
export const KEY = 'test-key';
const root = fileURLToPath(new URL('..', import.meta.url));

// worker/static.js imports html/css/png files, which only wrangler can bundle.
registerHooks({
  resolve: (spec, ctx, next) => (spec === './static.js'
    ? { url: 'data:text/javascript,export const serveStatic = () => new Response("");', shortCircuit: true }
    : next(spec, ctx)),
});
export const worker = await import('../worker/index.js');

// ---------- database ----------
export async function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'dump-test-'));
  execFileSync(join(root, 'node_modules/.bin/wrangler'),
    ['d1', 'migrations', 'apply', 'dump', '--local', '--persist-to', dir],
    { cwd: root, env: { ...process.env, CI: '1' }, stdio: 'pipe' });
  const proxy = await getPlatformProxy({ configPath: join(root, 'wrangler.jsonc'), persist: { path: join(dir, 'v3') }, remoteBindings: false });
  const DB = proxy.env.DB;
  return {
    env: { DB, AUTH_TOKEN: KEY },
    row: (id) => DB.prepare('SELECT * FROM items WHERE id = ?').bind(id).first(),
    clear: () => DB.batch(['items', 'settings', 'sent'].map((t) => DB.prepare(`DELETE FROM ${t}`))),
    async insert(fields) {
      const r = { kind: 'todo', created_at: Date.now(), ...fields };
      r.touched_at ??= r.created_at;
      const k = Object.keys(r);
      await DB.prepare(`INSERT INTO items (${k.join(', ')}) VALUES (${k.map(() => '?').join(', ')})`).bind(...Object.values(r)).run();
    },
    async close() { await proxy.dispose(); rmSync(dir, { recursive: true, force: true }); },
  };
}

// ---------- Claude ----------
// answer(itemText, prompt) returns the smart-add JSON, or null to make the call fail.
export function mockClaude(answer) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url?.url || url).startsWith('https://api.anthropic.com/')) throw new Error('blocked outside request: ' + url);
    const prompt = JSON.parse(init.body).messages[0].content;
    const text = prompt.split('Item: ')[1];
    calls.push({ text, prompt });
    const out = answer(text, prompt);
    if (!out) return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'mock failure' } }, { status: 400 });
    return Response.json({ type: 'message', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(out) }] });
  };
  return calls;
}

// ---------- the app ----------
class El {
  constructor(tag) {
    this.tag = tag; this.className = ''; this.kids = []; this.own = ''; this.dataset = {}; this.style = {}; this.value = '';
    const names = () => this.className.split(' ').filter(Boolean);
    this.classList = {
      add: (...c) => { this.className = [...new Set([...names(), ...c])].join(' '); },
      remove: (...c) => { this.className = names().filter((x) => !c.includes(x)).join(' '); },
      toggle: (c, on) => this.classList[on ? 'add' : 'remove'](c),
      contains: (c) => names().includes(c),
    };
  }
  set textContent(v) { this.kids = []; this.own = String(v); }
  get textContent() { return this.own + this.kids.map((k) => k.textContent ?? k).join(' '); }
  set innerHTML(v) { this.textContent = v; }
  append(...k) { this.kids.push(...k); }
  addEventListener() {}
  focus() { El.focused = this; }
  all() { return this.kids.flatMap((k) => (k instanceof El ? [k, ...k.all()] : [])); }
}

export async function openApp(env) {
  const page = Object.fromEntries(['#view', '#box', '#toast', '#add', '#search'].map((s) => [s, new El('div')]));
  const store = new Map([['dump-key', KEY]]);
  const timers = new Map();
  const sent = []; // what the app asked the server for
  const net = { offline: false };
  const events = {};
  const ctx = vm.createContext({
    Date, Intl, crypto, console,
    navigator: {}, scrollY: 0,
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    document: {
      createElement: (t) => new El(t), addEventListener() {}, querySelectorAll: () => [],
      querySelector: (s) => page[s] ?? (s.startsWith('#view .') ? page['#view'].all().find((e) => e.classList.contains(s.slice(7))) ?? null : null),
    },
    setTimeout: (fn, ms) => { const id = timers.size + 1; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { if (timers.has(id)) timers.get(id).fn = null; },
    fetch: async (path, init) => {
      if (net.offline) throw new TypeError('Failed to fetch');
      sent.push(`${init.method} ${path.split('?')[0]}`);
      const res = await worker.default.fetch(new Request('http://dump.test' + path, init), env, { waitUntil() {} });
      await net.onReply?.(path); // lets a test hold a reply back
      return res;
    },
  });
  ctx.window = { addEventListener: (name, fn) => { events[name] = fn; } };
  const run = (code) => vm.runInContext(code, ctx);
  run(readFileSync(join(root, 'public/app.js'), 'utf8'));
  await run('load()');
  const buttons = (where) => page[where].all().filter((e) => e.tag === 'button');
  return {
    run, sent, net, events,
    view: () => page['#view'].textContent,
    toast: () => page['#toast'].textContent,
    card: () => run("$('#view .reset-text')")?.textContent,
    focused: () => El.focused?.textContent,
    has: (label, where = '#view') => buttons(where).some((b) => b.textContent === label),
    // Needs mock.timers with Date. Each tap comes a second after the last, unless ms says otherwise.
    async tap(label, where = '#view', ms = 1000) {
      mock.timers.tick(ms);
      const b = buttons(where).find((x) => x.textContent === label);
      if (!b) throw new Error(`no "${label}" button in: ${page[where].textContent}`);
      b.onclick({ stopPropagation() {} });
      await run('saves');
    },
    undo() { return this.tap('Undo', '#toast'); },
    // Let every waiting timer run out (Undo windows, toasts).
    async wait() {
      for (const t of timers.values()) { const fn = t.fn; t.fn = null; fn?.(); }
      await new Promise((r) => setTimeout(r, 50));
    },
  };
}
