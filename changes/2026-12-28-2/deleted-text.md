---
kind: better
area: Privacy
pr: 477
---
Deleted messages and the old text of edited ones are gone from the server's message store. The encrypted log and older backups still hold them.

## Hosts
Make a backup before this update: the first start rebuilds the message store from the log. A server marked with `global/incomplete-log.json` refuses to start. Staff can't read a message that was deleted before somebody reported it.
