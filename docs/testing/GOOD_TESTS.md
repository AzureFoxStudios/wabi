# Good tests

Each of these tests caught a real mistake in the 30 days before 27 December 2026, in CI or on a
developer's machine before the change was pushed. In the code, a comment that starts with
`GOOD TEST` says so. `git grep "GOOD TEST"` lists them.

When one of them fails, look for the mistake in the product first. If you change one, make sure that
it still fails on the mistake it caught.

| Test | What it caught | Fixed in |
|---|---|---|
| `frontend/scripts/first-visit-browser-smoke.mjs` | After one lost script file the sign-in page never finished and the app did not open. | 6f653396e |
| `frontend/scripts/floating-panels-browser-smoke.mjs` | The row of a message just sent was rebuilt when the server confirmed it, so a click on its buttons was lost. | 3b0a7a757 |
| `frontend/scripts/kept-content-browser-smoke.mjs` | An `<image>` tag in a message no longer counted as a picture, although browsers show it as one. | 8c9e68cab |
| `frontend/scripts/member-timeouts-browser-smoke.mjs` | After a cancelled join, the next click on a voice room asked nobody and gave no reason. | cd8e80fdc |
| `frontend/scripts/older-messages-browser-smoke.mjs` | On a phone, a jump to a pinned message could land in the room that was leaving. | b14154904 |
| `frontend/scripts/planner-workspace-browser-smoke.mjs` | The close button of the event editor lost its name for screen readers. | 0ccc47f81 |
| `frontend/scripts/workspace-browser-smoke.mjs` | Pages in Admin ran up to 135px off the right edge of a 320px phone. | 9210e5390 |
| `frontend/scripts/embedded-polish-smoke.mjs` | Pages in Admin ran up to 135px off the right edge of a 320px phone, in the embedded build. | 9210e5390 |
| `frontend/scripts/public-route-boot-smoke.mjs` | Buttons and links on the public pages were smaller than a finger, twice. | f63d2afd5 and e9377a8bc |
| `frontend/src/lib/wikiStore.refresh.test.ts`: `whoever wrote a page is found by name, also while they are away` | Wiki history said "User #19" for everyone who was away, so for every bot. | f46ac9986 |
| `core/crates/wabi-server/tests/lore_many_uploads_contract.rs`: `uploads_that_wait_do_not_fill_the_disk_and_none_is_lost` | An upload that waited behind a live backup was refused with 408. | 941ecb092 |
| `core/crates/wabi-server/tests/request_time_limit_contract.rs`: `a_file_that_stops_or_only_trickles_does_not_stay` | An upload that ran out of time was sometimes answered 400 instead of 408. | e803f56ed |
| `core/crates/wabi-server/tests/member_ai_attacks_contract.rs`: `staff_do_not_reach_the_ai_of_an_equal_by_any_socket_event_or_role_route` | An admin could mute another admin's AI in voice, against the owner's rule. | 1bb16734f |
| `core/crates/wabidb/src/projections/messages.rs`: `a_file_is_in_use_while_another_live_message_names_it` | A message that names extra-b.png counted as still using b.png. | 3cf351e12 |
| `frontend/src/lib/i18n/door.test.ts` | The sign-in page showed raw keys, because some words did not come with the first page. | 6ac63b7a4 |
| `core/crates/wabi-server/tests/tailcat_owner_filter_contract.rs`: `failed_owner_check_is_retried` | Private access started its listener twice when it was switched on. | 6161d48aa |
| `core/crates/wabi-server/tests/bad_moments_contract.rs`: `every_damaged_file_is_named_to_the_owner_and_admins_without_its_content` | After a merge, the owner was not told about a damaged owner_handover.json. | 65f383cdb |
| `scripts/tests/test_ci_workflow_jobs.py`: `test_features_full_job_compiles_lore_and_full_feature_set` | No job ran a new Lore test file. | a583f348d |
| `core/crates/wabi-server/tests/wabi_sync_contract.rs`: `no_test_writes_a_program_with_fs_write` | A new test wrote a program in the way that fails by chance with "Text file busy". | 2a44d955b |
| `helpers/wabi-project/tests/contracts.py`: `test_89_the_instructions_ask_politely_give_reasons_and_keep_the_rule_about_content_plain` | The guide for an AI had grown over its limit of 1,800 characters. | fb7247ee1 |
| `scripts/tests/test_ai_space_docs.py`: `test_no_doc_claims_too_much` | A security document said two opposite things about private rooms. | 28a346489 |
| `core/crates/wabi-server/tests/bots_paused_contract.rs`: `bot_keys_become_accounts_in_one_place` | A second place checked bot keys, so a paused bot could act through it. | fda12795d |
| `frontend/src/lib/detachedAccount.test.ts` | After a change of account, an open window took over the next account's sign-in. | b9e3d2b61 |
| `frontend/src/lib/theme/initTheme.test.ts`: `a chosen theme applies at once while another component watches currentTheme` | After a rewrite of the themes, a chosen theme no longer showed at once. | e9377a8bc |
| `frontend/src/lib/fileLinks/mediaSinks.guard.test.ts`: `no file of the server is shown or loaded without its link` | Two views of a call showed pictures from the server without a signed link. | 26f3a54bc |
| `core/crates/wabi-server/src/api/ai_tools.rs`: `the_bundled_texts_are_the_helpers_own` | The helper kept an old copy of the texts for an AI. | before it reached `main` |
| `scripts/tests/wabi-project-mcp.test.mjs`: `whole server: the tools are the ten with a roomId, and eight for rooms, chat and threads`, `while bots are paused both connections say so instead of blaming the key` | The project connector kept an old copy of the texts for an AI. | before it reached `main` |
| `frontend/src/lib/moderationCase.test.ts`: `the state label sets its own text colour; a shared .status rule once made it unreadable` | A new style gave the state of a report the warning colour again. | before it reached `main` |
| `frontend/src/lib/componentEvents.test.ts` | A picture in an album's list did not open and the small map's search found nothing: both waited for an event that was never sent. | 668fa6c84 |
| `core/crates/wabi-server/tests/settings_files_contract.rs` | A new server that was stopped during its first upload did not start again. | 87e5e7d5d |
| `core/crates/wabi-server/src/recovery_publication_jobs/genuine_restart_tests.rs`: `full_router_automatically_reconciles_original_genuine_capture_intent` | The clean-up task of a starting server could use live connections before they were set up, and died. It fails about 1 in 400 times until that is repaired. | open on 27 December 2026 |

About half of them start the real server, or the real app in a browser, and check what a person gets.

## Tests we do not keep

In December 2026 more than a thousand tests were deleted, because nothing would notice that they are
gone. Please do not write these kinds again:

- **A test that cannot fail.** One was called "live message never written to disk" and sent no message.
- **A test of a library.** Turning a record into JSON and back tests serde. For a stored record, add
  golden bytes to `core/crates/wabidb/src/tests/golden_records.rs` instead.
- **A copy** of a constant, of a type or of another test.
- **A test that a removed feature is still gone.**
- **A test that looks for a line of our own source or documents.** In those 30 days such tests failed 12
  times because of a change we wanted and once because of a mistake. Test what the code does.

Searching the source is fine for one rule that holds in every file and that nothing else would check.
Example: no picture from the server is shown without a signed link.

A test that fails by chance gets repaired: it waits for the thing it checks, not for a number of seconds.
