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
node scripts/update-rehearsal/rehearse.mjs --old ../wabi-server-OLD --new ../wabi-server-NEW --old-tool ../wabi-snapshot-OLD --new-tool ../wabi-snapshot-NEW

# The speed check. Let nothing else run beside it. --long 600 adds ten minutes of use for each version.
node scripts/update-rehearsal/speed.mjs --old ../wabi-server-OLD --new ../wabi-server-NEW --long 600
```

Two more, for once in a while:

```bash
# The first visit in a browser on a slowed line.
node scripts/update-rehearsal/first-visit.mjs --old ../wabi-server-OLD --new ../wabi-server-NEW
# Would the rehearsal notice a loss? Damages copies on purpose: NEW has to put it right, or the rehearsal has to report it.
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

1. **Fills** servers of OLD through their real doors: `full` (everything,
   every setting changed), `used` (after that also everything in `use-new.mjs`), `plain`
   (nothing changed), `large` (many messages).
2. **Looks** as 18 kinds of person: every reading door of
   `docs/audits/authz-routes.json`, every room over the live connection, every
   file. First it checks that what was put in is really shown.
3. **Updates** a copy and compares every answer, every row of the database,
   every upload byte for byte and every side file value by value. Then again
   after a second start, after a hard kill, and without the snapshot file. Each
   time NEW also reads everything from the log alone, which is what a damaged
   file beside the log needs.
4. **Uses NEW** for everything it can store, **goes back** to OLD, and forward again:
   once with the old files that still stand beside the new one (the commands are read
   out of the runbook), and with `--write-older-files` at once, after use, and after a
   hard kill. OLD has to leave the one file alone. Then people use OLD for a while, and
   only what they wrote may be new. Both ways are also **stopped after each single
   move**, and both programs are started on what is there then: that is this community
   or a refusal, never an empty server. And a copy **without a file of the index** has to
   be refused with advice that works, also after OLD went on with it. When the file is put
   back after that, everything has to be there. A file of the index that a power cut left
   empty is no loss, and the move must not take it for one.
5. **Restores** the backup with the commands of the runbook, read out of the runbook. Then
   the **encrypted backups**, stopped and live, and a planned move: made by one version,
   unpacked and started by the other. OLD has to refuse what NEW made.
6. **Takes away** each side file and each key, one by one, and cuts each in half.
7. **Changes the owner**: recovery codes, used and unused, and a handover, before the update, after it, and back.

`expect.mjs` goes further than a comparison. It knows who pressed which vote button, which
message stands far back in a long room, and which file is still used, and asks for exactly that:
a comparison only tells that a score changed, this tells that it changed to the right one.

A difference that a document announces has a rule in `announced.mjs` with the
name of that document. Every other difference is a finding, and the program
ends with an error.

## With your own data

`own-data.mjs` does the same with a COPY of a real data folder: the old version, the move,
a second start, the move from the log alone, whether the old version leaves the new data
alone, and the way back. The accounts that look are the real ones of that server, signed in
with a key made for the run. It prints names of tables and doors, counts, sizes and times,
never a name or a text of somebody, and deletes its copies at the end.

```bash
unshare -rn bash -c 'ip link set lo up && node scripts/update-rehearsal/own-data.mjs \
  --old OLD_SERVER --new NEW_SERVER --check WABIDB_CLI --data COPY_OF_THE_DATA_FOLDER'
```

It refuses to run with a network: a server with real data sends notifications to real phones.
The copy must come from a stopped server. When its database is one file already, in the form
of the version before, the parts about a log are left out. What differs between two starts of the old version
is only counted; everything else that differs is named.

## Before every update

What is here now belongs to one pair of versions: OLD has every message in the form that the
log had, NEW has each one once. OLD may also be the last version with a log (Git tag
`before-sqlite`). Nothing may look different but the line staff get about deleted channels.

For the next update: put the use of new things and settings into `use-new.mjs` (and when OLD
cannot do them, take `used` out of the part `update`), empty the rules `update` and `back` in
`announced.mjs`, run, and write a rule only for what a document announces. When OLD has the
one file already, everything about its log is left out by itself: the parts `snapshot` and
`index`, the way `kept`, and the damage that only a log can put right. When both have the same
form of the database, OLD opens what NEW left: then take `goBackToTheLog` and the way
`halfway` out of the part `back`.

## What it cannot tell

It looks through the doors a client uses, not at a screen. It does not use a
real phone, a real AI, a real call between two networks, or Docker. Real data has a program
of its own, above.
A person's own data on their device is not looked at.
