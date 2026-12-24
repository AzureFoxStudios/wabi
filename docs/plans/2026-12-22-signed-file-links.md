# Files open only for people of the server, and a deleted message closes its files

Branch `claude/signed-file-links`, from `claude/bold-pasteur-gfch5s` at b7abf40.
On the audit branch only once merged; nothing here is deployed.

The owner's words: uploaded files are "a + b" (the link is still needed, the
person must also be signed in, and deleting a message stops its files being
served); how long a link lasts is the owner's to choose; "get the file safely
across". The task records are the `u1-` tasks and `f8-web-signout-tells-server`
in `docs/audits/evidence/2026-12-authz/results/round8-build-order.json`. Every
task on its "held" list stays unbuilt: a stopped file is **refused, not erased
from the disk**.

## What changes

1. **A deleted message closes its files.** Once the delete is saved, each file
   of the message that its author uploaded into that room, and that nothing
   else uses, answers 410. The bytes stay on the disk.
2. **Signed links.** `POST /api/upload/links` gives a signed-in person
   `/uploads/<name>?lk=1&le=…&lu=…&lsi=…&li=…&ls=…`. While the owner's switch
   "Files open from a plain link" is on (it is until the owner turns it off)
   nothing is refused that opened before.
3. **The app asks for signed links** for everything it shows or downloads, and
   asks again before a link runs out and after an error.
4. **Signing out in the app tells the server**, which ends that sign-in's links.
5. **Two owner settings**: the switch, and the longest life of a link (1 to 168
   hours, 12 unless changed; a guest's at most 24).

## Choices made here

- **"In use" is looked for everywhere, not in a list of places.** The check
  reads every stored row and every settings file for the file's name and leaves
  out only what is named as not a use (the upload records themselves, reports
  and incidents, deleted things). A store added later counts by itself. A wrong
  answer then keeps a file open; it never closes one that is still shown.
- **The check runs after the delete is saved.** If two messages with the same
  file are deleted at the same moment, whichever looks last sees both gone.
  Looking before the save would let both keep it for each other.
- **A forward that is sent during the check wins.** Every message write notes
  the files it names while a check is running, and the close is decided under
  the same lock as message writes.
- **Reports do not keep a file open.** Closing erases nothing, so a report
  loses no evidence on the disk.
- **The settings live in `upload_links.json`** on the shared sidecar store
  (`sidecar_store.rs`), saved and read through the same address as the other
  owner settings (`/api/admin/policies/upload_links`). The records said
  `admin_policies.json`. There a damaged file refuses every save, so the owner
  could not repair this setting from the app, and damage by another setting
  would close files. Here a save by the owner over a damaged file keeps the
  damaged copy beside it and writes a new file.
- **A link carries the server's time.** The answer says how many seconds each
  link has left by the server's clock, so a device with a wrong clock renews at
  the right moment. The server accepts a link up to 60 seconds longer than the
  setting, for a clock that was set back a little; it accepts none that ran out.
- **While plain links are on, the app signs nothing.** It asks the server once per
  session how files open and is told at once when the owner changes it.
- **The app keeps addresses plain in its data** and signs where something is
  drawn. One watcher for the whole page renews every file address before it runs
  out and repairs one that failed, so a picture cannot be forgotten by one screen.
- **A file waits for its link.** Until the link is there the browser gets an empty
  picture instead of the plain address. Asking twice for each file reached the
  server's limit of 10 files a second (20 at once), and a room with 16 pictures
  showed a third of them. Files refused because of that limit are tried again one
  after the other, below the limit, also while plain links are on. 60 pictures in one
  room take some seconds longer, and all show.
- **A link goes only on a whole address.** An address of another site that has
  `/uploads/…` somewhere inside is left alone; a link put into it would be sent there.
- **All files of a message are looked for in one pass**, outside the lock a ban
  waits for. A message may carry 500 files.
- **Which files are being closed is noted first** (`upload_closings.json`), so a stop
  in the middle does not leave them open for good.
- **A damaged settings file stays in place until the new one replaces it.** Moved
  away first, a repair cut short would have opened every file at the next start.
- **"Copy link", share and reverse image search use the plain address.** A search
  site can therefore not fetch a file while plain links are off. Handing it a link
  that opens the file would give it a key.
- **The life of a link is a number in hours**, shown as a row in Admin › Storage
  and in the Rules overview.
- **The desktop app may now send the "password typed again" proof**
  (`X-Stepup-Token`). The server did not list that header for pages from another
  origin, so the desktop app could save no setting that asks for the password.
- **Room membership is not checked**, before or after. Anyone signed in who has
  a file's address can open it, and a signed link opens it for whoever holds it.

## Order of answers at `/uploads/<name>` while plain links are off

400 for a malformed name, then 401, then 410, then 404. A stranger gets the same
401 for a file that exists, was closed, or never was. Public without a sign-in:
the server's icon and banner, and the front-page pictures that `GET
/api/frontend-metadata` already shows to everyone.

## Tests

Server: `message_delete_upload_contract`, `upload_link_contract`,
`upload_range_contract` (unchanged), `regional_upload_cache_contract`. App:
`src/lib/fileLinks/*.test.ts`, `scripts/signed-file-links-browser-smoke.mjs` and
`scripts/upload-links-setting-browser-smoke.mjs`.
