# Wabi TUI

Full-screen terminal client for **admin / power users**.

It looks like the web app does: hairlines instead of boxes, one accent, the
selected row filled. Five screens, by number, `Tab` or mouse:

| Screen | Key | Purpose |
|--------|-----|---------|
| Chat | `1` | Channels (grouped by category), messages, compose |
| Users | `2` | Directory; new passwords and lockouts for admins |
| Server | `3` | Health, connection, admin stats, privacy contract |
| Logs | `4` | What this app has done since it started |
| Lore | `5` | Lore repos (channel = repo) browser |

## Build / run

```bash
cargo build -p wabi-tui --release
./target/release/wabi-tui

# or
cargo install --path core/crates/wabi-tui
wabi-tui
```

First run asks for a server URL, then a login. Credentials are kept in the
config file below; an expired session drops the token and re-prompts.

## Live updates

Realtime via Socket.IO (`● live` in the footer): new messages, typing
indicators, instant sends. If the socket is down, the client falls back to
polling the active channel (`○ checking for news`) without manual action.

## Config

`~/.config/wabi/config.toml` (mode `0600`)

```toml
server_url = "https://wabi.example.org"
username = "ronin"
# token is written after login
fps = 20          # UI redraw target; e-ink try 1–5
poll_secs = 3     # active-channel message poll (fallback when live is down)
theme = "ink"     # see Themes
```

Env overrides: `WABI_TUI_FPS`, `WABI_TUI_POLL_SECS`, `WABI_TUI_THEME`.

An idle screen is drawn once a second at most, however high `fps` is; `fps`
sets how quickly keys and news appear.

## Themes

`ink` (default), `paper`, `violet` and `contrast` are the web app's Wabi Ink,
Daylight, Midnight and High Contrast. `indigo`, `ember`, `forest`, `slate` and
`mono` are this app's own. `eink` is black on white with no tints.

`:theme <name>` switches at once and remembers it.

Terminals that do not announce 24-bit colour get the nearest of their 256.
`WABI_TUI_COLOR=true` or `256` overrides the guess.

## Size

From 120 columns the channel's facts stand beside the conversation. Below 72
one pane shows at a time: `Enter` opens the channel, `h` goes back to the list,
`Space` goes on to the facts.

E-ink quick preset inside the app: `:eink` (2 fps, 8s poll) or:

```bash
WABI_TUI_THEME=eink WABI_TUI_FPS=2 WABI_TUI_POLL_SECS=8 ./target/release/wabi-tui
```

## Keys

**Global**

| Key | Action |
|-----|--------|
| `Tab` / `1-5` | Switch screens |
| `:` | Command palette: `Tab` completes, `Enter` runs |
| `l` | Sign in |
| `r` / `F5` | Refresh current screen |
| `?` | Help |
| `q`, `Ctrl+C` | Quit |
| `Esc` | Close a dialog, a file preview or a message being written |

The mouse works too: click a tab, a channel, a person, a repository or the
message line; the wheel scrolls. Hold `Shift` to select text with the terminal.
Pasted text lands where you are typing, line breaks included, and waits for
`Enter`.

**Chat**

| Key | Action |
|-----|--------|
| `j` / `k` | Channels (Direct pinned on top, then categories) |
| `Enter` | Open the channel and load it again |
| `i` | Write |
| `PgUp` / `PgDn`, `End` | Older, newer, newest messages |
| `Space`, `←` / `→` | Next pane (channels / messages / about) |
| `/` | Start `:filter …` |

**Users** (admin/owner)

| Key | Action |
|-----|--------|
| `j` / `k` | Select user |
| `p` | Set a new password for them. It is permanent, it signs them out, and it asks for your own password |
| `c` | Clear their sign-in lockout |

After a restart the app knows whether you are the owner. An admin who is not the
owner has to sign in again (`l`) before these two appear: the server tells the
role only at sign-in.

**Server**

| Key | Action |
|-----|--------|
| `s` | Switch server URL |
| `o` | Sign out, here and on the server |

**Lore**

| Key | Action |
|-----|--------|
| `j` / `k` | Repos (left) / files (right) |
| `Space`, `h` / `l` | Cycle focus panes |
| `v` | Read the selected text file (≤64 KiB); `j` / `k` and `PgUp` / `PgDn` scroll |
| `r` | Refresh repo state |

## Commands (`:`)

```
:chat :users :server :logs :lore
:filter <text>     channel name filter
:ufilter <text>    user filter
:goto <name>       jump to channel
:login             open the login form
:theme <name>      colours; Tab completes the names
:fps <n>           UI FPS (0.2–60); e-ink 1–5
:poll <secs>       chat poll interval
:eink              2 fps + 8s poll preset
:lore new <name>   lore channel + repo in one step (admin)
:lore push <dir>   stage a local folder into the repo (1 commit)
:lore import <git> import a git repo/url (admin)
:lore health       lore addon status
:refresh :logout :help
```

## What the TUI shows honestly

- **E2EE rooms are not decrypted here.** This client holds no room keys.
  Messages in operator-blind rooms render as a placeholder, the chat header
  carries an `E2EE` mark, and the About pane shows the server's own privacy
  facts for the channel (retention label, `server-readable` vs
  `operator-blind E2EE`). Retention labels are labels — a short retention is
  not confidentiality.
- **Failed sends stay failed.** An optimistic message that the server
  rejects is tagged `[not sent]` until you resend; confirmed sends are
  reconciled against the server copy in place.
- **Surfaces the terminal can't host** (voice, stage, whiteboard, wiki,
  forum, gallery, planner, incident, reception) say so instead of rendering
  a fake empty stream. Lore channels deep-link into the repo browser.
- The Server screen renders the member-visible **privacy contract** from
  `GET /api/privacy` when the server provides it.

## Debug

Logs go to `$TMPDIR/wabi-tui.log` (not stderr).

```bash
RUST_LOG=debug ./target/release/wabi-tui
tail -f /tmp/wabi-tui.log
```

## Status

- Login + bearer auth, live Socket.IO feed with automatic poll fallback
- Channels grouped by category (`position`/`parentId`), Direct pinned on top
- Messages: send with optimistic echo + server reconciliation, typing
  indicator (in and out), unread counters
- Users directory; admin: stats, reset password, clear lockout
- Lore repo browser: create/push/import/preview
- Privacy contract display (server-wide + per channel)
- Not in the TUI (by design, for now): presence, history paging beyond the
  initial window, edit/delete/reactions/pins/threads, DM creation, and any
  E2EE cryptography
