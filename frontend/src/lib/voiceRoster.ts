import type { VoiceChannelParticipant } from './presenceStore';

/*
 * Who is in a voice room. The server lists connections, and one person can have several: a second device, or for up to 45 seconds the
 * old one after their network changed, until the server gives it up. Everything here shows people, so its lists name everybody once.
 */

const connectionsOf = (one?: VoiceChannelParticipant): VoiceChannelParticipant[] => one ? one.connections ?? [one] : [];

/** One person out of all their connections. The newest says who they are; muted or listening they are only when they are so everywhere. */
function person(connections: VoiceChannelParticipant[]): VoiceChannelParticipant {
	const newest = connections[connections.length - 1];
	if (connections.length === 1) return newest;
	const everywhere = (what: 'isMuted' | 'isDeafened' | 'isListeningOnly') => connections.every((one) => one[what]);
	return { ...newest, isMuted: everywhere('isMuted'), isDeafened: everywhere('isDeafened'), isListeningOnly: everywhere('isListeningOnly'), connections };
}

/** The list as the server sends it, the newest connection last. */
export function peopleIn(connections: VoiceChannelParticipant[]): VoiceChannelParticipant[] {
	const people = new Map<string, VoiceChannelParticipant[]>();
	for (const one of connections) if (one?.userId) people.set(one.userId, [...(people.get(one.userId) ?? []), one]);
	return [...people.values()].map(person);
}

/** News of somebody, who may just have come. With a `socketId` it is about that connection, without one about all they have. */
export function withNews(people: VoiceChannelParticipant[], userId: string, news: Partial<VoiceChannelParticipant>): VoiceChannelParticipant[] {
	const known = people.find((one) => one.userId === userId), before = connectionsOf(known);
	const last = before[before.length - 1] ?? { userId, username: userId, isSpeaking: false, isMuted: false, isDeafened: false };
	const now = news.socketId
		? [...before.filter((one) => one.socketId && one.socketId !== news.socketId), { ...(before.find((one) => one.socketId === news.socketId) ?? last), ...news }]
		: (before.length ? before : [last]).map((one) => ({ ...one, ...news }));
	return known ? people.map((one) => one === known ? person(now) : one) : [...people, person(now)];
}

/** One of their connections left the room, or all of them: then `socketId` is missing. They stay as long as there is another one. */
export function withoutConnection(people: VoiceChannelParticipant[], userId: string, socketId?: string): VoiceChannelParticipant[] {
	return people.flatMap((one) => {
		if (one.userId !== userId) return [one];
		const still = connectionsOf(one).filter((here) => socketId && here.socketId && here.socketId !== socketId);
		return still.length ? [person(still)] : [];
	});
}
