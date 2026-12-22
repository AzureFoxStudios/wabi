# Connecting an AI to a Project

Codex, Claude or ChatGPT can read and change one Project's cards and wiki. Wabi
serves the connection itself. Nothing else has to be installed or hosted.

## How it goes

1. The server owner opens the Project, then **Connect AI**, picks the AI app and
   types their Wabi password. Wabi makes and names everything else.
2. **Copy invite** gives a message to use or send. It holds an address, no secret.
3. The person who gets it follows it: one command for Codex, or an address to
   paste in Claude's or ChatGPT's connector settings. **Other** gives the address for
   any app that can add an MCP server, such as Hermes or Claude Code.
4. Their browser opens Wabi. They sign in as themselves if needed and press **Allow**.

Any member of the Project can press Allow. Guests cannot. **Remove** in the same
place ends access for everyone who used that connection.

Claude and ChatGPT on the web open the address from their own servers, so they
need a Wabi with a public https address. Codex also works with a private one.

## What the server keeps to

| Rule | Where |
|---|---|
| Nothing is served at `/mcp` until an owner makes a connection. | `api/ai_connect.rs` |
| Making one needs the owner's password from the last two minutes. | `create` |
| The AI works as its own bot, one per app and Project. Nobody is given that bot's key. | `create`, `mcp` |
| The bot rules for cards and wiki apply unchanged: the tools call the same handlers. | `api/ai_tools.rs` |
| A sign-in works only while the member who allowed it is still in the Project, not banned and not signed out everywhere. This is checked on every request. | `member_still_allowed` |
| Each write also needs that member to be able to write: not timed out, rules accepted, and not changing a page that outranks them. | `api/ai_tools.rs` |
| Rotating or disabling the bot ends the connection. | `live_connection` |
| A Project marked as a human space takes no new connection and no new Allow. A connection made earlier is refused every card and wiki page until the Project is an AI space again. | `refuse_human_space`, `channel_access.rs` |
| While the owner has paused all bots, every tool answers that bots are paused. The sign-in stays and works again after the resume. | `auth_extractor.rs` (`admit_current`) |
| `<data_dir>/ai_connections.json` holds hashes of sign-in tokens, never a token. Sign-ins survive a restart. | `ai_connections.rs` |
| Access tokens last an hour. Refresh tokens last 60 days and work once. | `ai_connections.rs` |

Each Allow is written to the bot's audit log as `ai_allowed` with the member's id.

## The case the Allow page is for

Allow gives access to the program that started the sign-in, not to the person who
presses it. So someone could start a sign-in and send its link to a member.

- **Return to a program on a computer** (`http://127.0.0.1:PORT/…` or
  `http://localhost:PORT/…`): the approval goes to the computer of the person who
  pressed Allow, so the sender gets nothing.
- **Return to claude.ai or chatgpt.com**: the approval returns through the member's
  browser to that site. Those sites are expected to tie a sign-in to the browser
  that started it; Wabi cannot check that. The page names the site and warns that
  someone else's link would give them access.

No other return address is accepted. An approval fits one sign-in, works once and
lasts a minute. Other sites cannot show the page in a frame.

## Limits

- One Project per connection. The owner's plan for one connection that covers a
  whole server (2026-12-22) can use the same invitation and Allow page.
- People who use the same connection share its bot, so their AIs' changes show
  under one name.
- The separate helper (`helpers/wabi-project`, [guide](PROJECT_PLUGIN.md)) still
  works. It suits a worker that has to run without anyone signing in. The app no
  longer makes its connection file; the guide gives the two server calls that do.

## Checked so far

Codex 0.177.4 signed in for real against a disposable server on 2026-12-22. Claude
and ChatGPT have not been tried: their return addresses are the ones the owner's
separate connectors already use, and the sign-in steps are the same. Merged into `main` and
live since 2026-12-22; no human security review has been done. The rules about human
spaces and about the pause of all bots are newer: they are on the branch
`claude/bold-pasteur-gfch5s` only.

## Tests

`core/crates/wabi-server/tests/ai_connections_contract.rs` walks the whole sign-in and
its refusals. `frontend/scripts/project-ai-connection-browser-smoke.mjs` does it in a
real browser against an empty server, with Codex itself when `WABI_E2E_CODEX` is set.
