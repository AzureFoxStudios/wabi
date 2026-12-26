# Activity and notifications

**Status:** in `main`; not accepted on devices.

## Experience

- **Activity** is a center-stage workspace, accessible from the workspace picker and mobile navigation. It has **Needs you**, **Following**, and **Friends** sections. Friends no longer occupies a Messages tab.
- **Needs you** shows incoming friend requests on the current server and signed-in saved servers, plus unread DM/group conversations and mentions found in channels already loaded on the current server. A row opens its source context; a request on another server switches there before opening Friends.
- **Following** shows activity for channels the client has followed on saved servers. Following defaults to **Silent**. A user can choose Mentions or All Posts for system alerts on an inactive server. The Activity row remains available when those alerts are disabled.
- **Friends** is server-local. Switching servers changes the friends directory; accepting a request does not grant channel access.
- Notification settings control system alerts, message previews and sounds, mention suppression, and inactive-server followed-channel alerts. System notification permission and push subscription remain separate platform controls.
- **Web Push** delivers background alerts to browsers and PWAs (RFC 8291/8292). Message push for server channels is **opt-in per channel**: settings lists every channel (text, voice, group, …) with its own switch, all off until the user turns it on; turning a channel on also joins it so a switched-on channel is never a dead toggle. Direct messages follow the account-level direct-message switch (on by default) and are not part of the list. Incoming calls are on by default per-account and ignore the channel list. Payloads never contain message text. A per-account device cap bounds stored secrets. Since December 2026 (in `main` since 22 December 2026; not tried on a real phone), the server sends no push to a banned, switched-off or missing account and deletes a device record whose registering session was signed out (account sign-out, staff password reset, ban, sign-everyone-out, a password change made elsewhere, or the end of that sign-in); a device that signs in again re-registers. In `main` since 24 December 2026, signing out in the web or desktop app also ends the sign-in on the server, which deletes its device records even when the app's own unsubscribe is refused, for example once the access token has expired.
- **The switch tells the truth** (in `main` since 24 December 2026). "While the app is closed" reads on only when the browser holds a push subscription and the server says it still sends to it (`POST /api/push/device-status`). When the server does not send, a note says how to get alerts again; when it cannot be asked, the switch reads off, cannot be pressed, and says that. Looking registers nothing. A server from before this question keeps the old meaning, where the browser's subscription alone counted. A refusal by the push service itself cannot be seen.

## Data and trust boundaries

The client keeps one active server connection. Inactive saved servers are polled using that server's own saved credentials. Friend requests and followed-channel activity are fetched separately; no Authority shares identity or state with another Authority. The follow poll checks channel access for every request, caps channels and returned messages, and redacts spoiler and ciphertext content. The browser stores followed-channel cursor, count and channel metadata locally; message preview text stays in memory and is discarded on restart. The UI should not describe these previews as durable history.

The center only shows data that is actually available. It cannot recover missed live-only messages, derive unread mention state for unloaded channels, or collect DMs from an inactive server without further server support. Followed-channel polling requires an active client; it is not background push after the client exits.

## Remaining work before claiming a complete notification system

1. Add an Authority-owned per-account notification/read-state feed for mentions, DM messages, friend requests and urgent incidents. Define cursor, deduplication, retention, permission revocation and account switch behavior before aggregating it across saved servers.
2. Give priority and emergency events explicit authorization, rate limits and a distinct attention level. Emergency toast and sound must respect platform permission and user accessibility preferences; ordinary messages should remain quiet by default.
3. ~~Wire normal Web Push and native tray delivery to real server events.~~ **Done:** DMs, server channels and incoming calls dispatch to registered devices; channel message delivery requires the per-channel opt-in (Settings → Notifications → Push: Channels), checked per recipient in the dispatcher, while DMs follow the account-level switch. Mentions and followed-channel activity are not yet wired.
4. Verify keyboard, screen reader, mobile and native tray behavior on real rendered clients. Confirm account-scoped local follow preferences and migration before using them as a durable multi-account notification source.
5. Wire UnifiedPush delivery for the Android APK (no Google dependency). The APK currently has local notifications only, which require the app process to be alive.
