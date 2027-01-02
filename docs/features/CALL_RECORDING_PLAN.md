# Call recording

Anybody with an account who is in a call can record it: a direct call, a group call, or the voice
rooms they are in. The file is made on their device and stays there. The server records nothing.

## What a person gets

- **Record** in the call bar, also when the call is minimized (on a phone: open the call, at the top of
  More), with pictures or sound only. A device
  or an account that can't record sees why, before it tries. The Calls page has the button too.
- One file: everybody's voice and, with pictures, every camera, every shared screen and the names. If
  chosen in Settings › Audio, extra files with single voices. Over the server the others arrive mixed,
  so there they are one extra file together.
- A name such as `Wabi call with Bob, 2026-12-30 16.25.mp4`.
- A download in the browser, `Documents/WabiRecordings` in the desktop app, the share sheet in the
  Android app. Android doesn't say what became of it there, so Wabi doesn't call it saved and keeps its
  copy until the person deletes it, or for seven days.
- After Stop a card says where it is. It can also put the file into the recordings room of the server,
  only on a press and only for that one file (`docs/addons/lore.md` §9).

## The sign

Nothing is recorded while the others can't see who records.

- The page asks the server to put the sign up (`call-recording-set-active`) and starts to record only
  when the server has confirmed it. No answer in ten seconds: no recording, and it says so.
- The server tells everybody in the call, and whoever comes in later as they come in. The recorder has
  to be in that call; the page can't choose who is told. Somebody hears only of the rooms they are in
  themselves.
- Whoever reads a chat meanwhile sees the sign under the header of the page (`CallRecordingSign.svelte`).
- It names people, not devices: if two devices of one person record, it stays until the second stops.
- The sign comes down after the recorder has stopped, never before.
- **A dropped connection.** The server leaves the sign up for 90 seconds after the recorder's connection
  is lost, and the recording goes on for 60. Back in time, the page confirms the sign again. After 60
  seconds it pauses, and goes on when the sign is confirmed again. If the call itself doesn't come back
  it ends, and what was recorded is saved. A direct call ends for the other person as soon as the server
  notices the loss and is not taken up again, so there the recording ends when the connection is back.
- **The others really see it.** Every page in the call says when it has put the sign up, and only then does the
  one who records get a yes. The server waits four seconds for that; without it nothing is recorded. A page
  from before this update shows the sign but can't say so: there it counts that the word was sent. Another
  device of the same person that isn't in the call holds nothing up.
- If somebody's line is so full that the word doesn't fit in, the server tries again until they are told.
- Leaving a room or a group call takes the sign there down, whatever the page says.
- A server from before this can't keep the sign up or tell people who come in later. There the page
  records nothing and says why (it goes by `signLastsMs` in the server's answer).
- The server's answer names the rooms it told (`rooms`). One it has not let this person into yet is left
  out of the recording and asked for again.
- Somebody in a voice room who joins a second one while recording: the recording pauses until the people
  in the second room see the sign too, and takes nothing from there before.
- A call that is only heard beside the recorded one isn't in the file: its people see no sign.

An older page in the same call shows the sign as well. An older page that records has no name for its
recording, so its sign comes down at once when its connection drops.

## How it works

| File (`frontend/src/lib/`) | |
|---|---|
| `callRecorder.ts` | When it runs, pauses and ends. No browser parts, so its test can play through every order of events |
| `callRecordingSnapshot.ts` | Who is in the recorded call, and where their sound and pictures are, over the server or directly |
| `callRecordingAudio.ts` | The mix. Taken before volume and deafen: turning somebody down for yourself leaves them in the file |
| `callRecordingVideo.ts` | Draws the tiles, on a worker's clock because a page in the background gets a slow one |
| `callRecordingFile.ts` | One `MediaRecorder` and where its pieces go |
| `callRecordingKeep.ts` | Every second one piece goes into IndexedDB; the desktop app also writes it into the file. After a crash the next page offers what there was, for seven days, to the same account only. If the storage takes no more, up to 500 MB wait in memory; then the recording ends and is saved |
| `webmLength.ts` | A browser leaves the length out of a .webm. This writes it in |
| `callRecording.ts` | Puts these together, and is what the rest of the app uses |

`src-tauri/src/recording.rs` is the desktop side: it makes a new file in one folder, never over one that
is there, and adds to it. If the disk can't keep up (100 MB waiting), the copy in the browser's storage is
the recording and becomes a download.

## Sound and picture

The own voice and camera go into the file as they are. The others are in it the way the call plays them, and
on a rough line or a busy computer the call keeps more of the voices in hand than of the pictures. What is late
in the call is just as late in the file. Measured over two minutes on a busy machine, over the server: the own
voice within 0.2 s of the own camera; the other person's mostly 0 to 0.5 s behind their picture, more towards the
end, with a few single measurements of up to 0.8 s. Directly between two browsers: within 0.15 s. The browser
check allows the other person's voice half a second for that reason.

## Formats

MP4 with H.264 and AAC where the browser can write it, because that opens everywhere. Otherwise .webm
(VP9 or VP8, Opus), which opens in browsers, VLC, mpv and Windows 11. Chromium also puts VP9 and Opus into
an .mp4; many players refuse that, so Wabi doesn't use it.

Tried on 30 December 2026, all on Linux, with made-up cameras and microphones:

| | |
|---|---|
| Whole calls between two people: `frontend/scripts/call-recording-browser-smoke.mjs` | Chromium 1234 of Playwright: .webm, VP9 and Opus |
| Only the file, 8 seconds with two cameras and a screen | Brave 1.101: .webm, VP9 and Opus. Firefox 162: .webm, VP8 and Opus |
| An hour over the server, both cameras and a shared screen | The same Chromium: 3601 seconds, 120 MB, everybody in it to the end. The page stayed near 100 MB. The recorder's own sound and picture stayed within 0.2 s of each other, the other person's within 1 s, and neither drifted |
| Writing an .mp4 | Not tried: none of these browsers can write H.264 with AAC |
| Chrome, Edge, Safari, iPhone, Android, Windows, Mac, the desktop apps, real cameras | Not tried |
| A long line, 250 ms there and back, 1 packet in 100 lost (`one-bar all --steady --line florida`) | The same Chromium, 13 of 14 steps. In the other one everything was in the file, but how well the other person's voice fits their picture could not be measured |
| One bar of signal | Not tried |

## What it can't do

- The Linux app can't record; Record says so beforehand. Measured on Mint 22 (WebKitGTK 2.52.6, GStreamer 1.24.2): its recorder refuses every kind of file, and with the codec package it writes an empty one. A newer GStreamer was not tried. A browser on the same computer can record.
- The opt-in native voice engine of the Linux app has no way out for the recorder either. Should the app's own recorder work one day, Record says that instead.
- A phone that locks its screen stops the page, and with it the recording. What was recorded is kept.
- Guests can't record.

## Ideas, not built

Choosing the folder in the desktop app, voice effects, a soundboard, turning a .webm into an .mp4 afterwards.
