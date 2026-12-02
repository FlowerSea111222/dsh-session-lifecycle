# Delete session

![Delete item in the sidebar session menu and its confirmation dialog](preview.svg)

Every session row exposes "Delete session…" in its context menu. DSH's built-in Archive only hides a session; this bundle removes the stored session directory.

## Present on every row, reason shown in the dialog

The menu contribution is never filtered: `resolve` returns the item unconditionally, so no row can silently lack it. Whether the session may actually be deleted is decided and explained in the dialog:

| Situation | Dialog |
| --- | --- |
| Session is open in this window's main view | Reason shown, "Delete permanently" disabled |
| Session still has running work (agent, subagent, job, schedule) | Clicking delete explains it must be stopped first |
| Current view cannot be determined | Dialog says so instead of guessing |
| Files held by another program | Retried five times with growing delays (50–800 ms), then asks to retry later or restart DSH |
| Directory already gone | Reports "not deleted (missing)" rather than claiming a second delete |

Confirming re-reads the main-view state, so switching to the session while the dialog is open cannot delete it by accident.

## Data and safety

Only the persisted session directory `<root>/--<project>--/<sessionId>/` plus its archive/pin records are removed; workspace files are untouched. Deletion cannot be undone.
