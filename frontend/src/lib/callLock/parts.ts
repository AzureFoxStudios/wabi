/**
 * parts.ts: what locks a call, in one piece. It comes with the first call and not with the app. Only callLocks.ts brings it: everybody
 * else takes the types from the files here and nothing more (scripts/check-first-visit.mjs).
 */

import { CallLock } from './callLock';
import { GroupLock } from './groupLock';
import { LockedWire } from './lockedWire';
import { RoomLock } from './roomLock';

/** One thing with everything in it, because the exports have other names in a file of the build (loadLater.ts). */
export const callLockParts = { CallLock, GroupLock, LockedWire, RoomLock };
export type CallLockParts = typeof callLockParts;
