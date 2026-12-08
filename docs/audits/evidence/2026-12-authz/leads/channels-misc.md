LEAD GROUP channels-misc

=== L27: legacy min_role join gate ranks moderator equal to member and counts guests as Member ===
`join_channel` reads a raw min_role field and compares via get_user_highest_role (core/crates/wabi-server/src/api/channels.rs:~509-556, esp. 542-552), where a guest reads as 'Member' and config admins read as 'Member'; core/crates/wabi-server/src/socketio/channel_ops.rs:~126-127 uses the same helper as a gate. Can a guest join a channel whose min_role is member or moderator? Is the legacy field still settable, and how does it interact with the Server Center gate in channel_access::channel_role_allows?
