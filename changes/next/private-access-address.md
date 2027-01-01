---
kind: fixed
area: Private access
---
Private access keeps its address. Until now your server got a new one at every start and with every new device, and the old one led nowhere.

## Hosts
The address of your server changes once more with this update, and then no more. Members connect again once; the app asks for the new address by itself. Its key is in `tailcat/door.private.json` in the data folder: whoever has that file can pretend to be your server's private address, so a backup of the folder belongs somewhere safe.
