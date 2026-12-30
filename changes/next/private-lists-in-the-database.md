---
kind: better
area: Server
---
Which private chats are encrypted and which ones people deleted is saved together with the messages now, so one can't get lost without the other. Before, a server that lost that one small file took readable messages in an encrypted chat again.

## Hosts
`e2ee_state.json` and `conversation_hidden.json` go into the database at the first start and are not read afterwards. The version before cannot open the database then. To go back, stop the server and run `wabi-server --write-older-files`.
