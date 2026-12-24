# How the apps update today, and what a quiet update would need

**Read-only study, 23 December 2026, on the audit branch.** Nothing was built, released or changed. Card "Audit updater and decide quiet-update policy"; the card that builds it waits for the owner's answer at the end.

## What happens today

| | Desktop (Windows, macOS, Linux) | Android |
|---|---|---|
| Looks for a new version | Only when somebody presses **Check for updates** (Wabi menu, or Settings › Desktop app). Never by itself | Never. The app has no updater |
| Where | `releases/latest/download/latest.json` on GitHub. With **Get development builds** on: the rolling `dev` release | A person downloads the APK again |
| Proof | Each file is signed. The public key is in the app (`tauri.conf.json`), and Tauri's check cannot be switched off | None that helps, see below |
| Asks first | Yes: "Install version … and restart" | Android's own question |
| Then | Downloads, stops a community hosted on this computer, installs, restarts (`src-tauri/src/updater.rs`) | – |
| Going back | By hand: install the older file. No automatic way back | By hand, and only after removing the app |

The web app is not in this study: it always comes with the server.

## What is wrong today

1. **The normal channel finds nothing.** `releases/latest` is still v0.2.2 of January 2026, which has no `latest.json`; v0.8.0 is a pre-release and has none either. So the normal channel can only answer "Could not check for updates" (the release list was looked up on 23 December 2026; the button itself was not pressed). Only development builds update.
2. **An Android update cannot be installed over the old one.** The two published APKs (v0.8.0 and `dev`) are signed with two different throw-away keys, made new by each build, and both carry the version number 8000. Android refuses the second one. Removing the app first deletes what only the phone holds: the sign-in, and the encryption keys of that device. Both files are debug builds.
3. **Leaving the development channel leaves a person behind.** Development builds are called 0.8.1730 and so on. A later 0.8.1 counts as older, so nothing is offered until 0.9.0.
4. **An update can end a call.** After the press the download runs, and the restart comes whenever it is done. Nothing looks whether a call or a hosted community is in use.
5. **The version number in `latest.json` is not signed**, only the files are. Whoever could change the release on GitHub could offer an old, truly signed version as a new one.
6. A failed check shows the technical reason in English.
7. Windows and macOS do not know the publisher: the workflows hold no certificate of Apple or Microsoft, so both warn at the first installation.

## Recommendation

**Tell quietly, never install by itself.** An installation restarts the app and stops a hosted community; that stays a person's decision.

- The desktop app looks once a day, at a random minute, never in the first ten minutes after the start. It sends nothing about the person; GitHub sees the address of the computer, as at any download. A switch turns it off: "Look for new versions".
- A new version is a small dot on the Wabi menu and a line in Settings. No window, no sound, no message.
- "Not now" hides the dot until the next version. An important security version shows its line again after a week, and can be put away too.
- **Install** waits while a call runs or people are connected to a community hosted here, and says so: "Install when the call is over".
- Offline or a failed check: nothing is shown; Settings says when it last worked.

| Tried with | Expected |
|---|---|
| Start, sign-in, first ten minutes | no request, no dot |
| In a call when a version appears; Install pressed in a call | nothing moves; it waits and says so |
| Offline, 404, broken `latest.json`, wrong signature, download cut off | the app runs on, nothing installed |
| "Not now", restart, a newer version | stays hidden; then shown once |
| Switch off | no request at all, the button still works |
| Phone width, keyboard, screen reader, three languages | as in the design contract |

Urgent and small: point 1 (a published release with `latest.json`) and point 2 (one lasting Android key). Important and medium: points 3 and 4. The dot is comfort. Points 5 and 7 can wait.

## What the owner decides

1. Is "tell quietly, never install by itself" right? (recommended: yes)
2. May the app look once a day without being asked? (recommended: yes, with the switch)
3. When does the first release that counts as the latest one appear? Without it no updater works, however good.
4. The Android key: see [the APK and Obtainium page](2026-12-23-android-apk-obtainium.md).

Sources: `src-tauri/src/updater.rs`, `shell_commands.rs`, `frontend/src/lib/desktopShell.ts`, `scripts/updater-version.mjs`, `.github/workflows/build.yml` and `mobile-native-build.yml`; the release list of the repository; [Tauri: updater](https://v2.tauri.app/plugin/updater/); [Android: sign your app](https://developer.android.com/studio/publish/app-signing). Certificates and version numbers were read out of the two APK files themselves. No installation was tried on a device.
