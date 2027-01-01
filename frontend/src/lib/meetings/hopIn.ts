/** Which voice room "Hop in now" goes to: where people already are, else the one of the same name, else the first. */
interface Room { id: string; name: string; type?: string; isBreakout?: boolean; position?: number }

export function roomToHopInto<R extends Room>(channelId: string, channels: readonly R[], people: Record<string, readonly unknown[] | undefined>): R | null {
	const voice = channels.filter((room) => room.type === 'voice' && !room.isBreakout);
	const here = (room: R) => people[room.id]?.length ?? 0;
	const fullest = voice.sort((a, b) => here(b) - here(a) || (a.position ?? 0) - (b.position ?? 0))[0];
	if (fullest && here(fullest)) return fullest;
	const name = channels.find((room) => room.id === channelId)?.name;
	return voice.find((room) => room.name === name) ?? fullest ?? null;
}
