---
kind: better
area: Server
---
Which private chats are encrypted and which ones people deleted is saved together with the messages now, so one can't get lost without the other. Before, a server that lost that one small file took readable messages in an encrypted chat again.

## Hosts
`e2ee_state.json` and `conversation_hidden.json` go into the database at the first start. Look before that whether the first one is there, if anybody uses the experimental encryption: a private chat that it should name and doesn't waits for encryption again, and people choose there once more. The server deletes the old files, `channel_retention.json` too, when it has run on ten different days. The version before cannot open the database any more. To go back, stop the server and run `wabi-server --write-older-files`.
