# Moderation policy files and recovery

**Status:** current worktree; verify a disposable restart before deploying.

An Authority keeps local account/channel restrictions in `blacklist.txt` and Server Center rules, cases, privacy policy, staff and self-selected community role gates, member community role choices, and temporary join controls in `server_center.json` under its data directory. These files belong to that Authority. There is no Wabi-wide ban list.

## Damaged or older blacklist lines

The Authority now refuses to start when an existing blacklist file contains an unknown or malformed entry. Older versions could skip such lines. The startup error includes the line number; it does not delete or rewrite the file.

1. Stop the Authority and preserve a copy of the complete data directory, including both policy files and WabiDB. Confirm no process still uses that directory.
2. Copy `blacklist.txt` aside again before editing it. Inspect the reported line and decide what restriction the operator intended. Do not silently discard an unknown entry.
3. Keep each restriction on one line as `type|value|reason|expires_timestamp`. Use `0` for no expiry or a Unix timestamp in seconds. Supported types are `user` (positive numeric account ID), `ip` (one IPv4 or IPv6 address), `channel_ban` and `channel_timeout` (`channel_id:positive_user_id`). Comments begin with `#`.
4. Restart against the preserved data directory. If `server_center.json` is damaged, restore that file from a matching backup; do not replace it with an empty object to make the server boot.

What a `channel_timeout` line does (in `main` since 24 December 2026; the format is unchanged):

- A line on a community channel stops that account writing in **every** community channel, and keeps it out of voice rooms, until the line expires. This also holds for lines written by an older version, and for a line whose channel was deleted since.
- A line on a DM or group id applies only there.
- A line on the owner has no effect.
- Staff end all of an account's community lines together, from a report or from the member's profile. A line you add by hand has no record of who placed it, so on an administrator only the owner can end it. Lines a safety rule writes last at most 7 days; a longer number in an older rule is cut to 7 days.
- An older version reads the same lines as one channel each. After going back, a timed-out person can write in the other channels again.

`server_center.json` also keeps `memberActions`: who ended a member's timeouts from the profile, whom it was about and when, for the last 1000 times. An older version ignores the list and drops it the next time it saves that file. No restriction depends on it.

It also keeps `announcementAis` (since 28 December 2026, on the branch `feature/ai-announcements`): which AIs may post in which Announcement channel. An older version ignores it and drops it at its next save; then no AI posts there until staff pick it again.

The Authority writes blacklist changes with a temporary file and rename. Active bans and timed restrictions are checked from the loaded file after restart. A damaged file blocks admission rather than becoming an empty allowlist.

## IP restrictions

An `ip` entry denies HTTP and Socket.IO requests from the resolved client address. Without `WABI_TRUSTED_PROXIES`, the address is the direct socket peer and forwarding headers are ignored. When that setting names trusted proxy CIDRs, Wabi uses the rightmost untrusted address in `X-Forwarded-For`; configure only proxies you control. A tunnel or reverse proxy can make many people share one observed address. Check the address before adding an IP restriction; an IP address is a weak, shared signal and does not prove account identity.

Since it came into `main` on 24 December 2026 such a line cannot lock the owner out. The app and the sign-in still open from a blocked address, only the owner gets further, and for 15 minutes after a request of the signed-in owner the address is free for everybody (the log says so). Everybody else behind that address stays shut out, so a line for a proxy's address is still a mistake. Wabi warns in its log when it reads a line for an address of the machine itself or of a private network.

Account bans are local to this server. Temporary raid controls require invitations for new accounts and pause guest creation without retaining additional messages. Closing guest access, by turning guests off, choosing invite-only or closed admission, or starting raid controls, also signs out guests already inside: their sessions are revoked durably, their live connections are cut and their sign-in is not renewed. Whoever turns guests off, chooses invite-only or starts raid controls can instead give guests notice, for 1 to 60 minutes, with that one action: guests are told when they will be signed out and stay until then, while no new guest can join. The choice is not stored. A later notice never moves the time back, choosing "sign them out now" ends a running notice, and letting guests in again takes it back. Letting guests in again is the owner's to do, unless the owner allowed admins (Settings › Admin, "Admins can turn guest access on"; this since 24 December 2026; in versions before that any admin can). A closing nobody chose for (a hand-edited file, a restart) signs guests out at once, and a restart during a notice ends it. A server restarted while guest access is closed signs guests out at startup. A join setting that cannot be read counts as closed, so a damaged `admin_policies.json` signs every guest out. A guest account being created at the moment access closes is refused and given no sign-in. A relay (TURN) password already handed out stays valid until it runs out, and a call on the experimental LiveKit relay is asked to end only when both the Wabi server and the Media Node program are new enough (in `main` since 24 December 2026, never tried against a real LiveKit server; see `SHARED_MEDIA_NODE_SETUP.md`, section 4c). Since December 2026 (in `main` since 22 December 2026), a server that never saved a join setting counts as closed (owner answer 1), so it signs out every guest at its first start after the update; save "allow guests" first if guests should stay. Each restart while guest access is closed adds one revocation entry per remaining guest. Neither mechanism prevents determined evasion through another address or independently hosted Wabi server.

## Case evidence

A participant report explicitly stores one selected message snapshot for staff, up to 20,000 characters, which is as long as a message can be. The owner may remove it, and may choose a 1, 7, 30, or 90 day lifetime for snapshots in **new** reports; the default is manual removal. Automated safety flags store a message reference and rule details without a second content snapshot. Expiry clears the active Server Center snapshot, not old backups, event history, copies made by recipients, or text staff typed into comments. Maintain backup retention separately.
