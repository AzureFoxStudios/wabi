/** pictureTrouble.ts: why a picture in a call is not what it should be, for the screens. */
import { writable } from 'svelte/store';
import type { PictureWeakness } from './pictureBrake';

/** Small, one now and then or none because a line is weak, or nothing comes although the camera is on. */
export type PictureTrouble = PictureWeakness | 'gone';
/** Session id → videoStreamKey, `own:camera` and `own:screen` for one's own. `own:voice` is 'gone' while there is no signal:
 *  nothing gets out, and nothing comes. What this person does without because of their own line is 'off': `own:pictures` all
 *  of them, `own:cameras`, `own:sound` that of a screen. */
export const wabidbPictureTrouble = writable<Map<string, Map<string, PictureTrouble>>>(new Map());

/** Whoever carries pictures: a lane over the server, or a direct connection. */
interface Carrier { readonly viewSessionId: string }
const troubles = new Map<Carrier, Map<string, PictureTrouble>>();

export function tellTrouble(carrier: Carrier, key: string, trouble: PictureTrouble | null): void {
  const mine = troubles.get(carrier) ?? new Map<string, PictureTrouble>();
  if ((mine.get(key) ?? null) === trouble) return;
  if (trouble) mine.set(key, trouble); else mine.delete(key);
  if (mine.size) troubles.set(carrier, mine); else troubles.delete(carrier);
  show();
}

/** It carries nothing any more. */
export function forgetTroubles(carrier: Carrier): void {
  if (troubles.delete(carrier)) show();
}

function show(): void {
  const all = new Map<string, Map<string, PictureTrouble>>();
  for (const [{ viewSessionId }, one] of troubles) all.set(viewSessionId, new Map([...(all.get(viewSessionId) ?? []), ...one]));
  wabidbPictureTrouble.set(all);
}

/** The pictures it said something about. */
export const troubledPictures = (carrier: Carrier): string[] => [...(troubles.get(carrier)?.keys() ?? [])];
