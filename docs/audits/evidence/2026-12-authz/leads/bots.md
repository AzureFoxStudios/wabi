LEAD GROUP bots

=== L06: a role assigned to a bot is honoured by moderation gates ===
state.has_role, is_owner and get_user_highest_role (core/crates/wabi-server/src/state.rs:~747-804) do not exclude bots; socket `assign-role` accepts a bot target because it only requires a non-empty password hash and bots have a dummy one (core/crates/wabi-server/src/socketio/wiring_handlers.rs:~337-338; api/bots.rs:~108-110). A bot holding Moderator then passes the has_role half of api/albums.rs:~239, api/forum.rs:~27, api/gallery.rs:~25, api/whiteboard_policy.rs:~154, channel_access.rs:~136 and the owner/admin shortcut in api/lore.rs:~308. Requires an admin to assign the role. Intended?

=== L07: Lore promote lets a bot post a chat message without the trigger rule or audit ===
`/api/messages` refuses bots (core/crates/wabi-server/src/api/messages.rs:~149) and `/api/bot/send-message` enforces the trigger rule, consent and audit (core/crates/wabi-server/src/api/bots.rs:~513-586). Lore promote writes a chat message as the caller with no is_bot check (core/crates/wabi-server/src/api/lore.rs:~894,1133-1142). Can a bot reach it (membership of both channels plus a Lore capability, default policy 'open')? Does promote also skip the encryption-pending / encrypted-room plaintext refusal, Live-room retention and timeouts that the normal send path enforces? Lore is behind cargo feature wabi-lore (in the `addons` bundle).

=== L08: the owner can enable unprompted bot posting inside a DM or group ===
`set_bot_channel_access` refuses Dm/GroupDm (core/crates/wabi-server/src/api/bots.rs:~270) but `handle_unprompted` (~295-328) has no such refusal, and the exception is cleared only by owner revoke. People can add a bot to a DM or group. Does this let the server owner make a bot post freely into a private conversation the owner is not in? What does authorize_bot_post still enforce there?
