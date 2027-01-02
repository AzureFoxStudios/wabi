# Program code comes from Wabi only

Status: built on `claude/project-vr`, 23 December 2026: not in `main`, not live. Built by an AI agent;
an AI reviewer tried to break it (last section). No person has reviewed it.

When somebody opened a 3D model, the web app downloaded the 3D engine from `esm.sh`, and for STEP and
IGES drawings a reader from `esm.sh` and `cdn.jsdelivr.net`. Such a program runs with everything the
signed-in person may do. Whoever controls that site could have read their messages. Now both are part
of Wabi.

## What a person notices

- Models open without the internet, as long as the Wabi server can be reached.
- **STEP, IGES and 3MF files open.** They did not before, on any server, for reasons that had nothing to
  do with where the engine came from (below).
- In the desktop app STEP, IGES and 3MF no longer show "can't show these files" (not tried in the
  packaged app).
- A glTF model that keeps a picture or a shape on another site opens without it and says so.
- "Try sample" shows a small bearing made for Wabi. Before, it fetched a model from GitHub.

## Everything that comes from another host at run time

| What | Where | What was done |
|---|---|---|
| 3D engine, three.js 0.181.1 | `ModelViewer3D`, `ThreeMFViewer`, `OcctCadViewer`, `model-loader.worker.ts` | In Wabi, `frontend/src/lib/threeEngine.ts` |
| STEP/IGES reader and its WebAssembly, `@sunbox/occt-import-js` 0.0.28 | `occtCad.worker.ts` | In Wabi, unchanged |
| Sample model | `ModelViewportTab.svelte` | In Wabi, `static/sample-model.glb` |
| Parts of a glTF file that name another site | the 3D engine | Refused |
| **YouTube's remote control (`iframe_api`)** | `watchPlayer.ts`, Watch together (until January 2027 `YouTubeWatchEmbed.svelte`) | **Left: still a program of YouTube in the page**, loaded only after somebody pressed Join or Start. See the question below. The desktop app does not load it |
| Cloudflare's visitor counter | `Caddyfile.tunnel`, `Caddyfile.tunnel-edge` | Left. Wabi does not load it; Cloudflare adds it for an operator who switched it on there |
| Letters on the map | `MapVectorStage.svelte` | Left. They are map data from OpenFreeMap, like the map itself, not program code |
| Players and pages in a frame: YouTube, Spotify, Sketchfab, OpenStreetMap | several | Not part of this. A frame cannot read Wabi |
| A background effect from the person's own file | `importEffect.ts` | Not another host |

Text fonts, the sound decoder, the map engine and the PDF reader were part of Wabi already. The built
app was searched as well: no address of a program, WebAssembly or font is left in it but YouTube's.

## Why STEP, IGES and 3MF did not open

| File | Fault | Repair |
|---|---|---|
| 3MF | The viewer noticed its own finished result as a change and began again, without end | It no longer watches it |
| STEP, IGES | Version 0.0.28 of the reader answers with typed arrays. Wabi took them for bad data: "invalid vertex data" | Both kinds are read |
| 3MF with a picture | It was converted before its pictures were ready, which failed | It waits; a picture that cannot be read is left out |
| STEP, IGES | The reader turns text into code. `Caddyfile.example` and the desktop app forbid that | `embindWithoutEval.ts` stands in for that one step |
| glTF with its shapes inside | The engine reads them with `fetch` of a `data:` address, which no shipped content policy allows | They are decoded in memory |

`embindWithoutEval.ts` knows the two shapes of function the reader writes, and gives back the same
function without running text. A text it does not know is refused. The library itself is not changed.
The test compares its results with the original on three real drawings, in a process where text cannot
become code; the original fails there.

## Loaded only when needed

- The engine is 10 files that a browser asks for when a model is opened. The build stops if one of them
  is needed to start the app.
- The build also stops if it cannot find the engine, or finds it mixed with other code.
- They are not in the offline store of the first visit (`frontend/scripts/on-demand-assets.mjs`). After
  the first use they are, so models then open offline, until Wabi was updated twice without a model being
  opened. The first visit stores 608 files (609 before), and no more bytes.
- For `claude/first-visit`: both branches change the same lines of `build.mjs`. Keep that branch's text
  and take the engine out of its list: `precached = offline.filter(file => !onDemand.has(file))`, used
  for `APP_PRECACHE_URLS` and `assets`. Tried: it builds, 264 files at the first visit and 10 on demand.

## Size

| | Before | After | More |
|---|---|---|---|
| Built web app, all files | 30.3 MB | 44.7 MB | 14.3 MB |
| Server program (unoptimised test build, with the web app inside) | 239.4 MB | 253.8 MB | 14.3 MB |
| What a browser loads for a first GLB / STEP file | from other sites | about 0.2 MB / 4.5 MB, compressed | |

The release program is smaller but grows by the same 14.3 MB, because the files are put in as they are.
The desktop app was not built. It holds the web app once itself and once in the server program that
comes with it, so expect about 14 MB for that program, and about 3 to 4 MB for its own compressed copy;
the download grows by less.

13.3 MB of it is the STEP/IGES reader. That is below the 30 MB at which it would have stayed out, so it
is in the program and no operator has to add a file.

## Content policy

`https://esm.sh` is out of `Caddyfile.example`, `Caddyfile.proxy` and `Caddyfile.tunnel-edge`.
`Caddyfile.tunnel` still allows it: the live server uses that file and the owner decided that nobody else
changes it (question 1). Nothing in Wabi loads from there any more. The desktop app's rules had no other host and are
unchanged. Nothing was widened. An operator with a Caddy file of their own can take `https://esm.sh`
out by hand; leaving it does no harm to how Wabi works.

`frontend/src/lib/foreignCode.test.ts` fails when code, a worker, WebAssembly or a font is loaded from
another host again, or when a policy lets one in. On the code before this change it names 11 places
and the policy.

`Caddyfile.proxy` and the tunnel files still say `'unsafe-eval'`. The drawings were the known reason for
it and do not need it now. It was left, because nobody has tried the whole app without it there.

## Licences

three.js and fflate are MIT. Open CASCADE Technology and the reader around it are LGPL 2.1. The names,
versions, full texts, where the source is and how to use a changed version are in
`frontend/static/licenses/3d-viewer.txt`; every server serves it at `/licenses/3d-viewer.txt`, the
README names it, and Settings › About links to it. This is the agent's reading of the licences, not a lawyer's.

## How it was tried

`model-engine-browser-smoke.mjs` and `model-engine-trouble-browser-smoke.mjs` in `frontend/scripts` run by
themselves on GitHub. They use the built app on a real server, behind the rules of `Caddyfile.example` made
as strict as the desktop app's about files made in the page. Every other host is refused and written down.
At desktop and at phone width they

- open glb, gltf, obj, stl, 3mf (plain, with a picture, with a broken picture), step, stp and igs,
  one of them an assembly of 18 parts, and check the number of triangles and what is drawn;
- go from a drawing to a mesh and back without closing;
- open a model from the device, the sample, and a glTF file that names another site;
- open a broken file of six types, 23 MB of triangles, and a STEP file above the limit of 60 MB;
- close the viewer at four moments of loading three kinds of file; no worker is left and the next
  model opens.

**Not tried:** the packaged desktop app (only its web part was built here, and
`scripts/desktop-dead-ends-smoke.mjs` now expects a STEP drawing to open), Windows, macOS, a real phone,
Firefox and Safari, a real graphics card.

## Questions for the owner

1. **Take `https://esm.sh` out of `Caddyfile.tunnel`?** That file tells the browsers of your visitors
   which sites may run programs inside Wabi. `esm.sh` is still on the list, although Wabi asks it for
   nothing. While it is there, a fault elsewhere in Wabi could be used to run a program from that site.
   Recommended: yes, once the version with the built-in 3D engine is live. Before that, models would stop
   opening. It is one word in one line, and Caddy has to load the file again.
2. **Should YouTube's program go too?** Recommended: yes, as a job of its own. The player can be steered
   by messages to its frame, without a program of YouTube in the page. The shared queue then has to be
   tried with real videos.
3. **Take `'unsafe-eval'` out of `Caddyfile.proxy` and the tunnel files?** Recommended: yes, after the
   browser checks have run once behind that policy.

4. **Keep a copy of the reader's source next to Wabi's releases?** The LGPL asks that people who get the
   program can get the source, and its text speaks of "the same place". Today the licence file links to
   the repository of somebody else, which could disappear. Recommended: yes, an archive of
   `SunboX/occt-import-js` at tag 0.0.28 with its Open CASCADE part, added to each release.

## Chosen by the agent, the owner can change it

- The STEP/IGES reader is in the program, not a file the operator adds.
- Parts of a glTF file on another site are refused. A link to a whole model on another site, which a
  person pastes, still works.
- The sample model is a new, plain one. The old one belonged to somebody else and came from GitHub.

## Noticed and left alone

- The field for a model link accepts glb, gltf, obj and stl, not STEP, IGES or 3MF.
- The text for a broken glb is the engine's own, in English.
- The native 3D window of the desktop app was not looked at.

## The attempt to break it

An AI reviewer who had not built it found no way to make a model file call another site, and no
difference between `embindWithoutEval.ts` and the library's own way (12 kinds of call, 400 drawings read,
no growing memory). It proved eight faults. All are repaired:

| Found | Was so before? | Now |
|---|---|---|
| After a STEP or 3MF file, a mesh chosen under "Recent models" stayed empty | yes | Opens; in the browser check |
| A 3MF file with a picture did not open | yes | Opens; in the browser check |
| A glTF file with 30 MB of shapes inside froze the page for 3 seconds | no | Decoded about 30 times faster |
| With a full browser store the reader did not load at all | yes, for other files | It loads and is just not kept; has a test |
| "Opens offline from then on" was not true after two updates | no | The text says so |
| In a page left open during an update of Wabi, the viewer showed a raw error | no | It says to reload |
| The guard test missed ten usual ways to load foreign code | no | It knows them |
| The licence file named a tag that does not exist | no | Tag and commit |

Two suspicions were followed as well: the build now notices when its list of engine files is wrong, and a
phone app built with Tauri uses the viewer that is part of Wabi. The third is question 4.
