---
kind: better
area: Channels
---
Deleting a channel or a voice room now erases everything written in it: messages, forum, wiki, boards, albums and project cards. Wabi says how many messages went. Until now they stayed in the server's database, where nobody could see them. Breakout rooms you close go the same way.

## Hosts
- This is for rooms deleted from now on. What older versions left behind stays as it is; with the server stopped, `wabidb-cli status` says how many messages that are.
- Uploaded files are not erased. Their links stop working, as before.
- The files of a channel's Lore repository stay as well, so a channel deleted by mistake does not take the work along.
- Backups you made before still have everything. So does the folder `wabidb/before-sqlite`, for the ten days it is there after the move into one database.
