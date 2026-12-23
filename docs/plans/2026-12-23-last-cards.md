# The last cards without a finished record

**23 December 2026, on the audit branch side (`claude/last-cards`).** Nothing here is in `main` or on a live server. Each card was read on the board and compared with the code point by point. "Finished" means that a test proves every acceptance point. Written and tested by an AI agent, not reviewed by anybody yet.

Rust tests are in `core/crates/wabi-server/tests`, web tests in `frontend/src/lib`, browser checks in `frontend/scripts`.

## The table

| Card | Finished | Proof (commit; test) | What a person still has to do |
|---|---|---|---|
| AI accounts can't clear decisions or take claimed cards · `769e6010` | **yes** | `b7e38411`, `53c397df`; `project_card_bot_guard_contract` (3 tests: by request, through the Assistant, closing a card) | – |
| A connected AI can send a private message to the person who connected it · `8ad8fbf0` | **no, one point and one look** | `92b075e5`, `f66c6aaa`, tests completed in `ca9a533c`; `ai_connections_contract`: the tests of the private chat, among them `only_its_person_sees_the_private_chat_also_after_a_restart` and `a_message_of_the_ai_wakes_its_person_once_for_a_burst`; no text in a notification: `payloads_never_carry_message_text_and_route_to_the_right_place` in `api/push.rs` | 1. **Decide:** the card asks for a switch, off by default. Built is: the Allow page says so before the press, and deleting the chat stops it. Is that enough? 2. On a phone with notifications on for private messages: let an AI write, see the notification arrive with the AI's name and no text |
| Channel reorder notice goes only to people who see the room · `a009e239` | **yes** | `72d7c60c`, `ba383c4a`; `room_news_contract`: `a_reorder_names_each_person_only_the_rooms_they_see`; `room_news_attacks_contract`: `a_reorder_does_not_move_a_room_out_of_a_parent_the_app_cannot_see`. A hidden parent is left out, not sent as null: null would have moved the room for everybody | – |
| DM and group media room closes after 5 empty minutes · `c08fc844` | **yes** | `d662ec6d`; `private_media_room_contract` (6), `a_room_closes_only_under_the_mark_it_was_seen_empty_with` in `media/mod.rs`. The restart is proven on the list of rooms, not by starting a whole server again | – |
| Bot keys cannot register an encryption device · `c3f84606` | **yes** | `337238b3`; `dm_encryption_contract`: `bot_key_cannot_register_an_encryption_device`; row in `ENCRYPTION_STATUS.md` | – |
| Forum hides vote buttons from guests · `091ddb37` | **yes** | `0e906c82`; `messagePermissions.test.ts`, and in a real browser as a guest: `first-sign-in-browser-smoke.mjs` (`9828bd78`). The buttons are gone, not grey. While the app does not know yet who is there, they are shown and disabled (the card wanted "no" there) | – |
| Only the requester or higher staff move an assistant run to another bot · `3e234ae5` | **yes** | `b7e38411`, `53c397df`; `project_assistant_contract`: `only_the_requester_or_higher_staff_moves_a_run_to_another_bot`; `staff_peer_classification_contract` | – |
| Role-reaction change notice goes only to room viewers · `40300111` | **yes** | `72d7c60c`; `room_news_contract`: `reaction_role_change_in_a_locked_room_reaches_only_its_viewers` | – |
| Web client refetches rooms on a bare access-change signal · `9bcb9c86` | **yes** | `1f397b85`; `channelAccessEvents.test.ts` (all seven cases, and that the handler asks it) | – |
| REPAIR (high): Video in calls restarts about 20 times a second and stays black · `f5791efc` | **no, needs two devices** | `0d238f3a`; `mediaStreamBinding.test.ts`, `callSessionTypes.test.ts`, `callShellLayout.test.ts`; measured with two browsers: 100 restarts in 5 seconds before, 0 after | A phone and a computer on different networks, a video call of a few minutes: both see moving pictures while talking, the sound does not stutter, camera off and on brings the picture back, a shared screen shows |
| REPAIR (low): Small screens that say nothing, or the wrong thing, when the server refuses · `71b840fa` | **yes** | Points 1 and 5 `3a9119f3`, `73cd6844`: `moderationCase.test.ts`. 2 `34909fad`: `guestAccount.test.ts`. 4 `803536e7`: `inviteLink.test.ts`. 6 `8c4ed350`: `voiceRemovedNotice.test.ts`. 7 `3d21119b`: `wikiHelpers.test.ts`. 3 was open and is built now, see below: `95bbcac9`, `9828bd78`: `room_details_contract`, `channelStore.voicePolicy.test.ts`, `presenceBans.test.ts`, `first-sign-in-browser-smoke.mjs` | – |
| REPAIR: 18 browser check scripts fail · `c2b7a1de` | **yes** | `963470e5` and before; on GitHub the job "Every other browser check" passed at `9f43ef5f` (run 51371190090, 23 December): 67 of 67 scripts | – |
| REPAIR: Repeated wrong passwords are slowed down · `6d0f2f7e` | **yes** | `108947ca`, `5b5102e5`, `23dbe314`; `password_guessing_contract`; web: `passwordWait.test.ts`; terminal: test in `wabi-tui/src/api.rs`; the desktop app, open until now: the real Linux app shows "Wait 30 seconds" (`21e636ec`, `scripts/desktop-panel-windows-smoke.mjs`) | – |
| Moderation inbox: own-report view shows reason and status only · `a4de03f1` | **yes** | `5d02800e`; `ownReportCase.test.ts`; `staff-notices-browser-smoke.mjs` at phone width in three languages. The server goes further and leaves such a report out of the list: `861a1720`, `a_reported_staff_member_cannot_open_the_report_about_them` | – |
| Test pin: one-step wiki restore after an AI overwrite · `3c97cf9a` | **yes** | `b7e38411`; `wiki_restore_contract`; the button in a real browser: `ai-guardrails-browser-smoke.mjs` | – |
| Test pin: restored live checkpoint never serves without a new sign-in key · `9204341d` | **yes** | `337238b3`; `restore_sign_out_contract`: `a_restored_live_checkpoint_never_serves_with_its_old_sign_in_key`; every file that knows the lock is listed in `scripts/tests/test_live_checkpoint_activation.py`, and a new one fails it | – |
| Design: server-wide agent members with channel permissions and @mention events · `7c3e9a12` | **no, one of five missing** | [Comparison](2026-12-23-agents-as-members.md): four points built and tested. An @mention does not reach the agent as an event | **Decide:** build the small way (the AI asks and waits), or leave it |
| standarized tests · `cb895f71` | **yes, as the agent read it** | The card has no text. Built: one command for every check, `node scripts/check.mjs` (`67436045`), [guide](../testing/RUN_THE_CHECKS.md); `test_check_command.py` | If something else was meant, say so on the card |
| Audit updater and decide quiet-update policy · `70810c46` | **no, waits for the decision** | [Study](2026-12-23-quiet-updates.md) | Answer its four questions |
| Implement approved quiet-update UX · `cf75f08d` | **no** | waits for the answer above | – |
| Prepare signed-APK release metadata and Obtainium guide · `d1387c92` | **no** | [Study and draft guide](2026-12-23-android-apk-obtainium.md). Trying the made-up releases needs Obtainium on a phone | Make the lasting Android key and keep two copies; then a signed release build, and the list in the page on a real phone |
| Evaluate F-Droid eligibility and reproducible-build path · `ae05863b` | **no, partly unknown** | [Study](2026-12-23-fdroid.md). F-Droid's pages could not be opened from the sandbox, and nobody has compared two builds | Say whether F-Droid is wanted, and where one sound and the profile pictures come from |

15 of 22 are finished.

## What was built here

- **Save in a panel that has a window of its own** (desktop app). The window hands the file to the main window, which opens the save window. The person still picks the place each time. Which window may call which command (`own_page.rs`) is unchanged, and the check tries that such a window is still refused. `detachedSave.test.ts`, `panelWindows.desktop.test.ts`, and the real Linux app.
- **The hint about a closed tunnel in Lore's connect window** stood below the three commands and in half the width on a phone. It now stands before them. `lore-connect-browser-smoke.mjs`.
- **The note about one paused AI** was three sentences in bold. It is one short line with the rest below. Looking at it showed something worse: a member's own AI can never take an Assistant request, because nobody has a key for it, and the page still promised that the request waits. The page now says so before anything is written. `member_ai_reach_contract`: `an_ai_without_a_program_is_marked_before_anybody_asks_it`, `paused-ai-note-browser-smoke.mjs`.
- **No refusals at sign-in.** The app asked for the rules of every voice room, joined or not, again with each change of the room list, and every member's app asked for the list of bans. Both room lists now say which voice rooms an account has joined (only its own membership); staff alone ask for the bans.
- **One command for every check.** `scripts/ci.sh` was used by nothing and had fallen behind; it starts the same command.

## Chosen by the agent, the owner can change it

- Save goes through the main window, which comes forward for it. The other way was not to offer the button there.
- The list of people on a card stays as the server allows it and says so: "Listed are the people who have opened this Project."
- "standarized tests" was read as one way to run every check. The first six checks are the default, the long ones on request.
- The points where cards and code differ (forum buttons gone instead of grey, a hidden parent left out instead of null, the own report left out of the list) were kept: each is stricter than, or as safe as, the card.

## Seen and left alone

- The normal update channel of the desktop app finds nothing, and no Android build installs over another ([updates](2026-12-23-quiet-updates.md)).
- An update of the desktop app does not look whether a call is running.
- The banner "All bots are paused" in the Assistant is still a paragraph in bold.
- Channel settings of a voice room that a member of staff has not joined show the usual values, not the saved ones; saving there is refused.

## What was run

- Server (`cargo test -p wabi-server`): 2397 passed, 3 failed. The three need IPv6 or a user that is not root, as in every such sandbox.
- Web app: 4555 passed; one file and four type errors, all because the `xlsx` package cannot be fetched there.
- `node scripts/check.mjs` for documents, helper programs, privacy and languages: passed.
- 11 browser checks around the changed code: all passed. The whole set of 72 was not run here; two of them are new (`first-sign-in`, `paused-ai-note`).
- The new tests for the notification and for an encrypted chat were tried against a server without that behaviour: both failed, as they should.
- The real Linux desktop app, with a made-up community: a save in a window of its own, cancelled and accepted, and the wait after wrong passwords.
- Not run: Lore and power-loss tests, WabiDB's own tests and the terminal client (nothing there was changed), Windows, macOS, phones.
