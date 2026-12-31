---
kind: fixed
area: Server
---
One uploaded file that is missing no longer keeps the whole server from starting. Nobody can open that file, everything else works, and Admin › Storage lists what is missing.

## Hosts
An antivirus sometimes takes a game mod or a small program that somebody posted out of the uploads folder. Until now the server then did not come up again after the next restart. Put the file back and restart, or leave it. The server still refuses when more than 20 files and more than half of all are missing at once: then it looks at the wrong folder or at half a backup. If they are gone for good, start once with `WABI_ACCEPT_LOST_UPLOADS=yes`. Live backups go on too.
