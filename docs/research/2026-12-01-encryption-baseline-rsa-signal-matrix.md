# Encryption baseline: the RSA news, and how Wabi compares with Signal and Matrix

- **Date:** 2026-12-01
- **Status:** research. It changes no product code. It feeds ADR-0002 (stage 2) and the direct DM design in [`docs/plans/2026-12-01-direct-dm-when-server-down.md`](../plans/2026-12-01-direct-dm-when-server-down.md).
- **Why it exists:** the owner asked whether Wabi's encryption is in the same ballpark as Signal and Matrix, after hearing that "RSA was just broken".

## Plain answer

1. **RSA-2048 is not publicly broken.** Two real things happened in 2026, plus a rumor:
   - In September the public factoring record moved from 829 bits (RSA-250, 2020) to 862 bits (RSA-260) and then 896 bits (RSA-896). Both were done with AI coding agents running the long-known number field sieve faster on GPUs. The algorithm did not get better.
   - In late November a rumor said an AI lab had broken RSA-2048. Nobody has published a proof.
   - What changed in practice: **RSA-1024 should now be treated as unsafe.** RSA-2048 and larger are still fine against ordinary computers.
2. **Wabi's encryption does not use RSA anywhere.** It uses elliptic curves (P-256), AES-256-GCM and SHA-256. A faster way to factor numbers would not affect it.
3. **The real long-term threat is a quantum computer, and it hits elliptic curves too.** A large enough quantum computer would break RSA and elliptic curves (P-256, X25519, Ed25519) alike. Someone can record encrypted traffic today and decrypt it later ("harvest now, decrypt later"). NIST's final IR 8547 (27 October 2026) deprecates all of these after 2030 and disallows them after 2035.
4. **Compared with Signal and Matrix:**
   - **Building blocks:** the same family and strength as Matrix's. Nothing weak or home-made.
   - **Protocol:** behind both. Wabi has no forward secrecy inside a key period and no key verification yet. Both gaps are already planned in ADR-0002 (stage 1, then stage 2 with MLS).
   - **Post-quantum:** behind Signal, which has it. Matrix does not ship it either.
5. **Recommendation:**
   - No emergency change for the RSA news.
   - Keep key verification (stage 1) first. It is the biggest real gap, because the server hands out everyone's keys.
   - Make a post-quantum hybrid a stated requirement of the MLS work (stage 2).
   - The new direct DM (server down) uses ML-KEM where both browsers support it.

## 1. What actually happened to RSA

| Date | Event | How sure |
|---|---|---|
| 2026-09-03 | RSA-260 (862 bits) factored by Eric Lu of Cognition, using its Devin agents | Secondary sources agree |
| 2026-09-19 | RSA-896 (896 bits) factored by Stephen A. Weis, using Claude to port the CADO-NFS factoring software to many GPUs. His write-up, as quoted, says it "does not impact the security of deployed RSA-2048 keys" | Listed on Wikipedia's RSA numbers table; secondary write-ups differ on the GPU count and compute |
| late Nov 2026 | Rumor that a frontier AI lab "may have cracked RSA-2048", spread by a post on X. No paper, no factored challenge number | No evidence published. Cryptographers quoted in coverage say there is none |
| 2026-10-27 | NIST IR 8547 final: quantum-vulnerable public-key algorithms (RSA, ECDSA, ECDH, EdDSA, at every strength) deprecated after 2030, disallowed after 2035. Replacements: ML-KEM for key agreement, ML-DSA and SLH-DSA for signatures. Symmetric algorithms such as AES are not affected | NIST PDF found; the details come from secondary summaries |

Why RSA-896 matters and RSA-2048 doesn't (yet): each extra bit makes the number field sieve slower, and 2048 bits sits far beyond 896. The 2026 records came from running the same algorithm more cheaply, not from a new one. The step that would break RSA-2048 is either a new algorithm, which nobody has shown, or a large quantum computer, which nobody has built.

## 2. Where Wabi uses public-key cryptography

Read from the code on `main` (2026-12-01).

| Area | What it uses | RSA? | Exposed to a future quantum computer? |
|---|---|---|---|
| DM and group encryption (`wabi-e2ee-v1`, `frontend/src/lib/e2ee.ts`) | ECDH P-256 to wrap a per-room AES-256-GCM key for each device; ECDSA P-256 signatures; HKDF-SHA-256 | No | **Yes.** Wrapped room keys and recorded traffic could be opened later |
| Login sessions | JWT with HMAC-SHA-256 and a server secret (`jsonwebtoken`, default header) | No | No (symmetric) |
| Passwords | bcrypt, default cost (12) | No | No |
| TURN credentials | HMAC-SHA1 time-limited credentials (the usual coturn scheme). HMAC-SHA1 is still sound as a MAC | No | No |
| Backup archive integrity | HMAC-SHA-256 | No | No |
| 1:1 calls on the direct route, and the direct DM | WebRTC DTLS with ephemeral ECDHE. The bundled Chromium uses an ECDSA P-256 certificate | No | **Yes**, for recorded traffic |
| HTTPS to the Authority | Terminated by the operator's reverse proxy or tunnel; the Authority does not run TLS itself | Depends on the operator's certificate | Depends on the proxy. Modern browsers and large CDNs negotiate a hybrid post-quantum key exchange; not verified for any Wabi deployment |

**Operator note:** the certificate in front of an Authority should be ECDSA P-256 or RSA of at least 2048 bits, with 3072 preferred for long-lived keys. RSA-1024 should be replaced now.

## 3. Wabi next to Signal and Matrix

Signal and Matrix facts are from their own publications where linked. Where this session could not open a page, the row says so.

| Property | Signal | Matrix (Olm / Megolm) | Wabi today (`wabi-e2ee-v1`) | Wabi after ADR-0002 stage 2 (MLS) |
|---|---|---|---|---|
| Key agreement | X25519 combined with a post-quantum KEM (PQXDH) at session start | Curve25519 (Olm, between devices) | ECDH P-256 wraps one room key per device | MLS DHKEM (P-256 or X25519) |
| Signatures | XEdDSA on Curve25519 | Ed25519 | ECDSA P-256 | Ed25519 or ECDSA, by ciphersuite |
| Message encryption | AES-256 with HMAC-SHA-256 | AES-256 with HMAC-SHA-256 | AES-256-GCM | AES-GCM or ChaCha20-Poly1305 |
| Forward secrecy (old messages stay safe if a key leaks) | Per message (Double Ratchet) | Per message in Olm; in Megolm a leaked session key exposes later messages in that session, not earlier ones | **None inside a key period.** One room key covers every message until the next rekey | Yes, MLS's design goal |
| Healing after a compromise | Yes, the ratchet heals | Olm yes; Megolm only when the session rotates | Only at the next rekey (membership change) | Yes, on MLS updates and commits |
| Post-quantum | **Yes.** Hybrid at session start (PQXDH) and continuously since October 2025 (SPQR, the "Triple Ratchet", using an incremental ML-KEM-768 "braid") | No, not in the specification. Community and government work exists (a vodozemac post-quantum wrapper for Brazil's MSG GOV, 2026) | **No** | **Possible, not decided.** See §4 |
| Key verification | Safety numbers and QR codes | Cross-signing, verified with emoji or QR | **None yet.** Fingerprint code exists, no screen. ADR-0002 stage 1 | Cross-signing (ADR-0002 answer 1) |
| What the server sees | Sealed sender hides who sent a message | The homeserver sees room membership and event metadata | Who talks to whom, when, and message sizes | Same as today |
| Independent review | Formal analyses and audits, many academic papers | Published audits of its libraries (vodozemac) | **Internal reviews only** (ENCRYPTION_STATUS) | Outside review is stage 3 |
| Web client | No web client, on purpose | Element Web has the same limit as Wabi's browser client: the server delivers the code | The server delivers the browser app (ENCRYPTION_STATUS reason 3) | Same; desktop and terminal can do better |

### What that means in plain words

- **Building blocks:** same ballpark. P-256, AES-256-GCM, HKDF and SHA-256 are standard, NIST-approved choices, and Wabi uses them through the browser's own WebCrypto, not hand-written cryptography.
- **Protocol:** behind both, in ways the project already knows and has planned. No forward secrecy inside a key period means a stolen room key opens every message in that period. No verification means a dishonest server could add its own device to a conversation unnoticed. Stage 1 fixes verification; stage 2 (MLS) fixes forward secrecy and healing.
- **Post-quantum:** behind Signal, level with Matrix. This is the one gap the RSA news should make us think about, but RSA has nothing to do with it: the threat is a quantum computer, and it threatens Wabi's elliptic curves exactly as much as it threatens RSA.
- **Most important today:** verification. A future quantum attacker is hypothetical. A server that hands out the wrong key is something an operator could do now.

## 4. Post-quantum: what is available now

| Piece | State on 2026-12-01 | How it was checked |
|---|---|---|
| MLS post-quantum ciphersuites | IETF working-group draft `draft-ietf-mls-pq-ciphersuites` defines ML-KEM and hybrid ML-KEM + X25519 / P-256 suites; no IANA code points yet | Datatracker listing via search |
| mls-rs (Wabi's chosen MLS library, ADR-0003) | Its AWS-LC crypto provider has a `post-quantum` feature (ML-KEM, and an X-Wing combiner of ML-KEM with X25519). The feature depends on `aws-lc-rs/unstable` | Read `mls-rs-crypto-awslc/Cargo.toml` and `src/lib.rs` from GitHub in this session |
| OpenMLS | Supports an X-Wing ciphersuite (0x004D, no IANA code point) | Vendor blog via search |
| Browser WebCrypto ML-KEM | **Chromium 158** (bundled with this repo's test tooling) exposes `ML-KEM-768`, `encapsulateBits` and `decapsulateBits`, plus X25519 and Ed25519. **Firefox 157** has it behind `dom.webcrypto.encapsulation.enabled`. **Safari:** not found | Chromium: run in this session on localhost. Firefox: MDN release notes via search. Safari: no source found |
| Unit-test runtime | Bun 1.4.4 has ML-KEM-768 and X25519; Node 22.23 does not | Run in this session |

**Recommendation for stage 2:** state "a hybrid post-quantum ciphersuite (ML-KEM-768 with X25519 or P-256)" as a requirement of the MLS work. Then spike whether mls-rs's `post-quantum` feature runs in the desktop app and the terminal client. In the browser, ML-KEM would come from WebCrypto where the engine has it. This is a proposal for the owner, not a decision made here.

## 5. Recommendations, in order

1. **No emergency change for the RSA news.** Nothing in Wabi uses RSA. Operators should not run RSA-1024 certificates.
2. **Keep stage 1 (key verification) first**, as already decided. It closes the largest gap that can be exploited today.
3. **Add a post-quantum hybrid requirement to stage 2 (MLS).** Owner decision; see §4.
4. **Direct DM when the server is down:** sign the setup codes with the existing device keys and add an ML-KEM-768 layer inside the connection whenever both browsers support it. Say plainly in the app when one side cannot. Designed in the linked plan.
5. **1:1 calls on the direct route** inherit the browser's DTLS, which is classical. That is the same position as Matrix calls. Revisit when browsers offer post-quantum DTLS.

## Could not be checked in this session

- The primary text of Weis's RSA-896 write-up, and the exact wording of NIST IR 8547's tables (secondary summaries used).
- Signal's SPQR blog beyond its introduction (secondary coverage agrees with it).
- Current Matrix roadmap pages for post-quantum work.
- Safari's WebCrypto ML-KEM status, and whether Chrome ships ML-KEM by default to all users or only in the version bundled here.
- Whether any browser negotiates post-quantum key exchange in WebRTC DTLS.

## Sources

- RSA-896 record: [Crypto Briefing](https://cryptobriefing.com/rsa-896-factored-ai-assistance-public-record/), [Wikipedia: RSA numbers](https://en.wikipedia.org/wiki/RSA_numbers), [Wikipedia: Integer factorization records](https://en.wikipedia.org/wiki/Integer_factorization_records)
- The RSA-2048 rumor: [The Vig Post](https://vigpost.com/ai-rsa-encryption-break-rumor-what-is-confirmed/) (secondary)
- NIST IR 8547 final: [NIST PDF](https://nvlpubs.nist.gov/nistpubs/ir/2026/NIST.IR.8547.pdf), [Help Net Security](https://www.helpnetsecurity.com/2026/10/28/nist-post-quantum-cryptography-migration-roadmap/)
- Signal: [Signal Protocol and Post-Quantum Ratchets](https://signal.org/blog/spqr/), [Triple Ratchet paper, ePrint 2025/078](https://eprint.iacr.org/2025/078)
- Matrix: [vodozemac issue analysis, Feb 2026](https://matrix.org/blog/2026/02/analysis-of-reported-issues-in-vodozemac/), [matrix-spec issue 975](https://github.com/matrix-org/matrix-spec/issues/975), [Matrix Conference 2026 talk on a vodozemac PQC wrapper](https://cfp.2026.matrix.org/matrix-conference-2026/talk/TZ8ZYX/)
- MLS post-quantum: [draft-ietf-mls-pq-ciphersuites](https://datatracker.ietf.org/doc/draft-ietf-mls-pq-ciphersuites/), [Post-Quantum OpenMLS](https://cryspen.com/post/pq-openmls/), [mls-rs](https://github.com/awslabs/mls-rs)
- Browser ML-KEM: [Firefox 157 release notes](https://developer.mozilla.org/en-US/docs/Mozilla/Firefox/Releases/157), [Chrome: client-side encryption with WebCrypto](https://developer.chrome.com/docs/modern-web-guidance/guides/security/client-side-encryption)
