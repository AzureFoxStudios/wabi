# Conversation encryption: what "experimental" means, and what has been tested

Last checked against `main` on 2026-11-13. Written for people and for AI agents. Read this before changing, reviewing or describing encryption in direct messages and groups.

## The short version

Encryption for new direct messages and groups is **built, enforced by the server on every entry path found so far, and tested**. It is not a stub, a prototype or a first draft.

It is labelled **experimental** for three specific reasons, and only these:

1. **No outside professional has reviewed it.** Every review so far was done by the project itself (see "Reviews so far").
2. **The server hands out everyone's keys, and nothing lets a user check them yet.** An operator who sets out to read a conversation can add a device of their own. Key verification is decided and planned (ADR-0002, stage 1).
3. **In the browser, the server also delivers the app.** A dishonest server could deliver a changed app. The desktop app does not have this limit.

The label is about who has checked it and what an operator who cheats could do. It is not about whether the code is finished.

## For AI agents

- Do **not** treat the encryption code as unfinished, one-shot or untested because the word "experimental" appears. Do not rewrite it, "complete" it, or replace it with a design of your own.
- Do **not** remove or soften the label, and do not strengthen it. The words "secure", "end-to-end encrypted" (without "experimental"), "verified", "audited" and "the operator cannot read" stay out of code, UI and docs until ADR-0002 stage 3 has passed. AGENTS.md golden rule 13.
- Do **not** report the three reasons above as bugs you found. They are known and written down, and their fixes are planned in ADR-0002.
- **Do** report anything that contradicts the "What is enforced and tested" table below: a path that accepts readable text in an encrypted conversation, a way to downgrade, a place decrypted content leaves the device. That is a real finding.
- The design in use today (`wabi-e2ee-v1`) will be replaced by MLS (RFC 9420). That is a decision about the long term, not a verdict that today's code is broken. Until the replacement exists, today's code is the product and its tests must stay green.

## What it protects against today

| Who | Result |
|---|---|
| An operator running the honest server, reading the database, uploads or backups | Cannot read message text or file contents of an encrypted conversation. Can see who talks to whom, when, and message sizes. With small copies of photos (in `main` since 28 December 2026) also which files are photos of more than 150 KB, and how many bytes each copy has; the app says so ([details](SECURITY-MODEL.md#who-can-open-an-uploaded-file)). |
| Someone on the network, with TLS set up | Sees timing and sizes only. |
| An operator who changes the server to read a conversation | **Not protected.** They can add their own device (reason 2) or, in the browser, deliver a changed app (reason 3). |
| A removed member | Keeps what they already received. Gets no keys for later messages from an honest server. |

The full threat model is ADR-0002 §2.

**Conversations that are not encrypted** stand readable in the server's database, and the database is not encrypted on the disk (one SQLite file since January 2027). Whoever has the disk or a backup reads them. That is a different matter from the encryption described here, and the older versions were no better: their log was encrypted, but the key lay beside it, and a second file held the same messages readable.

## What is enforced and tested

The server refuses; it does not trust the client to behave. Each row names where the proof is.

| Property | Proof |
|---|---|
| Readable text is refused in an encrypted or pending conversation on every path found: chat over every transport, edits, notes, forum, wiki, albums, gallery, incidents, whiteboard, bots, and uploads that are not the opaque encrypted shape | `core/crates/wabi-server/tests/dm_encryption_contract.rs`: `plaintext_is_refused_on_message_note_forum_bot_and_edit_paths_of_an_encrypted_room`, `feature_surfaces_refuse_readable_text_in_encrypted_and_pending_conversations`, `raw_websocket_has_no_message_entry_path`, `forum_text_follows_the_plaintext_boundary_before_and_after_encryption` |
| A new conversation accepts nothing readable until encryption is on, or until each sender has chosen the server-readable fallback for themselves. One exception: a member's private chat with their own AI starts server-readable, because they agreed to that on the Allow page (`docs/features/AI_CONNECTIONS.md`) | `pending_room_refuses_plaintext_until_each_sender_consents_or_encryption_is_enabled`, `bots_post_in_a_new_room_only_after_every_human_member_chose_server_readable` |
| An encrypted conversation cannot be turned back to readable by an API call, a role, a membership change or a restart | `encrypted_room_cannot_be_downgraded_by_api_role_membership_or_restart` |
| The server holds only public device keys, and room keys wrapped for registered devices | `server_stores_only_public_device_keys_and_keys_wrapped_to_registered_devices` |
| A bot key cannot register an encryption device, so clients never wrap room keys for one it made (in `main` since 24 December 2026). Whoever runs the server can still add a device (reason 2 above) | `bot_key_cannot_register_an_encryption_device` |
| An AI account gets no room key (in `main` since 24 December 2026). A device it registered earlier stays stored but is not listed, not accepted as a recipient or a sender, and a key it was given before is not handed out again; the people's next message needs a new key. An AI account cannot turn encryption on, change its keys, add files or agree to albums | `a_stored_device_of_an_ai_account_gets_no_room_key`, `a_group_with_an_ai_account_is_encrypted_without_it` |
| Refused readable text leaves no trace in server data or logs | `refused_plaintext_and_client_plaintext_leave_no_trace_in_server_data_or_logs` |
| Removing or deleting a member forces a new room key they do not get | `removed_or_deleted_members_force_rekey_and_lose_access_to_new_wrapped_keys`, `room_key_changes_require_current_revision_registered_sender_next_epoch_and_every_member_device` |
| A device's identity cannot be silently replaced | `device_identities_cannot_be_silently_replaced_or_restored`, `revision_device_set_and_sender_checks_each_refuse_on_their_own` |
| Envelopes have the expected shape and nothing extra; attachments must be files the server itself issued; reactions are identifiers, not free text; staff cannot swap a member's ciphertext | `envelopes_must_have_the_client_shape_and_nothing_else`, `encrypted_messages_carry_only_server_issued_upload_references`, `reactions_are_emoji_identifiers_not_free_text`, `staff_cannot_replace_a_members_ciphertext_even_with_a_valid_envelope` |
| In the app, decrypted content stays on the device: no link previews, no remote media without a click, no audio, video or 3D from a URL, no automatic translation, no forwarding into other tools | `frontend/src/lib/privacy/contentEgress.test.ts`, `frontend/src/lib/e2ee.test.ts`, `frontend/src/lib/messageStore.e2ee-boundary.test.ts`, and a real-browser run that records every network request: `frontend/scripts/kept-content-browser-smoke.mjs` (CI workflow `kept-content-browser.yml`) |

All of the server tests run in CI on every pull request (`test` job). They use the real router and a real data directory, not mocks.

## Member choices that affect sending

Both are in Settings › Privacy & security (`frontend/src/lib/dm/dmSendPreferences.ts`, tested in `dmSendPreferences.test.ts`):

- **Update encryption keys automatically** (on by default), one choice for the device. See the key-verification row below.
- **Start new conversations server-readable** (off by default), one choice for each account on each server. It is never carried to another server or account. The member's standing form of the per-sender server-readable choice: in a new, encryption-pending conversation it is made for them as the conversation opens. Other members still choose for themselves, the server rule is unchanged, and a conversation with encryption on is never touched (no downgrade).

Each account's device keys can be listed, named and removed in the same place.

**Opening a conversation (2026-12-03).** The client opens a received message from what this device already holds: the sender's pinned device key and the cached room key for that epoch. Only when one of them is missing does it ask the server for the room status. That request is shared by every message opening at the same time, and asked again only for a device or key period it did not list. This is not a weaker check. When a pin exists, the server's copy of that device can only match it, because a change is refused. So the pinned key was the deciding key before as well.

The renderer never shows a message whose text is still an envelope: it shows skeleton lines until the message opens.

Older pages and the list of pinned messages (2026-12-23, in `main` since 24 December 2026) are opened the same way, on the device. A page is drawn once its messages are open, or after 1.5 seconds with those still closed as skeleton lines. What was opened is held in memory, never written on the device (`frontend/scripts/private-history-browser-smoke.mjs` reads the browser's storage to see that).

**Correcting a message (2026-12-30).** An edit is sealed again for everybody who is in the conversation now, and the server keeps only that new envelope. The client therefore seals the keys of the files, which message it answers and the kind of the message again beside the new words; before, they were lost with the old envelope. They come from what this device has opened, never from the server's fields beside the envelope. A device that cannot open a message refuses to edit it. A message from before the encryption has no envelope yet: its files stay as server-readable as they were, and the edit seals their addresses too, because the server shows no files beside an envelope. Somebody who joined later can read the corrected words, which message it answers and the file names, but not files that were sealed: their key belongs to the earlier key period (`frontend/src/lib/messageStoreEditKept.test.ts`).

**Writing without a connection (2026-12-30, changed 2027-01-01).** A message for a conversation that this device knows to be encrypted is sealed with the last key, for the devices the server listed last, and waits on the device as an envelope. Its words are not written down. With a connection the client asks the server first, as before, but for at most four seconds; then it goes by what it knows. Where it does not know a conversation to be encrypted, only the server's answer counts. A device that the server lists with exactly its own keys is not registered again before each message.

Words for a conversation that the device knows to be readable wait on it when that answer does not come within four seconds, or when there is no connection. They are stored there as they were typed, like a message that waits for any other room. They leave only after the server has said, over the connection that stands then, that the conversation is still readable; the client asks that once for each conversation and connection, not for each message. If it has been encrypted since, the words are sealed first. An edit that waited, and a message that goes to the server once more, follow the same rule (`frontend/src/lib/openWords.ts`, `openWords.test.ts`).

This decides nothing that the server does not check when the envelope arrives: the key period, the members, the exact set of devices and the sending device, each refused on its own (`revision_device_set_and_sender_checks_each_refuse_on_their_own` in `core/crates/wabi-server/tests/dm_encryption_contract.rs`). What was sealed for an outdated state is not delivered. Its envelope has reached the server by then, sealed for the devices of that earlier state. The same can happen to every message that is on its way while keys change.

**Refused for its encryption (2026-12-30).** Such a message is sealed anew by the client, once, without a question; in a group only while the same people are in it, otherwise its writer decides. The same goes for an edit. A message can also be on its way just when somebody turns encryption on. Then the server's refusal tells the device, and an older "not encrypted" on it no longer counts. When sealing fails, the message stays on the device with the reason (`frontend/src/lib/putRight.test.ts`, `messageEdits.test.ts`, `e2ee.test.ts`). No outside review.

**A server that no longer knows a conversation to be encrypted (2027-01-02).** It can lose that, or be put back to an earlier day. A device that knows the conversation to be encrypted sends nothing readable there, whatever the server answers. It treats the conversation like one whose keys need an update: devices it does not know need the same yes ("Update encryption keys automatically", or the button), and then encryption starts again with a new key. Where somebody has chosen server-readable messages there since, only a person starts it; the server looks at that once more, for a choice made in the same moment (`encryption_that_starts_by_itself_gives_way_to_a_server_readable_choice`). A remembered answer or a request that failed starts nothing. Older keys stay on the device, and what was sealed before opens with them. The last key that came for a device is opened and kept there before the next one takes its place, also when no message has needed it yet; that alone does not make the device that sent it a known one. A device that never knew the conversation to be encrypted goes by what the server says (first row of the known gaps).

The number of a key period is the time in seconds, or one more than the last number where that is higher, so that none comes twice after such a loss. Where the last number is a minute or more ahead of the device's clock, the next one is a random step of 1 to 65,536 further. The server takes any number above the last one up to 2^32 - 1, and from there on steps of at most 65,536, when the request names the number it follows; of two devices that follow the same key only the first gets through. Apps from before still count one on (`frontend/src/lib/e2eeStartsAgain.test.ts`, and `a_new_room_key_takes_any_higher_number_and_names_the_key_it_follows` in `dm_encryption_contract.rs`). No outside review.

Proof:
- `frontend/src/lib/e2eeHydration.test.ts` counts the requests. No requests when the keys are local; one per conversation otherwise; one more for a burst from a new device. A changed key still fails locally.
- `frontend/scripts/e2ee-dm-open-speed-smoke.mjs`: 40 messages, 300 ms simulated latency. Before: raw envelopes on screen, 43 status requests, 2.9 s. After: no envelope ever in the page, 3 requests, about 1.2 s.

## A group with an AI account in it

In `main` since 24 December 2026. That such a group can be encrypted at all was chosen by the agent, the owner can change it.

- The AI stays in the member list, gets no key, and can neither read encrypted messages nor post. It still sees what any member's app gets from the server: who wrote when, and the envelopes.
- The app never turns encryption on by itself there. It says what happens to the AI, and a person presses the button. The server turns it on only when the request names exactly the AI accounts that are there; an older app keeps waiting and shuts nobody out unasked. This is about turning it on: an AI that is added to a conversation that is encrypted already gets no key either, and nobody is asked again; the line that says so is there afterwards (older apps do not have it).
- What was server-readable before stays readable to the AI. If the account had a key from a time when it was a person's, it keeps what it had for that key period, until the next key.
- Albums stay closed in an encrypted or pending conversation while an AI account is in it, because albums are server-readable; the server also refuses the AI the albums that were there before it came. A link to a picture that the AI already has is a file link like any other.
- One person alone with an AI: nothing is encrypted. That chat waits for the person's own server-readable choice, as before.

Browser check: `frontend/scripts/ai-in-encrypted-group-browser-smoke.mjs`. No outside review.

## Known gaps, with their state

| Gap | State |
|---|---|
| If the registry file `e2ee_state.json` is lost or rolled back, readable sends reopen | Recorded on `main` by the test `known_gap_missing_registry_currently_readmits_plaintext`. Fix in review: PR 357 (a durable marker in WabiDB). Update this row when it merges. |
| Attachments in encrypted messages: the server used to drop its own list of the uploads (a naming mismatch between client and server) | Fixed 2026-12-22. The server now keeps, beside the envelope, only the address of each upload it issued for that conversation (test: `encrypted_messages_carry_only_server_issued_upload_references`). File names, sizes and keys stay inside the envelope. In a local two-account browser check the recipient saw a picture and a text file, before and after a server restart. This was not an independent review. |
| No key verification; new devices are accepted without telling the user | Decided: ADR-0002 stage 1. Not built. Until then the client updates a conversation's key for the devices the server lists without asking (Settings › Privacy & security, "Update encryption keys automatically", on by default; off restores the "Trust devices and update keys" pause). The pause was a click, not a check: there is nothing yet to check a device against. Stage 1 replaces this with a real key-change warning. |
| A new device cannot read old messages; losing every device loses history | By design for now. Decided: ADR-0002 §9, answers 3 and 5. |
| One room key covers all messages until the next key change (no forward secrecy inside a key period) | Addressed by the move to MLS, ADR-0002 stage 2. |
| No post-quantum key exchange: someone who records traffic or keeps wrapped room keys could open them with a future quantum computer. P-256 is as exposed to that as RSA is. Wabi uses no RSA | Decided 2026-12-03: a hybrid ML-KEM ciphersuite is a requirement of stage 2 (ADR-0002 §10, answer 10; background in [the 2026-12-01 research](research/2026-12-01-encryption-baseline-rsa-signal-matrix.md)). The direct DM for server outages already adds ML-KEM-768 when both browsers support it. |
| Retention and deletion rules for ciphertext, keys and attachments are not defined | Open. Required before stage 3. What is built so far, in `main` since 24 December 2026: the files of a deleted message stop opening, and with an owner's rule that is off at first the scrambled copy is erased from the server's disk too ([what that covers](SECURITY-MODEL.md#erasing-the-files-of-a-deleted-message)). It says nothing about keys, ciphertext of messages, backups or people's devices. |
| The terminal client cannot read or send encrypted messages | Open. Arrives with the shared MLS library, stage 2. |
| A payment request made from a private conversation is not a message: amount, payee reference and note reach the server readable, and its admins can list them. It does not name the conversation | As designed for payments. The payment form says so when it is opened from a private chat or a group (`payment_sheet.operator_reads`). |

## Reviews so far

Honest description: these were done by the project, using separate AI reviewer sessions that did not write the code and were told to break it. None is a professional human review.

| Change | Review |
|---|---|
| PR 354, server boundary | Two rounds. The first round found that wiki, albums, gallery, incidents, whiteboard and uploads still accepted readable text; fixed and re-checked with a mutation run (remove the check, confirm a test fails). |
| PR 355, client keeps decrypted content on the device | Four rounds. Found five ways around the media gate, then a URL mismatch and a same-origin playlist case; all fixed. A 273-payload probe and the browser run were repeated on the final version. |
| PR 357, durable marker | Two rounds so far. A 63-case matrix of marker state against registry state found no readable send admitted where it should be refused; 33 mutations, 27 caught by tests; the rest are being given tests before merge. |

A mutation run means: delete or flip one security check, run the tests, and confirm at least one fails. A check that can be deleted with every test still green is treated as untested.

## What lifts the label

A person's word that "it works" is not enough, whoever they work for. What counts is a written review with these parts:

1. **A named reviewer or firm** whose work is reviewing cryptographic protocols and their implementations.
2. **A stated scope and commit**: the MLS integration, key verification, the server's role in ordering and delivering, how the client stores keys, and the eight points in `docs/PRIVACY_STANCE.md`.
3. **A findings list** with severities, and the project's fixes checked by the reviewer.
4. **The report published** in this repository.

After that, and only for the desktop and terminal apps, the wording in ADR-0002 stage 3 may be used. The browser caveat (reason 3) stays permanently.

The owner has decided to plan for such a review (ADR-0002 §9, answer 9). Until then the label stays, and this page is the record that the code behind it has been built and tested with care.

## Where things are

- Server rules: `core/crates/wabi-server/src/api/e2ee.rs`
- Server tests: `core/crates/wabi-server/tests/dm_encryption_contract.rs`
- Client crypto and envelope: `frontend/src/lib/e2ee.ts`, `frontend/src/lib/e2eeEnvelope.ts`, `frontend/src/lib/dm/dmE2eeState.ts`
- Client rules for decrypted content: `frontend/src/lib/privacy/`
- What users are told: `docs/PRIVACY_STANCE.md`
- Direction and decisions: `docs/architecture/ADR-0002-dm-encryption-direction.md`
- Comparison with Signal and Matrix, and the 2026 RSA news: `docs/research/2026-12-01-encryption-baseline-rsa-signal-matrix.md`
- Direct DM while the server is down (signed codes, ML-KEM layer): `frontend/src/lib/directDm/`, `docs/plans/2026-12-01-direct-dm-when-server-down.md`
