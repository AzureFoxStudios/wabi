# wabi-server guard model primer (2026-12-08)

Built by five source readers for the authorization adjudication. Paths are relative to `core/crates/wabi-server/src/` unless they start with another directory. A map, not ground truth: re-check the source when a verdict depends on it.


---

## Part 1 — HTTP authentication and account roles

### Scope
Read: `auth_extractor.rs` (=`ax`), `auth_revocations.rs`, `auth_credentials.rs` (=`cred`), `api/auth.rs` (=`auth`), `recovery_codes.rs`, `api/{nodes,jobs,standby,bots,community}.rs`, `api/payments/access.rs`, ROLES.md, SKILL.md; relevant parts of `state.rs`, `api/admin.rs` (=`admin`), `blacklist.rs`, `adapter/mod.rs`, `bootstrap_guard.rs` (data-dir check only, no authz). Paths are relative to `core/crates/wabi-server/src/`. Nothing was compiled or run.

### Principals
- **Human JWT**: `Authorization: Bearer <HS256>`. One secret (`config.jwt_secret`) signs every kind; only claims tell them apart (ax:22-37).
  - access: `token_type` `"access"` or absent (legacy), `stepup=false`, 15 min (auth:765).
  - refresh: `token_type="refresh"`, 30 d, 24 h for guests (auth:766-773). Accepted only in the body of `POST /auth/refresh` (auth:542). Single-use; reuse revokes the account (cred:233-241).
  - step-up: `stepup=true`, type `"access"`, 600 s (auth:817-826, ax:19). Accepted only in `X-Stepup-Token`.
- **Guest**: user row with empty `password_hash` (auth:667) plus JWT claim `is_guest=true` (auth:671). Guests have positive ids. The reaper hard-deletes the row when no socket is connected (socketio/shared.rs:530-548; wabidb `projections/user_deletion.rs:39`); that row removal is the "tombstone".
- **Bot**: `Authorization: Bot <opaque>`, resolved in `bot_registry` (ax:274-304).
- **Lore tool**: `Bearer wblore_…`, accepted only by `api/lore_auth.rs` extractors (lore_auth.rs:54-74).
- **Helper node**: `x-wabi-node-secret` (+`x-wabi-node-id`) header, or `nodeId`/`nodeSecret` in the body (api/nodes.rs:192, api/standby.rs:198, jobs/mod.rs:170, 203).
- **One-shot capabilities**: desktop `x-wabi-bootstrap-token` (auth:67-86), invite token (auth:311-317), recovery code (auth:601-616).

Account roles:
- **Owner** = singleton `state.owner_user_id` (`is_owner`, state.rs:771). An RBAC "Owner" row that is not the singleton reads as "Member" (adapter/mod.rs:1112-1115).
- **Admin** = `is_admin` (state.rs:813-824): not a registered bot AND (owner OR id in `WABI_ADMIN_USER_IDS` (startup.rs:436) OR RBAC rank ≥ Admin).
- **Moderator** = `has_role(uid,"Moderator")` (state.rs:785-804): RBAC row in `default-workspace`, exact-case rank Owner 3 / Admin 2 / Moderator 1, anything else (Artist, Developer) 0.
- Granting is Socket.IO `assign-role`: caller `!is_guest && is_admin`. Any admin can grant Admin; only "Owner" is restricted (socketio/wiring_handlers.rs:331, 352-361).

### Guards
| Guard | File:line | Checks | Does NOT check | Correct use |
|---|---|---|---|---|
| `AuthUser` extractor → `authenticate_access_token` | ax:306-351, 215-242 | Bearer: signature, exp (60 s leeway), `token_type ∈ {"","access"}`, `!stepup` (ax:220), `sub>0`, `iat≥0`, not revoked by jti / user floor / global epoch (state.rs:279-307), row exists and `is_active`, id not a registered bot (ax:246-269), not banned; ban store missing → 500. `Bot`: registry match, not banned, row active. Fields: `user_id, username, is_guest, jti, exp, iat, is_bot` (ax:39-54). | Role, guest, bot, membership, channel bans. `username`/`is_guest` are token claims, not DB (ax:129-137). Bots skip revocation (ax:44-45). Runs before the body is read. | Follow with `auth.is_guest` / `auth.is_bot` and a role or resource guard. Call `auth.admit_current(&state)` (ax:143-196) before a mutation that waited on body or locks. |
| `OptionalAuthUser` | ax:353-389 | Same validation; every failure (missing, malformed, expired, revoked, banned, internal error) becomes `None`, never 401. Accepts `Bot` too. | Everything | Public routes only; otherwise `let Some(auth) = auth.0 else 401` (api/lore.rs:1172). |
| `payments::authenticate_account` | api/payments/access.rs:109-124 | Bearer only → `authenticate_access_token`; `Bot` → 401 | Role, guest | Base of header-style guards; handler body is parsed before it runs. |
| `admin_auth` / `admin_auth_user` | admin:1122-1138 | above + `!is_guest` + `is_admin`, else 403 | Step-up, owner, `admit_current` | Admin routes. Wrapped by `boosters::admin_gate` (api/boosters.rs:193) and `service_access::administrator` (api/service_access.rs:171). |
| `admin_auth_stepup(_user)` + `verify_stepup_token` | admin:1144-1169; ax:394-429 | `admin_auth` + `X-Stepup-Token`: `stepup`, type access/"", `!is_guest`, `sub == caller`, `iat≥0`, not revoked | Single use; binding to the access token's jti; owner | Used only by `/admin/revoke/user`, `/admin/revoke/all`, `/admin/transfer-ownership`, `/admin/recovery-codes` (admin:1925, 1943, 1983, 2006). `PUT /community/roster` does the equivalent (api/community.rs:44-53). |
| `state.is_owner` | state.rs:771 | id equals singleton | guest, bot, row state | Owner-only; pair with authentication and `!is_bot`. |
| `state.is_admin` | state.rs:813 | see Roles | guest; existence, `is_active` or ban of the id | After authentication, plus `!is_guest`. |
| `state.has_role(_, "Moderator")` | state.rs:785 | RBAC rank only | owner singleton, config admins, bots, guests | Always `!is_guest && (is_admin \|\| has_role)` (api/forum.rs:24-27). |
| `state.get_user_highest_role` | state.rs:747-768 | "Owner" if singleton, else RBAC string, else "Member" | config admins and guests both → "Member" (doc comment claims "Guest") | Display; weak as a gate. |
| `nodes::require_admin`, `standby::require_admin` | api/nodes.rs:200-211; api/standby.rs:221-232 | Manual Bearer parse + `authenticate_access_token` + `is_admin`; non-admin gets **401** | `is_guest`, `admit_current` | Identical; standby returns `()`. |
| `jobs::require_admin` | api/jobs.rs:22-41 | Extracted `AuthUser` + membership read gate + `admit_current` (401) + `!is_guest && !is_bot && is_admin` (403, empty body) | — (strictest copy) | Only submit/list/cancel. `/claim` and `/{id}/result` are node-secret routes (api/jobs.rs:95-129). |
| `bots::require_owner` | api/bots.rs:83-90 | `!is_bot && is_owner`, else 403; admins do not pass | `is_guest`, freshness | Mutations re-prove inside `owner_bot_operation` (cred:64-105); the two GETs (api/bots.rs:228, 345) rely on it alone. |
| `server_center::staff_auth` | api/server_center.rs:426-434 | `authenticate_account` + `!is_guest` + (`is_admin` or highest role moderator) | — | Staff routes. |
| `payments::admit_payment_admin` | api/payments/access.rs:95-105 | `authenticate_account` + `admit_current` + own admin calc (`!is_guest`, owner / config / RBAC Owner\|Admin) under held locks | bot exclusion (unreachable: Bearer only) | Payment admin. |
| `account()` copies, `community::require_member` | api/field.rs:589, friends.rs:33, games.rs:23, service_access.rs:93, community.rs:80 | `!is_guest && !is_bot` + active row with non-empty hash | Role | "Registered human" gate. |

### Sharp edges
1. `user.is_registered` is true for every row, guests included (adapter/mod.rs:584, called from auth:667). The guest marker is the empty hash or the claim. `api/whiteboard_policy.rs:139-141` maps a role-less guest to "member" (caller reachability UNVERIFIED).
2. `user_id <= 0` is not a guest check: `socketio/media_reactions_signaling.rs:316-317` ("Guests cannot react") and `socketio/voice_channels.rs:609-612`.
3. `get_user_highest_role` is used as a gate in `api/channels.rs:542-551` (legacy `min_role`; moderator and member both rank 1, guests count as "Member") and `socketio/channel_ops.rs:126-127` (config admins denied).
4. `has_role` has no bot exclusion. `assign-role` accepts bot targets because it only requires a non-empty hash (wiring_handlers.rs:337-338; bots get a dummy bcrypt hash, api/bots.rs:108-110). A bot holding Moderator/Admin passes the `has_role` half of api/forum.rs:27, api/gallery.rs:25, api/albums.rs:239. Intent UNVERIFIED.
5. `nodes`/`standby` `require_admin` omit `is_guest`; `is_admin` trusts a configured id without reading the row (state.rs:820). Only reachable if a guest id is listed in `WABI_ADMIN_USER_IDS`.
6. Step-up is narrower than SKILL.md:240 says: `/admin/revoke/token` (admin:1958) and `/admin/users/reset-password` (admin:1002) use plain `admin_auth`; `/bot/*` has none.
7. Rank is never compared. Reset-password and revoke-user protect only the owner (admin:1016-1041, 1928; cred:367-378), so an Admin can reset a peer Admin's password. Any Admin's `revoke/all` logs out the owner.
8. Revocation never applies to bots (ax:274-304; test ax:664-695). Only `/bot/disable`, `/bot/rotate`, a ban or row deletion stop a bot.
9. `POST /auth/recover` is unauthenticated. It checks only the code↔`userId` binding and that the row exists (recovery_codes.rs:261-263; wabidb `projections/recovery_codes.rs:137-145, 218`), not ban. `transfer_owner` does not invalidate the former owner's unspent codes (cred:162-191), so a former owner can retake ownership. A test asserts a displaced owner's code works (tests/account_recovery_contract.rs:232-283); intent after a voluntary transfer is UNVERIFIED.
10. Signature-only decoders skip type, revocation, ban and existence: `ax::extract_user_id` (ax:431-449, no callers) and `decode_token` (ax:202). Legitimate `decode_token` callers are auth:539, api/community.rs:52, cred:145; any other is a finding.
11. Login and refresh ban checks are `if let Some(blacklist)` (auth:459, 554), fail-open if unloaded. Latent: the store is always `Some` (state.rs:637).
12. With no owner and no desktop token, `authorize_bootstrap` is a no-op (auth:68, 85): the first `POST /auth/register` caller becomes owner, ignoring auth policy (auth:194-211).
13. `socketio/media_reactions_signaling_legacy.rs` (emoji rule → staff rank, :251-262) is not in the `socketio_impl.rs:3-23` includes. It is not compiled; do not report it.
14. SKILL.md:98 lists only `user_id`/`username` for `AuthUser`; it has seven fields.

### Intentional openness
- First registrant becomes owner: comments auth:194-197, 334; test `concurrent_first_registrations_create_exactly_one_owner` (tests/first_boot_onboarding.rs:599). Desktop hosting requires the capability (test :885).
- `/auth/recover` needs no JWT: doc comment auth:597-600.
- `/auth/register`, `/auth/guest` are anonymous, gated by `auth_policy`, raid mode and per-IP limits (auth:213-231, 276-285, 625-661). IP bans are deliberately not applied (comment auth:298-300).
- JWT without `token_type` counts as access: ax:34; tests auth:1422, tests/helper_admin_auth_contract.rs:209-228.
- Bots exempt from revocation floors: ax:44-45.
- `GET /api/users` for any authenticated client including guests: comment admin:956-961.
- `/uploads/{file}` ignores its `OptionalAuthUser` (app_router.rs:35-51): capability URL, "without a per-member file ACL" (docs/PROJECT_STATUS.md:654). `/api/blobs/{hash}` does the same (api/blobs.rs:97-99, 196-198) with no stated intent found: UNVERIFIED.
- `/nodes/join`, `/jobs/claim`, `/jobs/{id}/result` use node credentials, not accounts: header comment api/jobs.rs:3-8.
- Reset-password without step-up: comment admin:993-996.

### How to test denial
- No shared token fixture. Mint with `wabi_server::auth_extractor::JwtClaims` and `state.config.jwt_secret` (tests/helper_admin_auth_contract.rs:68-89; a `stepup` flag variant at tests/account_recovery_contract.rs:89-106).
- App: `AppState::new(ServerConfig{..})` on a tempdir, `create_api_router(state.clone()).with_state(state.clone())`, `oneshot`. Paths have no `/api` prefix. Register/guest need a `ConnectInfo` extension (tests/first_boot_onboarding.rs:82).
- Seed: `state.wdb.create_user(name, None, hash)` (`""` = guest). Owner: `wdb.claim_owner(id)` plus `*state.owner_user_id.write().await = Some(id)` (helper_admin_auth_contract.rs:52-66). Role: `wdb.ingest_event("rbac","assign_role",…)` (:196-206). Config admin: `admin_user_ids` (tests/admin_role_contract.rs:17-25). Bot: `state.bot_registry.create(uid)` (ax:590). Ban: `get_blacklist().await.unwrap().add_user(uid,"fixture",None)` (ax:525-531). Revoke: `state.revoke_user`, `revoke_all_tokens`, `revoke_token_with_exp`.
- Matrix to copy: none, malformed, member, `token_type` refresh/lore/unknown, `stepup:true`, expired (helper_admin_auth_contract.rs:156-189). Add guest, bot, banned, revoked, deleted. A guest test needs the claim `is_guest:true`; the row alone does not set `auth.is_guest`.
- Status codes differ: `AuthUser` failure 401; `admin_auth` non-admin 403; nodes/standby non-admin 401; jobs 403 with empty body; missing ban store 500.
- Socket client: Engine.IO polling helper at tests/admin_role_contract.rs:50-117.

---

## Part 2 — Bot, Lore and service credentials

### Scope
Read in full: `bot_policy.rs`, `bot_registry.rs`, `bot_delivery.rs`, `auth_extractor.rs`, `channel_access.rs`, `lore_roles.rs`, `api/{bots,lore_auth,service_access}.rs`; guard-relevant parts of `api/{lore,messages,channels}.rs`, `auth_credentials.rs`, `state.rs`, `socketio/shared.rs`. Every `x.rs:N` is under `/home/user/wabi/core/crates/wabi-server/src/`; `tests/…` under `/home/user/wabi/core/crates/wabi-server/`; `docs/…` under `/home/user/wabi/`. Nothing was run (no cargo).

### Principals
- **Bot** — `Authorization: Bot <opaque>` (minted `wbt_`+64 hex, `bot_registry.rs:130`). `bot_auth_user` (`auth_extractor.rs:274-304`): SHA-256 equals an enabled registry record (`bot_registry.rs:206-218`), not server-banned, WDB user active → `AuthUser{user_id: the bot's own account, is_bot:true, is_guest:false, jti: sha256(token), exp: i64::MAX, iat: 0}`. Accepted by `AuthUser` (`auth_extractor.rs:333`), `OptionalAuthUser` (`:377`) and, by fallback, `LoreReadUser`/`LoreWriteUser` (`api/lore_auth.rs:61-63`). Refused wherever code calls `authenticate_access_token` (JWT + `ensure_human_principal`, `auth_extractor.rs:215-242`): `admin_auth` (`api/admin.rs:1129-1138`, `api/payments/access.rs:109-124`), the service bridge, and the JWT-only Socket.IO handshake (`socketio/shared.rs:144-165`). The server never mints a JWT for a bot id (`api/auth.rs:439,746,809`). Account revocation floors do not apply (`auth_extractor.rs:45-46`); only rotate/disable (`bot_registry.rs:168-197`), account deactivation or a server ban end a token.
- **Lore connect token** — `Authorization: Bearer wblore_<64 hex>`. Accepted only by `LoreReadUser`/`LoreWriteUser`/`OptionalLoreReadUser` (`api/lore_auth.rs:16-18,49-74`); becomes an `AuthUser` *as the minting human* (`is_bot:false`, `jti:"lore-token:<sha256>"`, `exp: i64::MAX`, `:151-159`), bound to one user + one channel + scope `read`|`read,write`. Plain `AuthUser` answers 401 (`auth_extractor.rs:345-349`).
- **Lore signed URL** — query `expires,uid,sig`; HMAC-SHA256(`jwt_secret`, `channel|uid|path|expires`) (`api/lore.rs:21-28`); minted for any member `AuthUser`, bots included (`:2242-2279`); honoured only by `download_file` (`:2317-2337`).
- **Service access** — no credential of its own; account JWT only (`api/service_access.rs:93-112`).
- **Webhooks** — no inbound webhook credential exists (outbound only; Sharp edge 11).

### Guards
| Guard | file:line | Checks | Does NOT check | Correct use |
|---|---|---|---|---|
| `AuthUser` (bot branch) | `auth_extractor.rs:306-351` | token valid, bot enabled, not banned, account active | channel, scope, trigger, admin | identity only; add a resource guard |
| `OptionalAuthUser` | `auth_extractor.rs:353-389` | same; every failure → `None` | bad credential vs none | public routes; `None` = anonymous |
| `admit_current` / `channel_access::admit_mutation` | `auth_extractor.rs:143-196`; `channel_access.rs:275-287` | original credential still current (bot fingerprint; account/Lore jti), ban; holds membership + credential readers | channel access | wrap mutations; check access inside `.run` |
| `AppState::is_admin` | `state.rs:813-824` | owner / `admin_user_ids` / Admin role; **false for registry bots** | — | admin gates |
| `require_access` (+ `require_participation`, `require_channel[_with_read_gate]`) | `channel_access.rs:159-189,252-266,315-355` | channel exists, no channel ban, role gate, **member** or (ordinary channel ∧ `is_admin`); participation adds timeout + rules | nested id ↔ channel; trigger rule | **the bot confinement point**: pass `auth.user_id` and the resource's real channel |
| bot self-join refusal | `api/channels.rs:531-537` | bot not already a member → 403 | other membership sources | — |
| `require_owner` + `owner_bot_operation` | `api/bots.rs:83-90`; `auth_credentials.rs:64-105` | not bot, is owner; rechecked under revocation reader (human, unexpired, unrevoked, unbanned) | step-up | all `/api/bot/*` management |
| `set_bot_channel_access` | `api/bots.rs:248-291` | target in bot registry, channel exists, not DM/group, project kind for `/project-access`; membership writer held | — | the only owner grant path |
| `authorize_bot_post` → `require_trigger` | `api/bots.rs:513-586` | `require_participation`; no encryption pending/enabled, member consent (`api/e2ee.rs:773-792`); not Live; `replyTo` = undeleted same-channel message by a non-bot, ≤15 min, @-mentions the bot — or owner "unprompted" exception | content, reuse, rate, `admit_current`, safety rules | only `/api/bot/send-message` (requires `is_bot`, `:368`) |
| `LoreReadUser`/`LoreWriteUser` | `api/lore_auth.rs:49-160` | **`wblore_` only**: record unrevoked, exact scope, revocation floors, user active with password hash, unbanned, path `{channel_id}` = token channel, write scope, strict membership | for JWT/Bot nothing beyond `AuthUser`; role capability | Lore file routes only |
| `validate_current_capability` | `api/lore_auth.rs:166-224` | `wblore_`: reloads record, human + registered, member | no-op for JWT/Bot (`:172-174`) | after `admit_mutation` in every Lore-token handler |
| `ensure_channel_member` | `api/lore.rs:435-446` | active principal, `require_access`, strict member list | capability | every Lore handler |
| `can_lore` | `api/lore.rs:289-315` | owner/admin → all; stored-role bundle; else default policy | which repo (server-global) | Lore writes, after membership |
| `account` / `allowed` / `administrator` | `api/service_access.rs:93-151,171-175` | not guest/bot, active with password; service registered ∧ exposed; exact builtin-role or custom-role grant; admin routes add `admin_auth` | step-up | `/api/services*`, `/api/admin/service-access` |

### Sharp edges
1. **The extractor confines nothing.** The matrix's "AuthUser bearer" means human JWT *or* bot. On a route with only `AuthUser`, a bot acts as an ordinary non-guest, non-admin account: e.g. blob upload (`api/blobs.rs:66-73`), E2EE device registration (`api/e2ee.rs:290-299`), listing every ordinary channel (`api/channels.rs:84-89`, `channel_access.rs:193-225`), channel metadata behind the role gate only (`api/channels.rs:99-109`). `!is_guest` gates admit bots. Handler-level `auth.is_bot` branches (grep of `src/`) are, under `api/`: `auth.rs:511,701`, `boosters.rs:182`, `community.rs:81`, `field.rs:590`, `friends.rs:34`, `games.rs:24`, `jobs.rs:37`, `lore.rs:1681`, `media.rs:306,356,374,415`, `messages.rs:149`, `push.rs:108,213,268`, `server_center.rs:830`, `service_access.rs:94`, `voice_policy.rs:335`, `workspace.rs:151`, `project_tasks.rs:166,182`, `project_runs.rs` (worker binding); plus `auth_credentials.rs:81,130,295,337`. Everywhere else a bot is confined only if the handler calls `require_access`/`require_participation`.
2. **Two notions of bot.** WDB `User.is_bot` is never set true (`/home/user/wabi/core/crates/wabidb/src/domain/mod.rs:50`, `…/wabidb/src/projections/users.rs:50`), so `api/games.rs:95,107` and `api/admin.rs:1764` test a dead flag. Only `auth.is_bot` / `state.is_bot_user` (`state.rs:779`) are real. API-created bots carry a dummy bcrypt hash (`api/bots.rs:108-110`), so `!password_hash.is_empty()` "registered human" proxies pass for bots (`channel_access.rs:140`, `socketio/dm_moderation.rs:42-43`, `socketio/group_membership.rs:44-52`).
3. **Only `is_admin` excludes bots.** `is_owner`, `has_role`, `get_user_highest_role` do not (`state.rs:747-804`): moderator gates via `has_role` (`api/albums.rs:239`, `api/forum.rs:27`, `api/gallery.rs:25`, `api/whiteboard_policy.rs:154`, `channel_access.rs:136`) and `can_lore`'s stored `owner`/`admin` shortcut (`api/lore.rs:308`) honour a role held by a bot.
4. **Trigger rule and audit live in one handler.** `/api/messages` refuses bots (`api/messages.rs:149`), but Lore promote writes a chat message as the caller with no `is_bot` check (`api/lore.rs:894,1133-1142`; needs membership of both channels and a Lore capability, `:977`). A trigger is not consumed: one mention permits unlimited posts for 15 minutes; "unprompted" skips every trigger check (`api/bots.rs:548`). `handle_send_message` never calls `admit_current` and skips the safety rules and room-owner check `/api/messages` applies (`api/messages.rs:160,191-217`). Audit lines are written only there (`api/bots.rs:385-394,417-425`) and for owner actions; other bot writes (wiki, cards, forum, Lore, uploads) are unaudited.
5. **Grant = membership, and the owner grant is not the only source.** People can put a bot in a DM or group (`socketio/dm_moderation.rs:42-43,98`; `socketio/group_membership.rs:44-52,159`); legacy self-joins persist (`api/bots.rs:220-222`); breakout rooms copy members (`socketio/breakout_ops.rs:328`, UNVERIFIED for bots). `handle_unprompted` lacks the DM/group refusal (`api/bots.rs:295-328` vs `:270`), and the exception is cleared only by owner revoke (`:279-283`, sole `set_unprompted(false)` caller).
6. **`LoreWriteUser` is not write permission.** For JWT/Bot the `write` flag and channel binding are skipped (`api/lore_auth.rs:61-63`). Extractor-time `authenticate` does not test `is_registered` or the bot registry (`:109-150`); `validate_current_capability` does (`:206-214`).
7. **Lore capability is global and admin-tunable.** Default policy `open` gives every roleless member (bots, write tokens) all capabilities except `lore.admin` (`api/lore.rs:295-303`); any server admin flips it over Socket.IO (`socketio/wiring_handlers.rs:159-180,281-293`). A failed persist still changes memory (`lore_roles.rs:257-262`); a corrupt file loads empty instead of stopping startup (`:118-125`).
8. **Signed URL.** Identity is the query `uid`, overriding any header credential (`api/lore.rs:2317-2343`); `revision` is unsigned (`:26` vs `:2271-2273`); it outlives logout/rotation for up to 1h (only active principal + membership rechecked, `:2344-2345`).
9. `OptionalAuthUser` turns a bad or erroring credential into anonymous (`auth_extractor.rs:379,386`); `OptionalLoreReadUser` refuses to (`api/lore_auth.rs:255-262`).
10. **Service access.** `effective_role` re-derives admin from `admin_user_ids`/stored role, not `is_admin` (`api/service_access.rs:113-131`); `PUT /admin/service-access` has no step-up (`:171-175`); stale service/member ids are retained (`:238-259`), so a reused service id inherits old grants.
11. **Webhooks.** Outbound POST is unsigned plaintext (`bot_delivery.rs:166-176`). Comments claim URLs were validated at registration (`:65-69`), but `upsert_webhook` stores them verbatim (`adapter/mod.rs:1605-1631`) and has no non-test caller; `refresh_mirror_cache`, the "webhook receiver", needs a member account (`api/lore.rs:1232-1258`).

### Intentional openness
- Bot tokens work on ordinary `AuthUser` routes; no read/post scopes; non-chat writes bounded by grants only: `docs/SECURITY-MODEL.md:188-210`, `state.rs:809-812`.
- Owner cannot grant DMs/groups; members decide: `api/bots.rs:202-205,270-272`; test `tests/project_wiki_bot_contract.rs:1132`.
- Bot tokens ignore account revocation floors: test at `auth_extractor.rs:664`.
- Lore tokens get no owner/admin exemption and are not account credentials: `api/lore_auth.rs:1-2,136-137`; test `tests/lore_credential_contract.rs:361`.
- Discovery is not content access: `channel_access.rs:1-2`.
- Signed downloads need no header: `api/lore.rs:2239-2241`, `api/lore_auth.rs:255-258`.
- Bot audit is best-effort, not tamper evidence: `bot_policy.rs:13-15,167-169`.
- `hermes-bot` is auto-registered at startup, its token discarded: `startup.rs:489-498`, `api/bots.rs:503`.
- `GET /api/addons/lore/health` has no extractor and returns status only: `api/lore.rs:2874-2886`.
- Service targets may be loopback/private; they come from the operator's file only: `api/service_access.rs:44,74-76,319`.

### How to test denial
Harness: `create_api_router(state.clone()).with_state(state.clone())` + `oneshot`; paths omit `/api` (`tests/lore_credential_contract.rs:366-372`). Credentials: `jwt(&state, uid)` (`tests/project_wiki_bot_contract.rs:21-39`); bot = `create_user` + `bot_registry.create` → `"Bot {token}"` (`:1061-1063`); owner = `claim_owner` + `owner_user_id` (`:1058-1059`); trigger via `human_post`/`bot_reply` (`:1021-1049`); Lore token via `connect_token` (`tests/lore_credential_contract.rs:120-129`; numeric channel = hex of `ch_…`, `:115`). Per route try: ungranted bot (403); bot in channel A with channel B's record id; `wblore_` on a non-Lore route (401) and on the wrong repo (403); a bot holding an Admin role. Models: `tests/project_wiki_bot_contract.rs:1054,1164,1208`, `tests/service_access_contract.rs:159,294`.

---

## Part 3 — Channel, DM, call and upload authorization

### Scope
Paths are relative to `/home/user/wabi/core/crates/wabi-server/` unless they start with `docs/`, `.agents/` or `core/` (then relative to `/home/user/wabi/`). `CA` = `src/channel_access.rs`, `CL` = `src/call_access.rs`. Read fully: CA, CL, `src/community_roster.rs`, `src/upload_registry.rs`, upload serving in `src/app_router.rs`, `docs/architecture/POLICY_SYSTEM.md`, the SKILL, and the authz tests and helpers in both contract suites. Cross-checked callers in `src/api/{channels,incidents,forum,calls,upload,albums,messages,community}.rs`, `src/socketio/shared.rs`, `src/adapter/mod.rs`, `src/state.rs`. Nothing was run.

### Principals
- **Anonymous**: in this layer reaches only `GET/HEAD /uploads/{filename}`.
- **Account**: `AuthUser.user_id`, with flags `is_guest` and `is_bot`.
- **Owner**: `state.is_owner` (`src/state.rs:771`). **Admin** = owner, or `config.admin_user_ids`, or RBAC `Admin`; never a bot (`src/state.rs:813-824`). **Moderator** via `has_role` (`src/state.rs:785-804`).
- **Channel member**: a row in the channel-members projection (CA:56-70). The row's `MemberRole` (`core/crates/wabidb/src/domain/mod.rs:220`) is not read by any guard in CA.
- **Group owner**: derived, not a credential (CA:44-54).
- **Call participant**: un-left participant row (CL:87-101). **Direct-call peer**: uid embedded in session id `dm:user-A:user-B` (`core/crates/wabidb/src/projections/call_sessions.rs:17-38`).

Channel kinds (`core/crates/wabidb/src/domain/mod.rs:114-137`). The persisted `channel_kind` decides policy, never ID spelling (CA:157-158).
- **Conversation** = `Dm | GroupDm` (CA:38-40): membership-only with no admin/owner bypass (CA:183-184); hidden from non-members (CA:210); no self-join (`src/api/channels.rs:523-526`); exempt from role gates and rules-ack (CA:176, CA:232); not creatable or deletable through `/channels` (`src/api/channels.rs:279-281`, `426-436`).
- **Ordinary** = the 12 other kinds: listed to every authenticated account unless channel-banned or role-gated. Any non-bot account, guests included, may self-join (`src/api/channels.rs:509-556`); bots only by owner grant (`:531`). Content needs a member row, or admin.
- **Voice** under a Voice parent (breakout) inherits the parent's ban, membership and gates; a Category parent is ignored (CA:89-115). Only `Voice | GroupDm` are valid channel call scopes (CL:71-73).
- **Planning | Lore** ("project"): `require_project` is a kind check only, no auth (`src/api/project_tasks.rs:42-57`).
- Announcement, Reception, Category: no kind-specific rule in CA.

### Guards

| Guard | Where | Checks | Does NOT check | Correct usage |
|---|---|---|---|---|
| `is_member` | CA:56 | uid>0 and exact member row; decode errors propagate | kind, ban, role gate | building block |
| `channel_role_allows` | CA:74, CA:122 | Server Center `min_role` and community-role gate; Moderator+ bypasses the community role; `member` needs an active user with a password hash (CA:139-141); Voice parent chain | membership of the channel; ban on the channel itself; returns true for an ungated Dm/GroupDm for anyone | ordinary channels only (discovery, join, eviction); branch on `is_conversation` first (`src/api/channels.rs:99-104`) |
| `require_access` | CA:159 | channel exists and active (404; `src/adapter/mod.rs:999-1015`); channel ban, admins included (CA:169-175); role gate if ordinary; then member row, or admin if ordinary | timeouts, rules-ack, guest/bot, credential currency, authorship | **READ** guard for every kind; membership-only for Dm/GroupDm |
| `require_participation` | CA:252 | `require_access` + channel timeout (CA:261) + rules-ack for ordinary kinds, owner exempt (CA:227-248) | credential currency, nested-ID parentage, authorship | **WRITE** guard, inside `admit_mutation(..).run` (`src/api/incidents.rs:49-53`) |
| `require_channel` (layer) | CA:315 | `AuthUser`, then `require_access` on path `{channel_id}`; rules-ack on POST/PUT/PATCH/DELETE | **timeouts**; body/query IDs; params not named `channel_id` | router floor (`src/api/project_tasks.rs:37`); write handlers still call `require_participation` |
| `require_channel_with_read_gate` | CA:337 | same; for GET/HEAD also holds `membership_gate` read and `admit_current` across the handler | takes no gate for other methods | `src/api/wiki.rs:34`, `forum.rs:68`, `gallery.rs:56`, `incidents.rs:23` |
| `discoverable_channels` | CA:193 | ordinary: not banned and role gate; conversations: member only | ordinary membership (listing is not content access) | `src/api/channels.rs:85`, `src/socketio/presence.rs:94` |
| `group_owner` | CA:44 | pure: explicit owner if still a member, else oldest `(joined_at, user_id)` | caller, kind, access | after `require_access` and a GroupDm kind check, compare to actor (`src/socketio/group_membership.rs:253-272`) |
| `admit_mutation` / `.run` | CA:275, CA:290 | holds `membership_gate` read; `admit_current` rechecks revocation, expiry, server ban (`src/auth_extractor.rs:143-195`) | any channel rule | wraps REST mutations |
| `publication_gate`, `membership_gate` | CA:31, `src/state.rs:154` | nothing; ordering locks | authorization | re-run `require_access` after acquiring (`src/api/messages.rs:221-222`) |
| `require_principal` | CL:29 | uid>0, user exists and `is_active` (401) | guest, ban | |
| `require_scope` | CL:49 | principal; id shape; `dm:` id means caller is in the pair; `channel:X` must equal the channel; otherwise `require_access` and kind Voice/GroupDm | for direct calls: DM existence, the channel hint; ids without a prefix are not bound to the channel | create (`src/api/calls.rs:135`), then re-check persisted scope (`:151-159`) |
| `require_session` | CL:77 | session exists; `require_scope` against the **persisted** `channel_id` | `active`, participation, host | every `/calls/sessions/{id}` handler |
| `require_participant` | CL:87 | session active and caller has an un-left row | channel access | after `require_session`; target too (`src/api/calls.rs:324-340`) |
| `signal_visible` | CL:103 | broadcast, or to/from uid | session access; stale signals (`src/api/calls.rs:381-384` adds a start-time filter) | filter only |
| `can_access_channel` = `can_access_dm`, `require_socket_channel` | `src/socketio/shared.rs:943-960` | `require_access` | timeout, rules-ack | socket reads |
| `message_in_channel` | `src/socketio/shared.rs:964` | durable message belongs to the claimed channel and is not deleted | caller rights | pair with a channel guard |
| `serve_upload` | `src/app_router.rs:35-65` | filename shape, revocation (410), path inside uploads dir | **caller** (`_auth: OptionalAuthUser` is unused), membership, registry presence | none |

### Sharp edges
1. **The layer is not a write guard.** `require_channel*` omits timeouts (CA:323-329 versus CA:261). Timeouts are enforced only in `require_participation` and inline at `src/api/messages.rs:170`, `src/api/bots.rs:520`, `src/api/project_runs.rs:285`, `src/socketio/messages.rs:77`, `src/socketio/media_reactions_signaling.rs:332`. A mutation guarded only by the layer, `require_access`, `can_access_channel` or `require_socket_channel` admits a timed-out member; `require_access` alone also skips rules-ack.
2. **`channel_role_allows` alone is not access.** It checks no membership and no ban on the channel itself, and is true for conversations. `get_channel` uses it deliberately for ordinary metadata and adds the ban check itself (`src/api/channels.rs:99-109`).
3. **Upserting updates (nested ID vs parent).** `WdbAdapter::update_incident` creates the record when `(channel_id, incident_id)` is absent, with `reporter_user_id: 0`, committed as actor 0 (`src/adapter/mod.rs:3045-3099`, None arm `:3071-3084`). Same shape: `update_wiki_page` (`:2574-2594`), `update_forum_post` (`:2820-2839`), `edit_gallery_work` (`:3852-3868`). A foreign record ID under a permitted channel path creates an alias unless the handler first loads it under that channel and returns 404 (`src/api/incidents.rs:113-117`, `src/adapter/wiki_checks.rs:35-37`, `src/api/forum.rs:30-42`).
4. **Globally keyed IDs carry no parent**: messages (`delete_message(message_id, actor)`, `src/adapter/mod.rs:1304`), albums (resolved first by `authorized_album`, `src/api/albums.rs:79-90`), call sessions, upload filenames. A caller-supplied channel ID is not authority (`src/socketio/shared.rs:962-963`).
5. **Authorship is separate.** Channel guards never check the author. Staff moderation must exclude conversations (`src/api/forum.rs:18-28`). `update_incident` and `resolve_incident` require participation only (`src/api/incidents.rs:100-166`); whether that is intended is UNVERIFIED.
6. **Uploads.**
   - `init_upload` skips the channel check when `channel_id` is empty (`src/api/upload.rs:174`).
   - `upload_chunk` has no `AuthUser`, only the per-upload token (`:301-326`); `complete_upload` rechecks participation (`:432-434`). `docs/architecture/POLICY_SYSTEM.md:80-83` says this path is not certified.
   - Any top-level file in the uploads dir is served, registry record or not (`src/app_router.rs:84-102`).
   - Registry `channel_id` is used for authorization only at `src/api/boosters.rs:319-333` and `src/socketio/messages.rs:196-207`.
   - Revoke is admin (`src/api/admin.rs:2025-2036`); byte deletion is owner (`src/api/server_center.rs:1505-1519`).
7. **404 before 403.** `require_access` reveals whether any channel ID, DMs included, exists (CA:160-164).
8. **Stores hold no authz.** `CommunityRosterStore::update_db` trusts `actor_user_id` (`src/community_roster.rs:220-225`). The checks are in `src/api/community.rs:20-53`, `:80-97`: GET needs an active registered non-guest non-bot account; PUT needs owner plus step-up.
9. **Legacy gate.** `join_channel` also reads a raw `min_role` field where moderator ranks equal to member (`src/api/channels.rs:542-552`).
10. **Docs drift.** The matrix lists `/uploads/{filename}` as "AuthUser bearer" (`docs/audits/2026-11-authorization-matrix.md:368`), which is wrong, and marks layer-guarded routes REVIEW (`:157-158`, `:339-342`). The SKILL says content routers use `require_channel` (`.agents/skills/wabidb/wabidb-api-handlers/SKILL.md:100-102`); they use the read-gate variant. Its example write handler (`:181-192`) omits `admit_mutation` and `require_participation`.

### Intentional openness
- `/uploads/{filename}` is a capability URL: `src/upload_registry.rs:3-5`; `docs/audits/FILE_SECURITY_AUDIT_DECISION_2026-07-31.md:27-31`, `:80-84`; `docs/SECURITY-MODEL.md:136-137`. An anonymous 200 is asserted at `tests/upload_range_contract.rs:59-69`.
- Ordinary-channel discovery and self-join by non-members: CA:1-2, CA:191-192; `tests/channel_access_contract.rs:660-684`.
- Timed-out members can still read: CA:254-256.
- Staff may open role-gated rooms without holding the community role: CA:151-153.
- Direct calls need no DM channel and ignore the UI channel hint: CL:47-48; `tests/channel_access_contract.rs:2161-2180`.
- A GroupDm owner may end a call stranded by its departed host; admins may not: `src/api/calls.rs:282-292`.

### How to test denial
- **Helpers** in `tests/channel_access_contract.rs`: `server` :44, `jwt` :72 (non-guest access token for any uid), `request` :91 (empty token sends no header; the router is `create_api_router`, so paths omit `/api`), `users` :118 (member, outsider, owner), `channel` :134, `SocketClient` :1555-1644 (needs `create_socket_layer`, :1197-1199).
- **Helpers** in `tests/resource_ownership_contract.rs`: `channel(&[members])` :110, `role` :126, `removed_while_reading_body` :586-622 (removal during a streamed body).
- **Expected matrix**: anonymous 401, outsider 403, member 200, owner 200 on ordinary channels (`tests/channel_access_contract.rs:214-219`); owner 403 on Dm/GroupDm (`:609-619`, `:712-716`).
- **Alias test**: permitted channel path plus another channel's record ID must give 404 and an unchanged `applied_commit_seq` (`tests/resource_ownership_contract.rs:535-569`; `tests/channel_access_contract.rs:2410-2430`).
- **Side effects**: assert none in projections or `session_messages` (`tests/channel_access_contract.rs:267-294`).
- **Not covered**: neither suite sets a channel timeout (no `restrict_channel` call in `tests/channel_access_contract.rs`).
- **Gate**: `cargo test -p wabi-server --features addons --test channel_access_contract` (SKILL:113).

---

## Part 4 — Realtime: Socket.IO and native WebSocket

### Scope
Realtime layer of `/home/user/wabi/core/crates/wabi-server` (paths relative to its `src/`; `sio/` = `socketio/`): Socket.IO namespace `/` (98 `socket.on` in `sio/wiring.rs`; all handler files `include!`d into one flat module, `socketio_impl.rs:1-23`) and native WebSocket `/ws` (`websocket.rs`, mounted `app_router.rs:1035`). Not compiled: `socket.rs` (no `mod socket`, `lib.rs:50-57`) and `sio/media_reactions_signaling_legacy.rs`. Read-only source review; nothing executed.

### Principals
- **Socket.IO account**: `SioIdentity{user_id, username, is_guest}` copied from the handshake JWT (`sio/shared.rs:170-175`). `username`/`is_guest` are connect-time snapshots; roles (`is_admin`, `is_owner`, `has_role("Moderator")`) are read live per event.
- **Guest**: signed token, `is_guest=true`, real `sub>0`; admitted. Every authenticated socket has stable id `user-N` (`sio/shared.rs:1732-1748`).
- **Password-less/bot rows** pass `ensure_active_principal` (`auth_extractor.rs:246-257`); Socket.IO never calls `ensure_human_principal` (HTTP does, `auth_extractor.rs:231`). Whether a bot can hold an access JWT: UNVERIFIED.
- **Anonymous**: rejected from the namespace; may hold `/ws` open for 5 s unauthenticated (`websocket.rs:119-121`).
- **Native WS account**: `AuthUser` from `authenticate_access_token` + `call_access::require_principal`.

### Guards
| Guard | file:line | Checks | Does NOT check | Correct usage |
|---|---|---|---|---|
| `authorize_socket_connect` → `authorize_socket_identity` (namespace middleware) | `sio/shared.rs:135-165`, attached `sio/wiring.rs:894` | handshake `auth.token`: signed, unexpired (60 s leeway) JWT, `token_type` ""/"access", not step-up, `sub>0` (`:185-234`); not revoked; `ensure_active_principal`; ban list available (fail closed) and not server-banned | channel/role; human principal; Origin | Only connect gate; never re-run |
| `resolve_identity` | `sio/shared.rs:865-939` | per call: stored token not revoked (signature yes, `exp` ignored `:996`), account active, not server-banned; failure emits `auth-revoked`/`ban` and disconnects | token expiry; channel access; role; `jti`/`iat` returned blank (`:935-936`) | First line of any handler that reads or mutates |
| `scoped_socket_event` | `sio/shared.rs:824-839` | Nothing. Runs the callback under `instance_operations::scoped` (`instance_operations.rs:140-149`) and a task-local cell so all `resolve_identity` calls share one `revocations` read guard (`:841-854`); revocation writers wait for the callback | identity, ban, access | Wrapper only; a guard must run inside |
| `membership_gate` read/write | `state.rs:154`; pattern `sio/wiring.rs:48` | Nothing; orders callbacks against membership/role writers (write taken at `wiring.rs:256,272,288-312,492,502,511,527,536-561,765,773`; group ops `sio/group_membership.rs:129,234`) | authorization | — |
| `require_socket_channel` | `sio/shared.rs:953-960` | `resolve_identity` + `channel_access::require_access` (`channel_access.rs:159-189`): channel exists; ban list available; not channel-banned; role gate on non-conversations (staff rank ≥2 bypass `:151-154`); member, or admin on non-DM/GroupDm only | channel kind; timeout/mute/rules; message-in-channel; guest status | Read gate. Writes add `require_participation` (`channel_access.rs:252-266`); message IDs add `message_in_channel` (`sio/shared.rs:964-971`) |
| `require_call_channel` | `sio/call_security.rs:302-320` | `resolve_identity` + `require_access` + exact `ChannelKind` | voice-policy capacity/entry mode; moderator role | Voice/group call handlers |
| `authorize_wabidb_session_join` | `sio/call_security.rs:368-421` | stable id starts `user-`; `dm:a:b` → caller is a or b; `channel:<id>` equals `channelId` and this socket is in the voice roster or group `connected_participants` | DM channel, dm link, peer consent; guests (comment `:376-378` stale) | After the `require_access` pre-check, `sio/media_reactions_signaling.rs:33-41` |
| `signaling_consent` | `sio/media_reactions_signaling.rs:440-484` | no `channelId` → `dm_link_exists`; else `require_access`, optional `membershipRevision`, Voice: both rostered (never for p2p calls `:462`), GroupDm: both connected participants | that the callee answered | `call-offer`, `call-answer-sdp`, `call-ice-candidate`, `webrtc-*` |
| `p2p_account_target` | `sio/media_reactions_signaling.rs:1047-1051` | target is canonical `user-N`, active principal | any relationship | `p2p-*` |
| `breakout_moderator` / `voice_relocation_allowed` | `sio/breakout_ops.rs:52-84` | Voice parent access + non-guest admin/Moderator; relocation: self or moderator, target active and can access destination | voice-policy admission | breakout events |
| admin pattern `identity.is_guest` or `!is_admin`; `require_lore_roles_admin` | e.g. `sio/wiring_handlers.rs:331,414,159-180` | live admin role | actor-vs-target rank (only `admin-ban-user` `:445-450`) | — |
| `group_actor` / `change_group_admitted` | `sio/group_membership.rs:32-42,239-339` | non-guest; `require_access`; GroupDm; owner for add/kick; `expectedRevision` | — | group events |
| `/ws` `authenticate` | `websocket.rs:88-96` | HTTP access-token rules + `exp` with no leeway + `require_principal`; re-run every 1 s (`:123`), per message (`:147`), per push (`:190`); re-auth only for same user (`:142`) | Origin | — |
| `require_session` / `require_participant` / `signal_visible` | `call_access.rs:77-107` | session visible to user / user is participant / signal addressed to user | — | `/ws` subscribe and push |

**Rooms** (one flat string namespace; no global room):
- `<socket.id>` at connect (`sio/wiring.rs:35-37`); `user-N` only in the `join` handler (`sio/presence.rs:38-39`).
- `<channelId>`: `join` auto-joins visible DM/GroupDm (`sio/presence.rs:108`); `join-channel` after access check (`:694-727`); `create-dm` initiator (`sio/dm_moderation.rs:135`).
- `wabidb-call-<session>` (`sio/media_reactions_signaling.rs:57-58`); `wb:<boardId>` (`sio/whiteboard_ops.rs:223-224`); `game:<channelId>` (`sio/game_ops.rs:291,355,376`).

**Removal**:
- `evict_channel_user` (`sio/shared.rs:49-66`; callers `sio/messages.rs:151`, `sio/wiring_handlers.rs:386,605`, `api/messages.rs:212`, `api/server_center.rs:330,896,1436`).
- `evict_channel_disallowed` (`sio/shared.rs:70-85`; `api/server_center.rs:333,663,756`).
- `revoke_group_devices` (`sio/group_membership.rs:426-537`; also pushes `CallAccessRevoked` to `/ws`).
- `evict_server_user` (`sio/shared.rs:88-95`; `sio/wiring_handlers.rs:476`, `api/server_center.rs:1426`) and `disconnect_revoked_sockets` (`sio/shared.rs:100-117`; `sio/wiring_handlers.rs:483`, `state.rs:891`, `auth_credentials.rs:203,275,431`, `recovery_codes.rs:298`) disconnect.

**Emit scope**: everyone = `io.emit`, `io.broadcast().emit`, and `io.to(<empty Vec>)`; room = `io.to(room)`; caller = `socket.emit`. HTTP handlers emit through `state.socket_io()` (`state.rs:326-337`). Messages go to `io.to(channel_id)` (`sio/messages.rs:338`) or, for DMs, `user-N` rooms of current members (`:287-314`).

**Events taking a client-supplied channel/room/user/call ID**:
- `presence.rs`: join-channel
- `messages.rs`: message, load-history, delete-message, clear-channel-messages, typing
- `message_ops.rs`: sync-newer, retry-message, mark-channel-as-read
- `group_members_messages.rs`: edit-message, toggle-pin-message, update-group-avatar, kick-group-member, leave-group, add-group-member
- `group_membership.rs`: create-group
- `dm_moderation.rs`: create-dm, delete-dm, ban-user
- `voice_channels.rs`: voice-channel-join, -subscribe, -unsubscribe, -leave, -kick
- `voice_moderation.rs`: voice-mute, voice-unmute, voice-deafen, voice-undeafen
- `direct_calls.rs`: call-initiate, call-answer, call-reject, call-cancel, call-end, call-route-change
- `group_calls.rs`: group-call-leave, group-call-stop-ringing
- `media_reactions_signaling.rs`: join-wabidb-call, wabidb-media, add-emoji-reaction, remove-emoji-reaction, call-offer, start-screen-share, stop-screen-share, call-recording-set-active, webrtc-offer/-answer/-ice-candidate, p2p-offer/-answer/-ice-candidate
- `wiring.rs` (inline): call-answer-sdp, call-ice-candidate
- `wiring_handlers.rs`: assign-role, remove-role, admin-ban-user, admin-unban-user, update-channel-settings, delete-emoji, lore-roles-upsert, lore-roles-delete
- `badges_ops.rs`: assign-badge, remove-badge
- `channel_ops.rs`: create-thread, pin-channel, unpin-channel, reorder-channels
- `breakout_ops.rs`: create-breakout-rooms, close-breakout-rooms, move-user-to-breakout, move-user-to-voice-channel
- `whiteboard_ops.rs`: whiteboard:join, :leave, :snapshot, :patch, :cursor
- `game_ops.rs`: game:join, :leave, :create, :claim, :move, :pass, :resign

### Sharp edges
1. **Authorization is per handler.** The wrapper and gate check nothing; a handler without `resolve_identity`/`require_socket_channel` runs on the connect-time identity. `admin-ban-user` deliberately skips the wrapper (`sio/wiring.rs:500-502`) and uses `resolve_identity_under` with the revocation writer (`sio/wiring_handlers.rs:411-412`).
2. **Idle sockets are only removed by explicit eviction.** Nothing periodic re-validates. Revocation and server ban have eviction callers (above); an account becoming inactive is noticed only on that socket's next guarded event. No eviction caller for non-guest account removal found: UNVERIFIED outside this crate.
3. **`io.to(<empty Vec>)` broadcasts to the namespace** (`socketioxide-core-0.16.1/src/adapter.rs:570-595`, `socketioxide-0.16.3/src/operators.rs:192-195`). Instance: `call-recording-set-active` accepts scope `"direct"` with no call check and empty `channel_ids` (`sio/media_reactions_signaling.rs:700-701`); on disconnect `recording_presence_departure_rooms` returns empty (`:791-815`) and `sio/presence.rs:510-518` sends `call-recording-presence-changed` to everyone. Check every computed room list (guarded examples: `sio/group_membership.rs:485,496`, `sio/media_reactions_signaling.rs:251`).
4. **Global emits carry scoped data**: voice rosters with socketId/username (`sio/voice_channels.rs:143-165,296-304`, `sio/voice_moderation.rs:16,70-80`, `sio/breakout_ops.rs:579-583`) reach non-members of role-gated voice channels; `init` gives any socket the full member roster and all voice rosters (`sio/presence.rs:80-83,140-152`); `user-banned` with reason (`sio/wiring_handlers.rs:497`); `lore-roles-updated` snapshot although listing is admin-only (`:185-201`).
5. **Eviction gaps**: helpers never leave `game:<channelId>`; `evict_channel_games(channel_id)` instead deletes the whole channel's game (`sio/shared.rs:62,82`, `sio/game_ops.rs:278-280`); they do not touch the in-memory voice roster (`sio/shared.rs:49-85`); `evict_channel_disallowed` takes no publication gate (vs `:53`). Any HTTP route that removes membership or raises a gate without calling these leaves the socket in `<channelId>`.
6. **`user-N` room exists only after `join`**; group code enumerates sockets instead for that reason (`sio/group_membership.rs:97-109`).
7. **Unilateral call link**: `call-initiate` to any existing account (no DM/friend/block/guest check, `sio/direct_calls.rs:311-329`) records `dm_link_remember`, which satisfies channel-less `signaling_consent` before any answer. `p2p-*` needs no relationship at all.
8. **`user_id <= 0` is not a guest check** (handshake requires `sub>0`, `sio/shared.rs:224-227`): `sio/media_reactions_signaling.rs:316,389`, `sio/voice_channels.rs:609`, `sio/messages.rs:46`, `sio/whiteboard_ops.rs:172,270,374`. Only `identity.is_guest` excludes guests.
9. **Username-based authorship**: `delete-message` (`sio/messages.rs:462-470`), `edit-message` (`sio/group_members_messages.rs:80-95`). Rename/reuse impact: UNVERIFIED.
10. **Rank asymmetry**: `assign-role`/`remove-role` protect owner and config admins only (`sio/wiring_handlers.rs:346-367,556-609`). Target IDs unvalidated: `voice-*` moderation only `>0` (`sio/voice_moderation.rs:29-30`), badges (`sio/badges_ops.rs:94,156`), `parentId` (`sio/wiring_handlers.rs:658-663`).
11. **Voice relocation** mutates the roster (`sio/breakout_ops.rs:114-173`) without the policy/capacity/admission path of `voice-channel-join` (`sio/voice_channels.rs:16-21,78-116`). Whether intended: UNVERIFIED.
12. **Client-declared attributes**: whiteboard `clientClass` gates `desktop_only` (`sio/whiteboard_ops.rs:213-221`); cursor relays client username/color (`:463-475`). `apply_reaction_role` runs after the gated handler returns (`sio/wiring.rs:448-476`); its checks: UNVERIFIED.
13. **`/ws`**: no Origin check in `websocket.rs`: UNVERIFIED elsewhere.
14. **Doc drift** in `docs/audits/2026-11-authorization-matrix.md`: rows 424/426/447/448 say `read_owned` where code takes `write_owned` (`sio/wiring.rs:256,272,492,502`); row 391 lists uncompiled `socket.rs`. `emit_lore_file_changed` in `api/lore.rs` emits to the channel's own room `ch_{:x}`, which sockets enter through the access-checked `join-channel`. (Corrected 2026-12: an earlier version said no socket joins it.)

### Intentional openness
- Sockets outlive token `exp`: comments `sio/shared.rs:862-864,973-979`, test `:1157-1165`.
- Signed guests admitted: `auth_extractor.rs:244-245`; test `tests/realtime_security_contract.rs:206`.
- `wabidb-ping` unauthenticated echo: "Stateless by design" (`sio/wiring.rs:364-366`).
- Voice rosters of Voice-kind channels are a "globally visible voice-roster API" (`sio/call_security.rs:299-301`).
- Direct calls ring any account regardless of presence (`sio/direct_calls.rs:295-298`; test `tests/channel_access_contract.rs:1306`).
- Current group membership suffices to join an existing group call (`sio/direct_calls.rs:379-382`; test `tests/channel_access_contract.rs:1223`).
- `admin-unban-user` skips hierarchy (`sio/wiring_handlers.rs:500-502`).
- Breakout self-move (test `tests/realtime_security_contract.rs:466-532`).
- Direct-call `channelId` hints ignored as authority (`call_access.rs:47-48`, `sio/media_reactions_signaling.rs:30-32`).
- No-op stubs with no guard and no comment: `rejoin` (`sio/wiring.rs:80-82`), `retry-message`, `mark-messages-as-read`, `mark-channel-as-read` (`sio/message_ops.rs:4-27`), `set-role-display-name` (`sio/wiring_handlers.rs:739-745`), `whiteboard:leave`, `game:leave`.

### How to test denial
- **Integration harness**: `tests/realtime_security_contract.rs:22-203` has `server`, `accounts`, `claims(uid, guest)`, `jwt`, `app`, and `SocketClient::{namespace, connect, emit, event, barrier}`, an Engine.IO polling client over tower `oneshot`. `namespace` returns the raw connect result for rejection asserts; `barrier` round-trips `get-role-definitions` to prove ordering. Pattern: emit as the outsider, await the handler's `*-error` event or `barrier()`, then assert durable state unchanged and that a second client received nothing.
- **Same client shape**: `tests/channel_access_contract.rs:1583-1644`; pure policy calls via `wabi_server::socketio::can_access_channel` (`:801-827`).
- **Unit level**: `socket_event_admission_tests::fixture()` (`sio/shared.rs:1256-1360`) yields a real `SocketRef` for calling handlers inside `scoped_socket_event`.
- **Native `/ws`**: `tests/call_state_contract.rs:158-193` drives a real listener with `tokio_tungstenite`.
- **Command**: `.agents/skills/wabidb/wabidb-api-handlers/SKILL.md:113` gives `cargo test -p wabi-server --features addons --test channel_access_contract`; flags for the other test files: UNVERIFIED.

---

## Part 5 — Router layers, node principals and the test harness

### Scope
Read: `app_router.rs`, `api/routes.rs`, `instance_operations.rs`, `anchor.rs`, `helper_api.rs`, `helper_client.rs`, `api/{nodes,standby,operator,sync,jobs,mesh}.rs`, `replication_transport.rs`, `checkpoint_jobs.rs` routes, `nodes/mod.rs`, `rate_limit.rs`, `websocket.rs`, `lan/mod.rs`, plus the test suites cited below. Paths are relative to `core/crates/wabi-server/src/` unless prefixed `tests/` or `docs/`. Nothing was compiled or run (cargo lock held). Over the ~1400-word target because the 64-suite list was required.

### Principals
No unified principal type exists; each route group picks its own header and guard.
- **Account** (member, admin, owner, guest): `Authorization: Bearer <JWT>`, `token_type` `""`/`"access"`, `stepup=false`, not revoked, not banned (`auth_extractor.rs:215-242`). Guest means claim `is_guest` plus a user row with empty `password_hash` (`channel_access.rs:139-141`).
- **Admin**: owner, or `WABI_ADMIN_USER_IDS` (unset means none, `startup.rs:436-440`), or role `Admin`; never a bot (`state.rs:813-824`).
- **Bot**: `Authorization: Bot <opaque>`, accepted only by the `AuthUser`/`OptionalAuthUser` extractors (`auth_extractor.rs:333,377`). Header-parsing guards that strip only `Bearer ` reject it.
- **Operator**: loopback TCP peer plus `x-operator-secret`.
- **Metrics scraper**: `Authorization: Bearer <WABI_METRICS_TOKEN>`.
- **Helper node**: one-time pairing token, then `node_id` + `node_secret`.
- **Sync peer**: `x-wabi-sync-token`.
- **LAN client of a helper**: `x-wabi-local-route-token`, on the helper's own listener only.
- **Anchor**: not a principal. `WABI_SERVER_ROLE=anchor` serves `create_anchor_router` instead of the app router, with no AppState or WabiDB (`startup.rs:347-371`). The Authority sees the Anchor's IP as the peer.

No route group in `routes.rs` is role-gated. Conditional mounts:
- `/api/addons/lore/*` only with feature `wabi-lore` (`api/addons.rs:440-441`, `api/mod.rs:24-27`).
- `/api/sync/*` only when `WABIDB_EXPERIMENTAL_REPLICATION` is truthy at router build (`routes.rs:17-22,121-128`).
- `/api/domains/<id>` only for host-supplied modules; the stock binary has none (`domain_modules.rs:11-12`).

### Guards
| Guard | file:line | Checks | Does NOT check | Correct usage |
|---|---|---|---|---|
| `operator_auth(headers, ConnectInfo)` | `api/operator.rs:77-94` | Socket peer `is_loopback()` (47-49), then `x-operator-secret` equals `WABI_OPERATOR_SECRET`, read per request, XOR compare after a length check (52-74). Unset or empty gives 403 (closed). | Forwarding headers, `WABI_TRUSTED_PROXIES`, any account. Leaks secret length. | First statement of the handler. Take a raw `Request` when auth must precede the body (`checkpoint_jobs.rs:972-980`). |
| `MetricsAccess` + `metrics_handler` | `app_router.rs:568-614,620-629` | `WABI_METRICS_PUBLIC` truthy opens it. Otherwise Bearer equals trimmed `WABI_METRICS_TOKEN` (constant-time), else `admin::admin_auth` (401 anonymous, 403 member). Env is read once at router build (1019). Both unset means admin-only. | The token opens nothing else. | `/metrics` only. |
| `sync_token_guard` | `api/sync.rs:35-74` | Replication flag off gives 503. Empty `WABI_SYNC_TOKEN` gives 503. `x-wabi-sync-token` mismatch (constant-time) gives 401. | Peer identity or IP. The server does not trim the token (36); the client does (`replication_transport.rs:171-174`). | First line of every `/api/sync` handler (167, 232, 421). |
| `require_node_secret` + `authenticate_node` / `record_heartbeat` | `api/nodes.rs:192-197`; `nodes/mod.rs:425-447,375-399` | The secret stored in plaintext for that `node_id` matches (`!=`, lines 387/435) and the node is not `Revoked`. Unknown id returns the same 401. | Capability (the caller must check), constant-time compare, expiry or rotation, peer IP. | Follow with a capability check (`api/nodes.rs:160`). |
| `require_standby_node` | `api/standby.rs:198-219` | Headers `x-wabi-node-id` + `x-wabi-node-secret`, then `authenticate_node`, then `Standby` or `Backup` capability. The handler binds the envelope recipient to the node (107-111). | — | Snapshot receive. |
| Pairing token, `join_with_token` | `nodes/mod.rs:313-373` | Body token equals an issued one (`==`, 335), unused and unexpired (338-343). Consumes it, copies the pairing-time capabilities, returns `node_secret`. TTL is clamped to 30 s–24 h (`api/nodes.rs:113`). | Possession of `public_key`: only non-empty (323), and the client sends a placeholder (`helper_client.rs:628`). | `/api/nodes/join` carries no bearer. |
| Job node auth | `jobs/mod.rs:170-173,203-206,218-222` | Body `nodeId`/`nodeSecret`. A claim is filtered by capability and `assignedNodeId` (179-183, 370-389). Only the claimant may report a result. Failure is 403 (`api/jobs.rs:107,127`). | — | `/api/jobs/claim`, `/{id}/result`. |
| `require_admin(state, headers)`, two copies | `api/nodes.rs:200-211`, `api/standby.rs:221-232` | Bearer, then `authenticate_access_token`, then `is_admin`. A non-admin gets **401**, not 403. | Step-up, `admit_current`, the membership gate. | Helper and standby admin routes. |
| `require_admin(state, &AuthUser)` | `api/jobs.rs:22-41` | Holds the `membership_gate` read lock and `admit_current`. Guest, bot or non-admin gets 403. | — | The strongest of the three. |
| Helper LAN `extract_and_validate_token` | `helper_api.rs:122-170`; `lan/mod.rs:71-102` | Header JSON token, HMAC-SHA256 keyed by SHA256(jwt_secret‖`wabi-lan-route-v1`), `expires_at`. `/health` bypasses (129). | That the token's `node_id`, capability or resource match this helper or request; revocation. Signature compare is `==`. The payload is `:`-joined unescaped fields. | Helper listener only. |
| `/ws` in-band auth | `websocket.rs:88-96,120-123` | First frame must authenticate within 5 s. `authenticate_access_token` plus `exp` with no leeway, re-run on every 1 s tick. | — | Call-state socket. |
| Router layers (none authenticate) | `app_router.rs:1041-1063` | Rate limit keyed by (client IP, matched route template) (`rate_limit.rs:210-241`). `ip_deny_middleware` gives 403 on an IP ban and 503 if the blacklist is unavailable (890-905). `instance_operations::middleware` is the checkpoint pause gate (`instance_operations.rs:151-166`; also `routes.rs:158`). Then JSON budget, body limit, CORS. `/api` alone gets the timeout and metrics counter (1026-1032). | Identity. | Never count these as a guard. |
| Anchor | `anchor.rs:201-206,273-309` | Nothing. Forwards every header except hop-by-hop, `Host`, `Forwarded`, `X-Real-IP` and `X-Forwarded-*`, then sets its own XFF (288-297). A WebSocket upgrade carries only Authorization, Cookie, Origin and Sec-WebSocket-Protocol (509-518). No rate limit, IP deny or body limit of its own. | Everything. | The Authority must enforce. |

Anchor-local responses:
- `/health` (209-220).
- Embedded `/_app/immutable/*` (242-244).
- Upload-cache hits for `GET /uploads/<name>`, only after a fresh Authority HEAD 200 with `no-cache` and a sha256 ETag (246-253, 396-446).

### Sharp edges
1. **Loopback means the socket peer.** A same-host reverse proxy or tunnel, or an Anchor pointed at `http://localhost` (allowed, `anchor.rs:176-189`), makes every remote caller loopback. The Anchor forwards `x-operator-secret` unchanged (`anchor.rs:288-296`), so only the secret remains. `docs/SECURITY-MODEL.md:324-326` says never to expose the port, but no code enforces it.
2. **Routes merged after a `.layer` are not wrapped by it.** `checkpoint_jobs::routes()` is merged at `app_router.rs:1050`, after the rate limiter (1041-1044), the Socket.IO layer (1046) and the instance gate (1047). So `/api/operator/checkpoints*` has no rate limit and no `/api` timeout. Guessing the operator secret there is unthrottled.
3. **Socket.IO sits outside the rate limiter.** The Socket.IO layer (1046) wraps the limiter (1041), so polling and handshake requests are not HTTP-rate-limited. This is inferred from layer order; no test pins it.
4. **Body extractor runs before the guard.** A `HeaderMap` + `Json<_>` handler parses the body before its guard runs: `api/operator.rs:115-121`, `checkpoint_jobs.rs:885-889`, `api/nodes.rs:102-107,132-138,148-154`, `api/standby.rs:100-105`, `api/sync.rs:162-167,227-232`. A denial test with an invalid body asserts the extractor's 4xx, not the guard, so send a schema-valid body.
5. **Three different `require_admin`s** (see table) differ in status (401 vs 403) and strength. `tests/helper_admin_auth_contract.rs:151-155` pins 401 for a plain member.
6. **Node credentials arrive in four shapes** — the registry binds only secret to `node_id`; binding to the resource is per handler:
   - path id + header secret (`api/nodes.rs:138-142`);
   - id and secret headers (`api/standby.rs:198-212`);
   - JSON body (`jobs/mod.rs:170`);
   - header secret + body `node_id` (`api/media.rs:320-337`).
   
   `media/mod.rs:200-202` checks room assignment, but `sfu_endpoint` is node-supplied (204).
7. **Heartbeat rewrites node-controlled fields.** An authenticated node can rewrite `endpoint`, `reachability` and `lan_reachable_at` unvalidated (`nodes/mod.rs:413-415`). Only capability upgrades are refused (400-407).
8. **`OptionalAuthUser` downgrades a bad bearer to anonymous.** An invalid, revoked or banned bearer is served as anonymous rather than rejected (`auth_extractor.rs:385-387`). It is used by `/uploads/{filename}` (`app_router.rs:35-51`) and blob reads (`api/blobs.rs:97-99,196-198`). The helper's mirror job fetches blobs with no credential (`helper_client.rs:395-417`); whether public-by-hash is deliberate is UNVERIFIED.
9. **The prior matrix is wrong on these rows:**
   - `api/mesh.rs` rows are dead code. Neither `api/mesh.rs` nor `mesh.rs` is declared in `api/mod.rs` or `lib.rs`, so `/api/mesh/*` returns the fallback 404.
   - `/uploads/{filename}` is listed as "AuthUser bearer" but is `OptionalAuthUser`, unused.
   - `/standby/status` is `require_admin`, not AuthUser.
   - `/operator/revoke-all` and all checkpoint routes are `operator_auth`.
   - `/nodes/{id}/heartbeat` uses the node secret.
   - `/sync/*` uses `sync_token_guard`.
10. **Sync has two different surfaces.** The Authority mounts `/api/sync/{pull,push,status}`. The outbound client calls `/api/v1/sync/*` (`replication_transport.rs:329,356,590,635,650,690,756`), served by the separate `bin/wabi-db-replica-dev.rs:236-251`. The sidecar set includes `jwt_secret`, `node_registry.json`, `recovery_codes.json` and `bots.json` (`instance_sidecars.rs:8-34`), so the sync token is total trust.
11. **A LAN helper holds the raw JWT signing secret** (`startup.rs:307-321`, `helper_api.rs:29-32`).
12. **Env timing differs.** Metrics access and the sync mount are fixed at router build; the operator secret, sync token and IP-deny proxy list are read per request (`rate_limit.rs:204-208`). With `WABI_TRUSTED_PROXIES` unset, IP bans and rate buckets apply to the proxy or Anchor IP (`rate_limit.rs:70-75`).
13. **Status codes mislead on the full router.** An unknown `/api/*` path returns 404 JSON (`app_router.rs:858-865`); any other unknown path returns 200 SPA HTML (878-885).
14. **Smaller items:**
    - `/readyz` returns engine error text to anonymous callers (557-561).
    - The "no rate limit" comment on `/health` (1009) is false; the limiter wraps it.
    - `reset_owner` only requires that the target exists (`state.rs:731`).
15. **No HTTP-level test found (by grep)** for `/operator/{status,reset-owner,revoke-all}`, `/sync/*`, `/jobs/claim`, `/jobs/{id}/result`, `/nodes/{id}/heartbeat` or `/media/rooms/{id}/active`.

### Intentional openness
- **Probes**: `/health`, `/livez`, `/readyz` are public — test `health_probes_stay_public_and_impersonal` (`tests/metrics_access_contract.rs:206`).
- **Uploads**: `/uploads/{filename}` is a capability URL with no per-member ACL (`docs/PROJECT_STATUS.md:652`, `anchor.rs:406-408`). The only denial is revocation, 410 (`app_router.rs:62-65`).
- **Metrics**: public only with `WABI_METRICS_PUBLIC`, warned at startup (`app_router.rs:586-591`); test at `tests/metrics_access_contract.rs:182`.
- **Operator routes**: bypass JWT by design (`api/operator.rs:1-10`). Checkpoint control is deliberately outside the admission gate (`app_router.rs:1048-1049`, `docs/deployment/OPERATOR_CHECKPOINT_CONTROL.md:57-66`).
- **Node join and jobs**: `/api/nodes/join` takes the pairing token as its credential (test posts with no bearer, `tests/helper_admin_auth_contract.rs:297`). `/api/jobs/claim` and `/result` are helper routes (`api/jobs.rs:6-7`).
- **Member-visible routes in `admin.rs`**: `/api/users` and `/api/translator-config` accept any authenticated account, guests included (`api/admin.rs:958-963`, `routes.rs:103-109`).
- **Anchor**: `/health` and immutable assets are served with ACAO `*` (`anchor.rs:209-220`, `app_router.rs:227-260`; tests `anchor.rs:994,1022`).
- **CORS**: with `WABI_CORS_ORIGINS` unset, only localhost, tauri and 100.64/10 origins are mirrored (`app_router.rs:295-302,372-406`).
- **Standby**: export, import and promote are admin-gated and then always return 501 (`api/standby.rs:153-196`).
- **Domain modules**: authorization inside a module is the module's own decision (`domain_modules.rs:17-18`).

### How to test denial
There is no shared harness. Every suite redefines its helpers locally; `tests/fixtures/*.rs` are feature fixtures pulled in with `#[path = "fixtures/x.rs"] mod x;` (for example `writer_drain::retry` for reopening an engine).

- **Boot**: `AppState::new(ServerConfig{..})` on a `tempfile::tempdir()` (`tests/channel_access_contract.rs:22-46`).
- **API-only router**: `create_api_router(state.clone()).with_state(state.clone())`. Paths have **no `/api` prefix**, there are no outer layers, and no `ConnectInfo` is needed.
- **Full router**: `build_app_router(state)`. Paths carry `/api/...`, and each request must carry `ConnectInfo`, either `.extension(ConnectInfo(addr))` (`tests/write_visibility_contract.rs:58`) or a middleware (`tests/metrics_access_contract.rs:32-39,106`). Env-driven guards need a process-wide lock (`ENV_LOCK`, `:30`).
- **Users**: `state.wdb.create_user(name, None, "registered-test-hash")`.
- **Guest**: `create_user("guest", None, "")` plus a JWT with `is_guest: true` (`tests/realtime_security_contract.rs:61,66-78`).
- **Owner**: `state.wdb.claim_owner(id)` plus `*state.owner_user_id.write().await = Some(id as i64)`.
- **Admin role**: `state.wdb.ingest_event("rbac","assign_role",&json!({"workspaceId":"default-workspace","userId":uid,"role":"Admin"}))` (`tests/helper_admin_auth_contract.rs:197-206`).
- **Bot**: `state.bot_registry.create(uid).await.unwrap().0`, sent as `Authorization: Bot <token>` (`tests/project_wiki_bot_contract.rs:116-117`).
- **"Private" channel**: there is no private flag (`channel_access.rs:191-192`). Use `create_channel(name, kind, creator, false)` (the fourth argument is `force_spoiler`) plus `add_channel_member(&id, uid, MemberRole::Member)`. A non-member non-admin gets 403.
- **DM or group**: `ChannelKind::Dm` / `GroupDm` with members added, or `create_group(id, name, owner, &[..])`. These are membership-only, even for the owner.
- **Revocation**: `state.revoke_token_with_exp(jti, exp)`.
- **Socket.IO**: copy `SocketClient` (`tests/realtime_security_contract.rs:96-201`). The app needs `.layer(wabi_server::socketio::create_socket_layer(state.clone()))`. Then `SocketClient::connect(&app,&token)`, `.emit(event, json)`, `.event(name)`, `.barrier()`. `namespace()` returns the raw packet for asserting a refused connect.
- **Denied writes**: also assert `state.wdb.engine().projection_state().applied_commit_seq()` is unchanged.

Skeleton, modelled on `tests/channel_access_contract.rs:22-146,203-231`; not compiled here:
```rust
use std::{path::Path, sync::Arc};
use axum::{body::Body, http::{Request, StatusCode}};
use tower::ServiceExt;
use wabi_server::{api::routes::create_api_router, auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole}, state::AppState};
use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore};
async fn server(p: &Path) -> Arc<AppState> { Arc::new(AppState::new(ServerConfig {
    host: "127.0.0.1".into(), port: 0, data_dir: p.to_string_lossy().into_owned(),
    uploads_dir: p.join("uploads").to_string_lossy().into_owned(), jwt_secret: "denial-skeleton-only".into(),
    turn_enabled: false, turn_uri: None, turn_secret: None, node_id: "test".into(), is_primary: true,
    server_role: ServerRole::Authority, authority_url: None, admin_user_ids: vec![],
    blacklist_file: p.join("blacklist").to_string_lossy().into_owned(), max_body_size: None,
    mesh_enabled: false, mesh_peers: vec![], lore: LoreAddonConfig::default() }).await.unwrap()) }
fn jwt(s: &AppState, uid: u64) -> String { let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(&jsonwebtoken::Header::default(), &JwtClaims { sub: uid.to_string(),
        username: format!("user-{uid}"), is_guest: false, exp: now + 3600, iat: now,
        jti: uuid::Uuid::new_v4().to_string(), stepup: false, token_type: "access".into() },
        &jsonwebtoken::EncodingKey::from_secret(s.config.jwt_secret.as_bytes())).unwrap() }
#[tokio::test]
async fn outsider_and_anonymous_cannot_read_a_members_channel() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let member = state.wdb.create_user("member", None, "registered-test-hash").await.unwrap();
    let outsider = state.wdb.create_user("outsider", None, "registered-test-hash").await.unwrap();
    let owner = state.wdb.create_user("owner", None, "registered-test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap(); *state.owner_user_id.write().await = Some(owner as i64);
    let id = state.wdb.create_channel("canary", ChannelKind::Text, member, false).await.unwrap();
    state.wdb.add_channel_member(&id, member, MemberRole::Member).await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    for (bearer, expected) in [(None, StatusCode::UNAUTHORIZED), (Some(jwt(&state, outsider)), StatusCode::FORBIDDEN),
        (Some(jwt(&state, member)), StatusCode::OK), (Some(jwt(&state, owner)), StatusCode::OK)] {
        let mut req = Request::get(format!("/messages/{id}"));
        if let Some(t) = bearer { req = req.header("authorization", format!("Bearer {t}")); }
        assert_eq!(app.clone().oneshot(req.body(Body::empty()).unwrap()).await.unwrap().status(), expected);
    }
}
```

Suites (`tests/<name>_contract.rs`; notes come from each file's header comment and test names):

**Access, roles, realtime**
- `account_credential`: credential writes vs delayed profile events
- `account_recovery`: one-use recovery codes, ownership and revocation
- `admin_role`: Socket.IO role, badge, ban and settings events
- `auth_revocation_recovery`: revocation floors survive migration and replay
- `call_state`: REST and raw `/ws` call-state authorization
- `channel_access`: REST and Socket.IO channel/DM/group membership (largest)
- `channel_lifecycle`: deleted channels stay gone after replay
- `community_roster`: roster writes need owner step-up
- `friends`: friend relationships scoped to the pair
- `group_membership`: durable group membership aggregate
- `realtime_security`: Socket.IO namespace admission and event authorization
- `resource_ownership`: author/owner checks on REST mutations
- `service_access`: service roles, TCP gateway grants, revocation
- `turn_configuration`: TURN credentials need current account access
- `voice_restriction`: per-channel voice moderation durability
- `whiteboard_policy_security`: whiteboard policy ownership and live edits
- `workspace`: workspace REST ACL, grants, revocation
- `workspace_room_admission`: workspace room admission encodings
- `write_visibility`: HTTP write completion to live-event visibility

**Helpers, operator, recovery, replication**
- `helper_admin_auth`: node and standby admin routes need an access token
- `helper_resource_security`: jobs, media rooms, advertisements boundary
- `checkpoint_operator`: loopback + secret checkpoint control
- `db_replica_process`: two-process `/api/v1/sync` replica binary
- `instance_checkpoint`: coordinated local checkpoint fixture
- `instance_inbox`: encrypted archive through the inbox process
- `live_checkpoint_archive`: encrypted frozen-root archive inspection
- `recovery_node`: standalone recovery-node binary lifecycle
- `recovery_peer_operator`: operator capture and peer verification
- `recovery_publication_operator`: operator publication route
- `regional_upload_cache`: Anchor upload cache revalidation
- `process_lock`: advisory process lock and bootstrap
- `install_from_nothing`: real-binary first-install journey
- `metrics_access`: `/metrics` admin/token/public, public probes

**Lore, bots, payments**
- `lore_binding_promote`: Lore binding and provenance durability
- `lore_capability_enforcement`: `lore.lock`/`approve`/`admin`/`commit` gates
- `lore_credential`: `wblore_` tokens never act as accounts
- `lore_dependency_errors`: missing Lore CLI gives stated statuses
- `lore_promote_membership`: promote needs target-repo channel membership
- `lore_range_download`: confined ranged Lore downloads
- `lore_upload_streaming`: Lore uploads authorize before reading the body
- `project_assistant`: project worker add-on opt-in, bot revocation
- `project_wiki_bot`: `Bot` token wiki access and revocation
- `payment_access`: payments access policy via admin
- `payments_admission`: payment auth rechecked at command admission
- `payments_projection`: intent persistence, creator-only receipt
- `payments_rails`: feature-gated crypto/EU/US rails

**Content, uploads, other**
- `dm_encryption`: experimental DM/group encryption server contract
- `domain_modules`: host-supplied `/domains/<id>` module routes
- `emoji_upload`: emote upload bounds, no overwrite
- `field_pilot`: field opt-in, consent, report ACL, purge
- `gallery_feedback`: feedback on album-derived vs gallery works
- `game_profile`: games REST privacy, CAS, membership
- `live_session_room`: live messages never reach disk
- `message_delivery`: Socket.IO send completion and receipts
- `message_parent_admission`: reaction and reply parent admission
- `message_retention`: deleted messages stay hidden after restart
- `profile_appearance`: profile saves, validation, media preservation
- `request_body_limit`: body caps including Socket.IO polling
- `resumable_upload`: resumable upload acknowledgement completeness
- `tailcat_private_access`: Tailcat enable/disable and member keys
- `upload_backfill`: stopped backfill refuses fenced data
- `upload_range`: ranged `/uploads` reads
- `volunteer_boosters`: booster session authorization and identity
- `wabi_sync`: real wabi-sync client against the API router

Non-contract suites in `tests/`: `boot_brand_injection`, `first_boot_onboarding`, `guest_tombstone`, `room_placement_admission`.