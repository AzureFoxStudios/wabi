---
kind: better
area: Server
---
## Hosts
The unfinished copy to a second running server is gone from the program. It was off by default, it never protected anybody, and it made every server bigger. Backups work as before.

If you tried it: `/api/standby`, `/api/sync`, `--recovery-node-config`, `wabi-db-replica-dev` and pairing codes for `standby` or `backup` are gone too, and a leftover setting such as `WABIDB_PEER_ENDPOINT` or `WABI_SYNC_TOKEN` only gets you a line at the start that says it does nothing. The backup tool lost `seal-passive-move`, `activate-passive` and `--passive-replica`. To move a server to another machine, stop it and use `fence-stopped`, `export`, `restore --controlled-move` and `activate-restored`; to only look into a backup, use the new `restore --inactive`.
