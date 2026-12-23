# Rules overview: one page that lists every rule of the server

22 December 2026. Built on branch `claude/rules-overview`, from the audit branch at `1784d5a`, and merged
into the audit branch the same day. Not in `main`, not live. Task records: `docs/audits/evidence/2026-12-authz/results/round8-build-order.json`
(ids `dash-server-rules-route`, `dash-ui-rules-*`, `dash-server-rules-{privacy-safety,feature,addon}-rows`,
`q40-*`, `q17-*`).

## What a person notices

- Admin › **Rules overview** (owner and admins only) lists the rules of the server: what holds now, what
  a new server starts with, who may change it, and a link to the page where it is changed. The page
  changes nothing.
- Admin › Branding has a switch **Show the Reference Desk before sign-in**. It is on unless switched off.
- Admin › Moderation has a switch **Moderators can handle reports**. It is on unless the owner turns it
  off. Moderators keep reading every report and adding comments either way.

## A. The list

`GET /api/admin/server-rules`, in `core/crates/wabi-server/src/api/server_rules.rs`. The guard is
`admin_auth`, the same as the other admin routes: 401 without a person's sign-in (a bot key and an AI
connection's token are not one), 403 for a guest, member or moderator.

One row: `id`, `group`, `state`, `value`, `default`, `values`, `range` (numbers only), `whoMayChange`,
`youMayChange`, `home`, and when they apply `count`, `until`, `blockedBy`. Every word is a short code; the
app has the sentences in its three languages. No name, account, chat id, address or filter word is sent.

**The value comes from the code that enforces the rule**, called at that moment. Where the check had no
function of its own, one was taken out of it and both now call it: `sign_up_rule` (sign-up),
`office_tools`, `boosters::is_on`, `runtime_flags` (add-ons).

| `state` | Means | `value` is |
|---|---|---|
| `ok` | the setting was read, or nothing is saved | what holds |
| `malformed` | the file reads, this one setting does not | what the server does then (the strict side) |
| `unreadable` | the file it is in cannot be read | what the server does then; `refusing` when it refuses; `null` when it cannot be known |

The answer is 200 in all three cases, so the owner always gets the page.

`blockedBy` holds what a reader must know beside the value: `raid_mode`, `desktop_host`, `join_mode`,
`server_center_unreadable` (why "on" lets nobody in now), `set_on_server_machine`, `not_in_this_build`,
`applies_after_restart` (add-ons), `word_filters_off` (private chats are let in, but nothing is checked), and
`statement_only` (analytics and external processing: members are
told this, and nothing in the server acts on it).

**What is not a row** is in `elsewhere`, with a reason: `not_enforced`, `content`, `per_item`,
`server_machine`. The page shows it under "Also set elsewhere".

### Adding a rule

1. Add one `rows.push(...)` in `read_rules` in `server_rules.rs`, with the function that enforces it.
   (Not a rule? Add one line to `ELSEWHERE` with a reason.)
2. Run `UPDATE_SERVER_RULES_EXAMPLE=1 cargo test -p wabi-server --test server_rules_contract example`
   and look at the change in `tests/fixtures/server_rules_fresh.json`.
3. Add the words to `rules_overview` in `en.json`, `es.json` and `th.json`: `rule_<id>`, and
   `value_<id>_<code>` unless the general `value_<code>` fits.

Three checks fail until that is done: `every_setting_has_a_row_or_a_reason` (a setting is saved that the
page does not know), the comparison with the example, and the words check in
`frontend/src/lib/serverRulesOverview.test.ts`.

The first check reads the setting names out of the code itself: the keys `/api/admin/policies/{key}`
accepts, the fields of `server_center.json`, `lore_roles.json` and `ai_spaces.json`, the switchable
add-ons, and the list of files a copy of the server carries. A new one of any of those fails it.

## B. The Reference Desk before sign-in

`reference_desk_visibility` in `admin_policies.json`: `{beforeSignIn, changedBy, changedAt}`. The owner and
admins change it, the same people who write the desk.

| Saved | A visitor gets the desk |
|---|---|
| nothing | yes, as today |
| `true` / `false` | yes / no |
| a value or file that cannot be read | no |

`GET /api/public/frontend-app-metadata` is the only place that serves the desk. When a visitor may not
have it, every field starting with `desk` is left out. People signed in, guests included, always get it, so
the app now sends its sign-in with that request. Name, icon, banner and colour stay public.

Uploaded desk pictures can still be opened by anyone who has their link while plain file links work, and by anyone signed in who has it otherwise; the screen says so.

## C. Who handles reports

`report_handling` in `admin_policies.json`: `{moderatorsHandle, changedBy, changedAt}`. Only the owner
changes it. No password: "on" is the default. Nothing saved: moderators and admins. Unreadable: admins only.

Under "admins only" a moderator gets 403 for taking, resolving, dismissing or acting on a report. They
still see every report and can comment; a comment no longer moves the case to "being handled". The list
answer says `youMayHandleReports`, so the screen never guesses from a role word.

It stops nothing outside reports. Whether "admins only" should also stop moderators ending a timeout from
a profile is an open question to the owner; until then the answer is no.

Saving the setting takes the lock the reports are changed under, and each of those changes asks again once
it holds the lock. So when the owner reads "Saved.", nothing a moderator sent earlier still lands.

## What the independent review found

No leak and no row that said something else than the server did. Eight smaller things, each proved with a
test or in a browser and repaired: a moderator's waiting change could land after "admins only" was saved; a
late answer from before the sign-in took the desk away in the app; the same in an open inbox; the overview
showed the old value for up to half a minute after a change in Settings; the keyboard lost its place on the
new switches; four sentences were not true in every case; "word filters in private chats: on" did not say
that the filters themselves were off; and each switch asked the server twice.

Left as it is: an admin cannot turn boosting off while a higher rank or another admin is boosting. The row
says "the owner and admins change it"; the page of that switch explains the exception.

## Added when it was merged

The branch was built beside three others that each brought settings. The first check above named what was
missing, and these were placed: `look_alike_names`, `channel_deletion` and `word_filters_for_admins` are
rows (all three the owner's); the switch for bots in one private chat and who may send a person direct
files belong to "each person's own settings"; deleted chats and the log of staff actions are not settings.

## Choices made without asking

1. The setting names are read from the source by the test instead of moving them into one list, so this
   branch does not collide with the others that add a name.
2. `elsewhere` comes from the server and not from the app (the record had it in the app): one place to edit.
3. "Refusing" is shown for word filters in private chats when `server_center.json` cannot be read (the
   record said "not known"): the server does refuse those messages. How long report snapshots are kept
   comes from memory, because that is what the server uses.
4. The numbers for AI conversations are four rows with real numbers.
5. Payments has two more outcomes than the record: guests let in although members are not, and "off" when
   the list of roles lets nobody in.
6. Two rows more than asked: what unmarked rooms are for AI accounts, and "Guests may change files" in Lore.
7. Settings used to be drawn inside the part of the screen that the Admin area replaces, so no link in
   Admin could open it. It now opens on top.
8. When `server_center.json` holds `[]`, the server reads that as "nothing saved" and so does the page.
   Nothing about that was changed here.
9. "Member-AI settings" do not exist on this branch: a member's AI is their own sign-in to a connection
   the owner made. The page names that under "Also set elsewhere". When such a setting is built, the first
   check above asks for its row.
