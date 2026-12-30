/**
 * What the app's own rules keep out, on a computer and on Android.
 *
 * `csp` in `src-tauri/tauri.conf.json` lets no frame and no program of another
 * site into the packaged app. A YouTube or Spotify player and a page in Glance
 * would stay an empty box there, so those places say it and lead to the browser. `desktopEmbeds.test.ts` fails
 * when the rules change and this does not.
 */
import { isTauriRuntime } from './tauri-platform';

/** The dev server sends no such rules. */
export const embedsBlocked = (): boolean => isTauriRuntime() && !import.meta.env.DEV;

/**
 * Whether `steam://` can start a game. In the app's window it does not: the
 * address would replace all of Wabi with an error page, and the app hands only
 * web, mail and phone links to other programs.
 */
export const canLaunchSteam = (): boolean => !isTauriRuntime();
