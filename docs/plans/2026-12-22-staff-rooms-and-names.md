# Announcement channels, deleting channels, and look-alike names

**Status (22 December 2026):** design for the branch `claude/staff-rooms-and-names` only. Nothing here is in `main` or on a live server.

Source: the owner's answers 14, 47 and 9. The task records are in `docs/audits/evidence/2026-12-authz/results/round8-build-order.json` (`q14-…`, `q47-…`, `q9-…`).

## 1. Announcement channels

**Rule.** A moderator, an admin or the owner may add or change content by any way in. Members, guests, bots and AI connections read and react, and delete their own things.

**How.** One new check in `channel_access.rs`, `require_contribution`. It first runs `require_participation` (human space, role room, timeout, rules), then the Announcement step chat already uses. A handler that adds or changes content calls it; a handler that only removes keeps `require_participation`.

| Way in | Check |
|---|---|
| Upload, gallery, albums, incidents, wiki, forum vote and solution | `require_contribution` |
| Whiteboards and CAD reviews (REST and socket), board images and fonts | `require_contribution` |
| Games: create, claim, move, pass | `require_contribution` (resigning stays open) |
| Shared documents, sheets and decks: publish, edit, protect, comment | `require_contribution` |
| Presentations: start, steer, point, ask | `require_contribution` (ending your own stays open) |
| Lore: everything that adds or changes | `ensure_channel_contributor` |
| Lore: delete, unlock, unbind, reject | unchanged, the Lore role decides |
| Reactions, reading, deleting your own | unchanged |

A test lists every call of both checks with its reason, so a new handler that forgets the rule fails.

No route changes a channel's kind today. The check runs on every write, so a room whose kind did change would follow the rule from the next stroke; a test stores such a row and proves it.

**Screens.** Members see a sentence in place of the message field, and no Edit, Reply, Quick mention or Promote in the message menu.

## 2. Deleting channels

**Rule.** Only the owner, unless the owner turns on "Admins may delete channels".

- Stored in `admin_policies.json` under `channel_deletion` as `{"adminsMayDelete": bool}`.
- Read again for every delete. Missing, unreadable or damaged reads as "only the owner", and the owner is asked about first, so a broken file never stops them.
- The delete reads the setting while it holds the lock every delete already takes (the membership writer). The save writes the file and then waits for that lock before it answers the owner. So after the owner sees "off", no delete by an admin lands any more.
- Folders, rooms with breakouts and "keep channels" are the same route and the same check.
- Breakout rooms closed by the person who opened them, and rooms removed because their creation failed, are not covered: they are not a choice to delete a channel.
- One switch, in the Channels section of the admin area. No password question.

## 3. Names that look like another account's

**Rule.** Refused by default. The owner can relax it to exact copies.

- Stored in `admin_policies.json` under `account_names` as `{"refuseLookAlikes": bool}`. Only a real `false` relaxes it.
- Read again before every write of a name.
- Relaxed never reaches the service bot's name or the owner's own name.
- Existing accounts are never renamed or locked out. The owner alone sees which ones look alike.
- No refusal says whose name it was. Relaxed, a look-alike of the owner's or the bot's name is answered like a copy.

## Settings and older versions

No WabiDB record changes. An older version ignores both new keys: there admins can delete channels again and look-alikes are refused.
