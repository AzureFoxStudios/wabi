# Upload animations

While a picture uploads, the picture itself is the progress: it starts black and white and takes on
its color as its bytes go up. There are five ways for it to arrive, and the plain bar. Which one is
used is chosen in Settings › Appearance › Effects and kept on the device (`localStorage`, `wabi.uploadArrival`).

| File | What it does |
|---|---|
| `kinds.ts`, `choice.ts`, `run.ts` | The small part everybody downloads: names, the choice, what an upload is doing |
| `views.ts` | The rest, downloaded when files are chosen (`UploadArrival.svelte`, `ArrivalOver.svelte`) |
| `paint.ts`, `fields.ts` | Picture + share sent → pixels. Pure functions, no clock, no graphics card |
| `pace.ts` | Share sent of each file, gliding between reports, finishing |
| `tile.ts`, `source.ts`, `row.ts`, `calm.ts` | One canvas; the picture of a file; how many fit; reduced motion |
| `UploadArrivalSettings.svelte` | The row in Settings › Appearance › Effects |
| `ArrivalPreview.svelte`, `samplePicture.ts` | Its preview, downloaded when it is opened |

## What has to stay true

- The message never waits for a picture: no call in `run.ts` returns anything to wait for.
- Never more shown than was sent, and never finished before the message is on its way (`NOT_YET`).
- The words, the percentage, Stop and the progressbar belong to the composer and do not change.
- Pictures are read from the files on this device. Nothing here sends or logs anything.

## Adding or dropping one

All five and the plain bar are there to stay; the person uploading picks.

To add one: its name in `ARRIVAL_KINDS`, its function in `PAINTERS` (`paint.ts`), its line in `WORDS`
(`UploadArrivalSettings.svelte`) and its two words in `upload_arrival` in the three locale files. The
type check and `choice.test.ts` say what is missing.

To drop one: take the same four things out. A device that had chosen it goes back to the default.
