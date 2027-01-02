# How a call is locked from device to device

Written 2 January 2027 for whoever reads or changes `frontend/src/lib/callLock/`. What people are told and what this does not do is in [Conversation encryption](../ENCRYPTION_STATUS.md#calls); how a call travels is in [Calling transport](CALLING_TRANSPORT_ARCHITECTURE.md).

The label is the one of the chats: **experimental**. No outside professional has read this.

| Call | Lock |
|---|---|
| Two people, over the server | Every piece of sound and picture is locked in the browser of whoever sends it and opened in the other one |
| Two people, straight from browser to browser | The browser locks the connection itself (DTLS-SRTP). Each side signs for its own end of it |
| A group | The same two, with a key of its own for every device that sends ([below](#the-call-of-a-group)) |
| A voice room | The one of a group, with fewer words for many people, and it may open again ([below](#a-voice-room)) |
| LiveKit | None yet. A call or a room that goes that way says so |

Whether the people in it also have an encrypted chat makes no difference.

## What it is made of

Nothing in it is our own making, and all of it runs in the browser's WebCrypto.

| Standard | What for | Where this differs |
|---|---|---|
| [RFC 9605](https://www.rfc-editor.org/rfc/rfc9605) (SFrame), suite `0x0005`: AES-256-GCM, SHA-512, whole tag | The form of a locked piece, and how its key and nonce come from the key of the sender (`sframe.ts`) | The words that stay in the open go in as the metadata that the standard allows. Each sender draws a random key and hands it out itself, as in section 5.1 ("Sender Keys"). The key number is the generation × 16, as in its section 5.1, and the last four bits count the steps a key has taken in the call of a group; in a call of two it takes none |
| [RFC 9180](https://www.rfc-editor.org/rfc/rfc9180) (HPKE), base mode, P-256, HKDF-SHA256, AES-256-GCM | Handing a key to one device (`hpke.ts`) | It doesn't |
| ECDSA P-256 with SHA-256 | Who says it (`callKeys.ts`) | The key of the device that also signs its messages, under a prefix of its own (`wabi-call-v1\|`), so that no signature passes for another |

The published numbers of both standards are in `standards.test.ts`.

## The keys

1. For each call a device makes an ECDH pair. It lives in memory, and only as long as the call.
2. Its **hello** names the device and its two public keys as the chats know them, and the public half of that pair, signed together with the call and the account.
3. For what it sends it draws 32 random bytes. It hands them over with HPKE to the pair in the other one's hello, tied to the call, both accounts, both devices, both pairs and the number of the key, and signs that list.
4. The signature is checked with the key in the hello. If that device is known from the chats or from an earlier call, it must have the same two keys as then. If it is new, it counts by itself or after a question, as the person chose with "Update encryption keys automatically".

So each side has a key of its own for what it sends, and a new one in every call. Somebody who kept what went over the line and gets hold of a device later can't open it, because the pairs of the call are gone.

What a call learns about devices goes into a list of its own (`wabi:e2ee-call-known:v1:…`). A call reads what the chats have pinned and never adds to it: in a call the other app says by itself which device it is, while the chats have that from the server's list.

## What goes over the line

Hello and keys travel twice: with the ring and the answer (the word `lock`, a string that the server passes on as it is, 4,096 characters at most), and once more inside the call, because an older server leaves the word out. So in the normal case the lock costs no extra round trip.

Inside the call everything goes as `wabidb-media`, as before:

| Message | In the open | Under lock |
|---|---|---|
| A piece | `sessionId`, `kind`, `source`, `seq`, `lock: 1` | When it was sent, its words (codec, size, full picture or not), whether this device records the call, the sound or picture. All of it is in `payload` |
| Only words (what a line can take, which pictures are left out) | `sessionId`, and the empty shape that older apps pass over | The words, in `lock` |
| Hello, keys, "I have no key for this", "I can keep no key" | All of it, in `lock`. It may be read, and it is signed | |
| Hanging up | All of it. The server hears that anyway | |

The server writes the account and the connection on every message. What stands in the open, the account and the device are covered by the lock: a piece that somebody changed, or says is another one or from somebody else, stays shut. Each number under a key is taken once, and only by a piece that opened.

Straight from browser to browser each offer and answer is signed, for the call itself and for a shared screen: call, account, device, the pair of this call, which message it is, whether this device records, and the whole description with its fingerprint. Two things are not covered and can only disturb a call, not open it: the network addresses (ICE), and an old signed description that is sent once more, because nobody has the private half of its certificate.

## What a call says

It is locked, or it is not, and it always says which. `CallLock` in `callLock.ts` has these states; the sentences are in `callLockWords.ts`.

| State | What goes out |
|---|---|
| Nobody knows yet whether the other app can lock (`asking`) | Locked pieces. An older app hears nothing of them, and no noise |
| Its key is on the way (`waiting`), or isn't coming after 15 seconds (`missing`, with Try again and Leave) | Locked pieces |
| A device that was never seen, and the person wants to be asked (`new-device`) | Locked pieces, and it gets no key before the yes |
| `locked` | Locked pieces |
| The other app is older, or one of the devices can keep no key (`open`) | Open pieces. The sign changes first |
| The same, and calls with this person were locked on this device before (`ask`) | Nothing, until somebody presses "Talk anyway" |
| A signature that doesn't fit, or a known device with other keys (`wrong`) | Nothing. The call ends and says why |

Two rules hold it together:

- **Once the other side has shown that it can lock, this call never opens again.** An open call may still become locked, unless a direct connection stands in it that nobody signed for. No key changes that one, so such a call stays open until its end.
- **Nothing is taken from the server's word alone that would make a locked call an open one.** That the other app is older follows from its own silence: no `lock` in the ring or the answer of a server that always passes one on, a description without a signature, a piece in the open, or nothing at all for a while.

A server that says so all the same gets an open call, and the screen says "Server-readable". That is why it asks where calls were locked before.

## The call of a group

`GroupLock` in `groupLock.ts`. Pieces, hello, handing over and signatures are those from above, with `channel:<id>` as the call. What a group needs besides is who has which key while people come and go:

1. Every device has one key for what it sends, and hands it to each other device in the call. Somebody's second device is one more device.
2. **Somebody comes:** the own key takes a step (the standard's ratchet), and only who comes is handed the result. The others work the step out when they see its number. Nobody can go back from a key to the one before, so what went out until then stays shut for who comes. After 15 steps there is a new key for everybody.
3. **Somebody leaves:** a new key for everybody who stays. At once when they hang up or are taken out of the group; after 5 seconds when only their line is gone, because most of them are back by then. Until then they could still read.
4. Nobody is handed a key before the screen was told that they are in this call, and it is told again every half a second.

The server says who is in the call and passes the words on. The hello goes with the request to be let in. The server keeps it as long as that connection is in the call, and nothing of it is stored.

| Message | What the lock reads in it |
|---|---|
| `call-initiate`, `call-answer` (from the app) | `lock`: the hello as a string, 4,096 characters at most, or `false` from a device that can keep no key. Without the word it is an older app |
| `group-call-started`, `group-call-admitted` | `with`: account, connection and hello of everybody who is in it. `open`: somebody who can't lock it was in it less than 30 seconds ago |
| `group-call-participant-joined`, `group-call-device-joined` | Who has come, over which connection, with which hello. The second one is for the other devices of the same account |
| `group-call-participant-left`, `group-call-device-left` | Which connections have left, and whether only the line is gone (`dropped`) |
| `call-keys` (both ways) | For each connection its own words: hello, keys, "I have no key for this", and how the sounds began that are on their way already. The server passes them on only between connections in the same call, 128 at once, 8,192 characters each |

**Somebody who can't lock it**, with an app from before or a device that can keep no key:

- Into a call in which everybody can lock, the server doesn't let them. The app says so.
- A call that one of them began, or is in already, is open. It says "Server-readable" and because of whom, also to everybody who comes later.
- When the last of them has left, they have 30 seconds to come back into the open call. 45 seconds after they left it locks itself, and never opens again.
- Where calls of this group were locked on this device before, an open one asks first, and nothing goes out until the person says so.

The states are those of a call of two, mostly about one person and not about the whole call: whose key isn't coming isn't heard, and the others go on. Besides these there are `alone`; `left-out`, a known device with other keys, which gets none while the call goes on without it; and with `locked` the word `twice`, when somebody is in the call with more than one device. An open call can also be open because the server is older or because LiveKit carries it.

From browser to browser each offer and answer is signed for the one person it goes to. One that doesn't fit isn't used, and that pair goes on over the server. A connection that nobody signed for only stands in an open call, and is cut when the call locks itself.

## A voice room

`RoomLock` in `roomLock.ts` is the lock of a group with other habits. In a room people come and go all the time, there may be a hundred of them, and most of them only listen.

1. **Only who sends hands out a key**, and before the first piece goes out: for sound and pictures to everybody in the room, for words about pictures to whoever showed one in the last minute. Nobody waits for the key of somebody who is silent. After 30 seconds without a piece the next one counts as a first one again. A first piece waits two seconds at most; whoever has no key by then hears it from there on.
2. **The hello isn't sent around.** The list of people says of each connection only whether it can lock. Who speaks asks the server for the hellos it needs, 16 at a time (about 10 KB). Who only listens asks for none: with the first key from somebody the server hands over their hello too.
3. **Keys share the line with the voice.** Three go out at a time, and only as the line has room. First comes who asked, then whom the next key still waits for, then who spoke last.
4. **Somebody comes:** the key takes a step, as in a group, if it was used before they came.
5. **Somebody leaves,** with a goodbye or without: after 10 seconds a new key goes round, one for all who left in that time. Until everybody has it the one from before counts, so no voice stops for it, for 45 seconds at most. A round that took long is followed by a rest three times as long. Who is silent makes the new key with their next word. Until the new one counts, who left can still read, if the server lets them.
6. **It opens** when somebody is in it who can't lock it, and nobody is asked: in a room people want to hear each other first of all. The sign changes, then the first open piece goes out. It is locked again 10 seconds after the last of them has left, or at once when somebody new comes in who can.
7. **Who asks for a lost key** waits longer the more people are there (half a second, and a quarter of one for each). Otherwise a hundred would ask at the same moment.

Whoever left is forgotten after ten minutes, so a room that is open for days doesn't fill up. Nothing of theirs can be played once more afterwards. A page that was away for five minutes, or a computer that slept as long, comes back with a new lock, so nobody mistakes it for the forgotten one.

The server's messages, besides the ones of a group:

| Message | What the lock reads in it |
|---|---|
| `voice-channel-join`, `voice-channel-subscribe` (from the app) | `lock`, as in a group |
| `voice-channel-admitted` | `with`: account and connection of everybody else in the room, and `true`, `false` or nothing for "can lock", "can keep no key" and "an older app" |
| `voice-channel-state`, `voice-channel-joined` | The same word for each person, never the hello: with 30 people that would be 19 KB each time somebody mutes |
| `voice-channel-cards` (both ways) | The connections whose hello is needed, 32 at once, and then those hellos. Only for who is in the room |
| `call-keys` with `card: 1` | The server puts the sender's own hello beside the words |
| `join-error` | One line for an older app that comes into a room which was encrypted until then: a reload or the newest version, and it is again |

Whoever a moderator moves to another room keeps the word "can lock" there and not their hello, which was made for the first room. Their app brings the new one a moment later. So no room opens because somebody was moved.

What it costs one person who speaks, without the voice, on one bar of signal (50 kbit/s up, 100 down):

| People in the room | The hellos to them | Their key to the others |
|---|---|---|
| 8 | 5 KB, 0.4 s | 3.2 KB, 0.5 s |
| 30 | 19 KB, 1.5 s | 12 KB, 1.9 s |
| 100 | 62 KB, 5 s | 40 KB, 6.4 s |

Somebody who comes in costs each who speaks less than 900 bytes. Somebody who leaves costs them the last column once more.

## Recording

Whoever records says so in every piece and in every signed description, besides the sign that the server passes on. Over the server it is there with the next piece, and whoever wants to hide it has to hold all of them back. From browser to browser it goes with a description, which is sent for it at once and passes the server: nobody can make one up, but a server that cheats can hold it back or send an older one again.

The others see the sign while the server or the lock says so, and each of the two takes back only its own word (`callRecordingPresence.ts`).

## Where it sits

What locks a call is not part of the app's first load. `callLocks.ts` brings it (`callLock/parts.ts`) with the first ring or the first call from here, and is the only file that may: everybody else takes types and nothing more, and `scripts/check-first-visit.mjs` fails otherwise. It is there before anything of a call goes out. When it gets lost on the way, the call does not begin, and the next try asks for the file again.

`callLocks.ts` also holds the lock of the call that goes on and keeps it while the call moves from one way to another, and the one of a group or a room also while the connection to the server is a new one. A page can be in several rooms, so there is one lock for each. Over the server a `LockedWire` stands between the connection and the two parts that send and play (`wabidbMediaRelay.ts`, `wabidbVideoLane.ts`): they know nothing of keys. When another key counts, both begin anew, with a full picture and how the sound is to be read. The server hands whoever comes in how each sound began, also from the call before; what doesn't open is dropped, and it is no sign that somebody is there.

## What it costs

Measured on 2 January 2027 with two Chromium browsers and a server on one computer, the same call under lock and in the open.

| | Locked | Open |
|---|---|---|
| A voice on its way up, 25 pieces a second | 482 bytes a piece, 96.5 kbit/s | 469 bytes, 93.8 kbit/s |
| The same on its way down | 531 bytes, 106 kbit/s | 503 bytes, 100.5 kbit/s |
| How the voice sounds (ViSQOL, 4.5 is a perfect copy): in one house | 4.4 to 4.5, 0.1 to 0.2 s late | 4.3 to 4.5, 0.1 to 0.2 s |
| Thailand to Florida, 1 of 100 messages lost | 4.4 to 4.5, 0.5 to 0.6 s | 4.2 to 4.5, 0.5 to 0.6 s |
| One bar (100 and 50 kbit/s, 600 ms, 3 of 100 lost) | 2.2 to 3.5, 1.1 to 1.6 s | 2.3 to 2.7, 0.8 to 1.5 s |

The lock adds 24 bytes to the inside of a piece: 16 for the tag, the rest for its number under the key and the time it was sent, which no longer stands beside it in the open. The app's first load is as big as before, because the lock comes with the first call (19 kB).

On a computer slowed down six times, with both cameras on, the page was busy for 84 % of the time under lock and for 81 % in the open. The voice kept its 25 pieces a second both ways. How many pictures came through changed more from round to round than between locked and open.

## Tests

- `callLock/standards.test.ts`: the numbers of the two standards.
- `callLock/protocol.test.ts`: what exactly stands under each signature and each lock. Whoever changes one of these texts locks out the apps that are out there, so that needs a new name in it (`-v2`) and both for a while.
- `callLock/callLock.test.ts`: two devices and a server between them that loses, changes, repeats, swaps and makes up messages.
- `callLock/groupLock.test.ts`: several devices that come, go, drop and come back, and the same kind of server between them.
- `callLock/roomLock.test.ts`: the same for a room, also with a hundred people in it and with a line that has no room for keys.
- `callLocks.test.ts`, `callLocksGroup.test.ts` and `callLocksRoom.test.ts`: the same through the real code that rings, answers, comes in, moves and ends a call.
- `callLockLate.test.ts`: the file with the lock gets lost on the way.
- `scripts/call-lock-browser-smoke.mjs`: two real browsers. Every message between them and the server goes through the check.
- `core/crates/wabi-server/tests/fresh_review_contract.rs`: `what_the_two_devices_of_a_direct_call_say_about_themselves_goes_through_as_it_is`, and for groups `the_devices_in_a_group_call_hear_what_each_says_about_itself`, `an_app_that_cannot_lock_a_group_call_stays_out_of_a_locked_one`, `words_about_keys_go_from_one_device_in_a_group_call_to_another` and `the_others_hear_which_device_left_a_group_call`. For rooms `the_devices_in_a_voice_room_know_who_can_lock_it_and_ask_for_their_cards` and `somebody_who_is_moved_to_another_voice_room_brings_no_card_of_the_first`.
