---
kind: fixed
area: Server
pr: 463
---
## Hosts
Every message with a reaction kept a file open for good. At about 1,000 the server could no longer save or let anybody in. Now at most 128 stay open.
