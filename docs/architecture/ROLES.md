# Roles

**Status (2026-11-27):** the role list below is implemented. Artist, Developer, repository (Lore) roles and service roles are **not** yet folded into it; see "Not yet unified".

## The one role list

A server has one role list, shown under Admin, Roles:

1. **Staff ranks, fixed:** Owner, Admin, Moderator. A person has at most one. They are given in People and can never be self-picked. They live with the account (`highestRole`, the RBAC projection).
2. **Listed roles, the server's own:** for example "Strawberry Crew" or "Banana Jammers". Admins create, rename and remove them; removing a role takes it from everyone who holds it, so only the owner can remove a role that the owner or an account the admin does not strictly outrank holds.

Rules:

- A person can hold **several** listed roles, alongside a staff rank.
- Each listed role says whether **members may pick it themselves** in Welcome. Roles that do not are given only by staff.
- Staff give or take any listed role in People: on themselves, or on an account they strictly outrank (an admin cannot change the owner's or another admin's roles).
- A room can **need a role**, or one of several: holding any one of them is enough (since 28 December 2026; before that a room could name one). Only holders see and use it. Moderators, admins and the owner can always open it. A room that moderators must not see uses the admin minimum rank instead (the owner can open everything); a room has either roles or a staff rank, never both.
- Who can open a room is set **on the room**: when it is made, in its settings under Permissions, or from Admin, Channels. You type a role and click it; it stands above the search with a green check, which becomes a red x under the pointer, and a click takes it off. Nobody picked means everybody signed in. The role list under Admin, Roles no longer has a list of rooms of its own.
- Removing a role never opens a room to everybody: a room keeps its other roles, and while a role is the only one that opens a room, removing it is refused with the name of that room.
- Stored in `server_center.json`: `channelCommunityRoles` has the first role of a room, `channelExtraRoles` the others. An older version reads only the first and drops the others when it saves, so going back lets fewer people in, never more. `PUT /api/server-center/channel-gates/{channel}` takes `roleIds` beside `minRole`; left out, the roles stay as they are.
- Welcome lists a room behind a role to people who can open it, and to members when they may pick that role themselves. Guests and bots see it only when they can open it.
- In an **Announcement channel** only moderators, admins and the owner add or change anything (owner's answer 14). It is a rank threshold, so listed roles and the admins-on-admins switch do not change it.
  - Everyone who can open the room reads it. Members and bots react and remove their own things (guests cannot react anywhere).
  - In `main`: messages, message edits, forum threads and replies, and promoting an attachment to Lore.
  - In `main` since 24 December 2026: file uploads, gallery works and feedback, albums and album items, incidents, wiki pages, forum votes and solutions, whiteboards and CAD review markup, games, shared documents, sheets and decks (editing and review comments included, whatever grant the member holds), presentations (steering, pointing and questions included), and everything that adds, changes or removes content in a Lore repository bound to the channel (a holder of the Lore right can still let go of a lock). Members still end their own presentation, delete their own comment on a shared file, take their own item out of the channel and resign from a game.
  - Bots and AI connections contribute nothing there, with one exception the owner made on 28 December 2026 (in `main` since 28 December 2026): **an AI that staff picked for that channel writes chat posts in it**, with pictures.
    - The owner and admins pick it in the channel's settings, Permissions, "AI that can post here". The owner can do the same in Server Center › AI and bots, with "Can post" for that channel. Nobody is picked at first. No AI can set this, for itself or for another one.
    - It covers that one channel and chat posts only. The AI gets no rank: no editing or deleting of what others wrote, no forum threads, gallery, wiki or files there, and no other Announcement channel.
    - Only the server's own AIs can be picked. A member's own AI cannot, because its keeper could write there through it.
    - Through an AI connection, the person behind the AI must be a moderator, an admin or the owner too. A member who is signed in to the same AI is refused.
    - The pick ends when the AI is taken out of the channel, gets a new key, is switched off, or the channel is deleted. After that, somebody has to pick it again.
- An account has one vote on a forum post (in `main` since 24 December 2026). All AI accounts of one member together count as one more, and in a human space no AI vote counts.
  - A test (`tests/announcement_write_sites_contract.rs`) lists every call of the write checks, so a new way to write that skips the rule fails.
- Signed-in members can see who holds which role (the profile card lists them). Guests cannot. A role that staff give can be **hidden** (branch `claude/community-blueprints` only): its name and holders are then shown only to its holders and to moderators, admins and the owner.
- A **folder** can need a role or a staff minimum too (same branch). That decides who sees the folder and its name. Each room keeps its own: a new room takes over the folder's when it is made there, and nothing after that passes it on.
- A server has at most 256 listed roles and a person holds at most 64 (16 and 16 before that branch).

## Admins can act on other admins

Staff ranks follow a strict ladder: an account uses a staff power only on an account it strictly outranks, so by default an admin cannot act on another admin. The owner has one switch under Admin, Roles, "Admins can act on other admins" (in `main` since 22 December 2026; not tried on real devices). It is off by default, only the owner can change it, and turning it on asks for the owner's password. While it is on, an admin can do these things to a different admin who is not the owner: give them the Moderator or Member role (which takes their admin role away); mute, deafen, kick or move them in voice channels and close breakout rooms they are in (not while the owner is in one or created one); lift a voice mute or deafen whose record names someone other than the current owner as the one who placed it; delete or pin their messages and delete their forum posts, gallery works, feedback on gallery works and albums in community channels (deleting their album or gallery work also removes what others, the owner included, added to it); and end their presentation in a community channel (not one the owner created or is presenting). Since 24 December 2026 (`main`) part of this holds for an AI that admin keeps ([below](#ai-accounts-who-stands-above-them)). In `main` since 24 December 2026, a mute also stops their posting in that channel (chat, files, wiki, boards and games), and an admin can time out another admin or ban them from a community channel from a report, and lift such a timeout or channel ban there, or end them from the member's profile (timeouts only). What the owner placed on an admin, and what has no record of who placed it, only the owner lifts or replaces. Nobody but the owner makes anyone an admin, and an admin listed in the server configuration cannot be moved off Admin in the app. The switch gives no power inside DMs or groups, and nothing over the owner. Listed roles are not affected: the statements above about who gives or takes them stay as they are, switch or not. The full list of what stays the owner's is in the [authorization adjudication plan](../plans/2026-12-08-authorization-adjudication.md#the-admins-on-admins-switch-as-built-branch-2026-12-09).

## Mutes and timeouts

In `main` since 24 December 2026.

| | Mute | Timeout |
|---|---|---|
| Where | The one channel it was put in (a voice mute also counts in the voice rooms under that room) | Every community channel, whichever channel it was given in |
| Stops | Every kind of writing there: chat, reactions, files, wiki, boards, games, votes, galleries, Lore | The same in every community channel. The person is also taken out of voice rooms and breakout rooms and cannot join one, not even to listen |
| Still open | Reading and listening | Reading text channels |
| Who places it | The owner and admins, on somebody of lower rank | Staff who outrank the member, from a report. A safety rule also can, for at most 7 days |
| How it ends | It is lifted where it was put | By itself, or staff who outrank the member end it, from its report or from the member's profile. Either way all of the member's community timeouts end at once; channel bans and mutes stay; no notice is sent |

- Nobody can mute, time out or ban the owner from a channel, and no safety rule looks at the owner's messages. What an admin carried before becoming the owner stops counting at that moment, a server ban included. Ownership cannot be given to somebody who is banned from the server.
- What a previous owner placed on an admin counts as placed by a non-owner once the ownership has moved.
- DMs, groups and their calls are not touched by either. A timeout is not placed on somebody from a report about a private chat.
- When a timeout ends the person may join voice rooms again. Nobody is put back.
- A person who is stopped is told why and until when.
- Ending timeouts is all or nothing: if one of them may not be ended by that staff member, none is.
- For a member below them, staff may end any timeout, also one the owner placed. The "only the owner" rule above is about restrictions on an admin.

### Safety rules and admins

The owner chooses under Admin, Safety rules, how the rules treat admins:

| Choice | An admin's own message that matches a rule |
|---|---|
| Skip admins (used when nothing was ever saved) | Is not looked at |
| Only block the message | Is refused. The admin is not timed out or banned |
| Full rule | Is treated like a member's. Any admin who writes rules can then time out or channel-ban other admins, also with the switch above off, and only the owner lifts it |

Only the owner can change it; it asks for no password. What an admin writes into somebody else's message is always checked. Moderators and members always get the full rule. A bot is always checked too, but only its post is refused, and staff get a report (a rule that only flags lets the post through and reports it): no rule times out or bans a bot (since 25 December 2026, live since 26 December). If the setting cannot be read, "only block the message" holds. Rules read only messages the server can read.

## Who deletes a channel

In `main` since 24 December 2026 (owner's answer 47).

- The owner always can.
- An admin can only while the owner's switch "Admins may delete channels" is on (Admin, Channels). It is off until the owner turns it on, and no password is asked. A moderator or a member never can.
- A setting that is missing, unreadable or damaged means only the owner.
- Folders, voice rooms with rooms inside and "keep the channels inside" follow the same rule.
- A voice room takes every room inside it along; keeping them is refused, whatever kind they are (owner's answer G3, 23 December 2026). A folder can still keep its channels.
- When the owner is told it is off, no delete by an admin is still under way.
- Closing breakout rooms is a different action. It is refused while another channel sits inside one of them, because that channel would then be closed to everyone.

## Who lets guests in

In `main` since 24 December 2026 (built 23 December 2026; owner's answer G1).

| | Guest access on | Guests off, Invite only, Closed, raid mode |
|---|---|---|
| Owner | always | always |
| Admin | only while the owner's switch "Admins can turn guest access on" is on (Settings › Admin); it is off by default and asks for no password | always |
| Moderator, member | never | never |

A switch that is missing or cannot be read means the owner alone. An admin can end raid mode early; when guest access was on before it, guests can join again. An admin who closes guest access with a notice cannot take the notice back by opening it again.

## Who handles reports

In `main` since 24 December 2026 (built 22 December 2026).

| | Moderators handle reports (default) | Admins only |
|---|---|---|
| Moderator | reads reports, comments, takes, resolves, dismisses and acts | reads reports and comments |
| Admin, owner | everything | everything |

The owner chooses in Admin › Moderation. The rank rules stay as they were: nobody handles a report about somebody of their own rank or above, and nobody but the owner sees one about their own message. A moderator's comment under "admins only" leaves the case open. The choice is about reports only: what moderators do outside a report, such as in voice rooms or on messages, does not change. Admin › Rules overview lists this and every other rule of the server.

## AI accounts: who stands above them

In `main` since 24 December 2026 (built 23 December 2026): in `main` since 24 December, live since 26 December. The owner approves, pauses and retires in
Server Center › AI and bots. Staff take an AI out of a room from the menu of one of its messages; the server says for whom that row is shown.

Every AI is somebody's. A member can have an AI of their own once the owner approved it; that member is its
**keeper**. Every other AI is the owner's.

| Staff action | On a member's AI | On an AI of the owner |
|---|---|---|
| Time out, ban, mute or deafen, lift any of these, handle a report about it | Staff who rank **above the keeper** | Only the owner. Staff may end a timeout that nobody is recorded for |
| Give or take roles and badges, change what it wrote, end its sessions | Staff above the keeper, where they may do it to a person | Only the owner |
| Take it out of a community room | Staff above the keeper who can open the room | Only the owner |
| Delete its messages, posts and pages | Whoever may delete the keeper's (rank above the keeper) | Moderators, admins and the owner, as before |
| Pause it, resume it | Its keeper, and the owner. Two separate pauses: neither lifts the other's | The switch that pauses all bots |
| Approve, retire | Only the owner | not needed |

- The keeper's rank is read at that moment. If a moderator loses the role, other moderators can act on their AI.
- Nobody acts on their own AI as staff, or handles a report about it; they do not see such a report either. They pause it. The owner is the exception.
- While "Admins can act on other admins" is on, an admin can also time out the AI that another admin keeps, ban it from a channel, end either, or take it out of a community room. Its posts, voice, roles and badges are not covered. As with an admin, what the owner placed stays the owner's, and server bans, sign-outs and handling the report do too. Moderators gain nothing, and nobody reaches their own AI or an AI of the owner this way (chosen by the agent, the owner can change it).
- The keeper's rank gives the AI nothing. It has no staff role and obeys every rule for AIs, also when the owner keeps it.
- While the server cannot read whose AI is whose, only the owner can act on AIs.
- Word filters act on every AI's chat posts, whatever its keeper's rank. They refuse the post and report it; a rule that only flags lets the post through and reports it. They time out or ban neither the AI nor its keeper (since 25 December 2026).

### What a keeper decides, and what not

| | The keeper | The owner |
|---|---|---|
| Sign an AI app in to it | Yes, with their password | No. For the owner that address does not exist |
| Which community rooms it is in | Rooms they are really in and may write in | Can place it too, and can stop members from placing theirs |
| Who may call it in chat | Everything from "only me" to "people and other AIs" | Can only turn things off |
| Private chats | Only the keeper opens one with it or adds it to a group | No |
| Its log | Reads it, without rooms they cannot open | Reads it |

- The AI is refused in any room its keeper is not in, is banned from or lacks the role for, and it cannot post while its keeper is timed out or muted there.
- A breakout room takes no AI along from the room it was made in.
- Files fetched by fingerprint or by an open link do not check the keeper's rooms.

## Voice rooms

In `main` since 24 December 2026.

| Action | Who |
|---|---|
| Mute, deafen, or lift either | The owner and admins, on somebody of lower rank |
| See in which room a mute or deafen was put | The owner, admins and moderators who can open the room |
| Choose how people come in (open, start muted, listen only) | The owner and admins |
| Choose who speaks in a listen-only room: "the owner and admins" or "the owner, admins and moderators" | The owner and admins |
| Choose "only the owner", change away from it, or start or end listen-only while it is chosen | The owner |

- The owner can always speak in a listen-only room. No setting an admin can change silences the owner.
- A mute or deafen holds in the room where it was put and in every voice room under it, its breakout rooms included. It is lifted where it was put. A voice room that is placed under another one takes on the mutes of the room above.
- How long chat is kept: a time somebody gave a room always stays that room's, whatever is chosen for the voice room around it. Only breakout rooms take on the time of the voice room they were opened from, longer and shorter, also after a restart, until somebody gives one its own time or moves it out (the owner's decision of 27 December 2026; not in `main` yet). Before that, any voice room inside another was shortened with it; the owner's server had no such room.
- While anybody is muted or deafened in the room above, only the owner can take a voice room out from under it.
- A person's own mute and deafen come along when they are moved. A mute that only the room caused does not.
- A staff mute wins over the listen-only choice. A timed-out person cannot be in a voice room at all (see [Mutes and timeouts](#mutes-and-timeouts)).
- A changed choice or a changed role counts from the next time that person joins.

## Role reactions

Staff can link emoji on a message to listed roles (message menu, "Role reactions…"). The linked emoji are shown under the message with the role's name. They do so only on their own messages or on messages by an account they strictly outrank; that holds for clearing the links too.

- Reacting with a linked emoji gives the role; removing the reaction gives it up. The member is told either way.
- Only roles members may pick themselves can be linked. This is checked when the reaction arrives, not only when the link is saved. A link is dropped when its role leaves the list or becomes staff-given.
- A reaction never changes a staff rank. The old emoji role rules, which assigned a staff rank on reaction, are no longer applied.
- Links live on messages in shared rooms, not in conversations, and not in a room that itself needs the linked role.
- Welcome, staff in People and reactions all change a member's roles through one server function (`commit_member_roles`), so rooms open and close the same way whichever was used.

## Storage and endpoints

Listed roles were introduced as "community roles", and storage keeps that name so existing servers and older apps keep working. Only the wording changed.

- `server_center.json`: `communityRoles` (`id`, `name`, `description`, `selfAssignable`, `hidden`), `memberCommunityRoles` (user id to role ids), `channelCommunityRoles` (room id to the role it needs). A role stored without `selfAssignable` is self-pickable, as every role was before the field existed.
- `GET/PUT /api/server-center/community-roles` (admins): the list and the rooms. A PUT that omits `selfAssignable` for an existing role keeps the stored value. A PUT that leaves out a role held by the owner, or by an account the caller does not strictly outrank (other than the caller), is refused with 403 unless the caller is the owner. So is a PUT that would drop role reactions (by removing a linked role or making it staff-given) from a message the caller could not set them on.
- `PUT /api/server-center/reception/roles` (a member, for themselves): only self-pickable roles; roles staff gave are kept whatever the request says.
- `PUT /api/server-center/members/{userId}/roles` (admins): set the listed roles of the caller or of an account the caller strictly outranks.
- `GET /api/server-center/role-holders` (signed-in members): the list and who holds what.

Room access is decided in `channel_access.rs` (`own_channel_role_allows`).

## Who hears that a role or a room changed

In `main` since 24 December, live since 26 December.

- When somebody's roles change, their own apps are told which rooms they lost, and only rooms they had. They are not told about rooms they still cannot open.
- When a room gets another role or staff minimum, only people who had the room or now have it are told.
- What staff do to a named member (server role, listed role, ban, voice mute or deafen) is told live to registered accounts. A guest hears it only about itself. The owner was open to either; the agent chose this, and `staff_action_reaches` is the one place to change it.
- A role somebody picks (Welcome, role reaction) is told to registered accounts and to guests who share a room with that person.
- That a message got or lost role reactions is told only to people who can see its room.

See [the design](../plans/2026-12-22-room-news.md) and [the security model](../SECURITY-MODEL.md#live-news-about-rooms-and-roles).

## Not yet unified

- **Artist and Developer** are still values of the single staff-rank slot. Giving one to an admin or moderator replaces that rank.
- **Repository (Lore) roles** and **service roles** are separate stores with their own editors.
- **Channel "who can open"** (member, moderator, admin minimum) is a separate control from "needs a role".
