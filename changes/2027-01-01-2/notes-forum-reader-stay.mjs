export default async ({ page, open }) => {
	await open.room('bug-hunt');
	await page.locator('.forum-post-row-open').first().click();
	await page.locator('.forum-reply-open').click();
	const form = page.locator('.forum-composer');
	await form.locator('.forum-composer-textarea').fill('Same here. It only happens when the boat turns left.');
	// A raft that tips over, drawn here so that no picture has to lie in the repository.
	const drawn = await page.evaluate(() => {
		const canvas = Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
		const draw = canvas.getContext('2d');
		const box = (colour, ...at) => { draw.fillStyle = colour; draw.fillRect(...at); };
		box('#f2b66d', 0, 0, 256, 256);
		box('#22587a', 0, 150, 256, 106);
		draw.translate(128, 150);
		draw.rotate(-0.45);
		box('#7a4a24', -90, -12, 180, 26);
		box('#3d2615', -4, -110, 8, 100);
		box('#f7f0e2', 6, -104, 62, 72);
		return canvas.toDataURL('image/png').split(',')[1];
	});
	await form.locator('input[type=file]').setInputFiles({ name: 'raft.png', mimeType: 'image/png', buffer: Buffer.from(drawn, 'base64') });
	// This server has no room left for pictures today.
	await page.route('**/api/upload/resumable/init', (route) => route.request().method() !== 'POST' ? route.continue() : route.fulfill({
		status: 507, contentType: 'application/json',
		headers: { 'Access-Control-Allow-Origin': route.request().headers().origin ?? '*', 'Access-Control-Allow-Credentials': 'true' },
		body: JSON.stringify({ error: 'The server is full', code: 'server_full' })
	}));
	await form.getByRole('button', { name: 'Post reply', exact: true }).click();
	await form.getByRole('alert').waitFor();
	return form;
};
