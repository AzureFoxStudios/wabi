/** Two of the pictures in the room are covered. Sofia has not pressed yet. */
export const look = { as: 'sofia', width: 1600 };
export default async ({ page, open, world }) => {
	const { albums } = await world.ask(`/albums?scopeType=channel&scopeId=${world.rooms.sketches}`, 'sofia', undefined, 'GET');
	const { items } = await world.ask(`/albums/${albums[0].id}/items`, 'sofia', undefined, 'GET');
	for (const item of items.slice(1, 3)) await world.ask(`/albums/${albums[0].id}/items/${item.id}/spoiler`, 'mira', { spoiler: true }, 'PUT');
	await open.room('sketches');
	await page.locator('.gallery-card .cover').nth(1).waitFor();
	return page.locator('.works').first();
};
