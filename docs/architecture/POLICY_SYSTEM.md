# Server policies: storage and enforcement

The Rust server does not implement the old Node policy registry. A settings
editor is only an effective policy control when the runtime consumes the same
value. Do not infer enforcement from a successful configuration save.

## Payment access

Payment access has one authority: WabiDB's payments policy index under
policy:payments_access. Both administrative routes and payment creation use
api/payments/access.rs; saves go through the existing
WabiStore command → event → projection acknowledgement.

| Endpoint | Shape |
| --- | --- |
| GET /api/admin/policies/payments_access | {key, config, defaults} |
| POST /api/admin/policies/payments_access | Raw policy object → {config} |
| GET /api/payments/access | {success, policy, actor} |
| POST /api/payments/access | {policy} → {success, policy} |

The actor is evaluated by the server, including account authentication, actual
RBAC membership, guest permission and user blocks. The client must not replace it
with “a token exists, therefore creation is allowed.” The create endpoint
re-evaluates access; the UI snapshot is not an authorization credential.

The policy contains enabled, allowGuest and allowedRoleNames. An explicitly empty
role list stays empty; it must never silently restore a permissive default.
Omitted input fields retain the route's defaulting contract. Malformed supplied
types are rejected, not coerced into permission.

Policy role names match the actor's lower-case names exactly: owner, admin, mod,
member and guest. The actor derives mod from the server's Moderator membership;
this does not mean a saved policy string Moderator or moderator matches mod.
Saved-row reads preserve existing strings, while explicit saves trim and
lowercase submitted names. The editor preserves inactive legacy/custom strings,
shows them separately, and requires explicit review before a save could normalize
one into a grant. It never silently drops names or treats unknown names as active.

### Existing installations

1. A saved WabiDB policy wins.
2. Only if that record is truly absent, read an explicitly saved payments_access
   entry in data-dir/admin_policies.json.
3. If neither exists, preserve the already-enforced payment default (enabled).
4. A malformed/unreadable existing record is unavailable, not an absent record.
   Access/create fail closed. A valid explicit admin save can repair the canonical
   value without deleting the legacy file.
5. Only an authenticated administrator may persist a legacy import. Public and
   ordinary member reads do not mutate WabiDB.
6. Import and both save routes share an AppState-local mutex; a delayed import
   cannot overwrite an explicit save.

No postcard record, domain event or projection encoding is extended by this
migration. The old JSON key is retained for recovery, but is not a second authority.

## Other configuration

The generic non-payment Admin policy routes still use admin_policies.json.
Branding has real consumers: the public frontend metadata/launch-page responses.
Its editor reads the published value, owns an unpublished draft and waits for a
successful save before claiming publication. The file store reads the same file
as public consumers, replaces it atomically after writing/syncing a unique
same-directory temporary file, and propagates storage errors. Corrupt content
must not be overwritten as an empty default map. Unix also syncs the directory.
A post-rename sync failure is an uncertain outcome, not proof that nothing changed.
Boot HTML caches the loaded policy content, not a separately sampled filesystem
mtime; replacing a policy with the same timestamp must still refresh branding.
Artwork uploads remain drafts. Closing the editor cancels its upload owner, and
the upload deadline includes response-body consumption. Failed or uncertain
uploads/publications do not become successful status messages.

The following historical configuration forms have no corresponding Rust runtime
enforcement and are not exposed as working Admin controls:

- upload_limits and download_limits role/global policies;
- community_node_access and community_node_announcements;
- Node thread-pool/runtime-tuning controls. (These still have a page, Admin › Diagnostics, which says that they have no effect.)

For each of these the server's answer to a read and to a save has `takesEffect: false`, and
the rules overview lists them under "Saved, but nothing on the server acts on it yet".

Existing configuration and compatibility APIs are retained; removing an editor
does not delete saved data. The actual request-body limit in app_router.rs is
separate from per-file or per-role upload enforcement. In particular, resumable
upload admission and cumulative chunk accounting require their own security
review; this UI work does not certify those paths.

Sign-up and guest entry (`load_auth_policy` in `api/auth.rs`) use the defaults only
when the file or the setting is missing. When the file cannot be read, or the saved
setting is damaged, both refuse everybody until it is repaired. That was read for this
loader and the payment one; do not assume it for every older policy loader.

## Rules overview

Built on 22 December 2026, in `main` since 24 December 2026.

Admin › Rules overview shows the owner and admins every setting that decides who may do
what: what holds now, what a new server starts with, who may change it, and a link to
where. The page changes nothing. It shows what the server does; it hides nothing from
whoever runs the machine. Its route is `GET /api/admin/server-rules`, in
`api/server_rules.rs`. Each value is asked from the server at that moment, never from a
second reading of the file by the page.

One row has `id`, `group`, `state`, `value`, `default`, `values` (every word the value can
be), `range` (numbers only), `whoMayChange`, `youMayChange` and `home` (where it is
changed), and when they apply `count`, `until` and `blockedBy`. `state` is one of:

- `ok`: the setting was read, or nothing is saved.
- `malformed`: the file can be read, this one setting in it cannot. `value` is what the
  server does then, which is the strict side. Saving the setting again repairs it.
- `unreadable`: the file cannot be read. `value` is what the server does then; the page
  names the file.

`unreadableFiles` names every small file that cannot be read (`small_files.rs`, one line for each file).
`startAgainFiles` names those the owner can start again with `POST /api/admin/server-rules/start-again`:
`admin_policies.json`, and a `blacklist.txt` with nothing in it. It is for the owner only and asks for
the password again. A copy is kept, and every rule of `admin_policies.json` is saved with the value it
has while the file cannot be read (`strict_policies` in `api/admin.rs`; a new setting needs its strict
value there; test: `bad_moments_contract::the_owner_starts_damaged_settings_again`).

`blockedBy` says what a reader must know beside the value. The answer lists all these words
in `blockedByCodes`:

- "On", but nobody new gets in that way now: `raid_mode`, `desktop_host`, `join_mode`,
  `server_center_unreadable`.
- Add-ons: `set_on_server_machine` (fixed where the server runs, so the switch in the app
  does nothing), `not_in_this_build`, `applies_after_restart`.
- `word_filters_off`: the switch is on, but the filters themselves are off.
- `statement_only`: members are told this, and nothing in the server acts on it.

| Rule | A new server starts with | Saved in | Asked from | Who may change it | Where |
|---|---|---|---|---|---|
| `join_mode` | `open` | `admin_policies.json#auth_policy` | `sign_up_rule` | the owner and admins | `settings:admin` |
| `guest_access` | `off` | `admin_policies.json#auth_policy` | `guest_admission_refusal` | the owner and admins | `settings:admin` |
| `guest_access_opening` | `owner_only` | `admin_policies.json#guest_access_opening` | `admins_may_open_guest_access` | the owner | `settings:admin` |
| `raid_mode` | `off` | `server_center.json#raidMode.until` | `raid_mode_active` | the owner and admins | `admin:moderation` |
| `rules_acknowledgement` | `off` | `server_center.json#communityRules.requireAckBeforePosting` | `rules_overview` | the owner and admins | `admin:moderation` |
| `desk_before_sign_in` | `before_sign_in` | `admin_policies.json#reference_desk_visibility` | `desk_shown_before_sign_in` | the owner and admins | `admin:branding` |
| `look_alike_names` | `on` | `admin_policies.json#account_names` | `look_alike_names_refused` | the owner | `admin:users` |
| `guest_profile_images` | `on` | `admin_policies.json#guest_profile_images` | `guest_media_policy` | the owner | `settings:admin` |
| `guest_default_media` | `none` | `admin_policies.json#guest_default_media` | `guest_media_policy` | the owner and admins | `settings:admin` |
| `staff_peer_actions` | `off` | `admin_policies.json#staff_peer_actions` | `admin_peer_actions_granted` | the owner | `admin:roles` |
| `report_handling` | `mods_and_admins` | `admin_policies.json#report_handling` | `moderators_handle_reports` | the owner | `admin:moderation` |
| `channel_deletion` | `owner_only` | `admin_policies.json#channel_deletion` | `admins_may_delete_channels` | the owner | `admin:channels` |
| `call_helper_machines` | `owner_admins` | `admin_policies.json#call_helper_machines` | `admins_may_add_call_helpers` | the owner | `admin:infrastructure` |
| `ai_space_marking` | `owner_admins` | `admin_policies.json#ai_space_marking` | `admins_may_mark_ai_spaces` | the owner | `admin:ai` |
| `word_filters` | `off` | `server_center.json#safety.enabled` | `rules_overview` | the owner and admins | `admin:safety` |
| `word_filters_for_admins` | `skip` | `admin_policies.json#safety_rules_for_admins` | `safety_rules_for_admins` | the owner | `admin:safety` |
| `private_chat_word_filters` | `off` | `server_center.json#privacy.privateContentAutomation` | `rules_overview` | the owner and admins | `admin:privacy` |
| `report_snapshot_days` | `until_removed` | `server_center.json#privacy.reportEvidenceDays` | `report_evidence_days` | the owner and admins | `admin:privacy` |
| `default_retention` | `24h` | `server_center.json#privacy.defaultRetention` | `privacy_default_retention` | the owner and admins | `admin:privacy` |
| `plain_upload_links` | `on` | `admin_policies.json#upload_links` | `policy` | the owner | `admin:storage` |
| `upload_link_lifetime` | `12` | `admin_policies.json#upload_links` | `policy` | the owner | `admin:storage` |
| `erase_deleted_message_files` | `off` | `admin_policies.json#erase_deleted_message_files` | `deleted_message_files_are_erased` | the owner | `admin:storage` |
| `upload_share` | `50` | `admin_policies.json#upload_share` | `current` | the owner | `admin:storage` |
| `analytics` | `off` | `server_center.json#privacy.analyticsMode` | `rules_overview` | the owner and admins | `admin:privacy` |
| `external_processing` | `none` | `server_center.json#privacy.externalProcessing` | `rules_overview` | the owner and admins | `admin:privacy` |
| `bots_paused` | `running` | `admin_policies.json#bots_paused` | `bots_paused` | the owner | `admin:ai` |
| `ai_spaces_default` | `ai` | `ai_spaces.json#default` | `load` | the owner | `admin:ai` |
| `bot_wake` | `on` | `admin_policies.json#bot_wake` | `ai_talk_policy` | the owner | `admin:ai` |
| `member_ais_call_server_ais` | `off` | `admin_policies.json#bot_wake` | `ai_talk_policy` | the owner | `admin:ai` |
| `member_ai_placement` | `on` | `admin_policies.json#member_ai_placement` | `member_ai_placement_allowed` | the owner | `admin:ai` |
| `ai_chain_depth` | `10` | `admin_policies.json#ai_conversation_limits` | `ai_talk_policy` | the owner | `admin:ai` |
| `ai_floor_posts` | `10` | `admin_policies.json#ai_conversation_limits` | `ai_talk_policy` | the owner | `admin:ai` |
| `ai_room_posts` | `6` | `admin_policies.json#ai_conversation_limits` | `ai_talk_policy` | the owner | `admin:ai` |
| `ai_server_posts` | `30` | `admin_policies.json#ai_conversation_limits` | `ai_talk_policy` | the owner | `admin:ai` |
| `ai_forum_wait` | `10` | `admin_policies.json#bot_surface_limits` | `current` | the owner | `admin:ai` |
| `ai_room_writes` | `20` | `admin_policies.json#bot_surface_limits` | `current` | the owner | `admin:ai` |
| `bot_blob_downloads` | `on` | `admin_policies.json#bot_blob_downloads` | `bot_blob_downloads_allowed` | the owner | `admin:storage` |
| `bot_activity_log` | `masked` | `admin_policies.json#bot_activity_log` | `bot_log_keeps_private_chat_ids` | the owner | `admin:privacy` |
| `payments` | `on` | `admin_policies.json#payments_access` | `load_access_policy` | the owner and admins | `admin:payments` |
| `office_tools` | `off` | `workspace settings` | `office_tools` | the owner and admins | `settings:admin` |
| `volunteer_boosting` | `off` | `volunteer_boosters.json` | `is_on` | the owner and admins | `admin:infrastructure` |
| `addon_steam` | `off` | `addons.json` | `runtime_flags` | the owner and admins | `settings:addons` |
| `addon_game_search` | `on` | `addons.json` | `runtime_flags` | the owner and admins | `settings:addons` |
| `addon_project_workers` | `off` | `addons.json` | `runtime_flags` | the owner and admins | `settings:addons` |
| `addon_game_sync` | `off` | `addons.json` | `runtime_flags` | the owner and admins | `settings:addons` |
| `addon_tailcat` | `off` | `addons.json` | `runtime_flags` | the owner and admins | `settings:addons` |
| `addon_lore` | `off` | `addons.json` | `runtime_flags` | the owner and admins | `settings:addons` |
| `lore_default_access` | `view` | `lore_roles.json#defaultPolicy` | `default_policy_is_open` | the owner and admins | `lore` |
| `lore_guest_file_changes` | `off` | `lore_roles.json#guestFileChanges` | `guest_file_changes_allowed` | the owner and admins | `lore` |

The two file link rules (`plain_upload_links` and `upload_link_lifetime`) are read and saved under the policy name `upload_links`,
like the others, but kept in a file of their own, `upload_links.json`, so that the owner can
repair them in the app when that file is damaged.

`erase_deleted_message_files` (in `main` since 24 December 2026, built 23 December 2026) says whether the files of a deleted message are
also erased from the server's disk. Turning it on needs the owner's password. When it cannot be read nothing is erased.
Switching it either way keeps the files that were waiting for a report to be closed. What it erases, and what never, is in
the [security model](../SECURITY-MODEL.md#erasing-the-files-of-a-deleted-message).

Not a rule, so without a row. The page names these under "Also set elsewhere":

| Reason | Means | What |
|---|---|---|
| `content` | text, pictures or an address, not a rule | `server_identity`, `translator` |
| `per_item` | set for one room, person, bot, machine or invitation | `room_gates`, `community_roles`, `room_retention`, `voice_rooms`, `room_ai_marks`, `bot_rooms`, `bot_sponsors`, `member_ais`, `ai_connections`, `invitations`, `forum_labels`, `lore_roles`, `lore_git_backups`, `service_roles`, `private_access_devices`, `payment_blocks`, `community_entry_points`, `personal_choices` |
| `server_machine` | set where the server runs | `server_machine` |
| `not_enforced` | saved, and nothing in the server acts on it | `size_limits`, `community_nodes`, `runtime_tuning`, `filter_flag_room`, `donations` |

**What the page cannot show:** the add-on rows and the two Lore rows say what the server
does now, with state `ok`, also when `addons.json` or `lore_roles.json` was damaged when the
server started. A damaged `addons.json` is named at the top of the page; of `lore_roles.json`
only the server's log says so.

**For builders:** a new server-wide setting adds a row whose value comes from the function
that enforces it, or a line with a reason. `every_setting_has_a_row_or_a_reason` reads the
setting names out of the code and fails otherwise, and `scripts/tests/test_rules_overview_docs.py`
keeps the tables here equal to the list. How to add one:
[the design](../plans/2026-12-22-rules-overview.md#adding-a-rule). One task that is not
built would add a server-wide rule: `q45-tunnel-closed-by-default-with-a-local-switch`.
`q32-g2-bot-sponsor-store-and-routes` was built (merged at `a1df3d4`) as a setting for each bot
(`bot_sponsors` above), not as a server-wide rule.

Every rule has one control in the app. `frontend/src/lib/serverRulesControls.ts` names it, and
its test checks the source: one reachable place for each control, none on this page, and no
other file that saves the same setting, by its key, by its shared switch or, for a rule that is not
saved as a policy, by the route or function named there. The exceptions are listed there with a reason: the first
sign-in screen (who can join) and the set-up walkthrough, which also shows two editors a second
time (the rules for members, and the role list without the switch between admins).

### Set-up walkthrough

In `main` since 24 December 2026 (built 23 December 2026). The owner of a new server is taken
to it after the first sign-in: numbered parts with a count, in place of the Admin pages.

| Part | What it offers |
|---|---|
| Admins | act on other admins; who may delete channels; word filters on what admins write; who may add call helper machines |
| Moderators | who handles reports |
| Guests and names | who may turn guest access on; look-alike names; guests' own picture and banner |
| Bots and AI | what a room is for AI accounts until it is marked; who may mark rooms as human or AI spaces; whether bots download a file by its fingerprint |
| Rules for members | the editor of Admin › Moderation |
| Roles | the community roles of Admin › Roles |

- The count is the number of parts this server offers. The word beside a part (saved, kept, not
  saved yet) is only for this opening and is stored nowhere.
- What an unmarked room is lives in a file of its own, `ai_spaces.json`. When only that one cannot
  be read, its choice is greyed out and points to Admin › AI, and the rest can be saved.
- Every rule is saved through its own owner-only route, one request each. A password is asked once
  for a part and names the rules it is for; it is checked before anything is sent. When something
  fails, the screen says what was saved and what was not.
- The two editors save through the routes they always used. Every admin can use those elsewhere, so
  the walkthrough adds no power. Everyone who signs in can read the rules for members, and so can
  whoever runs the server machine. In the app only the owner makes an admin; the server's settings
  file can name admins too.
- `ownerSetupPending` in `server_center.json` says that it is still to be offered; missing reads as
  no. Only the owner is told, and only the owner clears it, with
  `POST /api/server-center/owner-setup/done`. Admin › Overview offers it until Finish or Skip (it opens by itself only after
  "Plan them first"); after that it opens only from "Review set-up choices" on the Rules overview.
- It does not cover every rule. `owner_setup_recipes.json` in the server's test fixtures says for each
  rule how it is saved, or why it has no step.

**Defaults that are not the strictest choice.** The screen says so and names the stricter one, which
is what the server does when that rule's file cannot be read (`server_rules_owner_strict.json`):

| Rule | Default | Stricter |
|---|---|---|
| Call helper machines | the owner and admins | the owner alone |
| Reports | moderators, admins and the owner | admins and the owner |
| Word filters on what admins write | not checked | a match is refused |
| Guests' own picture and banner | on | off |
| Rooms without their own AI setting | AI space | human space |
| Who may mark rooms as human or AI spaces | the owner and admins | the owner alone |
| Bot downloads by fingerprint | on | off |

**A new rule** that only the owner sets gets an entry in `owner_setup_recipes.json` and a place in
`frontend/src/lib/ownerSetupWalkthrough.ts`, or a written reason in `noStep`. Tests on both sides fail
until then.

## Human spaces and AI spaces

Built on 22 December 2026, in `main` since 24 December 2026. Not tried with a real AI connection.

`<data_dir>/ai_spaces.json` says which community rooms AI accounts may open. An
AI account is an account in the bot registry, the owner's own bots and the
Project assistant's bot included. It never decides anything about a person.

- Each room is a human space, an AI space, or has no mark of its own. A room
  without a mark follows the voice room it sits in, if that room or one above
  it is marked; a folder does not count. A voice room whose parent is gone is
  closed until it is marked itself. (For people such a room, or one in a loop of
  voice rooms, is closed to everyone. The owner still sees it in the room list,
  to move or delete it.)
  Otherwise it follows the server-wide
  choice, which is "AI space" until the owner changes it.
- The owner can always mark a room and change it back. Admins can while the
  owner's setting "admins may mark rooms" (`ai_space_marking` in
  `admin_policies.json`) is on. It is on until the owner turns it off, and off
  when that file cannot be read.
- Only the owner changes the server-wide choice.
- Private DMs and groups, folders and the Welcome room can never be marked.
- A missing file means nothing is marked. A file that cannot be read means every
  community room is a human space for AI accounts. Changes are refused then
  (503) and the file is not written over. The owner can repair it, or reset it in
  Admin › Channels: the unreadable file is kept as `ai_spaces.json.bad-<seconds>`,
  every room follows the server again as an AI space, and chat, forum posts and
  reactions from before the reset stay hidden from AI accounts. Everything else,
  such as wiki pages and cards, becomes readable to AI accounts let into a room.
- A repair by hand hides the same: the first good read after a failed one saves a
  new cut-off for every room that is open to AI accounts. An empty
  `ai_spaces.json.damaged` beside the file remembers the failure across a restart
  until then. Put a repaired file in place in one step (write it under another
  name, then rename it): a half-written file counts as damaged.
- A room that opens hides everything already written in it, also when the
  server's clock went back meanwhile and "now" is earlier than that. The one
  exception is a repair by hand after such a clock change, which only uses the
  time of the repair; the owner's reset has no such gap.
- A change on disk is read at the next request; no restart is needed.
- The last 500 changes are kept in the file with who made them and when
  (`GET /api/server-center/ai-spaces-changes`, owner and admins). Each time a room
  closes or opens, by a mark, the server-wide choice, a move or a reset, each bot
  in it gets an `ai_space_closed` or `ai_space_opened` line in its log.
- Moving a room out of a human voice room never opens it: the room keeps the
  mark as its own, and that is recorded with who moved it. Moving a room into one
  closes it, so only someone who may mark rooms can do that; for others the move
  is refused. While the file cannot be read, no room moves into or out of a voice
  room. Moves between folders are never affected.

The rule is enforced in `channel_access::require_access`, before the checks a
person also passes. To an AI account that was never let into a human space, the
room answers like one that does not exist. What it covers is in `docs/SECURITY-MODEL.md`.

## AIs that answer each other

In `main` since 24 December 2026, live since 26 December. Not tried with real AI models.

Two keys in `admin_policies.json`, both changed by the owner only, without a password, in
Server Center › AI. Admins read them.

| Key | Fields | Nothing saved | Unreadable or malformed |
|---|---|---|---|
| `bot_wake` | `ownerBotsWakeEachOther` (AIs may answer each other) | on | off |
| `bot_wake` | `memberAisWakeOwnerBots` (members' AIs may call the owner's; only while the first is on) | off | off |
| `ai_conversation_limits` | `chainDepth` and `floorPosts` (1 to 100), `roomPostsPerMinute` and `serverPostsPerMinute` (1 to 600) | 10, 10, 6, 30 | 1 each |
| `bot_surface_limits` (forums, wikis, cards, notes, whiteboards, albums, galleries, incident reports, uploaded files) | `forumWaitAfter` (1 to 100), `writesPerMinutePerRoom` (1 to 600) | 10, 20 | 1 each (unreadable or malformed) |

- `member_ai_placement` (`membersMayPlace`: on when nothing is saved, off when unreadable or malformed; in `main` since 24 December 2026) says whether
  members may let their own AI into rooms. Turning it on needs the owner's password. It takes no AI out. Who may *call* a member's AI is no server-wide rule:
  its keeper decides that for each AI.
- `bot_surface_limits` holds in every room, for every AI account, also in Project Assistant requests
  (in `main` since 24 December 2026). One exception, since 25 December 2026: a bot that the owner lets post in a room without being called does not wait for a person in its forum. The usual numbers are the builder's choice, not the owner's. What each does is in the
  [security model](../SECURITY-MODEL.md).
- The other two matter only in a community room that has its **own** mark "AI space". A room that is
  an AI space because it follows the server, or a voice room, is not marked. This is the one
  place where the two differ.
- A mark set before this was built counts. Admins may set marks while `ai_space_marking` is on.
- The settings are read at each such answer, before the message lock. No restart is needed.
- What the limits count, and what a restart does, is in `docs/SECURITY-MODEL.md` and in
  [the design](../plans/2026-12-22-ai-to-ai-talk.md).

## Extending a policy

Trace the editor, endpoint, canonical storage, runtime consumer and reload/replay
behavior before adding a control. Validate the contract at the boundary, await
persistence/application, enforce on the server, and test denial and failed writes.
Do not introduce another JSON store for a WabiDB-owned policy.

Admin headers-based handlers use the shared account-access authentication boundary,
then the required owner/admin or step-up check. Refresh, pre-auth, scoped Lore and
step-up credentials are not ordinary account access tokens. See the
[API skill](../../.agents/skills/wabidb/wabidb-api-handlers/SKILL.md) and the
[active Admin verification log](../plans/2026-09-08-full-frontend-polish.md).
