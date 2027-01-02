---
kind: better
area: Channels
---
Deleting a channel or a voice room now erases everything in it: messages, files, forum, wiki, boards, albums and project cards. Wabi says how many messages went. Until now they stayed in the server's database, where nobody could see them. Breakout rooms you close go the same way, and a group when the last person leaves it: the question before that says so.

Admin › Overview now lists who deleted channels, when, and how much went with them. The names of the channels are not kept.

## Hosts
- This is for rooms deleted from now on. What older versions left behind stays as it is; with the server stopped, `wabidb-cli status` says how many messages that are.
- Uploaded files go from the server's disk within a minute. A file that something outside the room still uses stays and still opens. One in an open report stays on the disk, where nobody can open it, until the report is closed.
- The files of a channel's Lore repository stay as well, so a channel deleted by mistake does not take the work along.
- Backups you made before still have everything. So does the folder `wabidb/before-sqlite`, for the ten days it is there after the move into one database.
