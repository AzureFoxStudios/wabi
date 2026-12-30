---
name: wabidb-store-trait
description: "Use when wiring a domain read or write through the WabiStore trait, WdbAdapter and LocalWabiStore."
---

# WabiDB Store Trait

The `WabiStore` trait is the typed domain API between the handlers of wabi-server and the WabiDB engine: rows in, domain types out.

## When to Use

- Wiring a new domain feature through WabiDB (projection → trait → adapter → API)
- Understanding how wabi-server handlers interact with the database
- Adding a new read or write method to the storage API
- Implementing tests with `LocalWabiStore`

## Prerequisites

- The engine: `docs/ai/wabidb-engine.md`, `docs/ai/wabidb-projections.md` (skill `wabidb-engine`)
- Familiarity with Rust async traits

## Key Files

| File | Purpose |
|------|---------|
| `wabidb/src/engine/wabi_store.rs` | `WabiStore` trait + `LocalWabiStore` impl |
| `wabidb/src/domain/mod.rs` | Domain types (`User`, `Channel`, `Message`, `WikiPage`, etc.) |
| `wabi-server/src/adapter/mod.rs` | `WdbAdapter` — real engine-backed impl |

## Trait Architecture

`WabiStore` is `Send + Sync` so it can be shared across async tasks via `Arc<dyn WabiStore>`:

```rust
#[allow(async_fn_in_trait)]
pub trait WabiStore: Send + Sync {
    // writes
    async fn send_message(&self, channel_id: &str, user_id: u64, content: &str) -> Result<String>;
    async fn create_user(&self, username: &str, handle: Option<&str>, password_hash: &str) -> Result<u64>;
    // ... about 200 methods total

    // reads return domain types
    async fn get_message_typed(&self, message_id: &str) -> Result<Option<Message>>;
    async fn list_wiki_pages(&self, channel_id: &str) -> Result<Vec<WikiPage>>;
    // ...
}
```

Some methods are required; others have default stubs, and unsupported writes return an explicit error. Read the trait in `core/crates/wabidb/src/engine/wabi_store.rs` before relying on a default.

**Drift audit 2026-08-21:** the trait has grown to **~186 async fns** (count `async fn` in wabi_store.rs). Beyond the domains listed below it now carries: **payments** (`get_payment_policy`/`upsert_payment_policy`, `list_payment_account_links`, `upsert/delete_payment_account_link`, payment intent persistence + more under the `// --- payments ---` section), **whiteboard docs** (`get_whiteboard_doc`/`put_whiteboard_doc`, raw JSON by board id), plus dm-identity and server-meta reads.

## Domain Types

Domain types live in `wabidb/src/domain/mod.rs` and mirror the projection record types with `From` impls:

```rust
pub struct WikiPage {
    pub page_id: String,
    pub channel_id: String,
    pub parent_page_id: String,   // "" for top-level pages (page tree)
    pub title: String,
    pub slug: String,             // url-ish slug for ^w/slug chat-ref + deep links
    pub order_index: i64,         // sort order among siblings
    pub body: String,
    pub author_user_id: u64,
    pub created_at_micros: i64,
    pub updated_at_micros: i64,
    pub is_deleted: bool,
}

impl From<WikiPageRecord> for WikiPage { ... }
```

`WikiRevision` captures one edit to a page (auto-created on every `update_wiki_page`):

```rust
pub struct WikiRevision {
    pub revision_id: String,
    pub page_id: String,
    pub channel_id: String,
    pub editor_user_id: u64,
    pub title: String,
    pub body: String,
    pub summary: String,          // edit summary (optional)
    pub created_at_micros: i64,
}

impl From<WikiRevisionRecord> for WikiRevision { ... }
```

Domain types use `serde_json` serialization (not postcard) since they cross the HTTP boundary.

## WdbAdapter (Real Implementation)

`WdbAdapter` wraps `WabiDbEngine` and implements every `WabiStore` method. There are two patterns:

### Read Pattern

```rust
async fn list_wiki_pages(&self, channel_id: &str) -> Result<Vec<WikiPage>> {
    use wabidb::projections::wiki;
    let state = self.engine.projection_state();
    let records = wiki::WikiProjection::list_pages(state, channel_id, false)?;
    Ok(records.into_iter().map(WikiPage::from).collect())
}
```

A read that fails is an error and goes up with `?`. Never turn it into an empty list or `None`:
then something gets deleted, or somebody gets in.

Steps:
1. Import the projection module
2. Get `ProjectionState` from the engine
3. Call the projection's typed query method
4. Convert records to domain types with `.into_iter().map(T::from).collect()`

### Write Pattern

```rust
async fn create_wiki_page(&self, channel_id: &str, title: &str, body: &str, author_user_id: u64) -> Result<String> {
    use wabidb::projections::wiki::{encode_record, WikiPageRecord};
    let now = now_micros();
    let record = WikiPageRecord {
        page_id: String::new(),   // projection overrides from commit_seq
        channel_id: channel_id.to_string(),
        title: title.to_string(),
        body: body.to_string(),
        author_user_id,
        created_at_micros: now,
        updated_at_micros: now,
        is_deleted: false,
    };
    let payload = encode_record(&record);
    let seq = self.run(…).await?;   // copy the arguments from the neighbour
    Ok(format!("page_{:x}", seq))
}
```

The `self.run()` method:
1. Makes a `CommandCommit` with one `EventToWrite`
2. Hands it to the engine, where the writer checks it and the projection stores the row
3. Returns the number of the change (`commit_seq`) when it is on the disk

### Event Types By Domain

Group commands use `create_group` and `change_group_membership`, not the old
`upsert_group` (removed because it erased ownership/name and ignored avatars).
The real adapter's `group_commands.rs` submits channel metadata plus one
`channel_members_changed` delta in a single essential CommandCommit and delivers
subscription events only after application. Default trait implementations return
an explicit unsupported error, never fake success. Callers own authorization and
serialization; these low-level adapter methods do not independently grant access.
Existing Channel/ChannelMemberRecord layouts are unchanged. See the active
group-membership plan and projection skill for new-event/revision compatibility.

Removal also appends existing `call_participant_left` JSON events (kind 6) for
the account's live participant rows in ALL calls scoped to the group, including
ended calls. Last-member leave retires remaining call rows and ends active
sessions in the same command. `list_channel_call_sessions` is the typed read for
this: the adapter reads `call_sessions` and filters by channel. Re-add never
revives old call consent. Group IDs with an existing membership revision cannot
be recreated after deletion. Empty deltas are rejected; the low-level command
supports an atomic add/remove pair, while admitted socket operations select one.

Application ordering: Socket.IO dispatch holds `AppState.membership_gate`'s
reader through authorization/admission/publication; group commands own its
writer through durable commit, all-device room/roster eviction, and notification.
REST calls use a route-level reader. Acquire the membership gate BEFORE any
call-session or voice/group-roster lock; helpers must not acquire it recursively.
Raw WS releases these guards before bounded network writes and uses versioned
revocation notifications to cancel old subscriptions without erasing later ones.

Stream kinds and write helpers are not uniform (AGENTS.md rule 8): read the target method's existing `run`/`run_room` call and copy it; do not take a kind from a table.

### Users roster read (`list_users`)

`async fn list_users(&self) -> Result<Vec<User>>` is a read method on `WabiStore` (no event) implemented by `WdbAdapter` via `UsersProjection::list(state, UsersFilter::default())` — returns EVERY user row (registered + guests + bots), each with profile fields. Guest discriminator = empty `password_hash`, exposed as `is_registered` on the wire (UserView). Wires into the socket `init` payload as `serverMembers` (the People panel offline roster = `serverMembers − online`); the admin registry merges `$serverMembers` + `$users` keyed `dbUserId ?? id`. Do not stub it with `Vec::new()` — the offline section depends on it.

## LocalWabiStore (Test Implementation)

HashMap-backed in-memory store in `wabidb/src/engine/wabi_store.rs`. Uses `HashMap<u64, User>`, `HashMap<String, Channel>`, etc. All read methods return data from the maps. Most write methods are stubs (read-only for tests).

```rust
impl WabiStore for LocalWabiStore {
    async fn get_user(&self, user_id: u64) -> Result<Option<User>> {
        Ok(self.users.get(&user_id).cloned())
    }
    async fn list_channels(&self, member_user_id: Option<u64>) -> Result<Vec<Channel>> {
        // filters by member if user_id is provided
    }
    // ...
}
```

## How to Wire a New Projection Through the Store

1. **Domain type** in `src/domain/mod.rs` — struct + `From<Record>` impl
2. **Trait methods** in `WabiStore` — add with default stub
3. **WdbAdapter impl** — read from projection, write by copying the target module's existing `run`/`run_room` pattern
4. **LocalWabiStore impl** — add HashMap field + read methods
5. **Import** `use wabidb::engine::wabi_store::WabiStore;` in API handlers

### Import Convention

API handler files must import the trait to call methods:

```rust
use wabidb::engine::wabi_store::WabiStore;
```
