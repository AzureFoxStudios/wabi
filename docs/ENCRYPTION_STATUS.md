# Conversation encryption: what "experimental" means, and what has been tested

Last checked against `main` on 2026-11-13, the part about calls written on 2027-01-02. Written for people and for AI agents. Read this before changing, reviewing or describing encryption in direct messages, groups and calls.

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

## Calls

Since January 2027 a call between two people is encrypted from device to device, over the server and straight from browser to browser, whatever their chat is set to; the call of a group and a voice room are too, as long as every device in them can encrypt. They say so with the words of the chats, **Experimental encryption**, for the same three reasons as above. How it works: [How a call is locked](architecture/CALL_LOCK.md).

Calls over LiveKit are not encrypted from device to device yet. They are server-readable, like a channel, and say so.

What holds in a call of two, and where the proof is. `Lock` stands for `frontend/src/lib/callLock/callLock.test.ts`, `Browser` for `frontend/scripts/call-lock-browser-smoke.mjs`: two real browsers, with a check between them and the server that reads, loses and changes their messages.

| Property | Proof |
|---|---|
| No sound, no picture and nothing about them goes over the server in the open | Lock: `is locked from the first word, and only the two can read it`. Browser: `over the server: both hear and see each other, …` |
| Once the other side has shown that it can encrypt, nothing opens the call again | Lock: `cannot open a call that was locked, with no message in the open and no story about an older app` |
| With an older app, or a device that can keep no key, the call says "Server-readable" and why before the first open piece goes out | Lock: `an app that is known to be older: the sign first, then in the open, as it always was`, `a device without a key says so, and the other one knows the reason`. Browser: `a browser that keeps no keys: …` |
| Where calls with somebody were encrypted on this device before, an open one asks first, and nothing goes out until the person says so | Lock: `where calls were locked before, nothing goes out until the person says so`. Browser: `an app that says nothing of a lock, …` |
| What was changed, repeated or swapped on the way is not heard or seen | Lock: `cannot change a piece, or say that it is another one`, `cannot play something twice, and not to the one who said it`, `cannot play it twice by handing over the key once more`. Browser: `what was changed on the way …` |
| Keys of somebody else don't count, and a known device with other keys ends the call | Lock: `cannot put its own keys in between`, `cannot hand over a key of its own in the name of the other one`, `a device that was known with other keys ends the call as well`. Browser: `keys of somebody else: …` |
| A direct connection whose fingerprint was changed is not used, and the call ends | Lock: `a fingerprint that somebody has changed ends the call; so does an answer that is no answer`. Browser: `directly, with the end of a connection that is not theirs: …` |
| A key that doesn't come never opens the call. It says so and offers to try again | Lock: `the call says so when the key does not come, and goes on trying`. Browser: `keys that do not come: …` |
| A connection that nobody signed for counts only in a call that says it is open, and that call stays open until its end | Lock: `what waits for the person is let in by their yes to this very device, and by nothing else`, `a call with a connection that nobody signed for stays open until its end, and says so` |
| Voice, camera and screen of a call go to the person in it and to nobody else | `frontend/src/lib/callLocks.test.ts`: `a shared screen goes to the person in the call, and only their answer connects it`. `frontend/src/lib/callVoiceRoom.test.ts`: `somebody whose voice goes to every room: to those they hear` |
| That one of them records goes through the encryption as well. Over the server it stands in every piece, so leaving it out means leaving out all of them | Lock: `that one of them records goes along with everything, and stands in the open nowhere`, `it says who records as well, and a browser may write its description down in its own way` |
| A call learns from the chats which devices there are, and the chats learn nothing from a call | `frontend/src/lib/e2ee.test.ts`: `a call learns from the chats which devices there are, and the chats learn nothing from a call` |
| What exactly is signed and locked: the call, the person, the device and what it is for, word for word | `frontend/src/lib/callLock/protocol.test.ts` |
| Keys live as long as the call, and each call has new ones | Lock: `a key from another call, or for another device, opens nothing` |

The call of a group is made of the same pieces, signatures and words. What it adds, where `Group` stands for `frontend/src/lib/callLock/groupLock.test.ts`, `App` for `frontend/src/lib/callLocksGroup.test.ts` and `Server` for `core/crates/wabi-server/tests/fresh_review_contract.rs`:

| Property | Proof |
|---|---|
| Only the devices that stand in the call can read it, and every one of them stands in it: nobody is handed a key before the others see that they are there | Group: `is locked from the first word, and only those in it can read it`, `somebody with two devices: both hear the call, and everybody is told`. App: `whoever can hear it stands in the call, also when the server keeps quiet about them` |
| Who comes later can't read what came before | Group: `who comes later hears nothing of before, also when the server hands it over` |
| Who has left can't read what comes after. Whoever hangs up or is taken out of the group: at once. Whose line is gone: after 5 seconds | Group: `who has hung up cannot open what is said from then on, whatever the server hands them`, `a line that stays away: until then what is said may be read there, and from then on not`, `cannot go back to a key that somebody has who left` |
| A call in which everybody can encrypt doesn't open for an app that can't. The app isn't let in, and says why | Server: `an_app_that_cannot_lock_a_group_call_stays_out_of_a_locked_one`. App: `a device that can keep no key is not let in, and reads why` |
| Once it is encrypted it never opens again | Group: `cannot open a call in which somebody can lock it`, `some time after the last of them has left it locks itself, and never opens again` |
| With somebody in it who can't encrypt it is open, and says "Server-readable" and because of whom before the first open piece goes out | Group: `no open piece goes out before the sign says so`, `the call is open and says because of whom, for everybody who comes later too`. App: `somebody with an older app is in it: it is open, it says so first, and because of whom` |
| Where calls of this group were encrypted on this device before, an open one asks first | Group: `where this group was locked before, nothing goes out until the person says so`. App: `where calls of this group were locked before, it asks, and until then nothing goes out` |
| What was changed, repeated or said in another name is not heard or seen | Group: `cannot change a piece, play it twice, or say that somebody else has sent it`, `cannot put a device into the call whose word about itself is not its own`, `cannot hand over a key in somebody's name, and one device that is broken keeps nobody from theirs` |
| A known device with other keys gets none, and the call goes on without it | Group: `a device that was known with other keys is left out, and the call goes on without it` |
| A key that doesn't come never opens the call. It says whose, and the others go on | Group: `the call says whose, goes on trying, and the others hear each other` |
| From browser to browser each offer and answer is signed for the one person it goes to | Group: `is signed for the one it goes to, and for nobody else`. App: `each side signs for its end, for this one and in this call; one that was changed on the way is not used, and the call goes on` |
| That somebody records goes through the encryption as well | Group: `that somebody records comes through the lock, and ends with the last of their devices that does`. App: `is said under the lock, both ways, and the server cannot take it back` |

A voice room is made of the same pieces once more. Only there does a call open again: in a room people want to hear each other first of all. `Room` stands for `frontend/src/lib/callLock/roomLock.test.ts` and `App` for `frontend/src/lib/callLocksRoom.test.ts`:

| Property | Proof |
|---|---|
| Who speaks is heard by the devices in the room and by nobody else, and whoever can hear stands in the list, also who only listens | Room: `only who says something hands out a key, to everybody in the room and before the first word`. App: `whoever can hear it stands in its list, also when the server leaves them out` |
| Who comes later can't read what came before | Room: `who comes later hears from then on and how the sound began, and nothing of before, whatever the server hands them` |
| Who has left can't read what comes after, from the next key on. That one goes round after 10 seconds, and counts when everybody has it, after 45 more at the latest | Room: `people leave: one new key for all of them together, and nobody stops for it`, `who is silent makes the new key with the next word, and the one who left cannot read that one`, `a device that can be told nothing holds nobody up` |
| With somebody in it who can't encrypt the room is open, and says "Server-readable" and because of whom before the first open piece goes out | Room: `first the sign says so, then it is open; and a while after they have left it is locked again`. App: `somebody with an older app comes while this one speaks: the sign changes, and then the first open piece goes out` |
| It is encrypted again 10 seconds after the last of them has left, or at once when somebody new comes who can | Room: the same one, and `they have left, and somebody new comes who can: then it is locked at once, for everybody` |
| A card that isn't theirs gets nobody a key | Room: `the server hands over a card that is not theirs: they get no key, and the one who speaks reads that something is missing` |
| Somebody who was forgotten can't be played once more | Room: `who has left long ago is forgotten, and nothing of theirs can be played once more` |
| A shared screen from browser to browser is signed for the one it goes to | Room: `a direct connection: the cards of theirs are asked for first, and only a device in the room is let in`. App: `only an answer that is signed for it connects it, and the same the other way` |
| That somebody records goes through the encryption as well, also from who is silent | Room: `who records says so to everybody, also who is silent and to who comes later` |

What it does not do:

- **An operator who changes the server is not kept out** (reasons 2 and 3). In a call the other app says by itself which device it is. A device that was never seen counts by itself, unless the person switched "Update encryption keys automatically" off; then the call asks, but there is nothing yet to check the device against.
- **The server still sees** who calls whom, when and for how long, that somebody records, whether a piece is voice, camera or screen, and how large it is. A voice makes larger pieces for some sounds than for others, so somebody who keeps all the sizes could guess at some of what was said.
- **The server can say that the other app is older.** Then the call is open and says so, or asks first where calls were encrypted before. In the call of a group it can do that only at the beginning, or to somebody who is just coming in. It can also hold pieces back or end a call. In a call straight from browser to browser it can hold back the word that somebody records, because that one passes the server.
- **In a group or a room the server says who is there.** It can put a device of its own in under somebody's name. That one then stands in the list for everybody to see, as that person or as their second device; nothing tells it from a real one. It can also keep quiet about somebody having left, and then the keys stay as they are.
- **A voice room opens for an older app, and the server says who has one.** So a server that cheats can open a room at any time. Then it says "Server-readable" and names somebody, but nobody is asked.
- **Who leaves a voice room** could still read for 10 seconds and until the next key has gone round, if the server kept sending to them.
- **Everybody in the call of a group or in a room has the keys of everybody else**, to be able to hear them. So one of them could, together with the server, send something in another one's name. The standard for encrypted calls leaves that open as well ([RFC 9605, 7.2](https://www.rfc-editor.org/rfc/rfc9605#section-7.2)).
- **Guests** have a key as long as they are signed in. Their device doesn't remember earlier calls, so an open one doesn't ask.
- **No protection against a future quantum computer**, as in the chats.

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
- Calls: `frontend/src/lib/callLock/`, `frontend/src/lib/callLocks.ts`, [how it works](architecture/CALL_LOCK.md)
- Comparison with Signal and Matrix, and the 2026 RSA news: `docs/research/2026-12-01-encryption-baseline-rsa-signal-matrix.md`
- Direct DM while the server is down (signed codes, ML-KEM layer): `frontend/src/lib/directDm/`, `docs/plans/2026-12-01-direct-dm-when-server-down.md`
