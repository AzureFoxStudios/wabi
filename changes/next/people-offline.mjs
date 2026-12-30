/** Sofia has closed the app. Her picture stays beside her words, and a click on her name opens her card. */
export default async ({ page, open, world }) => {
	world.online.sofia.socket.disconnect();
	await page.reload();
	await open.room('art');
	const line = page.locator('[data-message-id]').filter({ hasText: 'that one is finished' }).first();
	await line.locator('.username').click();
	const card = page.locator('.popout-container');
	await card.locator('.pop-presence').filter({ hasText: 'Offline' }).waitFor();
	await page.mouse.move(-1, -1);
	return [line, card];
};
