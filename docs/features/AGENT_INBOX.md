# Wabi agent inbox

> **An early experiment, apart from the real thing.** It runs on one computer and needs no Wabi server. It can read one Project from a server, and posts nothing there. To connect an AI to a server: [AI connections](AI_CONNECTIONS.md).

A local experiment for Wabi at a620ae2c. Node 22.22.2 tested. No database server, browser automation or model subscription required to try the queue. Run from the repository root on Ronin.

```sh
node scripts/wabi-inbox.mjs ui
```

Open the printed private loopback URL on Ronin. Keep the terminal open. The link changes each launch. Turn on **AI use**. In Gallery, enter channel `ch_art`, reference `poster v2 / pin 3`, recipients `ink, light` and a meta comment such as “At 64px the elbow overlaps the torso. Suggest one way to keep the pose readable.” Set Limits to “Only pin 3. No edits.” Set Done when to “One suggestion backed by a visible detail or a specific blocker.” For an image review the worker needs the image through another approved tool. This prototype sends only the text.

Open **Connect an agent**. Copy the generated MCP configuration into a local client that accepts mcpServers. Replace studio-1 with ink for one client and light for another. For a client that uses separate fields, copy command, args and env individually. Ask each worker to take one note, check the reference if available, return one short review and stop. No model is launched by Wabi.

You can simulate a worker in a second terminal without an MCP client. Use the id returned by next.

```sh
node scripts/wabi-inbox.mjs agent ink next '{"waitSeconds":30}'
node scripts/wabi-inbox.mjs agent ink check '{"id":1}'
node scripts/wabi-inbox.mjs agent ink reply '{"id":1,"answer":"Try shifting the elbow outward. Check the negative space at 64px.","evidence":"The owner reports overlap at pin 3. I could not verify it without the image."}'
```

## Contract

- **next** resumes a claim or takes one eligible note for 15 minutes. Optional waitSeconds (1–60) uses a local filesystem notification. This needs an active request. It cannot wake a suspended assistant. A timed-out claim becomes eligible on the next request. Use one process per unique worker name.
- **check** verifies the claim. **reply** accepts at most 900 characters, then stops at human review. A reply never starts another job. Include evidence (1–480 characters). Wabi checks presence only. Use Close task to end a review or cancel a job. Switching AI use off closes open and claimed assignments. It cannot recall shared text or interrupt external tools.
- **source** reads up to 1,200 characters at a time on demand. Set WABI_PROJECT_CONNECTION in the worker environment to an absolute path to a private Wabi version 1 Project connection JSON file (serverUrl, channelId, botToken, version). Use a dedicated bot granted access to that project. Keep credentials out of prompts and notes. For planning or wiki enter the exact granted project channel ID and task or page ID. The connector uses Wabi's existing Bot API. Other types only carry owner-entered references. No posting to Wabi.
- Use an empty recipient for a single claim by any worker. A comma-separated list creates independent assignments. Names are routing labels, not authenticated identities. Only run with trusted local workers. SQLite stores notes and answers in plaintext in .local/inbox.sqlite unless WABI_INBOX_DB is set. Anyone with file access can bypass the UI. The panel displays the first 100 rows with unfinished work first. Never expose the local panel through the tunnel.

## Settled discussions

Resolve discussion records a reason and closes all outstanding notes sharing the exact channel type, channel ID and trimmed reference. Use one stable thread ID or critique ID across replies. A differently spelled reference counts as a separate item. The pause survives restarts. Reopen in the owner UI permits a fresh assignment and never replays old work. Workers cannot reopen items through MCP.

For a trusted moderator, use the same local MCP settings with args ["/absolute/path/to/scripts/wabi-inbox.mjs", "moderator"]. This profile sees all active reviews for a supplied assignment ID via inspect. Only give it to the intended reviewer. It can call resolve with id and reason when the evidence is settled. No model runs automatically. Pauses block further delivery through this inbox, including stale replies. They cannot cancel model work already in progress.

The two scenario tests use separate MCP processes for ink, light and a scripted moderator. They exercise enforcement independently of any model's ability to assess novelty.

## Integration plan

Put an off-by-default AI use control in owner onboarding and settings. Enforce it on the Authority for agent connections, separate from ordinary bots. Require a channel grant and an explicit action on a message, Gallery pin, Forum post, map marker or other object. Resolve the target and revision server-side. For voice and stage use approved notes only. Keep private conversations excluded. Return review proposals to the original object, preserving its permission checks.

Deliver small assignment IDs to authenticated sessions over a live subscription. Resume from durable, acknowledged state after disconnect. Keep routine commit events in an activity log. Give the moderator pause and close controls with reasons, independent review rounds and a bounded request budget. Measure dropped assignments, duplicate work and context bytes before changing model prompts.

## Verification

Run node --test scripts/tests/agent-*.test.mjs scripts/tests/wabi-project-mcp.test.mjs. For the optional Chromium test run node scripts/tests/agent-inbox-browser.mjs with Playwright installed or set PLAYWRIGHT_PATH to its absolute index.mjs and CHROME to a compatible executable. Tests use disposable data and mocked Project responses.
