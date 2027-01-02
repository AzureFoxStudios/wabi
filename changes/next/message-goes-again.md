---
kind: better
area: Weak signal
---
The connection breaks just as you send something? Wabi sends it again by itself when the signal is back, and it's posted once. Before, it said "Delivery not confirmed" and left the rest to you.

## Hosts
The server recognises a message it already has (same writer, room, `clientMessageId`, text, files and everything else that goes with it), over the live connection and `POST /api/messages` (`client_message_id`), also after a restart. A room that keeps nothing forgets that after a quarter of an hour, or at a restart. What was on its way there goes again for ten minutes at most, never after a restart, and never once the room keeps its messages. Apps send again by themselves only to servers that say they can do this (`knowsRepeats` in `init`).
