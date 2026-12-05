Hello, nice to meet you all. First post on this server. I've been developing my own take on Discord (using AI, mostly Claude Code). The project is called "Wabi". Some of what I've added:
- Older-school forums
- Documentation (a "wiki channel")
- An optional add-on for Epic Games' Lore (you run Lore yourself), so your projects are interactable as if Discord had proper git integration
- Rust backend, Svelte UI, Tauri desktop app. Messages queue on your device and send when the connection comes back, so it doesn't die if the internet goes out
- Tailcat private access: members connect from the desktop app with their own device key, no public port needed, and you can cut off one member instantly
- Project management (kanban/calendar) with an MCP server so AI can organize projects and its own timeline from the boards. Human-only fields like time estimates are stripped by the server before a bot ever sees them, so it also works as a plain human tool
- Flexible retention: "Live" channels never write messages to disk (the server still sees them while live), timed channels hide messages after N days, or keep everything if you need to for legal reasons
- Voice can relay through your Wabi server itself, so basic calls don't need port forwarding (SFU/LiveKit optional for bigger calls)
- A bit more, but if you're interested you can browse the repo

It's not perfect. I'd call it early alpha, in testing. Heads-up: whoever runs a server can read its public channels and stored data, DM encryption is experimental and unreviewed, add-on plugins aren't sandboxed, and the default Docker setup listens on port 3001 on all interfaces, so put it behind your own proxy/firewall.

I've been scratching my head about which communities to share this with, and I found this server. I genuinely hope it can be useful for people here.

Repo: https://github.com/AzureFoxStudios/wabi
