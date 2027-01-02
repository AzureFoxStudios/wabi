---
kind: fixed
area: Whiteboard
---
On a network that only lets ordinary web pages through, saving a large whiteboard no longer throws you out of the connection again and again. What you drew is kept. With only one bar of signal a full board can still be too much there.

## Hosts
Without a WebSocket the app sends in ordinary requests. A single large event of a member, like a whole board, may now have 3 MB, before it was 100 kB. Guests and connections that haven't signed in keep the 100 kB. What is larger isn't done, the app says so, and the connection stays. A proxy in front of Wabi needs the same room: nginx takes 1 MB, so set `client_max_body_size` to at least 3 MB (`4m`).
