LEAD GROUP socket-identity

=== L09: guest restrictions written as user_id <= 0 never fire ===
Guests have positive ids, so these checks do not exclude them: core/crates/wabi-server/src/socketio/media_reactions_signaling.rs:~316-317 (comment says guests cannot react) and ~389, voice_channels.rs:~609-612, messages.rs:~46, whiteboard_ops.rs:~172,270,374. For each, work out what restriction was intended (comments, docs/plans/2026-08-26-hard-temporary-guests.md, the REST twin) and whether a guest can now do it.

=== L10: message edit and delete decide authorship by username ===
`delete-message` (core/crates/wabi-server/src/socketio/messages.rs:~462-470) and `edit-message` (core/crates/wabi-server/src/socketio/group_members_messages.rs:~80-95) compare a username string. Can usernames be changed or reused — a rename endpoint, a guest row reaped and its name taken by a new guest, a deleted account's name re-registered, case or unicode variants? If so, can someone edit or delete another person's old messages? Is SioIdentity.username a connect-time snapshot that can go stale?
