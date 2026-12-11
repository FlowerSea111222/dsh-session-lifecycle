## 1.4.0 — 2026-12-12

Delegated sessions are found across the whole store, and the two settings lists
became usable with more than a screenful of entries.

- Cross-project delegated sessions follow their parent now. About 1% of the
  stored subagent sessions were started from a different project directory and
  live there, so the sibling scan alone left them behind. A second pass reads a
  store-wide "who named whom" index built from the same 64 KiB log heads (about
  350 ms for 1200 Sessions on this machine), cached for a minute and dropped
  whenever this plugin moves or removes a directory, so the tree is complete
  without paying that cost on every action.
- Both settings lists gained a search box (id, title, path or date, case
  insensitive) and eight-row paging, replacing the hard-coded 12 and 20 row caps.
  The count is shown when everything fits on one page.
- Offline suite covers a session delegated to from another project: sweep carries
  it, the archive remembers where it came from, restore puts it back and purge
  removes it with the parent.

## 1.3.0 — 2026-12-12

Sweeps and deletes now carry the subagent sessions a session delegated to, and the
cold store finally has a way out.

- Delegated sessions follow their parent. A subagent session is stored as a
  sibling of its parent and names it in the first line of its own log, so sweep,
  restore, delete and purge collect the whole tree instead of leaving orphan
  directories behind. The head of each log is read (64 KiB, zstd stream cut off
  on purpose), which keeps the scan cheap: scanning one project's sessions takes
  milliseconds rather than inflating every multi-megabyte log.
- Purge for the cold store. Settings -> Session lifecycle now offers 彻底删除 on
  a swept session: the archived directories (and any delegated sessions swept
  with them) are removed for good, the index entry is dropped, and the hand-off
  document stays. The button asks for a second click, and every path is checked
  to still look like an archived copy rather than a live session directory.
- autoWarn is no longer an empty setting. GET /dsh-session-lifecycle/api/usage
  estimates the stored transcript's token count (CJK about one token per
  character, everything else about a quarter) and compares it with
  autoWarnThreshold; the hand-off dialog shows the number when the session is
  past the threshold, and renders it as a warning when autoWarn is on. Nothing
  polls in the background: the dialog measures when it opens.
- The archive index is mutated behind an in-process queue, so a double click or
  two windows cannot drop an entry by both writing a stale list.
- Offline suite covers the delegated-session sweep/restore/delete/purge paths and
  the usage route with both threshold and switch on and off.

## 1.2.0

- Renamed from `dsh-session-delete` to `dsh-session-lifecycle`; the package is `@local/dsh-session-lifecycle`, the plugin id is `dsh-session-lifecycle`, and the API prefix moved to `/dsh-session-lifecycle/api`.
- Nothing else changed: the settings section id, the state directory (`<DSH_HOME>/session-lifecycle`), and the cold-store index keep working, so sessions swept by 1.1.0 stay restorable.

# Changelog

## 1.1.0 — 2026-12-11

Session lifecycle, not just deletion. The right-click menu on a session row now
offers 交接并收走 / 只生成交接文档 / 永久删除.

- Sweep instead of archive. Archiving only sets a flag, so the row keeps showing
  up in lists and groupings; deleting is irreversible. A sweep renames the whole
  session directory into a cold store: the row leaves every list exactly like a
  delete, the bytes stay on disk exactly like an archive, and the framework does
  not need to learn a new state.
- Handoff document (deterministic). Before the session goes away the Host reads
  its stored log (plain or zstd) and writes a Markdown handoff with nine
  sections: goals, last progress, files written, files read, commands run,
  problems hit, open todos, what NOT to do, and a ready-to-paste opening prompt
  for the next session. Nothing is summarised by a model, so the document cannot
  invent progress; includeCommands keeps commands out of it and maxUserAsks
  bounds how many user messages are quoted verbatim.
- Restore. Swept sessions are listed in Settings and can be moved back into
  their original directory; a session that reappeared meanwhile is refused with
  409 session/conflict instead of being overwritten.
- Settings page. A new section under Settings holds the handoff directory, the
  cold-store directory, the sweep-after-handoff default, the command and
  user-ask options, the warn threshold, and two lists (recent handoffs and swept
  sessions with a restore button). State lives in <DSH_HOME>/session-lifecycle/.
- Host routes: GET/POST /dsh-session-lifecycle/api/settings, GET /archive,
  GET /handoffs, POST /delete, /handoff, /sweep, /restore.
- Offline suite extended to cover the new routes, the zstd log path, the sweep
  and restore round trip, directory moves across volumes, and the Client's
  dedicated wording for every new error code.
## 1.0.6 — 2026-12-02

- Client: the session row now disappears the moment a delete succeeds. On
  framework 0.2.2-rc.5 the Host can keep a just-deleted session in its live
  registry until the next restart, so `sessions.refresh()` merged it straight
  back in and the row looked unchanged ("no reaction"). The success handler now
  calls `sessions.handleSessionRemoved(sessionId)`, which records a `remove`
  mutation and drops the row immediately, falling back to `refresh()` only when
  that method is unavailable.
- Host: remove the temporary debug-log probe from `apply()`.

## 1.0.5 — 2026-12-02

- Host: fix deletes still failing after 1.0.4. Real root cause: the API gateway
  claims the whole `/api` HTTP namespace via `connection.rpc.intercept('/api', …)`,
  so a plain HTTP route mounted at `/api/dsh-session-lifecycle/delete` was consumed
  by the RPC dispatcher and never reached `webServer`. The route now mounts
  outside `/api` at `POST /dsh-session-lifecycle/api/delete` and registers with
  `kind: 'prefix'` (matching the working first-party routes, which also avoid
  the `/api` prefix). Client `DELETE_URL` updated to match.
- Offline test unchanged in behaviour; all cases still pass with the new path.

## 1.0.4 — 2026-12-02

- Host: fix the route never being registered on framework 0.2.2-rc.5, which made
  every delete fail. The plugin was written against the removed
  `ctx.connection.fetch.register(route)` surface; `apply()` threw there, so the
  Host half had no delete route at all. The route is now registered the way the
  current Host composes HTTP routes: `ctx.inject(['webServer', 'connection'], …)`
  plus `webServer.register({ kind: 'exact', path, handler })`, with the `connection`
  service's `requestRejection(req)` gating each request and a native
  `(req, res)` handler answering `POST /api/dsh-session-lifecycle/delete`.
- Offline test updated to drive the native `(req, res)` handler through a
  `webServer.register` mock and the injected `connection.requestRejection` seam;
  all cases (200 / missing / 400 invalid id / 409 busy / retry / 409 locked) plus
  the client zh-en message table still pass.

## 1.0.3 — 2026-11-23

- Host: `fs.rm` now retries a transient Windows sharing violation (EBUSY / EPERM /
  EACCES / ENOTEMPTY) with 50/100/200/400/800 ms backoff, instead of giving up
  after ~240 ms; an exhausted retry still answers 409 `session/locked`, so a
  scanner holding the directory and a running session stay distinguishable.
- Client: every Host error code now has its own zh/en line — `session/busy`
  (stop the running work), `session/locked` (another program holds the files),
  `session/invalid-id`, `session/unexpected-layout`, `request/invalid-json`, and
  `network/offline` — instead of a generic "delete failed".
- Offline test now drives the retry path with an injected `rm` for every
  retryable code (EBUSY / EPERM / EACCES / ENOTEMPTY): each transient hold clears
  on the third attempt, a persistent lock consumes the full budget and yields
  `session/locked`, a non-transient error is not retried, and the client
  dictionaries are checked for both languages.

## 1.0.2 — 2026-11-23

- Keep the "Delete session…" item on **every** session row: `resolve` returns it
  unconditionally, so a row can no longer silently lack the entry; the reason a
  delete is not allowed is shown inside the dialog instead.
- The dialog now distinguishes three main-view states (open / closed / unknown)
  and says which one applies, instead of guessing when the Client cannot answer.
- Confirming re-reads the main-view state, so switching to the session while the
  dialog is open cannot delete it by accident.
- Host: a second delete of an already removed directory now reports
  `deleted: false, reason: "missing"` instead of claiming another removal.
- Offline host test asserts the 400 / 409 / missing outcomes, not just prints.

## 1.0.1 — 2026-11-22

- Add this changelog and ship it in the published package.

## 1.0.0 — 2026-11-22

- First release.
- Session context menu item "Delete session…" (own trash icon, danger styling, placed before Archive).
- Confirmation dialog built from the DSH primitives `Modal` and `Button`, so it follows the app appearance settings.
- Host route `POST /api/dsh-session-lifecycle/delete`, guarded by:
  - session id format check,
  - `workspace/session-activity` waterfall (running agents, jobs, subagents, schedule),
  - on-disk layout check (file name, session directory name, `--<cwd>--` parent),
  - retrying `fs.rm` with a `session/locked` error when another program holds the files.
- Removes the session directory, then clears the archived/pinned ids so no ghost entries remain.
- Refuses to delete the session currently open in the main view.
- Offline host test (`node test-host.mjs`) covering 200, 400 and 409 paths.