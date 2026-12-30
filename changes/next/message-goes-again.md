---
kind: better
area: Weak signal
---
The connection breaks just as you send something? Wabi sends it again by itself when the signal is back, and it's posted once. Before, it said "Delivery not confirmed" and left the rest to you.

## Hosts
The server recognises a message it already has (same writer, room, text, files, answered message and `clientMessageId`), over the live connection and `POST /api/messages` (`client_message_id`), also after a restart. A room that keeps nothing forgets that at a restart, so what was on its way there isn't sent again. Apps send again by themselves only to servers that say they can do this.
