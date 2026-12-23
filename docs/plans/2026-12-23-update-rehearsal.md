# Rehearsal of the next update

**Draft, 23 December 2026.** The rehearsal is still running; the tables follow.

## Found, and worth knowing before anything else

**A wrong root key is not noticed (both versions, so not caused by the update).** Everything Wabi stores is locked with one key. It is in the file `wabidb/root_key` in the data folder, or in the line `WABIDB_ROOT_KEY` in `.env`. The line in `.env` wins.

What happens when that line suddenly holds another key, tried with both versions and made-up data:

| Step | What one sees |
|---|---|
| Start with another key | The server starts. All old messages are there. No warning. |
| People write | Works. The new writing is locked with the new key. |
| Put the right key back | The server starts, everything is there. |
| Later the server has to rebuild its data (its snapshot file is missing or damaged) | **It does not start, with neither key.** "not all indexed events could be recovered" |

So nothing is lost at once, but the way to recover is gone, and nobody is told. It can happen by adding `WABIDB_ROOT_KEY` to the `.env` of a server that already runs with its own key file, or by starting it with the `.env` of another server.

**Until it is repaired:** never add or change `WABIDB_ROOT_KEY` on a server that already has data. If the line was never there, leave it out.

**A repair to consider (not built, because it changes when a server may start):** at the start, try the key on the newest, a middle and the first stored entry. When it opens none of them, refuse to start and say that this is not the key of this data. When it opens at least one, start as today, so that a server which already went through a change of key keeps working, and say so in the log.
