# Work log

Append-only. Newest entries at the bottom.

---

## [2026-11-27] setup | docs/ wiki scaffolded

- Categories: concepts - architecture - subsystems - decisions - reference - operations - history
- Baseline commit: `c74f131`
- Created: `docs/{CLAUDE,index,log}.md`, `raw/`, 4 `.claude/commands/docs-*`,
  and `.claude/scripts/docs-lint.py`

- Started in grow mode. Wrote [[overview]] and [[reminders]] from the v2 code just built (worker/, public/, migrations/). Other areas get pages as work touches them.

## [2026-11-27] deploy | v2 live on dump.bixjohnson.com

- D1 `dump` created and migrated through the Cloudflare API. Worker deployed with wrangler using a token saved as a network secret. VAPID keys set as secrets.
- Switched from Workers Static Assets to bundled files ([[overview]]), because the asset upload's JWT gets overwritten by the proxy.

## [2026-11-27] docs | keys and deploy

- README rewritten around the live setup and all five keys. Added [[deploy-and-keys]].

## [2026-11-27] change | search bar, undoable deletes

- Added a search bar (`renderSearch` in `public/app.js`) across to-dos, ideas and recent done items.
- Removed long-press/right-click delete; swipe now needs a clearly sideways drag. `remove()` hides the item and waits 10 s (Undo in the toast) before the server DELETE; leaving the page sends pending deletes with `keepalive`.

## [2026-11-27] deploy | search + undo live; deleted items found

- Deployed the search bar and undoable deletes. Hold-to-delete is gone from the live app.
- Used D1 Time Travel to find items deleted since v2 went live ([[deploy-and-keys]]). Found 4 deleted to-dos; the database was restored back to its pre-check bookmark and matched the backup.

## [2026-11-27] deploy | pinned add box live; 4 deleted to-dos restored

- Deployed the sticky add box fix.
- Re-inserted the 4 to-dos found with Time Travel (Winter coat, Storage unit, Icloud mcp, Dump can see bix-memory) with their original ids and fields, `INSERT OR IGNORE`. Items: 38 → 42.

## [2026-11-27] change | date/time boxes show their value; size hint

- The edit panel's date and time boxes were blank on iPhone. They now show the picked value ("Fri, Nov 28", "3:30pm") or "Pick date"/"Pick time", with the native input invisible on top ([[overview]]).
- Added a hint under quick/medium/big: quick ≈ 15 min, medium ≈ 2 hrs, big = longer (the same scale smart add uses, `worker/claude.js:43`).

## [2026-11-27] deploy | date/time labels and size hint live

- Deployed version 68fe1920 (the bundle imports `public/app.js` and `public/style.css` directly, `worker/static.js:4`). Not checked against the live site: this cloud session's proxy blocks dump.bixjohnson.com.

## [2026-11-27] change | counts on the To-do and Ideas tabs

- `counts()` in `public/app.js` (run from `render()`) puts the number of open to-dos and of ideas next to those tab names; nothing shows when the count is 0.

## [2026-12-05] change | Dump as a Claude connector

- New remote MCP server on `/mcp` with an OAuth login that asks for the Dump key ([[claude-connector]]). Tools: get_list, add_items, update_item, complete_item, delete_item, set_today_plan; prompt plan_my_day.
- New `POST /api/pick/set` so Claude's picks show in the app's Today view. New tables in `migrations/0004_oauth.sql`.
- Tested locally with `wrangler dev`: registration, wrong key, PKCE failure, code reuse, refresh rotation, every tool.

## [2026-12-08] fix | Time picker closing mid-scroll on iPhone

- The edit panel's date/time inputs redrew the whole list on every `change`, which iPhone fires each time the time wheel stops, so the picker closed before you finished. Now the labels update in place and the due date saves once after 700 ms of quiet ([[overview]]).

## [2026-12-31] change | Reset, cron sizing, dashboard contract test

- Reset: go through up to 5 to-dos untouched for 14+ days ([[overview]]). `PATCH` now accepts `touchedAt`, `askOpen` and `remindedAt` so Undo restores the whole row.
- The cron sizes to-dos that skipped smart add (`sizeNew`), one try each. No migration: tried ids live in `settings.size_tried`.
- First tests: `npm test`. `test/contract.test.js` guards the `items` columns the separate dashboard uses.
- Toasts with Undo wrapped at half the screen width on a phone and clipped their text; they now use the full width.
- Checked locally only (tests, and headless Chrome at 390px, light and dark). Not deployed.

## [2026-12-31] docs | Infisical secrets merged into the Reset branch

- `VAPID_SUBJECT` is a secret now, so there are five: fixed the wording in [[deploy-and-keys]], [[reminders]] and the README. Rechecked [[overview]]; nothing to change.

## [2027-01-01] fix | late refresh, removed dates, key steps

- `load()` no longer lets an older list hide a Reset choice or step tick; cron sizing no longer restores a date you removed ([[overview]]).
- README: secrets are changed with `key` and `npm run deploy`, not in the dashboard ([[deploy-and-keys]]).
