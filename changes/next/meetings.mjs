export default async ({ page, open, world }) => {
	const day = new Date(Date.now() + 2 * 86_400_000);
	day.setHours(20, 0, 0, 0);
	const room = `/meetings/${world.rooms.general}`;
	const made = await world.ask(room, 'theo', { operationId: crypto.randomUUID(), title: 'Build the raft', note: 'Bring rope, and shoes that may get wet.', startsAtMillis: day.getTime(), lengthMinutes: 60, voiceChannelId: world.rooms.Lounge, keepFor: '30d' });
	for (const [who, coming] of [['mira', 'yes'], ['sofia', 'yes'], ['nora', 'maybe']]) await world.ask(`${room}/${made.meetingId}/answer`, who, { coming, forMove: made.moves });
	await open.room('general');
	return page.getByRole('article', { name: 'Build the raft' });
};
