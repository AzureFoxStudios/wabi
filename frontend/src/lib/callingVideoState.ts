// Compatibility surfaces still render one call. Select its feeds by session,
// not by user: the same participant may send different video in another call.
import { derived } from 'svelte/store';
import { activeGroupCall, activeCallSessionId, activeVoiceChannel, screenShares, localScreenStream, localScreenShareSessionId } from './callingStateStores';
import { wabidbRemoteVideoSessions, wabidbLocalPreviewSessions } from './pictureStreams';
import { wabidbPictureTrouble, type PictureTrouble } from './pictureTrouble';

export const mediaViewSessionId = derived([activeGroupCall, activeCallSessionId, activeVoiceChannel],
  ([group, direct, voice]) => group?.id ?? direct ?? voice?.id ?? null);
export const selectedRemoteVideo = derived([wabidbRemoteVideoSessions, mediaViewSessionId],
  ([sessions, id]) => id ? sessions.get(id) ?? new Map<string, MediaStream>() : new Map<string, MediaStream>());
export const selectedLocalVideo = derived([wabidbLocalPreviewSessions, mediaViewSessionId],
  ([sessions, id]) => id ? sessions.get(id) ?? new Map<'camera' | 'screen', MediaStream>() : new Map<'camera' | 'screen', MediaStream>());
/** What is wrong with the pictures of that call, by picture as in wabidbPictureTrouble. */
export const selectedPictureTrouble = derived([wabidbPictureTrouble, mediaViewSessionId],
  ([sessions, id]) => (id ? sessions.get(id) : undefined) ?? new Map<string, PictureTrouble>());
/** The words that stand at such a picture. */
export const PICTURE_WORDS: Record<PictureTrouble, string> = {
  small: 'calls.picture_small', still: 'calls.picture_still', off: 'calls.picture_off', gone: 'calls.picture_gone'
};
/** The last picture would only look as if somebody sat very still. */
export const nothingToSee = (trouble?: PictureTrouble | null): boolean => trouble === 'off' || trouble === 'gone';
/** What stands at somebody's camera in a call, and whether a face takes the place of the picture. `still`: no new picture has come
 *  for a while. A picture that comes `straight` (`straightWay`) does not care how the way through the server is, as long as it
 *  moves. Through the server one picture now and then looks as if none came: that one stays. */
export function cameraShows(trouble: PictureTrouble | null, still: boolean, straight: 'open' | 'down' | null): { said: PictureTrouble | null; blank: boolean } {
  const said = straight === 'open' && !still ? null : trouble;
  return { said, blank: nothingToSee(said) || (still && (straight !== null || said !== 'still')) };
}
export const selectedLocalVideoActive = derived(selectedLocalVideo, streams => streams.size > 0);
export const selectedScreenShares = derived([screenShares, mediaViewSessionId], ([shares, id]) =>
  shares.filter(share => id !== null && (share.channelId ?? `direct:${share.userId}`) === id));
export const selectedLocalScreenStream = derived([localScreenStream, localScreenShareSessionId, mediaViewSessionId],
  ([stream, owner, id]) => owner !== null && owner === id ? stream : null);
