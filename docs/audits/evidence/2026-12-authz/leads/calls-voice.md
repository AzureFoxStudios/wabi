LEAD GROUP calls-voice

=== L11: call signalling reaches any account before they answer ===
`call-initiate` targets any existing account with no DM, friend, block or guest check (core/crates/wabi-server/src/socketio/direct_calls.rs:~311-329) and records dm_link_remember, which satisfies channel-less `signaling_consent` (core/crates/wabi-server/src/socketio/media_reactions_signaling.rs:~440-484) before the callee answers; `p2p-offer/-answer/-ice-candidate` need no relationship at all (p2p_account_target ~1047-1051). What can a stranger (including a guest) deliver to a victim's client — SDP, ICE candidates — and is a block list (api/privacy.rs, friends) enforced anywhere on these paths? Ringing any account is documented as deliberate; the question is signalling payloads and blocks.

=== L12: voice relocation skips the voice policy that voice-channel-join enforces ===
`move-user-to-breakout` / `move-user-to-voice-channel` mutate the roster (core/crates/wabi-server/src/socketio/breakout_ops.rs:~52-173) without the policy / capacity / entry-mode path of `voice-channel-join` (core/crates/wabi-server/src/socketio/voice_channels.rs:~16-21,78-116; socketio/voice_media_policy.rs; api/voice_policy.rs). Self-move is allowed (tests/realtime_security_contract.rs:~466-532). Can an ordinary member move themselves into a voice channel whose policy would refuse their join?

=== L13: whiteboard desktop_only is decided by a client-declared field ===
`whiteboard:join` trusts a client-supplied clientClass to apply the desktop_only policy (core/crates/wabi-server/src/socketio/whiteboard_ops.rs:~213-221); the cursor event relays client-supplied username and colour (~463-475). Is desktop_only a permission or a UX hint (api/whiteboard_policy.rs, docs)? Can the cursor relay impersonate another member's name to others in the board room?
