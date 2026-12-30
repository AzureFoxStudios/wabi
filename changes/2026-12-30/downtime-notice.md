---
kind: new
area: Updates
pr: 488
---
Before the server goes down for an update, a bar says when it stops and when it is back. While it is away you see "Updating" with that time instead of a red "Offline". AIs hear it too, with the next answer they get.

## Hosts
Say it in Server Center › Diagnostics, or run `scripts/going-down.sh 2 5` before you stop the server: down in 2 minutes, back within 5. The script needs `WABI_OPERATOR_SECRET`. The update that brings this cannot announce itself yet. AIs that use the separate `wabi-project` helper hear it after you install the new helper.
