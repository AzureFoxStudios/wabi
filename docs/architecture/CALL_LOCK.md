# How a call is locked from device to device

Written 2 January 2027 for whoever reads or changes `frontend/src/lib/callLock/`. What people are told and what this does not do is in [Conversation encryption](../ENCRYPTION_STATUS.md#calls); how a call travels is in [Calling transport](CALLING_TRANSPORT_ARCHITECTURE.md).

The label is the one of the chats: **experimental**. No outside professional has read this.

| Call | Lock |
|---|---|
| Two people, over the server | Every piece of sound and picture is locked in the browser of whoever sends it and opened in the other one |
| Two people, straight from browser to browser | The browser locks the connection itself (DTLS-SRTP). Each side signs for its own end of it |
| Groups, voice rooms, LiveKit | None yet, and nothing on the screen says there is one |

Whether the two also have an encrypted chat makes no difference.

## What it is made of

Nothing in it is our own making, and all of it runs in the browser's WebCrypto.

| Standard | What for | Where this differs |
|---|---|---|
| [RFC 9605](https://www.rfc-editor.org/rfc/rfc9605) (SFrame), suite `0x0005`: AES-256-GCM, SHA-512, whole tag | The form of a locked piece, and how its key and nonce come from the key of the sender (`sframe.ts`) | The words that stay in the open go in as the metadata that the standard allows. Each sender draws a random key instead of taking one from a group key. The key number is the generation × 16, as in its section 5.1, so that a key can step forward in a bigger call; in a call of two it never does. There a second key, drawn because another device took the place of the first, has the number 16 |
| [RFC 9180](https://www.rfc-editor.org/rfc/rfc9180) (HPKE), base mode, P-256, HKDF-SHA256, AES-256-GCM | Handing a key to one device (`hpke.ts`) | It doesn't |
| ECDSA P-256 with SHA-256 | Who says it (`callKeys.ts`) | The key of the device that also signs its messages, under a prefix of its own (`wabi-call-v1\|`), so that no signature passes for another |

The published numbers of both standards are in `standards.test.ts`.

## The keys

1. For each call a device makes an ECDH pair. It lives in memory, and only as long as the call.
2. Its **hello** names the device and its two public keys as the chats know them, and the public half of that pair, signed together with the call and the account.
3. For what it sends it draws 32 random bytes. It hands them over with HPKE to the pair in the other one's hello, tied to the call, both accounts, both devices, both pairs and the number of the key, and signs that list. What one device was given no other one gets: when another takes its place, a new key is drawn.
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
| "I'm here", while the person is asked whether the call may be open | All of it. The server sees who is in the call anyway | |
| Hanging up | All of it. The server hears that anyway | |

The server writes the account and the connection on every message. What stands in the open, the account and the device are covered by the lock: a piece that somebody changed, or says is another one or from somebody else, stays shut. Each number under a key is taken once, and only by a piece that opened. One thing may come late, however much came before it: how a sound began, as long as nothing newer has begun. Whoever had left the sound of a screen out gets its beginning from the server when they want it back.

Straight from browser to browser each offer and answer is signed, for the call itself and for a shared screen: both accounts, the device, its pair of this call, the pair of the device it is for, which message it is, whether this device records, and the whole description with its fingerprint. So one from an earlier call of the same two counts in no other: it names another pair, and the call ends and says why.

Some things are not covered. They can disturb a call, but they open nothing, because nobody has the private half of an old certificate or of an old pair:

- **The network addresses** (ICE).
- **A description of this same call**, sent once more.
- **An offer that names nobody.** Over a server that leaves the word out of the ring, because it is older or on purpose, the first offer is made before its sender has heard anything of the other device. Only whoever was called takes one like that, and only where the ring brought no word. There an offer of an earlier call counts as well. Then the call says that it is encrypted, nobody hears anything, and the real offer is passed over as the one of another device.
- **An old hello**, or the one of another device of theirs. It takes the place of the real one until that device says its own again, which it does with its keys each time: after a second or two.

## What a call says

It is locked, or it is not, and it always says which. `CallLock` in `callLock.ts` has these states; the sentences are in `callLockWords.ts`. Each side says what holds for what it gets: "locked" means that this device has the key of the other one, and whether the other one has the key of this one is seen over there.

| State | What goes out |
|---|---|
| Nobody knows yet whether the other app can lock (`asking`) | Locked pieces. An older app plays and shows nothing of them: it finds no sound in them, and takes a picture for the change of one that it never got |
| Its key is on the way (`waiting`), or isn't coming after 15 seconds (`missing`, with Try again and Leave) | Locked pieces |
| A device that was never seen, and the person wants to be asked (`new-device`) | Locked pieces, and it gets no key before the yes |
| `locked` | Locked pieces |
| The other app is older, or one of the devices can keep no key (`open`) | Open pieces. The sign changes first |
| The same, and calls with this person were locked on this device before (`ask`) | Only that this device is here, until somebody presses "Talk anyway". Without that an older app would hang up after a minute |
| A signature that doesn't fit, or a known device with other keys (`wrong`) | Nothing. The call ends and says why |

Two rules hold it together:

- **Once the other side has shown that it can lock, this call never opens again.** An open call may still become locked, unless a direct connection stands in it that nobody signed for. No key changes that one, so such a call stays open until its end.
- **Nothing is taken from the server's word alone that would make a locked call an open one.** That the other app is older follows from its own silence: no `lock` in the ring or the answer of a server that always passes one on, a description without a signature, a piece in the open, or nothing at all for a while.

A server that says so all the same gets an open call, and the screen says "Server-readable". That is why it asks where calls were locked before.

## Recording

Whoever records says so in every piece and in every signed description, besides the sign that the server passes on. Over the server it is there with the next piece, and whoever wants to hide it has to hold all of them back. From browser to browser it goes with a description, which is sent for it at once and passes the server: nobody can make one up, but a server that cheats can hold it back or send an older one again.

The others see the sign while the server or the lock says so, and each of the two takes back only its own word (`callRecordingPresence.ts`).

## Where it sits

What locks a call is not part of the app's first load. `callLocks.ts` brings it (`callLock/parts.ts`) with the first ring or the first call from here, and is the only file that may: everybody else takes types and nothing more, and `scripts/check-first-visit.mjs` fails otherwise. It is there before anything of a call goes out. When it gets lost on the way, the call does not begin, and the next try asks for the file again.

`callLocks.ts` also holds the lock of the call that goes on and keeps it while the call moves from one way to another. Over the server a `LockedWire` stands between the connection and the two parts that send and play (`wabidbMediaRelay.ts`, `wabidbVideoLane.ts`): they know nothing of keys. When another key counts, both begin anew, with a full picture and how the sound is to be read. The server hands whoever comes in how each sound began, also from the call before; what doesn't open is dropped, and it is no sign that somebody is there.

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
- `callLocks.test.ts`: the same through the real code that rings, answers, moves and ends a call.
- `callAnswerUnderWay.test.ts`: whoever answers waits for the lock, the microphone and the server. A ring that is over in any of these moments is not answered any more.
- `callLockLate.test.ts`: the file with the lock gets lost on the way.
- `opusRoundTrip.test.ts`, `an app that knows nothing of a lock is silent …`: locked pieces in the real decoder of an older app.
- `scripts/call-lock-browser-smoke.mjs`: two real browsers. Every message between them and the server goes through the check. With `WABI_CALL_TEST_OLD_APP` it puts a copy of the app from before the lock on the other side.
- `core/crates/wabi-server/tests/fresh_review_contract.rs`: `what_the_two_devices_of_a_direct_call_say_about_themselves_goes_through_as_it_is`.
