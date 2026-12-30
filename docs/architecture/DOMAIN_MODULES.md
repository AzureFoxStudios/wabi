# Domain modules

**Status:** first step. No flag guards it, because the stock server registers no modules. A module has ordered maps of bytes, no tables with columns of its own yet.

A domain module is a set of business records and routes that lives in a crate outside this repository and plugs into a Wabi server built by its owner. The stock server has none, names none and advertises none. Someone who only wants to talk sees no difference.

This is not the add-on system (`docs/ADDONS.md`). Add-ons are part of this repository and are wired by hand into the server. A domain module needs no edit to any engine or server source file.

## What a module brings

| Part | Where it is defined | What it is |
|---|---|---|
| Event types | `wabidb::domain_modules::DomainModule::event_types` | Names of the form `<id>.<name>`. Only the module can write them. |
| Projection | `wabidb::domain_modules::DomainProjection` | Turns the module's events into its indexes. Runs at each write, and again over all of its events when the module is new or has another version. |
| Version | `DomainModule::version` | Identity of the projection logic. Change it whenever the same events would give different indexes. |
| Routes | `wabi_server::domain_modules::DomainModule::routes` | An Axum router, mounted at `/api/domains/<id>`. |

A host is its own executable, in its own repository, whose `main` is one call: `wabi_server::startup::run_with_modules(modules)`. That is the whole stock server (command line, static files, Socket.IO, rate limits, background jobs) plus the modules. The stock `wabi-server` executable calls `startup::run()`, which passes none. Tests that want only the API router use `AppState::new_with_modules`.

## What the engine guarantees

- **A namespace.** Event types are `<id>.<name>`, stream ids start with `<id>.`, and indexes are stored as `domain.<id>.<index>`. A module that names a core event type, or two modules with one id, stop the server from opening, before the data directory is touched.
- **Indexes that match the events.** The server keeps no log of what people do, but the events of a module are kept, in the table `module_events`, and the database says which version of the module built its indexes. A module that is new to the data, or has another version, gets its indexes dropped and built again from all of its events when the server starts.
- **Saved like everything else.** A module's events go through the single writer. The events and the module's indexes are saved in one step, before the write returns.
- **Nothing lost when the module is absent.** A server without the module opens the same data, keeps the module's events and indexes, and serves no `/api/domains/<id>` routes. There is one exception: the move of older data into the one database needs the module, and is refused without it.

## What a module must keep to

- `apply` depends only on the event and on what it reads back through the `DomainIndexes` it is given. No clock, no randomness, no outside state: a rebuild must give the same indexes.
- Event payload formats are the module's to version. Events written today must stay readable by every later version of the module.
- `event_types` lists every type the module has ever written, not only the ones it still writes. The engine hands `apply` only listed types, in a rebuild too. A type removed from the list is left out of the rebuilt indexes without an error; its events stay in the database, and listing it again with a new `version` brings them back.
- One command writes at most one event per stream.
- Authorization inside the module is the module's own decision. The server supplies the caller's identity (`AuthUser`) and rechecks the credential at the write (`DomainContext::write`).

## The three questions (`docs/VISION.md`)

1. *Does this get in the way of someone who only wants to talk?* No. The stock server registers no modules; with none, the database has no table for modules and the router has no extra routes.
2. *Does this make installing, backing up or restoring harder?* No new file. A module's events and indexes are in the one database.
3. *Does every word the user sees about privacy match what the code enforces?* A module's events are server-readable, like any server-side record. A module must not present its records as end-to-end encrypted.

## Not done yet

- **Other start modes.** Only the normal server path loads modules. The helper and Planner modes open the data without them and leave what belongs to a module alone.
- **SQL tables.** An index is an ordered map of bytes in one table with a key and a value. Tables with columns are a later step.
- **Admission inside the writer.** A module cannot yet refuse a command inside the writer (for example "stock would go negative"), and has no gap-free number series.
- **Durable command ids.** `idempotency_key` de-duplicates only while the process lives.
- **Listing.** Modules do not appear in `GET /api/addons`, and there is no frontend extension point.

## Tests

- `core/crates/wabidb/tests/domain_modules.rs`: a write is there when it returns; names of others are refused; the same indexes after a restart, after a start without the module, and after a change of version.
- `core/crates/wabi-server/tests/domain_modules_contract.rs`: a module defined in the test file serves authenticated routes through the production API router, keeps its records across a restart, and is absent from a server built without it.
