/**
 * pictureStreams.ts: the pictures of the calls as the screens see them, by call and by person. Kept apart from the lane that
 * brings them (wabidbVideoLane.ts), so that the app opens without the code that only a call needs.
 */
import { writable } from 'svelte/store';

export type WabidbVideoSource = 'camera' | 'screen';

/**
 * Stable stream key: `toStableUserKey(userId):source`. Absent source (video
 * from pre-P1 senders) defaults to 'camera' so old senders still render.
 */
export function videoStreamKey(rawUserId: string, source?: WabidbVideoSource): string {
  return `${stableUserPrefix(rawUserId)}:${source ?? 'camera'}`;
}

/** `user-2:screen` -> ['2', 'screen'] (raw form for reassembler.clearStream). */
export function splitStreamKey(key: string): [string, WabidbVideoSource | undefined] {
  const idx = key.lastIndexOf(':');
  const source = key.slice(idx + 1);
  const stable = key.slice(0, idx);
  return [stable.replace(/^user-/, ''), source === 'camera' || source === 'screen' ? source : undefined];
}

export function stableUserPrefix(rawUserId: string): string {
  return /^\d+$/.test(rawUserId) ? `user-${rawUserId}` : rawUserId;
}

/**
 * Remote video MediaStreams keyed by `videoStreamKey` (`stableUserId:source`,
 * e.g. "user-2:camera" / "user-3:screen"). Consumers must key through
 * videoStreamKey()/toStableUserKey() — never raw envelope ids.
 */
export const wabidbRemoteVideoStreams = writable<Map<string, MediaStream>>(new Map());
/** Session-aware views. The flattened store above remains for legacy surfaces;
 * ownership below ensures removing one call never clears another's same-user
 * feed. Decoders themselves are never shared between sessions. */
export const wabidbRemoteVideoSessions = writable<Map<string, Map<string, MediaStream>>>(new Map());
const remoteOwners = new Map<object, { sessionId: string; streams: Map<string, MediaStream> }>();
const legacyRemoteOwner = {};

/** Whether the LOCAL user currently has any active wabidb outbound video. */
export const wabidbLocalVideoActive = writable<boolean>(false);

/**
 * Local preview streams keyed by source while the corresponding outbound feed
 * is live ('camera' and/or 'screen').
 */
export const wabidbLocalPreviewStreams = writable<Map<WabidbVideoSource, MediaStream>>(new Map());
export const wabidbLocalPreviewSessions = writable<Map<string, Map<WabidbVideoSource, MediaStream>>>(new Map());
/** Whoever carries pictures: the lane of a call. */
interface Carrier { readonly viewSessionId: string }
const localOwners = new Map<Carrier, Map<WabidbVideoSource, MediaStream>>();

export function setWabidbRemoteVideoStream(streamKey: string, stream: MediaStream | null,
  owner: object = legacyRemoteOwner, sessionId = ''): void {
  const entry = remoteOwners.get(owner) ?? { sessionId, streams: new Map<string, MediaStream>() };
  if (stream) entry.streams.set(streamKey, stream); else entry.streams.delete(streamKey);
  if (entry.streams.size) remoteOwners.set(owner, entry); else remoteOwners.delete(owner);
  const all = new Map<string, MediaStream>();
  const sessions = new Map<string, Map<string, MediaStream>>();
  for (const entry of remoteOwners.values()) {
    const session = sessions.get(entry.sessionId) ?? new Map<string, MediaStream>();
    for (const [key, value] of entry.streams) { all.set(key, value); session.set(key, value); }
    sessions.set(entry.sessionId, session);
  }
  wabidbRemoteVideoSessions.set(sessions);
  wabidbRemoteVideoStreams.set(all);
}

export function setLocalPreview(owner: Carrier, source: WabidbVideoSource, stream: MediaStream | null): void {
  const entry = localOwners.get(owner) ?? new Map<WabidbVideoSource, MediaStream>();
  if (stream) entry.set(source, stream); else entry.delete(source);
  if (entry.size) localOwners.set(owner, entry); else localOwners.delete(owner);
  const all = new Map<WabidbVideoSource, MediaStream>();
  const sessions = new Map<string, Map<WabidbVideoSource, MediaStream>>();
  for (const [lane, entry] of localOwners) {
    sessions.set(lane.viewSessionId, new Map(entry));
    for (const [key, value] of entry) all.set(key, value);
  }
  wabidbLocalPreviewSessions.set(sessions);
  wabidbLocalPreviewStreams.set(all);
  wabidbLocalVideoActive.set(all.size > 0);
}
