# User schema, owner health, and post-deploy account safety

> **Old engine.** Written before the database became one SQLite file (`docs/architecture/STORAGE_FORMAT.md`). There is no `snapshot.json`, no `.wseg` file and no replay any more; what this page says about them no longer applies.

> **WARNING (superseded lock guidance):** this file may tell you to delete `data/wabi-server/.lock` or `wabidb/.lock`. That predates the OS advisory-lock engine. Do **not** unlink `wabidb/.lock`; see `AGENTS.md` rule 9 and `docs/deployment/BACKUP_AND_RECOVERY.md`. A legacy root `data/wabi-server/.lock` may be removed only after every old Wabi process is confirmed stopped.

Use when owners “disappear,” login fails while `setupRequired:false`, or after shipping a binary that touched `UserRecord` / projections.

## Root cause class (2026-07-17 <host>)

Expanding `UserRecord` with trailing fields (`profile_picture`, `username_font`, `bio`, `status_message`) without a dual decode path breaks **postcard** replay of older `user_registered` events:

```
replay: handler error for user_registered seq=N: corrupt users projection: postcard decode failed: Hit the end of buffer
```

Replay logs the error and **continues**. Events are skipped. Live projection loses those users. Owner pointer (`server_meta` / `server_owner.json` / in-memory `owner_user_id`) can remain set → `setupRequired: false` while login for real accounts fails. Feels like “owner got killed.”

**Required decode shape** (`core/crates/wabidb/src/projections/users.rs`):

1. Try current `UserRecord`
2. Fall back to legacy `UserRecordV1` (no profile fields) and map Options to `None`
3. Only then error

Never add trailing non-optional fields to postcard records without a versioned decode path.

## After binary swap — account health probe (safe)

```bash
ssh <user>@<host> 'docker logs --since 2m wabi-server 2>&1 | grep -iE "postcard|user_registered|corrupt|engine already|Server ready"'
curl -fsS http://127.0.0.1:3001/api/setup/status
# login with known owner password → 200 + isOwner
# re-register same username → 400 Username already taken (proves user exists)
```

## NEVER do this on production <host>

Do **not** prove username existence with `POST /api/auth/register` probes. Register creates real accounts (and can reclaim low `commit_seq` user ids after a wiped projection).

Do **not** delete `projections/snapshot.json` casually “to force full rebuild” without a recovery plan — can empty live users if historical events still fail to decode.

Do **not** leave diagnostic probe passwords on owner accounts. Use `POST /api/auth/change-password` (Bearer + current password + new password) once the endpoint is present.

## change-password security (not a steal vector)

- Requires valid Bearer JWT (`AuthUser`)
- Target is **only** JWT `user_id` (no body userId)
- Requires current password bcrypt verify
- Guests blocked
- On success: `revoke_user` for that id

Residual risk: stolen session + online guessing of current password without rate limit. Not “set anyone’s password.”

## Owner files on <host>

- Authoritative engine data: `<wabi-root>/data/wabi-server/wabidb/`
- Legacy `<wabi-root>/data/server_owner.json` may still exist (STDB-era path); live app uses `data_dir=/data` → `data/wabi-server` + WDB `server_meta`
- `setupRequired:false` + missing loginable user = projection/schema issue, not “delete owner JSON and re-setup”

## Related

- Deploy lock file: `host-update-runbook.md` (never delete `data/wabi-server/wabidb/.lock`; `AGENTS.md` rule 9)
- Retention defaults: `wabi-frontend-polish` / product default 24h ephemeral — separate from ops `RUST_LOG` logs
