export default async ({ page, open, world }) => {
	const day = new Date(Date.now() + 2 * 86_400_000);
	day.setHours(20, 0, 0, 0);
	await world.ask(`/meetings/${world.rooms.general}`, 'theo', { operationId: crypto.randomUUID(), title: 'Build the raft', note: 'Bring rope, and shoes that may get wet.', startsAtMillis: day.getTime(), lengthMinutes: 60 });
	await open.room('general');
	return page.getByRole('article', { name: 'Build the raft' });
};
