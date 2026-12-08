LEAD GROUP lore-tokens

=== L15: Lore signed download URL: revision is not signed and identity comes from the query ===
The signed URL HMAC covers channel|uid|path|expires (core/crates/wabi-server/src/api/lore.rs:~21-28) but `revision` is a separate unsigned query parameter (~2271-2273); identity is the query uid, overriding any header credential (~2317-2343); the URL outlives logout or token rotation for up to an hour. Does an unsigned revision let the holder read content they could not otherwise (history the member was not meant to see, a file since deleted)? Any path normalisation that makes one signature cover another file?

=== L16: LoreWriteUser does not mean write permission for JWT or bot callers ===
For JWT and Bot credentials the extractor skips the write flag and channel binding (core/crates/wabi-server/src/api/lore_auth.rs:~61-63, 109-150). Check every handler that takes LoreWriteUser or LoreReadUser in core/crates/wabi-server/src/api/lore.rs: does each call ensure_channel_member AND the right can_lore capability before reading or mutating? Report any that relies on the extractor alone.

=== L18: service-access grants: stale ids and a separate admin calculation ===
core/crates/wabi-server/src/api/service_access.rs: effective_role re-derives admin from admin_user_ids / stored role instead of state.is_admin (~113-131); stale service and member ids are kept (~238-259), so a re-used service id may inherit old grants; PUT /api/admin/service-access has no step-up. Can any account reach a service it was not granted, or keep access after removal?
