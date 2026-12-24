# Rehearsal of an update

Before a new version goes onto a server that matters, these scripts rehearse the
step from the version that runs now (OLD) to the new one (NEW), and back. They
use made-up people and made-up content, in folders of their own, on this
machine. They refuse an address in the place of a program and talk to nothing
but `http://127.0.0.1`.

You need Node 22, `npm ci` in `frontend/`, and the two `wabi-server` programs,
each built from its own checkout with its own web build:

```bash
git worktree add --detach ../wabi-old OLD_COMMIT
cd ../wabi-old/frontend && npm ci && WABI_SOURCE_REVISION=$(git rev-parse HEAD) STATIC_BUILD=1 npm run build && cd ..
WABI_SOURCE_REVISION=$(git rev-parse HEAD) CARGO_INCREMENTAL=0 cargo build --locked --release -p wabi-server
cp target/release/wabi-server ../wabi-server-OLD && cp target/release/wabi-instance-snapshot ../wabi-snapshot-OLD
```

Do the same for NEW. Give each its own `target` folder: one that is moved from
the old checkout to the new one keeps parts of the old version.

## The two commands

```bash
# The rehearsal: about 25 minutes with 100,000 messages, 12 with --messages 2000.
node scripts/update-rehearsal/rehearse.mjs --old ../wabi-server-OLD --new ../wabi-server-NEW --old-tool ../wabi-snapshot-OLD

# The speed check. Let nothing else run beside it. --long 600 adds ten minutes of use for each version.
node scripts/update-rehearsal/speed.mjs --old ../wabi-server-OLD --new ../wabi-server-NEW --long 600
```

Two more, for once in a while:

```bash
# The first visit in a browser on a slowed line.
node scripts/update-rehearsal/first-visit.mjs --old ../wabi-server-OLD --new ../wabi-server-NEW
# Would the rehearsal notice a loss? Damages copies on purpose and wants each to be reported.
node scripts/update-rehearsal/spoil-all.mjs --old ../wabi-server-OLD --new ../wabi-server-NEW --keep FOLDER
```

The speed check says `WORSE` when every round of NEW is behind every round of OLD
by more than the spread, `probably WORSE` when chance would hardly do it, and
`cannot tell` when the rounds differ too much. It never says "not slower" for sure.

`--keep FOLDER` keeps the filled servers and uses them again. Use them within
the hour: after that some made-up things have run out (a shared walk, the sign-in of
an AI app), and the comparison reports them. `--only update,back`
runs parts, `--data full` one of the three servers, `--ways clean,chat` some of the ways back. `--spoil NAME` and
`--spoil-back NAME` do damage before the update, or after the old version was used.

**To be quicker,** start the program several times with the same `--keep`, each with its own
`--only` or `--ways`. A made-up server keeps its address through every copy, so each of these
processes needs a network of its own (Linux, as root):

```bash
unshare -n bash -c 'ip link set lo up && node scripts/update-rehearsal/rehearse.mjs ... --keep FOLDER --only back --ways clean'
```

In such a network there is nothing but this machine, so it also shows that nothing reaches further.
Do not measure how long a start takes that way, and never the speed.

## What the rehearsal does

1. **Fills** three servers of OLD through their real doors: `full` (everything,
   every setting changed), `plain` (nothing changed), `large` (many messages).
2. **Looks** as 18 kinds of person: every reading door of
   `docs/audits/authz-routes.json`, every room over the live connection, every
   file. First it checks that what was put in is really shown.
3. **Updates** a copy and compares every answer, every row of the database,
   every upload byte for byte and every side file value by value. Then again
   after a second start, after a hard kill, and without the snapshot file. Each
   time the database is also built again from its log alone, which is what a
   later start may have to do.
4. **Uses NEW** for everything it can store, **goes back** to OLD, and forward again;
   once as it was left, once after people used OLD for a while. Only what those
   people wrote may be new.
5. **Restores** the backup with the commands of the runbook, read out of the runbook.
6. **Takes away** each side file and each key, one by one, and cuts each in half.
7. **Changes the owner**: recovery codes, used and unused, and a handover, before the update, after it, and back.

`expect.mjs` goes further than a comparison. It knows who pressed which vote button, which
message stands far back in a long room, and which file is still used, and asks for exactly that:
a comparison only tells that a score changed, this tells that it changed to the right one.

A difference that a document announces has a rule in `announced.mjs` with the
name of that document. Every other difference is a finding, and the program
ends with an error.

## Before every update

The rules in `announced.mjs`, the list of new settings and the use of new things
in `use-new.mjs`, the counts in `expect.mjs`, and the ways to do damage in `spoil.mjs` belong to one pair of
versions. For the next update: move what is in `use-new.mjs` into `fill.mjs`
(OLD can do it now), empty the rules `update` and `back`, run, and write a rule
only for what a document announces.

## What it cannot tell

It looks through the doors a client uses, not at a screen. It does not use a
real phone, a real AI, a real call between two networks, Docker, or real data.
A person's own data on their device is not looked at.
