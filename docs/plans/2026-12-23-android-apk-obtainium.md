# A signed Android app, and updates with Obtainium

**Prepared 23 December 2026, on the audit branch. Nothing is published, no key was made.** The guide in part 3 becomes true on the day part 1 is done; until then it must not go to the README.

**30 December 2026:** the means for points 1 and 2 of part 1 are there for the development build: `scripts/make-android-key.sh` for the owner and the signing in `mobile-native-build.yml` ([how it works](../deployment/BUILD-NATIVE.md#phone-builds-and-pwa)). The key itself is made when the owner runs the script. Still open: a release build (this one can be looked into with a cable), higher numbers, and the file with a release.

## Today

| | v0.8.0 (15 November) | `dev` (22 December) |
|---|---|---|
| Package | `chat.wabi.app` | the same |
| Version name / number | 0.8.0 / 8000 | 0.8.0 / 8000 |
| Kind | debug, arm64 only, 209 MB | debug, arm64 only, 211 MB |
| Certificate (SHA-256) | `6ce139d7…500d24`, "Android Debug" | `b7eb940d…374a8e`, "Android Debug" |

Two keys and one number: neither file installs over the other. Obtainium would download it, and Android would refuse it. A debug build also lets anybody with a cable look inside the app, and allows unencrypted connections, which the release build forbids (`build.gradle.kts`).

## 1. What a release needs (the owner's part)

1. **One key for good.** Made once, on the owner's computer (`keytool`, see [Tauri: Android signing](https://v2.tauri.app/distribute/sign/android/)). Two copies in two places. If it is lost, everybody has to remove the app and start again. It never goes into the repository, a card or a chat.
2. The release build reads it from a file that is not in the repository, or from a secret of GitHub. That is a change of the release workflow, and not made here.
3. **A higher number every time.** Tauri makes 0.8.1 into 8001 (major × 1,000,000 + minor × 1,000 + patch). Development builds need numbers of their own, or people on them cannot come back to a release. A second package name for them is the clean way: `chat.wabi.app.dev`.
4. One last time everybody removes the old debug app. Say it in the release text, with: "Sign in on another device first, and check that you can read your encrypted chats there."

## 2. What each release carries

| | Rule |
|---|---|
| Tag | `v` and the version, `v0.8.1`. Obtainium takes the version from the tag, so a tag that never changes (`dev`) never shows an update |
| File | `Wabi_<version>_android-arm64.apk`. One name that never changes its form; no "debug" in it |
| Not a pre-release | Obtainium passes over pre-releases unless told otherwise |
| `SHA256SUMS` | with the APK in it |
| In the text | the certificate's SHA-256, always the same line |

Before publishing: `apksigner verify --print-certs` shows the known certificate · `aapt2 dump badging` shows `chat.wabi.app`, a higher number and no `application-debuggable` · it installs over the last release on a real phone, still signed in, encrypted chats still readable.

| Case to try with made-up files before the first release | Expected |
|---|---|
| Tags `v0.8.1`, `v0.8.10`, `v0.9.0` | in this order, numbers 8001, 8010, 9000 |
| Release without an APK, or with a broken one | nothing offered, or the installation refused; the app stays |
| APK with another certificate | Android refuses it, the app stays |
| The same version again | no update shown |

These need Obtainium on a phone or an emulator and were not run.

## 3. Draft for people: get Wabi and its updates with Obtainium

> [Obtainium](https://github.com/ImranR98/Obtainium) is a free app that fetches other apps from where their makers publish them. Wabi is not in the Play Store.
>
> 1. Install Obtainium from its own page.
> 2. **Add app**, and paste `https://github.com/AzureFoxStudios/wabi`.
> 3. Under the filter for APK files write `android-arm64\.apk$`. Leave pre-releases off.
> 4. **Add**, then **Install**. Android asks once whether Obtainium may install apps.
> 5. Compare the certificate, if you like: Obtainium shows it on Wabi's page. It must be the line in the release text.
>
> Obtainium tells you when there is a new version; you press **Update**. You stay signed in.
>
> **"App not installed" or "conflicts with an existing package":** the installed Wabi comes from somewhere else (an old test version, or F-Droid). It has to be removed first. Before that, sign in on another device and check that you can read your encrypted chats there.
>
> Phones of the last years are arm64. An older phone (32 bit) cannot run this file; use Wabi in the browser.

The words for the menus follow Obtainium's source of today; look at them once on a phone.

## Coming up

Android asks makers of apps to register (developer verification). Since 30 September 2026 this holds for participating stores in Brazil, Indonesia, Singapore and Thailand; elsewhere from 2027. For an app that people install themselves Google says it does not apply yet; later an unregistered app needs Android's "advanced flow" or a cable. Registering means giving a name and address to Google: a decision for the owner ([FAQ](https://developer.android.com/developer-verification/guides/faq), read 23 December 2026).

Sources: both APK files, `src-tauri/gen/android/app/build.gradle.kts`, `mobile-native-build.yml`; Obtainium [`github.dart`](https://github.com/ImranR98/Obtainium/blob/main/lib/app_sources/github.dart); Tauri docs on [version numbers](https://github.com/tauri-apps/tauri-docs/blob/v2/src/content/docs/distribute/google-play.mdx). Whether Obtainium itself compares certificates before it installs was not found; Android does in any case.
