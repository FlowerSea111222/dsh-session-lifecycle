# Session lifecycle

![Hand-off and delete items in the session row menu](preview.svg)

Every session row offers hand-off-and-sweep and permanent delete in its context menu; both open the same three-way dialog.

DSH's Archive only sets a flag, so the row still clutters groupings, and Delete cannot be undone. This bundle adds the middle option.

## Sweep

One `rename` moves the whole session directory into a cold store:

| Aspect | Result |
| --- | --- |
| List | identical to a delete, the row is gone at once |
| Data | nothing lost, the log is kept byte for byte |
| Restore | one click in Settings moves the directory back |
| Framework state | no new state, no extra grouping surface |

## Hand-off brief

Before the session goes away its stored log is turned into a Markdown brief: goals, last progress, files written, files read, commands run, problems hit, open todos, what not to do, and an opening prompt for the next session. Nothing is summarised by a model, so the brief cannot invent progress. Both plain `.jsonl` and `.jsonl.zstd` logs are read.

## Settings

Settings -> Session lifecycle holds the hand-off and cold-store directories, the sweep default, the command and user-ask options, the long-context warning threshold, and two lists (recent briefs, swept sessions with a restore button). State lives in `<DSH_HOME>/session-lifecycle/`.

## Refusals

| Situation | Behaviour |
| --- | --- |
| Session is open in this window | reason shown, the destructive button is disabled |
| Running work (agent, subagent, job, schedule) | asks to stop it first |
| Files held by another program | retried at 50/100/200/400/800 ms, then asks to retry later or restart DSH |
| Directory already gone | reports it is missing instead of claiming a delete |
| Restore target already exists | refuses to overwrite, reports a conflict |

## Data boundary

Only the persisted session directory `<root>/--<project>--/<sessionId>/` and its archive/pin records are touched; workspace files are untouched. Deleting is irreversible, sweeping is not.
