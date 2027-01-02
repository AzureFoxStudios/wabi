# First-time set-up for the owner, who may let guests in, and deleting a voice room

> **Replaced on 2 January 2027** as the first thing an owner sees: a new server now sets itself up in nine small
> pages (`frontend/src/lib/firstSteps/`), with nothing made before the last press. The eight parts below stay in
> Settings › Admin › Rules overview, "Review set-up choices", and never open by themselves.

22 December 2026. Built on branch `claude/owner-walkthrough`, from the audit branch at `ccbd515`. Merged
into the audit branch at `fea8973` on 23 December: not in `main`, not live. Task records: `docs/audits/evidence/2026-12-authz/results/round8-build-order.json`
(`dash-one-control-per-rule`, `g1-*`, `ob-*`, `g3-*`).

The owner's words: "an onboarding "here's all the shit with admins what do you want user who's setting up
this wabi?"", "separate into different tabs so people know how many things there are for a first time setup
and understand this is all a one time thing unless they go back", "owner decides if admins can do owner-y
things", and, about deleting a voice room that holds a text room, "we actually delete it."

## What a person notices

- The owner of a brand-new server sees **First-time set-up** right after the first sign-in: six numbered
  parts, each of which can be saved, kept as it is or skipped. After Finish or Skip it never opens by
  itself again. Admin › Rules overview has a button **Review set-up choices** for the owner.
- Settings › Admin has a switch **Admins can turn guest access on**. It is off: only the owner lets guests
  in. Admins still close guest access.
- Admin › Storage has a switch for bots that download files by fingerprint. The server had the rule
  already; no screen could change it.
- Deleting a voice room deletes every room inside it, and the question before it says how many and what
  stays on the server.

## A. One control per rule

`frontend/src/lib/serverRulesControls.ts` names, for every rule, the one file that changes it and where
that file is shown. `serverRulesControls.test.ts` checks it against the source: one reachable place for each
control, none on the Rules overview, and no other file that saves the same setting, except those listed with
a reason. The listed ones are the first sign-in screen (who can join) and the set-up walkthrough.

## B. Who may let guests in

`guest_access_opening` in `admin_policies.json`: `{adminsMayOpen, changedBy, changedAt}`. Only the owner
changes it, without a password (as the task record has it). Only a saved `true` counts: nothing saved, a wrong
value or an unreadable file means the owner alone.

The rule sits in the one route that saves the join setting. An admin's save is refused (403, nothing
written, no guest signed out) only when all three hold: the saved setting takes no guests, the new one does,
and the switch is not on. The comparison and the write happen under the same lock, on the same file, so the
owner's "off" cannot be overtaken. Invite only, Closed, guests off and raid mode stay with every admin.
Ending raid mode early also stays with them; when guest access was on before, guests can join again.

An admin who closes guest access with a notice can no longer take that back: opening is the owner's.

## C. The walkthrough

### Who sees it, and when

`server_center.json` gets one field, `ownerSetupPending`. The server sets it once, when the first account
claims a new server. Missing reads as false, so a server that was already set up is never interrupted.

- `GET /api/server-center/reception` carries `ownerSetupPending` **for the owner only**. For everybody else
  the field is left out, not `false`: they are not told that there is such a thing. (The record had `false`.)
- `POST /api/server-center/owner-setup/done` clears it. No sign-in: 401. Anybody but the owner, bots and
  guests included: 403, and nothing changes. It changes no rule.

The app opens the walkthrough when the owner's answer says so, in place of the Admin pages, so there is one
thing on screen. Nothing else in the app waits for it. **Skip set-up** and **Close set-up** close it at once;
the "done" is sent afterwards, and when it fails the app only says that the screen may appear once more.
Changing to another saved server closes it. If the rules cannot be read, it says so, offers to try again and
to skip.

### The parts

| Part | Rules | Saved by |
|---|---|---|
| Admins | act on other admins; delete channels; word filters on what admins write; call helper machines | each rule's own route |
| Moderators | who handles reports | its own route |
| Guests | who may turn guest access on; own picture and banner; look-alike names | each rule's own route |
| Bots and AI (since 23 December) | what a room is for AI accounts until it is marked; who may mark rooms; download a file by fingerprint | each rule's own route |
| Rules | the existing editor for the rules members read | its own Publish button |
| Roles | the existing editor for community roles | its own Save button |

One table says which rule has a step, with the exact body for each choice and which choice needs the owner's
password: `core/crates/wabi-server/tests/fixtures/owner_setup_recipes.json`. Its `noStep` half gives the reason
for every other rule of the overview. Server tests send each body to the real route; app tests compare the
app's own copy with the file. A new rule fails the app test until it has a step or a reason.

A choice starts on what holds now. Only what the owner changed is sent, one request for each rule. When a
change needs the password it is asked once for that part and checked before anything is saved, so a wrong
password means nothing was saved. If a later request fails the screen names what was saved and what was not.
Before saving, the rules are read again: when one of them was changed meanwhile (a second device), nothing is
saved and the owner sees the new value first.

### Defaults that are not the strictest choice

`server_rules_owner_strict.json` holds what the server does for each rule when its file cannot be read. It is
taken from the real route. A default that differs gets the sentence "This default is not the strictest
choice", with the stricter one named. Today there are seven: who may add call helper machines, who handles
reports, word filters on what admins write, guests' own pictures, what unmarked rooms are for AI accounts,
who may mark rooms, and bot downloads.

For word filters the server falls back to "a match is refused". The third choice, "the same as for members",
is not simply stricter: it can time out an admin but lets a filter that only marks a message do just that.
So the screen names "a match is refused" as the stricter choice.

### Human spaces and AI spaces (23 December, branch `claude/relay-two-hours`)

The owner's words: set-up is "admins making a human space and ai space that you can change". Two
questions were added to the Bots part, now "Bots and AI": what a room is until somebody marks it, and who
may mark one. The defaults stay as they were (AI space; the owner and admins). They stand together in one
part, not in Admins, because the second makes no sense without the first. The first is saved at
`PUT /api/server-center/ai-spaces-default`, so a step in the table has either a `policyKey` or a `route`.
Admin › AI asks before it changes unmarked rooms and counts them; the set-up shows the same consequence
beside the choice, without the count, and saves only when the owner presses the button.

## D. Deleting a voice room

`DELETE /api/channels/{id}?preserve_children=true` is refused (400, nothing changes) when the room is a voice
room and any room is inside it. The older refusal for breakout rooms keeps its own words. Without
`preserve_children` nothing changes: the room and every room below it go. Who may delete does not change.

Both questions before a delete count the rooms at every depth, also for a folder (which counted only the
rooms directly in it), and say that files already shared by link still
open and that a copy stays in the server's storage and backups.

## Choices made without asking

1. The set-up takes the place of the Admin pages instead of standing beside their menu: one thing on the
   screen, and no click in that menu can lose what was typed.
2. The parts are a list on the left (above, on a phone), not a row: the words beside each part need the room.
3. A short sentence explains each rule; the rule page's own long explanation is one press away. A warning
   that matters for a choice is shown in full as soon as that choice is picked.
4. Two things were built already and are used as they are: the switch rows of the Rules overview work
   (`policySwitch.ts`) carry the guest switch, and the channel-deletion switch was in one place only.
5. The words before a room is deleted were English only in the sidebar. They are in all three languages now.
6. The "restore from an older backup" case is not handled in any special way: the owner may be offered the
   set-up once more, and one press ends it.

## Found on the way

- **The desktop app could not save anything that asks for the password again.** Its page is another origin
  and the server did not allow the header with the password proof there. Any switch with a password was
  concerned, not only the ones here. One line in the server, with a test.
- The set-up first stayed open when another saved server was chosen: it was drawn anew for that server. A
  browser check found it. The Admin area now closes it.

An independent reviewer then tried to break it, and these were repaired:

- "Close without saving these", pressed while a part was being saved, let the rest of that part go on being
  saved. Closing now stops everything not sent yet, and while saving the question says that what was already
  sent may be saved.
- On a slow connection the set-up could take the screen from an owner who had started to type. What they do is
  now noticed until the server has said who they are, not only until its first answer.
- The one-control test missed a second control that used a shared switch, or that wrote the route another way,
  and it did not check the rules that are not saved as a policy. It does now.
- The password typed on the bot download switch stayed in its field when the app moved to another server
  address without a reload. That row is now drawn anew, as the ones beside it already were.
- The set-up closes when the server or account changes; it now says so.
- Words: the present value is marked after another device changed it; the summary says that admins can change
  the rules for members and the roles too; two messages named a cause that was not certain; a folder's
  question counts the rooms inside its rooms.
