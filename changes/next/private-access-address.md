---
kind: fixed
area: Private access
---
Private access keeps its address. Until now your server got a new one at every start and with every new device, and the old one led nowhere.

## Hosts
The address of your server changes once more with this update. After that it stays, as long as its key and your relay setting stay. Members have to connect once more. Somebody who reaches your server by another address too gets the new one from the app; somebody who only comes this way needs it from you.

The keys are `tailcat/door.private.json` and `tailcat/invited.private.json` in the data folder. Without them everybody has to connect again, and whoever has them can pretend to be your server's private address. So they belong in your backup, and the backup belongs somewhere safe.

Each account has room for ten computers, and five new ones in an hour. When several people come at once, their computers are let in together, so somebody may wait up to 20 seconds.
