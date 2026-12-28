# Bot permissions and sticker packs

Investigation and proposal for Wabi, 27 December 2026. This describes the code inspected for the expressions branch, the conversation with Claude in [sabi-forum](https://wabi.chat/) (thread `post_45af`), and a design to review. No new management tools, grants or roles are enabled by this change.

## What exists

- [Connection records](../../core/crates/wabi-server/src/ai_connections.rs) distinguish a Project, the whole server and a member's AI. [Session admission](../../core/crates/wabi-server/src/api/ai_connect.rs) covers the member who approved that connection, session revocation, and the member's continued standing.
- [Tool discovery and dispatch](../../core/crates/wabi-server/src/api/ai_tools.rs) build the list by reach. For server and personal connections, a call rechecks the rooms available to both bot and member. Ordinary writes also pass the member's participation checks. Gallery, personal chat and coding dispatch have separate routes. A connection's approving member can differ from the author of a request in a busy room.
- The available connector exposed Gallery listing, image preparation and publication alongside chat, forum, cards and wiki. No catalog inventory, batch upload, pack deletion, album creation or per-action permissions query was advertised. [Gallery](../../core/crates/wabi-server/src/api/ai_gallery.rs) publishes to a room. An emote is visible across the server. Permission for a gallery alone should never authorize the latter.
- [HTTP uploads](../../core/crates/wabi-server/src/api/emoji.rs) currently admit authenticated non-guests, subject to bot write limits, membership and credential checks. This route can admit a bot credential separately from MCP. It uses a 2 MiB limit, file signature checks, a 1–30 character ASCII shortcode of letters, numbers or underscores, 60 characters for name and credit, and 48 for folder. It serializes duplicate-name checks and publication, then broadcasts a fresh catalog. A folder is a label. There is no durable pack identity or atomic pack transaction here.
- [Socket deletion](../../core/crates/wabi-server/src/socketio/wiring_handlers.rs) checks staff authority and rank against the uploader. A management preset must preserve that boundary. A different, limited operation for retiring a bot's own imports would need an explicit server decision.
- [Bot policy](../../core/crates/wabi-server/src/bot_policy.rs) provides posting controls and a best-effort operator log in `bot_audit.jsonl`, rotated once at 8 MiB. Private-room identifiers can be masked when the owner reads it. [Content logging](../../core/crates/wabi-server/src/bot_work_log.rs) records identifiers after a write. These records do not constitute a complete, tamper-evident history of pack changes.
- [Coding dispatch](../../core/crates/wabi-server/src/api/ai_dispatch.rs) already resolves an origin post from server data and checks its author, room, age and deletion state. That pattern is useful for third-party requests. A quoted instruction, an @mention or an identity supplied as a tool argument proves nothing about authority.

## Proposed controls

Show the owner the effective capabilities, the member who connected, the rooms, expiry, last use and a **Revoke** action together. Choose a preset, then allow narrower overrides. Changing a preset previews exactly what would be granted and withdrawn.

| Operation | Reader | Butler | Manager |
|---|---|---|---|
| Inspect own permissions and allowed room content | Yes | Yes | Yes |
| Answer a valid in-room request, work on cards, wiki and forum | No | With permission for that action and room | Same |
| Prepare and publish Gallery pictures | No | In an assigned Gallery | Same |
| Create an album | No | Separate room grant once implemented | Same |
| Preview a server-wide sticker import | No | No | Explicit server grant |
| Publish a reviewed pack | No | No | Separate grant and matching owner approval |
| Retire a pack this bot published | No | No | Separate grant, creator check and fresh approval |
| Change roles, credentials, bot rights or server settings, run deployments, spend money or open someone else's private chat | No | No | No |

A Reader cannot reply. An unprivileged questioner can receive a reply from a Butler when both participants may use the room and the normal trigger rules permit it. Asking a powerful assistant to perform an operation never confers the connection owner's rights.

1. **Owner control.** Keep current integrations working through an explicit migration that records their existing effective access. Give no existing connection new privileges. Default new connections to read-only. Require fresh owner authentication for increases, including changes of scope, longer expiry and removal of a deny. Allow immediate reductions, pause and revocation without an extra password challenge. Bots cannot grant rights, approve their own actions or receive a staff role.
2. **Enforce on the server.** Each tool declares an operation, resource type, scope and risk class in a server registry. Use it for both discovery and admission. Reject unknown operations and direct calls to hidden tools. Check the same policy in shared handlers reached by HTTP, sockets, background jobs and MCP, including the special Gallery and dispatch paths. Treat tool annotations as presentation metadata.
3. **Check who asked.** Intersect current bot and connection grants with the approving member, the real requester's current authority, object ownership, room participation, project boundary, expiry, pause and quotas. Explicit denials win. Fetch the source post or signed UI approval, bind it to the requester, action, content revision and target. Reject edits, deletion, stale or replayed approvals and attempts to relay a request across rooms. For a direct command without a verified requester, allow only the already-authorized read path. If policy is unavailable, block mutations and require independent proof of read access.
4. **Revoke while work is queued.** Version grants. Bind staged bytes, approval and queued jobs to the same principal, operation, version, exact file digest and destination. Recheck at admission and just before each publication under the existing membership and credential guards. On revocation, invalidate unused approvals, stop pending items, expire staging handles and return the accepted item IDs. A durable item needs an explicit compensating operation. Signing out or rotating a credential closes that path even when cached discovery still shows an old tool.
5. **Audit decisions.** Record grant changes, refusals, approval, preparation, retries, partial completion, conflicts and retirement. Include time, server, connection, bot, approving member, requester, grant revision, target IDs, correlation ID and decision code. Exclude credentials, raw prompts, file contents, signed URLs and private room names. Restrict the audit reader by role. For sensitive writes, require a recorded intent before admission and recover an interrupted outcome by its correlation ID. A local operator can change a local file. Independent retention needs a separate trusted sink.

## Proposed tool flow

| Tool | Purpose |
|---|---|
| `my_permissions` | Return effective actions, scope, expiry and grant version. Omit inaccessible rooms. |
| `list_sticker_packs` | Page through allowed inventory, provenance and versions. Distinguish built-ins, imported packs and legacy folders. |
| `prepare_sticker_pack` | Accept bounded staged file handles from the same server. Validate image dimensions, decoded frame and pixel budgets, PCM length, names, rights and total bytes. Return a preview, collisions and immutable digest. No publication. |
| `publish_sticker_pack` | Accept an unexpired review ID, owner approval bound to its digest and a request ID. Require an explicit collision choice per item. Replaying the same request returns the same receipt. |
| `read_sticker_import` | Reconcile each item after timeout or revocation. Retry only a confirmed missing item. |
| `retire_own_sticker_pack` | If separately approved by the owner, retire only IDs from this bot's receipt. Preserve referenced media for historical messages subject to the server's retention policy. |

Keep standard shortcodes stable. A preview must show how a conflicting server name will be addressed. Never replace an existing sticker on the strength of the filename, folder or public display name. Avoid fetching arbitrary remote URLs or reusing access links from another server. Batch catalog changes for subscribers once a bounded import settles.

## Acceptance gates for that future implementation

- Reader can read the approved room. Direct requests for replies, uploads and deletion fail on all transports.
- Butler can answer a permitted person and publish to an allowed Gallery. Its direct HTTP sticker upload and a server pack import are both refused.
- A Manager with preview access cannot publish. Changing one byte after review invalidates approval. Neither a different bot nor a different requester can reuse it.
- Remove a room role between preparation and publish, then revoke halfway through an eight-item import. Confirm no later item is admitted, the receipt names the published subset, replay creates no duplicates and the log has both decisions.
- Test simultaneous collisions, operator pause, expired sessions, a disconnected client, unavailable policy storage, a full audit disk and an application restart. Verify private identifiers remain masked.

The current branch tests Wabi's existing server gates and the human-operated uploader on disposable servers. These proposed tier tests remain acceptance criteria for a separate implementation.
