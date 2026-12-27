import { writable } from 'svelte/store';

/** A room where staff put a mute or deafen. No name: a room this person cannot open. */
export type VoicePlace = { channelId: string | null; name: string | null };

export interface VoiceRestrictions {
	serverMuted: boolean;
	serverDeafened: boolean;
	mutedIn: VoicePlace[];
	deafenedIn: VoicePlace[];
}

export interface VoiceAdmissionConstraint extends VoiceRestrictions {
	channelId: string;
	listeningOnly: boolean;
	/** Why, when it was not this person's choice: the room's rule, or a timeout. */
	listenOnlyReason: 'room' | 'timeout' | null;
	listenOnlySpeakers: 'owner' | 'admins' | 'moderators' | null;
	mutedOnEntry: boolean;
	updatedAt: number;
}

/** What the server last said about each voice room this device is in. */
export const voiceAdmissions = writable<Record<string, VoiceAdmissionConstraint>>({});
let byChannel: Record<string, VoiceAdmissionConstraint> = {};
voiceAdmissions.subscribe((value) => (byChannel = value));

/**
 * True while the microphone is off only because the room started this person muted or lets them
 * listen only. They did not choose it, so it does not come along when they move to another room.
 */
let mutedByRoom = false;
export function setMutedByRoom(value: boolean): void {
	mutedByRoom = value;
}
export function isMutedByRoom(): boolean {
	return mutedByRoom;
}

/**
 * The mute this person has in the voice room, while the mute button is about a direct or group call
 * taken from it. Null when there is no such call.
 */
let roomMute: { muted: boolean; byRoom: boolean } | null = null;
export function keepRoomMute(value: { muted: boolean; byRoom: boolean } | null): void {
	roomMute = value;
}
export function keptRoomMute(): { muted: boolean; byRoom: boolean } | null {
	return roomMute;
}

function places(value: unknown): VoicePlace[] {
	if (!Array.isArray(value)) return [];
	return value.map((place) => ({
		channelId: typeof place?.channelId === 'string' ? place.channelId : null,
		name: typeof place?.name === 'string' ? place.name : null
	}));
}

function restrictionsFrom(reply: Record<string, unknown>): VoiceRestrictions {
	return {
		serverMuted: reply.serverMuted === true,
		serverDeafened: reply.serverDeafened === true,
		mutedIn: places(reply.mutedIn),
		deafenedIn: places(reply.deafenedIn)
	};
}

export function rememberVoiceAdmission(channelId: string, reply: Record<string, unknown>): VoiceAdmissionConstraint {
	const speakers = reply.listenOnlySpeakers;
	const value: VoiceAdmissionConstraint = {
		channelId,
		listeningOnly: reply.listeningOnly === true,
		listenOnlyReason: reply.listenOnlyReason === 'room' || reply.listenOnlyReason === 'timeout' ? reply.listenOnlyReason : null,
		listenOnlySpeakers: speakers === 'owner' || speakers === 'admins' || speakers === 'moderators' ? speakers : null,
		mutedOnEntry: reply.mutedOnEntry === true,
		...restrictionsFrom(reply),
		updatedAt: Date.now()
	};
	voiceAdmissions.update((all) => ({ ...all, [channelId]: value }));
	return value;
}

/** Staff changed something while this device was in the room. Returns the values before it. */
export function updateVoiceRestrictions(channelId: string, payload: Record<string, unknown>): VoiceAdmissionConstraint | null {
	const before = byChannel[channelId];
	if (!before) return null;
	voiceAdmissions.update((all) => ({ ...all, [channelId]: { ...before, ...restrictionsFrom(payload), updatedAt: Date.now() } }));
	return before;
}

export function getVoiceAdmission(channelId: string | null | undefined): VoiceAdmissionConstraint | null {
	if (!channelId) return null;
	return byChannel[channelId] ?? null;
}

export function voiceAdmissionForcesListen(channelId: string | null | undefined): boolean {
	return getVoiceAdmission(channelId)?.listeningOnly === true;
}

export function voiceAdmissionBlocksMicrophone(channelId: string | null | undefined): boolean {
	const admission = getVoiceAdmission(channelId);
	return Boolean(admission?.listeningOnly || admission?.serverMuted);
}

export function clearVoiceAdmission(channelId: string): void {
	voiceAdmissions.update(({ [channelId]: _gone, ...rest }) => rest);
}

export function clearVoiceAdmissions(): void {
	voiceAdmissions.set({});
}
