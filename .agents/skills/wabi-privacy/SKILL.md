---
name: wabi-privacy
description: "Audit Wabi data privacy, deletion semantics, and retention."
version: 2.0.0
author: Hermes Agent
license: MIT
platforms: [linux, macos]
metadata:
  hermes:
    tags: [wabi, privacy, retention, audit, gdpr, ephemeral, data-deletion]
    related_skills: [wabidb-troubleshooting, wabi-deploy]
---

# Wabi privacy and data retention

What the server stores, what gets into its logs, and what a delete really does. The pages that
say it for users and operators, and that must stay true: `docs/PRIVACY_STANCE.md`,
`docs/architecture/PERSISTENCE_MODEL.md` (§2 how long, §5 what a delete reaches),
`docs/features/MESSAGE_RETENTION.md`, `docs/ENCRYPTION_STATUS.md`.

## When to use

- Somebody asks "what do you store" or "is it really gone"
- A privacy review, or a sentence for users about data
- Something new is stored that somebody wrote: text, names, files, addresses

## Where data is

| Place | What |
|---|---|
| `data/wabi-server/wabidb/wabi.sqlite3` | Accounts, rooms, messages, forum, wiki, projects, albums, payments, sign-outs. Not encrypted, readable by its owner only (0600). |
| beside it, in `data/wabi-server/` | Settings, keys, sign-in lists. `docs/architecture/INSTANCE_RECOVERY_INVENTORY.md` has the whole list. |
| `uploads/` | Files, avatars. |
| `logs/` | The server's log, one file a day, deleted after `WABI_LOG_RETENTION_DAYS` (7). |
| backups | Everything of the moment they were made. |
| people's devices | What they chose to keep. |

Not stored: calls and screen shares (unless somebody records one, on their own device), presence,
typing. No telemetry.

## What a delete does

- A deleted or edited message: the old text is overwritten in the database, and the write-ahead
  log is emptied before the answer (test: `tests::store_flow::deleted_text_is_in_no_file` in
  `core/crates/wabidb`). The same when its time is over and when a room is cleared.
- SQLite leaves old copies of rows behind when it moves them. They are overwritten within a few
  minutes, not at once (`store/gaps.rs`). So say "within a few minutes" where you say anything
  about the server's disk.
- Each message has the moment at which it is over (`messages.expires`), given by its room's time
  when it is stored. The sweep looks every second (`api/retention_policy.rs`). A room without a
  choice keeps a day. Messages of a deleted room go like any other, except in rooms deleted before
  31 December 2026, where nobody knows their time.
- What stays of a deleted message is a line without text: whose, when, and why it went
  (`deleted_messages`). For one whose time was over, 30 days.
- **Not reached**: older backups, `wabidb/before-sqlite/` until the server has run on ten different
  days since the move from an older version, what an SSD or a file system with snapshots keeps, other people's copies.
- Other content is often only marked as deleted, and its text stays in the row (wiki pages, forum
  posts, gallery works, incidents). Look at the projection before you promise anything
  (`core/crates/wabidb/src/projections/`).
- A file that somebody deletes: `docs/deployment/BACKUP_AND_RECOVERY.md`, "How uploaded files open".

## What to say, and what not

- "Self-hosted: the data is on the server of whoever runs it, and that person can read what is not
  encrypted."
- New private chats are encrypted between devices, **experimental**, checked by nobody outside
  (`docs/ENCRYPTION_STATUS.md`). Older rooms and the ones where somebody chose otherwise are readable
  on the server.
- "Live" means not stored. It does not mean secret.
- Never "nothing is stored", never "gone everywhere".

## Checks

- [ ] The new text has a way out: which event deletes it, and from which tables?
- [ ] It is in no log line: search the log of a test run for a word that only you wrote.
- [ ] It is in no error message that goes to somebody else.
- [ ] A test looks for the word in **every file** of the data folder after the delete, and finds it
      there before.
- [ ] The pages above still say the truth.
