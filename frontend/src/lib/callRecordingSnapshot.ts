/** What a recording takes from the app: who is in the recorded call, and where their sound and pictures are. */
import { get } from 'svelte/store';
import {
	activeCalls, activeCallSessionId, activeGroupCall, activeVoiceChannel, callMode, isInCall, isLocalSpeaking, isMuted, isSharing,
	isVideoOff, listeningVoiceChannels, localScreenShareSessionId, localScreenStream, localStream, screenShares, speakingUsers
} from './callingStateStores';
import { callSessions } from './callSessionManager';
import { currentUser } from './presenceIdentity';
import { voiceChannelMembers } from './presenceStore';
import { wabidbLocalPreviewSessions, wabidbRemoteVideoSessions } from './pictureStreams';
import { wabidbPictureTrouble } from './pictureTrouble';
import { nothingToSee, PICTURE_WORDS } from './callingVideoState';
import { _ } from './i18n';
import type { CallRecordingSnapshot, PictureNote } from './callRecordingTypes';
import { emptyMemory, type TileMemory } from './callTileOrder';
import { callTilePicks } from './callTilePicks';
import { PICKED_AT_MOST } from './callTiles';
import type { RecordedCall } from './callRecorder';

/** Everything that changes who or what is in the picture and in the mix. */
export const recordingSources = [
	activeCalls, activeCallSessionId, activeGroupCall, activeVoiceChannel, callMode, isInCall, isLocalSpeaking, isMuted, isSharing, isVideoOff,
	listeningVoiceChannels, localScreenShareSessionId, localScreenStream, localStream, screenShares,
	callSessions, voiceChannelMembers, wabidbLocalPreviewSessions, wabidbRemoteVideoSessions, wabidbPictureTrouble, callTilePicks
];

/** The call a recording would belong to now. Null while there is none. */
export function recordedCall(): RecordedCall | null {
	const mode = get(callMode);
	if (!get(isInCall) || !mode) return null;
	if (mode === 'direct') {
		const id = get(activeCallSessionId);
		return id ? { key: id, scope: 'direct', rooms: [] } : null;
	}
	if (mode === 'group') {
		const id = get(activeGroupCall)?.id;
		return id ? { key: `group:${id}`, scope: 'group', channelId: id, rooms: [] } : null;
	}
	const rooms = new Set(get(listeningVoiceChannels)), active = get(activeVoiceChannel)?.id;
	if (active) rooms.add(active);
	return rooms.size ? { key: 'voice', scope: 'channel', rooms: [...rooms].sort() } : null;
}

const sessionIdsOf = (call: RecordedCall): string[] => (call.scope === 'channel' ? call.rooms : [call.channelId ?? call.key]);

/** Two rooms at once are one picture: what somebody picked in either of them. */
function tilesOf(sessionIds: string[]): TileMemory {
	const all = sessionIds.map((id) => callTilePicks.of(id)), both = (one: 'picked' | 'order' | 'whole') => [...new Set(all.flatMap((memory) => memory[one]))];
	return { ...emptyMemory(), ...all[0], picked: both('picked').slice(0, PICKED_AT_MOST), order: both('order'), whole: both('whole') };
}

/** Another call can be heard beside this one. Its people see no sign, so nothing of theirs is taken. */
export function getCurrentSnapshot(call = recordedCall()): CallRecordingSnapshot {
	const sessionIds = call ? sessionIdsOf(call) : [];
	const sessions = get(callSessions), members = get(voiceChannelMembers), me = get(currentUser);
	const self = new Set([me?.id, me?.dbUserId ? `user-${me.dbUserId}` : undefined]);
	const peopleOf = (id: string) => [...(sessions.get(id)?.participants ?? []), ...(members[id] ?? [])];
	const people = new Map<string, { userId: string; username: string; isMuted?: boolean }>();
	const meet = (userId: string, username?: string, isMuted?: boolean) => {
		if (!self.has(userId) && !people.get(userId)?.username) people.set(userId, { userId, username: username ?? '', isMuted });
	};
	const remoteVideo = new Map<string, MediaStream>(), localVideo = new Map<'camera' | 'screen', MediaStream>();
	const pictureNotes = new Map<string, PictureNote>();
	for (const id of sessionIds) {
		for (const person of peopleOf(id)) meet(person.userId, person.username, person.isMuted);
		if (id.startsWith('direct:')) meet(id.slice('direct:'.length), sessions.get(id)?.name);
		for (const [key, stream] of get(wabidbRemoteVideoSessions).get(id) ?? []) {
			remoteVideo.set(key, stream);
			meet(key.replace(/:(camera|screen)$/, ''));
			const trouble = get(wabidbPictureTrouble).get(id)?.get(key);
			if (trouble) pictureNotes.set(key, { words: get(_)(PICTURE_WORDS[trouble]), blank: nothingToSee(trouble) }); else pictureNotes.delete(key);
		}
		for (const [source, stream] of get(wabidbLocalPreviewSessions).get(id) ?? []) localVideo.set(source, stream);
	}
	const joined = new Set([...sessions.keys(), ...(recordedCall()?.rooms ?? [])]);
	const onlyElsewhere = new Set([...joined].filter((id) => !sessionIds.includes(id)).flatMap((id) => peopleOf(id).map((person) => person.userId)).filter((id) => !people.has(id)));
	const shareOwner = get(localScreenShareSessionId);
	const sharing = get(isSharing) && (shareOwner === null || sessionIds.includes(shareOwner));
	return {
		activeCalls: get(activeCalls).filter((one) => !onlyElsewhere.has(one.userId)),
		screenShares: get(screenShares).filter((share) => sessionIds.includes(share.channelId ?? `direct:${share.userId}`)),
		isInCall: call !== null,
		isSharing: sharing,
		isMuted: get(isMuted),
		isVideoOff: get(isVideoOff),
		isLocalSpeaking: get(isLocalSpeaking),
		speaking: get(speakingUsers),
		localStream: get(localStream),
		localScreenStream: sharing ? get(localScreenStream) : null,
		sessionIds,
		people: [...people.values()],
		myName: me?.username ?? '',
		remoteVideo,
		pictureNotes,
		localVideo,
		tiles: tilesOf(sessionIds)
	};
}

/** "call with Bob" or "call in general": what the file is called after. */
export function recordedCallName(call: RecordedCall, say: { with: (name: string) => string; in: (name: string) => string; plain: string }): string {
	const names = sessionIdsOf(call).map((id) => get(callSessions).get(id)?.name).filter((name): name is string => Boolean(name) && !/^(direct:|user-|ch_)/.test(name!));
	if (call.scope === 'direct') return names[0] ? say.with(names[0]) : say.plain;
	const active = get(activeVoiceChannel)?.name ?? get(activeGroupCall)?.name;
	const name = call.scope === 'channel' ? active || names[0] : names[0] || active;
	return name ? say.in(name) : say.plain;
}
