# Optional local Lore reference reader

This separate Node 24 stdio server exposes only read_lore_pin. It does not add Lore access to the hosted connector or change any Wabi permissions.

## Operator setup

Use an already authorized Wabi bot and one approved Lore room. Outside the repository, create an owner-readable connection file using the version 1 Project configuration and an explicit pins array. Do not give the model access to this file. Example with placeholders:

```json
{
  "version": 1,
  "serverUrl": "https://example.invalid",
  "channelId": "ch_460",
  "botToken": "replace locally",
  "pins": [{
    "revision": "replace with the exact cached Lore revision",
    "path": "core/crates/wabi-server/src/api/standby.rs",
    "start": 2,
    "end": 4,
    "sha256": "replace with the independently verified full-file SHA-256"
  }]
}
```

Launch `node scripts/wabi-lore-pins.mjs --connection /absolute/private/file.json`. Pass channelId, revision, path, start and end in each call. The path must use ordinary ASCII project components. Revision IDs must have 40 or 64 lowercase hex characters. A GitHub commit does not establish the corresponding Lore revision. Read-only mirrors and missing cached revisions cannot be resolved.

Approving a pin authorizes the reader process to download the pinned file and its current counterpart to compare their content. Each download is capped at 1 MiB. The model receives at most 80 approved lines with an 8192-byte JSON text limit, plus metadata. A stale flag indicates different full-file contents, even for changes outside the selected range. No current text is returned as fallback. The server checks room and file access each call. Changing the policy file invalidates in-flight reads. No response cache, local checkout lookup or execution is involved.

## Verification and handoff

Run `node --test scripts/tests/wabi-lore-pins.test.mjs`. The test starts the stdio command, supplies a loopback Wabi fixture with the checkout's standby source, and exercises repeated reads, drift, scope and revocation. Its revision label is a fixture. The test makes no claims about a live Lore cache or token savings.

For a card handoff, record the following in its notes.

- State the acceptance test, prior decisions and unresolved questions.
- Include the room, exact Lore revision, file path, inclusive line range and verified file hash. Never include credentials.
- List changed files, checks and results, and outstanding blockers.

A live trial still needs independently verified pins and authorized bot access. For a matched benchmark use the same bug and checkout in isolated runs, compare search and full conversation against approved snippets, and verify both fixes with the same tests. Record input split by cached and uncached tokens, output, reported reasoning tokens when available, tool calls, elapsed time and test outcome separately. Do not infer plan quota from bytes or token counts.
