# Calling transport architecture

Updated 2026-09-26. Implementation and verification details are in the
[audio-flow integrity work record](../plans/2026-09-06-audio-flow-integrity.md).

## Admission before media

Voice roster admission requires a live Voice channel and the shared persisted
channel-access policy. A private conversation cannot be passed through the
globally visible voice-roster API. Group initiation/answer requires GroupDm
membership, including for the instance owner; an empty membership list never
means "invite everybody". Existing group members can join an established call
without a ringing invitation.

The shared browser/Tauri client awaits HTTP membership then correlated
`voice-channel-admitted` before microphone acquisition or media setup. Group
starts await `group-call-started` and answers await `group-call-admitted`, both
before microphone/camera acquisition. Start acknowledgements include `established`
so joining an existing group call does not leave the new participant ringing.
Server emit order alone does not prove that another async handler has completed.
Client/server changes to these acknowledgments must ship together.

Group call setup has one local owner through admission, capture, signaling and
teardown. Group membership epochs invalidate that owner on removal or realm
change; a re-add permits a new call but cannot revive old async work. Incoming
participant notifications/offers wait for that owner's capture readiness and
cannot establish a group call without matching local intent. Teardown removes
the matching peers, graph session and relay, preserving unrelated primary or
listen-only voice consumers. Abort is not a transport failure: fallback must not
select another transport or publish a stale success after cancellation.

Relay local ownership is retired before HTTP leave awaits. Setup checks its
controller and membership lease after asynchronous boundaries; old completions
cannot delete new in-flight registrations or relays. Current group clients pin
create/join/leave HTTP requests with decimal `membership_revision` query values,
including across auth retries. The server checks supplied revisions under the
membership gate before writes (409 on mismatch). This is an optimistic fence,
not a replacement for authorization; legacy requests without it still use the
existing scope checks. Raw-call revocation also retires subscription identities
and cached rows, leaving other sessions intact.

See the [membership work record](../plans/2026-09-07-group-membership-revocation.md)
for verified race scenarios and remaining camera/screen-share/archive work.
These checks are not yet full native-webview or physical two-device proof.

Voice consent belongs to the exact connection, not any device with its account
ID. Authenticated sockets join their own ID room for device-addressed signaling.
Leave/cancel invalidates pending voice admission; primary and listener intents
are independent. Kicks revoke all of the target account's rostered sockets from
that channel's relay and clear only its cached headers. Roster locks serialize
relay admission/enqueue with eviction. Other calls remain intact; the client is
also told to tear down its peer/media state. A server cannot forcibly terminate
a direct P2P connection between two clients that both ignore its control events.

Direct relay keys name the two principals; the legacy `channelId` hint on these
requests is a UI/peer key, **not** a persisted channel. Group consent uses an
account-level session set. Durable group removal now evicts every authenticated
device from the group's chat/board/relay rooms, removes account consent and only
that group's cached headers. A shared membership gate orders socket admission,
peer signaling and REST call commands against that removal. See the
[admission work record](../plans/2026-09-07-call-admission-boundary.md); these
changes are not a claim of complete call/session authorization.

## Direct and group ringing outcomes (2026-09-26)

Direct-call initiation checks that the addressed account exists; group-call
initiation checks current GroupDm membership. Roster presence is not admission:
an Invisible account can receive a live invite, and a currently offline member
does not block the caller from starting a bounded ring attempt. A direct
`call-ringing` receipt means the Authority accepted and emitted the invitation;
it does not prove that the other device displayed it. The client shows a
ringing state while waiting and ends an unanswered attempt after 30 seconds
with an explicit no-answer notice. Declined, busy, disconnected, and rejected
call starts also surface a visible outcome.

The called device rings for 45 seconds at most. While a call rings the Authority
keeps its invitation in memory, and `init` lists the invitations that still ring
for the account (`ringing`). So a device whose connection is replaced rings on,
and one that is opened while it rings begins to; a ring that is not in the list
stops. A restart of the server forgets them, and after 45 seconds nothing is
delivered late. A device that is in a call already does not ring. An app and a
server from before 25 December 2026 work together with a newer one without the
list.

Each ring has an id (`ringId`, in `call-incoming` and in that list), and the app
sends it back with `call-reject`. A decline that names a ring is only for that
ring, so one that arrives late touches neither the next call nor one that runs. The
app remembers the rings that were declined on it: when the list still has one, the
decline got lost, and the app sends it once more and does not ring. A decline
without an id, from an older app, is for whatever rings.

On final account disconnect, the Authority sends `call-ended` only to that
account's active direct-call peers. The client also checks the peer identity
before ending its current direct call. Unrelated account departures must not
tear down a call. Group member departure remains scoped to its group session.
Disposable two-account browser checks exercised direct P2P video tracks and
both direct and group camera encode/decode on the default WabiDB relay. These
checks and the socket contract tests do not establish physical-device
audio/video acceptance; a phone and desktop call is still required.

## Persisted call-state authorization (2026-09-07)

`/api/calls` and raw `/ws` now share `call_access.rs`. Voice/group calls require
current persisted channel access; canonical `dm:user-A:user-B` calls require one
of their two accounts. A People/DM UI channel hint is not authorization. Active
session host/scope are immutable across repeated create; participant identity is
derived from the account, join retries are idempotent, and end is host-only
except that a group's current owner may end a call whose host left the group.
Signal reads/writes additionally require active recorded participation. Unicast
signals are visible only to their sender and recipient, including replay.

Raw `/ws` is exclusively a call-state subscription stream; chat/media stay on
Socket.IO. The first application frame authenticates an account access JWT.
`authenticated` acknowledges readiness and expiry. Same-account reauthentication
renews without replacing the socket; account switching requires a new connection.
No URL credentials, anonymous subscriptions, or client-supplied server broadcasts
are accepted. Subscription authorization is rechecked before live delivery;
account expiry/revocation is also checked while idle. Heartbeats, handshake/write
deadlines and a 64-subscription limit bound connection lifecycle state.

`subscribe_call` accepts a durable `since` signal cursor and returns `call_snapshot`
(session, roster, authorized signals). Broadcast lag emits `resync_required` and
clears server subscriptions; the client resubscribes with its cursor and deduplicates
queued/replayed signals. No-op REST retries return `commit_seq: null`, not a fake
commit. New writes still await command → event → projection before publishing.
Signal IDs are allocated from the persisted session tail under a bounded striped
lock, not a process counter; composite IDs are split at the final colon.

Browser and Tauri share this client. Readiness waits for authentication ACK,
stacked waiters survive refresh, stale socket callbacks cannot affect replacements,
and a temporary refresh failure retries within the current token lifetime. Tokens
and refresh requests are server-scoped and account-bound; a late refresh response
cannot undo logout/account replacement. Previously stored unscoped refresh tokens
are intentionally not migrated to a guessed server: those sessions need a fresh
login on expiry. Client/server protocol updates must ship together.

These persisted rows are **not** authoritative live media presence or device
consent. Group removal retires associated participant rows in its membership
command, including ended-session rows; last-member leave ends active sessions.
Raw WS gets versioned account-revocation control so a quick re-add cannot preserve
an old subscription, nor can a delayed removal cancel a later valid subscription.
Matching group UI/cache teardown is still in progress; see the
[membership work record](../plans/2026-09-07-group-membership-revocation.md).
Abrupt-client-death cleanup, multi-device presence and long-term signal
retention remain distinct lifecycle work. See the
[call-state work record](../plans/2026-09-07-call-state-authorization.md) for evidence
and limits. No call record/event encoding changed.

## Control, media, and persistence are different paths

For group calls and voice channels, Wabi's default `auto` calling policy prefers
the WabiDB-labelled relay. Group calls keep a small-mesh P2P fallback; voice
channels never use P2P (below). Explicit P2P and optional LiveKit policies also
exist. See `callingFallback.ts` and `callingTransport.ts` for policy and
selection. A 1:1 call is different: its two clients agree a route before either
connects, and `auto` goes direct. See the
[direct-call route handshake](#direct-call-route-handshake-2026-11-29).

**Community voice channels never use direct P2P call media** (2026-11-13).
Server mute, deafen and listen-only are enforced on the relay and SFU; they
cannot be enforced once browsers exchange RTP directly. So: `effectiveChain`
drops P2P for `surface: 'channel'` (a P2P-only join is refused before the
microphone prompt), there is no manual switch to P2P, the mid-call watchdog
retries the relay and otherwise shows a reason (it never demotes to P2P), and
the server refuses `call-offer` / `call-answer-sdp` / `call-ice-candidate`
scoped to a voice channel (`scoped_call_p2p_consent`, contract test
`community_voice_never_relays_p2p_call_signaling`). Direct calls and group DMs
keep P2P where their chain allows it; neither has moderator-enforced
mute/deafen/listen-only. Screen-share signalling (`webrtc-*`) in voice channels
is still relayed for webviews without WebCodecs; see the open item below. A
server-muted member cannot start sending in a voice room (owner decision Q20,
2026-12-10; in `main` since 22 December 2026): the relay
drops every source from her, LiveKit grants her no source, and
`start-screen-share` (`screen-share-error`) and `webrtc-offer` are refused for
her in a voice room (contract test
`server_muted_member_cannot_start_a_peer_screen_share_in_a_voice_room`). She
may still answer someone else's share and stop her own. The server forwards
that `webrtc-answer` without reading it, and the sharer's offer is built with
plain `addTrack`, so a modified client could attach its own tracks to the
answer. They would reach only the sharer's device, where the stock client
attaches no sink to a `screen-share-outbound` connection, so nobody hears or
sees them. A review judged this not a problem; send-only transceivers on the
sharer's side would stop it and are not built.

`community_voice_never_relays_p2p_call_signaling` failed for a while
after Q20 (full run at `8787575`), because its server-muted sender used a
`webrtc-offer` as the marker that earlier emits were handled. Since `5735d8c`
(test only) her marker is a `webrtc-answer` to another member's share, which
Q20 still allows, and the test also checks that her own share offer is not
relayed; it passes again.

The relay name does **not** mean that microphone samples are persisted as
WabiDB events. Call control uses the server's session/API/WebSocket machinery;
live audio/video envelopes use authenticated Socket.IO rooms. The server
maintains a bounded, ephemeral cache of initial Opus headers for late joiners.
The database remains responsible for persistent application
state, not an append-only audio recording. Optional recording is separate.

## Direct-call route handshake (2026-11-29)

The Call route setting is stored per device. Until this handshake each side of a
1:1 call read only its own setting, so an `auto` caller (relay) and a `p2p-only`
callee ended up on different routes: the caller alone on the relay, the callee
waiting for an offer, and a connected call with no sound. A two-browser check
reproduced that on the previous code.

A 1:1 call now agrees one plan first (`callRouteHandshake.ts`):

1. `call-initiate` carries `routes`: the routes the caller's setting permits,
   most preferred first.
2. The answering client intersects that with its own list and returns `route`
   (primary) and `fallback` on `call-answer`. The caller refuses a plan that
   uses a route it did not offer.
3. Both follow the plan. A side that leaves the direct route sends
   `call-route-change`, and the other follows if the plan allows it.

| Setting | Routes offered, in order |
|---|---|
| Automatic (`auto`) | direct (`p2p`), then this server (`wabidb`) |
| Direct only (`p2p-only`) | direct |
| Through this server only (`wabidb`) | this server |
| Media server first (`sfu-preferred`) | this server, then direct (LiveKit has no 1:1 rooms) |
| Any setting, in an engine without WebRTC | never direct |

Agreement:

- Both routes in common: direct first only when both lists start with direct,
  otherwise this server first. The other route is the fallback.
- One route in common: that route, with no fallback.
- None in common (direct-only meets server-only): the call is refused when it
  is answered and both people are told why. Nothing connects, because either
  route would break one person's explicit choice.

**Direct first, server fallback.** Each side allows 8 seconds for the peer
connection to connect, and gives a connected call 5 seconds to recover from
`disconnected`; `failed` falls back at once. The side that gives up closes its
peer connection, tells the other, and joins the relay session named after the
two accounts. A camera moves to the relay video lane. The call does not return
to direct afterwards. A direct-only plan has no fallback: it shows a notice.

**Server only.** By plan, or by this device's own setting when the other side
sent no offer, no `RTCPeerConnection` is constructed for the 1:1 call. Direct
call offers are not answered, a camera the relay cannot carry is turned off
instead of moved to a direct connection, and screen share is refused unless the
relay carries it.

**What the Authority does.** It carries the words and nothing else. `routes`,
`route`, `fallback` and `call-route-change` are checked against the two-word
vocabulary; an invalid offer or plan is dropped whole, which leaves that call
un-negotiated. `call-route-change` is relayed only between the two accounts of
a live direct call. The Authority neither chooses nor enforces the route: relay
admission and P2P signalling consent are unchanged.

**What a direct call discloses.** WebRTC candidate exchange gives each client
the other's network addresses. It happens only after the call is answered.
"Through this server only" is the setting that avoids it, and that statement
covers 1:1 calls only: in a group call a member's client may still answer a
mesh or screen-share offer. This is about who learns a network address, not
about encryption. A call between two people and the call of a group are locked
from device to device on either route, and so is a voice room:
[how that works](CALL_LOCK.md).

**Compatibility.** An older client or server sends no `routes` or `route`. The
call is then un-negotiated and each side connects as it did before (for `auto`,
relay first). Client and server should still ship together.

**Verification.** `callRouteHandshake.test.ts` covers the agreement table and
the fallback timing. The socket contract test
`direct_call_route_handshake_carries_only_known_routes_between_the_two_callers`
covers what the Authority forwards and to whom.
`frontend/scripts/dm-call-route-handshake-smoke.mjs` places real calls between
two headful Chromium accounts with fake media against a disposable Authority:
Automatic with Automatic (direct, no relay session), Automatic with direct-only
in both directions, Automatic with server-only in both directions (no peer
connection constructed), direct-only with server-only (refused), a blocked
direct path (both fall back, camera included), a direct call that loses its
path (one side falls back, the other follows the notice), and a caller that
sends no offer. It ran on one machine over loopback.

Not verified: two real networks, NAT traversal, TURN, the Tauri apps, phones,
audio quality, or an older client against this server.

Not built: a server-first plan with a direct fallback still uses the earlier
one-sided handling when the relay fails (the caller falls to an offer; a callee
whose relay fails waits for one). Group calls are not negotiated.

## Changing a running call (2026-12-23)

A direct connection (1:1 calls and the P2P side of group calls) is changed in
place; it is not built anew when a camera goes on or off. The rules are in
`frontend/src/lib/callNegotiation.ts`:

- Only the side that made the connection makes SDP offers. The side that
  answered asks for one. So two offers never cross and none is rolled back:
  Chromium stops showing the picture of a lane after a rollback.
- Each `call-offer` and `call-answer-sdp` description carries
  `keepsConnection: true` and `camera: true|false`. A *word* is a `call-offer`
  whose description has an empty `sdp` and `word: { wantsOffer, newPath }`; it
  tells about the camera and may ask for an offer. The server passes
  descriptions on unread; its consent check is the same for all of them.
- The lane of the camera stays open after the first use. Most changes are only
  a word.
- A description also names the pictures that are on and held back for a weak line
  (`heldBack`), and says when the words from the other side come in pieces
  (`tooMuch`). See "The pictures of a direct call give way". In a group it says
  whether the other one is heard through the Authority as well (`hearsYou`). See
  "In a group each voice goes out once".
- An app that does not send `keepsConnection` is an older one and never gets a
  word. If it answered the call, it gets a real offer for each change, for which
  it builds its connection anew. If it placed the call, it takes no offers and
  sees a camera switched on by the other side only after its own next change.
- Everything about one peer runs in turn (`PeerQueue`) and ends when the
  connection closes (`whileOpen`): a browser never answers what was asked of a
  closed connection.
- After 1.5 seconds without a path the placing side makes an offer with an ICE
  restart, the other side asks for one a second later. A plan with a server
  fallback still moves to the relay after five seconds.
- Each direction of a screen share has its own connection. Nobody looks for another
  way for it, and one that has `failed` (measured: about 17 seconds without a path)
  does not come back, while the call itself goes on over the relay. So both sides
  give it up at `failed`: the watcher takes the picture away, the sharer's app stops
  the share and offers "Share again". In a group only the watcher does, because the
  others may still see it. Shorter gaps heal by themselves. Only the connection of
  the call itself sets `connectionState`, never the one of a screen.
- A share ends with the Socket.IO connection it began on. In a direct call the
  sharer's app says `stop-screen-share` over its next connection (`sayItIsOver`, kept
  for a minute), because nobody else tells the other side. In a group or voice room
  the word on the relay does it (`sayWhatIsOff`, below).
- Known limit: offers are addressed to an account, not a device. In a group call
  set to direct-only, two devices of one account cannot both take part.

On the relay a camera or screen that stops sends one `wabidb-media` envelope
with `ended: true` and no payload. Older receivers pass it over and keep the
last picture. A call whose way through the relay is built anew sends one for the
camera and the screen that did not come along (`sayWhatIsOff`): the old way could not
say any more that they ended, and the Authority does not say it either. When
somebody's network changes (Wi-Fi to cable, a VPN, the phone's own network), nothing
tells the Authority that the old connection is dead. It notices when its pings get no
answer, up to 45 seconds later, and by then this person has long been there with a
new one: in a group the others never hear that they were gone.

When one device answers or declines, the Authority sends `call-cancelled` to
the account's other devices only. A group call refused as `busy` does not.

## The voice of a direct call on one bar of signal (2026-12-30)

One bar of signal is about 50 kbit/s from a phone, 100 to it and 0.6 seconds there
and back. A voice between two browsers takes up to 64 kbit/s, in the desktop and
Android app up to 96, and the words around its 50 packets a second take some 25
more. Left alone, the browsers do not make it smaller. So `optimizeSender`
(`callingWebrtcHelpers.ts`) sets `adaptivePtime` on it, also on the sound of a
shared screen. Then Chromium lets the voice follow what the line carries: on one
bar it goes down to 6 to 13 kbit/s for half a minute, which sounds like an old
telephone, and when that is not enough its packets get longer. 10 to 20 seconds
after the line got better all of it is back.

Voices only, one person on that line, the other on a good one, as they heard each
other, first the one on that line (`direct-line-browser-smoke.mjs`, Chromium 151,
the middle of two runs without and three with it; the way itself takes 0.3 s):

| | without | with it |
|---|---|---|
| Half a minute after the line got weak | 0.7 and 3.7 s late | 0.7 and 0.8 s late |
| When the line is good again | still 0.5 and 3.2 s late | 0.3 and 0.3 s late |

In that half minute the one on the good line hears words 2.5 to 3 seconds late with
it, too: they pile up before the voice gets smaller, and the browser that plays
them keeps the longer reserve for a while.

Whoever speaks decides: it is their browser that makes the voice smaller. Firefox
153 and WebKit 26.5, which stands for Safari, pass over `adaptivePtime` (asked in
the test box). Chrome, Edge, the desktop app on Windows and the Android app have it.
For the others the app does it, see below.

### The pictures of a direct call give way (2026-12-31)

A browser makes a picture smaller when there is little room, but it never gives it
up. On one bar what is left of it takes the room of the voice: with both cameras on,
voices came 3 to 4 seconds late and with holes for as long as the line was weak. So
each side holds back what it sends. `directLineWatch.ts` asks the browser every
second how the connection does, and `directLine.ts` decides:

- The words of the other one come in pieces, which means that the browser had to
  make up more than half of what was heard since the last look: all pictures go at
  once. That shows after one or two seconds, how much room there is only after 6 to
  20. Which of the two lines is weak nobody can say then, so the other side is asked
  to do the same (`tooMuch` in a description, see "Changing a running call"). Only
  seconds in which packets came count: a microphone that gives nothing any more is
  no weak line.
- Less than 70 kbit/s of room with the camera on; or less than 150, and answers 0.7
  seconds later than on the quiet moments of this line or 15 % lost. Each for two
  seconds: first the camera goes, then the shared screen. The screen has a connection
  of its own, so the room is no reason to take it away: what the browser says about
  the connection of the call it learned from the voice alone.
- They come back one after the other: ten seconds later when there is room for one,
  otherwise after half a minute, and after up to five minutes when the last try did
  not hold. While the browser makes the own voice smaller than it may be nothing is
  tried: a camera on one bar costs twenty seconds of words that are 2.5 to 3 seconds
  late. A browser learns from what is sent how much fits, so for somebody who is
  muted or says nothing the voice stays small also on a good line. Their words cannot
  be late, so after a minute of silence a picture is tried all the same.
- A browser that keeps its voice as it is gets a limit for it once the pictures are
  gone: 16 kbit/s, then 32, then the whole voice again, and only then a picture is
  tried. Firefox obeys that. Whether Safari does is not known.

A camera that is only switched off goes on for up to forty seconds: the browser
repeats what got lost of its last pictures. It stops when the description of the
connection has no picture in it. So `holdPictures` (`callNegotiation.ts`) plays both
parts of a negotiation without a word to the other side, and before the two really
negotiate everything is put back. This works in Chromium and Firefox, also between
the two and after a new path. WebKit gave no answer to it, so Safari only switches
the camera off.

`heldBack` in a description names the pictures that are on and held back. The other
side takes the camera away and says why, and keeps the last picture of a screen. An
older app passes that over and shows the last picture of the camera; it sends no
`tooMuch`, so only what this side measures counts. When the call moves to the server
a screen that is held back is let go: it stays on its own connection, and nobody looks
after that one any more.

One of the two on one bar of signal, the other on a good line, both cameras on, as
they heard each other (`direct-line-browser-smoke.mjs`, Chromium 151; the way itself
takes 0.3 s):

| | before | now |
|---|---|---|
| Half a minute after the line got weak | 3 to 4 s late, with holes | 0.7 and 0.8 s late |
| Another half a minute later | the same | 0.7 and 0.7 s late |
| Voices only, from a browser that keeps its voice as it is | 3.7 s late | 1.5 to 1.7 s late |

In the first half minute words are 2 to 3 seconds late: they pile up before anybody
can know, and the browser that plays them keeps the longer reserve for a while.
Nothing in the app can shorten that.

## Leaving pictures out (2026-12-30)

Voices, pictures and chat reach a listener over one Socket.IO connection, in
order. On a weak line the pictures of others fill it and hold up their voices. So
a connection can tell the Authority what it does without in a relayed call:

- `wabidb-pictures` with `{ "sessionId": string, "leaveOut": string[] }`, sent
  after `wabidb-call-joined`. The words are `camera`, `screen` and
  `screen-sound`; any other is passed over. `[]` is everything again.
- The answer is a Socket.IO ack: `{ "ok": true, "leaveOut": [...] }` with what
  the Authority holds now, in the order above, or `{ "ok": false, "error": "..." }`
  for a connection that is not signed in or not in the media room of that
  session, or when `leaveOut` is not a list.
- No answer is not a no. An older Authority never answers, but this one cannot
  either while the queue of the connection is full (128 packets), and on a line
  that is full of pictures it often is. What was left out stays away all the
  same. So ask again; that does no harm.
- One at a time: send the next one after the answer, or when none has come for a
  while. Two that arrive in one burst may be done in either order.

It holds for one connection in one session, `channel:...` or `dm:...`, and is
kept in memory only. It ends with the connection and when the connection leaves
the media room, and each `join-wabidb-call` starts with everything. Everybody
else, and the other devices of the same person, still get all of it.

From then on the relay does not send this connection the following (in a direct
call one more packet can still come after the answer):

- `camera`, `screen`: a `wabidb-media` packet of kind `video` with a payload.
  One without a source is a camera.
- `screen-sound`: a packet of any other kind with the source `screen`.

Voices always go through, and so does every packet with an empty payload, such as
the word that a camera is off. The list only takes receivers away: access, mute,
deafen, timeout and listen-only are checked as before.

What was sent before still comes first, and the voices behind it wait that long:
up to 128 packets in the queue of the connection, and what the operating system
holds.

A picture that is wanted again starts with the sender's next full picture. On a
screen where nothing moves that can take long, so the app has to ask the sender
for one. Older apps cannot play a sound without the header of its stream
([how a voice begins](#how-a-voice-begins-2027-01-02)), so when `screen-sound` is
wanted again the Authority sends that once more, as it does on joining. When it cannot, because the queue is full or staff
deafened the person, the sound stays left out, and the answer says so.

This is for relayed media only. What two browsers send each other directly, and
LiveKit, do not pass through it. Contract test: `call_pictures_contract.rs`.

## Microphone and screen sound

`audioCapture.ts` owns the shared microphone and optional browser DSP graph.
`AudioCaptureOwner` coalesces initial acquisition, invalidates superseded
permission requests, and retains the current input until a replacement commits.
Teardown also disposes capture results that arrive after the call ends.

The two media routes consume that selected, processed microphone:

- P2P owns a separate cloned send track per peer. Mute and transmit routing gate
  those clones synchronously, including pending device replacements. They do
  not mute an unrelated peer, recording source, or screen-share track.
- The relay passes an explicit `sourceNode` to opus-recorder. It must never ask
  the recorder to acquire another/default microphone. Screen audio has its own
  encoder borrowing the display track, and mic mute does not gate screen sound.

Relay capture starts only after correlated `wabidb-call-joined` authorization.
Socket loss stops both encoders immediately; rejoin restarts with fresh Opus
headers. Client and server changes to this acknowledgment must ship together.

### How a voice begins (2027-01-02)

Over the relay a voice is a row of Ogg pages: a head (`OpusHead`), tags (`OpusTags`),
then sound. Whoever plays it makes a decoder from the head. The decoder used here
(opus-recorder) tells header and sound apart by the number of a page alone: 0 and 1 are
the header, everything above is sound. A header with a higher number is decoded as sound.
The decoder says nothing and never comes back from that page: nothing is heard of that
voice any more, and one processor core of the listener stays busy, in Safari's engine also
after the voice is gone.

The encoder sits on the browser's sound thread. It is asked for its header by a message,
and in the same moment the microphone is plugged in. Nothing puts the two in order. In
Chrome and Firefox the header came first whenever somebody looked; in Safari's engine
(iPhone, iPad, Safari, the Linux app) often one to twelve pages of sound did. Until a
page held 800 ms that did no harm. Since 7 September 2026 it holds 40, and whoever spoke
there was often heard by nobody.

| Who | What they do about it |
|---|---|
| Who speaks: `headerFirst` in `oggPages.ts` | Head and tags go out first, and every page gets its place in the row as its number. Of the sound before them about the last 200 ms follow right behind |
| The Authority: `header_place` in `call_security.rs` | Knows a header by what is in it. A late one gets its right numbers on the way through, so two older apps hear each other, and is kept as pieces 0 and 1 for whoever comes later |
| Who listens: `numberByKind` and `A_HEAD` in `oggPages.ts` | Every page gets a number that says what is in it. A voice without any head is played with one of ours, because all voices here have one channel and 48 kHz |
| Who listens: `DECODER_GOES_ON` in `oggPages.ts` | A page that is no sound is silent, and the decoder goes on with the next one |

A voice message of the Linux app comes from the same encoder and goes through
`headerFirst` too (`components/oggRecorder.ts`).

Two checks count silence. `scripts/desktop-call-smoke.mjs` lets two finished Linux apps
talk to each other: 20 rounds before every release, 6 on a pull request that builds the
app. `frontend/scripts/call-webkit-browser-smoke.mjs` does it with Playwright's WebKit and
Chromium on every pull request that changes the page or the Authority. Both load the page
anew before most rounds, because the first sound of a page is the one that went wrong,
and both let somebody come later.

### Another microphone or speaker during a call (2026-12-30)

The microphone is one choice, wherever it is made: in the settings or in the list
in the call (`callDevices.ts`). Another one takes its place in the running call.
Chromium passes over a mere wish for a device, so `audioCapture.ts` asks for the
picked one with `exact`. When that one does not start, the one in use stays, the
choice from before is the choice again, and the person reads it. When the
microphone in use is unplugged the call takes the picked one if that is plugged
in, otherwise the one the system uses, and says which. When there is none it says
that nobody hears this person, and goes on as soon as one is plugged in. The
picked one stays the choice for the next call; it does not come back by itself in
this one.

Voices come out of three places: an `<audio>` for each direct connection, the
graph of `callAudioGraph.ts` for the relay, and that of `spatialEngine.ts` for
placed voices. All of them register with `callSpeaker.ts` (`playsCall`), which
sends them to the one speaker that was picked, also those that begin later. Either
all of them go there or none: when one cannot, the others come back and the person
reads that this speaker did not start. Firefox and Safari cannot send a graph to
another speaker, so there it plays through an `<audio>`.

What this does not reach:

- **LiveKit rooms.** LiveKit opens the microphone the system uses, and a pick
  changes nothing there.
- **The Linux app's own sound engine** (off by default) always uses the devices
  the system uses.
- **Safari lets a page choose the speaker only for a few seconds after a click or
  a key.** A voice that begins at another moment plays on the usual speaker until
  the next click, and then goes where the others are.
- **An iPhone may keep the speaker it has.** Safari in iOS 26.5 says that it moved
  a call and plays it where it did before ([WebKit bug 320087](https://bugs.webkit.org/show_bug.cgi?id=320087),
  repaired there since, for a later version).
- **Firefox may ask for the microphone again** after a plug was pulled, when the
  permission was given for this one time only.

The sound of a shared screen on a direct connection has an `<audio>` of its own,
because every picture in a call is muted. The browser is asked to leave the voices
of the call out of that sound (`restrictOwnAudio`). A browser that does not know
that sends them back to whoever speaks when a whole screen is shared with sound.

Check in real pages: `call-devices-browser-smoke.mjs`.

### Another camera during a call (2026-12-31)

On a phone or a tablet the bar of the call has a key that turns the camera around
(`turnCamera`). It is there on a screen for fingers, while the camera is on and says
which way it looks (`facingMode`; the camera of a laptop may say that too). What this
key chose holds for the call; the next one begins with the camera of the settings.
The list "Camera and sound" offers the cameras too, and a choice there is the one of
the settings, once that camera has started.

A phone opens only one camera at a time. So the running one is stopped first, with
the copy that goes to the server, and then the other one is opened. When it does
not start, the one from before is opened again, then any other, and the person reads
it. When none starts, the camera is off for everybody. A press on "camera off" counts
at once, also while another camera is on its way.

Nobody is told that the camera is off in between. A direct connection gets the new
track in the place of the old one, and on the way through the server
`wabidbStartVideo` leaves out the word that the picture has ended. Whoever watches
keeps the last picture until the first one of the new camera is there: a camera that
was let go gives black, so `PictureSender` repeats what it has until then.

In a group call some people get the picture over a connection of their own and the
others over the server. Another camera goes both ways, and so does one that was off and
comes back. Whoever watches sees the picture from the server when their own connection
shows none.

The own picture is mirrored, but not while the camera looks away from the person.
The others never see it mirrored. In a LiveKit room LiveKit has the camera, and
neither the key nor the list changes it.

The same check does this with two made-up cameras of which only one opens at a
time. No real phone has tried it yet.

## Receiving and handover

Relay decoders are keyed by account, sender socket, and microphone/screen
source. Decoder workers are streams: one Ogg page can produce zero or multiple
PCM outputs. Bounded PCM queues feed the playback AudioWorklet, then the shared
per-session audio graph. `playedChunks` counts render acknowledgments, not
successful decode calls or queued messages.

All calls of a page share one audio graph that lives as long as the page, and a
player there runs until it is told to end: `stop()` tells every one of them, or
each voice ever heard would go on taking processor time. Each time somebody's
voice begins over a new connection, the players of their earlier ones end, if
nothing has come over those for a minute (`endOldVoices`). Their decoders stay, the
newest three: one takes only some memory, and without it a voice that goes on after
all could not be read any more. Its player comes again by itself.

After 500 ms of microphone PCM has rendered for a participant, that participant's
redundant P2P **receive track** is suppressed. Screen audio and another peer's
audio cannot satisfy this gate. Room loss, stopped/suspended playback, or two
seconds without render acknowledgments restores the existing P2P receive path.
Stale relay teardown cannot override a replacement relay's selection.

Crucially, receive proof does not prove the outgoing direction. Handover does
not close a bidirectional P2P connection or its camera/sender.

### In a group each voice goes out once (2027-01-01)

In a group everybody has two ways to everybody: through the Authority, and straight
where two computers reach each other. Each voice went over both and one of the two was
thrown away. One bar of signal has room for one.

So each side says whether it hears the other one through the Authority (`hearsYou` in a
description), and whoever is heard there keeps their voice off the straight connection
(`voiceRests` in `calling_impl_core.ts`, `restPeerMicrophone`). The connection stands:
it carries pictures, and it is the way back. What counts as heard (`serverWay` in
`callingWabidb.ts`, `WabidbMediaRelay.hears`):

- Something of that voice has come out of the audio graph here. Silence after that
  changes nothing: somebody who is muted and a line that has just got weak sound the
  same.
- Not while the relay's room is gone or the sound of the page stands still, and not when
  pieces have come for two seconds and none was played.
- On a line with room for thin voices only nobody waits for the proof, once anything at
  all has come from that person there.

Whoever is muted sends nothing over a straight connection of a group, not even silence:
with its headers that is 17 kbit/s. The track is taken out of the sender
(`replaceTrack(null)`), because Firefox goes on sending when an encoding is only marked
as not active.

The Authority keeps 128 packets for somebody whose line is full and loses what comes after
that, such a word as well. So a word that the other side does not act on is said again
every six seconds, the one that they are heard and the one that they no longer are.

**When the way through the Authority fails** the voices go straight again, the silence of
somebody who is muted too, because that is how the others notice:

- The Authority has said nothing at all for four seconds, not even the answer to a mark
  (`VoiceRoom.gone`). A weak line is as quiet for two now and then. Where the line was weak
  before it fell silent this does not count: what goes straight goes over the same line and
  keeps the way to the Authority shut.
- Somebody has lost that way and cannot say so, because that word goes there as well. But
  something of theirs comes straight again, and nothing has come through the Authority for
  four seconds (`cutOff`).
- No pieces of the own voice go out to the Authority (`WabidbMediaRelay.speaks`). A phone
  can take the sound away from a page, for example while somebody rings.

An older app does not say what it hears. It gets the voice both ways, except from somebody
whose own line has room for thin voices only, once it has been there through the Authority
as well. When somebody leaves the group all of this is forgotten (`forget`).

How late the words of the others are, one person on one bar, no cameras, half a minute and a
minute after the line got weak (Chromium 151 in the test box, the way itself takes 0.3 s):

| | without | with it |
|---|---|---|
| Three people, all talking: what the one on that line hears | 9.5 and 8.9 s | 1.3 and 1.0 s |
| what somebody else hears of them | 3.3 and 3.2 s | 0.9 and 0.9 s |
| Four people, two of them quiet: what the one on that line hears | 1.4 and 5.2 s, a quarter to a third missing | 1.3 and 1.0 s |
| what somebody else hears of them | 3.2 and 3.1 s, up to half missing | 0.9 and 0.9 s |

What this does not do:

- Three others who talk at the same time do not fit into one bar: a thin voice without pauses takes
  35 kbit/s. They come 4 to 10 seconds late and the connection can be lost.
- With cameras on, a line that suddenly gets weak still falls silent for a minute or more: by
  the time the app has asked for no pictures, so many of them are on the way that nothing
  else gets through. That has to be repaired in the Authority.
- When the Authority stands still while somebody's line is weak, that voice does not go
  straight.
- The first call on a device still has to load what packs and unpacks a voice. On a line
  with room for thin voices only nobody waits for the proof, so up to two seconds of the
  first words can be missing there.
- An older app makes its camera worse when the voice that it gets straight is late. That
  voice rests, so its camera stays as it was.
- Whether two people sit behind the same weak line nobody knows. They lose the straight
  pictures between them as well.

Manual channel switches can only target the relay; a switch to P2P is refused
with its reason (community voice, above). DM/group manual switching and multiple
channel-owned PCs for the same peer are not supported by the current peer-key
contract.

Open item: P2P screen share in a voice channel (webviews without WebCodecs) can
carry screen audio directly between browsers, where relay deafen and
listen-only publish rules do not apply. A server-muted sender's
`start-screen-share` and `webrtc-offer` are refused in voice rooms (Q20). In
`main` since 24 December 2026: the same goes for somebody who is timed out
or only listens there, no share is set up towards somebody staff deafened, and a
mute sends `screen-share-stopped` to the other people in the room and in the
rooms under it, so a share connected before the mute ends. That last part relies
on the viewers' apps closing the connection; a modified app could ignore it. A
share that already runs towards somebody who is deafened later is not ended.
In `main` since 24 December 2026: a timed-out person is taken out of the
voice room altogether, their share gets the same `screen-share-stopped`, and they
cannot join, watch or signal there until the timeout ends.

## Group media ownership and signaling scope (2026-09-08)

Video receive lanes belong to individual relay sessions. Wire session IDs are
unchanged; `viewSessionId` uses CallSessionManager identities for rendering.
Remote and local preview stores have session-indexed views used by CallStage,
VoiceView and the compatibility modal/strip selectors. Filtering by participant
alone is insufficient when a person is present in several calls.

One camera and one display capture can run independently, each with an explicit
destination. Stop retires the owner before asynchronous cleanup. Late codec,
permission, SDP and decoder callbacks cannot revive retired media or clear a
replacement lane. Video emission requires the owning relay's admitted room;
removal must not stop an unrelated microphone/receive relay. Newly negotiated
background peers cannot inherit a foreground group's camera from localStream.
A call taken from a voice room has the camera for itself, like the microphone:
the feed into the room ends when the call begins. In a call without pictures the
camera goes off, and it is off after the call. The room itself goes on, also one this
person only listens to, with the mute it had before the call.

Screen start/stop carry `requestId`, plus `channelId` (group/voice) or
`targetUserId` (direct). Groups include decimal `membershipRevision`. The client
awaits correlated `screen-share-targets` or `screen-share-error` before returning
success or starting relay video. Screen offers/answers/ICE retain channel/share
identity; ordinary call answers/ICE also retain channel scope. Server consent
checks the exact call under the membership gate, not any background relationship.
Unscoped peer signaling is direct-call-only. Recording's audience is unchanged.

**Ship client/server together and reload old clients:** old unscoped screen
starts are refused rather than selecting an ambiguous union-of-calls audience.
This is a Socket.IO contract change, not a postcard/event schema change.

Early ICE parking remains supported. `callingIce.ts` keeps the admission lease
and share identity with each parked candidate, and stops draining a replaced
peer. Webviews without WebCodecs select P2P video while retaining relay audio.
The installed LiveKit SDK awaits publication and returns it (or undefined on
failure); screen capture uses that owned result instead of polling a global room.

## Who is in a call, on the screen (2026-12-30)

`activeCalls` holds direct connections and LiveKit voices only. A call over the
relay has neither, so the call itself says who is in it:
`CallSession.participants`, shown by `CallModal` and the pages about calls
(`callPeople.ts`). A direct call names the other person from the start. In a
group somebody is added when

- the Authority says that they joined (`group-call-participant-joined` goes to
  those who were there already),
- their direct offer arrives, or
- anything of theirs comes over the relay. The relay asks once when its room is
  ready (`here: 'ask'`, the word a direct call has for this) and everybody
  answers `here: 'yes'`. An older app does not answer in a group. There the sound
  tells, also the beginning of it that the Authority repeats at joining.

They go when the Authority says that they left. After a new connection the list
starts empty and the relay asks again, because nobody said who left meanwhile.

The list of people the Authority stores for a call is not used here: it keeps
somebody whose app crashed. A voice room has a list of its own from the server
(`voiceChannelMembers`).

The Authority lists connections there, not people. Somebody with two devices is in it
twice, and so is somebody whose network changed, until their old connection is given
up. The lists on the screen are keyed by person, and Svelte stops drawing when a key
comes twice. So `voiceRoster.ts` makes people out of connections: everybody is there
once and goes with their last connection. Of the two words for a leave only
`voice-channel-user-left` names the connection, so the app goes by that one and passes
over `voice-channel-left`. Whoever left while this app had no connection is in no such
word: `init` names every room with somebody in it, and its list takes the place of the
old one (`_setVoiceRooms`). A picture belongs to the connection it comes over
(`cameOver` in `wabidbVideoLane.ts`): it goes with that one, and those over another one
stay.

Who speaks is heard on this device and said by nobody else. `speakingUsers` holds
`user-<number>`, also for a voice from the relay, which names people by number. In a
group one voice can come twice, over the relay and over a direct connection, and only
one of the two is played. So each side says when it hears somebody and neither that
it does not: the mark goes 0.7 seconds after the last sound (`heard` in
`callingAudioMonitors.ts`). For the same reason "Muted" goes by what arrives over a
direct connection (`Call.isAudioEnabled`), not by whether Wabi plays it, and in a group
a voice that stops there is no mute: it may rest because it comes through the Authority.

Three limits. The mark belongs to a person, not to a call: somebody who talks in a
group call is also marked in a voice room where they only listen. LiveKit keeps who
speaks in `activeCalls`, which the call window reads and a voice room does not. And
the Linux app's own sound engine (`WABI_NATIVE_VOICE=1`) marks people at a quieter
sound (`AUDIBLE` in `crates/wabi-voice`).

`frontend/scripts/call-people-browser-smoke.mjs` checks this in real browser pages,
without LiveKit. One of them has no `RTCPeerConnection`, as the Linux app, and another
one changes networks in the middle of a voice room, a call of two and a group.

## Pictures over the relay, and a weak line (2026-12-30)

Voices, pictures and chat share the one Socket.IO connection, and what is handed
over reaches the Authority in order. So a picture that goes out faster than the line carries
it holds up every word behind it. The rule is: **the voice never waits for a
picture.** On a line that gets weak a picture gets smaller, then it is one now
and then, then there is none, and it comes back by itself.

| File in `frontend/src/lib/` | |
|---|---|
| `callLine.ts` | How much is on its way to the server, for all calls of a connection |
| `pictureBrake.ts` | The sizes of a picture, and how much room it gets |
| `pictureSender.ts`, `pictureClock.ts` | Take the pictures of a camera or screen and encode them |
| `pictureArrival.ts` | Notices at the sender that nothing comes through at the other end any more |
| `pictureReceiver.ts` | Puts the pictures of somebody else in order and paints them |
| `pictureViewer.ts` | Notices that the pictures of the others are too much for this line |
| `pieceDelay.ts` | How much later than usual the pictures and words of the others come |
| `pictureWish.ts` | Asks the Authority to leave some out for this connection |
| `pictureStreams.ts`, `pictureTrouble.ts` | What the screens show: the pictures, and why one is missing |
| `thinVoice.ts` | Notices that the voices are too much for this line (next section) |
| `inOrder.ts` | Puts the pieces of a voice in order before they are played |
| `wabidbVideoLane.ts` | One lane for each call; puts all of this together |
| `pictureWire.ts` | The messages |

The lane and all it needs load when a call begins. So a screen takes its pictures and
words from `pictureStreams.ts` and `pictureTrouble.ts`, never from the lane: with
that the sign-in page would load all of it (`scripts/check-first-visit.mjs` says so).

**The own line.** A browser does not say how much still waits in a WebSocket. So
marks go along between the pieces of a picture (`wabidb-ping` with a number, the
Authority answers `wabidb-pong` with the same one). An answered mark says that
everything before it has arrived, and one that comes later than on a quiet moment
says how long a word waits now. Above 120 ms no piece goes out. When the answers
stay that late, three moments one after the other,
fewer bytes may be under way from then on. A lost packet holds everything up for one
trip, and then it comes in one go: that is one moment, and it changes nothing. A
line that is late now and then without any picture on it may be a little later
than that, as long as it has room for the usual voices (next section).
And when every answer takes longer for three seconds, with no picture in
the way, then the way itself has become longer: that is what counts as usual from
then on, and the pictures grow quickly again. A picture of somebody else counts as in
the way only when it was late itself. An Authority that never answers leaves
only the queue of the browser to look at.

**The line of whoever watches.** Every piece carries the clock of its sender
(`at`). When the pieces take longer than the quickest one did, and the Authority
answers late as well, it is this person's own line. Their app then says 0 (`room`),
until what is under way has come through. How fast it came says what the line
carries; the voices keep their part of that, and `room` says what is left for
pictures, in bytes a second. When the smallest picture has no room either, there
is none for 30 seconds, then one more try, then none for twice as long, two
minutes at most.

**From one moment to the next.** On a line that has just got weak those words come
as late as everything else, and all that goes out until then stands in line in
front of the voice. So in a call of two the app of whoever watches says about six
times a second which piece has come (`got`). When that is 0.4 seconds late no more
pieces go out until it comes. Pictures also begin slowly, with 12 kB a second and
twice that every half a second. In a room neither end can do that: there it takes
some seconds until the voices are on time again.

In a call of two the picture gives way as far as it takes. In a voice room or
group everybody gets the same pictures. There the Authority leaves out what one
line has no room for ("Leaving pictures out" above), the cameras first, then the
screens. For the others a camera stays at 480x270 with 20 pictures a second at
least, and a screen at 8 in full size. The app of the weak one says what is missing
and why, with a button to try it all the same (`WeakLineNote.svelte`). By itself it
tries again after half a minute, and after each try that was too much it waits
twice as long, 8 minutes at most, because each such try holds up the voices for
some seconds. The screens come first, then their sound, then the cameras, 20 seconds
apart. While the line has no room for the usual voices either (next section) there
are no pictures at all, unless the person asks for them. When that was over within
20 seconds, all of them are back after as long as it lasted.

An older Authority never answers `wabidb-pictures`. An app takes it for one when
three answers are missing, and an answer is missing only when the Authority has
answered a later mark: on a full line all of them wait behind the pictures. It goes
on asking once a minute. With such an Authority the pictures get smaller for
everybody, down to a floor: a camera of 320x180 with 6 pictures a second, a screen
with 4 in full size, because text has to stay readable for the others. Below that
floor the voices of the weak one still come late.

Nobody hears the words of somebody who only listens or was silenced in a voice room:
the Authority passes on nothing of theirs. So for them it leaves the pictures out in
a room of two as well.

**The sound of a shared screen** is as much as a voice and counts as a part of the
picture: it stops while there is no room for it beside the smallest picture, or when
words are 0.7 seconds late because of it, and for somebody who does without pictures
the Authority leaves it out as well.

**Words in `wabidb-media`** that the Authority passes on as they are. An older app
passes over them; one from late December 2026 reads the last two as "switched off":

| Word | |
|---|---|
| `at` on a piece of a picture or voice | When it was sent, by the clock of its sender. Not on the first two of a voice, which the Authority keeps |
| `ended: true`, no `source`, `ask: 'full'` | I have nothing to build on, send a full picture. `of` names one |
| the same with `room` | So many bytes a second may your pictures take on my line, 0 is none for now |
| the same with `room` and `without: [...]` | I do not get these at all, the Authority leaves them out: `room` is for the rest |
| the same with `got` | Your pieces up to this `at` have come. Only in a call of two |
| the same with `shows: [...]` | These pictures of mine are on. Said when one begins, to whoever comes, and every 10 seconds: somebody who does without them may never have seen one |
| the same with `voice: 'thin'` or `'full'` | There is room for thin voices only on my line, or for usual ones again |
| `weak: 'small'` or `'still'` on a picture | Why it is not what it should be |
| `again: true` on a picture | Nothing new in it, only for somebody who has none yet |
| `ended: true` with `source` and `goesOn` | It goes on in another shape: a phone was turned |
| `ended: true` with `source` and `why: 'line'` | No room for it for now |

What reaches the Authority in one go it may pass on in another order: each packet is
a task of its own there. That happens after every lost packet. So each word about a
picture carries `at` as well, and a piece that is older than the word that its picture
ends counts for nothing. A piece of a voice that is ahead (`seq`) waits up to 0.1
seconds for the ones before it.

A full picture goes out when somebody asks, and for apps that cannot ask every 3
seconds (camera), 8 (screen) or 30 (a screen on which nothing moves). On a weak
line that takes longer, ten times as long as one full picture needs there.

**Behind another tab** a page gets no animation frames and its timers come once a
second. A worker gives the beat instead. A shared screen is sent once a second there,
because nobody may count what is new on it.

What people see is in `wabidbPictureTrouble`: small, still, off, or nothing comes
although the camera is on. The tile of a picture shows it in a few words. A screen
that was left out from its beginning has no tile yet: then only the line above the
pictures says what is missing (`own:pictures`, `own:cameras`, `own:sound`).

**In a group a camera has two ways.** One that is on when two people meet in the call
goes through the Authority and straight from computer to computer as well. The
straight one is shown while that connection stands and brings pictures (`isDown` of a
`Call`, `buildWabidbAwareParticipants`). Between two homes without a call relay
(TURN) it comes about only when both have addresses that can be reached from outside,
as with IPv6. A camera that was off when they met goes only through the Authority. All
the words here are about the Authority's way, so they are not said at a picture that
comes straight, and the line above the pictures counts it as there (`straightWay`,
`cameraShows`).

The straight one gives way when the words of the others are late. In a group they come
through the Authority, so that way says when they are (`weak` of `serverWay`), and then
all straight pictures of this person give way at once. Two things are no reason: pictures
that the Authority's way has no room for, because the straight ones are the better ones,
and a slow answer at the beginning of the call, which a slow computer gives as well. There
two tries have to fail first. Nobody tries a picture on the line of somebody whose app asks
for thin voices. Somebody who is heard only straight is measured as in a direct call.

Checks: `madeUpCall.test.ts` holds whole calls over many lines in made-up time
(`frontend/test/madeUpCall.ts`), with the real lane, line, brakes and thin voice.
In real browser pages: `picture-holds-browser-smoke.mjs` and
`weak-line-browser-smoke.mjs` in `frontend/scripts/`. `slow-line.mjs` gives one
person a slow, long or dead line.

## The voice on one bar of signal (2026-12-30)

One bar of signal is about 50 kbit/s from a phone, 100 to it and 0.6 seconds there
and back. The usual voice takes about 120 kbit/s in `wabidb-media`, so it does not
fit, whatever the pictures do. There the voices are packed **thin**:

| | usual | thin |
|---|---|---|
| Opus | the encoder's own choice, 20 ms frames | 13 kbit/s, for speech, 60 ms frames |
| One packet | 40 ms | 120 ms |
| With all its words on the line | about 15 kB a second | about 4 kB a second |
| Pauses | go out like words | one packet a second. The last one before a word goes out in the same packet as the word |

`thinVoice.ts` decides that for a whole device, because all voices on its line wait
in the same row: its own, and those of the others.

- A call begins thin when the Authority needed more than half a second to let this
  person in.
- Words are late when the marks of `callLine.ts` come back 250 ms later than on a
  quiet moment. A second late for 0.6 seconds is too much, or a third of a second
  late for two. While there are pictures on the line these get more time, because
  they give way first; but 0.7 seconds late is too much at once.
- Then the own voice goes out thin, and the others are asked for thin ones
  (`voice: 'thin'`), again every two seconds while it holds, because somebody may
  have come later. Who hears that sends thin for 8 seconds from then on.
- As soon as words are on time one larger mark (3 kB) tries whether the line takes
  more. When it comes back about as fast as a small one, all voices are full again.
  When it does not, the next try comes a minute later, then two, four and eight. It comes
  at once when answers are back in well under the time they took at that try: that is
  another line. And a line on which nothing came at all for half a second only stood still,
  which is no reason to wait longer.
- The own words are not kept while nothing at all has come for 1.5 seconds, or while
  they would wait that long on the way out. The call then says "No signal right now",
  after three seconds when nothing comes and at once when nothing gets out. Whoever
  comes back is heard with what they say then. What the others said meanwhile waits at
  the Authority (128 packets) and comes first. When words still wait as long after five
  seconds, something big goes out over the same line, such as a file: then they go out
  late, and are held back again after half a minute at the earliest.

No word is lost at the change. The new encoder stands ready while the old one still
sends, and takes over at the end of one of its pieces: on the own weak line at once,
for somebody else's line in the next pause, after two seconds at the latest. Its first
packet says `goesOn: true`, and the listener's decoder goes on with the same player.
The numbers start at 0 again, and `pieceMs` in that packet says how long each one is.
The player keeps a larger reserve for thin voices.

An older app passes over `voice` and `pieceMs` and begins its player anew at the
change, which is a short gap. Its own voice stays as it is, and with the usual voice
of one other person one bar is full.

What this does not do:

- With two voices to hear at the same time one bar is full. More of them come late.
- One listener with a weak line makes the voices thin for everybody in the call. The
  Authority would need two sizes of a voice to choose from.
- Whoever only listens in a voice room, or was silenced, cannot ask for thin voices:
  the Authority passes on nothing they say. It leaves the pictures out for them all
  the same, but below about 240 kbit/s two usual voices are too much.
- The Linux app's own sound engine (`WABI_NATIVE_VOICE=1`) sends the usual voice
  only. It plays thin ones.
- A call from browser to browser has its own way ("The voice of a direct call on one
  bar of signal" above).

`weak-line-browser-smoke.mjs` holds a call of two on such a line, takes the signal
away and gives it back.

## Socket replacement and group readmission (2026-09-08)

SocketManager creates a **new Socket.IO object** on reconnect. Joining its media
room cannot repair a relay or video lane that still holds the old object.
`callSocketLifecycle.ts` is the import-light owner notification boundary:
disconnect/replacement notifies synchronously **before** listener removal;
readmission begins only after the current authoritative `init` is reconciled.
This does not depend on the optional offline queue. Roster snapshots and queue
dispatch no longer initiate media by themselves.

Established group and voice owners retire old peers/relay/video lanes locally,
preserve capture and user intent, and show reconnecting. Transient retirement
does not issue account-level HTTP leave: a delayed leave with an unchanged
membership revision could erase a replacement join. Screen sharing stops; its
picker is never reopened automatically. Pending initial group attempts cancel.

A fresh group owner sends correlated `call-initiate` with `rejoin: true` and the
**original** decimal `membershipRevision`. It waits for `group-call-started`
before constructing new-socket media. This path does not ring invitees and can
reconstruct empty ephemeral server state. Any membership revision change requires
new explicit user intent, conservatively including changes to other members.
An offline removal/re-add seen only as a final init cannot revive the old call.
Old owner controllers/identities stay retired across repeated reconnects.

Server `GroupCallParticipants` owns `account -> admitted socket IDs`, not an
account-only consent set. Account counts remain deduplicated. Relay/signaling/
recording admission requires the sending device's slot; a device leaving or
disconnecting removes only that slot. Participant-left is published on the last
admitted device's departure. Membership removal removes **all** account slots.
An unadmitted device or old socket disconnect cannot evict another admitted
device. These are ephemeral structures/wire preconditions, not postcard fields.
Persisted CallParticipant records remain account-level.

Primary and background voice readmit independently before transport construction;
recovery preserves microphone ownership, mute, session focus and volume. Explicit
primary leave removes one session, not all calls.

A direct call over the WabiDB relay joins the relay again over the new connection,
with the microphone and camera as they were, and shows reconnecting meanwhile. If it
is not back after 45 seconds it ends with a notice, and microphone and camera go off.
The two apps also send each other a sign every ten seconds; after about a minute
without one the call ends the same way, except when the other app is an older one that
never sends any. The app that hangs up says so over the relay too, so the other side
ends at once, also when the server was restarted and has forgotten the call. When the
Authority sees the account's last connection close, it still ends the call for the
other side at once, as above. A direct call from browser to browser does not depend on
this while it runs. When its other side hangs up after the server restarted, the app
that is left moves the call to the relay, if the plan has that route, hears nothing
there, and ends it after about a minute. Multi-device P2P negotiation still has its
separate legacy boundary; this does not claim a generalized multi-device P2P engine.

Sidebar subscribe/unsubscribe now use the same call owners (an explicit
listen-only join option), not raw presence commands with roster-triggered media.
Offline unsubscribe cancels retained local intent even between socket objects.
Voice actions are not durable queue work: enqueue refuses them and legacy rows
fail non-retryably. Recovery sends current transmit routing after admission.
Clicking Join while recovery is pending shares its operation; leaving the
focused call can transfer focus to a retained reconnecting session without
marking that session's media connected.

`audio-browser-smoke.mjs /__call_reconnect` exercises production owners and real
encoded audio with fixture network boundaries. Run the script without arguments
for all eight routes. See the active membership plan for actual results and limits.

Server-forced voice moves transfer socket ownership, primary/listener intent and
session controls before awaiting destination admission. The source relay, peers
and screen share retire immediately; its HTTP leave cannot block the move. The
destination uses the same cancellable readmission and transport fallback path as
reconnect, not a separate relay-only setup. A newer move/kick cancels the old
operation; stale joins cannot clear a replacement. Forced kicks use scoped voice
leave, preserving other calls and releasing capture when the last consumer ends.
Failed initial joins use that same teardown and must not leave a relay or
visible session behind.
Recovery reacquires ended microphone tracks only after fresh admission. Call
session transport labels use their own fallback outcome, not another session's
last write to the shared transport diagnostic. The `/__voice_ownership` headful
route covers these client races over the relay, and pins that community voice
makes no P2P offer (P2P-only join, Auto fallback, manual switch, watchdog). Its
fixture server does not certify moderator/breakout multi-device behavior or the
separate account-level persisted leave/rejoin race within one membership revision.

The embedded channel panel has independent **view** and **transmit** targets.
Second-click toggles the viewed session without focusing its microphone. Hang up
leaves the displayed session, including cancellation of retained voice/group
intent while offline; closing the panel leaves the call running. A stale ended
panel target falls back to the displayed live session for toggle behavior. What was
viewed is forgotten when the panel closes or a direct or group call begins: the bar at
the bottom, and its Leave, stand for the call this person speaks in.

Between the end of one Socket.IO object and the next one the app has none at all, for a
second or more. Leave, hang up, cancel and decline work there too: the media go at once,
and what the other side of a direct call has to hear waits for the next connection of
the same account on the same server (`sayItIsOver`).
Roster camera/screen badges use session-indexed feeds, never a global union by
account: one person can send different media to different calls. `/__call_panel`
mounts the production panel and roster to verify these boundaries, including
foreground group revocation while viewing a background voice call.

## Desktop and verification boundary

The actual native crate/config is at repository-root `src-tauri/`; the frontend
is shared with the browser. Its CSP permits the codec's WASM compilation and
blob decoder workers without general `unsafe-eval`. The standalone CodeMirror
build must also remain compatible with the installed Vite/Rolldown version.

Native media capability declarations are not proof that corresponding Rust
commands are registered. The current native crate does not implement a separate
microphone/DSP engine. Do not label browser processing as shipped native DSP.

**Linux desktop (2026-11-20).** The Linux webview is the system WebKitGTK. It
asks the shell before a page may use capture devices, and
`src-tauri/src/linux_media.rs` answers for the app's own origin; without that
every `getUserMedia` call is refused. None of the six distributions checked
(Fedora, Debian, Ubuntu, Arch, openSUSE, the GNOME runtime) builds WebKitGTK
with WebRTC, so there is no `RTCPeerConnection`: `effectiveChain` receives
`hasPeerConnection()` and leaves only the relay, and P2P calls, LiveKit and P2P
file transfer are refused with that reason. The engine advertises
`echoCancellation` but applies none, has no noise suppression or gain control,
shares screens without audio and cannot select an output device. A client
that falls from an SFU room to the relay may not share a media plane with the
LiveKit participants; that is unverified. Evidence, memory figures and the
native voice engine decision are in the
[Linux desktop media work record](../plans/2026-11-20-linux-desktop-media.md).

**Native voice engine (2026-11-21, opt-in, Linux desktop).** With `WABI_NATIVE_VOICE=1` the relay hands audio to the shell instead of the WebAudio graph: `crates/wabi-voice` captures and processes the microphone (echo cancellation, noise suppression, gain control), encodes the same Ogg Opus pages, and decodes, mixes and plays received pages. The page still owns admission, signalling, the socket, mute and deafen. Spatial position, the recording tap and device choice are not carried over. Design, evidence and limits: [linux desktop media](../plans/2026-11-20-linux-desktop-media.md), Step 3.

Synthetic headful Chromium tests exercise actual codecs, worklets, local ICE,
mute, replacement, DSP recovery, and receive handover under the desktop CSP.
They do not certify physical microphones/speakers, NAT/TURN, two authenticated
Wabi clients, or WebKitGTK/WebView2/WKWebView behavior. Those remain release
checks. SRT/native enhancement proposals are not the current media baseline.
