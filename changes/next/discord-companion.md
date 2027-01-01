---
kind: new
area: Discord
headline: Your Discord servers, one press away
picture: discord-companion.webp
picture-text: The list of Discord servers on the left; beside it the server AI Game Jam with a button to open it in Discord, two kept channels, and who is in voice.
---
Discord has a place in the rail now, and on the You page on a phone. Connect your account and your servers are there in a list, with the channels you keep going back to and who's in voice, if that server shows it. **Back to Wabi** puts you exactly where you were. Wabi gets your name, your picture and your server list. Nobody else here sees them in Wabi, and messages stay at Discord.

## Hosts
The owner finds the steps in the Server Center under **Discord**, also behind the + in the rail. It needs a Discord application of your own: `WABI_DISCORD_CLIENT_ID`, `WABI_DISCORD_CLIENT_SECRET` and `WABI_DISCORD_REDIRECT_URI` (your address, ending in `/api/discord/link/callback`), then a restart. Without them nothing changes. There is a new file in the data folder, `discord_links.json`.
