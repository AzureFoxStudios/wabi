# Synthetic playtest evidence rehearsal

This developer fixture runs a disposable Redot scene and gives two independent deterministic Node workers the same ordered samples. It is offline. The workers are stand-ins for AI reviewers. No model calls, credentials, Wabi access, dock, browser, desktop capture, microphones or game input are involved.

## Reproduce

Use a trusted Linux Redot 26.3 stable editor (85e520394) and Node 24. Run from the repository root with a new output directory.

```bash
export REDOT=/absolute/path/to/redot
node scripts/playtest-evidence/run.mjs --consent-fixture ./relay-evidence
node --test scripts/playtest-evidence/test.mjs
```

The flag authorizes this generated fixture only. Never treat it as consent from another person. The harness runs only the bundled project in a temporary home and deletes that working copy. The requested output directory retains review.json and five small binary PPM files. Review locally and remove the directory when done. No upload occurs. Without REDOT the engine integration test skips, so require five passing tests for a rehearsal.

## What to inspect

- The build ID is a SHA-256 digest of the engine version and hashes of the three exact game files. Every sample and finding names the same build and scene. This local identity is independent of Git and Lore revisions.
- The sprite displays a 64 × 36 RGB game surface. Redot serializes only that surface, a fixed warning code and the runner's state. No screen capture API is used. Times are simulated at 60 Hz. Four periodic samples and one pickup sample consume at most 34,560 raw pixel bytes. The captured process output is capped at 64 KiB.
- The harness replays the recorded run through in-memory subscriptions. Inspect history for rendering going offline after two samples, missing three and catching up before review. Each worker receives a separate copy. Compare receipts for matching evidence IDs. Workers terminate after replying. The final observer list must be empty.
- At 300 ms the gameplay worker detects a lost point and the rendering worker reports the corresponding game warning. The matching project, build, scene, tick and issue produce one pending draft with two reviewers. At 500 ms the rendering worker finds the runner missing in the actual RGB sample. Open tick-30.ppm beside tick-15.ppm or tick-45.ppm to compare. The test independently checks saved pixels and file hashes.
- Review each pending draft against its evidence ID. A human may accept, merge or reject it manually. If separately authorized, use the existing Wabi project review or card workflow for accepted findings and attach only approved material. No decision or commit is automatic.

## Boundaries

This is a fixed synthetic scenario. It uses a simulated project, local grants and recorded catch-up. It does not authenticate users, establish live AI subscriptions, persist review decisions, verify model judgement or prove permission enforcement in Wabi. Worker threads are trusted fixture code, not a sandbox. Previously delivered copies cannot be recalled. A live trial would require named authorized reviewers, an approved build, explicit participant consent, runtime status and stop controls, revocation checks, retention limits, and separately verified project access. No production behavior is changed.
