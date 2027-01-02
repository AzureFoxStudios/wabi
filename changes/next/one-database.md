---
kind: better
area: Server
---
The server keeps everything in one database now, instead of five kinds of files. Messages are saved faster, most of all when many people write at once: with a hundred busy rooms it takes in 3,500 messages a second instead of 400. It also starts in a tenth of a second and with about half the memory, and the disk gets far less to do.

## Hosts
The first start moves your data over, once. For a small community that takes seconds; do not stop it. What arrives is compared with the old files, and when something does not fit, the server says why and leaves the old files as they are. They stay in `wabidb/before-sqlite` until the server has run on ten different days. When something may have been missing in them already, Admin › Overview and the host page of the app say so, and they stay until you delete them. To go back later with everything, stop the server and run `wabi-server --write-older-files`. The database is not encrypted on the disk; until now only the log was, and the messages lay beside it in the open. Backups from before still work here, but an older Wabi cannot read a new one. Losing `root_key` no longer loses your data. A start also stops reading every uploaded file from end to end: after the first one it reads only what is new.
