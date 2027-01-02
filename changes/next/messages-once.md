---
kind: better
area: Server
---
The server stores each message once now instead of twice, so it writes half as much to the disk and the database is smaller. A message whose time is over goes within a second, in every room and also in one that was deleted.

## Hosts
The first start writes all messages anew, once. For a small community that takes a second or two; do not stop it. How long each room keeps its messages is in the database afterwards; `channel_retention.json` is not read any more. The version before cannot open the database then. To go back, stop the server and run `wabi-server --write-older-files`.
