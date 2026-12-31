---
kind: new
area: Discord
headline: Discord servers beside your projects
---
The rail has a Discord place now. Choose one of your own servers and its name, picture and your
role are here; **Back to Wabi** puts the project, the tab and the scroll position back as they
were. You connect with Discord's own sign-in, asking for your name and your server list and
nothing more. No Discord token is kept afterwards, messages never pass through this server, and
Disconnecting forgets your list for your account alone. Channels, messages and voice stay in
Discord, which opens in your browser.

## Hosts
Add `WABI_DISCORD_CLIENT_ID`, `WABI_DISCORD_CLIENT_SECRET` and `WABI_DISCORD_REDIRECT_URI`
(ending in `/api/discord/link/callback`) from a Discord application of your own, then restart.
Without them Wabi says Discord is not set up here and offers Discord in the browser instead.
