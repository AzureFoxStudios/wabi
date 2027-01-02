# Community blueprints

**Status (2026-12-25):** in `main` since 28 December 2026. The automated tests pass; nobody has looked at its screens in a browser or on a phone yet, and there was no human review.

A blueprint is a written plan of a community: its folders, rooms, roles and who may open what. A form in the app, a file or any AI writes it. Wabi checks it, shows the owner what it would make, and builds it after the owner agrees. The same path serves a school, a company or a club; the code knows none of them.

Whoever wrote the blueprint gets no power by it. An AI needs no connection to the server: the app gives the owner a text to copy, and the owner pastes the answer. The text holds the owner's description and nothing about members or rooms.

## The format, version 1

```json
{
  "version": 1,
  "name": "Corner shop",
  "roles": [
    { "key": "kitchen", "name": "Kitchen", "description": "Cooks", "selfAssignable": false, "hidden": true }
  ],
  "rooms": [
    { "key": "news", "kind": "announcement", "name": "News", "access": { "who": "everyone" } },
    { "key": "back", "kind": "folder", "name": "Back of house", "access": { "who": "role", "role": "kitchen" } },
    { "key": "orders", "kind": "text", "name": "Orders", "parent": "back" }
  ]
}
```

- `kind`: `folder`, `text`, `voice`, `announcement`, `forum`, `wiki`, `gallery`, `planning`.
- `access.who`: `everyone` (guests too), `members`, `role` (with `role`), `moderators`, `admins`. Moderators and above open every room that needs a role.
- `access` is needed at the top level. A room in a folder without it takes the folder's. That is worked out once, when the blueprint is checked: each room is saved with a gate of its own.
- A room made by hand in a closed folder takes the folder's gate from its first moment on, unless the admin chooses somebody else, or "All signed-in accounts" on purpose (`folder_access: false`). In a folder without a gate, the next closed folder around it counts. It is taken over once: changing the folder's gate later, or moving a room into the folder, does **not** change the room.
- A folder's own access says who sees the folder and its name.
- A field that is not in the format is refused, so a misspelt `access` cannot make an open room.
- `newMembersWait` (optional, at the top): new members are told that staff still give them a role. See "Coming in".
- `hidden`: the role's name and holders are shown only to its holders and to moderators, admins and the owner.
- `selfAssignable` is off unless it is asked for. (In the older role list a missing value means on.)
- At most 500 rooms and folders, folders 4 deep; 256 listed roles on a server, 64 held by one person, 2048 rooms closed to some people.

One room asks for one role. When two kinds of people share a private room, one role stands for the room and both hold it: the role "M1/1" is held by the pupils and by the teachers of that class. A teacher needs no staff rank.

## The routes

All under `/api/server-center/community-setup`, for the owner in person: never a bot, an AI connection or an admin.

| Route | What it does |
|---|---|
| `GET /` | what is being built, how many rooms are still closed, what was built |
| `POST /preview` | checks `{ blueprint }` and answers with every role and room, warnings and a `digest`. Changes nothing |
| `POST /apply` | builds `{ blueprint, digest }`. Refused when the blueprint, the rooms, the roles or how long new rooms keep messages changed since the preview |
| `POST /resume` | goes on after an interruption |
| `POST /abandon` | deletes the rooms that were not opened yet, and roles of the set-up that nobody holds. Opened rooms stay |

A blueprint that cannot be built answers 422 with `problems`, each with a `code`, a `path` and words. Nothing is changed.

## How it is built

A set-up only adds. A role name the server has already refuses the whole blueprint; a room name that exists is only a warning, because names may repeat.

1. The plan and the ids of its roles are saved in `community_setup.json`.
2. All roles are saved at once.
3. The rooms are made. In its first stored event each has a marker (`wabi-setup:v1:…`) in place of its description. `channel_access` closes a room with a marker to **everybody**, the owner included.
4. The gates of all rooms are saved at once.
5. Room by room, the gate is checked again and the real description takes the marker's place. That opens the room.

A power cut at any point therefore leaves rooms closed, never open. Going on finds the rooms by their markers, so nothing is made twice. `api/community_setup_tests.rs` cuts a set-up at every step, twice, and looks.

## Limits and what is not there

- Only moderators and above post in an announcement room. A listed role that may post there does not exist.
- Listed roles that are not hidden are shown to every member with their holders, and by name to guests.
- No roster import, no yearly move of classes, no saved templates on the server. A finished blueprint can be saved as a file and opened again. The room and role keys are kept in the journal only while a set-up runs.
- **Going back to an older version:** an older server does not start with more than 16 listed roles in `server_center.json`, and it does not know the marker, so it would show unfinished rooms. Finish or take back a set-up first, and go back only with the backup from before the update.

## Moving in from Discord

The third way in the same panel: the owner pastes the link of a Discord server template. Their own browser asks Discord once (`GET https://discord.com/api/guilds/templates/<code>`, no key, no cookies), `frontend/src/lib/communityFromDiscord.ts` turns the answer into a blueprint, and from there it is the path above. Wabi's server never talks to Discord for it. Discord learns the address of that browser and which template it asked for.

A template holds categories, channels, topics, roles and who may see what. It holds no message, no member and no emoji, and neither colours of roles nor slow mode have a place in a blueprint.

Nothing opens further than it was, except what the owner is told:

| In Discord | Here |
|---|---|
| everybody sees it | members (not guests) |
| one ordinary role opens it | that role, shown only to its holders and staff |
| several ordinary roles open it | moderators, and the owner is asked to pick |
| only roles with power over others | moderators; only administrators: admins |
| the role everybody gets on coming in opens it | members, once the owner names that role |
| age-restricted, or a spoiler channel (when the template says so) | moderators, and it is named |
| a role is shut out of a channel others can open | the others, and it is named: a blueprint cannot shut somebody out. Rules for single people are not in the plan |
| rules that cannot be read | the whole template is refused |
| text channel that its people only read | announcement room |
| stage, media channel | voice room, forum |

A role's rights are never taken along: "Moderator" from Discord is only a name here until the owner makes somebody moderator. Pasting the same link again adds everything a second time; roles get " 2" behind their name.

`community-from-discord-browser-smoke.mjs` walks through it with an invented server (`discord-template-fixture.mjs`).

## Coming in

**First start.** With the owner account come the starter rooms and how long rooms keep messages (24 hours unless changed). "Plan them first" makes no rooms; the first-time set-up opens next, and its first part is the plan above. The second screen offers Open, Invite only and Closed.

**A link for a group.** The owner ticks roles in Settings › Admin › Who can join and gets one link each: 1 to 500 people, 1 to 7 days, one listed role. It is an ordinary invitation (`POST /api/invites` with `uses` and `roleId`), so it works while the server is Open or Invite only and not while it is Closed.

- Only a listed role can be given, never a staff rank. Only the owner makes, lists and withdraws links. The link is shown once; the server keeps its SHA-256.
- A use is counted before the account is made. When a crash comes in between, the use is lost, never doubled. When the role could not be saved, the person is in without it and staff see them waiting.
- When the role is deleted, the link stops working.
- Everybody in a school or an office shares one address, and an address gets ten sign-ups an hour. Who has a good link for a group is counted by that link: three tries an hour for each person it is for. A wrong, used or withdrawn link counts for the address.
- Whoever holds the link gets the role. Share it only with the group, and withdraw it when they are in.
- `join-invites-v1.json` gets new fields only for such a link. An older version refuses every invitation while the file holds one.

**Waiting for a role.** Off unless a blueprint or an admin turns it on (Admin › People). A member without a listed role then reads in Welcome and Server home that staff will add them; no role or room is named. Admins see who has none, the longest waiting first, and give one role to several at once. Staff, guests, bots and banned people are not in the list.
