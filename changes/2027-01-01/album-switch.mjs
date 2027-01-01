export default async ({ page, open, world }) => {
	const { album } = await world.ask('/albums', 'theo', { scopeType: 'channel', scopeId: world.rooms.art, name: 'Ideas for the raft' });
	const { albums } = await world.ask(`/albums?scopeType=channel&scopeId=${world.rooms.sketches}`, 'theo', undefined, 'GET');
	const { items } = await world.ask(`/albums/${albums[0].id}/items`, 'theo', undefined, 'GET');
	for (const { attachment_url, attachment_name } of items.slice(0, 3)) await world.ask(`/albums/${album.id}/items`, 'theo', { attachmentUrl: attachment_url, attachmentName: attachment_name, attachmentMime: 'image/webp' });
	await open.room('art');
	// The line is so bad that the pictures of the album do not come.
	await page.route('**/api/albums/*/items*', (route) => route.abort());
	await open.workspace('Media');
	return [page.locator('.album-card').first(), page.locator('.items-section .w-notice')];
};
