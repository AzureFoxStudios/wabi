/** Iris has played Driftwood to the end. Theo opens one of the lines she hid, the other stays covered. */
export default async ({ page, open, world }) => {
	await page.route(/\/api\/url-preview/, (route) => route.fulfill({
		contentType: 'application/json',
		body: JSON.stringify({ title: 'Who lives in the tower', description: 'It was the seagull. It was always the seagull.', siteName: 'Driftwood notes' })
	}));
	await world.say('iris', 'game-night', 'played it to the end: ||https://driftwood.example/the-end says who lives in the tower||');
	await world.say('iris', 'game-night', 'and the key lies ||under the anvil||');
	await world.say('nora', 'game-night', 'thanks for hiding it. that is rule one', { to: 'and the key lies' });
	await open.room('game-night');
	const line = (text) => page.locator('[data-message-id]').filter({ hasText: text }).first();
	await line('played it to the end').locator('.spoiler').click();
	await line('played it to the end').locator('.lc').waitFor();
	await page.mouse.move(-1, -1);
	return [line('played it to the end'), line('that is rule one')];
};
