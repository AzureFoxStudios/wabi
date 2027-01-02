# Documents, Sheets, and Present operations

How Documents, Sheets and Present work for whoever runs a server. All three are live and count as a preview. Sheets was compared with LibreOffice, never with Excel itself; what each update brought is in the [change notes](../../changes/README.md). Documents stays a Markdown editor on purpose, without fonts, sizes or underline; that and the other choices are in the [plan of 16 November 2026](../plans/2026-11-16-office-ux-parity-plan.md).

## Independent installation and data ownership

Documents use the shared workspace foundation. Sheets and Present are independently selected authoring addons. Build with `WABI_WORKSPACE_ADDONS=none`, `sheets`, `present`, or `all` (the default, used by the server, desktop and mobile builds); the lightweight audience view remains available without importing either authoring package. These are build selections, not a remotely downloadable runtime addon installer.

Enabling a packaged addon in the client and permitting it on the server are separate controls. Disabling an addon does not intentionally delete its local documents, pending edits, originals, recovery data, or private notes. Resolve local storage failures or export recovery before closing a workspace. A browser's own storage eviction or the user clearing site data can still remove device-local information; keep explicit backups for important work.

Local drafts are scoped by account and server. Sharing is an explicit upload to the chosen Wabi server and uses server-enforced artifact permissions. The server operator can read uploaded artifact contents; this feature does not claim end-to-end encryption. A link alone grants no new access. Snapshot publication and live synchronization are distinct modes.

A shared file sends what waits on the device while it is open, once more when somebody looks away or closes it, and after that from the background: when the app starts, when the connection is back, and otherwise after 5, 10, 20 and then every 30 minutes as long as something waits. One file that doesn't get through doesn't hold up the others. What somebody typed in the very last second before they switch to another server or sign out waits until they are back in this account. The list of files that wait is `wabi-office-waiting` in the browser's local storage; the work itself stays in the file's own record until the server has taken it. A pile the server refused goes out again only when something in it, the person's rights or the protected cells change, or after five minutes.

While a file is frozen (Snapshot), only its owner can type in it, and their draft leaves the device only with **Publish revision**. What an editor typed just before the freeze stays on their device and goes out when the owner opens the file for editing again. An owner with two devices can publish from both: the newer state is fetched and merged first.

## Editing and handoffs

The document editor preserves local edits and unsubmitted review drafts. The spreadsheet editor additionally retains unfinished cell entries and conflicting scalar versions. A protected range is enforced by the server, not merely by a disabled input.

Discuss in chat stages an unsent, access-controlled reference. It does not send a message, replace the existing composer draft, or attach selected source data automatically. Create private task saves a private Planner item containing the reference. Text quotes and private selection labels are stripped from copied URLs. References identify stable rows, columns, slides, and native objects rather than positional indexes.

For delimited spreadsheet input, UTF-8 CSV/TSV values remain literal text, including leading zeros and strings beginning with `=`. A column that holds nothing but numbers under its title becomes numbers. Safe-text CSV/TSV export puts a `'` before anything a program could take for a formula, also after a `;`, a tab or a line break inside a cell. In an XLSX file, days, times, money, percent, column widths, colors, color rules and merged cells stay what they are; in an ODS file all of these but the colors and color rules.

A formula leaves as a formula if every function in it calculates inside the file: those Wabi knows, and a fixed list of others that Excel knows (`HARMLESS` in `excelFormulas.ts`). One Wabi can't work out keeps the last result of the file, and is marked as old as soon as something in the spreadsheet changes. A formula that fetches from the internet, starts another program or points at another file leaves as text, whoever put it there. INDIRECT counts among those, because it can make a link out of text. Before saving, the app lists what it finds in the file that the new one won't hold; the original file always stays available on the device that opened it. Somebody else who saves a shared spreadsheet is told that the file it came from may have had more.

Printing, or saving as PDF, goes through the print window of the browser and takes the sheet as it is seen, sorting and filter included. Up to 100,000 cells go at once. Nothing leaves the device for it. Resolve scalar conflicts before exporting a workbook.

Current import limits are 12 MiB originals, 20 sheets, 10,000 rows, 256 columns, and 50,000 populated cells per spreadsheet import. These limits are deliberately visible; they do not establish acceptance of a 100,000-cell import target.

## What a shared spreadsheet takes

The server checks the whole workbook at every change and every time somebody opens it, history and removed sheets included (`core/crates/wabi-server/src/api/workspace_sheets.rs`). It calculates nothing, so it takes a function by the shape of its name: a capital first, then capitals, digits, dots and underscores, 40 characters at most. Functions that fetch from the internet or start another program (`REACHES_OUT`: WEBSERVICE, IMAGE, RTD, CALL and others) stay refused, because older apps would write them into an Excel file as live formulas. A formula holds at most 512 parts and 48 levels (about 28 functions inside one another), a sheet at most 100 color rules; the app stops at 50. A whole workbook holds at most 300,000 stored values, history included (`workspace_crdt.rs`); a typed cell takes five or six, a formula like `=A1+B1` about 22. The app doesn't count them yet.

`GET /api/workspace/capabilities` lists in `sheetRules` what the server takes beyond the first version: `functions`, `underline`, `color`, `colorRules`, `times` (cells that show a time, and the number format kept with an entry, `shows`: a day stays a day when somebody else makes the cell bold at the same moment), `whole` (whole columns and rows such as `A:A`), `charts` (charts that stay with the sheet, `turned` says whether rows or columns are the bars), `merges` (merged cells), `codes` (how an Excel file writes a number, kept for the next file). The app keeps out of a shared spreadsheet what its server doesn't list, and tells the person. Whoever adds something to the stored workbook adds a name to `RULES` there and to `sharedLimits.ts` in the app, or one refused thing holds up everything typed after it.

A color rule that covers a protected cell belongs to the owner, because it can make the number invisible. The same goes for moving a protected row into or out of a colored range, also when other rows of the same protection stay where they are.

A refused change stays on the device, with everything typed after it, and the app says so. It keeps bringing in what others write. It sends the waiting changes again when something changes, when somebody presses Retry or opens the file again, when the server comes back after being away, and otherwise every five minutes. Documents and presentations use the same loop (`frontend/src/lib/workspaces/session.ts`).

A server without `sheetRules` doesn't open a shared spreadsheet that holds one of these things. After going back to an older version, such spreadsheets open again with the next update; nothing in them is lost.

## Present and audience privacy

Present includes ordinary slide templates and native object layouts. Native objects have stable identifiers, normalized geometry, text, inline raster images, simple shapes, tables, and pinned numeric charts. Charts store copied public values, not a live connection or an embedded copy of a private workbook. Native PPTX chart export uses bars and labels without an embedded workbook. Supported export is a subset, not a promise of arbitrary PowerPoint or OpenDocument round-trip fidelity.

Speaker notes are device-private and separated from the shared deck. Hidden slides and removed objects are excluded from the public audience rendition. Unused legacy slide body/image fields are not included in canvas audience output. A private notes backup is explicitly different from normal audience exports.

Starting a room presentation requires a preview and explicit approval. The room uses a pinned audience revision: authoring changes do not silently change the audience. "Show the new version" previews the new revision and checks it again after synchronization. Removing or hiding the currently displayed slide requires an explicit destination. Losing the presenter heartbeat or restarting the authority pauses control; resume or handoff is explicit. Returning to a local deck restores its saved presentation association.

PDF imports are static rasterized pages, not editable source objects. Current limits: 40 PDF pages, 100 visible room slides, 200 stored slides including removed ones, and 64 stored objects per native slide including removed ones. Layout replacement is undoable; recovery backups preserve the source model.

## Optional PowerPoint / ODP compatibility converter

The ordinary install does not require LibreOffice or Gotenberg. The optional gateway accepts `.pptx` and `.odp` only after the user explicitly approves uploading the entire original. That original can contain private notes, hidden slides, or embedded material; consent is about the original upload, not merely the visible output. Nothing from conversion is automatically published to a channel.

The supplied opt-in configuration is:

```sh
docker compose -f docker-compose.yml -f docker-compose.office.yml --profile office-conversion up -d --build
```

Present must also be enabled in Wabi. The override configures `WABI_OFFICE_CONVERTER_ENABLED=1` and the fixed internal `WABI_OFFICE_CONVERTER_URL`. Leaving the override unused keeps conversion disabled. Do not expose the converter port publicly or mount private data, the source tree, or the Docker socket into it.

The sidecar is pinned to Gotenberg 8.37.0, non-root and read-only, with dropped capabilities, resource limits, ephemeral temporary storage, an internal network, disabled URL downloads/webhooks/Chromium routes, and denied outbound URL access. Custom deployments must preserve those controls. Optional basic authentication can use `WABI_OFFICE_CONVERTER_USERNAME` and `WABI_OFFICE_CONVERTER_PASSWORD`; keep credentials in deployment secrets, not source control.

The gateway validates actual ZIP expansion, format identity, entry paths, size limits, and rejected active-program content without extracting archives to disk. It allows one conversion at a time, four requests per user per minute, a 30-second upstream request, and a 12 MiB PDF response. It rechecks account admission and addon permission after conversion.

Conversion returns a static PDF with hidden slides, notes pages, original-document attachments, and form fields excluded. The browser turns PDF pages into a separate private native deck and retains the original file for recovery. Fonts, layout, and unsupported media can differ. Review the conversion preview before creating or presenting the copy. Cancellation discards the result but cannot retract original bytes already delivered to the operator's converter. The gateway does not persist the original as a shared artifact; the operator's infrastructure and logging practices remain a separate trust consideration.

## Verification and release discipline

`Office workspace acceptance` runs frontend checking, focused models and real file round trips, real Rust Authority/storage contracts, Chromium and Firefox checks, optional converter fixtures with private-marker assertions, and independent addon build-content checks. All strict outcomes must pass. Logs and tested commit identifiers are retained in the `office-workspace-evidence` artifact. Continue-on-error on diagnostic stages does not waive the final strict gate.

Native desktop/mobile acceptance, owner tests, performance targets, and the full 36-scenario checklist must be reported separately. Neither a successful build nor model-only tests prove them. Remove source-writing development workflows before marking the PR ready. Do not deploy this draft based solely on this guide.

## October 2 integration boundary

The integration branch preserves the Authority's global 2 MiB JSON request
budget for everything but work in shared files: a new file, changes to one and a
suggested wording may bring 17 MiB, which is what a file of 12 MB takes as text.
Texts are limited in characters, the same number in every script: 1,048,576 in a
document or a suggested wording, 2,000 in the title of a slide and 16,000 in its
text. The converter format limits are additional upper bounds, not a promise that
a large local file fits. A
request rejected for size leaves local work available; reduce the import or
export a private copy before sharing. This integration does not weaken the
server's auth, guest/bot admission or current rules acknowledgment checks.
Accepted Office operations retain current credentials and membership through
actual completion even if the client disconnects. Documents/Sheets/Present
use only the active Yjs implementation; older field-sync alternatives remain
historical branches, not another mounted editor or API.
