#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const root = resolve(import.meta.dirname, '..');

const init = spawnSync('bunx', ['tauri', 'android', 'init', ...args], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32'
});
if (init.status !== 0) process.exit(init.status ?? 1);

const activity = resolve(
  root,
  'src-tauri/gen/android/app/src/main/java/chat/wabi/app/MainActivity.kt'
);
if (!existsSync(activity)) {
  console.error(`[android:init] generated MainActivity not found: ${activity}`);
  process.exit(1);
}

// The init keeps files that exist. A project made anew has no "share to Wabi" and no code for it.
const manifest = resolve(root, 'src-tauri/gen/android/app/src/main/AndroidManifest.xml');
if (!readFileSync(manifest, 'utf8').includes('android.intent.action.SEND') || !existsSync(resolve(activity, '../PhoneSharePlugin.kt'))) {
  console.error('[android:init] sharing is missing from the Android project; restore AndroidManifest.xml and PhoneSharePlugin.kt from git');
  process.exit(1);
}

// Until 31 December 2026 this wrote its own short MainActivity over the one in git, on every build,
// and what had been added there never reached a phone.
const window = readFileSync(activity, 'utf8');
if (!window.includes('initNdkContext(this.applicationContext)') || !window.includes('setSupportMultipleWindows(true)')) {
  console.error('[android:init] this is not Wabi\'s MainActivity.kt; restore it from git');
  process.exit(1);
}
console.log('[android:init] the Android project is the one from git');
