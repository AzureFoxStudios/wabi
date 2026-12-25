# Community blueprints

**Status (2026-12-25):** on the branch `claude/community-blueprints` only. Not in `main`, not live. The automated tests pass; nobody has looked at its screens in a browser or on a phone yet, and there was no human review.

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
- `access` is needed at the top level. A room in a folder without it takes the folder's. That is worked out once, when the blueprint is checked: each room is saved with a gate of its own. Rooms made by hand in such a folder later do **not** take it.
- A folder's own access says who sees the folder and its name.
- A field that is not in the format is refused, so a misspelt `access` cannot make an open room.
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
