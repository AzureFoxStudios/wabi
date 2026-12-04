# Direct DM when the server is down ("Talk directly · not saved")

- **Date:** 2026-12-01
- **Status:** stage 1 built on `claude/gifted-allen-tfldnd` and verified as described at the end. Not merged, not deployed.
- **Security background:** [`docs/research/2026-12-01-encryption-baseline-rsa-signal-matrix.md`](../research/2026-12-01-encryption-baseline-rsa-signal-matrix.md).

## Goal

When a person's Wabi server cannot be reached, two people who already talk in an encrypted DM can keep talking: text only, straight between their two devices, with nothing saved anywhere. When either of them closes it, it is gone. When the server comes back, nothing from it is copied into the conversation.

This is a fallback for an outage, not a second messaging system. It does not change how DMs normally work, and it does not move any data between servers.

## What the server normally does, and what replaces it

| Job | Normally | With the server down |
|---|---|---|
| Hold messages for someone offline | The server | Not done. Both people must be online with the app open |
| Say which keys belong to whom | The server hands out device keys; each app pins the ones it has seen (`e2ee.ts`, `pinDevice`) | The pinned keys already on each device |
| Let the two apps find each other and swap setup messages | The server relays them | **The people carry them**: two short codes, pasted by hand |

## How it works

1. Each person sees a notice in the DM: "Can't reach the server". It offers "Talk directly".
2. One person creates a code. It holds their app's connection details and is signed with their device key. They send it to the other person any way they can: a text message, another messenger, or by showing it.
3. The other person pastes it. Their app checks it and makes a signed reply code, which goes back the same way.
4. The first person pastes the reply. The two apps connect directly, set up an extra encryption layer when both can, and the chat opens.

### Conditions

- **Encryption:** a 1:1 DM that uses experimental encryption, and both devices have exchanged at least one encrypted message. That is when each app pins the other's device key. Group DMs and server-readable DMs do not get the button in stage 1.
- **App:** the app must still be open, or must open without the server: the desktop app, an installed app, or a browser that visited before (the service worker caches the app).
- **Engine:** a web engine with WebRTC. The Linux desktop app (WebKitGTK) has none, so it cannot use this.

## The codes

A code is `WABI-DIRECT-1:` followed by base64url of a deflate-compressed JSON object `{ "p": <payload JSON string>, "s": <signature> }`.

| Field | Offer | Reply |
|---|---|---|
| `v` | 1 | 1 |
| `k` | `"offer"` | `"answer"` |
| `dm` | The DM's channel ID | Same |
| `from` | `{ u: sender user ID, d: sender device ID }` | Same, for the replier |
| `to` | The other person's user ID | The offerer's user ID |
| `sdp` | WebRTC offer, all candidates included (no trickle) | WebRTC answer |
| `iat`, `exp` | Issued at; expires 10 minutes later | Same |
| `n` | 16 random bytes | — |
| `oh` | — | SHA-256 of the offer's payload string |
| `pq` | Whether this app can do ML-KEM-768 | Same, for the replier |

**Signature:** ECDSA P-256 with SHA-256, using the device signing key the app already has. The signed bytes are `wabi-direct-link-v1|` followed by the exact payload string. The other signatures in `e2ee.ts` start with `wabi-e2ee-v1|` or `wabi-room-key-v1|`, so a code signature can never pass as a message or room-key signature, or the reverse.

**Checks on a received code, all required:**

- The prefix is right, and the size is within limits, before and after decompressing.
- The version and kind are the expected ones, and `dm` is this conversation.
- `to` is me, and `from.u` is the other person in this DM.
- It was not issued more than 2 minutes in the future, it has not expired, and it lives at most 15 minutes.
- The SDP has a SHA-256 DTLS fingerprint and only a data channel (no audio or video).
- The signature verifies against the **pinned** key for `from.u`/`from.d`. An unknown device is refused: the code cannot be checked, so it is not trusted.
- For a reply: `oh` matches the offer this app is waiting on.

**Why this stops a man in the middle.** The SDP carries each browser's DTLS certificate fingerprint, and the signature covers the SDP. Someone who passes the code along cannot swap in their own connection without breaking the signature. The browser then refuses a DTLS peer whose certificate does not match.

**Replay.**
- Codes expire.
- A reply only fits the one offer it names (`oh`).
- Each attempt uses a fresh connection with a new certificate, so an old offer points at a certificate no longer in use.

## The connection

- **WebRTC data channel**, reliable and ordered, encrypted by DTLS with ephemeral ECDHE keys. The certificate is explicitly ECDSA P-256 (`RTCPeerConnection.generateCertificate`), never RSA.
- **ICE servers:** the app's configured STUN servers (`getStunServers`): the operator's own STUN, plus Google's public STUN only in builds made with `VITE_ENABLE_GOOGLE_STUN=true`. A STUN server learns the public IP address of whoever asks it.
  - If the operator's STUN runs on the same machine as the Wabi server, it is down too. Then only devices on the same network, or with public addresses (often IPv6), can connect.
  - TURN credentials come from the Wabi server, so there is no TURN while it is down. Two phones on mobile data will usually fail to connect.
- **Extra post-quantum layer.** It is used when both codes say `pq: true`. The flag is signed, so it cannot be stripped.
  1. The offerer makes a fresh ML-KEM-768 key pair and sends the public key inside the DTLS channel.
  2. The replier encapsulates and sends back the ciphertext.
  3. Both derive keys with HKDF-SHA-256. The input is the ML-KEM shared secret; the salt is SHA-256 of the two signed payloads; the info names the protocol and both roles.
  4. Each direction gets its own AES-256-GCM key. The nonce is a direction tag plus a counter that must go up by exactly one, and the additional data names the protocol and direction.
  5. Each side's first sealed frame is a confirmation. If it does not open, the connection closes with "The connection could not be secured."

  Reading a message then needs both DTLS (classical) and ML-KEM broken, which is the same layered idea as Signal's hybrid. Without the layer (one app lacks ML-KEM), messages are protected by DTLS only. The chat says so.
- **Limits:**
  - A message is at most 4,000 characters.
  - A frame is at most 64 KB.
  - A peer that sends malformed or out-of-order frames is disconnected.
- **Rendering:** messages show as plain text. No links are fetched, no media loads, nothing is translated, and nothing is forwarded. This is the same rule as encrypted DMs (`privacy/contentEgress`).
- **Storage:** none. Messages live in memory and are cleared when the chat ends. The smoke test checks that no message text reaches `localStorage` or IndexedDB.

## What it protects, and what it does not

| Who | Result |
|---|---|
| Someone who carries a code (an SMS provider, another messenger) | Learns the sender's IP addresses and that a direct chat was set up. Cannot impersonate either device or read the chat |
| The network | Sees an encrypted connection, its timing and sizes |
| Someone recording now who gets a quantum computer later | Cannot read it when the ML-KEM layer is on. Can, in principle, when it is off |
| A STUN server, when one is used | Learns your public IP address |
| A Wabi operator who handed out a wrong key **before** the outage | Same limit as encrypted DMs (ENCRYPTION_STATUS reason 2). The chat shows both device fingerprints, so two people can compare them; real verification is ADR-0002 stage 1 |
| The other person | Can screenshot or copy what you write. "Not saved" is about storage, not about who can read it |
| A compromised device | Not protected |

## Wording (design contract §9)

| Place | Words |
|---|---|
| Notice in the DM | "Can't reach the server" · "You can still talk to {name} directly while you're both online. Nothing is saved." · button "Talk directly" |
| Dialog title, retention chip | "Talk directly" · "Live only · not saved" |
| Privacy chip | "Experimental encryption", tooltip "Not independently verified." |
| Before any code is made | "Connecting directly shows each of you the other's IP address, and so does a code. Codes work for 10 minutes and only for {name}." |
| Facts | Route "Direct (peer-to-peer)" · Their device {fingerprint} · Your device {fingerprint} · Post-quantum layer "On (ML-KEM-768)" or "Off: one of your apps does not support it" |

Never "secure", "private" or "end-to-end encrypted" without "experimental".

## Stages

1. **This change:**
   - Code swap by copy and paste, text only, in 1:1 encrypted DMs.
   - Browsers and desktop apps with WebRTC.
   - The ML-KEM layer where both engines have it.
2. **Next:**
   - A QR code of the code, and in-app scanning, so two people in one room never retype or forward anything.
   - Group DMs: one direct link per pair, or a small mesh.
3. **Later, native apps only:**
   - Automatic discovery on the same Wi-Fi (mDNS), with the same signed codes exchanged automatically.
   - The Linux desktop app needs a transport that does not depend on WebRTC.
4. **Not planned:**
   - Automatic connection across the internet with no server. It needs a meeting point. A public DHT is ruled out by the swarm-transfer proposal. Using another Wabi server would cross the "multi-server is not federation" boundary (AGENTS.md rule 10). Either one is an owner decision.

## Verification for stage 1

Run on 2026-12-01 in this session, in the bundled headful Chromium 158 under Xvfb.

- **Unit tests** (`bun test src/lib/directDm`, 32 passing):
  - `directDmCodes.test.ts` covers:
    - tampering with the description, the post-quantum flag, the expiry or the device;
    - expiry and clock skew;
    - the wrong conversation, person or kind;
    - unknown devices and forged signers;
    - signatures without the direct-link prefix;
    - offer binding;
    - extra fields, audio or video in the description, and size caps, including a decompression bomb.

    A mutation check removed the signature, expiry, person and size checks one at a time; each removal made tests fail.
  - `directDmDeviceKeys.test.ts` covers the `e2ee.ts` helpers. They never create an identity, an unpinned device is `unknown-device`, and a pinned key's signature verifies only under the direct-link prefix.
  - `directDmCrypto.test.ts` covers real WebCrypto ML-KEM-768:
    - both directions open, and a side cannot open its own frames;
    - replayed, skipped and reordered frames fail;
    - changed bytes fail;
    - keys are bound to the signed transcript;
    - inputs of the wrong size are refused.
- **Browser smoke** (`frontend/scripts/direct-dm-server-down-smoke.mjs`, passing, also added to the core browser smokes workflow): two accounts exchange one encrypted message each way, then the disposable Authority is stopped.
  - Both see the notice.
  - Bob's tampered copy of Alice's code is refused with a reason.
  - The real codes are swapped through the dialog fields, and Copy code is checked against the clipboard.
  - The chat opens on both sides with the ML-KEM layer on. Each side's "Your device" fingerprint matches the other's "Their device".
  - Messages go both ways.
  - Neither page's `localStorage`, `sessionStorage` or IndexedDB contains the message text.
  - After the Authority restarts, the dialog says the server is back, and the conversation's history still holds only the two earlier encrypted messages.
  - Ending the chat clears it, and the other side is told.
- **Not covered:** two real networks, NAT traversal without TURN, phones, the desktop apps, and browsers other than the bundled Chromium. The smoke turns off Chromium's mDNS hiding of local addresses (`--disable-features=WebRtcHideLocalIpsWithMdns`) because this sandbox cannot resolve mDNS names. Real devices on one network resolve them normally.
