---
title: How Dump fits together
type: architecture
created: 2026-11-27
updated: 2027-01-01
sources:
  - code: wrangler.jsonc
  - code: worker/static.js
  - code: worker/index.js
  - code: worker/claude.js
  - code: worker/time.js
  - code: worker/dates.js
  - code: migrations/0001_init.sql
  - code: migrations/0002_steps.sql
  - code: migrations/0003_snooze.sql
  - code: public/app.js
  - code: public/index.html
  - code: public/style.css
  - code: test/contract.test.js
  - code: test/helpers.js
verified_at: 0dbd15d
---

One Cloudflare Worker named `dump` does everything: it serves the app from `public/`
(bundled into the Worker as text/bytes modules, `worker/static.js`), answers a small JSON API under `/api/*`, and runs the reminder
cron every 5 minutes (`wrangler.jsonc`). Data lives in one D1 database (`migrations/0001_init.sql`):
`items`, `settings` (key/value), `subs` (push subscriptions), `sent` (notification log).
Reminders are on their own page: [[reminders]]. The same Worker is also a Claude connector (`/mcp`, with its own OAuth login): [[claude-connector]].

> ⚠️ A separate dashboard reads and writes `items` straight in D1, without going through `/api`. It uses `id`, `text`, `kind`, `created_at`, `done_at`, `due`, `due_at`, `size`, `touched_at`, `ask_open` and `snoozed_until`. Renaming, removing or changing the meaning of any of these, or adding a required column, breaks the dashboard. `test/contract.test.js` checks them against a fresh database with every migration applied; if it fails, change the dashboard too, don't just fix the test.

> ⚠️ The app files are bundled into the Worker instead of using Workers Static Assets on purpose. Static Assets needs a separate upload step that sends its own one-time JWT in the `Authorization` header. The cloud environment's proxy overwrites that header with the saved Cloudflare token, so the upload fails with 401. Bundling avoids the upload. A new file in `public/` must also be added to the `FILES` map in `worker/static.js`.

> ⚠️ The `rules` globs in `wrangler.jsonc` are relative to `worker/` (the main module's folder), so they read `../public/*.js`. Without that rule wrangler bundles `public/app.js` as Worker code instead of serving it as text.

## Auth

Single user, single secret. The Worker secret `AUTH_TOKEN` must match the
`Authorization: Bearer` header on every `/api/*` call (`worker/index.js:19`). The browser
keeps it in `localStorage` under `dump-key`; a 401 clears it and shows the key screen
(`public/app.js:38`).

> ⚠️ The token compare is constant-time on purpose (`worker/index.js:19`). Don't replace it with `===`.

## The app talks to the server optimistically

`public/app.js` changes its local copy first, renders, then calls the API (`change`,
`public/app.js:62`). New items get a client-made UUID and go through a queue in
`localStorage` (`dump-queue`) so a task typed on bad signal is never lost
(`flushQueue`, `public/app.js:116`). The list is re-fetched whenever the app becomes
visible, which is how phone and laptop stay in sync.

Deletes are the exception: `remove()` (`public/app.js:72`) hides the item at once but holds the
server `DELETE` for 10 seconds so the toast's Undo can put it back. There is no hold-to-delete;
only a clearly sideways swipe or the Delete/Drop buttons delete. Marking done/undone and moving between To-do and Ideas also get Undo (`undoable`). The search bar filters `items`
in the browser (`renderSearch`), so it only finds what `/api/state` returned: open items plus
anything finished in the last 8 days.

> ⚠️ Keep the iPhone safe-area padding on `#add` (`public/style.css`), not on `body`. With it on `body`, the sticky add box pins at `top: 0` under the status bar and notch in the home-screen app and looks like it scrolled away.

> ⚠️ iPhone Safari draws an empty `<input type=date|time>` as a blank box. The edit panel's date and time inputs sit at `opacity: 0` on top of a `.pick` label that shows the value or "Pick date"/"Pick time" (`public/app.js` `editor`, `.editor .pick` in `public/style.css`). Don't make the inputs visible again or shrink them below the label: the tap has to land on the input to open the native picker.

> ⚠️ Don't call `render()` or `change()` from the edit panel's date/time `change`/`input` handlers. iPhone fires `change` each time the time wheel stops, and a redraw rebuilds the panel and closes the picker mid-scroll. The handlers update the `.pick` labels in place and save with `quietChange` after 700 ms of quiet; the list redraws when the panel closes.

> ⚠️ `load()` must skip ids in `pendingDel`, or a re-fetch during the Undo window brings a deleted item back. `pagehide` sends pending deletes with `fetch(..., { keepalive: true })`.

> ⚠️ `load()` waits for `saves` and fetches again if one started meanwhile. `saveInOrder` ignores the server's replies, so without this an older list arriving late hid a Reset choice or step tick until the next refresh.

> ⚠️ `POST /api/items` is `INSERT OR IGNORE` by id, so retrying a queued add is safe. Keep it idempotent; the queue relies on it.

> ⚠️ v1 kept everything in `localStorage['dump']` on one device. `load()` uploads it once via `/api/import` and renames the key to `dump-v1-backup` (`public/app.js:139`). Don't remove that until every device has opened v2.

## Claude

Three calls, all in `worker/claude.js`, all on `claude-haiku-5-5` with `effort: low`
and a JSON schema output: smart add (due date + size), prioritize (top 3 + first step),
break it down (3 to 5 steps stored as a checklist in `items.steps`, JSON `[{t, done}]`, added by `migrations/0002_steps.sql`; the task text stays as the heading). Each returns `null` on any failure and the
caller carries on: no date, or `plainPick` (due soonest, then oldest; `worker/index.js:53`).

> ⚠️ Haiku 5.5 thinks by default and thinking counts toward `max_tokens`, so keep the 2000 cap (`worker/claude.js:12`). A small cap ends in `stop_reason: max_tokens` with no text.

Deadlines also come from a built-in reader, `worker/dates.js` (`readDeadline`): "tomorrow 3pm",
"12/1", "by friday", "dec 5th", "in 3 days", "eod", "next week". It runs with no Claude key, and
covers whatever Claude misses. The client calls `/smart` again with `{edit: true}` after you
change a task's text.

> ⚠️ Short day names ("fri", "sun") only count after on/by/next/this/due/until, so "sit in the sun" isn't Sunday. Times need am/pm or "at H:MM", so "buy 2 apples" isn't 2 o'clock. Keep those guards if you extend the reader.

> ⚠️ On a text edit, a date found in the new text replaces the old one (`body.edit`). On add it only fills a blank. Changing the due date clears `reminded_at` so the new time gets its reminder.

> ⚠️ Smart add only fills blanks (`worker/index.js:128`). It runs after the item is saved, so it must never overwrite a date or size the user already set by hand.

`backfill` (`worker/index.js`) is a one-time catch-up run from the cron: it sizes to-dos that were
added before the Claude key existed, up to 8 per tick, then sets `settings.backfill = 'done'` and stops.

> ⚠️ Backfill reads dates relative to the task's `created_at`, not today, so "tomorrow" in a task written last week stays last week's tomorrow. A deadline that already passed gets `reminded_at` set so it never pings. Tasks Claude can't size go in `settings.backfill_skip` so they aren't retried every 5 minutes.

`sizeNew` (`worker/index.js:333`) is the lasting version, for to-dos that never went through `/smart` (the dashboard inserts
straight into D1). Each cron run it takes up to 3 open to-dos that are 10 minutes to 2 days old with no size, and shares
`sizeRow` with the backfill, so it also fills a blank date from the text. It only starts once `settings.backfill` is `done`.

> ⚠️ `sizeNew` gives each to-do one try, even a failed one. Tried ids go in `settings.size_tried` **before** the Claude call, so a crash can't cause a retry, and are kept until the to-do is older than 2 days. Pruning them sooner (say, when the item is done) would allow a second try.

> ⚠️ `sizeRow` checks for blanks inside the `UPDATE` itself, not only when reading: you may set a size or date while Claude is thinking. Keep the `size IS NULL` and `due IS NULL` guards. The `touched_at` check is there because a blank date may be one you removed: once a to-do has been edited, only its size is filled.

> ⚠️ Step ticks and Reset choices go through `saveInOrder` (`public/app.js`), not `change`. `change` merges each server reply back in, so with quick taps a slower reply to tap 1 overwrote tap 2 and a step was lost. `saveInOrder` chains the PATCHes and ignores the replies.

**Push back** sets `items.snoozed_until` (a local `YYYY-MM-DD`, `migrations/0003_snooze.sql`). Until that day
the to-do sits in a folded "Pushed back" section and is left out of the list, the tab count, Prioritize, the
morning top 3 and the "Still want this?" nudge (`openTodos` and the stale query in `worker/index.js`;
`isPushed` in `public/app.js`). A deadline earlier than the new day moves to that day, keeping its time.

> ⚠️ "Pushed until X" is compared as a local date string against today's local date, on the server too (`L.date`). Never compare it with UTC dates or timestamps, or tasks come back a day early or late.

**Reset** (`public/app.js`, `resetChoice` and `renderReset`) goes through old to-dos one at a time. Stale = open `todo`, not
pushed back past today, and created and last touched at least 14 days ago. The To-do tab shows a "Reset" link only when
there are any; it takes the 5 oldest. "Do it this week" sets `due` to the coming Sunday (today on a Sunday, date only),
"Next month" pushes back 28 days with the same deadline rule as Push back, "Drop it" is `remove()`. Undo goes back to
that card. Offline works like the rest of the app: the change shows, a toast says it couldn't save, and the next load
brings back what the server has.

> ⚠️ A `PATCH` normally sets `touched_at` to now and clears `ask_open` and (with `due`) `reminded_at`. Reset's Undo sends `touchedAt`, `askOpen` and `remindedAt` so the row ends up exactly as it was. Without them the to-do would stop being stale after an Undo, and a due-time reminder could fire twice.

> ⚠️ Reset ignores a second choice within half a second. The next card's buttons land in the same spot, so a double tap on "Drop it" would delete two to-dos and leave Undo for only one.

Items have three kinds (`kindOf` in `worker/index.js`): `todo` (the daily list), `idea` (Ideas tab,
maybes) and `goal` (Long term tab: real goals, not now). Ideas and goals never get reminders and are
left out of Prioritize, the morning top 3, nudges and backfill, because those all query `kind = 'todo'`.
Goals can carry a steps checklist and be marked done. Add-box prefixes: `idea:`, `long term:` / `goal:` / `lt:`.

> ⚠️ Every server query that feeds reminders or Prioritize filters `kind = 'todo'`. If a new kind should get reminders, those queries must change too; it doesn't happen by itself.

> ⚠️ Prioritize sends items as numbers `1..n`, not ids, and maps them back (`worker/claude.js:89`). Model output is checked against the list; never trust an id from the model.

## Tests

`npm test` runs `test/*.test.js` with Node's built-in runner. `test/helpers.js` applies the migrations to a fresh local
D1 in a temp folder, imports the real Worker, and runs the real `public/app.js` in a small fake page. Claude is mocked
and any other outside request throws, so no keys are needed.

> ⚠️ The fake page has no layout, real focus or CSS. Changes to how something looks, or to touch and keyboard handling, still need a browser.

## Time zones

Due dates are stored as the **local** string the user means (`due`, e.g. `2026-11-28T15:00`)
plus `due_at` in UTC ms only when there is a time. The user's zone is sent by the
browser on every `GET /api/state?tz=` and kept in `settings.tz`. Conversions are in
`worker/time.js`.

> ⚠️ Cron runs in UTC. Anything "local" (quiet hours, morning time, "today") must go through `localParts` / `localToUtc` with `settings.tz`, never `new Date().getHours()` on the server.
