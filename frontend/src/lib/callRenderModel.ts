import type { Call, ScreenShare } from './calling';
import type { CallSessionParticipant } from './callSessionTypes';
import { videoStreamKey } from './pictureStreams';

export { stampInitial as getInitial } from './components/userPopoutModel';

export type RenderTileKind = 'video' | 'screen' | 'avatar';

export interface ParticipantMedia {
	id: string;
	label: string;
	isLocal: boolean;
	hasVideo: boolean;
	stream: MediaStream | null;
	/** `stream` comes straight from their computer, and that way is not there now. */
	isDown?: boolean;
	isMuted?: boolean;
	isScreenSharing?: boolean;
	/** The call knows this person, but no connection of their own: the voice comes over the server, or is still on its way. */
	listed?: boolean;
}

export interface ShareMedia {
	id: string;
	participantId: string;
	label: string;
	isLocal: boolean;
	stream: MediaStream | null;
}

export interface RenderTile {
	id: string;
	participantId: string;
	label: string;
	kind: RenderTileKind;
	stream: MediaStream | null;
	isLocal: boolean;
	/** As in ParticipantMedia. */
	isDown?: boolean;
	isMuted?: boolean;
	isScreenSharing?: boolean;
	listed?: boolean;
}

/** `people`: whom the call itself knows. Over the server that is all there is; `calls` holds only direct connections. */
export function buildParticipants(
	calls: Call[],
	inCall: boolean,
	myStream: MediaStream | null,
	localVideoOff: boolean,
	people: CallSessionParticipant[] = []
): ParticipantMedia[] {
	const list: ParticipantMedia[] = [];
	if (inCall) {
		const hasLocalVideo = Boolean(!localVideoOff && myStream?.getVideoTracks().length);
		list.push({
			id: 'local',
			label: 'You',
			isLocal: true,
			hasVideo: hasLocalVideo,
			stream: myStream,
			isMuted: false,
			isScreenSharing: false
		});
	}
	for (const call of calls) {
		list.push({
			id: call.userId,
			label: call.username || 'User',
			isLocal: false,
			hasVideo: Boolean(call.isVideoEnabled && call.stream?.getVideoTracks().length),
			stream: call.stream,
			isDown: call.isDown,
			isMuted: !call.isAudioEnabled,
			isScreenSharing: false
		});
	}
	list.push(...buildRosterParticipants(people, new Set(calls.map((call) => call.userId))));
	return list.sort((a, b) => a.id.localeCompare(b.id));
}

function buildRosterParticipants(
	rosterMembers: { userId: string; username: string; profilePicture?: string; isMuted?: boolean }[],
	existingCallUserIds: Set<string>
): ParticipantMedia[] {
	return rosterMembers
		.filter((m) => !existingCallUserIds.has(m.userId))
		.map((m) => ({
			id: m.userId,
			label: m.username || 'User',
			isLocal: false,
			hasVideo: false,
			stream: null,
			isMuted: m.isMuted ?? false,
			isScreenSharing: false,
			listed: true
		}));
}

export function buildShares(
	remoteShares: ScreenShare[],
	sharing: boolean,
	localShare: MediaStream | null
): ShareMedia[] {
	const list: ShareMedia[] = remoteShares
		.map((share) => ({
			id: share.userId,
			participantId: share.userId,
			label: `${share.username}'s Screen`,
			isLocal: false,
			stream: share.stream
		}))
		.sort((a, b) => a.id.localeCompare(b.id));

	if (sharing && localShare) {
		list.push({
			id: 'local',
			participantId: 'local',
			label: 'Your Screen',
			isLocal: true,
			stream: localShare
		});
	}

	return list;
}

/** Whose tile it is, and whether it is their screen. It stays the same while a camera goes off and on, in every place that shows the call and in a recording. */
export const callTileId = (owner: string, screen = false): string => `${toStableUserKey(owner)}${screen ? ':screen' : ''}`;

export function buildRenderTiles(participantsList: ParticipantMedia[], shareList: ShareMedia[]): RenderTile[] {
	const screenSharingIds = new Set(shareList.map((share) => share.participantId));
	const participantById = new Map(participantsList.map((participant) => [participant.id, participant]));
	// Nobody is there twice, whichever ways they come in.
	const tiles = new Map<string, RenderTile>();
	const add = (kind: RenderTileKind, participantId: string, { label, stream, isLocal }: ParticipantMedia | ShareMedia) => {
		const id = callTileId(participantId, kind === 'screen'), participant = participantById.get(participantId);
		if (!tiles.has(id)) tiles.set(id, {
			id, participantId, label, kind, stream, isLocal,
			isMuted: participant?.isMuted,
			isScreenSharing: screenSharingIds.has(participantId),
			...(participant?.isDown ? { isDown: true } : {}),
			...(participant?.listed ? { listed: true } : {})
		});
	};
	for (const share of shareList) add('screen', share.participantId, share);
	for (const one of participantsList) if (one.hasVideo) add('video', one.id, one);
	for (const one of participantsList) if (!one.hasVideo) add('avatar', one.id, one);
	const sortBy = (tile: RenderTile) => `${{ avatar: 0, screen: 1, video: 2 }[tile.kind]}${tile.id}`;
	return [...tiles.values()].sort((a, b) => sortBy(a).localeCompare(sortBy(b)));
}

/** In a group a camera can come straight from the other computer as well as through the server (`overServer`). Whether this tile
 *  shows the straight one, and whether that way is open; null for the one through the server. */
export function straightWay(tile: RenderTile, overServer: ReadonlyMap<string, MediaStream>): 'open' | 'down' | null {
	if (tile.kind !== 'video' || tile.isLocal || !tile.stream || tile.stream === overServer.get(videoStreamKey(tile.participantId))) return null;
	return tile.isDown ? 'down' : 'open';
}

/**
 * Normalize a relay/lane user key to the stable id form the UI tiles use
 * (`user-<dbId>`). The lane stores streams under the raw envelope userId
 * (e.g. "2"), but buildWabidbAwareParticipants looks up `user-2`.
 */
function toStableUserKey(userId: string): string {
	return /^\d+$/.test(userId) ? `user-${userId}` : userId;
}

/**
 * Overlay wabidb relay video onto the P2P-derived participant list.
 *
 * The wabidb video lane decodes remote frames into per-user MediaStreams
 * (`wabidbRemoteVideoStreams`) and exposes the local preview while the lane
 * is live. P2P call objects know nothing about those, so without this merge
 * camera/screenshare on the default transport never renders a tile.
 *
 * Also repairs roster mute state: `voice-user-muted`/`voice-self-state` events
 * maintain `isMuted` on voiceChannelMembers, but the roster path dropped it.
 */
export function buildWabidbAwareParticipants(
	participants: ParticipantMedia[],
	remoteStreams: Map<string, MediaStream>,
	localCameraPreview: MediaStream | null,
	localScreenPreview: MediaStream | null,
	voiceMembersByChannel: Record<string, { userId: string; isMuted?: boolean; username?: string }[]>
): ParticipantMedia[] {
	if (remoteStreams.size === 0 && !localCameraPreview && !localScreenPreview) return participants;

	const out: ParticipantMedia[] = [];
	for (const participant of participants) {
		// Local tile: adopt the lane camera preview as our own video.
		if (participant.isLocal) {
			let next: ParticipantMedia = { ...participant };
			if (localCameraPreview && !next.stream?.getVideoTracks().length) {
				next.hasVideo = true;
				next.stream = localCameraPreview;
			}
			if (localScreenPreview) next.isScreenSharing = true;
			out.push(next);
			continue;
		}

		// Remote tiles: look the feed up by composite stream key. The lane keys
		// streams by `stableUserId:source`; try both raw and normalized ids and
		// fall back to a legacy un-sourced key for pre-P1 senders.
		const stableId = toStableUserKey(participant.id);
		const cameraKey = `${stableId}:camera`;
		const screenKey = `${stableId}:screen`;
		const legacyKeys = [participant.id, stableId];
		const cameraStream =
			remoteStreams.get(cameraKey) ??
			legacyKeys.map((k) => remoteStreams.get(k)).find((s): s is MediaStream => Boolean(s)) ??
			null;
		const screenStream =
			remoteStreams.get(screenKey) ?? null;

		const memberRow = Object.values(voiceMembersByChannel)
			.flat()
			.find((m) => m.userId === participant.id);

		let next: ParticipantMedia = { ...participant };
		// Somebody of a group may have a connection of their own to this device as well. It has the first word, but only while
		// it stands and their camera comes over it: between two homes it often never comes about.
		if (cameraStream && (next.isDown || !(next.hasVideo && next.stream?.getVideoTracks().length))) {
			next.hasVideo = true;
			next.stream = cameraStream;
		}
		if (screenStream) next.isScreenSharing = true;
		if (memberRow?.isMuted !== undefined && next.isMuted === undefined) {
			next.isMuted = memberRow.isMuted;
		}
		out.push(next);
	}
	return out;
}

/**
 * Remote wabidb screen shares as ShareMedia tiles. One entry per remote
 * `user:screen` stream; local sharing still flows through buildShares().
 */
export function buildWabidbScreenShares(
	remoteStreams: Map<string, MediaStream>,
	localScreenPreview: MediaStream | null,
	displayNames: Record<string, string> = {}
): ShareMedia[] {
	const shares: ShareMedia[] = [];
	for (const [key, stream] of remoteStreams) {
		if (!key.endsWith(':screen')) continue;
		const stableId = key.slice(0, -':screen'.length);
		const label = displayNames[stableId] ? `${displayNames[stableId]}'s Screen` : 'Shared Screen';
		shares.push({
			id: `wabidb:${key}`,
			participantId: stableId,
			label,
			isLocal: false,
			stream
		});
	}
	if (localScreenPreview) {
		shares.push({
			id: 'local',
			participantId: 'local',
			label: 'Your Screen',
			isLocal: true,
			stream: localScreenPreview
		});
	}
	return shares.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * One normalized screen-share entry per participant, across BOTH transports.
 * `key` is stable for Svelte keyed-each; `ownerId` is the stable user id
 * ('local' for the sharer's own screen). Wabidb entries win on dedupe: their
 * owner ids are server-attested, while P2P ids come from connection targets.
 */
export interface MergedScreenShareEntry {
	key: string;
	ownerId: string;
	label: string;
	stream: MediaStream | null;
	isLocal: boolean;
}

export function mergeScreenShareEntries(
	remoteStreams: Map<string, MediaStream>,
	p2pShares: ScreenShare[],
	localScreenPreview: MediaStream | null,
	displayNames: Record<string, string> = {}
): MergedScreenShareEntry[] {
	const entries = new Map<string, MergedScreenShareEntry>();
	const labelFor = (stableId: string, fallback?: string): string => {
		const name = displayNames[stableId] ?? fallback ?? stableId.replace(/^user-/, '');
		return `${name}'s Screen`;
	};

	for (const [key, stream] of remoteStreams) {
		if (!key.endsWith(':screen')) continue;
		const ownerId = key.slice(0, -':screen'.length);
		entries.set(ownerId, {
			key: `wabidb:${key}`,
			ownerId,
			label: labelFor(ownerId),
			stream,
			isLocal: false
		});
	}

	for (const share of p2pShares) {
		const ownerId = toStableUserKey(share.userId);
		if (entries.has(ownerId)) continue;
		entries.set(ownerId, {
			key: `p2p:${ownerId}`,
			ownerId,
			label: labelFor(ownerId, share.username),
			stream: share.stream,
			isLocal: false
		});
	}

	if (localScreenPreview) {
		entries.set('local', {
			key: 'local',
			ownerId: 'local',
			label: 'Your Screen',
			stream: localScreenPreview,
			isLocal: true
		});
	}

	return Array.from(entries.values()).sort((a, b) => a.key.localeCompare(b.key));
}
