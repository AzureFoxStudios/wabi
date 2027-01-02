# How the build rounds were run

These are copies of the helper scripts used for the build that follows the December 2026 authorization audit.
They are kept so that a later session can continue the work the same way.
They are not part of the product and nothing imports them.

Where the work stands, every decision and what is left: `docs/plans/2026-12-12-authorization-build-handover.md`.
The task list they read: `../results/round8-build-order.json`. Some scripts also read files that moved to the branch [`docs-archive`](https://github.com/AzureFoxStudios/wabi/tree/docs-archive/docs/audits/evidence/2026-12-authz/results) in January 2027; get those from there first.
After changing it, run `python3 -m unittest scripts/tests/test_authorization_build_records.py`: it fails while a built task is still queued, or while the task list, the decisions file or the handover says something else.

| File | What it is |
|---|---|
| `build-round.workflow.js` | One build part. For each task id: build it with a test that fails first, commit and push. Then independent reviewers read every new commit, a second reader checks each reported problem, confirmed problems are repaired, the whole `wabi-server` suite runs once, and the docs are updated. Arguments: `round`, `ids`, `base` (the commit before the part), `now`, `sweep`. |
| `reply-plans.workflow.js` | Read-only. Turns owner answers into build tasks: a plan, a second reader who attacks it, and a revised plan, per answer. |
| `notes-round.workflow.js` | Read-only. Sorts the small notes reviewers and builders left, has a second reader try to refute each real one, plans tasks for the confirmed ones and has an independent reader check each plan. |
| `decisions-extract.workflow.js` | Read-only. Draws every decision, built stage, idea and owner-only check out of the working record, part by part, with a second reader correcting each part. It made the lists behind `docs/plans/2026-12-12-authorization-build-decisions.md`. On 12 December the second read finished for one part of six; run it again with the same parts to finish the other five. |
| `apply_ops.py` | Applies a planner's merge list (add, drop, hold, release) to the build order. |
| `record_round_example.py` | How one finished build part was recorded: results into the evidence files, its ids moved to `already_built`. A worked example, not a general tool. It takes ids from the front of a round; remove ids that were built out of order from their round one by one. |
| `xform.py` | Writes made-up private example addresses with an `x` in the third place so that `collect.py` cannot change what a sentence says. |
| `dry-run.mjs` | Runs a workflow script with stand-in agents to list the calls it would make. |

`SCRATCH_DIR` in these files stands for a scratch directory outside the repository; set it before use.

Rules every round followed:

- Only one agent edits source or runs cargo at a time. Read-only rounds may run alongside.
- A task is built only from a plan a second reader has attacked.
- A builder's commit is not counted as done until an independent reviewer has read it and the full suite has run.
- No stored record changes without the versioned path in AGENTS.md rule 5. No permission check or test is weakened to get green.
- Nothing is deployed, merged or opened as a pull request, and the owner's live server is never touched.
