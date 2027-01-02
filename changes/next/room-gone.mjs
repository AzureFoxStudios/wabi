export default async ({ page, open, world }) => {
	const { id } = await world.ask('/channels', 'mira', { name: 'summer-fair', channel_type: 'text' });
	await world.ask(`/channels/${id}/join`, 'theo', {});
	world.rooms['summer-fair'] = id;
	await open.room('summer-fair');
	await world.ask(`/channels/${id}`, 'mira', undefined, 'DELETE');
	const said = page.locator('.w-toast').filter({ hasText: 'summer-fair' });
	await said.waitFor();
	return said;
};
