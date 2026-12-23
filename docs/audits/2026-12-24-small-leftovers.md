# The small leftovers of the authorization audit

The first sweep in December left 62 small findings: 33 small things nobody had repaired, and 29 places that were right but that no test watched.
All 62 were looked at again in the code of today, and each has an end in the tables below.
Fifteen were repaired now, wholly or in part, eleven had already been done under another name, wholly or in part, six were left on purpose with the reason, and one belongs to another chat.
Every one of the 29 places has a test, and a new table asks some 90 staff functions as eleven kinds of wrong account: guests, members, bots, members' AIs and banned people among them.
That table found one thing nobody had seen: a guest sign-in carrying the number of an admin or the owner would have passed in several places; no such sign-in is known to be given out, and it is refused now.

Everything here is on the audit branch's side branch `claude/small-leftovers`. It is AI work without a human review. The same list for programs: `docs/audits/evidence/2026-12-authz/results/small-leftovers.json`. The old `findings.json` is unchanged.

## Small choices, made by the agent

They were not put to the owner, and each can be changed again.

- A new helper machine does not join over plain `http://` to a public address. Home addresses, container names and local names work as before, and so does a helper that is already paired.
- Somebody in a timeout in a private chat may still take back their own agreement about albums.
- A short metrics secret gives a warning in the log and goes on working.
- Emoji from a bot count for its write limit.
- The list of helpers on the local network no longer shows unpaired machines.

## Left for the owner to decide

- Should deleting a file's bytes for good ask for the password again (server-center-3#2)? It protects against somebody who has stolen the owner's sign-in, and costs a password for the clean-up.
- May bots add emoji for the whole server (bot-reach#5)? Today they may, up to their write limit.

## How the tests were tried

A test counts only if it fails without the protection.

- The tests of the repairs were run against the source from before the repairs: every one that goes through the server failed. For the helper pass and the announcement that comes too late, the new check was taken out by itself, and the test failed. The address check and the comparison of secrets are new functions with a test of their own.
- For the 29 places the guards were taken out of the server, in three rounds, and the named tests were run. Every one failed, the three Lore tests in a build with Lore. In two places a second guard stood behind the first, so the test failed only with both gone.
- With those guards gone the new table named 148 answers that were wrong.

## The independent review

A second agent read the change to find ways to break it. It found no freeze and no serious hole, and these smaller things, all repaired in `e7413dfd`: breakout rooms of an old voice room could keep chat longer than before; a later change of the rule did not reach open breakouts; closed breakouts left entries behind; a call room could still land on a helper that was just thrown out; declining, taking back or losing a direct call left devices in its media room; the old name still showed in calls; the separate media node script still paired without encryption. Six of the seven have a test that failed on the source from before; for the script the address rule has a test, not the refusal itself, and of the ways a call ends, declining and losing it have no test of their own.

One repair was taken back in part: call rooms only for voice rooms. An older test holds that every kind of room follows the same rule.

## The runs

- `cargo test -p wabi-server`: 13 failures, all from this sandbox (10 need a built web app, one needs IPv6, two need a user that is not root), after two older tests were corrected: their sign-ins carried a made-up name, and they now expect the account's own.
- The Lore tests in a build with Lore: all pass.
- `scripts/tests`: pass.
- Not run: the web app's tests (nothing in it changed), a browser, a real helper machine, a real call.

## The older hardening list

What is still open in `docs/audits/2026-11-hardening-backlog.md` and is about who may do what:

| Item | End |
|---|---|
| B-13 | Open. It asks for a person's judgement of the route list; no AI can give that. |
| B-16 to B-19 | Built on 10 December; the list says so itself. |
| B-20 | Answers of the owner; followed in the build records, not here. |
| B-22, B-23 | Larger findings, with the chat on branch `claude/close-findings`. |
| B-24 | These 33 findings: the first table below. |
| B-21, B-25, B-26 | Need real devices, a human reviewer and GitHub's checks. |

The other items are about packages and build machines, not about who may do what.

### Small things that were not repaired in December (33)

| Finding | End | In plain words | Proof |
|---|---|---|---|
| admin-2#3 | done before | Signing out one session by its id is for the owner only, and asks for the password again. | `0c7e219`, `9bc9138`<br>`admin_rank_contract::only_the_owner_revokes_a_session_by_jti`<br>`admin_rank_contract::the_owner_types_the_password_again_to_revoke_a_session_by_jti` |
| auth#2 | done before | Signing out ends the whole sign-in, the 30-day renewal key included. | `6c16dc3b`<br>`single_device_signout_contract::revoking_one_token_ends_its_whole_sign_in_only`<br>`single_device_signout_contract::a_pre_change_token_still_ends_a_sign_in_that_changed_its_password` |
| blobs-sync-service-access#2 | done before | A file can only be labelled with a room its uploader can open, and a second uploader of the same bytes does not learn of a hidden room or who shared it there. | `158cef1`, `2ae73c6`<br>`admin_rank_contract::blob_upload_refuses_a_room_tag_the_uploader_cannot_open` |
| boosters#1 | done before | A file in a room you cannot open answers like a file that is not there. | `103f170`<br>`volunteer_boosters_contract::booster_file_lookup_refuses_inaccessible_and_unknown_uploads_alike` |
| calls#1 | done in part, rest left | Somebody in a timeout can no longer start or join a stored call. The room's own limit of people is still not asked there: this list carries no sound or picture, so nobody gets a place in the call by being on it. | `0264cef`<br>`voice_timeout_contract::a_timeout_ends_every_voice_presence_and_leaves_the_group_call_alone` |
| e2ee#2 | repaired | Somebody in a timeout or muted in a private chat can no longer change its encryption keys or choose readable mode for it. Taking back their own agreement about albums stays possible (the agent's choice). | `ef6c596a`, `f53461da`<br>`dm_encryption_contract::member_timed_out_in_the_chat_cannot_change_how_it_is_encrypted` |
| forum-incidents#2 | left to another chat | One vote for each person in a forum: branch `claude/forum-votes`. | none needed |
| friends-privacy-community-lan#1 | done in part, rest left | Guests and bots get no pass for the local network. A member still gets one without a question about the file or room it names, because no helper serves anything for such a pass; ask there before one does. | `c977ad1`<br>`lan_access_contract::lan_helper_list_and_route_are_for_registered_members_only` |
| helper-fixtures#1 | repaired | A pass for one helper machine no longer works at another, and it is compared in a way that gives nothing away. No route behind it needs a kind of pass yet. | `ef6c596a`<br>`src/helper_api.rs::a_pass_opens_only_the_helper_it_names` |
| lore-1#2 | done before | Linking over a Lore repo that is already there needs the Lore admin right. | `98c95ab`<br>`lore_capability_enforcement_contract::linking_over_an_existing_repo_needs_lore_admin` |
| media#1 | repaired in part, rest left | Somebody in a timeout makes no call room, and none is made for more than 1000 people. It can still be made for a text room: an existing test holds that every kind of room follows the same rule, and no app asks for one. | `ef6c596a`, `f53461da`, `d38b33a6`<br>`small_leftovers_contract::nobody_in_a_timeout_makes_a_call_room_and_none_is_endless` |
| nodes#1 | repaired | A helper machine that is thrown out gives its call rooms back at once, and an announcement that arrives at that moment is taken out again. | `ef6c596a`, `0dff7172`, `e7413dfd`<br>`small_leftovers_contract::a_revoked_helper_keeps_no_room`<br>`src/api/nodes.rs::an_advertisement_entered_after_the_revocation_is_taken_out_again` |
| payments-2#1 | repaired | The log names the admin who lifted a payment block, not the person it was on. Old lines stay as they were. | `ef6c596a`, `f53461da`<br>`small_leftovers_contract::lifting_a_payment_block_is_recorded_under_the_admin` |
| server-center-3#2 | test added, rest left | Deleting a file's bytes for good is the owner's alone, and a test now holds that. It does not ask for the password again: that needs a new step on the Storage page and in the scripts for every single file, so it is the owner's choice. | `569f88f8`<br>`wrong_account_contract::no_account_below_the_rank_a_route_belongs_to_gets_in` |
| sio-media-reactions-signaling-1#1 | repaired | When a direct call ends, is declined, taken back or cut off, both people's devices leave its media room, so nothing sent there later reaches the other. Joining the room again without a call is still possible, and reaches nobody; refusing it could cut a running call after a restart. | `ef6c596a`, `f53461da`, `e7413dfd`<br>`small_leftovers_contract::an_ended_direct_call_leaves_no_device_in_its_media_room` |
| sio-whiteboard#1 | done before | Somebody in a timeout sends no live pointer to a whiteboard. | `eb013de`<br>`realtime_security_contract::timed_out_member_cursor_is_not_relayed`<br>`realtime_security_contract::unacknowledged_rules_member_cursor_is_not_relayed` |
| standby-mesh#2 | repaired | Two dead files with an unguarded route in them are deleted. They were never part of the program. | `ef6c596a`<br>docs/architecture/SERVER_MESH_PLAN.md, section 4.2 |
| upload-and-root-routes#2 | left | Finishing an upload checks the right to the room without holding off a removal at that very moment. Holding it would make every ban wait until a large file is read through, and all there is to gain is one file record. | none needed |
| user#1 | done before | Saving the screen layout can no longer slip in picture addresses. | `9c7bdc0`<br>`profile_appearance_contract::layout_save_cannot_set_profile_media_urls` |
| bot-reach#5 | repaired in part, rest left | Bots get no call relay password, no private access key and no call with somebody they may not call. Their emoji now count for the write limit. That a bot may add emoji at all stays: a bot may be used for it, and taking that away is the owner's choice. | `8c51bb5`, `f9c7749`, `ef6c596a`, `f53461da`<br>`small_leftovers_contract::emoji_from_a_bot_count_for_its_write_limit` |
| guest-reach#8 | repaired | A guest who happens to get an account number from the operator's admin list is no admin. The new table also found that a guest sign-in with a staff number passed on helper machines, standby, rooms, the bot list, AI connections and the file list; it no longer does. | `ef6c596a`, `569f88f8`, `f53461da`<br>`small_leftovers_contract::a_guest_who_gets_a_configured_admins_number_is_no_admin`<br>`wrong_account_contract::no_account_below_the_rank_a_route_belongs_to_gets_in` |
| identity-fields#2 | repaired | What somebody writes, asks or reports goes under the name they have now, also over a connection made before they changed it. | `ef6c596a`, `f53461da`, `e7413dfd`<br>`small_leftovers_contract::what_somebody_writes_after_a_rename_goes_under_their_name_of_today` |
| nested-ids#4 | left | Drawing review boards cannot be reached over a second path and answer "no access" there. That is the safe side; opening it would give a new way in that nobody uses. | none needed |
| nested-ids#5 | left | Whether a document number is taken can only be asked by somebody who already knows that long random number. | none needed |
| node-secrets#2 | repaired | The list of helpers on the local network holds paired helpers only, not everything that calls itself one. | `ef6c596a`, `f53461da`<br>`small_leftovers_contract::only_paired_helpers_are_listed_on_the_local_network` |
| node-secrets#3 | repaired | A new helper does not send its pairing code over the internet without encryption. One that is already paired goes on working and warns in its log. `WABI_HELPER_ALLOW_PUBLIC_HTTP=true` switches the refusal off (the agent's choice). | `ef6c596a`, `0dff7172`, `e7413dfd`<br>`src/helper_client.rs::plain_http_is_refused_to_the_internet_and_not_at_home`<br>docs/NETWORKING.md |
| node-secrets#4 | repaired in part, rest left | All shared secrets are compared in one way that shows neither content nor length. A short metrics secret is only warned about: refusing it would switch off monitoring that runs today. | `ef6c596a`<br>`src/secret_compare.rs::only_the_whole_secret_matches_and_an_empty_one_never_does` |
| node-secrets#6 | done in part, rest left | The file with finished jobs can be read by the server's own account only. Old jobs are still not cleared out of it: the passes in it end after a minute. | `1722def`, `231310b`<br>`src/jobs/mod.rs::persisted_job_queue_is_private` |
| policy-bypass#3 | left | The announcement of a Lore file cannot go to a private chat: only community rooms get that far, so the missing question is never needed. | none needed |
| policy-bypass#6 | repaired | Chat in a breakout room is kept exactly as long as in its voice room, also when that is changed meanwhile, and not at all when it is Live. What becomes of messages of a deleted room belongs to branch `claude/removed-files`. | `ef6c596a`, `f53461da`, `e7413dfd`<br>`small_leftovers_contract::breakout_rooms_keep_chat_as_long_as_their_voice_room`<br>`small_leftovers_contract::breakouts_of_an_old_voice_room_keep_what_it_keeps` |
| unauthenticated#4 | repaired | Signing in answers alike for every name (done before). With a bad invitation nobody learns any more which names exist. Where anybody may register or come as a guest, "name taken" has to be said. | `108947c`, `ef6c596a`, `f53461da`<br>`small_leftovers_contract::a_bad_invitation_does_not_tell_which_names_exist`<br>`password_guessing_contract::unknown_names_guests_bots_and_accounts_answer_and_slow_down_alike` |
| unauthenticated#8 | done before | Wrong passwords are slowed down for whoever is guessing, without locking anybody out. | `108947c`<br>`password_guessing_contract::wrong_passwords_become_slow_with_a_plain_sentence_and_a_right_one_clears_them`<br>docs/plans/2026-12-22-password-guessing.md |
| uploads-files#4 | left | These three uploads keep the file ending. Ordinary attachments do so too, by design, and every file is served locked in (no script runs from it), so a check in three places would protect nothing. | `src/api/upload.rs::upload_headers_carry_nosniff_and_csp` |

### Right, but held by no test (29)

| Finding | End | In plain words | Proof |
|---|---|---|---|
| admin-1#1 | test there, more kinds of account added | Saving server settings: the wrong account is refused, and a test fails when the protection is taken away. | `3627f6a3`, `569f88f8`<br>`admin_role_contract::non_admins_cannot_save_admin_policies_and_the_stored_policy_is_unchanged`<br>`wrong_account_contract::no_account_below_the_rank_a_route_belongs_to_gets_in` |
| bins#1 | test there | The two helper programs for copies and backups: the wrong account is refused, and a test fails when the protection is taken away. | `d20b1d44`, `435b3545`<br>`db_replica_process_contract::replica_missing_assets_and_sidecar_writes_refuse_a_missing_or_wrong_token`<br>`instance_inbox_contract::encrypted_whole_instance_crosses_inbox_and_restores` |
| boosters#2 | test there, more kinds of account added | File boosters: offers, tickets, receipts, admin view: the wrong account is refused, and a test fails when the protection is taken away. | `9d85419c`, `569f88f8`<br>`volunteer_boosters_contract::booster_offers_admin_tickets_and_receipts_refuse_the_wrong_principal`<br>`wrong_account_contract::no_account_below_the_rank_a_route_belongs_to_gets_in` |
| bots#3 | test there, more kinds of account added | Making, renewing and switching off bots: the wrong account is refused, and a test fails when the protection is taken away. | `b1df4861`, `569f88f8`<br>`account_credential_contract::non_owner_admin_member_and_bot_cannot_create_rotate_or_disable_bots`<br>`wrong_account_contract::no_account_below_the_rank_a_route_belongs_to_gets_in` |
| channels#4 | test there, more kinds of account added | Making, renaming and deleting rooms: the wrong account is refused, and a test fails when the protection is taken away. | `a9641704`, `569f88f8`<br>`channel_access_contract::non_admin_cannot_create_rename_or_delete_a_room`<br>`wrong_account_contract::no_account_below_the_rank_a_route_belongs_to_gets_in` |
| e2ee#3 | test there | Other people's encryption devices and room keys: the wrong account is refused, and a test fails when the protection is taken away. | `bb95ad82`<br>`dm_encryption_contract::another_account_cannot_revoke_or_list_my_e2ee_devices`<br>`dm_encryption_contract::non_participant_cannot_enable_or_rekey_a_conversation` |
| field#2 | test there | Leaving a field session: the wrong account is refused, and a test fails when the protection is taken away. | `435b3545`<br>`field_pilot_contract::field_routes_require_operator_opt_in_and_consent_then_purge_reports` |
| lore-4#4 | test there | Lore links of a room and where a file went: the wrong account is refused, and a test fails when the protection is taken away. | `e0ab0c1f`<br>`lore_capability_enforcement_contract::outsider_cannot_read_or_change_a_channels_lore_binding`<br>`lore_capability_enforcement_contract::member_timed_out_in_the_chat_cannot_change_its_binding_but_can_read_it`<br>`lore_capability_enforcement_contract::promote_state_is_hidden_from_non_members_of_the_channel` |
| media#2 | test there, more kinds of account added | Call rooms: assign, close, list: the wrong account is refused, and a test fails when the protection is taken away. | `8868bd54`, `569f88f8`<br>`helper_resource_security_contract::ordinary_member_cannot_assign_close_or_list_media_rooms`<br>`wrong_account_contract::no_account_below_the_rank_a_route_belongs_to_gets_in` |
| nodes#2 | test there | A helper machine's announcement: the wrong account is refused, and a test fails when the protection is taken away. | `8868bd54`<br>`helper_resource_security_contract::media_advertisement_refuses_another_nodes_secret_a_revoked_node_and_a_node_without_media_relay` |
| project-runs#2 | test there | Project assistant runs: outsiders and the wrong bot: the wrong account is refused, and a test fails when the protection is taken away. | `28a7c8be`<br>`project_assistant_contract::non_member_cannot_list_start_control_or_see_project_workers`<br>`project_assistant_contract::second_granted_bot_cannot_claim_another_bots_run`<br>`project_assistant_contract::second_granted_bot_cannot_step_another_bots_run` |
| project-tasks#1 | test there | Project cards: outsiders and people in a timeout: the wrong account is refused, and a test fails when the protection is taken away. | `f52ce632`<br>`project_wiki_bot_contract::member_timed_out_in_the_project_cannot_create_claim_or_update_cards` |
| public-invites-addons#1 | test there, more kinds of account added | Switching add-ons: the wrong account is refused, and a test fails when the protection is taken away. | `3627f6a3`, `569f88f8`<br>`admin_role_contract::non_admins_cannot_switch_a_compiled_in_addon`<br>`wrong_account_contract::no_account_below_the_rank_a_route_belongs_to_gets_in` |
| public-invites-addons#2 | test there, more kinds of account added | Invitations: the wrong account is refused, and a test fails when the protection is taken away. | `43cf90b3`, `569f88f8`<br>`first_boot_onboarding::non_owner_admin_cannot_list_create_or_revoke_invitations`<br>`wrong_account_contract::no_account_below_the_rank_a_route_belongs_to_gets_in` |
| routes-inline-voice-policy#1 | test there, more kinds of account added | Profile pictures by guests, rules of a voice room: the wrong account is refused, and a test fails when the protection is taken away. | `a9641704`, `8dc9c9cc`, `569f88f8`<br>`channel_access_contract::guest_session_of_an_admin_account_cannot_change_voice_policy`<br>`profile_appearance_contract::guest_session_cannot_upload_profile_media_picture_or_background`<br>`wrong_account_contract::no_account_below_the_rank_a_route_belongs_to_gets_in` |
| server-center-1#2 | test there, more kinds of account added | Reports and safety rules: the wrong account is refused, and a test fails when the protection is taken away. | `d6da2d74`, `569f88f8`<br>`realtime_security_contract::report_queue_is_staff_only`<br>`wrong_account_contract::no_account_below_the_rank_a_route_belongs_to_gets_in` |
| server-center-2#1 | test there, more kinds of account added | Server rules, raid mode, roles, bans, room gates: the wrong account is refused, and a test fails when the protection is taken away. | `a9641704`, `569f88f8`<br>`channel_access_contract::non_admin_cannot_change_raid_posture_rules_or_community_roles`<br>`channel_access_contract::ban_list_is_staff_only`<br>`wrong_account_contract::no_account_below_the_rank_a_route_belongs_to_gets_in` |
| sio-dm-moderation-badges#2 | test there | Private chats by guests, badges: the wrong account is refused, and a test fails when the protection is taken away. | `3627f6a3`, `0d0da0a2`<br>`admin_role_contract::ordinary_member_cannot_assign_or_remove_badges`<br>`channel_access_contract::ordinary_member_cannot_pin_a_message`<br>`channel_access_contract::guest_cannot_open_a_dm` |
| sio-groups#3 | test there | Pins, and leaving a group one is not in: the wrong account is refused, and a test fails when the protection is taken away. | `0d0da0a2`<br>`channel_access_contract::ordinary_member_cannot_pin_a_message`<br>`channel_access_contract::outsider_leave_group_with_a_valid_revision_is_unavailable` |
| sio-messages#3 | test there | Reading history, typing, clearing a room: the wrong account is refused, and a test fails when the protection is taken away. | `cb1475b9`, `0d0da0a2`<br>`channel_access_contract::only_the_owner_clears_a_channel`<br>`channel_access_contract::outsider_cannot_load_group_history_even_as_server_owner`<br>`channel_access_contract::outsider_typing_is_refused_and_never_broadcast` |
| sio-wiring-handlers-1#4 | test there | Emoji, server bans, the arrival room: the wrong account is refused, and a test fails when the protection is taken away. | `ba0c29b4`<br>`realtime_security_contract::non_admin_cannot_delete_a_custom_emoji`<br>`realtime_security_contract::non_staff_cannot_ban_and_nothing_is_revoked_or_broadcast`<br>`realtime_security_contract::non_staff_cannot_lift_a_server_ban`<br>`realtime_security_contract::only_the_owner_toggles_reception`<br>`realtime_security_contract::nobody_can_ban_the_server_owner` |
| sio-wiring-handlers-2#2 | test there | Lore roles and taking a role away: the wrong account is refused, and a test fails when the protection is taken away. | `3627f6a3`<br>`admin_role_contract::non_admin_cannot_list_or_change_lore_roles_or_the_default_policy`<br>`admin_role_contract::non_admin_cannot_remove_a_server_role` |
| standby-mesh#1 | test there | Copies sent to a standby machine: the wrong account is refused, and a test fails when the protection is taken away. | `6d4dcaee`<br>`helper_admin_auth_contract::snapshot_receive_refuses_a_non_standby_node_and_an_envelope_for_another_node` |
| steam#1 | test there | Connecting a Steam account: the wrong account is refused, and a test fails when the protection is taken away. | `4116d628`<br>`game_profile_contract::steam_link_complete_refuses_another_account_and_another_session` |
| tailcat#3 | test there, more kinds of account added | The log of private access: the wrong account is refused, and a test fails when the protection is taken away. | `9cdb2dec`, `569f88f8`<br>`tailcat_private_access_contract::audit_tail_is_admin_only_even_with_a_valid_pipe_tag`<br>`wrong_account_contract::no_account_below_the_rank_a_route_belongs_to_gets_in` |
| upload-and-root-routes#1 | test there, more kinds of account added | Uploads in pieces, and pictures of the server: the wrong account is refused, and a test fails when the protection is taken away. | `126caf07`, `569f88f8`<br>`resumable_upload_contract::outsider_cannot_start_an_upload_into_a_private_conversation`<br>`resumable_upload_contract::another_account_cannot_continue_or_complete_my_upload_session`<br>`resumable_upload_contract::branding_upload_is_admin_only`<br>`wrong_account_contract::no_account_below_the_rank_a_route_belongs_to_gets_in` |
| whiteboard#1 | test there | Whiteboard pictures and fonts: the wrong account is refused, and a test fails when the protection is taken away. | `3c75f27a`, `46e42e87`<br>`whiteboard_policy_security_contract::non_participant_cannot_upload_whiteboard_images_or_fonts_even_as_owner`<br>`whiteboard_policy_security_contract::whiteboard_file_route_refuses_a_non_participant`<br>`whiteboard_policy_security_contract::a_board_file_cannot_be_fetched_through_another_boards_path` |
| workspace#1 | test there | Sharing and protecting a document: the wrong account is refused, and a test fails when the protection is taken away. | `99d2965b`<br>`workspace_contract::editor_grantee_cannot_change_sharing`<br>`workspace_contract::editor_grantee_cannot_change_protected_ranges` |
| workspace-present-conversion-notes#3 | test there, more kinds of account added | Presentations and the Office converter: the wrong account is refused, and a test fails when the protection is taken away. | `89240d91`, `99d2965b`, `569f88f8`<br>`workspace_contract::presentation_owner_removed_from_channel_cannot_read_new_questions`<br>`workspace_contract::viewer_cannot_control_slides`<br>`workspace_contract::guest_cannot_start_a_presentation`<br>`wrong_account_contract::no_account_below_the_rank_a_route_belongs_to_gets_in`<br>`wrong_account_contract::only_registered_people_get_as_far_as_the_office_converter` |
