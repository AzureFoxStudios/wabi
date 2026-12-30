# The end of the authorization audit

Dates: written in the night from 23 to 24 December 2026. Branch: `claude/close-findings`, for the audit branch
`claude/bold-pasteur-gfch5s`. Everything here is true of the audit branch. In `main` since 24 December, live since 26 December.
AI agents did this work and other AI agents attacked it. **No person has reviewed it.**

## In plain words

**What was looked at.** In early December an AI went through every way into the server and wrote down 259 things that
might let somebody do what they should not. Many were repaired since, but the list was never closed. This page closes
118 of them, the ones that were called a real hole, a question for you, or not checked. It adds the 6 ways in
that nobody could judge, and 7 points that the review of 23 December left open. For each one the code of today was looked
at, and the test that guards it was run. The smaller rest is in the other table below.

**What was wrong.** Most had been repaired already. Nine things were still open, two of them found only because another AI
attacked this page. All were tried on throwaway servers with made-up accounts, and are repaired:

- **One person could keep the server busy.** Whoever was signed in, a guest too, could send live events without any limit, and
  a stranger could open connections without any limit.
- **An unlinked Lore project could be opened by a trick:** a Developer who gave a mirror the project's name could link the project to a room. Only
  a Lore admin may do that.
- **You could lock others out of a private chat's board**, only because you own the server.
- **An old name went on for up to 15 minutes** after somebody changed it, also when somebody else had taken it by then.
- **A former admin went on seeing where people are** in a location session they had started. That feature is off by default.
- **Old private chats took in Lore files** the server can read, while they were waiting for encryption.
- **Albums in private chats could be counted** from outside. No names, no content.
- **Somebody banned from a voice room was still shown** as sitting in its call, and kept a place in it.

**One repair was wrong at first.** The first speed limit threw work away: of 500 messages written offline only 311 arrived, and a drawing
could be lost after a big selection was moved. The chat that leads the audit saw it before it was merged. Now nothing somebody wrote is thrown
away silently: it waits its turn, and tests hold both cases. On the way a fault in the app came to light: after one
refused connection it never tried again until the page was loaded anew. That is repaired, too.

No way was found to read a private chat one is not in, to become an admin or the owner, or to keep a power after losing the rank.

**What holds now.** For the findings on this page: a ban, a timeout, a sign-out or a lost rank ends what it should end. Rank works only
downwards, and gives nothing in private chats. Bots and guests have their own, smaller rights. Two things last a little longer on purpose: a
password for the call relay works for up to two hours after a ban, and a former owner's bot keys work until you renew
them (Server Center tells you). Each closed finding has a test, and for 54 rows of the table the protection was taken out on purpose to see that its test really fails.

**What is left, and why it is safe meanwhile.** Three questions wait for you. None is urgent:

1. If Wabi ever offers outgoing webhooks, should they carry the number of the account that wrote? *Recommended: no, only a mark
   "written by a bot".* Meanwhile nothing is sent: no part of the app makes such a webhook.
2. Should a word filter in a private chat only stop the message, and never shut somebody out of their own chat?
   *Recommended: yes.* Meanwhile: such filters do nothing in private chats until you switch that on, and staff can undo it.
3. Should only you change who receives donations? *Recommended: yes.* Here the careful side is **not** what happens today:
   any admin can change it. It was left alone, because the change takes something away from your admins. Until you answer, give the admin
   role only to people you would trust with that, if you use donations.

**What only a person can check.** A sandbox has no phones, no second house and no Windows. These need a person:

- Phone notifications that stop after a ban or a sign-out, on a real phone.
- A call between two homes through the call relay, and that the relay refuses addresses of your home network.
- The desktop app on Windows and macOS, above all its door to private access, and a release build of it.
- LiveKit, if you ever switch it on: removing people was only tried with a stand-in.
- A look at the board of a private chat: the button for its rules should be gone for you, too.
- Whether the new speed limit of the live connection is ever felt. It should not be: 300 messages go through at once and 50
  more each second. Try moving a very big selection on a board, and coming back after writing offline.

## How it was done

- The table names for every finding what holds today, the test, and the commit. The same is in
  [`findings-closing.json`](evidence/2026-12-authz/results/findings-closing.json) for programs.
  `scripts/tests/test_findings_closing.py` fails when a finding has no end, or when a test it names is gone. The old
  `findings.json` was not changed.
- "Taken out" means: the part of Wabi it was about is gone since, so there is nothing left to test (since 30 December 2026, three rows).
- "The rule" means: it is meant so, and the row says who decided it. An answer of the owner is quoted by its number in
  [the plan](../plans/2026-12-08-authorization-adjudication.md#answers-to-the-numbered-questions-owner-2026-12-10).
- The proof of the tests: 54 rows had their protection taken out of the code in the night of this page, and their
  tests failed. For most others the failing run before the repair is written down in `fix-results.json`. The field `fails_without` says
  which it is for each. One finding has two locks, one behind the other (`gap-name-canonicalisation#1`: the sign-up route and the
  database): with one gone the other still refuses.
- **An independent agent attacked twenty of the "closed" ones**, the most dangerous first. It proved five things, and each is repaired with
  a test: the mirror trick above; a made-up connection number that got around the limit for new connections; sound events
  without a limit for somebody in no call; offline messages thrown away; and one more list that showed banned people in a call. A sixth,
  a rename that open connections did not notice, was named on a wrong test, but the gap was real and is closed. The other
  findings held; most were checked by reading.
- It also suspects, without proof: encryption of an old private chat is asked for a moment before a Lore file is written, so switching it on in just that
  moment could let one file through; and three small events have no budget, which cost next to nothing.

### Chosen by the agent, not by the owner

Each of these can be changed again without loss.

- The numbers of the speed limit, all in [SECURITY-MODEL](../SECURITY-MODEL.md): what one account may send, how much may wait, and how many
  connections an address may open. Behind a tunnel the server was not told about, everybody shares a ten times wider limit.
- In a private chat a board's rules are ignored, also ones that were set before. The next save of the board puts the ordinary rule in their place.
- A field session goes on when its leader stops being an admin, for the people who walk. The former leader may only end it.
- Lore goes on working in private chats made before September 2026, unless the chat is encrypted or waiting for it.
- Somebody put out of a room is shown as gone from its stored call. The record itself is not changed.

## The table

"How bad" is what the first sweep said.

<!-- table:begin -->
| Finding | How bad | End | What holds now | The test | Commit |
|---|---|---|---|---|---|
| albums#1 | medium | closed | Only who added an item, its uploader, the album's owner or higher staff takes it out. | `another_channel_member_cannot_delete_album_items_they_did_not_add` | `da74b14` |
| bot-reach#1 | medium | closed | A bot's key cannot change its display name. | `bot_cannot_rename_itself_to_widen_its_trigger` | `feb5593` |
| bot-reach#2 | medium | closed | A bot is refused before the room is even looked up. | `bot_member_cannot_change_conversation_retention` | `feb5593` |
| broadcast-leaks#1 | medium | closed | News about a room goes only to accounts that may open it; new hidden rooms are hidden from the first moment. | `role_gated_channel_metadata_reaches_only_accounts_that_can_access_the_room` | `7275e13` |
| dm-privacy#1 | medium | closed | Staff rank edits and renames nothing in a DM or group. Pinning there is for everybody in the chat (owner, answer 23). | `staff_rank_cannot_rewrite_or_rename_a_server_readable_conversation` `everyone_in_a_dm_or_group_pins_and_server_rank_adds_nothing` | `0e7ed40` |
| execution-proxy#2 | medium | **repaired** | Bringing back an unlinked project needs Lore admin rights, by any spelling and by any of the four ways (owner, answer 35). Until 24 December a mirror with the name of such a project opened it to a Developer; found by the independent attack. | `a_mirror_with_the_name_of_a_detached_project_does_not_open_it` `linking_a_detached_repo_of_another_channel_is_refused` `recreating_a_detached_repo_needs_lore_admin` | `636f95a` `adba6ca` `eaf39003` |
| execution-proxy#5 | medium | closed | The bundled relay refuses private, loopback and Docker addresses, also in their IPv6 spellings. The test reads the relay's settings; the refusal was not tried against a running relay. | `coturn_relay_refuses_private_and_internal_peers_unless_listed` | `c117b1e` |
| gap-guard-to-commit-atomicity#1 | medium | closed | Lore, office conversion and services ask for the rights, let go while the slow part runs, and ask again afterwards. | `no_lore_request_lets_others_wait_for_the_lore_program` `packing_a_big_project_holds_nobody_up_and_gives_a_banned_person_nothing` | `820ac47` |
| gap-name-canonicalisation#1 | medium | closed | A handle must be well formed and unused at sign-up. Accounts that shared one before keep it; the owner sees them in a list. | `registration_refuses_duplicate_or_malformed_handles` | `4ae8e4e` |
| gap-socketio-outside-rate-limit#1 | medium | **repaired** | Each account has one budget for all its live connections. Work waits its turn and is never dropped silently; moves and cursors beyond the limit are left out. Sound has its own limit. | `a_big_drag_never_costs_the_drawing` `five_hundred_messages_written_offline_all_arrive_in_order` `a_flood_of_patches_and_cursors_reaches_nobody_in_full` `sound_events_of_somebody_in_no_call_are_limited_too` `a_flood_of_live_events_is_slowed_down_and_ordinary_use_is_not` `connecting_again_brings_no_full_bucket_and_others_have_their_own` | `ba8468ce` `eaf39003` |
| guest-reach#1 | medium | closed | Guests are refused before the file is read. | `guest_cannot_publish_whiteboard_image_or_font` | `ef0a9c7` |
| lore-1#1 | medium | closed | Linking a name another room holds needs membership of that room, in every spelling. | `linking_another_channels_repo_requires_membership_of_that_channel` `linking_another_channels_repo_by_an_equivalent_spelling_is_refused` | `c590da0` `636f95a` |
| lore-3#1 | medium | closed | Lore writes ask for timeout, mute and rules like every other write. | `a_member_timed_out_in_the_repo_channel_cannot_write_but_can_still_read` | `b5639fb` |
| node-secrets#1 | medium | closed | Requests with a private-access mark are no console, and the commands are served only on a separate local port. | `tailcat_pipe_tagged_loopback_request_with_the_secret_is_not_an_operator` | `d99f319` `88d8118` |
| push-messages#1 | medium | closed | The web route asks for the mute too. | `http_send_refuses_a_channel_muted_member_without_writing` | `1c9922a` |
| push-messages#2 | medium | closed | A device belongs to the sign-in that registered it and ends with it. Not tried on a real phone. | `real_server_ban_stops_push` `staff_reset_stops_push` | `f5bc91d` |
| rest-socket-parity#1 | medium | closed | An edit passes the same mute and word filters as a message. | `edit_holds_to_the_send_paths_mute_and_safety_rules` | `0e7ed40` |
| rest-socket-parity#8 | medium | closed | Somebody timed out is not in a voice room at all; somebody muted or listening cannot start a share. The report of the first audit still calls this open; it was built on 22 December. | `a_listener_or_timed_out_person_cannot_start_a_peer_screen_share` `server_muted_member_cannot_start_a_peer_screen_share_in_a_voice_room` `community_voice_never_relays_p2p_call_signaling` | `0b8f9bc` `0264cef` |
| revocation-lifecycle#4 | medium | closed | A ban or a raised role removes the seat in the voice room, and both sides of a share must have access. | `channel_ban_drops_voice_roster_consent_for_screen_share_and_recording` `raised_gate_drops_voice_roster_slot` | `fc8fed3` |
| role-ladder#1 | medium | closed | Moving somebody else needs a higher rank than theirs. | `voice_relocation_refuses_targets_of_equal_or_higher_rank` | `389018a` |
| role-ladder#2 | medium | closed | Nobody edits another person's message unless they stand above them, the owner excepted (rank rule). | `staff_edit_reaches_only_authors_of_lower_rank` | `44079512` |
| role-ladder#7 | medium | closed | Forum, gallery and incidents compare the rank with the author's. | `forum_staff_reach_only_posts_by_lower_rank` `gallery_staff_reach_only_works_and_feedback_by_lower_rank` `incident_staff_edits_reach_only_reports_by_lower_rank` | `7b8dcc0` |
| role-ladder#8 | medium | closed | Making a bot, renewing its key and opening rooms to it ask for the password again (owner, answer 11). | `bot_keys_and_grants_need_the_owner_password_step_up` | `3b6b648` |
| sio-groups#1 | medium | closed | Who wrote a message is decided by the account number, not the name. | `a_reused_username_cannot_edit_or_delete_the_earlier_authors_message` | `4922788` |
| sio-messages#1 | medium | closed | As sio-groups#1. | `a_reused_username_cannot_edit_or_delete_the_earlier_authors_message` | `4922788` |
| sio-voice-channels#1 | medium | closed | Both ways into a voice room keep the listen-only rule. | `policy_listener_admitted_by_subscribe_cannot_publish_microphone_via_all_listening` | `d762a7f` |
| sio-voice-moderation-breakout#1 | medium | closed | Moving oneself follows the rules of the room one goes to. | `self_move_cannot_bypass_destination_listen_only_policy` `self_move_respects_destination_capacity_but_moderators_may_still_move_members` | `a9e3af1` |
| sio-wiring-handlers-1#1 | medium | closed | Only the owner changes the role of an admin, or an admin once the owner has switched that on. | `a_non_owner_admin_cannot_change_a_peer_admins_role_or_make_an_admin` | `6ee22b3` |
| wiki-gallery#1 | medium | closed | A wiki page is deleted by its author or higher staff (owner, answer 30). | `wiki_page_deletion_is_left_to_its_author_or_higher_staff` | `fd06cd6` |
| admin-2#2 | low | closed | Only the owner signs everybody out (rank rule 5). | `only_the_owner_signs_out_every_account` | `0c7e2194` |
| albums#2 | low | closed | Staff rank deletes no album in a private chat, and a timeout stops deleting. | `album_delete_needs_write_access_and_staff_cannot_moderate_private_albums` | `da74b14` |
| albums#4 | low | closed | The name at an item comes from the server's own list of uploads, only for its own addresses. | `an_item_address_from_elsewhere_cannot_borrow_a_members_name` | `da74b14` |
| bot-reach#4 | low | closed | Off in every chat until its people switch it on, and each write is a line in the bot log (owner, answer 26). | `bots_work_in_a_private_chat_only_while_its_people_allow_it` `a_write_in_a_private_chat_has_one_line_and_names_no_chat` | `b8d9316` |
| bot-reach#8 | low | **repaired** | Newer private chats cannot be named to Lore at all. Older ones (made before 8 September 2026) now take in nothing while they are encrypted or waiting for it, and nothing of a bot that may not write there. | `a_private_chat_that_waits_for_encryption_takes_no_lore_files` | `ba8468ce` |
| bot-reach#9 | low | the rule | Owner, answer 37: a bot that was given the right may approve, reject and merge. |  |  |
| broadcast-leaks#4 | low | closed | Whoever is invisible looks absent from the first moment. | `invisible_first_socket_and_presence_switches_look_like_absence_join_and_leave` | `3c628a6` |
| channels#1 | low | closed | Only the two people hear it. | `dm_retention_change_reaches_only_the_participants` | `85fbf4a` |
| channels#2 | low | closed | The same answer for a DM of others and for none. | `outsiders_cannot_tell_an_existing_dm_from_a_missing_one` | `0ecee62` |
| channels#3 | low | closed | It asks for the right to write. | `timed_out_member_cannot_change_conversation_retention` | `0ecee62` |
| dm-privacy#4 | low | closed | Private calls are left out of the staff list and closed only from inside (owner, answer 28). | `private_chat_media_rooms_are_left_out_of_the_room_list` `private_chat_media_rooms_are_closed_from_inside_the_chat_only` | `c07043d` `5978a50` |
| dm-privacy#8 | low | **repaired** | The server owner could lock the others out of the board of a chat they share. In a private chat everybody in it draws now, whatever rule a board carries (rank rule 6). | `the_owners_rank_locks_nobody_out_of_a_private_chats_board` | `ba8468ce` |
| e2ee#1 | low | closed | Only a person makes that choice. | `a_bot_member_cannot_choose_server_readable_for_a_new_room` | `e57bfb4` |
| forum-incidents#1 | low | closed | Whoever asked, or a moderator, picks the answer, and nobody their own. | `only_thread_author_or_moderator_can_choose_a_solution` | `bda341b` |
| friends-privacy-community-lan#2 | low | closed | Registered members only (owner, answer 8). | `lan_helper_list_and_route_are_for_registered_members_only` | `c977ad1` |
| gap-archive-export-restore-content#1 | low | the rule | The receipt guards the order of the steps and says nothing about where an archive comes from: docs/deployment/BACKUP_AND_RECOVERY.md. Whoever runs the command chooses the archive. |  |  |
| gap-archive-export-restore-content#2 | low | closed | A restore writes a new sign-in key and signs everybody out at the first start (owner, answer 42). Bans made after the backup have to be set again; the guide says so. | `a_plain_restore_signs_everyone_out_with_an_unchanged_environment_key` | `e9c6e71` `9a5e52f` |
| gap-archive-export-restore-content#3 | low | the rule | Without a profile there is no community to protect: this is the first restore on a new computer. Placing a foreign backup there takes the rights of the person at that computer. |  |  |
| gap-consensus-recovery-transport#1 | low | taken out | The part of Wabi this was about, the copy to a second server, was taken out on 30 December 2026. |  | `df84325f3` |
| gap-consensus-recovery-transport#2 | low | taken out | The part of Wabi this was about, the copy to a second server, was taken out on 30 December 2026. |  | `df84325f3` |
| gap-guard-to-commit-atomicity#2 | low | closed | Rights are asked again after each wait; nothing is announced for somebody banned meanwhile. | `a_promote_in_flight_when_the_author_is_banned_posts_no_announcement` `a_change_that_waited_for_another_one_is_asked_again` | `fb05935` `820ac47` |
| gap-guard-to-commit-atomicity#3 | low | closed | Asked again when the file has arrived, on every route. | `ban_during_body_wait_refuses_emote_publication` `a_request_begun_before_a_ban_or_a_new_key_does_not_end_after_it` | `c20c75e` `408e7ee` |
| gap-guard-to-commit-atomicity#4 | low | closed | The key is held until the message is stored. | `a_bot_post_admitted_before_disable_does_not_land_after_disable_returns` | `f40b859` |
| gap-name-canonicalisation#2 | low | closed | Names that only look like another are refused; invisible characters too (owner, answer 9). | `profile_rename_refuses_newlines_and_invisible_characters` `preflight_refuses_a_lookalike_but_replays_stored_lookalikes` | `4ae8e4e` `9363348` |
| gap-name-canonicalisation#3 | low | **waits for the owner** | No route of the product makes such a webhook, so nothing is sent today. Names are unique and look-alikes refused, so the name is no longer a disguise. Question: If Wabi ever offers outgoing webhooks, should they carry the number of the account that wrote? Recommended: No: a mark that says "written by a bot", and no number, because the message goes to a stranger's server. |  |  |
| gap-name-canonicalisation#4 | low | **repaired** | What a person writes carries the name they have now, not the one in a sign-in up to 15 minutes old. Open connections learn of a rename at once. | `a_rename_over_rest_changes_the_name_on_the_open_connection` `an_old_sign_in_writes_under_the_name_of_now` | `ba8468ce` `eaf39003` |
| gap-socketio-outside-rate-limit#2 | low | **repaired** | New live connections are limited for each address, and one that does not sign in is closed after 20 seconds instead of 45. A made-up connection number does not get around it. | `a_made_up_sid_opens_no_connection_past_the_limit` `people_behind_a_proxy_nobody_named_share_the_wider_limit` `opening_live_connections_is_limited_and_open_ones_go_on` | `ba8468ce` `eaf39003` |
| gap-socketio-outside-rate-limit#4 | low | closed | Membership is asked before the wait. | `non_member_whiteboard_join_does_not_wait_on_the_channel_gate` | `eb013de` |
| gap-tauri-ipc-boundary#1 | low | closed | The tunnel asks for a key that only the app has, new for each connection. Tried in a window on Linux, not on Windows or macOS. | `a_closed_door_needs_the_key` | `98d6861` |
| gap-tauri-ipc-boundary#2 | low | closed | One gate in front of every native command lets only the app's own page in the main window through. | `an_outside_page_gets_nothing_in_any_window` | `e0700be1` |
| gap-tauri-ipc-boundary#3 | low | closed | Release builds do not name the developer address. Not checked with a release build. | `release_host_cors_excludes_the_dev_origin` | `15f5852` |
| guest-reach#2 | low | closed | A guest is no "member" there. | `custom_member_draw_role_excludes_guest_accounts` | `ef0a9c7` |
| guest-reach#3 | low | closed | Guests do not vote (owner, answer 6). | `guest_forum_vote_is_refused_and_not_counted` | `e99b284` |
| guest-reach#4 | low | the rule | Owner, answer 7: guests may link a picture; it goes when they leave, and the owner can switch it off. | `guests_may_link_a_picture_until_the_owner_says_no` | `241cd51` |
| guest-reach#5 | low | closed | Registered members only (owner, answer 4). | `guests_cannot_request_or_control_assistant_runs` | `b5a01bb` |
| guest-reach#6 | low | closed | Closing guest access signs guests out (owner, answer 2). | `closing_guest_access_signs_out_guests_with_or_without_a_socket` | `eafd701` |
| guest-reach#7 | low | closed | As guest-reach#5. | `guests_cannot_request_or_control_assistant_runs` | `b5a01bb` |
| identity-fields#4 | low | closed | The name comes from the account. | `livekit_token_name_is_the_callers_username_not_the_body` | `911c408` |
| lore-1#3 | low | closed | Needs Lore admin rights (owner, answer 35). | `recreating_a_detached_repo_needs_lore_admin` | `adba6ca` |
| lore-2#1 | low | closed | As lore-3#1. | `a_member_timed_out_in_the_repo_channel_cannot_write_but_can_still_read` | `b5639fb` |
| lore-2#3 | low | closed | Guests change no Lore files unless a setting allows it (owner, answer 5). Bots go by the right they were given. | `guests_cannot_change_lore_files_unless_the_setting_allows_it` | `302313d` |
| lore-3#2 | low | the rule | Owner, answer 34: whoever has the lock right may break a lock. |  |  |
| lore-4#1 | low | closed | Both rooms are asked for timeout and rules. | `a_member_timed_out_in_either_channel_cannot_promote` | `b5639fb` |
| lore-4#2 | low | closed | A deleted message is not found. | `promote_refuses_an_attachment_of_a_deleted_message` | `c590da0` |
| media#3 | low | closed | Bots get none, and a relay password lasts two hours (owner, answer 22). Until then it goes on working after a ban. | `bot_accounts_receive_no_turn_credentials_on_any_route` | `8c51bb5` `f513010` |
| nested-ids#1 | low | closed | A withdrawn upload is refused. | `promote_refuses_a_revoked_upload` | `2749b23` |
| payments-1#1 | low | closed | Only the owner blocks an admin, nobody the owner. | `payment_blocks_on_the_owner_or_a_peer_admin_need_the_owner` | `88c7fb16` |
| payments-2#2 | low | closed | As payments-1#1, for lifting. | `payment_blocks_on_the_owner_or_a_peer_admin_need_the_owner` | `88c7fb16` |
| policy-bypass#2 | low | closed | A mute stops every kind of writing in its room (owner, answer 13). | `a_mute_stops_every_write_in_its_channel_and_only_there` | `5afd356` |
| policy-bypass#5 | low | closed | Mute and deafen by staff hold in the breakout rooms (owner, answer 19). | `staff_voice_mute_and_deafen_in_a_main_room_hold_in_its_breakout_rooms` | `9f77283` |
| policy-bypass#7 | low | closed | A deleted DM stays gone for who deleted it, and expired messages do not come back (owner, answer 24). | `expired_messages_do_not_return_when_a_deleted_dm_is_reopened` `a_reopened_dm_holds_nothing_from_before_the_delete_on_any_way_in` | `d96d3e2` `3a3e82e` |
| project-runs#1 | low | closed | Only who asked, or higher staff, moves a request to another bot (owner, answer 32). | `only_the_requester_or_higher_staff_moves_a_run_to_another_bot` | `b7e3841` |
| revocation-lifecycle#1 | low | closed | Whoever is banned from the chat gets neither messages nor calls. | `a_channel_banned_dm_participant_receives_no_new_dm_messages` `a_channel_banned_group_member_is_not_rung_for_a_group_call` | `bca6844` |
| revocation-lifecycle#2 | low | closed | Whoever loses access by the move is put out at once. | `attaching_a_voice_room_under_a_voice_parent_evicts_receivers_who_lose_access` | `d9750d0` |
| revocation-lifecycle#3 | low | closed | The game is left together with the group. | `group_kick_removes_the_removed_socket_from_the_group_game_room` | `1f286d2` |
| revocation-lifecycle#7 | low | closed | Ban, timeout, kick, sign-out and closing guest access ask the LiveKit helper to remove the person. Tried with a stand-in, never with a real LiveKit; experimental and off by default. | `a_channel_ban_covers_the_room_and_its_breakouts` `a_voice_kick_asks_for_that_one_room_only` | `5d1896b` `4b9f5f4` |
| revocation-lifecycle#8 | low | closed | A timeout closes every voice room of the community. | `a_timed_out_member_is_refused_by_a_voice_room_and_hears_nothing` | `0264cef` |
| role-ladder#4 | low | closed | Lifting needs a higher rank than the person's own. | `voice_lifts_refuse_equal_or_higher_rank_and_restrictions_placed_by_others` | `9a238d8` |
| role-ladder#6 | low | closed | Only the owner makes an admin, with the password asked again (owner, answer 11). | `making_an_admin_needs_a_recent_owner_step_up` | `f85e8ff` |
| server-center-1#3 | low | closed | A report about oneself is not shown and cannot be closed (owner, answer 18). | `a_reported_staff_member_cannot_open_the_report_about_them` | `b11b269` |
| server-center-1#4 | low | the rule | Owner, answer 17: moderators go on seeing every report. The question named messages from admin-only rooms. |  |  |
| sio-calls#2 | low | closed | Guests ring nobody (owner, answer 3). A member may ring a member; that alone opens no connection. | `a_guest_rings_nobody_but_may_join_a_running_group_call` | `73cd684` `fc67fb2` |
| sio-channel-ops#1 | low | closed | Linking and unlinking voice rooms is for admins. | `moderator_reorder_cannot_change_voice_parent_links_but_still_organizes_categories` | `fd32a86` |
| sio-dm-moderation-badges#1 | low | closed | It asks for the right to write, and deletes only one's own side. | `timed_out_dm_participant_cannot_delete_the_dm` | `0ecee62` |
| sio-game#1 | low | closed | As revocation-lifecycle#3, for a room. | `channel_eviction_removes_the_evicted_socket_from_the_channel_game_room` | `7fd5a10` |
| sio-game#2 | low | closed | Game moves ask for timeout and rules. Giving up stays allowed. | `timed_out_member_cannot_create_claim_move_or_pass_in_the_channel_game` `unacknowledged_rules_block_game_create_and_claim` | `659a456` |
| sio-media-reactions-signaling-2#1 | low | closed | Only the people of that call hear it. | `recorder_disconnect_tells_only_the_call_audience_and_own_devices` | `4a62ae7` |
| sio-media-reactions-signaling-2#3 | low | closed | Each person chooses who may offer files, accepted friends at first (owner, answer 25). Answers count only for an offer that was made. | `direct_file_offers_follow_the_choice_of_the_person_they_are_for` | `6d174d8` |
| sio-messages#2 | low | closed | Deleting needs a higher rank than the author's. | `peer_sites_unchanged_when_off_missing_or_corrupt` | `44079512` |
| sio-presence-inline#1 | low | closed | As broadcast-leaks#4, for the first list. | `invisible_account_is_absent_from_other_rosters_but_sees_itself` | `e10318d` |
| sio-wiring-handlers-1#2 | low | closed | Only the owner lifts a ban on an admin. | `unbanning_an_administrator_is_for_the_owner` | `6ee22b36` |
| unauthenticated#6 | low | closed | Guest access is off until it is switched on (owner, answer 1). | `guest_login_is_refused_until_the_owner_turns_guest_access_on` | `2601bda` |
| unauthenticated#7 | low | the rule | Owner, answer 40: readable before sign-in and labelled so; a switch hides it. | `visitors_read_the_desk_until_it_is_switched_off_and_people_signed_in_always_do` | `2ccf710` |
| workspace-present-conversion-notes#1 | low | closed | It asks for the right to write. | `timed_out_member_cannot_write_conversation_notes_but_can_read` | `c5d99dc` |
| workspace-present-conversion-notes#2 | low | closed | The room is asked before the owner of the presentation. | `presentation_owner_banned_from_channel_cannot_read_new_questions` | `89240d9` |
| checkpoint-jobs#1 | info | never true | The first sweep missed a test that was there. The backup commands ask for the secret first, and answer 403 without it and from outside. | `operator_door_refusals_say_what_happened` `main_router_refuses_operator_paths_even_for_a_console_caller` |  |
| dm-privacy#6 | info | closed | The list gives private chats as a number only (owner, answer 29). | `bot_channel_list_counts_private_chats_without_naming_them` | `3f0a147` |
| dm-privacy#9 | info | closed | The reset stays the way back in; it is written down and the member is told (owner, answer 10). Whoever resets could still sign in as them. | `staff_reset_is_recorded_and_announced_until_the_member_sets_a_password` | `269aa26` |
| field#1 | info | **repaired** | Somebody who is no admin any more sees no positions. They may still end the session. Off by default. | `a_demoted_leader_no_longer_sees_where_people_are` | `ba8468ce` |
| gap-archive-export-restore-content#4 | info | closed | The backup of a stopped server, unpacked only for looking, holds no sign-in key (owner, answer 43). A live backup keeps it, on purpose (answer 42). The copy to a second server, which this was about first, was taken out on 30 December 2026. | `inactive_restore_holds_no_signing_key` | `2caa109` `df84325f3` |
| gap-consensus-recovery-transport#3 | info | taken out | The part of Wabi this was about, the copy to a second server, was taken out on 30 December 2026. |  | `df84325f3` |
| gap-socketio-outside-rate-limit#3 | info | the rule | Blocked addresses are read from a file at the start, so no connection is open yet when a block begins. Nothing in the app writes one. |  |  |
| gap-tauri-ipc-boundary#4 | info | the rule | Inside its own window the app is one program. What keeps foreign script out is the content policy, now held by a test. | `test_no_foreign_script` | `ba8468ce` |
| nodes#3 | info | the rule | Owner, 9 December: setting up helper machines stays with the owner and admins. A code of a banned or former admin lets nobody in. | `a_pairing_code_is_worth_what_its_maker_is_worth_now` | `408e7ee` |
| policy-bypass#4 | info | closed | Only moderators and above write in Announcement rooms (owner, answer 14). | `a_member_cannot_post_edit_or_start_threads_in_an_announcement_channel` `only_staff_add_or_change_content_in_an_announcement_channel_by_rest` | `2d6d247` `1736cd5` |
| public-invites-addons#3 | info | closed | Signed-in people only (owner, answer 39). | `addon_inventory_is_read_only_with_an_account_credential` | `9f574d5` |
| rest-socket-parity#9 | info | closed | A muted person sends nothing, on both relays (owner, answer 20). | `live_relay_enforces_durable_mute_deafen_and_corrupt_policy_then_recovers` | `0b8f9bc` |
| server-center-2#2 | info | closed | The list shows a room only to people who can open it or pick its role themselves (owner, answer 41). | `welcome_lists_a_role_room_only_to_people_who_can_open_it_or_pick_its_role` | `4e3067a` |
| sio-whiteboard#2 | info | the rule | "Desktop only" is a hint for the app, not a lock; now said in docs/SECURITY-MODEL.md. Whoever pretends gains nothing they did not have. |  |  |
| GET /api/blobs/{hash} | - | closed | Signed-in people and paired helper machines only (owner, answer 38). Any signed-in account that knows the fingerprint still gets the file; said in the plan. | `blob_bytes_and_meta_refuse_a_caller_with_no_credential` | `bf11fda` |
| GET /api/blobs/{hash}/meta | - | closed | As the download. | `blob_bytes_and_meta_refuse_a_caller_with_no_credential` | `bf11fda` |
| GET /api/lan/discover | - | closed | Registered members only (owner, answer 8). | `lan_helper_list_and_route_are_for_registered_members_only` | `c977ad1` |
| socket:p2p-offer | - | closed | The person offered to chooses who may (owner, answer 25). | `direct_file_offers_follow_the_choice_of_the_person_they_are_for` | `6d174d8` |
| socket:p2p-answer | - | closed | Passed on only between the two people of an offer that was made. | `direct_file_offers_follow_the_choice_of_the_person_they_are_for` | `6d174d8` |
| socket:p2p-ice-candidate | - | closed | As the answer. | `direct_file_offers_follow_the_choice_of_the_person_they_are_for` | `6d174d8` |
| whole-branch-review:reports-of-admin-rooms | medium | the rule | Owner, answer 17: moderators go on seeing every report. The question named messages from admin-only rooms, so the two were decided together. |  |  |
| whole-branch-review:word-filter-in-private-chats | low | **waits for the owner** | Off until the owner switches word filters on for private chats. Staff can lift what a filter did there. Question: Should a word filter in a private chat only stop the message, and never shut somebody out of their own chat? Recommended: Yes. |  |  |
| whole-branch-review:who-receives-donations | low | **waits for the owner** | Any admin can today, which is not the careful side. It was left, because the change would take something away from admins. It matters only where payments or services are switched on. Question: Should only the owner change who receives donations, and give services to accounts? Recommended: Yes for donations; services stay with admins. |  |  |
| whole-branch-review:albums-of-private-chats-counted | low | **repaired** | An album of a private chat answers an outsider like one that is not there. | `an_album_of_a_private_chat_answers_outsiders_like_a_missing_one` | `ba8468ce` |
| whole-branch-review:payer-banned | - | the rule | Meant so: whoever is banned pays for nobody, and their shares end (docs/plans/2026-12-22-ai-guardrails.md). The owner can take the mark off. |  |  |
| whole-branch-review:stored-call-list | - | **repaired** | It was so: somebody banned from the room was shown as present and kept a place. They count as gone now, in the live list too. | `the_live_call_list_shows_nobody_who_was_put_out_either` `the_stored_call_list_shows_nobody_who_was_put_out` | `ba8468ce` `eaf39003` |
| whole-branch-review:crash-while-a-hidden-room-is-made | low | the rule | Known and said in docs/SECURITY-MODEL.md: after a crash in that moment, look at the new room. Read, not tried. |  |  |
<!-- table:end -->

## The small leftovers

The 62 findings labelled "backlog" and "test-gap" were closed by another chat, on `claude/small-leftovers`. Their table is
on a page of its own: [the small leftovers](2026-12-24-small-leftovers.md). It can also be put in the marked place here.

<!-- small-leftovers: table goes here -->

## Tests

Run on this branch together with the audit branch, in a sandbox, on 23 December 2026:

- **Server:** 3,863 tests passed, Lore's among them; 14 could not pass here. Eleven of them need the built web page, which a sandbox without the
  `xlsx` package cannot make; one needs IPv6; two need a user that is not root. GitHub's checks have all of these.
  One more failed at first: it opens some 50 connections of one account in a second, and the new limit let the last ones wait a moment. The test's
  helper counted packets and gave up too early; it has a time limit of 10 seconds now. What the test asks is unchanged.
- **App:** 4,632 tests passed. One test file cannot load without `xlsx`, and the type check has four complaints for the same reason.
- **Scripts:** 735 run, none failed, 160 skipped here.
- Not run: the browser checks, and nothing on a phone, on Windows or on macOS.
