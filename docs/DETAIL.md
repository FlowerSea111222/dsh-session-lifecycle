# Session lifecycle

![Hand-off and delete items in the session row menu](preview.svg)

Every session row offers hand-off-and-sweep and permanent delete in its context menu; both open the same three-way dialog. Swept sessions can be restored or purged for good from Settings, and delegated subagent sessions travel with their parent.

DSH's Archive only sets a flag, so the row still clutters groupings, and Delete cannot be undone. This bundle adds the middle option.

## Sweep

One `rename` moves the whole session directory into a cold store:

| Aspect | Result |
| --- | --- |
| List | identical to a delete, the row is gone at once |
| Data | nothing lost, the log is kept byte for byte |
| Restore | one click in Settings moves the directory back |
| Framework state | no new state, no extra grouping surface |

Delegated subagent sessions are stored as siblings of their parent and name it in the first line of their own log, so sweep, restore, delete and purge walk the tree by reading the head of each sibling log (64 KiB, zstd decompressed on the fly) instead of trusting the framework's list. A subagent started from another project lives in that project's directory, so a second pass consults a store-wide index of every Session's parent, built from the same 64 KiB heads, cached for a minute and dropped whenever a directory moves.

## Purge

A swept session is not gone forever: Settings lists the cold store and offers two buttons. Restore renames the directory back; 彻底删除 removes the archived directories (and the delegated sessions swept with them) for good. It asks for a second click, and every path is re-checked to still look like an archived copy rather than a live session directory. The hand-off document is never purged with it.

## Hand-off brief

Before the session goes away its stored log is turned into a Markdown brief: goals, last progress, files written, files read, commands run, problems hit, open todos, what not to do, and an opening prompt for the next session. Nothing is summarised by a model, so the brief cannot invent progress. Both plain `.jsonl` and `.jsonl.zstd` logs are read.

## Settings

Settings -> Session lifecycle holds the hand-off and cold-store directories, the sweep default, the command and user-ask options, the long-context warning threshold, and two lists (recent briefs, swept sessions with restore and purge buttons). Both lists have a search box and are paged eight rows at a time. The warning threshold is measured when the hand-off dialog opens: the Host estimates the stored transcript's tokens and the dialog says so once the session is past it. State lives in `<DSH_HOME>/session-lifecycle/`.

## Refusals

| Situation | Behaviour |
| --- | --- |
| Session is open in this window | reason shown, the destructive button is disabled |
| Running work (agent, subagent, job, schedule) | asks to stop it first |
| Files held by another program | retried at 50/100/200/400/800 ms, then asks to retry later or restart DSH |
| Directory already gone | reports it is missing instead of claiming a delete |
| Restore target already exists | refuses to overwrite, reports a conflict |
| Purge target no longer looks like an archived copy | refuses, nothing is removed |

## Data boundary

Only the persisted session directory `<root>/--<project>--/<sessionId>/` and its archive/pin records are touched; workspace files are untouched. Deleting is irreversible, sweeping is not.
