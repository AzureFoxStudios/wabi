# Server policies: storage and enforcement

The Rust server does not implement the old Node policy registry. A settings
editor is only an effective policy control when the runtime consumes the same
value. Do not infer enforcement from a successful configuration save.

## Payment access

Payment access has one authority: WabiDB's payments policy index under
policy:payments_access. Both administrative routes and payment creation use
api/payments/access.rs; saves go through the existing
WabiStore command → event → projection acknowledgement.

| Endpoint | Shape |
| --- | --- |
| GET /api/admin/policies/payments_access | {key, config, defaults} |
| POST /api/admin/policies/payments_access | Raw policy object → {config} |
| GET /api/payments/access | {success, policy, actor} |
| POST /api/payments/access | {policy} → {success, policy} |

The actor is evaluated by the server, including account authentication, actual
RBAC membership, guest permission and user blocks. The client must not replace it
with “a token exists, therefore creation is allowed.” The create endpoint
re-evaluates access; the UI snapshot is not an authorization credential.

The policy contains enabled, allowGuest and allowedRoleNames. An explicitly empty
role list stays empty; it must never silently restore a permissive default.
Omitted input fields retain the route's defaulting contract. Malformed supplied
types are rejected, not coerced into permission.

Policy role names match the actor's lower-case names exactly: owner, admin, mod,
member and guest. The actor derives mod from the server's Moderator membership;
this does not mean a saved policy string Moderator or moderator matches mod.
Saved-row reads preserve existing strings, while explicit saves trim and
lowercase submitted names. The editor preserves inactive legacy/custom strings,
shows them separately, and requires explicit review before a save could normalize
one into a grant. It never silently drops names or treats unknown names as active.

### Existing installations

1. A saved WabiDB policy wins.
2. Only if that record is truly absent, read an explicitly saved payments_access
   entry in data-dir/admin_policies.json.
3. If neither exists, preserve the already-enforced payment default (enabled).
4. A malformed/unreadable existing record is unavailable, not an absent record.
   Access/create fail closed. A valid explicit admin save can repair the canonical
   value without deleting the legacy file.
5. Only an authenticated administrator may persist a legacy import. Public and
   ordinary member reads do not mutate WabiDB.
6. Import and both save routes share an AppState-local mutex; a delayed import
   cannot overwrite an explicit save.

No postcard record, domain event or projection encoding is extended by this
migration. The old JSON key is retained for recovery, but is not a second authority.

## Other configuration

The generic non-payment Admin policy routes still use admin_policies.json.
Branding has real consumers: the public frontend metadata/launch-page responses.
Its editor reads the published value, owns an unpublished draft and waits for a
successful save before claiming publication. The file store reads the same file
as public consumers, replaces it atomically after writing/syncing a unique
same-directory temporary file, and propagates storage errors. Corrupt content
must not be overwritten as an empty default map. Unix also syncs the directory.
A post-rename sync failure is an uncertain outcome, not proof that nothing changed.
Boot HTML caches the loaded policy content, not a separately sampled filesystem
mtime; replacing a policy with the same timestamp must still refresh branding.
Artwork uploads remain drafts. Closing the editor cancels its upload owner, and
the upload deadline includes response-body consumption. Failed or uncertain
uploads/publications do not become successful status messages.

The following historical configuration forms have no corresponding Rust runtime
enforcement and are not exposed as working Admin controls:

- upload_limits and download_limits role/global policies;
- community_node_access and community_node_announcements;
- Node thread-pool/runtime-tuning controls.

Existing configuration and compatibility APIs are retained; removing an editor
does not delete saved data. The actual request-body limit in app_router.rs is
separate from per-file or per-role upload enforcement. In particular, resumable
upload admission and cumulative chunk accounting require their own security
review; this UI work does not certify those paths.

Authentication admission policy is a separate outstanding boundary: its current
file loader can fall back to default admission when the file is unreadable or
malformed. The payment fail-closed guarantees above must not be generalized to
every historical policy loader.

## One list of every rule

On the branch `claude/rules-overview` only (22 December 2026), not in `main` yet.

`GET /api/admin/server-rules` (`api/server_rules.rs`) lists every setting that decides who
may do what, for the owner and admins, and changes none. Each value is asked from the
function that enforces it, never from a second reading of the file. Settings that are saved
without being enforced (the three forms above, the word filters' flag room and donations)
are named there with that reason. A new setting has to get a row or a reason: a test reads
the setting names out of the code and fails otherwise. How to add one:
[the design](../plans/2026-12-22-rules-overview.md#adding-a-rule).

Every rule has one control in the app. `frontend/src/lib/serverRulesControls.ts` names it, and
its test checks the source: one reachable place for each control, none on this page, and no
other file that saves the same setting. The exceptions are listed there with a reason: the first
sign-in screen (who can join) and the set-up walkthrough, which also shows two editors a second
time (the rules for members, and the role list without the switch between admins).

### Set-up walkthrough

On the audit branch only (23 December 2026), not in `main` yet. The owner of a new server is taken
to it after the first sign-in: numbered parts with a count, in place of the Admin pages.

| Part | What it offers |
|---|---|
| Admins | act on other admins; who may delete channels; word filters on what admins write; who may add call helper machines |
| Moderators | who handles reports |
| Guests and names | who may turn guest access on; look-alike names; guests' own picture and banner |
| Bots | whether bots download a file by its fingerprint |
| Rules for members | the editor of Admin › Moderation |
| Roles | the community roles of Admin › Roles |

- The count is the number of parts this server offers. The word beside a part (saved, kept, not
  saved yet) is only for this opening and is stored nowhere.
- Every rule is saved through its own owner-only route, one request each. A password is asked once
  for a part and names the rules it is for; it is checked before anything is sent. When something
  fails, the screen says what was saved and what was not.
- The two editors save through the routes they always used. Every admin can use those elsewhere, so
  the walkthrough adds no power. Everyone who signs in can read the rules for members, and so can
  whoever runs the server machine. In the app only the owner makes an admin; the server's settings
  file can name admins too.
- `ownerSetupPending` in `server_center.json` says that it is still to be offered; missing reads as
  no. Only the owner is told, and only the owner clears it, with
  `POST /api/server-center/owner-setup/done`. It opens until Finish or Skip, and after that only
  from "Review set-up choices" on the Rules overview.
- It does not cover every rule. `owner_setup_recipes.json` in the server's test fixtures says for each
  rule how it is saved, or why it has no step.

**Defaults that are not the strictest choice.** The screen says so and names the stricter one, which
is what the server does when that rule's file cannot be read (`server_rules_owner_strict.json`):

| Rule | Default | Stricter |
|---|---|---|
| Call helper machines | the owner and admins | the owner alone |
| Reports | moderators, admins and the owner | admins and the owner |
| Word filters on what admins write | not checked | a match is refused |
| Guests' own picture and banner | on | off |
| Bot downloads by fingerprint | on | off |

**A new rule** that only the owner sets gets an entry in `owner_setup_recipes.json` and a place in
`frontend/src/lib/ownerSetupWalkthrough.ts`, or a written reason in `noStep`. Tests on both sides fail
until then.

## Human spaces and AI spaces

Built on 22 December 2026, on the branch `claude/bold-pasteur-gfch5s`: not in `main` yet. Not tried with a real AI connection.

`<data_dir>/ai_spaces.json` says which community rooms AI accounts may open. An
AI account is an account in the bot registry, the owner's own bots and the
Project assistant's bot included. It never decides anything about a person.

- Each room is a human space, an AI space, or has no mark of its own. A room
  without a mark follows the voice room it sits in, if that room or one above
  it is marked; a folder does not count. A voice room whose parent is gone is
  closed until it is marked itself. (For people such a room, or one in a loop of
  voice rooms, is closed to everyone. The owner still sees it in the room list,
  to move or delete it.)
  Otherwise it follows the server-wide
  choice, which is "AI space" until the owner changes it.
- The owner can always mark a room and change it back. Admins can while the
  owner's setting "admins may mark rooms" (`ai_space_marking` in
  `admin_policies.json`) is on. It is on until the owner turns it off, and off
  when that file cannot be read.
- Only the owner changes the server-wide choice.
- Private DMs and groups, folders and the Welcome room can never be marked.
- A missing file means nothing is marked. A file that cannot be read means every
  community room is a human space for AI accounts. Changes are refused then
  (503) and the file is not written over. The owner can repair it, or reset it in
  Admin › Channels: the unreadable file is kept as `ai_spaces.json.bad-<seconds>`,
  every room follows the server again as an AI space, and chat, forum posts and
  reactions from before the reset stay hidden from AI accounts. Everything else,
  such as wiki pages and cards, becomes readable to AI accounts let into a room.
- A repair by hand hides the same: the first good read after a failed one saves a
  new cut-off for every room that is open to AI accounts. An empty
  `ai_spaces.json.damaged` beside the file remembers the failure across a restart
  until then. Put a repaired file in place in one step (write it under another
  name, then rename it): a half-written file counts as damaged.
- A room that opens hides everything already written in it, also when the
  server's clock went back meanwhile and "now" is earlier than that. The one
  exception is a repair by hand after such a clock change, which only uses the
  time of the repair; the owner's reset has no such gap.
- A change on disk is read at the next request; no restart is needed.
- The last 500 changes are kept in the file with who made them and when
  (`GET /api/server-center/ai-spaces-changes`, owner and admins). Each time a room
  closes or opens, by a mark, the server-wide choice, a move or a reset, each bot
  in it gets an `ai_space_closed` or `ai_space_opened` line in its log.
- Moving a room out of a human voice room never opens it: the room keeps the
  mark as its own, and that is recorded with who moved it. Moving a room into one
  closes it, so only someone who may mark rooms can do that; for others the move
  is refused. While the file cannot be read, no room moves into or out of a voice
  room. Moves between folders are never affected.

The rule is enforced in `channel_access::require_access`, before the checks a
person also passes. To an AI account that was never let into a human space, the
room answers like one that does not exist. What it covers is in `docs/SECURITY-MODEL.md`.

## AIs that answer each other

On the branch `claude/bold-pasteur-gfch5s` only: not in `main`, not live. Not tried with real AI models.

Two keys in `admin_policies.json`, both changed by the owner only, without a password, in
Server Center › AI. Admins read them.

| Key | Fields | Nothing saved | Unreadable or malformed |
|---|---|---|---|
| `bot_wake` | `ownerBotsWakeEachOther` | on | off |
| `ai_conversation_limits` | `chainDepth` and `floorPosts` (1 to 100), `roomPostsPerMinute` and `serverPostsPerMinute` (1 to 600) | 10, 10, 6, 30 | 1 each |

- They matter only in a community room that has its **own** mark "AI space". A room that is
  an AI space because it follows the server, or a voice room, is not marked. This is the one
  place where the two differ.
- A mark set before this was built counts. Admins may set marks while `ai_space_marking` is on.
- The settings are read at each such answer, before the message lock. No restart is needed.
- What the limits count, and what a restart does, is in `docs/SECURITY-MODEL.md` and in
  [the design](../plans/2026-12-22-ai-to-ai-talk.md).

## Extending a policy

Trace the editor, endpoint, canonical storage, runtime consumer and reload/replay
behavior before adding a control. Validate the contract at the boundary, await
persistence/application, enforce on the server, and test denial and failed writes.
Do not introduce another JSON store for a WabiDB-owned policy.

Admin headers-based handlers use the shared account-access authentication boundary,
then the required owner/admin or step-up check. Refresh, pre-auth, scoped Lore and
step-up credentials are not ordinary account access tokens. See the
[API skill](../../.agents/skills/wabidb/wabidb-api-handlers/SKILL.md) and the
[active Admin verification log](../plans/2026-09-08-full-frontend-polish.md).
