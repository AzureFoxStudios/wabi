---
kind: new
area: Discord
headline: Your Discord servers, one press away
---
Discord has a place in the rail now, and on the You page on a phone. Connect your account and your servers are there in a list, with the channels you keep going back to and who's in voice, if that server shows it. **Back to Wabi** puts you exactly where you were. Wabi only gets your name and your server list, nobody else here sees it in Wabi, and messages stay at Discord.

## Hosts
It needs a Discord application of your own: `WABI_DISCORD_CLIENT_ID`, `WABI_DISCORD_CLIENT_SECRET` and `WABI_DISCORD_REDIRECT_URI` (your address, ending in `/api/discord/link/callback`), then a restart. Without them nothing changes. There is a new file in the data folder, `discord_links.json`.
