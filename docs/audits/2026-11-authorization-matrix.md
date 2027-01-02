# Wabi authorization matrix — 2026-11-03 backend security audit

> **Generated, do not hand-edit.** Regenerate with
> `python3 scripts/security/generate_authz_matrix.py`.
> Source of truth: `core/crates/wabi-server/src/api/routes.rs`
> (HTTP nests), each module's `routes()` (` .route(...)` calls), and
> `core/crates/wabi-server/src/socketio/wiring.rs` (Socket.IO events).

## How to read the guard column

The `Guard evidence` column is derived from tokens in the handler's
signature/body, not from a claim that the guard is sufficient. `REVIEW`
means no handler-level guard token was found: those rows are the ones a
reviewer must adjudicate by hand. Every HTTP request also passes through
the router-level layers in `app_router.rs` (rate limiting, IP deny, JSON
body budget, `RequestBodyLimitLayer`/`DefaultBodyLimit`, CORS,
compression, tracing); those are *not* authorization and are not counted
as a guard. Socket.IO connections pass the namespace middleware in
`wiring.rs` (`SioIdentity` + bearer/revocation checks) before any event
handler runs.

September's boundary passes (channel access, call admission, call state,
Lore credentials) established `channel_access::require_access` as the
shared REST/Socket.IO channel policy. October's new surface is the
`game:*` family; see the audit report for its per-event adjudication.

## HTTP routes (467 declarations; 426 under `api/`)

Rows marked `other` come from `app_router.rs` (operational endpoints),
the helper and inbox binaries and `socket.rs`, plus test-fixture
routers in `anchor.rs`, `rate_limit.rs`, `bot_delivery.rs`,
`checkpoint_jobs.rs` and `helper_client.rs`. They are listed so the
inventory is complete; the `Guard evidence` column is a static token
scan, not a claim that a fixture router is production-exposed.

| Source | Scope | Prefix | Path | Method(s) | Handler | Guard evidence |
| --- | --- | --- | --- | --- | --- | --- |
| `core/crates/wabi-server/src/api/addons.rs:474` | API | `/addons` | `/` | GET | `list_addons` | AuthUser bearer |
| `core/crates/wabi-server/src/api/addons.rs:477` | API | `/addons` | `/{id}` | GET | `get_addon` | AuthUser bearer |
| `core/crates/wabi-server/src/api/addons.rs:479` | API | `/addons` | `/{id}/switch` | POST | `switch_addon` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/admin.rs:1229` | API | `/admin` | `/policies/{key}` | GET/POST | `get_policy, save_policy` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/admin.rs:1230` | API | `/admin` | `/bots-paused/waiting` | GET | `bots_paused_waiting` | admin_auth (legacy admin extractor), owner |
| `core/crates/wabi-server/src/api/admin.rs:1231` | API | `/admin` | `/compression-config` | GET | `get_compression_config` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/admin.rs:1232` | API | `/admin` | `/compression-metrics` | GET | `get_compression_metrics` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/admin.rs:1233` | API | `/admin` | `/compression-metrics/reset` | POST | `reset_compression_metrics` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/admin.rs:1237` | API | `/admin` | `/runtime-guardrails` | GET | `get_runtime_guardrails` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/admin.rs:1238` | API | `/admin` | `/network-health` | GET | `super::network_health::get` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/admin.rs:1239` | API | `/admin` | `/server-rules` | GET | `super::server_rules::get` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/admin.rs:1240` | API | `/admin` | `/server-rules/start-again` | POST | `start_file_again` | admin_auth (legacy admin extractor), owner |
| `core/crates/wabi-server/src/api/admin.rs:1241` | API | `/admin` | `/payments/blocks` | GET/POST | `list_payment_blocks, create_payment_block` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/admin.rs:1245` | API | `/admin` | `/payments/blocks/{user_id}` | DELETE | `clear_payment_block` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/admin.rs:1246` | API | `/admin` | `/stats` | GET | `get_dashboard_stats` | admin_auth (legacy admin extractor), owner |
| `core/crates/wabi-server/src/api/admin.rs:1247` | API | `/admin` | `/revoke/user` | POST | `revoke_user` | admin_auth (legacy admin extractor), owner |
| `core/crates/wabi-server/src/api/admin.rs:1248` | API | `/admin` | `/revoke/all` | POST | `revoke_all` | admin_auth (legacy admin extractor), owner |
| `core/crates/wabi-server/src/api/admin.rs:1249` | API | `/admin` | `/revoke/token` | POST | `revoke_token` | admin_auth (legacy admin extractor), owner |
| `core/crates/wabi-server/src/api/admin.rs:1250` | API | `/admin` | `/transfer-ownership` | POST | `transfer_ownership` | admin_auth (legacy admin extractor), owner |
| `core/crates/wabi-server/src/api/admin.rs:1251` | API | `/admin` | `/recovery-codes` | GET/POST | `unused_recovery_codes, recovery_codes` | admin_auth (legacy admin extractor), owner |
| `core/crates/wabi-server/src/api/admin.rs:1252` | API | `/admin` | `/users/reset-password` | POST | `reset_user_password` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/admin.rs:1253` | API | `/admin` | `/users/password-resets` | GET | `super::staff_resets::list` | AuthUser bearer |
| `core/crates/wabi-server/src/api/admin.rs:1254` | API | `/admin` | `/users/clear-login-lockout` | POST | `clear_login_lockout` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/admin.rs:1255` | API | `/admin` | `/users/name-clashes` | GET | `list_name_clashes` | admin_auth (legacy admin extractor), owner |
| `core/crates/wabi-server/src/api/admin.rs:1256` | API | `/admin` | `/uploads/revoke` | POST | `revoke_upload` | channel_access module, admin_auth (legacy admin extractor), owner, gate |
| `core/crates/wabi-server/src/api/admin.rs:1257` | API | `/admin` | `/uploads` | GET | `list_uploads` | admin_auth (legacy admin extractor), owner |
| `core/crates/wabi-server/src/api/admin.rs:1258` | API | `/admin` | `/jobs/dead-lettered` | GET | `list_dead_lettered` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/admin.rs:1259` | API | `/admin` | `/jobs/{job_id}/requeue` | POST | `requeue_job` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/ai_connect.rs:60` | API | `/ai-connections` | `/` | POST | `create` | AuthUser bearer |
| `core/crates/wabi-server/src/api/ai_connect.rs:61` | API | `/ai-connections` | `/server` | GET/POST | `list_server, create_server` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/ai_connect.rs:62` | API | `/ai-connections` | `/limits` | GET | `limits` | AuthUser bearer |
| `core/crates/wabi-server/src/api/ai_connect.rs:63` | API | `/ai-connections` | `/project/{channel_id}` | GET | `list` | AuthUser bearer |
| `core/crates/wabi-server/src/api/ai_connect.rs:64` | API | `/ai-connections` | `/{id}/review` | POST | `review` | AuthUser bearer |
| `core/crates/wabi-server/src/api/ai_connect.rs:65` | API | `/ai-connections` | `/{id}/allow` | POST | `allow` | AuthUser bearer |
| `core/crates/wabi-server/src/api/ai_connect.rs:66` | API | `/ai-connections` | `/{id}/move` | POST | `move_here` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/ai_connect.rs:67` | API | `/ai-connections` | `/{id}/remove` | POST | `remove` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/ai_list.rs:45` | API | `(nested)` | `/` | GET | `list` | AuthUser bearer |
| `core/crates/wabi-server/src/api/ai_list.rs:46` | API | `(nested)` | `/rights` | POST | `set_rights` | AuthUser bearer, owner, membership gate, gate |
| `core/crates/wabi-server/src/api/ai_list.rs:47` | API | `(nested)` | `/name` | POST | `rename` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/ai_list.rs:48` | API | `(nested)` | `/disconnect` | POST | `disconnect_ai` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/albums.rs:119` | API | `/albums` | `/` | GET/POST | `list_albums, create_album` | AuthUser bearer, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/albums.rs:120` | API | `/albums` | `/{id}` | GET/DELETE | `get_album, delete_album` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/albums.rs:121` | API | `/albums` | `/{id}/items` | GET/POST | `list_items, add_item` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/albums.rs:122` | API | `/albums` | `/{id}/items/reorder` | PUT | `reorder_items` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/albums.rs:123` | API | `/albums` | `/{id}/items/{item_id}` | DELETE | `delete_item` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/albums.rs:124` | API | `/albums` | `/{id}/items/{item_id}/spoiler` | PUT | `set_item_spoiler` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/albums.rs:125` | API | `/albums` | `/{id}/items/{item_id}/words` | PUT | `set_item_words` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/albums.rs:126` | API | `/albums` | `/{id}/featured` | PUT | `set_featured` | AuthUser bearer |
| `core/crates/wabi-server/src/api/auth.rs:111` | API | `/auth` | `/register` | POST | `handle_register` | AuthUser (body), owner |
| `core/crates/wabi-server/src/api/auth.rs:112` | API | `/auth` | `/login` | POST | `handle_login` | AuthUser (body), authentication helper |
| `core/crates/wabi-server/src/api/auth.rs:113` | API | `/auth` | `/guest` | POST | `handle_guest` | AuthUser (body) |
| `core/crates/wabi-server/src/api/auth.rs:114` | API | `/auth` | `/logout` | POST | `handle_logout` | authentication helper |
| `core/crates/wabi-server/src/api/auth.rs:115` | API | `/auth` | `/refresh` | POST | `handle_refresh` | AuthUser (body), authentication helper |
| `core/crates/wabi-server/src/api/auth.rs:116` | API | `/auth` | `/recover` | POST | `handle_recover` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/auth.rs:117` | API | `/auth` | `/change-password` | POST | `handle_change_password` | AuthUser bearer |
| `core/crates/wabi-server/src/api/auth.rs:121` | API | `/auth` | `/stepup` | POST | `handle_stepup` | AuthUser bearer, authentication helper |
| `core/crates/wabi-server/src/api/auth.rs:122` | API | `/auth` | `/turn-credentials` | POST | `handle_turn_credentials` | AuthUser bearer |
| `core/crates/wabi-server/src/api/blobs.rs:88` | API | `/blobs` | `/upload` | POST | `upload_blob` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/blobs.rs:89` | API | `/blobs` | `/` | GET | `list_blobs` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/blobs.rs:90` | API | `/blobs` | `/{hash}` | GET | `download_blob` | AuthUser bearer |
| `core/crates/wabi-server/src/api/blobs.rs:91` | API | `/blobs` | `/{hash}/meta` | GET | `blob_meta` | AuthUser bearer |
| `core/crates/wabi-server/src/api/boosters.rs:184` | API | `/boosters` | `/status` | GET | `status` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/boosters.rs:185` | API | `/boosters` | `/admin` | GET | `admin` | authentication helper, gate |
| `core/crates/wabi-server/src/api/boosters.rs:186` | API | `/boosters` | `/policy` | PUT | `policy` | owner, gate |
| `core/crates/wabi-server/src/api/boosters.rs:187` | API | `/boosters` | `/sessions` | POST | `start` | AuthUser bearer |
| `core/crates/wabi-server/src/api/boosters.rs:188` | API | `/boosters` | `/sessions/{id}` | DELETE | `stop` | AuthUser bearer |
| `core/crates/wabi-server/src/api/boosters.rs:189` | API | `/boosters` | `/sessions/{id}/heartbeat` | POST | `heartbeat` | AuthUser bearer |
| `core/crates/wabi-server/src/api/boosters.rs:190` | API | `/boosters` | `/sessions/{id}/offers` | GET | `offers` | AuthUser bearer |
| `core/crates/wabi-server/src/api/boosters.rs:191` | API | `/boosters` | `/file` | POST | `file` | AuthUser bearer |
| `core/crates/wabi-server/src/api/boosters.rs:192` | API | `/boosters` | `/tickets` | POST | `offer` | AuthUser bearer |
| `core/crates/wabi-server/src/api/boosters.rs:193` | API | `/boosters` | `/tickets/{id}` | GET | `ticket` | AuthUser bearer |
| `core/crates/wabi-server/src/api/boosters.rs:194` | API | `/boosters` | `/tickets/{id}/answer` | POST | `answer` | AuthUser bearer |
| `core/crates/wabi-server/src/api/boosters.rs:195` | API | `/boosters` | `/tickets/{id}/receipt` | POST | `receipt` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/bot_hooks.rs:42` | API | `(nested)` | `/addresses` | POST | `create` | AuthUser bearer |
| `core/crates/wabi-server/src/api/bot_hooks.rs:43` | API | `(nested)` | `/addresses/renew` | POST | `renew` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/bot_hooks.rs:44` | API | `(nested)` | `/addresses/try` | POST | `try_it` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/bot_hooks.rs:50` | API | `(nested)` | `/hooks/{id}/{secret}` | POST | `post_plain` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/bot_hooks.rs:51` | API | `(nested)` | `/hooks/{id}/{secret}/github` | POST | `post_github` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/bot_sponsors.rs:33` | API | `(nested)` | `/sponsor` | POST | `mark` | AuthUser bearer, owner, membership gate, gate |
| `core/crates/wabi-server/src/api/bot_sponsors.rs:34` | API | `(nested)` | `/sponsor/share` | POST | `share` | AuthUser bearer, owner, membership gate, gate |
| `core/crates/wabi-server/src/api/bot_sponsors.rs:35` | API | `(nested)` | `/sponsors` | GET | `list` | AuthUser bearer |
| `core/crates/wabi-server/src/api/bot_sponsors.rs:36` | API | `(nested)` | `/sponsors/reset` | POST | `reset` | AuthUser bearer, owner, membership gate, gate |
| `core/crates/wabi-server/src/api/bots.rs:66` | API | `/bot` | `/create` | POST | `handle_create` | AuthUser bearer, owner, membership gate, gate |
| `core/crates/wabi-server/src/api/bots.rs:67` | API | `/bot` | `/rotate` | POST | `handle_rotate` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/bots.rs:68` | API | `/bot` | `/disable` | POST | `handle_disable` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/bots.rs:69` | API | `/bot` | `/project-access` | POST | `handle_project_access` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/bots.rs:73` | API | `/bot` | `/channel-access` | GET/POST | `handle_list_channel_access, handle_channel_access` | AuthUser bearer, channel_access module, owner |
| `core/crates/wabi-server/src/api/bots.rs:77` | API | `/bot` | `/keys-after-handover` | GET | `handle_keys_after_handover` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/bots.rs:78` | API | `/bot` | `/keys-after-handover/known` | POST | `handle_keys_known` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/bots.rs:79` | API | `/bot` | `/unprompted` | POST | `handle_unprompted` | AuthUser bearer, channel_access module, owner, membership gate, gate |
| `core/crates/wabi-server/src/api/bots.rs:80` | API | `/bot` | `/audit` | GET | `handle_audit` | AuthUser bearer, channel_access module, owner |
| `core/crates/wabi-server/src/api/bots.rs:81` | API | `/bot` | `/list` | GET | `handle_list_bots` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/bots.rs:82` | API | `/bot` | `/rooms` | GET | `handle_list_own_rooms` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/bots.rs:83` | API | `/bot` | `/send-message` | POST | `handle_send_message` | AuthUser bearer |
| `core/crates/wabi-server/src/api/bots.rs:84` | API | `/bot` | `/may-answer` | GET | `handle_may_answer` | AuthUser bearer |
| `core/crates/wabi-server/src/api/bots.rs:85` | API | `/bot` | `/inbox` | GET | `handle_inbox` | AuthUser bearer |
| `core/crates/wabi-server/src/api/bots.rs:86` | API | `/bot` | `/commands` | GET/PUT | `handle_put_commands, handle_get_commands` | AuthUser bearer |
| `core/crates/wabi-server/src/api/bots.rs:87` | API | `/bot` | `/channel-commands` | GET | `handle_channel_commands` | AuthUser bearer |
| `core/crates/wabi-server/src/api/bots.rs:88` | API | `/bot` | `/picture` | POST | `handle_picture` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/cad.rs:63` | API | `/cad` | `/capabilities` | GET | `capabilities` | AuthUser bearer |
| `core/crates/wabi-server/src/api/cad.rs:64` | API | `/cad` | `/dwg-to-dxf` | POST | `convert_dwg_to_dxf` | AuthUser bearer |
| `core/crates/wabi-server/src/api/calls.rs:21` | API | `/calls` | `/sessions` | POST | `create_session` | AuthUser bearer |
| `core/crates/wabi-server/src/api/calls.rs:22` | API | `/calls` | `/sessions/{id}` | GET | `get_session` | AuthUser bearer |
| `core/crates/wabi-server/src/api/calls.rs:23` | API | `/calls` | `/sessions/{id}/join` | POST | `join_session` | AuthUser bearer |
| `core/crates/wabi-server/src/api/calls.rs:24` | API | `/calls` | `/sessions/{id}/leave` | POST | `leave_session` | AuthUser bearer |
| `core/crates/wabi-server/src/api/calls.rs:25` | API | `/calls` | `/sessions/{id}/end` | POST | `end_session` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/calls.rs:26` | API | `/calls` | `/sessions/{id}/signals` | GET/POST | `emit_signal, list_signals` | AuthUser bearer |
| `core/crates/wabi-server/src/api/calls.rs:30` | API | `/calls` | `/sessions/{id}/participants` | GET | `list_participants` | AuthUser bearer |
| `core/crates/wabi-server/src/api/channels.rs:74` | API | `/channels` | `/` | GET | `list_channels` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/channels.rs:75` | API | `/channels` | `/` | POST | `create_channel` | AuthUser bearer, channel_access module, owner, role, membership gate, gate |
| `core/crates/wabi-server/src/api/channels.rs:76` | API | `/channels` | `/{id}` | GET | `get_channel` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/channels.rs:77` | API | `/channels` | `/{id}` | PATCH | `update_channel` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/channels.rs:78` | API | `/channels` | `/{id}` | DELETE | `delete_channel` | AuthUser bearer, channel policy, channel_access module, owner, membership gate, gate |
| `core/crates/wabi-server/src/api/channels.rs:79` | API | `/channels` | `/ai-states` | GET | `super::room_ai_accounts::states` | AuthUser bearer, channel policy, membership gate, gate |
| `core/crates/wabi-server/src/api/channels.rs:80` | API | `/channels` | `/{id}/ai-accounts` | GET | `super::room_ai_accounts::accounts` | AuthUser bearer, channel policy, membership gate, gate |
| `core/crates/wabi-server/src/api/channels.rs:81` | API | `/channels` | `/{id}/join` | POST | `join_channel` | AuthUser bearer |
| `core/crates/wabi-server/src/api/channels.rs:82` | API | `/channels` | `/{id}/retention` | GET/PUT | `get_channel_retention_epochs, set_channel_retention` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/channels.rs:83` | API | `/channels` | `/{channel_id}/reactions` | GET | `list_channel_reactions` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/community.rs:16` | API | `/community` | `/roster` | GET/PUT | `get_roster, put_roster` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/community_setup.rs:36` | API | `(nested)` | `/` | GET | `status` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/community_setup.rs:37` | API | `(nested)` | `/preview` | POST | `preview` | AuthUser bearer, channel_access module, owner |
| `core/crates/wabi-server/src/api/community_setup.rs:38` | API | `(nested)` | `/apply` | POST | `apply` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/community_setup.rs:39` | API | `(nested)` | `/resume` | POST | `resume` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/community_setup.rs:40` | API | `(nested)` | `/abandon` | POST | `abandon` | AuthUser bearer, owner, membership gate, gate |
| `core/crates/wabi-server/src/api/conversation_bots.rs:150` | API | `/conversation-bot-workspace` | `/{channel_id}` | GET/PUT | `read, change` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/conversation_notes.rs:56` | API | `/conversation-notes` | `/{channel_id}` | GET/POST | `list_notes, create_note` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/conversation_notes.rs:57` | API | `/conversation-notes` | `/{channel_id}/{note_id}` | PUT/DELETE | `update_note, delete_note` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/downtime.rs:23` | API | `/downtime` | `/` | PUT/DELETE | `announce, call_off` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/e2ee.rs:307` | API | `/e2ee` | `/devices` | GET/POST | `list_my_devices, register_device` | AuthUser bearer |
| `core/crates/wabi-server/src/api/e2ee.rs:308` | API | `/e2ee` | `/devices/{device_id}` | DELETE | `revoke_device` | AuthUser bearer |
| `core/crates/wabi-server/src/api/e2ee.rs:309` | API | `/e2ee` | `/channels/{channel_id}` | GET | `room_status` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/e2ee.rs:310` | API | `/e2ee` | `/channels/{channel_id}/enable` | POST | `enable_room` | AuthUser bearer |
| `core/crates/wabi-server/src/api/e2ee.rs:311` | API | `/e2ee` | `/channels/{channel_id}/rekey` | POST | `rekey_room` | AuthUser bearer |
| `core/crates/wabi-server/src/api/e2ee.rs:312` | API | `/e2ee` | `/channels/{channel_id}/allow-server-readable` | POST | `allow_server_readable` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/e2ee.rs:313` | API | `/e2ee` | `/channels/{channel_id}/albums-agreement` | POST | `set_albums_agreement` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/emoji.rs:264` | API | `/emoji` | `/upload` | POST | `upload_emoji` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/field.rs:226` | API | `/field` | `/capability` | GET | `pilot_disabled` | AuthUser bearer |
| `core/crates/wabi-server/src/api/field.rs:233` | API | `/field` | `/capability` | GET | `pilot_capability` | AuthUser bearer |
| `core/crates/wabi-server/src/api/field.rs:234` | API | `/field` | `/sessions` | GET/POST | `list_sessions, create_session` | AuthUser bearer |
| `core/crates/wabi-server/src/api/field.rs:235` | API | `/field` | `/sessions/{session_id}` | GET | `get_session` | AuthUser bearer |
| `core/crates/wabi-server/src/api/field.rs:236` | API | `/field` | `/sessions/{session_id}/consent` | POST | `consent` | AuthUser bearer |
| `core/crates/wabi-server/src/api/field.rs:237` | API | `/field` | `/sessions/{session_id}/checkins` | POST | `checkin` | AuthUser bearer |
| `core/crates/wabi-server/src/api/field.rs:238` | API | `/field` | `/sessions/{session_id}/checkins/{checkin_id}/ack` | POST | `acknowledge` | AuthUser bearer |
| `core/crates/wabi-server/src/api/field.rs:242` | API | `/field` | `/sessions/{session_id}/leave` | POST | `leave` | AuthUser bearer |
| `core/crates/wabi-server/src/api/field.rs:243` | API | `/field` | `/sessions/{session_id}/participants/{user_id}/revoke` | POST | `revoke` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/field.rs:247` | API | `/field` | `/sessions/{session_id}/end` | POST | `end_session` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/file_offers.rs:148` | API | `/file-offers` | `/me` | GET/PUT | `read, change` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/following.rs:24` | API | `/following` | `/poll` | POST | `poll` | AuthUser bearer, channel policy, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/forum.rs:69` | API | `/forum` | `/{channel_id}/threads` | GET/POST | `list_threads, create_thread` | AuthUser bearer |
| `core/crates/wabi-server/src/api/forum.rs:73` | API | `/forum` | `/{channel_id}/threads/{thread_id}/posts` | GET/POST | `list_posts, create_post` | AuthUser bearer |
| `core/crates/wabi-server/src/api/forum.rs:77` | API | `/forum` | `/{channel_id}/threads/{thread_id}/posts/{post_id}` | PUT/DELETE | `update_post, delete_post` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/forum.rs:81` | API | `/forum` | `/{channel_id}/threads/{thread_id}/posts/{post_id}/vote` | POST | `vote_post` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/forum.rs:85` | API | `/forum` | `/{channel_id}/threads/{thread_id}/posts/{post_id}/solution` | POST | `mark_solution` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/forum.rs:89` | API | `/forum` | `/{channel_id}/extras` | GET | `super::forum_extras::read` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/forum.rs:90` | API | `/forum` | `/{channel_id}/labels` | PUT | `super::forum_extras::set_labels` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/forum.rs:91` | API | `/forum` | `/{channel_id}/threads/{thread_id}/posts/{post_id}/award` | POST | `super::forum_extras::give` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/forum.rs:95` | API | `/forum` | `/{channel_id}/awards/{award_id}` | DELETE | `super::forum_extras::take_off` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/friends.rs:24` | API | `/friends` | `/` | GET | `list` | AuthUser bearer |
| `core/crates/wabi-server/src/api/friends.rs:25` | API | `/friends` | `/requests` | POST | `request` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/friends.rs:26` | API | `/friends` | `/requests/{id}/accept` | POST | `accept` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/friends.rs:27` | API | `/friends` | `/requests/{id}` | DELETE | `cancel_or_decline` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/friends.rs:28` | API | `/friends` | `/{user_id}` | DELETE | `remove` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/gallery.rs:54` | API | `/gallery` | `/{channel_id}/works` | GET/POST | `list_works, upload_work` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/gallery.rs:58` | API | `/gallery` | `/{channel_id}/works/{work_id}` | GET/PUT/DELETE | `get_work, edit_work, delete_work` | AuthUser bearer |
| `core/crates/wabi-server/src/api/gallery.rs:64` | API | `/gallery` | `/{channel_id}/works/{work_id}/feedback` | GET/POST | `list_feedback, add_feedback` | AuthUser bearer |
| `core/crates/wabi-server/src/api/gallery.rs:68` | API | `/gallery` | `/{channel_id}/works/{work_id}/feedback/{feedback_id}` | DELETE | `delete_feedback` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/games.rs:15` | API | `/games` | `/me` | GET/PUT | `me, save` | AuthUser bearer |
| `core/crates/wabi-server/src/api/games.rs:16` | API | `/games` | `/profile/{id}` | GET | `profile` | AuthUser bearer |
| `core/crates/wabi-server/src/api/games.rs:17` | API | `/games` | `/match` | POST | `matches` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/games.rs:18` | API | `/games` | `/members/{channel_id}` | GET | `members` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/games.rs:19` | API | `/games` | `/search` | GET | `super::game_art::search` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/games.rs:23` | API | `/games` | `/cover/{app}` | GET | `super::game_art::cover` | AuthUser bearer |
| `core/crates/wabi-server/src/api/games.rs:24` | API | `/games` | `/achievement/{app}/{file}` | GET | `super::game_art::icon` | AuthUser bearer |
| `core/crates/wabi-server/src/api/incidents.rs:15` | API | `/incidents` | `/{channel_id}` | GET/POST | `list_incidents, create_incident` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/incidents.rs:16` | API | `/incidents` | `/{channel_id}/{incident_id}` | GET/PUT | `get_incident, update_incident` | AuthUser bearer |
| `core/crates/wabi-server/src/api/incidents.rs:20` | API | `/incidents` | `/{channel_id}/{incident_id}/resolve` | POST | `resolve_incident` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/invites.rs:204` | API | `/invites` | `/` | GET/POST | `list, create` | AuthUser bearer |
| `core/crates/wabi-server/src/api/invites.rs:205` | API | `/invites` | `/{id}` | DELETE | `revoke` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/jobs.rs:98` | API | `/jobs` | `/` | GET/POST | `list_jobs, submit_job` | AuthUser bearer, admin |
| `core/crates/wabi-server/src/api/jobs.rs:99` | API | `/jobs` | `/claim` | POST | `claim_job` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/jobs.rs:100` | API | `/jobs` | `/{job_id}/result` | POST | `report_result` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/jobs.rs:101` | API | `/jobs` | `/{job_id}/cancel` | POST | `cancel_job` | AuthUser bearer, admin |
| `core/crates/wabi-server/src/api/lan.rs:78` | API | `/lan` | `/discover` | GET | `get_lan_discover` | AuthUser bearer |
| `core/crates/wabi-server/src/api/lan.rs:79` | API | `/lan` | `/route` | GET | `get_lan_route` | AuthUser bearer |
| `core/crates/wabi-server/src/api/lore.rs:509` | API | `(nested)` | `/repos` | POST | `create_repo` | AuthUser bearer, gate |
| `core/crates/wabi-server/src/api/lore.rs:510` | API | `(nested)` | `/repos/import` | POST | `import_repo` | AuthUser bearer, gate |
| `core/crates/wabi-server/src/api/lore.rs:511` | API | `(nested)` | `/repos/{channel_id}/link` | POST | `link_repo` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/lore.rs:512` | API | `(nested)` | `/repos/{channel_id}` | GET/DELETE/PATCH | `get_repo, update_repo, delete_repo` | channel_access module |
| `core/crates/wabi-server/src/api/lore.rs:518` | API | `(nested)` | `/repos/{channel_id}/external` | POST | `register_external_mirror` | AuthUser bearer |
| `core/crates/wabi-server/src/api/lore.rs:522` | API | `(nested)` | `/repos/{channel_id}/mirror/refresh` | POST | `refresh_mirror_cache` | AuthUser bearer |
| `core/crates/wabi-server/src/api/lore.rs:526` | API | `(nested)` | `/repos/{channel_id}/snapshot` | POST | `snapshot` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/lore.rs:530` | API | `(nested)` | `/repos/{channel_id}/change-sets` | POST | `change_set` | channel_access module |
| `core/crates/wabi-server/src/api/lore.rs:532` | API | `(nested)` | `/repos/{channel_id}/files` | GET | `list_files` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/lore.rs:533` | API | `(nested)` | `/repos/{channel_id}/archive` | GET | `repo_archive` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/lore.rs:537` | API | `(nested)` | `/repos/{channel_id}/files/{*path}` | GET/PUT/DELETE | `upload_file, download_file, delete_file` | channel_access module, gate |
| `core/crates/wabi-server/src/api/lore.rs:544` | API | `(nested)` | `/repos/{channel_id}/manifest` | GET | `repo_manifest` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/lore.rs:548` | API | `(nested)` | `/repos/{channel_id}/changes` | GET | `repo_changes` | channel_access module |
| `core/crates/wabi-server/src/api/lore.rs:553` | API | `(nested)` | `/repos/{channel_id}/connect-tokens` | GET/POST | `mint_connect_token, list_connect_tokens` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/lore.rs:557` | API | `(nested)` | `/repos/{channel_id}/connect-tokens/{token_hash}` | DELETE | `revoke_connect_token` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/lore.rs:562` | API | `(nested)` | `/repos/{channel_id}/lock/{*path}` | POST/DELETE | `lock_file, unlock_file` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/lore.rs:566` | API | `(nested)` | `/repos/{channel_id}/history/{*path}` | GET | `file_level_history` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/lore.rs:570` | API | `(nested)` | `/repos/{channel_id}/diff/{*path}` | GET | `file_diff` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/lore.rs:575` | API | `(nested)` | `/repos/{channel_id}/signed-url` | GET | `signed_download_url` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/lore.rs:580` | API | `(nested)` | `/repos/{channel_id}/history` | GET | `repo_history` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/lore.rs:585` | API | `(nested)` | `/repos/{channel_id}/branches` | GET/POST | `list_branches, create_branch` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/lore.rs:589` | API | `(nested)` | `/repos/{channel_id}/branches/{branch_name}/merge` | POST | `merge_branch` | AuthUser bearer |
| `core/crates/wabi-server/src/api/lore.rs:594` | API | `(nested)` | `/repos/{channel_id}/review/{branch_name}/approve` | POST | `approve_review_branch` | AuthUser bearer |
| `core/crates/wabi-server/src/api/lore.rs:598` | API | `(nested)` | `/repos/{channel_id}/review/{branch_name}/reject` | POST | `reject_review_branch` | AuthUser bearer |
| `core/crates/wabi-server/src/api/lore.rs:603` | API | `(nested)` | `/binding/{channel_id}` | GET/PUT/DELETE | `get_binding, set_binding, delete_binding` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/lore.rs:610` | API | `(nested)` | `/promote/from-message` | POST | `promote_from_message` | AuthUser bearer, channel_access module, gate |
| `core/crates/wabi-server/src/api/lore.rs:614` | API | `(nested)` | `/promotes/{message_id}` | GET | `promotes_for_message` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/lore.rs:619` | API | `(nested)` | `/guest-access` | GET | `guest_access` | AuthUser bearer |
| `core/crates/wabi-server/src/api/lore.rs:620` | API | `(nested)` | `/my-access` | GET | `my_access` | AuthUser bearer |
| `core/crates/wabi-server/src/api/lore.rs:621` | API | `(nested)` | `/health` | GET | `health_check` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/lore.rs:623` | API | `(nested)` | `/recordings` | GET/POST | `recordings_room, upload_recording` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/lore_backup.rs:359` | API | `(nested)` | `/repos/{channel_id}/backup` | GET/PUT/DELETE | `show, set_up, remove` | AuthUser bearer |
| `core/crates/wabi-server/src/api/lore_backup.rs:360` | API | `(nested)` | `/repos/{channel_id}/backup/run` | POST | `start` | AuthUser bearer |
| `core/crates/wabi-server/src/api/lore_backup.rs:361` | API | `(nested)` | `/repos/{channel_id}/backup/versions` | GET | `versions` | AuthUser bearer |
| `core/crates/wabi-server/src/api/lore_backup.rs:362` | API | `(nested)` | `/repos/{channel_id}/backup/restore` | POST | `restore` | AuthUser bearer |
| `core/crates/wabi-server/src/api/media.rs:95` | API | `/media` | `/rooms` | POST | `create_room` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/media.rs:96` | API | `/media` | `/rooms` | GET | `list_rooms` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/media.rs:97` | API | `/media` | `/rooms/{room_id}` | GET | `get_room` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/media.rs:98` | API | `/media` | `/rooms/by-channel/{channel_id}` | GET | `find_by_channel` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/media.rs:99` | API | `/media` | `/rooms/{room_id}/assign` | POST | `assign_room` | AuthUser bearer, channel_access module, owner |
| `core/crates/wabi-server/src/api/media.rs:100` | API | `/media` | `/rooms/{room_id}/active` | POST | `mark_active` | authentication helper |
| `core/crates/wabi-server/src/api/media.rs:101` | API | `/media` | `/rooms/{room_id}/close` | POST | `close_room` | AuthUser bearer, channel_access module, owner |
| `core/crates/wabi-server/src/api/media.rs:102` | API | `/media` | `/rooms/{room_id}/endpoint` | GET | `get_endpoint` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/media.rs:103` | API | `/media` | `/livekit/token` | POST | `create_livekit_token` | AuthUser bearer, channel policy, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/media.rs:104` | API | `/media` | `/turn-credentials` | GET | `handle_turn_credentials` | AuthUser bearer |
| `core/crates/wabi-server/src/api/media.rs:105` | API | `/media` | `/runtime` | GET | `media_runtime_snapshot` | AuthUser bearer, gate |
| `core/crates/wabi-server/src/api/meetings.rs:37` | API | `/meetings` | `/` | GET | `list_meetings_everywhere` | AuthUser bearer, channel policy, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/meetings.rs:38` | API | `/meetings` | `/{channel_id}` | GET/POST | `list_meetings, create_meeting` | AuthUser bearer, channel policy, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/meetings.rs:39` | API | `/meetings` | `/{channel_id}/people` | GET | `list_people_to_ask` | AuthUser bearer, channel policy, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/meetings.rs:40` | API | `/meetings` | `/{channel_id}/{meeting_id}` | PUT/DELETE | `change_meeting, throw_away_meeting` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/meetings.rs:41` | API | `/meetings` | `/{channel_id}/{meeting_id}/answer` | POST | `answer_meeting` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/meetings.rs:42` | API | `/meetings` | `/{channel_id}/{meeting_id}/cancel` | POST | `cancel_meeting` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/meetings.rs:43` | API | `/meetings` | `/{channel_id}/{meeting_id}/keep` | POST | `keep_meeting` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/member_ai.rs:55` | API | `(nested)` | `/request` | POST | `request` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/member_ai.rs:56` | API | `(nested)` | `/mine` | GET | `mine` | AuthUser bearer |
| `core/crates/wabi-server/src/api/member_ai.rs:57` | API | `(nested)` | `/requests` | GET | `requests` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/member_ai.rs:58` | API | `(nested)` | `/approve` | POST | `approve` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/member_ai.rs:59` | API | `(nested)` | `/deny` | POST | `deny` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/member_ai.rs:60` | API | `(nested)` | `/withdraw` | POST | `withdraw` | AuthUser bearer |
| `core/crates/wabi-server/src/api/member_ai.rs:61` | API | `(nested)` | `/pause` | POST | `pause` | AuthUser bearer, owner, membership gate, gate |
| `core/crates/wabi-server/src/api/member_ai.rs:62` | API | `(nested)` | `/retire` | POST | `retire` | AuthUser bearer, owner, membership gate, gate |
| `core/crates/wabi-server/src/api/member_ai.rs:63` | API | `(nested)` | `/connect` | POST | `super::member_ai_connect::connect` | AuthUser bearer |
| `core/crates/wabi-server/src/api/member_ai.rs:64` | API | `(nested)` | `/computer` | POST | `super::member_ai_computer::computer` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/member_ai.rs:65` | API | `(nested)` | `/connections` | GET | `super::member_ai_connect::connections` | AuthUser bearer |
| `core/crates/wabi-server/src/api/member_ai.rs:66` | API | `(nested)` | `/disconnect` | POST | `super::member_ai_connect::disconnect` | AuthUser bearer |
| `core/crates/wabi-server/src/api/member_ai.rs:67` | API | `(nested)` | `/channel-access` | POST | `super::member_ai_rooms::channel_access` | AuthUser bearer, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/member_ai.rs:68` | API | `(nested)` | `/rooms` | GET | `super::member_ai_rooms::rooms` | AuthUser bearer, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/member_ai.rs:69` | API | `(nested)` | `/audit` | GET | `super::member_ai_log::audit` | AuthUser bearer |
| `core/crates/wabi-server/src/api/member_ai.rs:70` | API | `(nested)` | `/wake` | POST | `super::member_ai_wake::wake` | AuthUser bearer, owner, membership gate, gate |
| `core/crates/wabi-server/src/api/messages.rs:56` | API | `/messages` | `/{channel_id}` | GET | `get_messages` | AuthUser bearer, channel policy, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/messages.rs:57` | API | `/messages` | `/` | POST | `send_message` | AuthUser bearer, channel policy, channel_access module, owner |
| `core/crates/wabi-server/src/api/my_computer.rs:31` | API | `/my-computer` | `/` | GET/POST | `mine, look, close, say` | AuthUser bearer |
| `core/crates/wabi-server/src/api/nodes.rs:31` | API | `/nodes` | `/` | GET | `list_nodes` | admin |
| `core/crates/wabi-server/src/api/nodes.rs:32` | API | `/nodes` | `/pairing-tokens` | GET/POST | `list_pairing_tokens, create_pairing_token` | owner, admin |
| `core/crates/wabi-server/src/api/nodes.rs:36` | API | `/nodes` | `/join` | POST | `join_node` | owner |
| `core/crates/wabi-server/src/api/nodes.rs:37` | API | `/nodes` | `/media-advertisements` | GET | `list_media_advertisements` | admin |
| `core/crates/wabi-server/src/api/nodes.rs:38` | API | `/nodes` | `/{node_id}/heartbeat` | POST | `record_heartbeat` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/nodes.rs:39` | API | `/nodes` | `/{node_id}/media-advertisement` | POST | `record_media_advertisement` | authentication helper |
| `core/crates/wabi-server/src/api/nodes.rs:43` | API | `/nodes` | `/{node_id}/revoke` | POST | `revoke_node` | admin |
| `core/crates/wabi-server/src/api/operator.rs:352` | API | `/api/operator` | `/status` | GET | `operator_status` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/operator.rs:353` | API | `/api/operator` | `/reset-owner` | POST | `reset_owner` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/operator.rs:354` | API | `/api/operator` | `/revoke-all` | POST | `revoke_all` | admin_auth (legacy admin extractor), owner |
| `core/crates/wabi-server/src/api/operator.rs:355` | API | `/api/operator` | `/downtime` | POST/DELETE | `announce_downtime, call_off_downtime` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/payments/mod.rs:36` | API | `(nested)` | `/access` | GET/POST | `handlers::get_payment_access, handlers::save_payment_access` | owner, authentication helper |
| `core/crates/wabi-server/src/api/payments/mod.rs:40` | API | `(nested)` | `/account-links` | GET/POST | `handlers::list_account_links, handlers::create_account_link` | authentication helper |
| `core/crates/wabi-server/src/api/payments/mod.rs:44` | API | `(nested)` | `/account-links/{plugin_id}` | DELETE | `handlers::delete_account_link` | authentication helper |
| `core/crates/wabi-server/src/api/payments/mod.rs:48` | API | `(nested)` | `/donations` | GET/POST | `handlers::get_donation_config, handlers::save_donation_config` | authentication helper |
| `core/crates/wabi-server/src/api/payments/mod.rs:52` | API | `(nested)` | `/user-blocks` | GET/POST | `handlers::list_user_blocks, handlers::create_user_block` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/payments/mod.rs:56` | API | `(nested)` | `/user-blocks/{user_id}` | DELETE | `handlers::clear_user_block` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/payments/mod.rs:58` | API | `(nested)` | `/intents` | GET/POST | `intents::list_intents, intents::create_intent` | authentication helper |
| `core/crates/wabi-server/src/api/payments/mod.rs:62` | API | `(nested)` | `/intents/{id}/confirm` | POST | `intents::confirm_intent` | authentication helper |
| `core/crates/wabi-server/src/api/payments/mod.rs:63` | API | `(nested)` | `/intents/{id}/reject` | POST | `intents::reject_intent` | authentication helper |
| `core/crates/wabi-server/src/api/places.rs:35` | API | `/places` | `/` | GET | `list_places` | AuthUser bearer |
| `core/crates/wabi-server/src/api/preview.rs:977` | API | `(root-level)` | `/echo` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/api/preview.rs:983` | API | `(root-level)` | `/redirect` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/api/preview.rs:992` | API | `(root-level)` | `/private` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/api/preview.rs:1087` | API | `(root-level)` | `/start` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/api/preview.rs:1096` | API | `(root-level)` | `/landed` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/api/preview.rs:1126` | API | `(root-level)` | `/loop` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/api/privacy.rs:55` | API | `/privacy` | `/` | GET | `summary` | AuthUser bearer |
| `core/crates/wabi-server/src/api/privacy.rs:56` | API | `/privacy` | `/channels/{channel_id}` | GET | `channel_summary` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/project_briefing.rs:42` | API | `(nested)` | `/{channel_id}/briefing` | GET | `briefing` | AuthUser bearer, channel policy, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/project_decisions.rs:28` | API | `(nested)` | `/{channel_id}/decisions` | GET/POST | `list_decisions, create_decision` | AuthUser bearer, channel policy, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/project_decisions.rs:29` | API | `(nested)` | `/{channel_id}/decisions/{decision_id}/review` | POST | `review_decision` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/project_news.rs:37` | API | `(nested)` | `/{channel_id}/news` | GET | `news` | AuthUser bearer, channel policy, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/project_reviews.rs:33` | API | `(nested)` | `/{channel_id}/reviews` | GET/POST | `list_reviews, ask_review` | AuthUser bearer, channel policy, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/project_reviews.rs:34` | API | `(nested)` | `/{channel_id}/reviews/{review_id}` | PUT | `renew_review` | AuthUser bearer |
| `core/crates/wabi-server/src/api/project_reviews.rs:35` | API | `(nested)` | `/{channel_id}/reviews/{review_id}/verdicts` | POST | `judge_review` | AuthUser bearer |
| `core/crates/wabi-server/src/api/project_reviews.rs:36` | API | `(nested)` | `/{channel_id}/reviews/{review_id}/withdraw` | POST | `withdraw_review` | AuthUser bearer |
| `core/crates/wabi-server/src/api/project_rules.rs:35` | API | `(nested)` | `/{channel_id}/automations` | GET/POST | `list_rules, create_rule` | AuthUser bearer, channel policy, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/project_rules.rs:36` | API | `(nested)` | `/{channel_id}/automations/{rule_id}` | PUT | `change_rule` | AuthUser bearer |
| `core/crates/wabi-server/src/api/project_rules.rs:37` | API | `(nested)` | `/{channel_id}/automations/{rule_id}/form` | POST | `fill_in` | AuthUser bearer |
| `core/crates/wabi-server/src/api/project_runs.rs:26` | API | `(nested)` | `/{channel_id}/workers` | GET/POST | `workers, register_worker` | AuthUser bearer, channel_access module, owner |
| `core/crates/wabi-server/src/api/project_runs.rs:30` | API | `(nested)` | `/{channel_id}/workers/{worker_id}/heartbeat` | POST | `worker_heartbeat` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/project_runs.rs:34` | API | `(nested)` | `/{channel_id}/workers/{worker_id}` | DELETE | `disable_worker` | AuthUser bearer, channel_access module, owner |
| `core/crates/wabi-server/src/api/project_runs.rs:38` | API | `(nested)` | `/{channel_id}/runs` | GET/POST | `list, create` | AuthUser bearer |
| `core/crates/wabi-server/src/api/project_runs.rs:39` | API | `(nested)` | `/{channel_id}/runs/{run_id}/control` | POST | `control` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/project_runs.rs:43` | API | `(nested)` | `/{channel_id}/runs/{run_id}/claim` | POST | `claim` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/project_runs.rs:47` | API | `(nested)` | `/{channel_id}/runs/{run_id}/step` | POST | `step` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/project_search.rs:45` | API | `(nested)` | `/{channel_id}/search` | GET | `search` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/project_tasks.rs:31` | API | `/projects` | `/{channel_id}/tasks` | GET/POST | `list_tasks, create_task` | AuthUser bearer |
| `core/crates/wabi-server/src/api/project_tasks.rs:35` | API | `/projects` | `/{channel_id}/tasks/{task_id}/claim` | POST | `claim_task` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/project_tasks.rs:39` | API | `/projects` | `/{channel_id}/tasks/{task_id}` | GET/PUT | `get_task, update_task` | AuthUser bearer, channel policy, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/project_tasks.rs:43` | API | `/projects` | `/{channel_id}/history` | GET | `history` | AuthUser bearer, channel policy, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/project_tasks.rs:44` | API | `/projects` | `/{channel_id}/members` | GET | `list_members` | AuthUser bearer, channel policy, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/project_workroom.rs:41` | API | `(nested)` | `/{channel_id}/workroom` | GET | `workroom` | AuthUser bearer, channel policy, channel_access module, membership gate, gate |
| `core/crates/wabi-server/src/api/project_workroom.rs:42` | API | `(nested)` | `/{channel_id}/workroom/me` | POST/DELETE | `check_in, check_out` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/project_workroom.rs:43` | API | `(nested)` | `/{channel_id}/handovers` | POST | `offer` | AuthUser bearer |
| `core/crates/wabi-server/src/api/project_workroom.rs:44` | API | `(nested)` | `/{channel_id}/handovers/{handover_id}/answer` | POST | `answer` | AuthUser bearer |
| `core/crates/wabi-server/src/api/public.rs:14` | API | `/public` | `/build-info` | GET | `get_build_info` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/public.rs:15` | API | `/public` | `/launch-page` | GET | `get_launch_page` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/public.rs:16` | API | `/public` | `/frontend-app-metadata` | GET | `get_frontend_metadata` | AuthUser bearer |
| `core/crates/wabi-server/src/api/public.rs:20` | API | `/public` | `/backend-endpoints` | GET | `get_backend_endpoints` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/public.rs:24` | API | `/public` | `/auth-policy` | GET | `get_auth_policy` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/public.rs:71` | API | `/public` | `/status` | GET | `get_setup_status` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/push.rs:55` | API | `/push` | `/vapid-public-key` | GET | `get_vapid_public_key` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/push.rs:56` | API | `/push` | `/subscribe` | POST/DELETE | `subscribe, unsubscribe` | AuthUser bearer |
| `core/crates/wabi-server/src/api/push.rs:57` | API | `/push` | `/device-status` | POST | `device_status` | AuthUser bearer |
| `core/crates/wabi-server/src/api/push.rs:58` | API | `/push` | `/preferences` | GET/PUT | `get_preferences, put_preferences` | AuthUser bearer |
| `core/crates/wabi-server/src/api/push.rs:59` | API | `/push` | `/channels` | GET/PUT | `get_push_channels, put_push_channels` | AuthUser bearer |
| `core/crates/wabi-server/src/api/push.rs:63` | API | `/push` | `/channels/change` | POST | `post_push_channels_change` | AuthUser bearer |
| `core/crates/wabi-server/src/api/push.rs:64` | API | `/push` | `/test` | POST | `test_push` | AuthUser bearer |
| `core/crates/wabi-server/src/api/routes.rs:107` | API | `(nested)` | `/users` | GET | `admin::list_users` | AuthUser bearer |
| `core/crates/wabi-server/src/api/routes.rs:109` | API | `(nested)` | `/translator-config` | GET | `admin::member_translator_config` | AuthUser bearer |
| `core/crates/wabi-server/src/api/routes.rs:125` | API | `(nested)` | `/url-preview` | GET | `preview::url_preview` | AuthUser bearer, gate |
| `core/crates/wabi-server/src/api/routes.rs:126` | API | `(nested)` | `/image-proxy` | GET | `preview::image_proxy` | AuthUser bearer |
| `core/crates/wabi-server/src/api/routes.rs:128` | API | `(nested)` | `/upload-profile-media` | POST | `upload::upload_profile_media` | AuthUser bearer |
| `core/crates/wabi-server/src/api/routes.rs:133` | API | `(nested)` | `/upload-profile-picture` | POST | `upload::upload_profile_picture` | AuthUser bearer |
| `core/crates/wabi-server/src/api/routes.rs:138` | API | `(nested)` | `/upload-background-image` | POST | `upload::upload_background_image` | AuthUser bearer |
| `core/crates/wabi-server/src/api/routes.rs:156` | API | `(nested)` | `/turn-credentials` | GET | `super::auth::handle_turn_credentials` | AuthUser bearer |
| `core/crates/wabi-server/src/api/server_center.rs:539` | API | `/server-center` | `/privacy` | GET/PUT | `get_privacy, put_privacy` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/server_center.rs:540` | API | `/server-center` | `/safety` | GET/PUT | `get_safety, put_safety` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/server_center.rs:541` | API | `/server-center` | `/reports` | GET/POST | `list_reports, create_report` | owner |
| `core/crates/wabi-server/src/api/server_center.rs:542` | API | `/server-center` | `/reports/mine` | GET | `list_my_reports` | AuthUser bearer |
| `core/crates/wabi-server/src/api/server_center.rs:543` | API | `/server-center` | `/reports/{report_id}/comment` | POST | `add_staff_comment` | owner |
| `core/crates/wabi-server/src/api/server_center.rs:544` | API | `/server-center` | `/reports/{report_id}/status` | PUT | `update_report_status` | owner |
| `core/crates/wabi-server/src/api/server_center.rs:545` | API | `/server-center` | `/reports/{report_id}/action` | POST | `apply_report_action` | owner |
| `core/crates/wabi-server/src/api/server_center.rs:546` | API | `/server-center` | `/reports/{report_id}/evidence` | DELETE | `delete_report_evidence` | admin_auth (legacy admin extractor), owner |
| `core/crates/wabi-server/src/api/server_center.rs:547` | API | `/server-center` | `/rules` | GET/PUT | `get_community_rules, put_community_rules` | AuthUser bearer |
| `core/crates/wabi-server/src/api/server_center.rs:548` | API | `/server-center` | `/rules/ack` | POST | `ack_community_rules` | AuthUser bearer |
| `core/crates/wabi-server/src/api/server_center.rs:549` | API | `/server-center` | `/raid-mode` | GET/PUT | `get_raid_mode, put_raid_mode` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/server_center.rs:550` | API | `/server-center` | `/bans` | GET | `list_account_bans` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/server_center.rs:551` | API | `/server-center` | `/channel-gates` | GET | `list_channel_gates` | admin_auth (legacy admin extractor), role |
| `core/crates/wabi-server/src/api/server_center.rs:552` | API | `/server-center` | `/channel-gates/{channel_id}` | PUT | `set_channel_gate` | admin_auth (legacy admin extractor), role, membership gate, gate |
| `core/crates/wabi-server/src/api/server_center.rs:553` | API | `/server-center` | `/announcement-ais/{channel_id}` | GET/PUT | `get_announcement_ais, put_announcement_ais` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/server_center.rs:554` | API | `/server-center` | `/ai-spaces` | GET | `list_ai_spaces` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/server_center.rs:555` | API | `/server-center` | `/ai-spaces/{channel_id}` | GET/PUT | `get_ai_space, put_ai_space` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/server_center.rs:556` | API | `/server-center` | `/ai-spaces-changes` | GET | `list_ai_space_changes` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/server_center.rs:557` | API | `/server-center` | `/ai-spaces-default` | PUT | `put_ai_spaces_default` | AuthUser bearer, admin_auth (legacy admin extractor), owner, membership gate, gate |
| `core/crates/wabi-server/src/api/server_center.rs:558` | API | `/server-center` | `/ai-spaces/reset` | POST | `reset_ai_spaces` | admin_auth (legacy admin extractor), owner, membership gate, gate |
| `core/crates/wabi-server/src/api/server_center.rs:559` | API | `/server-center` | `/community-roles` | GET/PUT | `list_community_roles, put_community_roles` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/server_center.rs:560` | API | `/server-center` | `/reception` | GET | `get_reception` | AuthUser bearer, channel_access module, owner, role, gate |
| `core/crates/wabi-server/src/api/server_center.rs:561` | API | `/server-center` | `/reception/complete` | POST | `complete_reception` | AuthUser bearer |
| `core/crates/wabi-server/src/api/server_center.rs:562` | API | `/server-center` | `/owner-setup/done` | POST | `finish_owner_setup` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/server_center.rs:564` | API | `/server-center` | `/reception/roles` | PUT | `put_my_community_roles` | AuthUser bearer |
| `core/crates/wabi-server/src/api/server_center.rs:565` | API | `/server-center` | `/role-holders` | GET | `list_role_holders` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/server_center.rs:566` | API | `/server-center` | `/members/{user_id}/roles` | PUT | `put_member_roles` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/server_center.rs:567` | API | `/server-center` | `/waiting-members` | GET/PUT | `get_waiting_members, put_waiting_members` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/server_center.rs:568` | API | `/server-center` | `/members/{user_id}/timeouts` | GET | `get_member_timeouts` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/server_center.rs:569` | API | `/server-center` | `/members/{user_id}/timeouts/lift` | POST | `lift_member_timeouts` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/server_center.rs:570` | API | `/server-center` | `/ai-accounts/{bot_user_id}/remove-from-room` | POST | `super::member_ai::remove_from_room` | AuthUser bearer |
| `core/crates/wabi-server/src/api/server_center.rs:571` | API | `/server-center` | `/reaction-roles/{message_id}` | PUT | `put_reaction_roles` | channel_access module, admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/api/server_center.rs:572` | API | `/server-center` | `/storage` | GET | `list_storage` | admin_auth (legacy admin extractor), owner |
| `core/crates/wabi-server/src/api/server_center.rs:573` | API | `/server-center` | `/storage/{filename}` | DELETE | `delete_storage_file` | admin_auth (legacy admin extractor), owner, gate |
| `core/crates/wabi-server/src/api/service_access.rs:539` | API | `(nested)` | `/admin/service-access` | GET/PUT | `admin_get, admin_save` | membership gate, gate |
| `core/crates/wabi-server/src/api/service_access.rs:540` | API | `(nested)` | `/services` | GET | `list` | AuthUser bearer |
| `core/crates/wabi-server/src/api/service_access.rs:541` | API | `(nested)` | `/services/{id}/connect` | GET | `connect` | AuthUser bearer |
| `core/crates/wabi-server/src/api/steam.rs:100` | API | `/steam` | `/capabilities` | GET | `capabilities` | AuthUser bearer |
| `core/crates/wabi-server/src/api/steam.rs:101` | API | `/steam` | `/link/start` | POST | `start` | AuthUser bearer |
| `core/crates/wabi-server/src/api/steam.rs:102` | API | `/steam` | `/link/callback` | GET | `callback` | authentication helper |
| `core/crates/wabi-server/src/api/steam.rs:103` | API | `/steam` | `/link/complete` | POST | `complete` | AuthUser bearer |
| `core/crates/wabi-server/src/api/steam.rs:104` | API | `/steam` | `/unlink` | POST | `unlink` | AuthUser bearer |
| `core/crates/wabi-server/src/api/steam.rs:105` | API | `/steam` | `/library` | POST | `library` | AuthUser bearer, gate |
| `core/crates/wabi-server/src/api/steam.rs:106` | API | `/steam` | `/achievements` | POST | `super::achievements::list` | AuthUser bearer |
| `core/crates/wabi-server/src/api/steam.rs:107` | API | `/steam` | `/status` | GET | `retired_status` | AuthUser bearer |
| `core/crates/wabi-server/src/api/steam.rs:108` | API | `/steam` | `/rich-presence` | GET | `retired_status` | AuthUser bearer |
| `core/crates/wabi-server/src/api/tailcat.rs:172` | API | `(nested)` | `/status` | GET | `status` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/tailcat.rs:173` | API | `(nested)` | `/audit` | GET | `audit_tail` | admin_auth (legacy admin extractor), gate |
| `core/crates/wabi-server/src/api/tailcat.rs:174` | API | `(nested)` | `/enable` | POST | `enable` | admin_auth (legacy admin extractor), gate |
| `core/crates/wabi-server/src/api/tailcat.rs:175` | API | `(nested)` | `/disable` | POST | `disable` | admin_auth (legacy admin extractor), gate |
| `core/crates/wabi-server/src/api/tailcat.rs:176` | API | `(nested)` | `/keys` | GET/POST | `list_keys, register_key` | admin_auth (legacy admin extractor), gate |
| `core/crates/wabi-server/src/api/tailcat.rs:177` | API | `(nested)` | `/keys/{key_id}` | DELETE | `revoke_key` | admin_auth (legacy admin extractor), owner, gate |
| `core/crates/wabi-server/src/api/tailcat.rs:178` | API | `(nested)` | `/connect` | GET | `connect_info` | AuthUser bearer |
| `core/crates/wabi-server/src/api/tailcat.rs:179` | API | `(nested)` | `/port` | PUT | `set_port` | admin_auth (legacy admin extractor), gate |
| `core/crates/wabi-server/src/api/tailcat.rs:180` | API | `(nested)` | `/keys/{key_id}/access` | PUT | `set_key_access` | admin_auth (legacy admin extractor), owner, gate |
| `core/crates/wabi-server/src/api/upload.rs:131` | API | `/upload` | `/resumable/init` | POST | `init_upload` | AuthUser bearer |
| `core/crates/wabi-server/src/api/upload.rs:132` | API | `/upload` | `/resumable/chunk` | PUT | `upload_chunk` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/upload.rs:136` | API | `/upload` | `/resumable/complete` | POST | `complete_upload` | AuthUser bearer, gate |
| `core/crates/wabi-server/src/api/upload.rs:137` | API | `/upload` | `/small/{filename}` | POST | `add_small_copy` | AuthUser bearer |
| `core/crates/wabi-server/src/api/upload.rs:141` | API | `/upload` | `/group-avatar` | POST | `upload_group_avatar` | AuthUser bearer |
| `core/crates/wabi-server/src/api/upload.rs:142` | API | `/upload` | `/links` | POST | `super::upload_links::sign` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/upload.rs:143` | API | `/upload` | `/` | POST | `upload_simple` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/user.rs:409` | API | `/user` | `/me` | GET | `get_current_user` | AuthUser bearer, owner |
| `core/crates/wabi-server/src/api/user.rs:411` | API | `/user` | `/settings` | GET/POST/PUT | `get_settings, update_settings` | AuthUser bearer |
| `core/crates/wabi-server/src/api/user.rs:417` | API | `/user` | `/profile/{id}` | GET | `get_user_profile` | AuthUser bearer |
| `core/crates/wabi-server/src/api/user.rs:418` | API | `/user` | `/profile/{id}/page` | GET/DELETE | `super::profile_page::read_page, super::profile_page::remove_page` | AuthUser bearer |
| `core/crates/wabi-server/src/api/user.rs:422` | API | `/user` | `/layout` | GET/POST/PUT | `get_layout, save_layout` | AuthUser bearer |
| `core/crates/wabi-server/src/api/user.rs:428` | API | `/user` | `/theme` | GET/POST | `get_theme, save_theme` | AuthUser bearer |
| `core/crates/wabi-server/src/api/user.rs:429` | API | `/user` | `/theme/reset` | POST | `reset_theme` | AuthUser bearer |
| `core/crates/wabi-server/src/api/user.rs:430` | API | `/user` | `/profile-media` | GET/POST | `get_profile_media, save_profile_media` | AuthUser bearer |
| `core/crates/wabi-server/src/api/voice_policy.rs:465` | API | `/voice-policy` | `/{channel_id}` | PUT | `put_policy_route` | AuthUser bearer, channel policy, channel_access module, owner, membership gate, gate |
| `core/crates/wabi-server/src/api/voice_policy.rs:469` | API | `/voice-policy` | `/{channel_id}/restrictions/{user_id}` | GET | `get_restrictions_route` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/whiteboard.rs:65` | API | `/whiteboard` | `/boards/{board_id}/images` | POST | `upload_whiteboard_image` | AuthUser bearer, channel_access module, gate |
| `core/crates/wabi-server/src/api/whiteboard.rs:66` | API | `/whiteboard` | `/boards/{board_id}/fonts` | GET/POST | `list_whiteboard_fonts, upload_whiteboard_font` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/whiteboard.rs:70` | API | `/whiteboard` | `/boards/{board_id}/files/{file_id}` | GET | `serve_whiteboard_file` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/whiteboard.rs:74` | API | `/whiteboard` | `/boards/{board_id}/document` | GET/PUT | `get_board_document, put_board_document` | AuthUser bearer, membership gate, gate |
| `core/crates/wabi-server/src/api/wiki.rs:17` | API | `/wiki` | `/{channel_id}/explore` | GET | `explore` | AuthUser bearer |
| `core/crates/wabi-server/src/api/wiki.rs:18` | API | `/wiki` | `/{channel_id}/pages` | GET/POST | `list_pages_with_names, create_page` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/wiki.rs:22` | API | `/wiki` | `/{channel_id}/pages/{page_id}` | GET/PUT/DELETE | `open_page, update_page, delete_page` | AuthUser bearer |
| `core/crates/wabi-server/src/api/wiki.rs:28` | API | `/wiki` | `/{channel_id}/pages/{page_id}/revisions` | GET | `list_revisions` | AuthUser bearer |
| `core/crates/wabi-server/src/api/wiki.rs:32` | API | `/wiki` | `/{channel_id}/pages/{page_id}/revisions/{revision_id}` | GET | `get_revision` | AuthUser bearer |
| `core/crates/wabi-server/src/api/workspace.rs:140` | API | `/workspace` | `/capabilities` | GET/PUT | `capabilities, set_capabilities` | AuthUser bearer |
| `core/crates/wabi-server/src/api/workspace.rs:141` | API | `/workspace` | `/artifacts` | GET/POST | `list_artifacts, create_artifact` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/workspace.rs:142` | API | `/workspace` | `/artifacts/{id}/sync` | POST | `sync_artifact` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/workspace.rs:143` | API | `/workspace` | `/artifacts/{id}/access` | POST | `set_access` | AuthUser bearer, channel policy, channel_access module |
| `core/crates/wabi-server/src/api/workspace.rs:144` | API | `/workspace` | `/artifacts/{id}/protection` | POST | `set_protection` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/api/workspace.rs:148` | API | `/workspace` | `/artifacts/{id}/reviews` | POST | `review` | AuthUser bearer |
| `core/crates/wabi-server/src/api/workspace_conversion.rs:59` | API | `(nested)` | `/conversion` | GET/POST | `status, convert` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/workspace_present.rs:223` | API | `(nested)` | `/presentations` | POST | `start` | AuthUser bearer |
| `core/crates/wabi-server/src/api/workspace_present.rs:224` | API | `(nested)` | `/presentations/{id}` | GET/POST | `read, control` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/api/workspace_present.rs:228` | API | `(nested)` | `/presentations/{id}/heartbeat` | POST | `heartbeat` | AuthUser bearer |
| `core/crates/wabi-server/src/api/workspace_present.rs:232` | API | `(nested)` | `/presentations/{id}/questions` | POST | `question` | AuthUser bearer, channel_access module |
| `core/crates/wabi-server/src/anchor.rs:203` | other | `(root/helper/test)` | `/health` | GET | `anchor_health` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/anchor.rs:786` | other | `(root/helper/test)` | `/uploads/art.bin` | ANY | `cacheable_asset` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/anchor.rs:1159` | other | `(root/helper/test)` | `/api/users/{id}` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/anchor.rs:1319` | other | `(root/helper/test)` | `/redirect` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/anchor.rs:1355` | other | `(root/helper/test)` | `/stream` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/anchor.rs:1408` | other | `(root/helper/test)` | `/upload` | POST | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/anchor.rs:1494` | other | `(root/helper/test)` | `/socket.io/` | GET | `echo` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/anchor.rs:1548` | other | `(root/helper/test)` | `/socket.io/` | GET | `close_with_reason` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/anchor.rs:1578` | other | `(root/helper/test)` | `/socket.io/` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/anchor.rs:1625` | other | `(root/helper/test)` | `/socket.io/` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/app_router.rs:611` | other | `(root/helper/test)` | `/.well-known/oauth-protected-resource/mcp/{id}` | GET | `ai::resource_metadata` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/app_router.rs:612` | other | `(root/helper/test)` | `/.well-known/oauth-authorization-server/mcp/{id}` | GET | `ai::server_metadata` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/app_router.rs:613` | other | `(root/helper/test)` | `/mcp/{id}` | POST | `ai::mcp` | AuthUser (body) |
| `core/crates/wabi-server/src/app_router.rs:614` | other | `(root/helper/test)` | `/mcp/{id}/register` | POST | `ai::register` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/app_router.rs:615` | other | `(root/helper/test)` | `/mcp/{id}/token` | POST | `ai::token` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/app_router.rs:616` | other | `(root/helper/test)` | `/mcp/{id}/revoke` | POST | `ai::revoke` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/app_router.rs:1429` | other | `(root/helper/test)` | `/health` | GET | `health_check` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/app_router.rs:1431` | other | `(root/helper/test)` | `/livez` | GET | `liveness_check` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/app_router.rs:1433` | other | `(root/helper/test)` | `/readyz` | GET | `readiness_check` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/app_router.rs:1436` | other | `(root/helper/test)` | `/metrics` | GET | `metrics_handler` | admin_auth (legacy admin extractor) |
| `core/crates/wabi-server/src/app_router.rs:1453` | other | `(root/helper/test)` | `/uploads/{filename}` | GET/HEAD | `serve_upload, head_upload` | AuthUser bearer |
| `core/crates/wabi-server/src/bin/wabi-instance-inbox.rs:227` | other | `(root/helper/test)` | `/healthz` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/bin/wabi-instance-inbox.rs:228` | other | `(root/helper/test)` | `/archives/{id}` | GET/PUT | `receive_archive, download_archive` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/bot_delivery.rs:254` | other | `(root/helper/test)` | `/` | POST | `fake_webhook_handler` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/checkpoint_jobs.rs:767` | other | `(root/helper/test)` | `/api/operator/checkpoints` | GET/POST | `status, start` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/checkpoint_jobs.rs:768` | other | `(root/helper/test)` | `/api/operator/checkpoints/` | GET/POST | `status, start` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/checkpoint_jobs.rs:769` | other | `(root/helper/test)` | `/api/operator/checkpoints/{id}/source-context` | GET | `source_context` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/connections.rs:361` | other | `(root/helper/test)` | `/` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/connections.rs:362` | other | `(root/helper/test)` | `/slow` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/connections.rs:363` | other | `(root/helper/test)` | `/take` | POST | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/helper_api.rs:70` | other | `(root/helper/test)` | `/health` | GET | `health_check` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/helper_api.rs:71` | other | `(root/helper/test)` | `/verify-token` | GET | `verify_token_handler` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/helper_client.rs:786` | other | `(root/helper/test)` | `/credential-sink` | POST | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/helper_client.rs:797` | other | `(root/helper/test)` | `/join` | POST | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/rate_limit.rs:449` | other | `(root/helper/test)` | `/channels/{channel}/messages/{id}` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/rate_limit.rs:450` | other | `(root/helper/test)` | `/users/{id}` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/rate_limit.rs:452` | other | `(root/helper/test)` | `/uploads/{filename}` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/rate_limit.rs:808` | other | `(root/helper/test)` | `/socket.io/` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/rate_limit.rs:829` | other | `(root/helper/test)` | `/socket.io/` | GET | `(inline closure)` | inline closure — REVIEW (usually a test/router fixture) |
| `core/crates/wabi-server/src/socket.rs:19` | other | `(root/helper/test)` | `/` | ANY | `socket_handler` | no handler-level token — REVIEW |
| `core/crates/wabi-server/src/websocket.rs:61` | other | `(root/helper/test)` | `/` | GET | `ws_handler` | no handler-level token — REVIEW |

## Socket.IO events (100 registrations)

| Line | Event | Handler | Outer guard | Handler guard evidence |
| --- | --- | --- | --- | --- |
| `wiring.rs:84` | `join` | `on_join` | scoped_socket_event + membership_gate.read_owned() | channel_access module, socket identity, authentication helper, gate |
| `wiring.rs:92` | `update-profile` | `on_update_profile` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:101` | `n` | `on_update_profile` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:112` | `set-presence` | `on_set_presence` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:120` | `rejoin` | `(inline)` | REVIEW: no scoped wrapper | router-level only |
| `wiring.rs:126` | `join-channel` | `on_join_channel` | scoped_socket_event + membership_gate.read_owned() | channel policy, DM policy, channel_access module, socket identity, authentication helper, role, gate |
| `wiring.rs:134` | `message` | `on_message` | scoped_socket_event + membership_gate.read_owned() | channel policy, DM policy, channel_access module, socket identity, owner, gate |
| `wiring.rs:142` | `load-history` | `on_load_history` | scoped_socket_event + membership_gate.read_owned() | channel policy, socket identity |
| `wiring.rs:150` | `load-pins` | `on_load_pins` | scoped_socket_event + membership_gate.read_owned() | channel policy |
| `wiring.rs:158` | `delete-message` | `on_delete_message` | scoped_socket_event + membership_gate.read_owned() | channel policy, owner |
| `wiring.rs:170` | `typing` | `on_typing` | scoped_socket_event + membership_gate.read_owned() | channel policy, channel_access module |
| `wiring.rs:178` | `clear-channel-messages` | `on_clear_channel_messages` | scoped_socket_event + membership_gate.read_owned() | channel policy, owner |
| `wiring.rs:186` | `voice-channel-join` | `on_voice_channel_join` | scoped_socket_event + membership_gate.read_owned() | channel_access module, gate |
| `wiring.rs:194` | `voice-channel-subscribe` | `on_voice_channel_subscribe` | scoped_socket_event + membership_gate.read_owned() | channel_access module, gate |
| `wiring.rs:202` | `voice-channel-unsubscribe` | `on_voice_channel_unsubscribe` | scoped_socket_event + membership_gate.read_owned() | channel_access module, socket identity, gate |
| `wiring.rs:210` | `voice-channel-leave` | `on_voice_channel_leave` | scoped_socket_event + membership_gate.read_owned() | channel_access module, socket identity, gate |
| `wiring.rs:218` | `voice-channel-kick` | `on_voice_channel_kick` | scoped_socket_event + membership_gate.read_owned() | channel_access module, gate |
| `wiring.rs:226` | `set-voice-transmit-mode` | `on_set_voice_transmit_mode` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:234` | `voice-self-state` | `on_voice_self_state` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:242` | `call-initiate` | `on_call_initiate` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:250` | `call-answer` | `on_call_answer` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:258` | `call-reject` | `on_call_reject` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:266` | `call-cancel` | `on_call_cancel` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:274` | `call-end` | `on_call_end` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:282` | `call-route-change` | `on_call_route_change` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:290` | `group-call-leave` | `on_group_call_leave` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:298` | `group-call-stop-ringing` | `on_group_call_stop_ringing` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:306` | `create-dm` | `on_create_dm` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:327` | `create-group` | `on_create_group` | scoped_socket_event | membership gate, gate |
| `wiring.rs:335` | `delete-dm` | `on_delete_dm` | scoped_socket_event + membership_gate.read_owned() | channel policy, channel_access module |
| `wiring.rs:359` | `ban-user` | `on_ban_user` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:367` | `voice-mute` | `on_voice_mute` | scoped_socket_event + membership_gate.read_owned() | owner |
| `wiring.rs:375` | `voice-unmute` | `on_voice_unmute` | scoped_socket_event + membership_gate.read_owned() | owner |
| `wiring.rs:383` | `voice-deafen` | `on_voice_deafen` | scoped_socket_event + membership_gate.read_owned() | owner |
| `wiring.rs:391` | `voice-undeafen` | `on_voice_undeafen` | scoped_socket_event + membership_gate.read_owned() | owner |
| `wiring.rs:399` | `kick-group-member` | `on_kick_group_member` | scoped_socket_event | no handler-level token — REVIEW |
| `wiring.rs:407` | `leave-group` | `on_leave_group` | scoped_socket_event | no handler-level token — REVIEW |
| `wiring.rs:415` | `add-group-member` | `on_add_group_member` | scoped_socket_event | no handler-level token — REVIEW |
| `wiring.rs:423` | `update-group-avatar` | `on_update_group_avatar` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:431` | `edit-message` | `on_edit_message` | scoped_socket_event + membership_gate.read_owned() | channel policy, channel_access module, owner |
| `wiring.rs:439` | `toggle-pin-message` | `on_toggle_pin` | scoped_socket_event + membership_gate.read_owned() | channel policy, channel_access module |
| `wiring.rs:450` | `wabidb-ping` | `(inline)` | REVIEW: no scoped wrapper | router-level only |
| `wiring.rs:458` | `call-offer` | `on_call_offer` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:466` | `call-answer-sdp` | `(inline)` | scoped_socket_event + membership_gate.read_owned() | router-level only |
| `wiring.rs:490` | `call-ice-candidate` | `(inline)` | scoped_socket_event + membership_gate.read_owned() | router-level only |
| `wiring.rs:514` | `get-emojis` | `handle_get_emojis` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:522` | `delete-emoji` | `handle_delete_emoji` | scoped_socket_event + membership_gate.read_owned() | socket identity, owner |
| `wiring.rs:530` | `add-emoji-reaction` | `on_add_emoji_reaction` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:545` | `remove-emoji-reaction` | `on_remove_emoji_reaction` | scoped_socket_event + membership_gate.read_owned() | channel policy |
| `wiring.rs:560` | `get-role-definitions` | `handle_get_role_definitions` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:568` | `assign-role` | `handle_assign_role` | scoped_socket_event + membership_gate.read_owned() | socket identity, owner |
| `wiring.rs:578` | `admin-ban-user` | `handle_admin_ban_user` | membership_gate.read_owned() + instance_operations::scoped | socket identity, owner, authentication helper |
| `wiring.rs:593` | `admin-unban-user` | `handle_admin_unban_user` | scoped_socket_event + membership_gate.read_owned() | socket identity, owner |
| `wiring.rs:602` | `toggle-reception` | `handle_toggle_reception` | scoped_socket_event + membership_gate.read_owned() | socket identity, owner |
| `wiring.rs:610` | `remove-role` | `handle_remove_role` | scoped_socket_event + membership_gate.read_owned() | socket identity, owner |
| `wiring.rs:618` | `lore-roles-list` | `handle_lore_roles_list` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:627` | `lore-roles-upsert` | `handle_lore_roles_upsert` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:636` | `lore-roles-delete` | `handle_lore_roles_delete` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:644` | `lore-roles-set-default` | `handle_lore_roles_set_default` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:652` | `lore-roles-set-guest-files` | `handle_lore_roles_set_guest_files` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:660` | `get-badge-catalog` | `handle_get_badge_catalog` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:668` | `assign-badge` | `handle_assign_badge` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:676` | `remove-badge` | `handle_remove_badge` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:684` | `update-channel-settings` | `handle_update_channel_settings` | scoped_socket_event | channel policy, membership gate, gate |
| `wiring.rs:692` | `set-role-display-name` | `handle_set_role_display_name` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:700` | `join-wabidb-call` | `on_join_wabidb_call` | scoped_socket_event + membership_gate.read_owned() | channel policy, channel_access module, socket identity, gate |
| `wiring.rs:710` | `wabidb-media` | `on_wabidb_media` | scoped_socket_event + membership_gate.read_owned() | channel policy, channel_access module, socket identity, authentication helper, gate |
| `wiring.rs:719` | `wabidb-pictures` | `on_wabidb_pictures` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:727` | `start-screen-share` | `on_start_screen_share` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:735` | `stop-screen-share` | `on_stop_screen_share` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:744` | `call-recording-set-active` | `on_call_recording_set_active` | scoped_socket_event + membership_gate.read_owned() | channel policy, channel_access module, socket identity |
| `wiring.rs:752` | `webrtc-offer` | `on_webrtc_offer` | scoped_socket_event + membership_gate.read_owned() | socket identity, authentication helper |
| `wiring.rs:760` | `webrtc-answer` | `on_webrtc_answer` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:768` | `webrtc-ice-candidate` | `on_webrtc_ice_candidate` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:776` | `p2p-offer` | `on_p2p_offer` | scoped_socket_event + membership_gate.read_owned() | socket identity |
| `wiring.rs:784` | `p2p-answer` | `on_p2p_answer` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:792` | `p2p-ice-candidate` | `on_p2p_ice_candidate` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:800` | `create-thread` | `on_create_thread` | scoped_socket_event + membership_gate.read_owned() | channel policy, channel_access module |
| `wiring.rs:808` | `reorder-channels` | `on_reorder_channels` | scoped_socket_event | socket identity, membership gate, gate |
| `wiring.rs:816` | `retry-message` | `on_retry_message` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:824` | `mark-messages-as-read` | `on_mark_messages_as_read` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:832` | `mark-channel-as-read` | `on_mark_channel_as_read` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:840` | `sync-newer` | `on_sync_newer` | scoped_socket_event + membership_gate.read_owned() | channel policy |
| `wiring.rs:848` | `create-breakout-rooms` | `on_create_breakout_rooms` | scoped_socket_event + membership_gate.read_owned() | gate |
| `wiring.rs:856` | `close-breakout-rooms` | `on_close_breakout_rooms` | scoped_socket_event + membership_gate.read_owned() | channel policy |
| `wiring.rs:870` | `move-user-to-breakout` | `on_move_user_to_breakout` | scoped_socket_event + membership_gate.read_owned() | channel_access module, gate |
| `wiring.rs:878` | `move-user-to-voice-channel` | `on_move_user_to_voice_channel` | scoped_socket_event + membership_gate.read_owned() | channel_access module, gate |
| `wiring.rs:886` | `whiteboard:join` | `on_whiteboard_join` | scoped_socket_event + membership_gate.read_owned() | channel_access module, socket identity, gate |
| `wiring.rs:894` | `whiteboard:leave` | `on_whiteboard_leave` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:902` | `whiteboard:snapshot` | `on_whiteboard_snapshot` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:910` | `whiteboard:save` | `on_whiteboard_save` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:918` | `whiteboard:patch` | `on_whiteboard_patch` | scoped_socket_event + membership_gate.read_owned() | no handler-level token — REVIEW |
| `wiring.rs:926` | `whiteboard:cursor` | `on_whiteboard_cursor` | scoped_socket_event + membership_gate.read_owned() | channel policy, channel_access module, gate |
| `wiring.rs:935` | `game:join` | `on_game_join` | scoped_socket_event + membership_gate.read_owned() | channel policy, runtime add-on gate |
| `wiring.rs:942` | `game:leave` | `on_game_leave` | scoped_socket_event + membership_gate.read_owned() | no resource guard by design: only removes the caller's own socket from a broadcast room; runtime add-on gate + bounded channelId applied. Refusing to leave on revoked access would keep a removed user subscribed (2026-11 audit F-08) |
| `wiring.rs:949` | `game:create` | `on_game_create` | scoped_socket_event + membership_gate.read_owned() | channel policy, runtime add-on gate |
| `wiring.rs:956` | `game:claim` | `on_game_claim` | scoped_socket_event + membership_gate.read_owned() | channel policy, runtime add-on gate |
| `wiring.rs:963` | `game:move` | `on_game_move` | scoped_socket_event + membership_gate.read_owned() | channel policy, runtime add-on gate |
| `wiring.rs:970` | `game:pass` | `on_game_pass` | scoped_socket_event + membership_gate.read_owned() | channel policy, runtime add-on gate |
| `wiring.rs:977` | `game:resign` | `on_game_resign` | scoped_socket_event + membership_gate.read_owned() | channel policy, runtime add-on gate |

## Known completeness limits

- Nested routers inside `api/payments/`, `api/lore/` and similar
  directories are listed with their local path; compose the full URL as
  `/api` + the parent nest in `api/routes.rs` + the nested prefix.
- `app_router.rs` adds `/health`, `/livez`, `/readyz`, `/metrics`,
  `/uploads/{filename}`, `/ws/*` and `/api/*`; `/health`, `/livez` and
  `/readyz` are deliberately unauthenticated operational endpoints.
  `/metrics` requires an admin (`admin_auth`) or `WABI_METRICS_TOKEN`
  unless `WABI_METRICS_PUBLIC=1` (see `docs/deployment/INSTALL.md`).
- Handlers reached via `axum::routing::get(...)` written inside a
  multi-line expression are still captured; `REVIEW` rows are listed so
  a human can confirm the guard rather than assume one.
- Socket.IO namespace completeness: all 97 `socket.on(` registrations
  in `core/crates/wabi-server/src/` are in `wiring.rs` (0 elsewhere), so
  the event table is complete. Handler bodies live in the 21 files
  `include!`-ed by `socketio_impl.rs`; the guard token scan covers all
  of them, not just `wiring.rs`.
- This is a static inventory. It does not prove that a guard is correct;
  the September contract suites under `core/crates/wabi-server/tests/`
  are the behavioural fence.
