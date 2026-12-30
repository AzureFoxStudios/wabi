---
kind: better
area: Server
---
## Hosts
The unfinished copy to a second running server is gone from the program. It was off by default, it never protected anybody, and it made every server bigger. If you still set `WABIDB_PEER_ENDPOINT`, `WABIDB_EXPERIMENTAL_REPLICATION`, `WABI_SYNC_TOKEN` or one of the other settings of it, the server says at the start that they do nothing any more. Backups work as before. The backup tool can now unpack a backup just to look at it: `restore --inactive`.
